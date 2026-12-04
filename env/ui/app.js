// RollCraft Agent Lab: choose a level, start a session (by hand or with an agent), watch it live, and
// inspect every function call: what the agent saw, the gesture performed, and what happened.
"use strict";

const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined) e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return e;
};
const svg = (tag, attrs = {}) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

const state = {
  defaults: null,
  source: "bundled",
  levels: [],
  chosen: null,
  run: null, // the open run record
  stepIndex: 0,
  followLatest: true,
  ws: null,
  live: false,
  liveURL: null,
  functions: [],
  manualPoints: [],
  pushBall: null,
  playing: null,
  agentRunID: null,
};

// MARK: - Settings form

const configFields = [
  ["obs_width", "Screenshot width (px)", "number"],
  ["grid", "Coordinate ticks", ["none", "ticks", "lines"]],
  ["hud", "Toolbar strip in screenshot", "bool"],
  ["settle", "Return after an action when", [["world", "nothing moves"], ["tools", "tools usable"]]],
  ["max_steps", "Max steps", "number"],
  ["max_attempts", "Max attempts", "number"],
  ["allow_restart", "Allow restart_level", "bool"],
  ["show_name", "Tell the level's name", "bool"],
  ["show_hint", "Tell the designer's hint", "bool"],
  ["include_state", "Give object positions as text", "bool"],
  ["realtime_when_watched", "Real-time while watched", "bool"],
  ["realtime", "Always real-time", "bool"],
  ["record_frames", "Record frames", "bool"],
  ["seed", "Seed", "number"],
  ["humanize.enabled", "Human-like imperfection", "bool"],
  ["humanize.position_sigma", "· position σ (px)", "number"],
  ["humanize.angle_sigma", "· angle σ (°)", "number"],
  ["humanize.strength_sigma", "· push strength σ", "number"],
  ["humanize.wobble", "· stroke wobble (px)", "number"],
  ["humanize.tremor", "· tremor (px)", "number"],
  ["humanize.corner_rounding", "· corner rounding (px)", "number"],
  ["humanize.draw_speed", "· drawing speed (px/s)", "number"],
];

const getPath = (o, p) => p.split(".").reduce((a, k) => (a ? a[k] : undefined), o);
function setPath(o, p, v) {
  const ks = p.split(".");
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = cur[k] ??= {};
  cur[ks.at(-1)] = v;
}

function buildConfigForm() {
  const form = $("#config-form");
  form.innerHTML = "";
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("lab.config") || "{}"); } catch {}
  for (const [key, label, type] of configFields) {
    const value = getPath(saved, key) ?? getPath(state.defaults, key);
    let input;
    if (type === "bool") input = el("input", { type: "checkbox", "data-key": key, checked: !!value });
    else if (Array.isArray(type)) input = el("select", { "data-key": key }, type.map((t) => { const [v, l] = Array.isArray(t) ? t : [t, t]; return el("option", { value: v, selected: v === value }, l); }));
    else input = el("input", { type: "number", step: "any", "data-key": key, value });
    input.addEventListener("change", () => { try { localStorage.setItem("lab.config", JSON.stringify(readConfig())); } catch {} });
    form.append(el("label", { class: type === "bool" ? "check" : "" }, type === "bool" ? [input, " ", label] : [label, input]));
  }
  form.append(el("button", { class: "small", onclick: (e) => { e.preventDefault(); try { localStorage.removeItem("lab.config"); } catch {} buildConfigForm(); } }, "Reset to defaults"));
}

function readConfig() {
  const out = {};
  for (const input of document.querySelectorAll("#config-form [data-key]")) {
    const key = input.dataset.key;
    let v = input.type === "checkbox" ? input.checked : input.value;
    if (input.type === "number") v = Number(v);
    setPath(out, key, v);
  }
  return out;
}

// MARK: - Levels

async function loadLevels() {
  const list = $("#level-list");
  $("#by-id").hidden = state.source !== "cloud";
  if (state.source === "cloud") { list.innerHTML = ""; return; }
  list.innerHTML = `<div class="muted pad">Loading${state.source === "official" ? " from the level server (may take a moment if it is asleep)" : ""}…</div>`;
  try {
    const { levels } = await api(`/api/levels?source=${state.source}`);
    state.levels = levels;
    list.innerHTML = "";
    let group = null;
    for (const l of levels) {
      if (l.group !== group) { group = l.group; list.append(el("div", { class: "group" }, group)); }
      const item = el("button", { class: "level" + (state.chosen && state.chosen.id === l.id ? " on" : ""), onclick: () => chooseLevel(l, item) },
        el("img", { loading: "lazy", src: `/api/levels/preview?source=${l.source}&id=${encodeURIComponent(l.id)}&width=200`, alt: "" }),
        el("span", { class: "level-name" }, l.name),
        el("span", { class: "level-meta" }, (l.tools || []).join(" · ") || l.id));
      list.append(item);
    }
  } catch (e) {
    list.innerHTML = "";
    list.append(el("div", { class: "error pad" }, e.message));
  }
}

function chooseLevel(l, item) {
  state.chosen = { source: l.source, id: l.id, name: l.name };
  document.querySelectorAll(".level.on").forEach((x) => x.classList.remove("on"));
  item?.classList.add("on");
  $("#level-chosen").textContent = `Chosen: ${l.name} (${l.id})`;
}

function currentLevelRef() {
  if (state.source === "cloud") {
    const id = $("#cloud-id").value.trim();
    return id ? { source: "cloud", id } : null;
  }
  return state.chosen ? { source: state.chosen.source, id: state.chosen.id } : null;
}

function agentSettings() {
  const backend = $("#agent-backend").value;
  const a = { backend, model: $("#agent-model").value.trim(), keep_images: Number($("#agent-history").value) || 0 };
  if (backend === "claude-code") a.budget_usd = Number($("#agent-budget").value) || 0.5;
  if (backend === "anthropic" || backend === "deepseek" || backend === "claude-code") a.effort = $("#agent-effort").value;
  if (backend === "openai") a.base_url = $("#agent-base-url").value.trim() || undefined;
  if (backend === "openai" || backend === "deepseek") a.keep_images = Number($("#agent-history").value) || 0;
  return a;
}

async function startSession(withAgent) {
  $("#start-error").textContent = "";
  const level = currentLevelRef();
  if (!level) { $("#start-error").textContent = "Choose a level first."; return; }
  try {
    const agent = withAgent ? agentSettings() : { backend: "human" };
    const s = await api("/api/sessions", { method: "POST", body: JSON.stringify({ level, config: readConfig(), agent }) });
    if (withAgent) {
      const run = await api(`/api/sessions/${s.session_id}/agent`, { method: "POST", body: JSON.stringify(agent) });
      state.agentRunID = run.id;
    } else {
      state.agentRunID = null;
    }
    await refreshRuns();
    await openRun(s.session_id);
  } catch (e) {
    $("#start-error").textContent = e.message;
  }
}

// MARK: - Runs list

async function refreshRuns() {
  try {
    const { sessions } = await api("/api/sessions");
    const box = $("#runs");
    box.innerHTML = "";
    for (const r of sessions) {
      const who = r.agent?.model || r.agent?.backend || "";
      box.append(el("button", { class: "run-item" + (state.run && state.run.id === r.id ? " on" : ""), onclick: () => openRun(r.id) },
        el("span", { class: `badge ${r.status}` }, r.status.replace("_", " ")),
        el("span", { class: "run-name" }, r.live ? el("span", { class: "dot", title: "live" }) : null, r.level?.name || r.id),
        el("span", { class: "run-meta" }, `${r.steps} steps · ${who} · ${(r.created || "").slice(5, 16).replace("T", " ")}`)));
    }
  } catch (e) {
    console.warn(e);
  }
}

// MARK: - Opening a run

async function openRun(id) {
  stopPlayback();
  closeSocket();
  state.marks = [];
  const run = await api(`/api/sessions/${id}`);
  state.run = run;
  state.followLatest = true;
  state.stepIndex = run.step_records.length - 1;
  state.manualPoints = [];
  state.pushBall = null;
  $("#empty").hidden = true;
  $("#run").hidden = false;
  state.agentStatus = null;
  $("#agent-live").hidden = true;
  $("#realtime").checked = !!run.config.realtime;
  $("#realtime").disabled = !run.live;
  $("#attach-agent").hidden = !run.live;
  $("#close-session").hidden = !run.live;
  renderHeader();
  renderSteps();
  selectStep(state.stepIndex);
  setupManual();
  if (run.live) openSocket(id);
  setLive(run.live);
  findAgentRun();
  refreshRuns();
}

function renderHeader() {
  const r = state.run;
  $("#run-title").textContent = `${r.level?.name ?? "?"}`;
  const agent = r.agent?.model ? `${r.agent.backend}/${r.agent.model}` : r.agent?.backend || "—";
  const h = r.config.humanize.enabled ? "human-like gestures" : "exact gestures";
  $("#run-sub").innerHTML = "";
  $("#run-sub").append(
    el("span", { class: `badge ${r.status}` }, r.status.replace("_", " ")), " ",
    `${r.level?.key} · attempt ${r.attempt}/${r.config.max_attempts} · ${r.step_records.length - 1}/${r.config.max_steps} steps · ${agent} · ${h} · settle: ${r.config.settle} · `,
    el("a", { href: `/runs/${r.id}/run.json`, target: "_blank" }, "run.json"));
}

function describeCall(c) {
  if (!c) return "start";
  const a = c.arguments || {};
  if (c.name === "draw_line") return `draw_line(${(a.points || []).length} points)`;
  const parts = Object.entries(a).map(([k, v]) => `${k}=${typeof v === "number" ? Math.round(v * 100) / 100 : JSON.stringify(v)}`);
  return `${c.name}(${parts.join(", ")})`;
}

function renderSteps() {
  const list = $("#steps");
  list.innerHTML = "";
  state.run.step_records.forEach((s, i) => {
    list.append(el("li", { class: "step" + (i === state.stepIndex ? " on" : "") + (s.ok ? "" : " fail"), onclick: () => { state.followLatest = i === state.run.step_records.length - 1; selectStep(i); } },
      el("span", { class: "idx" }, i),
      el("span", { class: "call" }, describeCall(s.call)),
      el("span", { class: "msg" }, s.message)));
  });
}

function imgURL(step) {
  return `/runs/${state.run.id}/${step.image}`;
}

function selectStep(i) {
  stopPlayback();
  const steps = state.run.step_records;
  i = Math.max(0, Math.min(steps.length - 1, i));
  state.stepIndex = i;
  document.querySelectorAll("#steps .step").forEach((li, k) => li.classList.toggle("on", k === i));
  const step = steps[i];
  const before = steps[Math.max(0, i - 1)];
  $("#img-before").src = imgURL(i === 0 ? step : before);
  $("#left-caption").textContent = i === 0 ? "Start of the level" : `Step ${i}: what the agent saw, and its action`;
  if (!state.live || !state.followLatest || i !== steps.length - 1) showStaticResult(step);
  $("#right-caption").textContent = i === steps.length - 1 && state.run.live ? `Now (after step ${i})` : `After step ${i}`;
  $("#play-frames").disabled = !step.frames;
  drawOverlay(step);
  renderDetail(step);
  drawManualOverlay();
}

function showStaticResult(step) {
  $("#img-after").src = imgURL(step);
}

// MARK: - Overlay of the gesture

function drawOverlay(step) {
  const o = $("#overlay");
  o.innerHTML = "";
  const W = state.run.obs.width;
  const img = $("#img-before");
  const setBox = () => {
    const H = img.naturalWidth ? (img.naturalHeight * W) / img.naturalWidth : state.run.obs.level_height;
    o.setAttribute("viewBox", `0 0 ${W} ${H}`);
  };
  if (img.complete) setBox(); else img.onload = setBox;
  if (!$("#show-overlay").checked || !step.gesture || !step.call) return;
  const k = W / state.run.obs.world.width;
  const g = step.gesture;
  const call = step.call;
  const a = call.arguments || {};
  // What was intended.
  if (call.name === "draw_line" && Array.isArray(a.points)) {
    o.append(svg("polyline", { points: a.points.map((p) => p.join(",")).join(" "), class: "intended" }));
    a.points.forEach((p) => o.append(svg("circle", { cx: p[0], cy: p[1], r: 4, class: "intended-dot" })));
  } else if (call.name === "push" && g.intended?.ball) {
    const b = g.intended.ball;
    const len = Math.min(1, Number(a.strength)) * 380 * k;
    const rad = (Number(a.angle) * Math.PI) / 180;
    o.append(svg("line", { x1: b.x, y1: b.y, x2: b.x + Math.cos(rad) * len, y2: b.y - Math.sin(rad) * len, class: "intended" }));
  } else if (typeof a.x === "number" && typeof a.y === "number") {
    o.append(svg("path", { d: `M${a.x - 10},${a.y}h20M${a.x},${a.y - 10}v20`, class: "intended" }));
    if (call.name === "place_rocket" && typeof a.angle === "number") {
      const rad = (a.angle * Math.PI) / 180;
      o.append(svg("line", { x1: a.x, y1: a.y, x2: a.x + Math.cos(rad) * 60, y2: a.y - Math.sin(rad) * 60, class: "intended" }));
    }
  }
  // What the finger did: one path per touch (down … up).
  let cur = [];
  const flush = () => { if (cur.length > 1) o.append(svg("polyline", { points: cur.map((e) => `${e.x},${e.y}`).join(" "), class: "touch" })); cur = []; };
  for (const e of g.events || []) {
    if (e.kind === "down") { flush(); cur.push(e); o.append(svg("circle", { cx: e.x, cy: e.y, r: 5, class: "down" })); }
    else if (e.kind === "move") cur.push(e);
    else { cur.push(e); flush(); o.append(svg("rect", { x: e.x - 4, y: e.y - 4, width: 8, height: 8, class: "up" })); }
  }
  flush();
  if (Array.isArray(step.meta?.marks)) drawMarks(o, step.meta.marks);
  const label = svg("text", { x: 12, y: 50, class: "tool-label" });
  label.textContent = `${call.name}${g.tool ? ` (tool: ${g.tool})` : ""}${step.ok ? "" : " ✗"}`;
  o.append(label);
}

function renderDetail(step) {
  const d = $("#step-detail");
  d.innerHTML = "";
  const meta = step.meta || {};
  d.append(el("h3", {}, step.index === 0 ? "Start" : `Step ${step.index}: ${step.call?.name}`));
  d.append(el("div", { class: "kv" },
    el("span", {}, "result"), el("span", { class: step.ok ? "ok" : "bad" }, `${step.ok ? "✓" : "✗"} ${step.message}`),
    el("span", {}, "game time"), el("span", {}, `${step.sim_time[0]}–${step.sim_time[1]} s (${step.wall_ms} ms wall)`),
    el("span", {}, "status"), el("span", {}, `${step.status} (${step.phase}), attempt ${step.attempt}`),
    step.engine_actions?.length ? [el("span", {}, "game recorded"), el("code", { class: "wrap" }, step.engine_actions.join("  "))] : null,
    step.measurements ? [el("span", {}, "measured"), el("span", {}, `closest to goal ${step.measurements.min_goal_distance ?? "—"} px · at end ${step.measurements.final_goal_distance ?? "—"} px · ball travel ${step.measurements.ball_travel} px · ${step.measurements.duration} s`)] : null,
    meta.model ? [el("span", {}, "model"), el("span", {}, meta.model)] : null,
    meta.usage ? [el("span", {}, "tokens"), el("span", {}, Object.entries(meta.usage).map(([k, v]) => `${k} ${v}`).join(" · "))] : null,
  ));
  if (meta.reasoning) d.append(el("details", { open: true }, el("summary", {}, "Agent's text"), el("pre", { class: "reasoning" }, meta.reasoning)));
  if (step.call) d.append(el("details", {}, el("summary", {}, "Function call (JSON)"), el("pre", {}, JSON.stringify(step.call, null, 1))));
  if (step.gesture?.events?.length) d.append(el("details", {}, el("summary", {}, `Touch events (${step.gesture.events.length})`), el("pre", {}, step.gesture.events.map((e) => `${e.t.toFixed(3)}s ${e.kind.padEnd(4)} ${e.x}, ${e.y}`).join("\n"))));
}

// MARK: - Replaying an action's frames

function stopPlayback() {
  if (state.playing) { clearInterval(state.playing); state.playing = null; $("#play-frames").textContent = "▶ Replay action"; }
}

function playFrames() {
  if (state.playing) { stopPlayback(); selectStep(state.stepIndex); return; }
  const step = state.run.step_records[state.stepIndex];
  if (!step.frames) return;
  setLive(false);
  const dir = `/runs/${state.run.id}/frames/s${String(step.index).padStart(3, "0")}`;
  const urls = Array.from({ length: step.frames }, (_, i) => `${dir}/${String(i).padStart(4, "0")}.jpg`);
  urls.forEach((u) => { new Image().src = u; });
  let i = 0;
  $("#play-frames").textContent = "■ Stop";
  state.playing = setInterval(() => {
    if (i >= urls.length) { stopPlayback(); showStaticResult(step); return; }
    $("#img-after").src = urls[i++];
  }, 1000 / (state.run.config.frame_fps || 15));
}

// MARK: - Live view

function openSocket(id) {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?session=${encodeURIComponent(id)}`);
  ws.binaryType = "blob";
  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string") {
      if (!state.live || !state.followLatest) return;
      if (state.liveURL) URL.revokeObjectURL(state.liveURL);
      state.liveURL = URL.createObjectURL(ev.data);
      $("#img-after").src = state.liveURL;
      return;
    }
    const msg = JSON.parse(ev.data);
    if (msg.type === "agent") { showAgentStatus(msg); return; }
    if (msg.type === "action") { showPendingAction(msg); return; }
    if (msg.type === "marks") { state.marks = msg.marks || []; drawManualOverlay(); return; }
    if (msg.type === "step" && state.run && state.run.step_records) {
      state.marks = [];
      state.run.step_records[msg.step.index] = msg.step;
      Object.assign(state.run, { status: msg.summary.status, attempt: msg.summary.attempt });
      renderHeader();
      renderSteps();
      if (state.followLatest) selectStep(msg.step.index);
      refreshRuns();
    }
  };
  state.ws = ws;
}

// MARK: - The agent, live

function showAgentStatus(msg) {
  state.agentStatus = msg;
  $("#agent-live").hidden = false;
  const badge = $("#agent-state");
  badge.className = `badge ${msg.state}`;
  badge.textContent = msg.state;
  const box = $("#agent-text");
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 20;
  box.textContent = msg.text || (msg.state === "thinking" ? "…" : "");
  if (atBottom) box.scrollTop = box.scrollHeight;
  updateElapsed();
}

function updateElapsed() {
  const s = state.agentStatus;
  $("#agent-elapsed").textContent = s && s.state === "thinking" ? `${Math.round((Date.now() - s.since) / 1000)} s` : "";
}

function showPendingAction(msg) {
  if (!state.run || msg.index !== state.run.step_records.length) return;
  const list = $("#steps");
  list.querySelector(".step.pending")?.remove();
  list.append(el("li", { class: "step pending" },
    el("span", { class: "idx" }, msg.index),
    el("span", { class: "call" }, describeCall(msg.call)),
    el("span", { class: "msg" }, (msg.meta?.reasoning || "").slice(0, 300))));
  list.scrollTop = list.scrollHeight;
}

function closeSocket() {
  if (state.ws) { state.ws.onmessage = null; state.ws.close(); state.ws = null; }
}

function setLive(on) {
  state.live = on && !!state.run?.live;
  $("#live-btn").classList.toggle("on", state.live);
  if (!state.live && state.run) showStaticResult(state.run.step_records[state.stepIndex]);
}

// MARK: - Playing by hand

async function setupManual() {
  const box = $("#manual");
  box.hidden = !state.run.live;
  if (!state.run.live) return;
  try {
    const { functions } = await api(`/api/sessions/${state.run.id}/functions`);
    state.functions = functions;
  } catch {
    state.functions = state.run.functions || [];
  }
  const sel = $("#fn-select");
  sel.innerHTML = "";
  for (const f of state.functions) sel.append(el("option", { value: f.name }, f.name));
  buildArgs();
}

function currentFunction() {
  return state.functions.find((f) => f.name === $("#fn-select").value);
}

function buildArgs() {
  const f = currentFunction();
  const box = $("#fn-args");
  box.innerHTML = "";
  state.manualPoints = [];
  state.pushBall = null;
  if (!f) return;
  $("#fn-help").textContent = f.description;
  for (const [k, p] of Object.entries(f.parameters.properties)) {
    const input = k === "points" ? el("textarea", { "data-arg": k, rows: 2, placeholder: "[[x, y], …] (click on the right picture)" }) : el("input", { "data-arg": k, type: "number", step: "any" });
    box.append(el("label", {}, `${k}${f.parameters.required.includes(k) ? "" : " (optional)"}`, input));
    input.title = p.description || "";
  }
  $("#fn-hint").textContent = f.name === "push"
    ? "Click the red ball, then where the arrow should end (on the right picture)."
    : f.parameters.properties.points ? "Click points on the right picture, in drawing order."
    : f.parameters.properties.x ? "Click on the right picture to choose the spot." : "";
  drawManualOverlay();
}

function pictureClick(ev) {
  if (!state.run?.live || $("#manual").hidden) return;
  const f = currentFunction();
  if (!f) return;
  const img = $("#img-after");
  const rect = img.getBoundingClientRect();
  const s = state.run.obs.width / rect.width;
  const x = Math.round((ev.clientX - rect.left) * s), y = Math.round((ev.clientY - rect.top) * s);
  const set = (k, v) => { const i = document.querySelector(`[data-arg="${k}"]`); if (i) i.value = v; };
  if (f.name === "push") {
    if (!state.pushBall) { state.pushBall = { x, y }; set("ball_x", x); set("ball_y", y); }
    else {
      const k = state.run.obs.width / state.run.obs.world.width;
      const dx = x - state.pushBall.x, dy = state.pushBall.y - y;
      set("angle", Math.round((Math.atan2(dy, dx) * 180) / Math.PI));
      set("strength", Math.min(1, Math.round((Math.hypot(dx, dy) / (380 * k)) * 100) / 100));
    }
  } else if (f.parameters.properties.points) {
    state.manualPoints.push([x, y]);
    set("points", JSON.stringify(state.manualPoints));
  } else if (f.parameters.properties.x) {
    set("x", x); set("y", y);
    state.manualPoints = [[x, y]];
  }
  drawManualOverlay();
}

function drawManualOverlay() {
  let o = $("#overlay-right");
  // Scaled by width, so it lines up with both live frames (level only) and screenshots (with the toolbar).
  if (!o) { o = svg("svg", { id: "overlay-right", preserveAspectRatio: "xMinYMin slice" }); $("#stage-right").append(o); }
  o.innerHTML = "";
  if (!state.run) return;
  const W = state.run.obs.width;
  const img = $("#img-after");
  const H = img.naturalWidth ? (img.naturalHeight * W) / img.naturalWidth : state.run.obs.level_height;
  o.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const pts = state.manualPoints;
  if (pts.length > 1) o.append(svg("polyline", { points: pts.map((p) => p.join(",")).join(" "), class: "intended" }));
  pts.forEach((p) => o.append(svg("circle", { cx: p[0], cy: p[1], r: 5, class: "intended-dot" })));
  if (state.pushBall) o.append(svg("circle", { cx: state.pushBall.x, cy: state.pushBall.y, r: 8, class: "intended" }));
  if (state.live && state.marks?.length) drawMarks(o, state.marks);
}

// Shapes an agent draws to show its plan (Session.show() in agent/rollcraft.py), in screenshot pixels.
function drawMarks(o, marks) {
  for (const m of marks) {
    const color = typeof m.color === "string" ? m.color.replace(/[^#\w(),. %-]/g, "") : "";
    const style = color ? { style: `stroke:${color};${m.type === "label" ? `fill:${color}` : ""}` } : {};
    const dotStyle = color ? { style: `fill:${color}` } : {};
    if (m.type === "points" && Array.isArray(m.points)) {
      if (m.connect !== false && m.points.length > 1) o.append(svg("polyline", { points: m.points.map((p) => p.join(",")).join(" "), class: "mark", ...style }));
      m.points.forEach((p, i) => {
        o.append(svg("circle", { cx: p[0], cy: p[1], r: 6, class: "mark-dot", ...dotStyle }));
        if (m.numbered !== false) { const t = svg("text", { x: p[0] + 8, y: p[1] - 8, class: "mark-label" }); t.textContent = String(i + 1); o.append(t); }
      });
    } else if (m.type === "arrow") {
      const [x1, y1, x2, y2] = m.from && m.to ? [...m.from, ...m.to] : [];
      if (x1 === undefined) continue;
      const a = Math.atan2(y2 - y1, x2 - x1), h = 14;
      o.append(svg("path", { d: `M${x1},${y1}L${x2},${y2}M${x2 - h * Math.cos(a - 0.45)},${y2 - h * Math.sin(a - 0.45)}L${x2},${y2}L${x2 - h * Math.cos(a + 0.45)},${y2 - h * Math.sin(a + 0.45)}`, class: "mark", ...style }));
    } else if (m.type === "circle" && m.center) {
      o.append(svg("circle", { cx: m.center[0], cy: m.center[1], r: m.radius || 20, class: "mark", ...style }));
    } else if (m.type === "box" && Array.isArray(m.box)) {
      const [l, t, r, b] = m.box;
      o.append(svg("rect", { x: l, y: t, width: r - l, height: b - t, class: "mark", ...style }));
    }
    if (m.label) {
      const at = m.at || m.center || m.to || m.points?.[0] || (m.box ? [m.box[0], m.box[1]] : [12, 80]);
      const t = svg("text", { x: at[0] + 10, y: at[1] - (m.type === "points" ? 32 : 12), class: "mark-label", ...(color ? { style: `fill:${color}` } : {}) });
      t.textContent = String(m.label).slice(0, 200);
      o.append(t);
    }
  }
}

async function sendManual() {
  const f = currentFunction();
  if (!f) return;
  const args = {};
  try {
    for (const input of document.querySelectorAll("#fn-args [data-arg]")) {
      if (input.value === "") continue;
      args[input.dataset.arg] = input.tagName === "TEXTAREA" ? JSON.parse(input.value) : Number(input.value);
    }
  } catch {
    $("#fn-result").textContent = "points must be JSON, like [[100, 200], [300, 200]]";
    return;
  }
  $("#fn-send").disabled = true;
  $("#fn-result").textContent = "…";
  try {
    const r = await api(`/api/sessions/${state.run.id}/act`, { method: "POST", body: JSON.stringify({ name: f.name, arguments: args, meta: { by: "human (UI)" } }) });
    $("#fn-result").textContent = `${r.ok ? "✓" : "✗"} ${r.message}`;
    state.followLatest = true;
    buildArgs();
  } catch (e) {
    $("#fn-result").textContent = e.message;
  } finally {
    $("#fn-send").disabled = false;
  }
}

// MARK: - Agent process

async function findAgentRun() {
  const { agents } = await api("/api/agents").catch(() => ({ agents: [] }));
  const mine = agents.find((a) => a.session === state.run?.id);
  state.agentRunID = mine ? mine.id : null;
  $("#agent-log-box").hidden = !mine;
  if (mine) {
    $("#agent-log").textContent = mine.log.join("\n") + (mine.status !== "running" ? `\n[${mine.status}${mine.exitCode !== null ? `, exit ${mine.exitCode}` : ""}]` : "");
    $("#agent-log").scrollTop = $("#agent-log").scrollHeight;
    $("#stop-agent").hidden = mine.status !== "running";
  }
}

// MARK: - Wiring

async function init() {
  const info = await api("/api/info");
  state.defaults = info.defaults;
  $("#server-info").textContent = `levels: ${info.level_server.replace(/^https?:\/\//, "")}`;
  buildConfigForm();
  loadLevels();
  refreshRuns();
  // /?run=<session id> opens that run (live or recorded).
  const wanted = new URLSearchParams(location.search).get("run");
  if (wanted) openRun(wanted).catch((e) => console.warn(e));
  setInterval(refreshRuns, 5000);
  setInterval(updateElapsed, 1000);
  setInterval(() => { if (state.run?.live || state.agentRunID) findAgentRun(); }, 2000);

  document.querySelectorAll("#source-tabs button").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll("#source-tabs button").forEach((x) => x.classList.toggle("on", x === b));
    state.source = b.dataset.source;
    loadLevels();
  }));
  $("#agent-backend").addEventListener("change", () => {
    const backend = $("#agent-backend").value;
    const compat = backend === "openai" || backend === "deepseek";
    $("#base-url-row").hidden = backend !== "openai";
    $("#history-row").hidden = !compat;
    $("#effort-row").hidden = backend !== "anthropic" && backend !== "deepseek" && backend !== "claude-code";
    $("#budget-row").hidden = backend !== "claude-code";
    $("#agent-effort").value = backend === "claude-code" ? "low" : "high";
    $("#agent-model").value = { anthropic: "claude-opus-5-5", "claude-code": "haiku", deepseek: "deepseek-flash", openai: "Qwen/Qwen2.5-VL-72B-Instruct" }[backend];
  });
  $("#start-manual").addEventListener("click", () => startSession(false));
  $("#start-agent").addEventListener("click", () => startSession(true));
  $("#refresh-runs").addEventListener("click", refreshRuns);
  $("#show-overlay").addEventListener("change", () => drawOverlay(state.run.step_records[state.stepIndex]));
  $("#play-frames").addEventListener("click", playFrames);
  $("#live-btn").addEventListener("click", () => { setLive(!state.live); if (state.live) state.followLatest = true; });
  $("#realtime").addEventListener("change", (e) => api(`/api/sessions/${state.run.id}/settings`, { method: "POST", body: JSON.stringify({ realtime: e.target.checked }) }));
  $("#close-session").addEventListener("click", async () => { await api(`/api/sessions/${state.run.id}`, { method: "DELETE" }); openRun(state.run.id); });
  $("#attach-agent").addEventListener("click", async () => {
    try {
      const run = await api(`/api/sessions/${state.run.id}/agent`, { method: "POST", body: JSON.stringify(agentSettings()) });
      state.agentRunID = run.id;
      await api(`/api/sessions/${state.run.id}/settings`, { method: "POST", body: JSON.stringify({ agent: agentSettings() }) });
      findAgentRun();
    } catch (e) { alert(e.message); }
  });
  $("#stop-agent").addEventListener("click", async () => { if (state.agentRunID) { await api(`/api/agents/${state.agentRunID}/stop`, { method: "POST" }); findAgentRun(); } });
  $("#fn-select").addEventListener("change", buildArgs);
  $("#fn-send").addEventListener("click", sendManual);
  $("#fn-clear").addEventListener("click", () => { state.manualPoints = []; state.pushBall = null; buildArgs(); });
  $("#img-after").addEventListener("click", pictureClick);
  $("#img-after").addEventListener("load", drawManualOverlay);
  document.addEventListener("keydown", (e) => {
    if (!state.run || ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") { state.followLatest = false; selectStep(state.stepIndex - 1); e.preventDefault(); }
    if (e.key === "ArrowRight" || e.key === "ArrowDown") { state.followLatest = state.stepIndex + 1 >= state.run.step_records.length - 1; selectStep(state.stepIndex + 1); e.preventDefault(); }
  });
}

init().catch((e) => { document.body.prepend(el("div", { class: "error pad" }, `Could not reach the environment server: ${e.message}`)); });
