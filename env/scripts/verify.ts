// Sanity check of the environment: plays each level's recorded solution through the same function
// calls an agent makes (as gestures, with humanization off unless --human), and reports which levels win.
//
//   npm run verify                        # bundled levels
//   npm run verify -- --official          # Explore's Official levels from the server
//   npm run verify -- tut-03 tut-07 --human --seed 3
//   (--settle-world: return only once nothing moves, the environment's default; the solutions' timing
//    is reproduced more closely with the default here, "tools")
import "../src/shims";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeLevel } from "../engine/levels/spec";
import { ToolFunction } from "../src/actions";
import { type FunctionCall, RollcraftEnv } from "../src/env";
import { type LevelRef, listBundled, listOfficial, loadLevelJSON } from "../src/levels";

const argv = process.argv.slice(2);
const human = argv.includes("--human");
const settle = argv.includes("--settle-world") ? "world" : "tools";
const seedAt = argv.indexOf("--seed");
const seed = seedAt >= 0 ? Number(argv[seedAt + 1]) : 1;
const wanted = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--seed");
const refs: LevelRef[] = argv.includes("--official")
  ? (await listOfficial()).map((l) => ({ source: "official" as const, id: l.id }))
  : listBundled().filter((l) => l.source === "bundled").map((l) => ({ source: "bundled" as const, id: l.id }));

/** The game's recorded move (world points) as the function call that makes it (screenshot pixels). */
function toCall(action: string, env: RollcraftEnv): FunctionCall | null {
  const colon = action.indexOf(":");
  const id = colon >= 0 ? action.slice(0, colon) : action;
  const n = colon >= 0 ? action.slice(colon + 1).split(",").map(Number) : [];
  const img = (i: number) => env.toImage({ x: n[i], y: n[i + 1] });
  if (id === "wait") return null;
  if (id === "undo") return { name: "undo_last_line", arguments: {} };
  const name = ToolFunction[id];
  switch (id) {
    case "force": {
      const speed = Math.hypot(n[0], n[1]);
      const call: FunctionCall = { name, arguments: { angle: (Math.atan2(n[1], n[0]) * 180) / Math.PI, strength: speed / env.spec.limits.maxPushSpeed } };
      if (n.length === 3) {
        const b = env.controller.scene.balls[n[2]];
        if (b) Object.assign(call.arguments, { ball_x: env.toImage(b.position).x, ball_y: env.toImage(b.position).y });
      }
      return call;
    }
    case "line": {
      const points: number[][] = [];
      for (let i = 0; i + 1 < n.length; i += 2) { const p = img(i); points.push([p.x, p.y]); }
      // Recorded strokes can have more points than a call takes: keep every k-th one (and the last).
      const k = Math.ceil(points.length / 64);
      const kept = points.filter((_, i) => i % k === 0);
      if (kept.at(-1) !== points.at(-1)) kept.push(points.at(-1)!);
      return { name, arguments: { points: kept } };
    }
    case "rocket": return { name, arguments: { ...img(0), angle: n[2] } };
    default: return { name, arguments: { ...img(0) } };
  }
}

const runs = mkdtempSync(join(tmpdir(), "rollcraft-verify-"));
let won = 0;
const fidelity = { total: 0, exact: 0, misses: [] as string[] };
for (const ref of refs) {
  if (wanted.length && !wanted.includes(ref.id)) continue;
  try {
    const json = await loadLevelJSON(ref);
    const spec = decodeLevel(json);
    const env = new RollcraftEnv({
      id: `verify-${ref.id.replace(/[^\w-]/g, "_")}`, ref, levelJSON: json, runsDir: runs,
      config: { settle, settle_min: 0, record_frames: false, max_attempts: 1, max_steps: 60, seed, humanize: { enabled: human } as never },
    });
    await env.start();
    const log: string[] = [];
    // The game's replay runs each move once the balls have rested `wait` seconds (0.8 by default).
    let rest = 0.8;
    for (const action of spec.solution) {
      if (action.startsWith("wait:")) { rest = Math.max(0.4, Number(action.slice(5))); continue; }
      const call = toCall(action, env);
      if (!call) continue;
      for (let i = 0; i < 2400 && env.ballRestTime <= rest && !env.done; i++) await env.advance(1 / 120);
      rest = 0.8;
      const r = await env.act(call);
      log.push(`${call.name}${r.ok ? "" : "✗"}`);
      // Fidelity: with humanization off, the game must record exactly the move that was asked for.
      const did = env.steps.at(-1)!.engine_actions[0];
      if (r.ok && did && !action.startsWith("line:")) {
        const a = action.slice(action.indexOf(":") + 1).split(",").map(Number);
        const b = did.slice(did.indexOf(":") + 1).split(",").map(Number);
        const off = a.length === b.length ? Math.max(...a.map((v, i) => Math.abs(v - b[i]))) : Infinity;
        fidelity.total++;
        if (off <= 1) fidelity.exact++;
        else fidelity.misses.push(`${ref.id} ${action} -> ${did}`);
      }
      if (env.done) break;
    }
    if (!env.done) await env.act({ name: "wait", arguments: { seconds: 15 } });
    if (env.status === "won") won++;
    console.log(`${env.status.padEnd(12)} ${ref.id.padEnd(14)} ${spec.name.padEnd(30)} ${log.join(" ")}`);
  } catch (e) {
    console.log(`ERROR        ${ref.id.padEnd(14)} ${(e as Error).message}`);
  }
}
rmSync(runs, { recursive: true, force: true });
console.log(`${won} won.`);
console.log(`Gesture fidelity (non-line moves recorded as asked, within 1 point): ${fidelity.exact}/${fidelity.total}${human ? " (humanized: misses expected)" : ""}`);
for (const m of fidelity.misses.slice(0, 20)) console.log(`  ${m}`);
console.log("Note: the recorded solutions are timing-sensitive; the web game's own replay (RollCraft_web scripts/verify-*.ts)\nalso does not win all of them. Win counts compare runs; fidelity checks the gesture layer.");
