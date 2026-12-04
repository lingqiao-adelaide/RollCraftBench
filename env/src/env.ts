// One play session of one level: the agent calls functions, the environment performs them as touch
// gestures in the real game engine, lets the physics run until things settle, and answers with a
// screenshot and a short text. Every step is recorded (with the gesture's touch events and frames of
// what happened) in runs/<id>/ for the UI and for later analysis.
import { setEngineClock } from "./shims";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PushMaxArrow, RocketSize } from "../engine/game/constants";
import { GameController } from "../engine/game/controller";
import { type Point, World } from "../engine/game/geom";
import type { RocketNode } from "../engine/game/objects";
import { ToolRegistry } from "../engine/game/registry";
import { Step } from "../engine/game/scene";
import type { Json } from "../engine/levels/json";
import { type LevelSpec, decodeLevel } from "../engine/levels/spec";
import { ProgressStore } from "../engine/stores/progress";
import { type FunctionDef, FunctionTool, ToolFunction, functionsFor } from "./actions";
import { DefaultHumanize, GestureMaker, type HumanizeConfig, Rng, type TouchEvent } from "./gestures";
import { type LevelRef, levelKey } from "./levels";
import { type GridStyle, type HudInfo, playHeight, renderFrame, renderObservation } from "./render";
import { type GameState, gameState, stateText, tagLevelObjects } from "./state";
import { measureAction, sampleBalls, type Measurements, type TrajectorySample } from "./measure";

export interface EnvConfig {
  /** Screenshot width in pixels (the level is 4:3; the toolbar strip adds a little below). */
  obs_width: number;
  /** Coordinate ticks drawn on the screenshot's edges ("lines" also draws faint lines). */
  grid: GridStyle;
  /** The toolbar strip (tools left, attempt, step, status) below the level. */
  hud: boolean;
  humanize: HumanizeConfig;
  seed: number;
  max_steps: number;
  max_attempts: number;
  allow_restart: boolean;
  /**
   * When an action's result is returned (the game is paused while the agent thinks):
   * "world": once nothing moves any more (and the tools can be used);
   * "tools": as soon as the game lets the player use a tool again (the ball has rested 0.35 s), even if
   * other things are still moving, so timing-dependent moves are possible (use `wait` to watch longer).
   */
  settle: "world" | "tools";
  /** After an action, the longest the environment waits for that (game seconds). */
  settle_timeout: number;
  /** After an action, the environment waits at least this long (game seconds). */
  settle_min: number;
  /** Always run the physics at real speed (to watch); otherwise as fast as possible… */
  realtime: boolean;
  /** …except while the UI is watching the session live: then at real speed. */
  realtime_when_watched: boolean;
  /** Record frames of each action for replay in the UI. */
  record_frames: boolean;
  frame_fps: number;
  frame_width: number;
  /** Also give the agent object positions as text (privileged information; off for a pure-vision test). */
  include_state: boolean;
  /** Tell the agent the level's name and the designer's hint. */
  show_name: boolean;
  show_hint: boolean;
}

export const DefaultConfig: EnvConfig = {
  obs_width: 1024,
  grid: "ticks",
  hud: true,
  humanize: { ...DefaultHumanize },
  seed: 1,
  max_steps: 40,
  max_attempts: 3,
  allow_restart: true,
  settle: "world",
  settle_timeout: 20,
  settle_min: 0.3,
  realtime: false,
  realtime_when_watched: true,
  record_frames: true,
  frame_fps: 15,
  frame_width: 512,
  include_state: false,
  show_name: true,
  show_hint: false,
};

export function mergeConfig(partial: Partial<EnvConfig> | undefined): EnvConfig {
  const p = partial ?? {};
  return { ...DefaultConfig, ...p, humanize: { ...DefaultHumanize, ...(p.humanize ?? {}) } };
}

export type Status =
  /** The agent can act. */
  | "playing"
  /** The attempt was lost; the agent can restart (if attempts are left). */
  | "attempt_lost"
  | "won"
  /** Lost and out of attempts. */
  | "lost"
  /** Out of steps. */
  | "out_of_steps";

const isDone = (s: Status) => s === "won" || s === "lost" || s === "out_of_steps";

export interface FunctionCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface StepRecord {
  index: number;
  attempt: number;
  call: FunctionCall | null;
  /** Anything the agent attaches (its reasoning text, model name, token use…). */
  meta: Record<string, unknown>;
  ok: boolean;
  message: string;
  /** The touch events performed, in screenshot pixels, and the toolbar tool chosen first. */
  gesture: { tool: string | null; events: TouchEvent[]; intended?: unknown } | null;
  /** The move as the game recorded it (its replay format, in world points), e.g. "line:300,400,…". */
  engine_actions: string[];
  sim_time: [number, number];
  wall_ms: number;
  status: Status;
  phase: string;
  image: string;
  frames: number;
  /** Measurements while the action ran (see Measurements). */
  measurements?: Measurements;
}


export interface Observation {
  /** PNG, base64. */
  image: string;
  image_width: number;
  image_height: number;
  /** Height of the level area (the toolbar strip is below it). */
  level_height: number;
  text: string;
  status: Status;
  done: boolean;
  won: boolean;
  step: number;
  attempt: number;
  phase: string;
  inventory: Record<string, number>;
  state?: GameState;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const yieldLoop = () => new Promise((r) => setImmediate(r));

export class RollcraftEnv extends EventEmitter {
  readonly id: string;
  readonly ref: LevelRef;
  readonly levelJSON: Json;
  readonly spec: LevelSpec;
  readonly config: EnvConfig;
  readonly dir: string;
  readonly created = new Date().toISOString();
  /** What the agent says it is doing (thinking, with its streamed text), relayed to the UI. */
  agentStatus: { state: string; text: string; since: number } = { state: "idle", text: "", since: Date.now() };
  /** How many UI views are watching live (frames are only rendered for them when > 0). */
  liveViewers = 0;
  /** Who is playing (set by whoever creates the session, e.g. the agent's model). */
  agentInfo: Record<string, unknown> = {};
  /** What the agent asked the UI to draw on the live view (its plan, key points…); cleared after each step. */
  marks: unknown[] = [];

  controller!: GameController;
  status: Status = "playing";
  attempt = 1;
  steps: StepRecord[] = [];
  simTime = 0;
  private rng: Rng;
  private busy = false;
  private frameBuffer: Buffer[] | null = null;
  private nextFrameAt = 0;
  private trajectory: TrajectorySample[] | null = null;
  private nextSampleAt = 0;
  private actionStart = 0;
  private lastLiveFrame = 0;
  private lastMessage = "";
  /** The scale from world points to screenshot pixels. */
  readonly k: number;
  readonly levelHeight: number;

  constructor(o: { id: string; ref: LevelRef; levelJSON: Json; config?: Partial<EnvConfig>; runsDir: string }) {
    super();
    this.id = o.id;
    this.ref = o.ref;
    this.levelJSON = o.levelJSON;
    this.spec = decodeLevel(o.levelJSON);
    tagLevelObjects(this.spec);
    this.config = mergeConfig(o.config);
    this.rng = new Rng(this.config.seed);
    this.k = this.config.obs_width / World.width;
    this.levelHeight = playHeight(this.config.obs_width);
    this.dir = join(o.runsDir, o.id);
    mkdirSync(join(this.dir, "img"), { recursive: true });
  }

  // MARK: - Coordinates

  /** Screenshot pixels (y down) to world points (y up). */
  toWorld(x: number, y: number): Point {
    return { x: x / this.k, y: (this.levelHeight - y) / this.k };
  }

  toImage(p: Point): Point {
    return { x: Math.round(p.x * this.k * 10) / 10, y: Math.round((this.levelHeight - p.y * this.k) * 10) / 10 };
  }

  get functions(): FunctionDef[] {
    return functionsFor(this.spec.inventory, this.spec.limits, (w) => w * this.k, {
      allowRestart: this.config.allow_restart && this.config.max_attempts > 1,
      pushMaxArrow: PushMaxArrow,
    });
  }

  get done(): boolean {
    return isDone(this.status);
  }

  // MARK: - Starting

  async start(): Promise<Observation> {
    this.newController();
    await this.settle();
    const obs = this.record({ call: null, meta: {}, ok: true, message: "Level started.", gesture: null, engine: [], t0: 0, wall: 0 });
    return obs;
  }

  private newController() {
    this.controller = new GameController(this.spec, { store: new ProgressStore(false), mode: "custom" });
    this.prepareScene();
  }

  /** The view is the screenshot's size, so sizes that depend on the screen (the rocket's handle, how far a
   *  rivet snaps) are as for a person playing on a screen that size. */
  private prepareScene() {
    const scene = this.controller.scene;
    scene.viewSize = { width: this.config.obs_width, height: this.levelHeight };
    scene.zoom = 1;
    scene.applyCamera();
  }

  // MARK: - Running the simulation

  private stepOnce() {
    setEngineClock(() => this.simTime);
    this.controller.scene.step(Step);
    this.simTime += Step;
    if (this.frameBuffer && this.simTime >= this.nextFrameAt) {
      this.nextFrameAt += 1 / this.config.frame_fps;
      this.frameBuffer.push(renderFrame(this.controller.scene, this.config.frame_width).toBuffer("image/jpeg", 75));
    }
    if (this.trajectory && this.simTime >= this.nextSampleAt) {
      this.nextSampleAt += 1 / this.config.frame_fps;
      this.trajectory.push(this.sampleBalls());
    }
    if (this.liveViewers > 0) {
      const now = performance.now();
      if (now - this.lastLiveFrame > 1000 / 20) {
        this.lastLiveFrame = now;
        this.emit("frame", renderFrame(this.controller.scene, 768).toBuffer("image/jpeg", 70));
      }
    }
  }

  /** Whether the game runs at real speed right now. */
  get paced(): boolean {
    return this.config.realtime || (this.config.realtime_when_watched && this.liveViewers > 0);
  }

  /** Steps the game until `until()` or `seconds` of game time have passed; at real speed when `paced`. */
  private async run(seconds: number, until: () => boolean = () => false) {
    const start = this.simTime;
    let anchor: { sim: number; wall: number } | null = null;
    let n = 0;
    while (this.simTime - start < seconds && !until()) {
      this.stepOnce();
      n++;
      if (this.paced) {
        // Re-anchored whenever pacing starts (e.g. someone opens the live view mid-action).
        anchor ??= { sim: this.simTime, wall: performance.now() };
        const ahead = (this.simTime - anchor.sim) * 1000 - (performance.now() - anchor.wall);
        if (ahead > 4) await sleep(ahead);
      } else {
        anchor = null;
        if (n % 240 === 0) await yieldLoop();
      }
    }
  }

  /** For scripts (the verifier): how long every ball has been at rest, in game seconds. */
  get ballRestTime(): number {
    return (this.controller.scene as unknown as { ballRestTime: number }).ballRestTime;
  }

  /** For scripts: steps the game for `seconds` (any length), outside the step record. */
  async advance(seconds: number) {
    await this.run(seconds, () => this.over);
  }

  private get over(): boolean {
    const k = this.controller.phase.kind;
    return k === "won" || k === "lost";
  }

  /** Waits until the attempt is over, or the tools can be used and nothing is moving any more. */
  private async settle(minSeconds = this.config.settle_min) {
    const t0 = this.simTime;
    const world = this.config.settle === "world";
    // Out of tools: run on until the game itself decides the attempt (won, or lost once all is still).
    const outOfTools = () => this.controller.totalSupply === 0;
    await this.run(this.config.settle_timeout, () =>
      this.over ||
      (!outOfTools() && this.simTime - t0 >= minSeconds && this.controller.canUseTools && (!world || this.controller.scene.isSettled)));
  }

  private async untilToolsUsable(limit = 10): Promise<boolean> {
    await this.run(limit, () => this.over || this.controller.canUseTools);
    return this.controller.canUseTools;
  }

  /** Performs touch events (world points), stepping the game between them as time passes. */
  private async perform(events: TouchEvent[], relativeTo: (() => Point) | null = null): Promise<TouchEvent[]> {
    const t0 = this.simTime;
    const id = 1;
    const done: TouchEvent[] = [];
    for (const e of events) {
      await this.run(Math.max(0, t0 + e.t - this.simTime));
      const scene = this.controller.scene;
      const o = relativeTo ? relativeTo() : { x: 0, y: 0 };
      const p = { x: e.x + o.x, y: e.y + o.y };
      done.push({ ...e, ...p });
      if (e.kind === "down") scene.touchBegan(id, p);
      else if (e.kind === "move") scene.touchMoved(id, p);
      else scene.touchEnded(id, p);
    }
    return done;
  }

  // MARK: - Acting

  async act(call: FunctionCall, meta: Record<string, unknown> = {}): Promise<{ ok: boolean; message: string; observation: Observation }> {
    if (this.busy) throw new Error("The session is busy with another action.");
    this.busy = true;
    this.emit("action", { index: this.steps.length, call, meta });
    const wall = performance.now();
    const t0 = this.simTime;
    this.frameBuffer = this.config.record_frames ? [] : null;
    this.nextFrameAt = this.simTime;
    this.trajectory = [];
    this.nextSampleAt = this.simTime;
    this.actionStart = this.simTime;
    let result: { ok: boolean; message: string; gesture: StepRecord["gesture"]; engine: string[] };
    try {
      result = await this.dispatch(call);
    } catch (e) {
      result = { ok: false, message: `Error: ${(e as Error).message}`, gesture: null, engine: [] };
    } finally {
      this.busy = false;
    }
    const observation = this.record({ call, meta, ok: result.ok, message: result.message, gesture: result.gesture, engine: result.engine, t0, wall: performance.now() - wall });
    return { ok: result.ok, message: result.message, observation };
  }

  private async dispatch(call: FunctionCall): Promise<{ ok: boolean; message: string; gesture: StepRecord["gesture"]; engine: string[] }> {
    const fail = (message: string) => ({ ok: false, message, gesture: null, engine: [] as string[] });
    if (this.done) return fail(`The episode is over (${this.status}).`);
    const names = this.functions.map((f) => f.name);
    if (!names.includes(call.name)) return fail(`Unknown function '${call.name}'. Available: ${names.join(", ")}.`);
    const args = call.arguments ?? {};
    const num = (key: string, required = true): number | null => {
      const v = args[key];
      if (v === undefined || v === null) {
        if (required) throw new Error(`Missing number '${key}'.`);
        return null;
      }
      const n = typeof v === "string" ? Number(v) : v;
      if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`'${key}' must be a number.`);
      return n;
    };

    if (call.name === "restart_level") {
      if (this.attempt >= this.config.max_attempts) return fail(`No attempts left (${this.config.max_attempts} allowed).`);
      this.controller.restart();
      this.prepareScene();
      this.attempt++;
      this.status = "playing";
      await this.settle();
      return { ok: true, message: `Restarted: attempt ${this.attempt} of ${this.config.max_attempts}.`, gesture: { tool: null, events: [] }, engine: [] };
    }
    if (this.status === "attempt_lost") return fail("This attempt is over (out of tools and everything stopped). Call restart_level to try again.");

    if (call.name === "wait") {
      const s = Math.min(30, Math.max(0.5, num("seconds")!));
      await this.run(s, () => this.over);
      return { ok: true, message: `Waited ${Math.round(s * 10) / 10} s.`, gesture: null, engine: [] };
    }

    if (call.name === "undo_last_line") {
      const c = this.controller;
      const tool = c.retryableTool;
      if (!tool || c.retriesLeft(tool) <= 0) return fail("Nothing to take back: the redraw button is only available right after drawing a line (not joined to a rivet), with redraws left.");
      c.retryLastTool();
      await this.settle();
      return { ok: true, message: `Took back the last line; the world was rewound. Redraws left this attempt: ${c.retriesLeft(tool)}.`, gesture: { tool: null, events: [] }, engine: ["undo"] };
    }

    // A tool: wait until the tools are usable, choose it in the toolbar, then do its gesture.
    const toolID = FunctionTool[call.name];
    const c = this.controller;
    if (c.supply(toolID) <= 0) return fail(`No ${ToolRegistry.info(toolID)?.title ?? toolID} left.`);
    if (!c.canUseTools && !(await this.untilToolsUsable())) {
      if (this.over) return fail("The attempt ended before the tool could be used.");
      return fail("The tools are locked because the ball is still moving. Try wait first.");
    }
    if (c.selectedTool !== toolID) c.select(toolID);
    const before = { supply: c.supply(toolID), recorded: c.scene.recordedActions.length };
    const n = this.noise();
    const g = new GestureMaker(n, this.rng);
    const scene = c.scene;
    let events: TouchEvent[] = [];
    let intended: unknown;
    let note = "";
    let relative: (() => Point) | null = null;

    switch (call.name) {
      case "push": {
        const angle = num("angle")!;
        const asked = num("strength")!;
        if (!(asked > 0)) return fail("strength must be between 0.06 and 1.");
        const strength = Math.min(1, Math.max(0.06, asked));
        const bx = num("ball_x", false), by = num("ball_y", false);
        const hint = bx !== null && by !== null ? this.toWorld(bx, by) : null;
        const ball = hint ? scene.nearestBall(hint) : scene.isPushable(0) ? { index: 0, node: scene.balls[0] } : scene.nearestBall({ x: 0, y: 0 });
        if (!ball) return fail("There is no red ball to push.");
        // The drag is made relative to the ball, as a person keeps the arrow on the ball while aiming
        // (a resting ball can still creep a few points).
        const origin = ball.node.position;
        const zero = { x: 0, y: 0 };
        events = g.drag(zero, g.pushTip(zero, angle, strength, PushMaxArrow));
        relative = () => ball.node.position;
        intended = { ball: this.toImage(origin), angle, strength };
        break;
      }
      case "draw_line": {
        const raw = args.points;
        if (!Array.isArray(raw) || raw.length < 2 || raw.length > 64) return fail("points must be a list of 2 to 64 [x, y] pairs.");
        const pts = raw.map((p, i) => {
          if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => typeof v === "number" && Number.isFinite(v))) throw new Error(`points[${i}] must be [x, y].`);
          return this.toWorld(p[0], p[1]);
        });
        events = g.stroke(pts);
        intended = raw;
        break;
      }
      case "place_rocket": {
        const at = this.toWorld(num("x")!, num("y")!);
        events = g.tap(at);
        intended = { x: args.x, y: args.y, angle: args.angle };
        break;
      }
      default: {
        // place_block, place_ball, place_tnt, place_rivet, place_clock: a tap where it should go.
        const at = this.toWorld(num("x")!, num("y")!);
        events = g.tap(at);
        intended = { x: args.x, y: args.y };
      }
    }

    const allEvents = await this.perform(events, relative);
    const used = c.supply(toolID) < before.supply || scene.recordedActions.length > before.recorded;

    if (used && call.name === "place_rocket") {
      // Turn it by its handle, once the tools can be used again.
      const target = g.aimAngle(num("angle")!);
      const turned = await this.aimRocket(target, g, allEvents);
      note = turned;
    }

    const engine = c.scene === scene ? scene.recordedActions.slice(before.recorded).filter((a) => !a.startsWith("wait:")) : [];
    const gesture = { tool: toolID, events: allEvents.map((e) => ({ ...e, ...this.toImage(e) })), intended };
    if (!used) {
      await this.settle();
      return { ok: false, message: this.whyNot(call.name), gesture, engine };
    }
    await this.settle();
    return { ok: true, message: this.describeUse(call.name, engine, note), gesture, engine };
  }

  /** Drags the just-placed rocket's handle round to `targetDeg` (the short way, else the long way). */
  private async aimRocket(targetDeg: number, g: GestureMaker, log: TouchEvent[]): Promise<string> {
    const deg = (r: RocketNode) => (r.rotation * 180) / Math.PI;
    const norm = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;
    if (!(await this.untilToolsUsable())) return " The rocket could not be turned (things kept moving).";
    const scene = this.controller.scene;
    const rocket = scene.aimingRocket;
    if (!rocket) return "";
    const handleLength = Math.max(RocketSize.width / 2 + 40, 70 * scene.cameraScale);
    for (const direction of [1, -1]) {
      const current = deg(rocket);
      let delta = norm(targetDeg - current);
      if (Math.abs(delta) < 2.5) break;
      if (direction === -1) delta = delta > 0 ? delta - 360 : delta + 360;
      const handle = { x: rocket.x + rocket.direction.x * handleLength, y: rocket.y + rocket.direction.y * handleLength };
      const events = await this.perform(g.arc(rocket.position, handleLength, current, current + delta, handle));
      log.push(...events.map((e) => ({ ...e, t: e.t + (log.at(-1)?.t ?? 0) + 0.2 })));
      if (!(await this.untilToolsUsable(5))) break;
    }
    const final = norm(deg(rocket));
    return Math.abs(norm(final - targetDeg)) > 3
      ? ` It could only be turned to ${Math.round(final)}° (something is in the way).`
      : ` It points at ${Math.round(final)}°.`;
  }

  private noise() {
    const h = this.config.humanize;
    const w = (px: number) => px / this.k;
    return {
      enabled: h.enabled,
      position: w(h.position_sigma),
      angleDeg: h.angle_sigma,
      strength: h.strength_sigma,
      wobble: w(h.wobble),
      tremor: w(h.tremor),
      corner: w(h.corner_rounding),
      speed: w(h.draw_speed),
    };
  }

  private whyNot(name: string): string {
    switch (name) {
      case "push": return "Nothing happened: the drag was too short, or it didn't start on a red ball.";
      case "draw_line": return "No line was drawn: the stroke must start on free space (or on a rivet) and needs room to run before it hits something.";
      case "place_ball": return "No ball was placed: the spot is off the level, in a red no-drop zone, too close to the goal, or not free.";
      case "place_rivet": return "No rivet was placed: the spot is not free (and not on a drawn line), is in a no-drop zone, or already has a rivet.";
      default: return "Nothing was placed: that spot is not free (it overlaps something) or is outside the level.";
    }
  }

  private describeUse(name: string, engine: string[], note: string): string {
    const last = engine.at(-1) ?? "";
    const nums = last.includes(":") ? last.slice(last.indexOf(":") + 1).split(",").map(Number) : [];
    const at = (i: number) => this.toImage({ x: nums[i], y: nums[i + 1] });
    const fmt = (p: Point) => `(${Math.round(p.x)}, ${Math.round(p.y)})`;
    switch (name) {
      case "push": {
        const speed = Math.hypot(nums[0], nums[1]);
        const angle = (Math.atan2(nums[1], nums[0]) * 180) / Math.PI;
        return `Pushed at ${Math.round(angle)}° with ${Math.round((100 * speed) / this.spec.limits.maxPushSpeed)}% strength.`;
      }
      case "draw_line": {
        const pts: Point[] = [];
        for (let i = 0; i + 1 < nums.length; i += 2) pts.push(at(i));
        let length = 0;
        for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        return `Drew a line from ${fmt(pts[0])} to ${fmt(pts[pts.length - 1])}, ${Math.round(length)} px long (stops early where the ink ran out or it hit something).`;
      }
      case "place_rocket": return `Placed a rocket at ${fmt(at(0))}.${note}`;
      default: {
        const what = { place_block: "a block", place_ball: "a blue ball", place_tnt: "TNT", place_rivet: "a rivet", place_clock: "a clock" }[name] ?? "it";
        return `Placed ${what} at ${fmt(at(0))}.`;
      }
    }
  }

  // MARK: - Observations and the record

  private updateStatus() {
    const k = this.controller.phase.kind;
    if (k === "won") this.status = "won";
    else if (k === "lost") this.status = this.config.allow_restart && this.attempt < this.config.max_attempts ? "attempt_lost" : "lost";
    if (!isDone(this.status) && this.steps.length >= this.config.max_steps + 1) this.status = "out_of_steps";
  }

  private hud(): HudInfo {
    const c = this.controller;
    const lineRetries = this.spec.inventory.line !== undefined && this.spec.limits.lineRedraws > 0 ? c.retriesLeft("line") : null;
    return {
      tools: c.availableTools.map((t) => ({ title: t.title, count: c.supply(t.id), selected: false })),
      attempt: this.attempt,
      maxAttempts: this.config.max_attempts,
      step: this.steps.length - 1,
      maxSteps: this.config.max_steps,
      status: this.statusWord(),
      redrawsLeft: lineRetries,
    };
  }

  private statusWord(): string {
    switch (this.status) {
      case "won": return "WON";
      case "lost": return "LOST";
      case "attempt_lost": return "attempt lost";
      case "out_of_steps": return "out of steps";
      default: return this.controller.canUseTools ? "ready" : "moving";
    }
  }

  /** The text the agent gets with each screenshot. */
  private text(): string {
    const c = this.controller;
    const lines: string[] = [];
    if (this.config.show_name) lines.push(`Level: "${this.spec.name}"`);
    if (this.config.show_hint && this.spec.hint) lines.push(`Hint: ${this.spec.hint}`);
    lines.push(`Attempt ${this.attempt} of ${this.config.max_attempts}; step ${this.steps.length - 1} of ${this.config.max_steps}.`);
    const tools = c.availableTools.map((t) => `${ToolFunction[t.id]} ×${c.supply(t.id)}`).join(", ");
    lines.push(`Tools left: ${tools || "none"}.`);
    if (this.spec.inventory.line !== undefined && this.spec.limits.lineRedraws > 0) lines.push(`Line redraws left this attempt: ${c.retriesLeft("line")}${c.retryableTool === "line" ? " (undo_last_line is available now)" : ""}.`);
    const status = {
      playing: c.canUseTools ? (c.scene.isSettled ? "Everything has settled; you can act." : "You can act (some things are still moving).") : "Things are still moving; tools are locked.",
      attempt_lost: "This attempt is lost: no tools left and the ball didn't reach the goal. Call restart_level to try again.",
      won: "The ball reached the goal: level solved!",
      lost: "Lost: no attempts left.",
      out_of_steps: "Out of steps.",
    }[this.status];
    lines.push(`Status: ${status}`);
    return lines.join("\n");
  }

  /** Where everything is, in screenshot pixels (given to the agent only with `include_state`). */
  state(): GameState {
    return gameState(this.controller.scene, this.spec, this.levelJSON, { k: this.k, levelHeight: this.levelHeight });
  }

  private sampleBalls(): TrajectorySample {
    return sampleBalls(this.state(), this.simTime - this.actionStart);
  }

  /** The measurements of the action that just ended (null outside an action). */
  private measure(): Measurements | undefined {
    const samples = this.trajectory;
    this.trajectory = null;
    if (!samples) return undefined;
    samples.push(this.sampleBalls());
    return measureAction(samples, this.state().goal, this.simTime - this.actionStart);
  }

  observation(includeImage = true): Observation {
    const canvas = renderObservation(this.controller, { width: this.config.obs_width, grid: this.config.grid, hud: this.config.hud ? this.hud() : null });
    return {
      image: includeImage ? canvas.toBuffer("image/png").toString("base64") : "",
      image_width: canvas.width,
      image_height: canvas.height,
      level_height: this.levelHeight,
      text: (this.lastMessage ? `Result: ${this.lastMessage}\n` : "") + this.text() + (this.config.include_state ? `\n${stateText(this.state())}` : ""),
      status: this.status,
      done: this.done,
      won: this.status === "won",
      step: this.steps.length - 1,
      attempt: this.attempt,
      phase: this.controller.phase.kind,
      inventory: Object.fromEntries(this.controller.availableTools.map((t) => [ToolFunction[t.id], this.controller.supply(t.id)])),
      ...(this.config.include_state ? { state: this.state() } : {}),
    };
  }

  private record(r: { call: FunctionCall | null; meta: Record<string, unknown>; ok: boolean; message: string; gesture: StepRecord["gesture"]; engine: string[]; t0: number; wall: number }): Observation {
    const index = this.steps.length;
    this.lastMessage = r.call ? r.message : "";
    // Count this step before deciding the status, so the last allowed step ends the episode.
    this.steps.push(null as unknown as StepRecord);
    this.updateStatus();
    const obs = this.observation(true);
    const image = `img/s${String(index).padStart(3, "0")}.png`;
    writeFileSync(join(this.dir, image), Buffer.from(obs.image, "base64"));
    const frames = this.frameBuffer ?? [];
    if (frames.length > 0) {
      const fdir = join(this.dir, "frames", `s${String(index).padStart(3, "0")}`);
      mkdirSync(fdir, { recursive: true });
      frames.forEach((f, i) => writeFileSync(join(fdir, `${String(i).padStart(4, "0")}.jpg`), f));
    }
    this.frameBuffer = null;
    const measurements = r.call ? this.measure() : undefined;
    this.trajectory = null;
    const step: StepRecord = {
      index, attempt: this.attempt, call: r.call, meta: r.meta, ok: r.ok, message: r.message, gesture: r.gesture,
      engine_actions: r.engine, sim_time: [round3(r.t0), round3(this.simTime)], wall_ms: Math.round(r.wall),
      status: this.status, phase: this.controller.phase.kind, image, frames: frames.length,
      ...(measurements ? { measurements } : {}),
    };
    this.steps[index] = step;
    this.save();
    this.emit("step", step);
    return obs;
  }

  summary() {
    return {
      id: this.id,
      created: this.created,
      level: { ...this.ref, key: levelKey(this.ref), name: this.spec.name },
      status: this.status,
      attempt: this.attempt,
      steps: this.steps.length - 1,
      agent: this.agentInfo,
      live: true,
    };
  }

  save() {
    const record = {
      ...this.summary(),
      live: undefined,
      config: this.config,
      obs: { width: this.config.obs_width, level_height: this.levelHeight, world: { width: World.width, height: World.height } },
      functions: this.functions,
      level_json: this.levelJSON,
      step_records: this.steps,
    };
    writeFileSync(join(this.dir, "run.json"), JSON.stringify(record, null, 1));
  }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
