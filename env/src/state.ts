// What is where, in screenshot pixels: the goal, the balls, every level object (with its type from the
// level file and where it is now), and everything the player has added. Given to the agent as text
// and JSON when `include_state` is on (privileged information: off for a pure-vision test).
import { BlockDensity } from "../engine/game/constants";
import type { Point, Rect } from "../engine/game/geom";
import type { Node } from "../engine/game/node";
import { ClockNode, DrawnLineNode, GlassNode, RivetNode, RocketNode, SpringNode, TNTNode } from "../engine/game/objects";
import { info } from "../engine/game/physics";
import type { GameScene } from "../engine/game/scene";
import type { LevelSpec } from "../engine/levels/spec";

/** Which level object (index in the level file, and its type) made each node. */
const origin = new WeakMap<Node, { index: number; type: string }>();

/** Wraps each level object's `build` so the nodes it adds are known to come from it. Call once per spec. */
export function tagLevelObjects(spec: LevelSpec) {
  spec.objects.forEach((object, index) => {
    const o = object as unknown as { build: (scene: GameScene) => void; type?: string };
    const build = o.build.bind(object);
    const type = (object as unknown as { type: string }).type ?? "object";
    o.build = (scene: GameScene) => {
      const first = scene.children.length;
      build(scene);
      for (const node of scene.children.slice(first)) {
        origin.set(node, { index, type });
        node.walk((n) => origin.set(n, { index, type }));
      }
    };
  });
}

type XY = [number, number];
type Box = [number, number, number, number];

export interface StateEntry {
  kind: string;
  id?: number;
  center?: XY;
  box?: Box;
  radius?: number;
  angle?: number;
  velocity?: XY;
  moving?: boolean;
  from?: XY;
  to?: XY;
  note?: string;
  props?: Record<string, unknown>;
}

export interface GameState {
  units: string;
  goal: StateEntry;
  balls: StateEntry[];
  level_objects: StateEntry[];
  placed: StateEntry[];
  no_drop_zones: Box[];
}

const MovingSpeed = 20; // points/s, as the game's rest test

/** Converts world points (y up) to screenshot pixels (y down). */
interface Mapper {
  k: number;
  levelHeight: number;
}

const r1 = (v: number) => Math.round(v);
const xy = (m: Mapper, p: Point): XY => [r1(p.x * m.k), r1(m.levelHeight - p.y * m.k)];
const box = (m: Mapper, r: Rect): Box => [r1(r.x * m.k), r1(m.levelHeight - (r.y + r.height) * m.k), r1((r.x + r.width) * m.k), r1(m.levelHeight - r.y * m.k)];
const union = (a: Rect | null, b: Rect | null): Rect | null => {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};
const deg = (rad: number) => {
  const d = Math.round(((rad * 180) / Math.PI) % 360);
  return d > 180 ? d - 360 : d < -180 ? d + 360 : d;
};

function motion(m: Mapper, node: Node): { velocity?: XY; moving: boolean } {
  const body = node.body;
  if (!body || !body.isDynamic()) return { moving: false };
  const v = body.getLinearVelocity();
  const moving = Math.hypot(v.x, v.y) > MovingSpeed || Math.abs(body.getAngularVelocity()) > 0.6;
  return moving ? { velocity: [r1(v.x * m.k), r1(-v.y * m.k)], moving } : { moving };
}

/** Scalar settings of a level object (geometry left out: that is given as its current box). */
function props(json: unknown): Record<string, unknown> | undefined {
  if (!json || typeof json !== "object") return undefined;
  const skip = new Set(["type", "x", "y", "width", "height", "position", "points", "pivot", "center", "radius", "leftArm", "rightArm", "rect"]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(json)) if (!skip.has(k) && (typeof v === "number" || typeof v === "boolean" || typeof v === "string")) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

export function gameState(scene: GameScene, spec: LevelSpec, levelJSON: unknown, m: Mapper): GameState {
  const jsonObjects = ((levelJSON as { objects?: unknown[] })?.objects ?? []) as unknown[];
  const goal: StateEntry = { kind: "goal", center: xy(m, spec.goal.position), radius: r1(spec.goal.radius * m.k) };

  const balls: StateEntry[] = scene.balls
    .filter((b) => b.inScene)
    .map((b) => {
      const own = b.path?.bounds();
      const tag = origin.get(b);
      return {
        kind: b.name === "ball" ? "red ball (pushable)" : "blue ball",
        ...(tag ? { id: tag.index } : {}),
        center: xy(m, b.scenePosition),
        radius: own ? r1((own.width / 2) * m.k) : undefined,
        ...motion(m, b),
      };
    });
  const ballObjects = new Set(scene.balls.map((b) => origin.get(b)?.index).filter((i) => i !== undefined));

  // Level objects: everything their nodes cover now.
  const groups = new Map<number, { type: string; frame: Rect | null; nodes: Node[] }>();
  const placed: StateEntry[] = [];
  for (const node of scene.children) {
    const tag = origin.get(node);
    if (tag) {
      if (node.name === "ball" || node.name === "passiveBall") continue; // listed with the balls
      const g = groups.get(tag.index) ?? { type: tag.type, frame: null, nodes: [] };
      g.frame = union(g.frame, node.accumulatedFrame());
      g.nodes.push(node);
      groups.set(tag.index, g);
      continue;
    }
    const entry = placedEntry(node, scene, m);
    if (entry) placed.push(entry);
  }

  const level_objects: StateEntry[] = [];
  spec.objects.forEach((_, index) => {
    if (ballObjects.has(index)) return; // listed with the balls
    const g = groups.get(index);
    const type = (jsonObjects[index] as { type?: string })?.type ?? "object";
    if (!g || !g.frame) {
      level_objects.push({ id: index, kind: type, note: "gone", props: props(jsonObjects[index]) });
      return;
    }
    const main = g.nodes.find((n) => n.body?.isDynamic()) ?? g.nodes.find((n) => n.body) ?? g.nodes[0];
    const e: StateEntry = { id: index, kind: type, box: box(m, g.frame) };
    if (main?.body?.isDynamic()) {
      e.angle = deg(main.rotation);
      Object.assign(e, motion(m, main));
    }
    const notes: string[] = [];
    const glass = g.nodes.filter((n) => n instanceof GlassNode) as GlassNode[];
    if (glass.length && glass.every((x) => x.isBroken)) notes.push("broken");
    const bricks = g.nodes.filter((n) => n.name === "brick").length;
    if (bricks) notes.push(`${bricks} bricks left`);
    if (g.nodes.some((n) => n instanceof SpringNode)) notes.push("spring");
    const rocket = g.nodes.find((n) => n instanceof RocketNode) as RocketNode | undefined;
    if (rocket) { e.angle = deg(rocket.rotation); if (rocket.launched) notes.push("flying"); }
    if (notes.length) e.note = notes.join(", ");
    e.props = props(jsonObjects[index]);
    level_objects.push(e);
  });

  return {
    units: "screenshot pixels: origin top-left, x right, y down; box = [left, top, right, bottom]; angle in degrees counter-clockwise; velocity in px/s",
    goal,
    balls,
    level_objects,
    placed,
    no_drop_zones: scene.noDropZones.map((r) => box(m, r)),
  };
}

/** Things the player added (and the ground). */
function placedEntry(node: Node, scene: GameScene, m: Mapper): StateEntry | null {
  if (node === scene.cam || node === scene.aimHandle || !node.body) return null;
  if (["bounds", "goal", "paper", "ball", "passiveBall"].includes(node.name ?? "")) return null;
  const f = node.accumulatedFrame();
  if (node instanceof DrawnLineNode) {
    const [a, b] = node.ends;
    return { kind: "drawn line", from: a ? xy(m, a) : undefined, to: b ? xy(m, b) : undefined, box: f ? box(m, f) : undefined, angle: deg(node.rotation), ...motion(m, node) };
  }
  if (node instanceof TNTNode) return { kind: "TNT", center: xy(m, node.position), ...motion(m, node) };
  if (node instanceof RocketNode) return { kind: "rocket", center: xy(m, node.position), angle: deg(node.rotation), note: node.launched ? "flying" : "waiting" };
  if (node instanceof ClockNode) return { kind: "clock", center: xy(m, node.position), note: `${Math.ceil(node.remaining)} s left` };
  if (node instanceof RivetNode) return { kind: "rivet", center: xy(m, node.scenePosition) };
  const body = node.body;
  if (!body.isDynamic()) {
    return f && f.y <= 1 && f.width > 1500 ? { kind: "ground", box: box(m, f) } : { kind: "terrain", box: f ? box(m, f) : undefined };
  }
  if (info(body).density === BlockDensity) return { kind: "heavy block", center: xy(m, node.position), box: f ? box(m, f) : undefined, angle: deg(node.rotation), ...motion(m, node) };
  return { kind: node.name || "object", center: xy(m, node.position), box: f ? box(m, f) : undefined, ...motion(m, node) };
}

const fmt = (p?: XY) => (p ? `(${p[0]}, ${p[1]})` : "?");
const fmtBox = (b?: Box) => (b ? `box (${b[0]}, ${b[1]})–(${b[2]}, ${b[3]})` : "");

/** The state as lines of text for the agent. */
export function stateText(s: GameState): string {
  const lines: string[] = [`Objects (${s.units}):`];
  lines.push(`- goal: center ${fmt(s.goal.center)}, radius ${s.goal.radius}`);
  for (const b of s.balls) lines.push(`- ${b.id !== undefined ? `#${b.id} ` : ""}${b.kind}: center ${fmt(b.center)}, radius ${b.radius}${b.moving ? `, moving ${fmt(b.velocity)}` : ", at rest"}`);
  for (const o of s.level_objects) {
    if (o.note === "gone") { lines.push(`- #${o.id} ${o.kind}: gone`); continue; }
    const parts = [fmtBox(o.box)];
    if (o.angle !== undefined && o.angle !== 0) parts.push(`angle ${o.angle}°`);
    if (o.moving) parts.push(`moving ${fmt(o.velocity)}`);
    if (o.note) parts.push(o.note);
    if (o.props) parts.push(Object.entries(o.props).map(([k, v]) => `${k}=${v}`).join(" "));
    lines.push(`- #${o.id} ${o.kind}: ${parts.filter(Boolean).join(", ")}`);
  }
  for (const p of s.placed) {
    if (p.kind === "ground") continue;
    const parts: string[] = [];
    if (p.from) parts.push(`from ${fmt(p.from)} to ${fmt(p.to)}`);
    else if (p.center) parts.push(`center ${fmt(p.center)}`);
    if (p.box && !p.from) parts.push(fmtBox(p.box));
    if (p.angle !== undefined && p.angle !== 0) parts.push(`angle ${p.angle}°`);
    if (p.moving) parts.push(`moving ${fmt(p.velocity)}`);
    if (p.note) parts.push(p.note);
    lines.push(`- ${p.kind}${p.kind === "terrain" ? "" : " (added)"}: ${parts.join(", ")}`);
  }
  const ground = s.placed.find((p) => p.kind === "ground");
  if (ground?.box) lines.push(`- ground: top at y=${ground.box[1]}`);
  for (const z of s.no_drop_zones) lines.push(`- no-drop zone: ${fmtBox(z)}`);
  return lines.join("\n");
}
