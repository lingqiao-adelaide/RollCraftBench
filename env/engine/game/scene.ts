import type { Contact, Fixture } from "planck";
import { Sound, hitVolume } from "../audio/sound";
import { type BallSpec, type LevelSpec, ballRadius } from "../levels/spec";
import type { GameController } from "./controller";
import {
  type Point, type Rect, World, add, centeredCorners, dist, distanceToRect, dot, insetRect, len, maxX, maxY, mul, norm,
  polygonContains, pt, rect, rectContains, rectContainsRect, rectsIntersect, rotate, round, sub, unionRect,
} from "./geom";
import { Actions, LabelNode, Node, type SceneHooks, ShapeNode, SpriteNode, apply, ink, invert } from "./node";
import {
  BrickNode, ClockNode, DrawnLineNode, GlassNode, RivetNode, RocketNode, RocketShape, SpringNode, TNTNode, label, rng, sketchShape,
} from "./objects";
import { type Color, Palette, clear, darker, rgb, white, withAlpha } from "./palette";
import { Path } from "./path";
import {
  type BodySpec, Category, Gravity, type ShapeSpec, Solid, createBody, info, isMoving, planck, speed,
} from "./physics";
import { BlockDensity, ClockRadius, PushMaxArrow, RestSpeed, RocketSize, TNTSize } from "./constants";
import { ToolRegistry, type ToolHandler } from "./registry";
import { rocketFits } from "./tools";
import { Sketch, SketchRandom, circlePoints, seedAdd } from "./sketch";

export type SceneMode = "play" | "replay" | "edit";

export { RestSpeed };
/** A ball that stays within this distance of one spot also counts as stopped. */
export const RestRadius = 4;
/** How long the ball must rest before a scripted action runs, unless a `wait:` step says otherwise. */
export const DefaultAutoplayRest = 0.8;
/** The game's fixed time step. */
export const Step = 1 / 120;

/** A circular zone that fires once when any ball's center enters it. */
interface TriggerZone {
  center: Point;
  radius: number;
  onEnter: (scene: GameScene) => void;
}

/** A play as it happened, step by step, so a video can play it again exactly (the steps are fixed, so the same moves on the same steps give the same play). */
export interface PlayLog {
  frames: number;
  events: { frame: number; inUpdate: boolean; event: LogEvent }[];
}

export type LogEvent =
  | { kind: "tool"; id: string; args: number[] }
  /** The rocket just placed at `at` turned to `angle` (radians). */
  | { kind: "turn"; at: Point; angle: number }
  /** The last move taken back. */
  | { kind: "undo" };

/** Maps between world coordinates and a view showing the whole world centred and letterboxed. */
export class Viewport {
  constructor(readonly width: number, readonly height: number) {}

  /** World points per view point. */
  get scale(): number {
    if (this.width <= 0 || this.height <= 0) return 1;
    return Math.max(World.width / this.width, World.height / this.height);
  }

  toView(p: Point): Point {
    return pt((p.x - World.width / 2) / this.scale + this.width / 2, this.height / 2 - (p.y - World.height / 2) / this.scale);
  }

  toWorld(p: Point): Point {
    return pt((p.x - this.width / 2) * this.scale + World.width / 2, (this.height / 2 - p.y) * this.scale + World.height / 2);
  }

  toViewRect(r: Rect): Rect {
    const a = this.toView(pt(r.x, maxY(r)));
    return rect(a.x, a.y, r.width / this.scale, r.height / this.scale);
  }
}

interface PendingContact {
  a: planck.Body;
  b: planck.Body;
  point: Point;
  normal: Point;
  impulse: number;
}

interface Snapshot {
  tool: string;
  bodies: { node: Node; x: number; y: number; rotation: number; vx: number; vy: number; spin: number }[];
  nodes: Set<Node>;
  ballRestTime: number;
  ballRest: Map<Node, { time: number; anchor: Point }>;
  balls: ShapeNode[];
  intactGlass: GlassNode[];
  sinceToolUse: number;
  recordedCount: number;
  firedTriggers: Set<number>;
  clocks: { node: ClockNode; remaining: number }[];
}

export type EditorHit = { kind: "ball" } | { kind: "goal" } | { kind: "object"; index: number };

// [research env patch] Game time, not wall-clock time, so headless runs at any speed behave the same.
const now = (): number => {
  const clock = (globalThis as { __rollcraftNow?: () => number }).__rollcraftNow;
  return clock ? clock() : typeof performance !== "undefined" ? performance.now() / 1000 : Date.now() / 1000;
};

/**
 * The physics world of one level. It builds the level's entities, runs the rules (rest detection,
 * triggers, win/lose) and routes touches to the selected tool.
 *
 * Modes: `play` is the game; `replay` plays the recorded actions and ignores touches; `edit` is the
 * level creator's static preview (no physics, objects grouped for selection).
 */
export class GameScene extends Node implements SceneHooks {
  controller: GameController | null = null;
  spec: LevelSpec;
  readonly mode: SceneMode;
  world: planck.World;

  /** Every ball: the level's ball first, then balls placed as objects, then balls added by the player. */
  balls: ShapeNode[] = [];
  /** The level's red ball, if it has one. */
  levelBall: ShapeNode | null = null;
  readonly cam = new Node();
  /** How far the player zoomed in (1 = the whole level fits), and the world point in the middle of the view. */
  zoom = 1;
  focus: Point = pt(World.width / 2, World.height / 2);
  /** Where the level's middle is shown, from the middle of the view, in view points (y up). */
  viewOffset: Point = pt(0, 0);
  /** The view's size in screen points. */
  viewSize = { width: World.width, height: World.height };
  lastManualPan = 0;
  /** Turning a placed rocket; `rocketAngle` is the aim new rockets start with. */
  rocketAngle = Math.PI / 2;
  aimingRocket: RocketNode | null = null;
  aimRecordIndex: number | null = null;
  aimTouch: number | null = null;
  aimHandle: Node | null = null;
  aimHandleScale = 0;
  lastAimTime = 0;
  private cachedOutlines: { node: Node; polygon: Point[]; bounds: Rect }[] = [];
  private finished = false;

  private triggers: TriggerZone[] = [];
  private firedTriggers = new Set<number>();

  /** How long every ball has been at rest (the shortest of the balls' rest times). */
  private ballRestTime = 0;
  private worldRestTime = 0;
  private ballRest = new Map<Node, { time: number; anchor: Point }>();
  private sinceToolUse = 0;
  /** State just before the last use of a tool that can be taken back. */
  private undoSnapshot: Snapshot | null = null;
  /** Rivets joining drawn lines, so a line taken out takes its rivets along. */
  rivets: RivetNode[] = [];
  /** Set by a tool use that can't be taken back (a line drawn from a rivet). */
  noRetryForThisUse = false;

  private tools = new Map<string, ToolHandler>();
  private activeTouch: number | null = null;
  private activeTool: string | null = null;
  private previewNode: ShapeNode | null = null;
  private previewLabel: LabelNode | null = null;

  /** Zones that change the motion of bodies inside them (slow, boost). */
  private fieldZones: { rect: Rect; effect: (body: planck.Body, dt: number) => void }[] = [];
  /** Where the player can't add anything. */
  noDropZones: Rect[] = [];
  private startHooks: ((scene: GameScene) => void)[] = [];
  private started = false;
  /** Contacts seen during the physics step, handled after it (bodies and joints can't change mid-step). */
  private pendingContacts: PendingContact[] = [];
  private contactRecords = new Map<Contact, PendingContact>();
  private checkedGlass = new WeakSet<Contact>();
  private breakingGlass: { glass: GlassNode; ball: planck.Body; vx: number; vy: number }[] = [];
  /** Flying rockets' feelers touching fixed things. */
  private sensorTouches = new Map<RocketNode, Set<Fixture>>();

  /** Scripted tool actions, e.g. ["force:850,1600", "wait:2", "block:440,1100"]. Each runs once the ball rests. */
  autoplay: string[] = [];
  private autoplayRest = DefaultAutoplayRest;
  /** Making a video: called before each scripted tool use, to show it coming; the use waits as many seconds as it returns. */
  actionCue: ((id: string, args: number[]) => number) | null = null;
  private pendingAction: { id: string; args: number[]; due: number } | null = null;
  /** Game time: stands still while the game is paused. */
  playTime = 0;
  /** Every tool use so far, so a win can be saved as the level's solution. */
  recordedActions: string[] = [];

  /** This play so far (not in a replay). */
  playLog: PlayLog = { frames: 0, events: [] };
  /** Making a video: the play to follow, instead of `autoplay`. */
  private follow: PlayLog | null = null;
  private logCursor = 0;
  private frameIndex = 0;
  private inUpdate = false;
  /** Children of edit-mode groups, by object index. */
  private groups: Node[] = [];

  constructor(spec: LevelSpec, mode: SceneMode = "play") {
    super();
    this.spec = spec;
    this.mode = mode;
    this.hooks = this;
    this.world = this.makeWorld();
    this.buildWorld();
  }

  get followLog(): PlayLog | null {
    return this.follow;
  }

  set followLog(log: PlayLog | null) {
    this.follow = log;
    this.logCursor = 0;
  }

  private get isRecording(): boolean {
    return this.mode === "play" && this.follow === null;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  // MARK: - Setup

  private makeWorld(): planck.World {
    const world = new planck.World({ gravity: { x: 0, y: Gravity } });
    if (this.mode !== "edit") {
      world.on("begin-contact", (c) => this.beginContact(c));
      world.on("end-contact", (c) => this.endContact(c));
      world.on("pre-solve", (c) => this.preSolve(c));
      world.on("post-solve", (c, impulse) => {
        const record = this.contactRecords.get(c);
        if (!record) return;
        const total = impulse.normalImpulses.reduce((a, b) => a + b, 0);
        record.impulse = Math.max(record.impulse, total);
      });
    }
    return world;
  }

  /** Edit mode: replaces the whole world with a new version of the level. */
  reload(spec: LevelSpec) {
    this.spec = spec;
    this.hooks = undefined;
    this.removeAllChildren();
    this.hooks = this;
    this.world = this.makeWorld();
    this.rivets = [];
    this.cachedOutlines = [];
    this.balls = [];
    this.levelBall = null;
    this.fieldZones = [];
    this.noDropZones = [];
    this.startHooks = [];
    this.triggers = [];
    this.firedTriggers.clear();
    this.previewNode = null;
    this.previewLabel = null;
    this.groups = [];
    this.buildWorld();
  }

  private buildWorld() {
    this.addChild(this.cam);
    this.applyCamera();
    this.addPaper();

    const bounds = new Node();
    bounds.name = "bounds";
    this.addChild(bounds);
    this.attach(bounds, {
      shapes: [{ kind: "loop", points: [pt(0, 0), pt(World.width, 0), pt(World.width, World.height), pt(0, World.height)] }],
      dynamic: false, category: Category.terrain, friction: 0.6,
    });

    if (this.spec.ground) this.addTerrainRect(rect(0, 0, World.width, World.groundTop));
    this.addGoal();
    if (this.spec.ball) this.levelBall = this.addBall(this.spec.ball);
    this.spec.objects.forEach((object, index) => {
      const first = this.children.length;
      object.build(this);
      if (this.mode === "edit") {
        // Group the object's nodes so the editor can find and outline it.
        const group = new Node();
        group.name = `object:${index}`;
        for (const node of this.children.slice(first)) {
          const body = node.body;
          node.body = undefined;
          this.addChildDirect(group, node);
          if (body) this.world.destroyBody(body);
        }
        this.addChild(group);
        this.groups[index] = group;
      }
    });
  }

  /** Moves a node under an edit-mode group without the removal hook (it stays in the scene). */
  private addChildDirect(group: Node, node: Node) {
    const i = this.children.indexOf(node);
    if (i >= 0) this.children.splice(i, 1);
    node.parent = null;
    group.addChild(node);
  }

  /** Gives a node (a child of the scene) its physics body. */
  attach(node: Node, spec: BodySpec): planck.Body {
    const body = createBody(this.world, node, spec);
    node.body = body;
    return body;
  }

  nodeRemoved(node: Node) {
    const visit = (n: Node) => {
      if (n.body) {
        this.world.destroyBody(n.body);
        n.body = undefined;
      }
      if (n instanceof RocketNode) this.sensorTouches.delete(n);
      n.children.forEach(visit);
    };
    visit(node);
  }

  /** Puts a node with a body somewhere else (the body goes with it). */
  setPose(node: Node, x: number, y: number, rotation = node.rotation) {
    node.x = x;
    node.y = y;
    node.rotation = rotation;
    node.body?.setTransform({ x, y }, rotation);
  }

  /** A sheet of graph paper with a sketched border. The editor's grid lines are stronger. */
  private addPaper() {
    const sheet = new SpriteNode(null, World.width, World.height);
    sheet.name = "paper";
    sheet.anchorX = 0;
    sheet.anchorY = 0;
    sheet.z = -10;
    this.addChild(sheet);

    const spacing = this.mode === "edit" ? 100 : 64;
    const grid = new Path();
    for (let x = spacing; x < World.width; x += spacing) grid.moveTo(x, 0).lineTo(x, World.height);
    for (let y = spacing; y < World.height; y += spacing) grid.moveTo(0, y).lineTo(World.width, y);
    const gridNode = ink(grid, this.mode === "edit" ? withAlpha(Palette.grid, 0.45) : Palette.grid, 2);
    gridNode.lineCap = "butt";
    gridNode.z = -9;
    this.addChild(gridNode);

    const b = insetRect(World.bounds, 3, 3);
    const border = ink(
      Sketch.outline([pt(b.x, b.y), pt(maxX(b), b.y), pt(maxX(b), maxY(b)), pt(b.x, maxY(b))], { seed: 99n, wobble: 3, overshoot: 0, passes: 1 }),
      withAlpha(Palette.ink, 0.5), 5);
    border.z = -8;
    this.addChild(border);
  }

  private addGoal() {
    const goal = this.spec.goal;
    const ring = new ShapeNode(Path.circle(goal.radius));
    ring.name = "goal";
    ring.position = goal.position;
    ring.fill = withAlpha(Palette.target, 0.1);
    ring.z = -1;
    const seed = Sketch.seed(goal.position.x, goal.position.y);
    ring.addChild(ink(Sketch.circle({ radius: goal.radius, seed, wobble: 5 }), Palette.target, 7));
    const inner = Sketch.circle({ radius: goal.radius * 0.72, seed: seedAdd(seed, 1), wobble: 2.5, passes: 1 });
    ring.addChild(ink(inner, withAlpha(Palette.target, 0.45), 3));
    this.addChild(ring);
    ring.addChild(label("GOAL", { size: 36, color: Palette.target, v: "center" }));
    if (this.mode !== "edit") {
      ring.run(Actions.forever(Actions.sequence(Actions.scaleTo(1.06, 0.8), Actions.scaleTo(1, 0.8))));
    }
    this.addTrigger({ center: goal.position, radius: goal.radius, onEnter: (s) => s.win() });
  }

  /** Adds a ball. `pushable: false` makes a blue ball that the Push tool can't move; only other things can. */
  addBall(spec: BallSpec, pushable = true): ShapeNode {
    const r = spec.radius;
    const ball = new ShapeNode(Path.circle(r));
    ball.name = pushable ? "ball" : "passiveBall";
    ball.position = spec.position;
    ball.z = 5;
    const seed = Sketch.seed(r, 7);
    ball.fill = pushable ? Palette.ball : Palette.passiveBall;
    ball.addChild(ink(Sketch.hatch(circlePoints(r - 2), { spacing: 8, seed, inset: 1 }), withAlpha(Palette.white, 0.45), 2));
    ball.addChild(ink(Sketch.circle({ radius: r, seed, wobble: 2 }), Palette.ink, 4.5));
    this.addChild(ball);
    this.attach(ball, {
      shapes: [{ kind: "circle", radius: r }],
      density: 1, restitution: 0.3, friction: 0.6, bullet: true,
      category: Category.ball,
      // Glass breaks on contact; everything else is reported for the sound of the hit.
      contactTest: Solid,
    });
    this.balls.push(ball);
    return ball;
  }

  /** Whether the Push tool may move this ball. */
  isPushable(index: number): boolean {
    return index >= 0 && index < this.balls.length && this.balls[index].name === "ball";
  }

  /** The pushable ball nearest to a point (the one a push aims from). */
  nearestBall(p: Point): { index: number; node: ShapeNode } | null {
    let best: { index: number; node: ShapeNode } | null = null;
    this.balls.forEach((node, index) => {
      if (node.name !== "ball") return;
      if (!best || dist(node.position, p) < dist(best.node.position, p)) best = { index, node };
    });
    return best;
  }

  // MARK: - API for entities and tools

  addTrigger(zone: TriggerZone) {
    this.triggers.push(zone);
  }

  resetBallRest() {
    this.ballRestTime = 0;
    this.ballRest.clear();
  }

  /** A zone whose `effect` runs every frame for each moving body whose center is inside `rect`. */
  addFieldZone(r: Rect, effect: (body: planck.Body, dt: number) => void) {
    this.fieldZones.push({ rect: r, effect });
  }

  addNoDropZone(r: Rect) {
    this.noDropZones.push(r);
  }

  /** Runs `hook` on the first frame of play (not in the editor). */
  onStart(hook: (scene: GameScene) => void) {
    this.startHooks.push(hook);
  }

  showPreview(path: Path, stroke: Color, width: number, fill: Color = clear, dash?: number[]) {
    let node = this.previewNode;
    if (!node) {
      node = new ShapeNode();
      node.z = 20;
      this.addChild(node);
      this.previewNode = node;
    }
    node.path = path;
    node.stroke = stroke;
    node.fill = fill;
    node.lineWidth = width;
    node.dash = dash;
  }

  /** A second preview path drawn dashed (SpriteKit dashes paths; canvas dashes strokes). */
  showDashedPreview(path: Path | null, stroke: Color, width: number, dash: number[], fill: Color = clear) {
    let node = this.previewNode?.childNamed("dashed") as ShapeNode | undefined;
    if (!this.previewNode) this.showPreview(new Path(), stroke, width);
    if (!node) {
      node = new ShapeNode();
      node.name = "dashed";
      this.previewNode!.addChild(node);
    }
    node.path = path;
    node.stroke = stroke;
    node.fill = fill;
    node.lineWidth = width;
    node.dash = dash;
  }

  showLabel(text: string, at: Point, color: Color) {
    let l = this.previewLabel;
    if (!l) {
      l = new LabelNode();
      l.font = "marker";
      l.fontSize = 34;
      l.z = 21;
      this.addChild(l);
      this.previewLabel = l;
    }
    l.text = text;
    l.color = color;
    l.position = at;
  }

  clearPreview() {
    this.previewNode?.removeFromParent();
    this.previewNode = null;
    this.previewLabel?.removeFromParent();
    this.previewLabel = null;
  }

  private static isSolid(f: Fixture): boolean {
    return !f.isSensor() && (f.getFilterCategoryBits() & Solid) !== 0 && info(f.getBody()).node.name !== "bounds";
  }

  /** Whether nothing solid overlaps `r` and it is out of every no-drop zone. */
  isAreaFree(r: Rect): boolean {
    if (this.isInNoDropZone(r)) return false;
    // First the quick query: it compares the engine's padded boxes only. Concave terrain is an
    // outline-only body, which the query misses inside: those are tested by their own outline.
    const outlines = this.cachedOutlines.filter((o) => rectsIntersect(o.bounds, r));
    let anything = outlines.length > 0;
    this.world.queryAABB({ lowerBound: { x: r.x, y: r.y }, upperBound: { x: maxX(r), y: maxY(r) } }, (f) => {
      if (!GameScene.isSolid(f)) return true;
      anything = true;
      return false;
    });
    if (!anything) return true;
    // Then the shapes themselves, at points all over the area.
    const stepSize = 6;
    const nx = Math.max(1, Math.ceil(r.width / stepSize)), ny = Math.max(1, Math.ceil(r.height / stepSize));
    for (let i = 0; i <= nx; i++) {
      for (let j = 0; j <= ny; j++) {
        const p = pt(r.x + (r.width * i) / nx, r.y + (r.height * j) / ny);
        if (this.solidAt(p)) return false;
        for (const o of outlines) if (polygonContains(o.polygon, p)) return false;
      }
    }
    return true;
  }

  /** Whether something solid with an area is at a point. */
  private solidAt(p: Point): boolean {
    let hit = false;
    this.world.queryAABB({ lowerBound: { x: p.x - 0.01, y: p.y - 0.01 }, upperBound: { x: p.x + 0.01, y: p.y + 0.01 } }, (f) => {
      if (GameScene.isSolid(f) && f.testPoint(p)) {
        hit = true;
        return false;
      }
      return true;
    });
    return hit;
  }

  /** Whether `r` overlaps a no-drop zone, where the player can't put anything. */
  isInNoDropZone(r: Rect): boolean {
    return this.noDropZones.some((z) => rectsIntersect(z, r));
  }

  isPointFree(p: Point, radius: number): boolean {
    return this.isAreaFree(rect(p.x - radius, p.y - radius, 2 * radius, 2 * radius));
  }

  /** `except`: circles where anything goes (around the rivets a line is drawn from or to). */
  isSegmentFree(a: Point, b: Point, radius: number, except: { center: Point; radius: number }[] = []): boolean {
    const steps = Math.max(1, Math.trunc(dist(a, b) / 8));
    for (let i = 1; i <= steps; i++) {
      const p = add(a, mul(sub(b, a), i / steps));
      if (except.some((e) => dist(p, e.center) < e.radius)) continue;
      if (!this.isPointFree(p, radius)) return false;
    }
    return true;
  }

  // MARK: - Game loop

  /** One fixed step of the game: the rules, then actions, then physics, then what the physics found. */
  step(dt = Step) {
    Sound.fadePencil(dt);
    if (this.mode === "edit") return;
    const frame = this.frameIndex++;
    if (this.isRecording && !this.finished) this.playLog.frames = frame + 1;
    this.update(frame, dt);
    this.updateActions(dt);
    this.world.step(dt, 8, 3);
    for (const node of this.children) {
      const body = node.body;
      if (!body) continue;
      const p = body.getPosition();
      node.x = p.x;
      node.y = p.y;
      node.rotation = body.getAngle();
    }
    this.didSimulatePhysics();
  }

  private update(frame: number, dt: number) {
    // Only the controller's current scene drives the game.
    const controller = this.controller;
    if (!controller || controller.scene !== this || this.finished) return;
    this.playLogged(frame, false);
    this.inUpdate = true;
    try {
      if (!this.started) {
        this.started = true;
        this.startHooks.forEach((h) => h(this));
      }

      for (let i = 0; i < this.triggers.length; i++) {
        if (this.firedTriggers.has(i)) continue;
        const zone = this.triggers[i];
        if (this.balls.some((b) => dist(b.position, zone.center) < zone.radius)) {
          this.firedTriggers.add(i);
          zone.onEnter(this);
          if (this.finished) return;
        }
      }

      this.applyFieldZones(dt);
      this.updateRockets(dt);
      this.updateClocks(dt);
      this.updateAimHandle();

      // Each ball: rolling resistance, then rest detection. The world is "at rest" when every ball is.
      let restingFor = Infinity;
      for (const ball of this.balls) {
        const body = ball.body;
        if (!body) continue;
        // Rolling resistance: a slow ball comes to rest quickly instead of creeping for ages.
        const slow = speed(body) < 90;
        body.setLinearDamping(slow ? 1.5 : 0.1);
        body.setAngularDamping(slow ? 1.5 : 0.4);

        const rest = this.ballRest.get(ball) ?? { time: 0, anchor: ball.position };
        const stopped = speed(body) < RestSpeed && Math.abs(body.getAngularVelocity()) < 0.6;
        const still = dist(ball.position, rest.anchor) <= RestRadius;
        if (!still) rest.anchor = ball.position;
        rest.time = stopped || still ? rest.time + dt : 0;
        this.ballRest.set(ball, rest);
        restingFor = Math.min(restingFor, rest.time);
      }
      // No ball yet counts as resting, so the player can start building.
      this.ballRestTime = this.balls.length === 0 ? this.ballRestTime + dt : restingFor;
      this.sinceToolUse += dt;
      const resting = this.ballRestTime > 0.35;
      controller.ballRestChanged(resting);

      // Out of tools (or, in a replay, out of recorded actions): once settled, the attempt is lost.
      // If something else keeps jiggling, the ball resting for a few seconds is enough.
      // While the player is still turning a rocket, give them time.
      const aiming = this.aimingRocket !== null && now() - this.lastAimTime < 2.5;
      const outOfMoves =
        (controller.totalSupply === 0 ||
          (this.mode === "replay" && this.autoplay.length === 0 && this.pendingAction === null && !this.hasLoggedEventsAhead)) &&
        !aiming && !this.clockTicking;
      if (resting && outOfMoves) {
        this.worldRestTime = this.isWorldResting ? this.worldRestTime + dt : 0;
        if (this.worldRestTime > 1.0 || (this.ballRestTime > 3 && this.sinceToolUse > 3)) {
          this.finished = true;
          controller.levelLost();
        }
      } else {
        this.worldRestTime = 0;
      }

      this.playTime += dt;
      this.runAutoplay();
      this.playLogged(frame, true);
      this.followBall(dt);
    } finally {
      this.inUpdate = false;
    }
  }

  /** Slow and boost zones act on every moving body whose center is inside them. */
  private applyFieldZones(dt: number) {
    if (this.fieldZones.length === 0 || dt <= 0) return;
    this.enumerateBodies((body, node) => {
      const p = node.parent === this ? node.position : node.scenePosition;
      for (const zone of this.fieldZones) if (rectContains(zone.rect, p)) zone.effect(body, dt);
    });
  }

  /** Every moving body in the scene. */
  enumerateBodies(visit: (body: planck.Body, node: Node) => void) {
    for (const node of [...this.children]) {
      if (node.body && isMoving(node.body)) visit(node.body, node);
    }
  }

  // MARK: - Contacts

  private static reportable(a: planck.Body, b: planck.Body): boolean {
    const ia = info(a), ib = info(b);
    return (ia.contactTest & ib.category) !== 0 || (ib.contactTest & ia.category) !== 0;
  }

  private beginContact(c: Contact) {
    const fa = c.getFixtureA(), fb = c.getFixtureB();
    // A flying rocket's feeler touching something fixed.
    if (fa.isSensor() || fb.isSensor()) {
      const sensor = fa.isSensor() ? fa : fb, other = sensor === fa ? fb : fa;
      const rocket = info(sensor.getBody()).node;
      if (rocket instanceof RocketNode) {
        let set = this.sensorTouches.get(rocket);
        if (!set) this.sensorTouches.set(rocket, (set = new Set()));
        set.add(other);
      }
      return;
    }
    const a = fa.getBody(), b = fb.getBody();
    if (!GameScene.reportable(a, b)) return;
    const wm = c.getWorldManifold(null);
    const p = wm && wm.points.length > 0 ? wm.points[0] : a.getPosition();
    const record: PendingContact = { a, b, point: pt(p.x, p.y), normal: wm ? pt(wm.normal.x, wm.normal.y) : pt(0, 1), impulse: 0 };
    this.pendingContacts.push(record);
    this.contactRecords.set(c, record);
  }

  private endContact(c: Contact) {
    const fa = c.getFixtureA(), fb = c.getFixtureB();
    if (!fa.isSensor() && !fb.isSensor()) return;
    const sensor = fa.isSensor() ? fa : fb, other = sensor === fa ? fb : fa;
    const rocket = info(sensor.getBody()).node;
    if (rocket instanceof RocketNode) this.sensorTouches.get(rocket)?.delete(other);
  }

  /** A ball hitting glass hard enough breaks it, and flies on through (the contact is turned off). */
  private preSolve(c: Contact) {
    const fa = c.getFixtureA(), fb = c.getFixtureB();
    for (const [mine, other] of [[fa, fb], [fb, fa]] as const) {
      const glass = info(mine.getBody()).node;
      if (!(glass instanceof GlassNode) || glass.isBroken) continue;
      if (this.breakingGlass.some((g) => g.glass === glass)) {
        c.setEnabled(false);
        continue;
      }
      const ballBody = other.getBody();
      if (!this.balls.includes(info(ballBody).node as ShapeNode) || this.checkedGlass.has(c)) continue;
      // Only the first touch counts, as when SpriteKit reports a contact beginning.
      this.checkedGlass.add(c);
      const wm = c.getWorldManifold(null);
      if (!wm) continue;
      const n = norm(pt(wm.normal.x, wm.normal.y));
      const v = ballBody.getLinearVelocity();
      const impact = Math.abs(v.x * n.x + v.y * n.y);
      if (impact < glass.breakSpeed) continue;
      c.setEnabled(false);
      this.breakingGlass.push({ glass, ball: ballBody, vx: v.x, vy: v.y });
    }
  }

  private didSimulatePhysics() {
    for (const g of this.breakingGlass) {
      if (g.glass.isBroken) continue;
      this.shatter(g.glass);
      if (info(g.ball).node.body === g.ball) g.ball.setLinearVelocity({ x: g.vx * 0.85, y: g.vy * 0.85 });
    }
    this.breakingGlass = [];

    const contacts = this.pendingContacts;
    this.pendingContacts = [];
    this.contactRecords.clear();
    for (const c of contacts) {
      this.playHitSound(c.a, c.b, c.impulse);
      for (const [mine, other] of [[c.a, c.b], [c.b, c.a]] as const) {
        const mineNode = info(mine).node, otherNode = info(other).node;
        if (mineNode.body !== mine || otherNode.body !== other) continue;
        if (mineNode instanceof SpringNode && !(otherNode instanceof RocketNode)) this.hitSpring(mineNode, other, c.point);
        if (mineNode instanceof TNTNode && isMoving(other)) {
          // The impulse of the hit tells how fast the other thing was going into the TNT.
          this.hitTNT(mineNode, c.impulse / other.getMass());
        }
        if (mineNode instanceof RocketNode) {
          if (mineNode.launched) {
            this.rocketTouched(mineNode, otherNode, c.point);
          } else if (isMoving(other) && !(otherNode instanceof RocketNode) &&
                     c.impulse / other.getMass() >= this.spec.limits.rocketTriggerSpeed) {
            this.launch(mineNode);
          }
        }
      }
    }
  }

  /** A hit you can hear: soft for the ball and light things, a wooden thud when the heavy block is in it. */
  private playHitSound(a: planck.Body, b: planck.Body, impulse: number) {
    const bodies = [a, b];
    if (impulse <= 0 || bodies.some((x) => (info(x).category & (Category.water | Category.debris)) !== 0)) return;
    const masses = bodies.filter(isMoving).map((x) => x.getMass());
    if (masses.length === 0) return;
    const mass = Math.min(...masses);
    const heavy = bodies.some((x) => x.isDynamic() && info(x).density >= BlockDensity);
    Sound.play(heavy ? "thud" : "hit", hitVolume(impulse / mass), 0.05);
  }

  private get isWorldResting(): boolean {
    return this.children.every((node) => {
      const body = node.body;
      if (!body || !body.isDynamic()) return true;
      return speed(body) < RestSpeed && Math.abs(body.getAngularVelocity()) < 0.6;
    });
  }

  win() {
    this.finished = true;
    this.undoSnapshot = null;
    this.cancelInteraction();
    const burst = ink(Sketch.circle({ radius: this.spec.goal.radius, seed: 3n, wobble: 4 }), Palette.target, 8);
    burst.position = this.spec.goal.position;
    this.addChild(burst);
    burst.run(Actions.sequence(Actions.group(Actions.scaleTo(2.5, 0.6), Actions.fadeOut(0.6)), Actions.remove()));
    this.controller?.levelWon();
  }

  // MARK: - Tool use

  handler(id: string): ToolHandler | null {
    const existing = this.tools.get(id);
    if (existing) return existing;
    const made = ToolRegistry.info(id)?.makeHandler() ?? null;
    if (made) this.tools.set(id, made);
    return made;
  }

  /** Bookkeeping after any successful tool use, by touch or by script. `rest`: how long the ball had rested. */
  private didUse(id: string, args: number[], rest: number) {
    this.log({ kind: "tool", id, args });
    this.undoSnapshot = null;
    this.sinceToolUse = 0;
    // Record the rest time when it differs noticeably from the replay default.
    const r = Math.min(rest, 5);
    if (Math.abs(r - DefaultAutoplayRest) > 0.15) this.recordedActions.push(`wait:${GameScene.format(r)}`);
    this.recordedActions.push(`${id}:` + args.map(GameScene.format).join(","));
    // A rocket just placed by touch can still be turned; using any other tool ends that.
    if (id === "rocket" && this.aimingRocket && this.aimRecordIndex === null) {
      this.aimRecordIndex = this.recordedActions.length - 1;
    } else {
      this.stopAiming();
    }
    this.controller?.consume(id);
    Sound.play(id === "force" ? "push" : id === "line" ? "line" : "place", 0.8);
  }

  /** Rewrites a recorded move (a rocket turned after it was placed). */
  rerecord(index: number, action: string) {
    if (index >= 0 && index < this.recordedActions.length) this.recordedActions[index] = action;
  }

  static format(value: number): string {
    const r = round(value * 10) / 10;
    return r === round(r) ? String(Math.trunc(r)) : String(r);
  }

  touchBegan(id: number, p: Point) {
    // The handle of a rocket being aimed comes before the selected tool.
    if (this.mode === "play" && this.activeTouch === null && this.aimTouch === null && !this.finished && this.beginAim(id, p)) return;
    const c = this.controller;
    if (this.mode !== "play" || this.activeTouch !== null || this.aimTouch !== null || this.finished || !c || !c.canUseTools) return;
    const tool = c.selectedTool;
    if (!tool || c.supply(tool) <= 0) return;
    const handler = this.handler(tool);
    if (!handler) return;
    this.activeTouch = id;
    this.activeTool = tool;
    handler.began(p, this);
  }

  touchMoved(id: number, p: Point) {
    if (this.aimTouch === id) {
      this.aim(p);
      return;
    }
    if (this.activeTouch !== id || !this.activeTool) return;
    this.handler(this.activeTool)?.moved(p, this);
  }

  touchEnded(id: number, p: Point) {
    if (this.aimTouch === id) {
      this.aimTouch = null;
      return;
    }
    if (this.activeTouch !== id || !this.activeTool) return;
    const tool = this.handler(this.activeTool);
    const toolID = this.activeTool;
    if (tool && (this.controller?.canUseTools ?? false)) this.use(toolID, () => tool.ended(p, this));
    this.cancelInteraction();
  }

  touchCancelled() {
    this.aimTouch = null;
    this.cancelInteraction();
  }

  /** Applies a tool (`apply` returns the replay numbers, or null if nothing was used) and does the bookkeeping. */
  private use(id: string, apply: () => number[] | null): boolean {
    const rest = this.ballRestTime;
    const snapshot = (this.controller?.retriesLeft(id) ?? 0) > 0 ? this.takeSnapshot(id) : null;
    this.noRetryForThisUse = false;
    const args = apply();
    if (!args) return false;
    this.didUse(id, args, rest);
    if (snapshot && !this.noRetryForThisUse) {
      this.undoSnapshot = snapshot;
      this.controller?.offerRetry(id);
    }
    return true;
  }

  private cancelInteraction() {
    if (this.activeTool) this.tools.get(this.activeTool)?.cancel(this);
    this.activeTouch = null;
    this.activeTool = null;
    this.clearPreview();
  }

  // MARK: - Taking back a tool use

  clearUndo() {
    this.undoSnapshot = null;
  }

  private takeSnapshot(tool: string): Snapshot {
    const bodies: Snapshot["bodies"] = [];
    const nodes = new Set<Node>();
    this.walk((node) => {
      nodes.add(node);
      const body = node.body;
      if (body && body.isDynamic()) {
        const v = body.getLinearVelocity();
        bodies.push({ node, x: node.x, y: node.y, rotation: node.rotation, vx: v.x, vy: v.y, spin: body.getAngularVelocity() });
      }
    });
    const glass: GlassNode[] = [];
    this.walk((n) => { if (n instanceof GlassNode && !n.isBroken) glass.push(n); });
    return {
      tool, bodies, nodes,
      ballRestTime: this.ballRestTime,
      ballRest: new Map([...this.ballRest].map(([k, v]) => [k, { ...v }])),
      balls: [...this.balls],
      intactGlass: glass,
      sinceToolUse: this.sinceToolUse,
      recordedCount: this.recordedActions.length,
      firedTriggers: new Set(this.firedTriggers),
      clocks: this.children.filter((c): c is ClockNode => c instanceof ClockNode).map((n) => ({ node: n, remaining: n.remaining })),
    };
  }

  /** Removes what the last tool use added and puts every body back where it was. Returns the tool, or null. */
  undoLastToolUse(): string | null {
    const snapshot = this.undoSnapshot;
    if (!snapshot) return null;
    this.undoSnapshot = null;
    this.cancelInteraction();
    this.stopAiming();
    for (const node of [...this.children]) {
      if (!snapshot.nodes.has(node) && node.body) node.removeFromParent();
    }
    for (const glass of snapshot.intactGlass) if (glass.isBroken) this.repair(glass);
    this.balls = snapshot.balls;
    for (const s of snapshot.bodies) {
      if (!s.node.body) continue;
      this.setPose(s.node, s.x, s.y, s.rotation);
      s.node.body.setLinearVelocity({ x: s.vx, y: s.vy });
      s.node.body.setAngularVelocity(s.spin);
      s.node.body.setAwake(true);
    }
    this.ballRestTime = snapshot.ballRestTime;
    this.ballRest = snapshot.ballRest;
    this.sinceToolUse = snapshot.sinceToolUse;
    this.recordedActions.splice(snapshot.recordedCount);
    this.firedTriggers = snapshot.firedTriggers;
    for (const c of snapshot.clocks) c.node.remaining = c.remaining;
    this.worldRestTime = 0;
    this.finished = false;
    this.log({ kind: "undo" });
    return snapshot.tool;
  }

  // MARK: - The play log (videos)

  log(event: LogEvent) {
    if (!this.isRecording || this.finished) return;
    // A touch comes before the next frame; a scripted move during this one.
    this.playLog.events.push({ frame: this.inUpdate ? this.playLog.frames - 1 : this.playLog.frames, inUpdate: this.inUpdate, event });
  }

  /** Following a log: the next event and its frame, if any. */
  get nextLoggedEvent(): { frame: number; event: LogEvent } | null {
    const log = this.follow;
    if (!log || this.logCursor >= log.events.length) return null;
    const next = log.events[this.logCursor];
    return { frame: next.frame, event: next.event };
  }

  get hasLoggedEventsAhead(): boolean {
    return this.nextLoggedEvent !== null;
  }

  /** The index of the frame the next `step` is. */
  get nextFrame(): number {
    return this.frameIndex;
  }

  /** Nothing moving and nothing counting down, for a while: the player was thinking. */
  get isSettled(): boolean {
    return this.ballRestTime > 0.6 && !this.clockTicking && this.isWorldResting;
  }

  /** Following a log: plays its events of this frame (and any missed). */
  private playLogged(frame: number, inUpdate: boolean) {
    const log = this.follow, controller = this.controller;
    if (!log || !controller) return;
    while (this.logCursor < log.events.length) {
      const next = log.events[this.logCursor];
      if (!(next.frame < frame || (next.frame === frame && (inUpdate || !next.inUpdate)))) return;
      this.logCursor++;
      const e = next.event;
      if (e.kind === "tool") {
        const tool = this.handler(e.id);
        if (controller.supply(e.id) <= 0 || !tool) continue;
        this.use(e.id, () => (tool.perform(e.args, this) ? e.args : null));
      } else if (e.kind === "turn") {
        const rocket = this.children.find((c): c is RocketNode => c instanceof RocketNode && !c.launched && dist(c.position, e.at) < 0.5);
        if (!rocket) continue;
        this.setPose(rocket, rocket.x, rocket.y, e.angle);
        rocket.direction = pt(Math.cos(e.angle), Math.sin(e.angle));
        this.rocketAngle = e.angle;
      } else {
        controller.retryLastTool();
      }
    }
  }

  // MARK: - Scripted play (solutions, replays, the level verifier)

  private runAutoplay() {
    const pending = this.pendingAction;
    if (pending) {
      if (this.playTime < pending.due) return;
      this.pendingAction = null;
      this.applyScripted(pending.id, pending.args, true);
      return;
    }
    const c = this.controller;
    if (this.autoplay.length === 0 || this.ballRestTime <= this.autoplayRest || !c || !c.canUseTools) return;
    const action = this.autoplay.shift()!;
    const colon = action.indexOf(":");
    const id = colon >= 0 ? action.slice(0, colon) : action;
    const args = colon >= 0 ? action.slice(colon + 1).split(",").map(Number).filter((n) => !Number.isNaN(n)) : [];
    this.applyScripted(id, args, false);
  }

  private applyScripted(id: string, args: number[], cued: boolean) {
    const c = this.controller;
    if (!c) return;
    // "wait:<seconds>": the next action runs once the ball has rested this long.
    if (id === "wait") {
      this.autoplayRest = Math.max(0.4, args[0] ?? DefaultAutoplayRest);
      return;
    }
    this.autoplayRest = DefaultAutoplayRest;
    if (id === "undo") {
      c.retryLastTool();
      return;
    }
    const tool = this.handler(id);
    if (c.supply(id) <= 0 || !tool) return;
    if (!cued && this.actionCue) {
      const delay = this.actionCue(id, args);
      if (delay > 0) {
        this.pendingAction = { id, args, due: this.playTime + delay };
        return;
      }
    }
    this.use(id, () => (tool.perform(args, this) ? args : null));
  }

  // MARK: - Camera (pinch to zoom on a phone)

  static readonly maxZoom = 3;

  get isZoomed(): boolean {
    return this.zoom > 1.01;
  }

  /** World points per view point at the current zoom. */
  get cameraScale(): number {
    return new Viewport(this.viewSize.width, this.viewSize.height).scale / this.zoom;
  }

  /** Puts the camera at `focus` and `zoom`, keeping the view inside the level where it can. */
  applyCamera() {
    const scale = this.cameraScale;
    const visible = { width: this.viewSize.width * scale, height: this.viewSize.height * scale };
    const clamp = (v: number, vis: number, world: number) => (vis >= world ? world / 2 : Math.min(Math.max(v, vis / 2), world - vis / 2));
    this.focus = pt(clamp(this.focus.x, visible.width, World.width), clamp(this.focus.y, visible.height, World.height));
    this.cam.x = this.focus.x - this.viewOffset.x * scale;
    this.cam.y = this.focus.y - this.viewOffset.y * scale;
    if (this.controller && this.controller.isZoomed !== this.isZoomed) this.controller.setZoomed(this.isZoomed);
  }

  /** From a point in the view (screen points, y down) to the world. */
  viewToWorld(p: Point): Point {
    const s = this.cameraScale;
    return pt(this.cam.x + (p.x - this.viewSize.width / 2) * s, this.cam.y - (p.y - this.viewSize.height / 2) * s);
  }

  /** Zooms by `factor`, keeping the world point under `viewPoint` where it is. */
  zoomBy(factor: number, viewPoint: Point) {
    const anchor = this.viewToWorld(viewPoint);
    const before = this.cameraScale;
    this.zoom = Math.min(Math.max(this.zoom * factor, 1), GameScene.maxZoom);
    const ratio = this.cameraScale / before;
    this.focus = pt(anchor.x - (anchor.x - this.focus.x) * ratio, anchor.y - (anchor.y - this.focus.y) * ratio);
    this.lastManualPan = now();
    this.applyCamera();
  }

  /** Moves the view with the fingers (`d` in view points, y down). */
  pan(d: Point) {
    const s = this.cameraScale;
    this.focus = pt(this.focus.x - d.x * s, this.focus.y + d.y * s);
    this.lastManualPan = now();
    this.applyCamera();
  }

  /** Back to the whole level. */
  resetZoom() {
    this.zoom = 1;
    this.focus = pt(World.width / 2, World.height / 2);
    this.applyCamera();
  }

  /** Zoomed in: glides the view towards the moving ball. */
  private followBall(dt: number) {
    if (!this.isZoomed || dt <= 0 || now() - this.lastManualPan <= 1.5) return;
    const ball = this.balls.find((b) => b.body && speed(b.body) > RestSpeed);
    if (!ball) return;
    const k = Math.min(1, dt * 3);
    this.focus = add(this.focus, mul(sub(ball.position, this.focus), k));
    this.applyCamera();
  }

  // MARK: - First-play guide: a finger drags from the ball the way the level's first push goes

  static fingerImage: CanvasImageSource | null = null;

  showDragGuide() {
    if (this.childNamed("dragGuide") || this.balls.length === 0) return;
    const origin = this.balls[0].position;
    const first = this.spec.solution
      .map((a) => a.split(":"))
      .find((p) => p.length === 2 && p[0] === "force");
    const nums = first ? first[1].split(",").map(Number) : [];
    const velocity = nums.length >= 2 ? pt(nums[0], nums[1]) : null;
    const dir = norm(velocity ?? sub(this.spec.goal.position, origin));
    const strength = velocity ? Math.min(Math.max(len(velocity) / Math.max(this.spec.limits.maxPushSpeed, 1), 0.35), 1) : 0.7;
    const length = PushMaxArrow * strength;
    const scale = this.cameraScale;
    const r = ballRadius(this.spec);

    const node = new Node();
    node.name = "dragGuide";
    node.z = 60;
    const arrow = new ShapeNode();
    arrow.stroke = withAlpha(Palette.line, 0.75);
    arrow.lineWidth = 9;
    node.addChild(arrow);
    const ring = new ShapeNode(Path.circle(r + 14));
    ring.position = origin;
    ring.stroke = Palette.highlight;
    ring.lineWidth = 5;
    node.addChild(ring);
    const finger = new SpriteNode(GameScene.fingerImage, 64 * scale, 64 * scale);
    // The fingertip (top left of the picture) on the point.
    finger.anchorX = 0.3;
    finger.anchorY = 0.92;
    node.addChild(finger);
    this.addChild(node);

    const drag = 1.1;
    const side = pt(-dir.y, dir.x);
    node.run(Actions.forever(Actions.sequence(
      Actions.run(() => {
        arrow.path = null;
        arrow.alpha = 1;
        finger.alpha = 0;
        finger.position = origin;
        finger.setScale(1);
        ring.setScale(1);
        ring.alpha = 1;
      }),
      Actions.run(() => finger.run(Actions.sequence(Actions.fadeIn(0.2), Actions.scaleTo(0.85, 0.12), Actions.scaleTo(1, 0.1)))),
      Actions.wait(0.6),
      Actions.custom(drag, (_, elapsed) => {
        const k = elapsed / drag;
        const eased = k * k * (3 - 2 * k);
        const tip = add(origin, mul(dir, r + (length - r) * eased));
        finger.position = tip;
        const path = new Path();
        const start = add(origin, mul(dir, r));
        path.moveTo(start.x, start.y).lineTo(tip.x, tip.y);
        if (eased > 0.2) {
          const a = add(sub(tip, mul(dir, 30)), mul(side, 20)), b = sub(sub(tip, mul(dir, 30)), mul(side, 20));
          path.moveTo(a.x, a.y).lineTo(tip.x, tip.y).lineTo(b.x, b.y);
        }
        arrow.path = path;
      }),
      Actions.wait(0.35),
      Actions.run(() => {
        finger.run(Actions.group(Actions.fadeOut(0.3), Actions.moveBy(0, 30 * scale, 0.3)));
        arrow.run(Actions.fadeOut(0.3));
        ring.run(Actions.group(Actions.scaleTo(1.5, 0.3), Actions.fadeOut(0.3)));
      }),
      Actions.wait(0.9),
    )));
  }

  hideDragGuide() {
    this.childNamed("dragGuide")?.removeFromParent();
  }

  // MARK: - Turning a rocket the player just placed

  private static readonly handleRadius = 16;
  private static readonly grabRadius = 36;
  private static readonly stickLength = 70;

  startAiming(rocket: RocketNode) {
    this.stopAiming();
    this.aimingRocket = rocket;
    this.aimRecordIndex = null;
    this.lastAimTime = now();
    this.showAimHandle();
  }

  stopAiming() {
    this.aimingRocket = null;
    this.aimRecordIndex = null;
    this.aimTouch = null;
    this.aimHandle?.removeFromParent();
    this.aimHandle = null;
  }

  private handlePosition(rocket: RocketNode): Point {
    const length = Math.max(RocketSize.width / 2 + 40, GameScene.stickLength * this.cameraScale);
    return add(rocket.position, mul(rocket.direction, length));
  }

  /** A touch on the handle starts aiming. Returns false if the touch isn't for the handle. */
  private beginAim(id: number, p: Point): boolean {
    const rocket = this.aimingRocket;
    if (!rocket || !rocket.inScene || rocket.launched) {
      if (this.aimingRocket) this.stopAiming();
      return false;
    }
    if (dist(p, this.handlePosition(rocket)) > GameScene.grabRadius * this.cameraScale) return false;
    this.aimTouch = id;
    return true;
  }

  private aim(p: Point) {
    const rocket = this.aimingRocket;
    if (!rocket || !rocket.inScene || rocket.launched || !(this.controller?.canUseTools ?? false) || dist(p, rocket.position) <= 20) return;
    this.lastAimTime = now();
    const stepAngle = Math.PI / 36;
    const degrees = round(Math.atan2(p.y - rocket.y, p.x - rocket.x) / stepAngle) * 5;
    const angle = (degrees * Math.PI) / 180;
    if (Math.abs((angle - rocket.rotation) % (2 * Math.PI)) <= 0.001) return;
    // It may not turn into anything: the check leaves out the rocket itself.
    const body = rocket.body;
    body?.setActive(false);
    const fits = rocketFits(rocket.position, angle, this);
    body?.setActive(true);
    if (!fits) return;
    this.setPose(rocket, rocket.x, rocket.y, angle);
    rocket.direction = pt(Math.cos(angle), Math.sin(angle));
    this.rocketAngle = angle;
    this.log({ kind: "turn", at: rocket.position, angle });
    if (this.aimRecordIndex !== null) {
      this.rerecord(this.aimRecordIndex, `rocket:${GameScene.format(rocket.x)},${GameScene.format(rocket.y)},${GameScene.format(degrees)}`);
    }
    this.showAimHandle();
  }

  /** Keeps the handle the same size on screen when the view is zoomed. */
  updateAimHandle() {
    const rocket = this.aimingRocket;
    if (!rocket) return;
    if (!rocket.inScene || rocket.launched) this.stopAiming();
    else if (Math.abs(this.aimHandleScale - this.cameraScale) > 0.001) this.showAimHandle();
  }

  private showAimHandle() {
    this.aimHandle?.removeFromParent();
    const rocket = this.aimingRocket;
    if (!rocket) return;
    const scale = this.cameraScale;
    this.aimHandleScale = scale;
    const node = new Node();
    node.z = 40;
    // Where it will fly, from the nose to beyond the edge of the level.
    const a = add(rocket.position, mul(rocket.direction, RocketSize.width / 2 + 20));
    const b = add(rocket.position, mul(rocket.direction, 2 * World.width));
    const flight = ink(new Path().moveTo(a.x, a.y).lineTo(b.x, b.y), withAlpha(Palette.ball, 0.6), 4);
    flight.dash = [22, 16];
    flight.lineCap = "butt";
    node.addChild(flight);
    const end = this.handlePosition(rocket);
    const stick = ink(new Path().moveTo(rocket.x, rocket.y).lineTo(end.x, end.y), Palette.line, 2.5 * scale);
    stick.dash = [8 * scale, 6 * scale];
    stick.lineCap = "butt";
    node.addChild(stick);
    const r = GameScene.handleRadius * scale;
    const handle = new ShapeNode(Path.circle(r));
    handle.position = end;
    handle.fill = Palette.white;
    handle.stroke = Palette.line;
    handle.lineWidth = 3 * scale;
    // ↻: an arc with an arrowhead.
    const tipAngle = Math.PI * 2.2;
    const tip = pt(Math.cos(tipAngle) * r * 0.5, Math.sin(tipAngle) * r * 0.5);
    const arrow = new Path().arc(0, 0, r * 0.5, Math.PI * 0.6, tipAngle, false)
      .moveTo(tip.x - r * 0.32, tip.y + r * 0.05).lineTo(tip.x, tip.y).lineTo(tip.x + r * 0.05, tip.y - r * 0.32);
    handle.addChild(ink(arrow, Palette.line, 2.5 * scale));
    node.addChild(handle);
    this.addChild(node);
    this.aimHandle = node;
  }

  // MARK: - Terrain

  /** Styles a terrain node (hatched, with a sketched outline) and makes its body static ground. */
  addTerrain(node: ShapeNode, outline: Point[], seed: bigint, shapes: ShapeSpec[]) {
    sketchShape(node, outline, { fill: Palette.terrain, hatch: Palette.terrainHatch, ink: Palette.terrainEdge, seed });
    this.addChild(node);
    this.attach(node, { shapes, dynamic: false, friction: 0.8, category: Category.terrain });
    if (shapes.some((s) => s.kind === "loop")) {
      const polygon = outline.map((p) => node.convertToScene(p));
      const xs = polygon.map((p) => p.x), ys = polygon.map((p) => p.y);
      this.cachedOutlines.push({
        node,
        polygon,
        bounds: rect(Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)),
      });
    }
  }

  addTerrainRect(r: Rect) {
    const node = new ShapeNode(Path.rect(rect(-r.width / 2, -r.height / 2, r.width, r.height)));
    node.position = pt(r.x + r.width / 2, r.y + r.height / 2);
    this.addTerrain(node, centeredCorners(r.width, r.height), Sketch.seed(r.x, r.y, r.width, r.height),
      [{ kind: "box", width: r.width, height: r.height }]);
  }

  // MARK: - Glass

  shatter(glass: GlassNode) {
    if (glass.isBroken) return;
    glass.isBroken = true;
    Sound.play("glass");
    glass.body?.setActive(false);
    glass.hidden = true;
    // Shards fall and fade. They only hit the ground, so they never get in the ball's way.
    const random = rng(glass.x, glass.y);
    for (let i = 0; i < 12; i++) {
      const p = pt(glass.x + (random.signed() * glass.size.width) / 2, glass.y + (random.signed() * glass.size.height) / 2);
      const a = random.range(10, 28);
      const tri = [pt(-a, -a * 0.6), pt(a * 0.8, -a * 0.3), pt(random.signed() * a * 0.4, a)];
      const shard = new ShapeNode(Path.polygon(tri));
      shard.position = p;
      shard.fill = withAlpha(GlassNode.color, 0.6);
      shard.stroke = darker(GlassNode.color);
      shard.lineWidth = 2;
      this.addChild(shard);
      const body = this.attach(shard, { shapes: [{ kind: "polygon", points: tri }], category: Category.debris, collision: Category.terrain });
      body.setLinearVelocity({ x: random.signed() * 250, y: random.range(50, 300) });
      body.setAngularVelocity(random.signed() * 8);
      shard.run(Actions.sequence(Actions.wait(0.8), Actions.fadeOut(0.6), Actions.remove()));
    }
  }

  private repair(glass: GlassNode) {
    if (!glass.isBroken) return;
    glass.isBroken = false;
    glass.body?.setActive(true);
    glass.hidden = false;
  }

  // MARK: - Springs

  /** Something hit a spring: if it landed on the pad, throw it along the spring. */
  private hitSpring(spring: SpringNode, body: planck.Body, at: Point) {
    if (!isMoving(body) || !spring.isOnPad(at)) return;
    const gravity = Math.abs(Gravity);
    const s = spring.launchSpeed(info(body).node, gravity, this.playTime);
    if (s === null) return;
    const n = spring.direction;
    const v = body.getLinearVelocity();
    const along = v.x * n.x + v.y * n.y;
    body.setLinearVelocity({ x: v.x + (s - along) * n.x, y: v.y + (s - along) * n.y });
    spring.animateBounce();
    Sound.play("spring", Math.min(1, 0.3 + s / spring.power), 0.15);
  }

  // MARK: - Bricks

  static readonly brickSize = { width: 40, height: 24 };
  static readonly brickColor = rgb(0.78, 0.38, 0.27);

  /** Fills `r` with bricks in staggered rows. Each brick is its own static body. */
  addBrickWall(r: Rect) {
    const rows = Math.max(1, round(r.height / GameScene.brickSize.height));
    const h = r.height / rows;
    const w = GameScene.brickSize.width;
    const random = new SketchRandom(Sketch.seed(r.x, r.y, r.width, r.height));
    const wall = Sketch.seed(r.x, r.y, r.width, r.height).toString();
    for (let row = 0; row < rows; row++) {
      let x = r.x - (row % 2 === 0 ? 0 : w / 2);
      while (x < maxX(r) - 0.5) {
        const x0 = Math.max(x, r.x), x1 = Math.min(x + w, maxX(r));
        if (x1 - x0 > 2) {
          const brick = this.addBrick(rect(x0, r.y + row * h, x1 - x0, h), random);
          brick.wall = wall;
          brick.isFoundation = row === 0;
        }
        x += w;
      }
    }
  }

  private addBrick(r: Rect, random: SketchRandom): BrickNode {
    const brick = new BrickNode(Path.rect(rect(-r.width / 2, -r.height / 2, r.width, r.height)));
    brick.rect = r;
    brick.name = "brick";
    brick.position = pt(r.x + r.width / 2, r.y + r.height / 2);
    const shade = random.range(0.88, 1.08);
    const c = GameScene.brickColor;
    brick.fill = rgb(Math.min(1, c.r * shade), Math.min(1, c.g * shade), Math.min(1, c.b * shade));
    brick.stroke = withAlpha(Palette.ink, 0.75);
    brick.lineWidth = 2.5;
    this.addChild(brick);
    this.attach(brick, { shapes: [{ kind: "box", width: r.width, height: r.height }], dynamic: false, friction: 0.8, category: Category.terrain });
    return brick;
  }

  /** After bricks are blown out: bricks no longer connected to their wall's bottom row tumble down as loose blocks. */
  collapseUnsupportedBricks() {
    const bricks = this.children.filter((c): c is BrickNode => c instanceof BrickNode && c.body !== undefined && !c.body.isDynamic());
    for (const wall of new Set(bricks.map((b) => b.wall))) {
      const members = bricks.filter((b) => b.wall === wall);
      const supported = new Set(members.filter((b) => b.isFoundation));
      const queue = members.filter((b) => b.isFoundation);
      while (queue.length > 0) {
        const brick = queue.pop()!;
        const reach = insetRect(brick.rect, -1, -1);
        for (const other of members) {
          if (!supported.has(other) && rectsIntersect(reach, other.rect)) {
            supported.add(other);
            queue.push(other);
          }
        }
      }
      for (const brick of members) {
        if (supported.has(brick) || !brick.body) continue;
        const body = brick.body;
        body.setType("dynamic");
        for (let f = body.getFixtureList(); f; f = f.getNext()) {
          f.setDensity(2);
          f.setFilterData({ groupIndex: 0, filterCategoryBits: Category.object, filterMaskBits: Category.all } as never);
        }
        body.resetMassData();
        body.setAwake(true);
        const i = info(body);
        i.category = Category.object;
        i.density = 2;
      }
    }
  }

  /** Bits flying out of an explosion or a broken thing. They bounce off terrain only, never touch the ball, and fade away. */
  spawnFragments(at: Point, o: { count: number; colors: Color[]; size: [number, number]; speed: [number, number]; spread?: number; away?: Point; seed: bigint }) {
    const random = new SketchRandom(o.seed);
    const spread = o.spread ?? 0;
    for (let i = 0; i < o.count; i++) {
      const s = random.range(o.size[0], o.size[1]);
      const shape = [pt(-s, -s * 0.6), pt(s * 0.9, -s * 0.4), pt(s * 0.3, s), pt(-s * 0.7, s * 0.5)];
      const bit = new ShapeNode(Path.polygon(shape));
      bit.position = pt(at.x + random.signed() * spread, at.y + random.signed() * spread);
      bit.fill = o.colors[Math.trunc(random.next() * o.colors.length) % o.colors.length];
      bit.stroke = withAlpha(Palette.ink, 0.6);
      bit.lineWidth = 1.5;
      bit.z = 25;
      let dir: Point;
      if (o.away && dist(bit.position, o.away) > 1) {
        const d = norm(sub(bit.position, o.away));
        dir = rotate(d, random.signed() * 0.6);
      } else {
        const a = random.range(0, 2 * Math.PI);
        dir = pt(Math.cos(a), Math.sin(a));
      }
      const v = mul(dir, random.range(o.speed[0], o.speed[1]));
      this.addChild(bit);
      const body = this.attach(bit, { shapes: [{ kind: "polygon", points: shape }], category: Category.debris, collision: Category.terrain, restitution: 0.4 });
      body.setLinearVelocity({ x: v.x, y: v.y + random.range(100, 300) });
      body.setAngularVelocity(random.signed() * 14);
      bit.run(Actions.sequence(Actions.wait(random.range(0.7, 1.2)), Actions.fadeOut(0.4), Actions.remove()));
    }
  }

  // MARK: - TNT

  /** The TNT bundle: three red sticks with a sparking fuse. Fixed where it is put; explodes when hit. */
  addTNT(p: Point) {
    const { width, height } = TNTSize;
    const w = width / 2, h = height / 2;
    const node = new TNTNode(Path.rect(rect(-w, -h, width, height)));
    node.name = "tnt";
    node.position = p;
    node.z = 4;
    sketchShape(node, centeredCorners(width, height), { fill: rgb(0.85, 0.2, 0.18), hatch: null, ink: Palette.ink, seed: Sketch.seed(p.x, p.y), lineWidth: 4 });
    const sticks = new Path();
    for (const x of [-w / 3, w / 3]) sticks.moveTo(x, -h + 4).lineTo(x, h - 4);
    node.addChild(ink(sticks, withAlpha(Palette.ink, 0.6), 2.5));
    const text = label("TNT", { size: 26, color: Palette.white, v: "center" });
    text.rotation = Math.PI / 2;
    node.addChild(text);
    node.addChild(ink(new Path().moveTo(0, h).quadTo(-6, h + 22, 18, h + 28), Palette.ink, 3));
    const spark = new ShapeNode(Path.circle(8));
    spark.position = pt(18, h + 28);
    spark.fill = Palette.highlight;
    spark.stroke = Palette.orange;
    spark.lineWidth = 3;
    if (this.mode !== "edit") spark.run(Actions.forever(Actions.sequence(Actions.scaleTo(1.5, 0.08), Actions.scaleTo(0.8, 0.08))));
    node.addChild(spark);
    this.addChild(node);
    this.attach(node, {
      shapes: [{ kind: "box", width, height }], dynamic: false, friction: 0.7, category: Category.object,
      contactTest: Category.ball | Category.object | Category.water,
    });
  }

  /** Something hit the TNT at `speed`: it goes off if that's hard enough. */
  private hitTNT(tnt: TNTNode, s: number) {
    if (tnt.exploded || s < this.spec.limits.tntTriggerSpeed) return;
    this.explode(tnt);
  }

  /** Sets the TNT off right away. */
  explode(tnt: TNTNode) {
    if (tnt.exploded || !tnt.inScene) return;
    tnt.exploded = true;
    const center = tnt.position;
    tnt.removeFromParent();
    this.blast(center, this.spec.limits.tntRadius, this.spec.limits.tntPower);
  }

  /** An explosion: throws things away from `center`, breaks glass, lines and bricks within `radius`, sets off TNT and rockets in range. */
  blast(center: Point, radius: number, power: number) {
    Sound.play("explosion", Math.min(1, 0.4 + radius / 500), 0.1);
    // Other TNT in the blast goes off a moment later: a chain reaction. Rockets in range take off.
    for (const other of this.children) {
      if (other instanceof TNTNode && !other.exploded && dist(other.position, center) < radius) {
        other.run(Actions.sequence(Actions.wait(0.12), Actions.run(() => this.explode(other))));
      }
      if (other instanceof RocketNode && !other.launched && dist(other.position, center) < radius) {
        other.run(Actions.sequence(Actions.wait(0.1), Actions.run(() => this.launch(other))));
      }
    }
    // Rewinding past an explosion isn't possible, so the last move can no longer be taken back.
    this.clearUndo();
    this.controller?.withdrawRetry();

    // Break things. Collect first: the scene can't change while it is being walked.
    const glass: GlassNode[] = [], lines: Node[] = [], bricks: BrickNode[] = [];
    this.walk((node) => {
      if (node instanceof BrickNode && dist(node.scenePosition, center) < radius * 0.7) bricks.push(node);
      if (node instanceof GlassNode && !node.isBroken && distanceToRect(center, node.rectInWorld) < radius) glass.push(node);
      if (node.name === "drawnLine") {
        const frame = node.accumulatedFrame();
        if (frame && distanceToRect(center, frame) < radius) lines.push(node);
      }
    });
    glass.forEach((g) => this.shatter(g));
    lines.forEach((l) => this.removeDrawnLine(l));
    bricks.forEach((brick, i) => {
      const p = brick.scenePosition;
      brick.removeFromParent();
      this.spawnFragments(p, {
        count: bricks.length > 30 ? 1 : 2, colors: [GameScene.brickColor, darker(GameScene.brickColor)],
        size: [6, 12], speed: [300, 900], spread: 8, away: center, seed: Sketch.seed(p.x, p.y, i),
      });
    });
    if (bricks.length > 0) {
      this.collapseUnsupportedBricks();
      Sound.play("bricks", 1, 0.2);
    }

    // Throw everything outwards: full power at the centre, none at the edge. Heavy things move less.
    const refMass = this.balls[0]?.body?.getMass() ?? Math.PI * ballRadius(this.spec) ** 2;
    this.enumerateBodies((body, node) => {
      if ((info(body).category & Category.debris) !== 0) return;
      const p = node.position;
      const d = dist(p, center);
      if (d >= radius) return;
      const falloff = 1 - d / radius;
      const dir = d > 1 ? mul(sub(p, center), 1 / d) : pt(0, 1);
      const dv = Math.min((power * falloff * refMass) / body.getMass(), power * falloff * 1.3);
      const v = body.getLinearVelocity();
      body.setLinearVelocity({ x: v.x + dir.x * dv, y: v.y + dir.y * dv });
    });
    this.resetBallRest();

    // Debris, sparks and smoke, and a short shake.
    this.spawnFragments(center, { count: 14, colors: [withAlpha(Palette.ink, 0.8), white(0.45)], size: [5, 11], speed: [500, 1300], spread: 20, seed: Sketch.seed(center.x, center.y, 1) });
    this.spawnFragments(center, { count: 10, colors: [Palette.highlight, Palette.orange], size: [3, 7], speed: [700, 1600], spread: 10, seed: Sketch.seed(center.x, center.y, 2) });
    const puffRNG = new SketchRandom(Sketch.seed(center.x, center.y, 3));
    for (let i = 0; i < 7; i++) {
      const puff = new ShapeNode(Path.circle(puffRNG.range(30, 60)));
      puff.position = pt(center.x + puffRNG.signed() * radius * 0.3, center.y + puffRNG.signed() * radius * 0.25);
      puff.fill = white(0.55, 0.35);
      puff.stroke = withAlpha(Palette.ink, 0.25);
      puff.lineWidth = 2;
      puff.z = 28;
      puff.setScale(0.4);
      this.addChild(puff);
      const dx = puffRNG.signed() * 60, dy = puffRNG.range(60, 140);
      puff.run(Actions.sequence(
        Actions.group(Actions.scaleTo(1.4, 0.9), Actions.moveBy(dx, dy, 0.9), Actions.sequence(Actions.wait(0.4), Actions.fadeOut(0.5))),
        Actions.remove(),
      ));
    }
    // Smaller blasts shake less. Ends back where the camera belongs.
    const shake = Math.min(1, radius / 300);
    this.cam.run(Actions.sequence(
      ...Array.from({ length: 6 }, (_, i) => {
        const m = i % 2 === 0 ? 1 : -1;
        return Actions.moveBy(m * (14 - i * 2) * shake, -m * (10 - i) * shake, 0.04);
      }),
      Actions.run(() => this.applyCamera()),
    ));

    // A scribbled burst.
    const random = new SketchRandom(Sketch.seed(center.x, center.y));
    const spikes = 14;
    const star: Point[] = [];
    for (let i = 0; i < spikes * 2; i++) {
      const a = (i / (spikes * 2)) * 2 * Math.PI;
      const r = (i % 2 === 0 ? radius * 0.5 : radius * 0.22) * random.range(0.8, 1.2);
      star.push(pt(Math.cos(a) * r, Math.sin(a) * r));
    }
    const burst = new ShapeNode(Path.polygon(star));
    burst.position = center;
    burst.fill = Palette.highlight;
    burst.stroke = rgb(0.95, 0.45, 0.1);
    burst.lineWidth = 6;
    burst.z = 30;
    burst.setScale(0.3);
    this.addChild(burst);
    burst.run(Actions.sequence(Actions.group(Actions.scaleTo(1.1, 0.18), Actions.rotateBy(0.3, 0.4)), Actions.fadeOut(0.3), Actions.remove()));
    const ring = ink(Sketch.circle({ radius, seed: 5n, wobble: 8, passes: 1 }), withAlpha(Palette.orange, 0.6), 5);
    ring.position = center;
    ring.z = 29;
    ring.setScale(0.2);
    this.addChild(ring);
    ring.run(Actions.sequence(Actions.group(Actions.scaleTo(1, 0.3), Actions.fadeOut(0.4)), Actions.remove()));
  }

  // MARK: - Rockets

  addRocket(p: Point, angle: number): RocketNode {
    const node = new RocketNode(Path.rect(rect(-RocketSize.width / 2, -RocketSize.height / 2, RocketSize.width, RocketSize.height)));
    node.name = "rocket";
    node.position = p;
    node.rotation = angle;
    node.direction = pt(Math.cos(angle), Math.sin(angle));
    node.z = 4;
    const seed = Sketch.seed(p.x, p.y);
    const red = rgb(0.85, 0.2, 0.18);
    RocketShape.fins.forEach((fin, i) => {
      const shape = new ShapeNode(Path.polygon(fin));
      sketchShape(shape, fin, { fill: red, hatch: null, ink: Palette.ink, seed: seedAdd(seed, i + 3), lineWidth: 3.5 });
      node.addChild(shape);
    });
    const body = new ShapeNode(Path.polygon(RocketShape.body));
    sketchShape(body, RocketShape.body, { fill: white(0.96), hatch: null, ink: Palette.ink, seed, lineWidth: 4 });
    node.addChild(body);
    // A red nose cone and a round window.
    const noseShape = [pt(26, -18), pt(60, 0), pt(26, 18)];
    const nose = new ShapeNode(Path.polygon(noseShape));
    sketchShape(nose, noseShape, { fill: red, hatch: null, ink: Palette.ink, seed: seedAdd(seed, 1), lineWidth: 4 });
    node.addChild(nose);
    const window = new ShapeNode(Path.circle(8));
    window.position = pt(4, 0);
    window.fill = rgb(0.55, 0.78, 0.95);
    window.stroke = Palette.ink;
    window.lineWidth = 3;
    node.addChild(window);
    node.fill = clear;
    node.stroke = clear;
    this.addChild(node);
    this.attach(node, {
      shapes: [{ kind: "box", width: RocketSize.width, height: RocketSize.height }], dynamic: false, friction: 0.6,
      category: Category.object, contactTest: Category.ball | Category.object | Category.wheel | Category.water,
    });
    return node;
  }

  /** Fires the rocket: a body about three balls heavy that speeds itself back up every frame (thrust). */
  launch(rocket: RocketNode) {
    if (rocket.launched || !rocket.inScene) return;
    rocket.launched = true;
    if (rocket === this.aimingRocket) this.stopAiming();
    Sound.play("rocket", 1, 0.1);
    if (rocket.body) this.world.destroyBody(rocket.body);
    // A little slimmer than the rocket, so one sitting just above the ground doesn't graze it.
    const size = { width: RocketSize.width, height: RocketSize.height - 14 };
    const body = this.attach(rocket, {
      shapes: [{ kind: "box", ...size }],
      gravity: false, fixedRotation: true, linearDamping: 0, friction: 0, restitution: 0, density: 3,
      category: Category.object, collision: Category.ball | Category.object | Category.wheel,
      contactTest: Solid, bullet: true,
    });
    // It doesn't collide with terrain or glass, but notices touching them.
    body.createFixture(new planck.BoxShape(size.width / 2, size.height / 2), {
      isSensor: true, density: 0, filterCategoryBits: Category.sensor, filterMaskBits: Category.terrain | Category.glass | Category.pivot,
    });
    const v = mul(rocket.direction, this.spec.limits.rocketSpeed * 0.3);
    body.setLinearVelocity(v);
    rocket.z = 26;

    const flame = new ShapeNode(new Path().moveTo(-50, -12).quadTo(-110, 0, -50, 12));
    flame.fill = Palette.highlight;
    flame.stroke = Palette.orange;
    flame.lineWidth = 4;
    flame.z = -1;
    flame.run(Actions.forever(Actions.sequence(Actions.scaleXTo(1.4, 0.05), Actions.scaleXTo(0.8, 0.05))));
    rocket.addChild(flame);

    // Things it moves can't be put back.
    this.clearUndo();
    this.controller?.withdrawRetry();
  }

  /** The flying rocket touches `node`: glass and bricks break, movable things are pushed, and anything fixed (or the heavy block) makes it explode. */
  private rocketTouched(rocket: RocketNode, node: Node, at: Point) {
    const body = node.body;
    if (!rocket.launched || !rocket.inScene || !node.inScene || node === rocket || !body || node.name === "bounds" ||
        (info(body).category & Category.water) !== 0) return;
    if (node instanceof GlassNode) {
      this.shatter(node);
      return;
    }
    if (node instanceof BrickNode && !body.isDynamic()) {
      const p = node.scenePosition;
      node.removeFromParent();
      this.spawnFragments(p, {
        count: 3, colors: [GameScene.brickColor, darker(GameScene.brickColor)], size: [6, 12], speed: [300, 800], spread: 8,
        away: rocket.position, seed: Sketch.seed(p.x, p.y, 9),
      });
      rocket.brokeBricks = true;
      Sound.play("bricks", 0.7, 0.15);
      return;
    }
    // Movable things are pushed. Another rocket isn't: they both go off.
    if (isMoving(body) && info(body).density < BlockDensity && !(node instanceof RocketNode)) return;
    // Something fixed only counts when it is in front: not one the rocket merely grazes along its side.
    if (dot(sub(at, rocket.position), rocket.direction) <= 0) return;
    this.explodeRocket(rocket, at);
  }

  /** The rocket blows up where it is and is gone. */
  explodeRocket(rocket: RocketNode, at: Point) {
    if (!rocket.inScene) return;
    rocket.removeFromParent();
    this.blast(at, this.spec.limits.rocketBlastRadius, this.spec.limits.rocketBlastPower);
  }

  /** A point of the rocket's front half inside a fixed thing it touches, if any. */
  private pointAhead(rocket: RocketNode, fixture: Fixture): Point | null {
    const node = info(fixture.getBody()).node;
    const outline = this.cachedOutlines.find((o) => o.node === node);
    // Concave terrain: by its outline.
    const inside = (p: Point) => (fixture.getType() === "chain" ? outline !== undefined && polygonContains(outline.polygon, p) : fixture.testPoint(p));
    const d = rocket.direction, side = pt(-d.y, d.x);
    for (let t = 64; t >= 0; t -= 6) {
      for (const s of [0, -13, 13]) {
        const p = add(add(rocket.position, mul(d, t)), mul(side, s));
        if (inside(p)) return p;
      }
    }
    return null;
  }

  /** Flying rockets speed up, leave a smoke trail, explode if they are stuck, and are gone once out of the level. */
  updateRockets(dt: number) {
    if (dt <= 0) return;
    for (const rocket of [...this.children]) {
      if (!(rocket instanceof RocketNode) || !rocket.launched || !rocket.inScene) continue;
      const body = rocket.body;
      if (!body) continue;
      // What its feeler touches: glass and bricks break, fixed things ahead make it explode.
      const touching = this.sensorTouches.get(rocket);
      if (touching) {
        for (const fixture of [...touching]) {
          const node = info(fixture.getBody()).node;
          if (!node.inScene || node.body !== fixture.getBody()) {
            touching.delete(fixture);
            continue;
          }
          if (node instanceof GlassNode || node instanceof BrickNode) {
            touching.delete(fixture);
            this.rocketTouched(rocket, node, rocket.position);
            continue;
          }
          const p = this.pointAhead(rocket, fixture);
          if (p) {
            this.rocketTouched(rocket, node, p);
            break;
          }
        }
        if (!rocket.inScene) continue;
      }
      if (rocket.brokeBricks) {
        rocket.brokeBricks = false;
        this.collapseUnsupportedBricks();
      }
      // Its speed along its way after the last physics step: what it pushes slows it down.
      const v = body.getLinearVelocity();
      const along = v.x * rocket.direction.x + v.y * rocket.direction.y;
      // Held up by something it can't move: it blows up.
      rocket.flightTime += dt;
      rocket.stuckTime = rocket.flightTime > 0.1 && along < 150 ? rocket.stuckTime + dt : 0;
      if (rocket.stuckTime > 0.15) {
        this.explodeRocket(rocket, add(rocket.position, mul(rocket.direction, RocketSize.width / 2)));
        continue;
      }
      // Thrust: speeds up again towards the level's rocket speed, always straight along its way.
      const s = Math.min(Math.max(along, 0) + 3000 * dt, this.spec.limits.rocketSpeed);
      body.setLinearVelocity(mul(rocket.direction, s));
      if (!rectContains(insetRect(World.bounds, -200, -200), rocket.position)) {
        rocket.removeFromParent();
        continue;
      }
      rocket.trailTime += dt;
      if (rocket.trailTime > 0.03) {
        rocket.trailTime = 0;
        const puff = new ShapeNode(Path.circle(12));
        puff.position = sub(rocket.position, mul(rocket.direction, 70));
        puff.fill = white(0.6, 0.45);
        puff.stroke = withAlpha(Palette.ink, 0.25);
        puff.lineWidth = 2;
        puff.z = 25;
        this.addChild(puff);
        puff.run(Actions.sequence(Actions.group(Actions.scaleTo(2.2, 0.6), Actions.fadeOut(0.6)), Actions.remove()));
      }
    }
  }

  // MARK: - Rivets

  /** The rivet a stroke starting at `p` starts from, if any. */
  rivetNear(p: Point, within: number): RivetNode | null {
    let best: RivetNode | null = null;
    for (const r of this.rivets) {
      if (!r.inScene) continue;
      const d = dist(r.scenePosition, p);
      if (d <= within && (!best || d < dist(best.scenePosition, p))) best = r;
    }
    return best;
  }

  /** A new line was drawn from a rivet: the first one carries the rivet, later ones are pinned to it. */
  joinRivet(rivet: RivetNode, line: DrawnLineNode) {
    const anchor = rivet.scenePosition;
    if (rivet.host && rivet.host.body && line.body) {
      this.world.createJoint(new planck.RevoluteJoint({}, rivet.host.body, line.body, anchor));
    } else {
      rivet.host = line;
      rivet.moveToParent(line);
    }
  }

  /** Takes a drawn line out of the world (a blast broke it): its rivets go with it. */
  removeDrawnLine(line: Node) {
    line.removeFromParent();
    this.rivets = this.rivets.filter((r) => r.inScene);
  }

  // MARK: - Clocks

  /** The clock: a round face with tick marks, the seconds left, and a red wedge for the time left. */
  addClock(p: Point) {
    const r = ClockRadius;
    const node = new ClockNode(Path.circle(r));
    node.name = "clock";
    node.position = p;
    node.z = 4;
    // Two little bells on top, behind the face.
    for (const side of [-1, 1]) {
      const bell = new ShapeNode(Path.circle(r * 0.32));
      bell.position = pt(side * r * 0.62, r * 0.78);
      sketchShape(bell, circlePoints(r * 0.32, 16), { fill: Palette.highlight, hatch: null, ink: Palette.ink, seed: Sketch.seed(p.x, p.y, side), lineWidth: 3 });
      node.addChild(bell);
    }
    const face = new ShapeNode(Path.circle(r));
    sketchShape(face, circlePoints(r), { fill: white(0.98), hatch: null, ink: Palette.ink, seed: Sketch.seed(p.x, p.y), lineWidth: 4 });
    node.addChild(face);
    node.wedge.fill = rgb(0.9, 0.3, 0.25, 0.35);
    node.addChild(node.wedge);
    const ticks = new Path();
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * 2 * Math.PI;
      const inner = i % 3 === 0 ? 0.68 : 0.78;
      ticks.moveTo(Math.cos(a) * r * inner, Math.sin(a) * r * inner).lineTo(Math.cos(a) * r * 0.88, Math.sin(a) * r * 0.88);
    }
    node.addChild(ink(ticks, withAlpha(Palette.ink, 0.7), 2.5));
    node.countdown = this.spec.limits.clockSeconds;
    node.remaining = node.countdown;
    node.label.font = "marker";
    node.label.fontSize = 34;
    node.label.color = Palette.ink;
    node.label.vAlign = "center";
    node.addChild(node.label);
    this.showTime(node);
    this.addChild(node);
    this.attach(node, { shapes: [{ kind: "circle", radius: r }], dynamic: false, friction: 0.6, category: Category.object });
  }

  /** Whether a clock is still counting down (the attempt isn't over while one is). */
  get clockTicking(): boolean {
    return this.children.some((c) => c instanceof ClockNode);
  }

  /** Where the TNT and the rockets not yet fired are, within a clock's range of `p`. */
  clockTargets(p: Point): Point[] {
    const range = this.spec.limits.clockRadius;
    return this.children
      .flatMap((n) => (n instanceof TNTNode && !n.exploded) || (n instanceof RocketNode && !n.launched) ? [n.position] : [])
      .filter((q) => dist(q, p) < range);
  }

  /** Counts the clocks down (ticking each second); at zero a clock goes off. */
  private updateClocks(dt: number) {
    if (dt <= 0) return;
    for (const clock of [...this.children]) {
      if (!(clock instanceof ClockNode)) continue;
      const before = Math.ceil(clock.remaining);
      clock.remaining -= dt;
      if (clock.remaining <= 0) {
        this.ring(clock);
      } else if (Math.ceil(clock.remaining) !== before) {
        this.showTime(clock);
        Sound.play("tap", 0.6, 0.2);
        clock.run(Actions.sequence(Actions.scaleTo(1.08, 0.05), Actions.scaleTo(1, 0.1)));
      }
    }
  }

  private showTime(clock: ClockNode) {
    clock.label.text = `${Math.max(1, Math.ceil(clock.remaining))}`;
    // The wedge: the share of the countdown left, from twelve o'clock, clockwise.
    const share = Math.max(clock.remaining, 0) / clock.countdown;
    clock.wedge.path = new Path().moveTo(0, 0).arc(0, 0, ClockRadius * 0.86, Math.PI / 2, Math.PI / 2 - share * 2 * Math.PI, true).close();
  }

  /** The clock goes off: TNT in range explodes and rockets fire, a moment later; the clock pops and is gone. */
  private ring(clock: ClockNode) {
    const center = clock.position;
    const range = this.spec.limits.clockRadius;
    clock.removeFromParent();
    // Something is about to happen: the ball resting until now doesn't end the attempt yet.
    this.resetBallRest();
    this.clearUndo();
    this.controller?.withdrawRetry();
    Sound.play("spring", 1, 0.1);
    for (const n of this.children) {
      if (n instanceof TNTNode && !n.exploded && dist(n.position, center) < range) {
        n.run(Actions.sequence(Actions.wait(0.1), Actions.run(() => this.explode(n))));
      }
      if (n instanceof RocketNode && !n.launched && dist(n.position, center) < range) {
        n.run(Actions.sequence(Actions.wait(0.1), Actions.run(() => this.launch(n))));
      }
    }
    // The pop: a ring of short strokes and a few bits flying off.
    const burst = new Path();
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * 2 * Math.PI;
      burst.moveTo(Math.cos(a) * ClockRadius * 1.2, Math.sin(a) * ClockRadius * 1.2).lineTo(Math.cos(a) * ClockRadius * 1.8, Math.sin(a) * ClockRadius * 1.8);
    }
    const lines = ink(burst, Palette.orange, 5);
    lines.position = center;
    lines.z = 30;
    this.addChild(lines);
    lines.run(Actions.sequence(Actions.group(Actions.scaleTo(1.4, 0.25), Actions.fadeOut(0.3)), Actions.remove()));
    this.spawnFragments(center, { count: 8, colors: [withAlpha(Palette.ink, 0.8), Palette.highlight], size: [4, 9], speed: [300, 700], spread: 10, seed: Sketch.seed(center.x, center.y, 7) });
  }

  // MARK: - Level creator support (edit mode)

  private static hitContext: CanvasRenderingContext2D | null = null;

  /** What is at a world point: the ball, an object, or the goal. Where objects overlap, the smallest one wins. */
  editorHit(p: Point): EditorHit | null {
    if (this.levelBall && dist(this.levelBall.position, p) <= ballRadius(this.spec) + 8) return { kind: "ball" };
    let best: { index: number; area: number } | null = null;
    for (let index = this.groups.length - 1; index >= 0; index--) {
      const group = this.groups[index];
      if (!group || !GameScene.contains(group, p)) continue;
      const area = GameScene.filledArea(group);
      if (!best || area < best.area) best = { index, area };
    }
    if (best) return { kind: "object", index: best.index };
    if (dist(this.spec.goal.position, p) <= this.spec.goal.radius) return { kind: "goal" };
    return null;
  }

  /** The world-space bounding box of an item, for the selection outline. */
  editorFrame(hit: EditorHit): Rect | null {
    if (hit.kind === "ball") {
      if (!this.spec.ball) return null;
      const r = this.spec.ball.radius;
      return rect(this.spec.ball.position.x - r, this.spec.ball.position.y - r, 2 * r, 2 * r);
    }
    if (hit.kind === "goal") {
      const r = this.spec.goal.radius;
      return rect(this.spec.goal.position.x - r, this.spec.goal.position.y - r, 2 * r, 2 * r);
    }
    return this.groups[hit.index]?.accumulatedFrame() ?? null;
  }

  /** Size of an object for picking between overlapping ones: the box of its filled shapes. */
  private static filledArea(group: Node): number {
    let box: Rect | null = null;
    const visit = (node: Node) => {
      if (node instanceof ShapeNode && node.fill.a > 0.01 && node.path) {
        const b = node.path.bounds();
        if (b) {
          const m = node.sceneMatrix;
          for (const c of [pt(b.x, b.y), pt(maxX(b), b.y), pt(b.x, maxY(b)), pt(maxX(b), maxY(b))]) {
            const q = apply(m, c);
            box = unionRect(box, rect(q.x, q.y, 0, 0));
          }
        }
      }
      node.children.forEach(visit);
    };
    visit(group);
    const frame: Rect | null = box ?? group.accumulatedFrame();
    return frame ? frame.width * frame.height : 0;
  }

  /** Hit test against what is actually drawn: fills where filled, and the pen line (at least 16 wide) where only stroked. */
  private static contains(node: Node, p: Point): boolean {
    if (node.hidden || node.alpha <= 0.01) return false;
    if (node instanceof ShapeNode && node.path) {
      const ctx = (GameScene.hitContext ??= typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null);
      if (ctx) {
        const local = apply(invert(node.sceneMatrix), p);
        const path = node.path.path2D();
        if (node.fill.a > 0.01 && ctx.isPointInPath(path, local.x, local.y)) return true;
        if (node.stroke.a > 0.01 && node.lineWidth > 0) {
          ctx.lineWidth = Math.max(node.lineWidth, 16);
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          if (ctx.isPointInStroke(path, local.x, local.y)) return true;
        }
      }
    }
    return node.children.some((c) => GameScene.contains(c, p));
  }

  /** Whether the rect lies inside the world. */
  static inWorld(r: Rect): boolean {
    return rectContainsRect(World.bounds, r);
  }
}
