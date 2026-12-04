// The environment server: a JSON API for agents (create a session on a level, call functions, get
// screenshots), the run records on disk, a WebSocket with live frames, and the inspection UI.
//
//   npm start                     # http://127.0.0.1:8765
//   PORT=9000 HOST=0.0.0.0 npm start
import "./shims";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { decodeLevel } from "../engine/levels/spec";
import { toAnthropicTools, toOpenAITools } from "./actions";
import { DefaultConfig, type EnvConfig, RollcraftEnv } from "./env";
import { type LevelRef, LevelServer, levelKey, listBundled, listOfficial, loadLevelJSON } from "./levels";
import { renderObservation } from "./render";
import { GameController } from "../engine/game/controller";
import { ProgressStore } from "../engine/stores/progress";

const here = dirname(fileURLToPath(import.meta.url));
const envDir = resolve(here, "..");
const projectDir = resolve(envDir, "..");
const uiDir = join(envDir, "ui");
const runsDir = resolve(process.env.RUNS_DIR ?? join(projectDir, "runs"));
const agentScript = join(projectDir, "agent", "run_agent.py");
const PORT = Number(process.env.PORT ?? 8765);
const HOST = process.env.HOST ?? "127.0.0.1";
mkdirSync(runsDir, { recursive: true });

const sessions = new Map<string, RollcraftEnv>();

interface AgentRun {
  id: string;
  session: string;
  args: string[];
  started: string;
  process: ChildProcess;
  status: "running" | "finished" | "failed" | "stopped";
  exitCode: number | null;
  log: string[];
}
const agentRuns = new Map<string, AgentRun>();

// MARK: - Helpers

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 20_000_000) throw new HttpError(413, "Request too large");
    chunks.push(c as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body is not JSON");
  }
}

function send(res: ServerResponse, status: number, data: unknown) {
  const text = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(text);
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json", ".svg": "image/svg+xml",
};

/** Serves a file inside `base` (no escaping it with ..). */
function sendFile(res: ServerResponse, base: string, rel: string, cache = "no-cache") {
  const file = normalize(join(base, rel));
  if (!(file === base || file.startsWith(base + sep)) || !existsSync(file) || !statSync(file).isFile()) {
    send(res, 404, { error: "Not found" });
    return;
  }
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": cache });
  res.end(readFileSync(file));
}

function session(id: string): RollcraftEnv {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, `No live session '${id}' (it may have ended with the server; its record is in runs/).`);
  return s;
}

function newID(ref: LevelRef): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const slug = ref.id.replace(/[^\w-]+/g, "_").slice(0, 24);
  return `${stamp}-${slug}-${Math.random().toString(16).slice(2, 6)}`;
}

function parseRef(o: any): LevelRef {
  const source = o?.source;
  if (!["bundled", "official", "cloud", "file"].includes(source) || typeof o?.id !== "string") {
    throw new HttpError(400, "level must be {source: 'bundled'|'official'|'cloud'|'file', id: string}");
  }
  return { source, id: o.id };
}

/** Run summaries: live sessions, and every run recorded on disk. */
function listRuns() {
  const out = new Map<string, unknown>();
  for (const dir of readdirSync(runsDir)) {
    const file = join(runsDir, dir, "run.json");
    if (!existsSync(file)) continue;
    try {
      const r = JSON.parse(readFileSync(file, "utf8"));
      out.set(r.id, { id: r.id, created: r.created, level: r.level, status: r.status, attempt: r.attempt, steps: r.steps, agent: r.agent, live: false });
    } catch {
      // A run being written right now; it shows up next time.
    }
  }
  for (const s of sessions.values()) out.set(s.id, s.summary());
  return [...out.values()].sort((a: any, b: any) => String(b.created).localeCompare(String(a.created)));
}

const previews = new Map<string, Buffer>();
async function levelPreview(ref: LevelRef, width: number): Promise<Buffer> {
  const key = `${levelKey(ref)}@${width}`;
  const cached = previews.get(key);
  if (cached) return cached;
  const spec = decodeLevel(await loadLevelJSON(ref));
  const c = new GameController(spec, { store: new ProgressStore(false), mode: "custom" });
  const png = renderObservation(c, { width, grid: "none", hud: null }).toBuffer("image/png");
  previews.set(key, png);
  return png;
}

// MARK: - Agent processes started from the UI

function startAgent(sessionID: string, agent: any): AgentRun {
  if (!existsSync(agentScript)) throw new HttpError(500, `Agent script not found: ${agentScript}`);
  // The project's virtual environment (setup.sh makes it), else the system Python.
  const venv = join(projectDir, "agent", ".venv", "bin", "python");
  const python = process.env.PYTHON ?? (existsSync(venv) ? venv : "python3");
  const args = [agentScript, "--server", `http://127.0.0.1:${PORT}`, "--session", sessionID, "--agent-json", JSON.stringify(agent ?? {})];
  const child = spawn(python, args, { cwd: projectDir, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  const run: AgentRun = {
    id: `agent-${Date.now().toString(36)}`, session: sessionID, args: args.slice(1), started: new Date().toISOString(),
    process: child, status: "running", exitCode: null, log: [],
  };
  const take = (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) if (line.trim()) run.log.push(line);
    if (run.log.length > 400) run.log.splice(0, run.log.length - 400);
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  child.on("error", (e) => { run.log.push(`Could not start ${python}: ${e.message}`); run.status = "failed"; });
  child.on("exit", (code) => {
    run.exitCode = code;
    if (run.status === "running") run.status = code === 0 ? "finished" : "failed";
  });
  agentRuns.set(run.id, run);
  return run;
}

const agentView = (r: AgentRun) => ({ id: r.id, session: r.session, started: r.started, status: r.status, exitCode: r.exitCode, log: r.log.slice(-200) });

// MARK: - Routes

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname;
  const method = req.method ?? "GET";
  const parts = path.split("/").filter(Boolean);

  if (method === "GET" && (path === "/" || path === "/index.html")) return sendFile(res, uiDir, "index.html");
  if (method === "GET" && parts[0] === "ui") return sendFile(res, uiDir, parts.slice(1).join("/"));
  if (method === "GET" && parts[0] === "runs") return sendFile(res, runsDir, decodeURIComponent(parts.slice(1).join("/")), "max-age=3600");

  if (parts[0] !== "api") return send(res, 404, { error: "Not found" });

  // GET /api/info
  if (method === "GET" && parts[1] === "info") {
    return send(res, 200, { defaults: DefaultConfig, level_server: LevelServer.url, runs_dir: runsDir, agent_script: existsSync(agentScript) });
  }

  // GET /api/levels?source=bundled|official[&refresh=1]
  if (method === "GET" && parts[1] === "levels" && parts.length === 2) {
    const source = url.searchParams.get("source") ?? "bundled";
    if (source === "official") return send(res, 200, { levels: await listOfficial(url.searchParams.get("refresh") === "1") });
    return send(res, 200, { levels: listBundled() });
  }
  // GET /api/levels/preview?source=&id=&width=
  if (method === "GET" && parts[1] === "levels" && parts[2] === "preview") {
    const ref = parseRef({ source: url.searchParams.get("source"), id: url.searchParams.get("id") });
    const width = Math.min(1024, Math.max(64, Number(url.searchParams.get("width") ?? 320)));
    const png = await levelPreview(ref, width);
    res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=600" });
    return res.end(png);
  }
  // GET /api/levels/json?source=&id=
  if (method === "GET" && parts[1] === "levels" && parts[2] === "json") {
    const ref = parseRef({ source: url.searchParams.get("source"), id: url.searchParams.get("id") });
    return send(res, 200, await loadLevelJSON(ref));
  }

  // POST /api/sessions {level, config, agent}
  if (method === "POST" && parts[1] === "sessions" && parts.length === 2) {
    const b = await body(req);
    const ref = parseRef(b.level);
    const json = await loadLevelJSON(ref);
    const env = new RollcraftEnv({ id: newID(ref), ref, levelJSON: json, config: b.config as Partial<EnvConfig>, runsDir });
    env.agentInfo = b.agent ?? {};
    sessions.set(env.id, env);
    env.on("step", (step) => { env.marks = []; broadcast(env.id, { type: "step", step, summary: env.summary() }); });
    env.on("frame", (jpeg: Buffer) => broadcastBinary(env.id, jpeg));
    env.on("action", (a) => broadcast(env.id, { type: "action", ...a }));
    const observation = await env.start();
    return send(res, 200, { session_id: env.id, config: env.config, functions: env.functions, observation });
  }
  // GET /api/sessions
  if (method === "GET" && parts[1] === "sessions" && parts.length === 2) return send(res, 200, { sessions: listRuns() });

  if (parts[1] === "sessions" && parts[2]) {
    const id = parts[2];
    const sub = parts[3];
    // GET /api/sessions/:id — the full record (live or from disk)
    if (method === "GET" && !sub) {
      const live = sessions.get(id);
      if (live) live.save();
      const file = join(runsDir, id, "run.json");
      if (!/^[\w.-]+$/.test(id) || !existsSync(file)) throw new HttpError(404, `No run '${id}'`);
      const record = JSON.parse(readFileSync(file, "utf8"));
      return send(res, 200, { ...record, live: !!live });
    }
    if (method === "GET" && sub === "observation") {
      return send(res, 200, session(id).observation(url.searchParams.get("image") !== "0"));
    }
    // GET /api/sessions/:id/state — where everything is now (always available to scripts, whatever include_state says)
    if (method === "GET" && sub === "state") return send(res, 200, session(id).state());
    // GET /api/sessions/:id/steps/:n (n = -1: the last) — one step's record with its frame URLs and measurements
    if (method === "GET" && sub === "steps" && parts[4] !== undefined) {
      const live = sessions.get(id);
      const records: any[] = live ? live.steps : JSON.parse(readFileSync(join(runsDir, id, "run.json"), "utf8")).step_records;
      const n = Number(parts[4]);
      const step = records[n < 0 ? records.length + n : n];
      if (!step) throw new HttpError(404, `No step ${parts[4]}`);
      const dir = `s${String(step.index).padStart(3, "0")}`;
      const frame_urls = Array.from({ length: step.frames ?? 0 }, (_, i) => `/runs/${id}/frames/${dir}/${String(i).padStart(4, "0")}.jpg`);
      return send(res, 200, { ...step, image_url: `/runs/${id}/${step.image}`, frame_urls });
    }
    if (method === "GET" && sub === "functions") {
      const defs = session(id).functions;
      const format = url.searchParams.get("format") ?? "raw";
      return send(res, 200, { functions: format === "anthropic" ? toAnthropicTools(defs) : format === "openai" ? toOpenAITools(defs) : defs });
    }
    // POST /api/sessions/:id/act {name, arguments, meta}
    if (method === "POST" && sub === "act") {
      const b = await body(req);
      if (typeof b.name !== "string") throw new HttpError(400, "Body must be {name, arguments, meta}");
      const env = session(id);
      const result = await env.act({ name: b.name, arguments: b.arguments ?? {} }, b.meta ?? {});
      return send(res, 200, { ok: result.ok, message: result.message, observation: result.observation, step: env.steps.at(-1) });
    }
    // POST /api/sessions/:id/settings {realtime, agent}
    if (method === "POST" && sub === "settings") {
      const b = await body(req);
      const env = session(id);
      if (typeof b.realtime === "boolean") env.config.realtime = b.realtime;
      if (b.agent && typeof b.agent === "object") { env.agentInfo = { ...env.agentInfo, ...b.agent }; env.save(); }
      return send(res, 200, { config: env.config });
    }
    // POST /api/sessions/:id/agent_status {state, text}: the agent's live status (thinking + streamed text)
    if (method === "POST" && sub === "agent_status") {
      const b = await body(req);
      const env = session(id);
      const state = typeof b.state === "string" ? b.state.slice(0, 40) : "idle";
      if (state !== env.agentStatus.state) env.agentStatus.since = Date.now();
      env.agentStatus = { state, text: typeof b.text === "string" ? b.text.slice(-20000) : "", since: env.agentStatus.since };
      broadcast(id, { type: "agent", ...env.agentStatus });
      return send(res, 200, { ok: true });
    }
    // POST /api/sessions/:id/marks {marks: [...]}: shapes drawn over the live view (cleared after the next step)
    if (method === "POST" && sub === "marks") {
      const b = await body(req);
      const env = session(id);
      env.marks = Array.isArray(b.marks) ? b.marks.slice(0, 500) : [];
      broadcast(id, { type: "marks", marks: env.marks });
      return send(res, 200, { ok: true, viewers: env.liveViewers });
    }
    // GET /api/sessions/:id/live — who is watching, pacing, and the agent's status
    if (method === "GET" && sub === "live") {
      const env = session(id);
      return send(res, 200, { viewers: env.liveViewers, realtime: env.config.realtime, realtime_when_watched: env.config.realtime_when_watched, agent: env.agentStatus, marks: env.marks });
    }
    // POST /api/sessions/:id/agent {backend, model, …}: start an agent process on this session
    if (method === "POST" && sub === "agent") {
      session(id);
      return send(res, 200, agentView(startAgent(id, await body(req))));
    }
    // DELETE /api/sessions/:id — ends the live session (its record stays on disk)
    if (method === "DELETE" && !sub) {
      const env = sessions.get(id);
      if (env) { env.save(); env.removeAllListeners(); sessions.delete(id); }
      return send(res, 200, { closed: !!env });
    }
  }

  // GET /api/agents, POST /api/agents/:id/stop
  if (method === "GET" && parts[1] === "agents") return send(res, 200, { agents: [...agentRuns.values()].map(agentView).reverse() });
  if (method === "POST" && parts[1] === "agents" && parts[3] === "stop") {
    const run = agentRuns.get(parts[2]);
    if (!run) throw new HttpError(404, "No such agent run");
    if (run.status === "running") { run.status = "stopped"; run.process.kill("SIGTERM"); }
    return send(res, 200, agentView(run));
  }

  send(res, 404, { error: `No route ${method} ${path}` });
}

// MARK: - Live updates

const watchers = new Map<string, Set<WebSocket>>();

function broadcast(sessionID: string, message: unknown) {
  const set = watchers.get(sessionID);
  if (!set) return;
  const text = JSON.stringify(message);
  for (const ws of set) if (ws.readyState === ws.OPEN) ws.send(text);
}

function broadcastBinary(sessionID: string, data: Buffer) {
  const set = watchers.get(sessionID);
  if (!set) return;
  // Skip clients that are behind rather than queueing frames.
  for (const ws of set) if (ws.readyState === ws.OPEN && ws.bufferedAmount < 2_000_000) ws.send(data, { binary: true });
}

const server = createServer((req, res) => {
  route(req, res).catch((e: Error) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message });
    else res.end();
  });
});

const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
  const id = new URL(req.url ?? "/", "http://x").searchParams.get("session") ?? "";
  let set = watchers.get(id);
  if (!set) watchers.set(id, (set = new Set()));
  set.add(ws);
  // A frame right away, so a newly opened view isn't blank.
  const env = sessions.get(id);
  if (env) {
    env.liveViewers++;
    ws.send(JSON.stringify({ type: "agent", ...env.agentStatus }));
    if (env.marks.length) ws.send(JSON.stringify({ type: "marks", marks: env.marks }));
  }
  if (env) {
    void import("./render").then(({ renderFrame }) => {
      if (ws.readyState === ws.OPEN) ws.send(renderFrame(env.controller.scene, 768).toBuffer("image/jpeg", 70), { binary: true });
    });
  }
  ws.on("close", () => {
    set!.delete(ws);
    if (env) env.liveViewers = Math.max(0, env.liveViewers - 1);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`RollCraft research environment: http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
  console.log(`  runs saved in ${runsDir}`);
  console.log(`  level server ${LevelServer.url}`);
});

const shutdown = () => {
  for (const s of sessions.values()) s.save();
  for (const r of agentRuns.values()) if (r.status === "running") r.process.kill("SIGTERM");
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
