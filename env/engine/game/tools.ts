import { Sound } from "../audio/sound";
import { type FieldSpec, num } from "../levels/schema";
import { type ToolLimits, ballRadius } from "../levels/spec";
import {
  BlockDensity, BlockSize, ClockRadius, LineBodyThickness, LineDensity, LineSampleSpacing, LineThickness, PushMaxArrow,
  RivetClearance, RivetRadius, RocketSize, TNTSize,
} from "./constants";
import {
  type Point, type Rect, World, add, centeredCorners, dist, insetRect, len, mul, norm, pt, rect, rectContains, rectContainsRect, rotate, round, sub,
} from "./geom";
import { LabelNode, ShapeNode, ink } from "./node";
import { DrawnLineNode, RivetNode, rocketOutline, sketchShape } from "./objects";
import { Palette, clear, rgb, withAlpha } from "./palette";
import { Path } from "./path";
import { Category, type ShapeSpec, Solid } from "./physics";
import type { GameScene } from "./scene";
import { Sketch } from "./sketch";

/** Handles one tool's touch gesture in the scene. A fresh handler is created per scene. */
export interface ToolHandler {
  began(p: Point, scene: GameScene): void;
  moved(p: Point, scene: GameScene): void;
  /** Applies the tool. If one unit was used, returns the numbers that make `perform` repeat exactly this action. */
  ended(p: Point, scene: GameScene): number[] | null;
  cancel(scene: GameScene): void;
  /** Applies the tool from numbers in a scripted solution (`"<tool>:a,b,…"`). Returns true if used. */
  perform(args: number[], scene: GameScene): boolean;
}

/** Everything the UI needs to know about a tool, plus how to make its handler. */
export interface ToolInfo {
  id: string;
  title: string;
  symbol: string;
  instruction: string;
  detail: (limits: ToolLimits) => string;
  /** Per-level settings of this tool (keys inside the level's `limits`), shown in the level creator. */
  limitFields: FieldSpec[];
  /** If set, the player can take back this tool's last use, this many times per try. */
  retry?: { title: string; count: (limits: ToolLimits) => number };
  makeHandler: () => ToolHandler;
}

const rounded = (p: Point) => pt(round(p.x), round(p.y));

// MARK: - Push

/** A one-time push on the ball. Drag away from the ball to aim; the arrow length sets the strength. */
class PushTool implements ToolHandler {
  static info: ToolInfo = {
    id: "force",
    title: "Push",
    symbol: "push",
    instruction: "Drag away from the ball to aim — longer arrow, stronger push. Release to launch.",
    detail: (l) => `max ${Math.trunc(l.maxPushSpeed)} pt/s`,
    limitFields: [{ key: "maxPushSpeed", label: "Max push speed", type: num(200, 3000, 50, 1800) }],
    makeHandler: () => new PushTool(),
  };

  private velocity: Point | null = null;
  /** Which ball the push is for: the one nearest to where the finger went down. */
  private ballIndex = 0;

  began(p: Point, scene: GameScene) {
    this.ballIndex = scene.nearestBall(p)?.index ?? -1;
    this.aim(p, scene);
  }

  moved(p: Point, scene: GameScene) {
    this.aim(p, scene);
  }

  ended(_: Point, scene: GameScene): number[] | null {
    const v = this.velocity;
    this.velocity = null;
    if (!v) return null;
    const r = rounded(v);
    this.launch(r, this.ballIndex, scene);
    // The ball's index is only written when it isn't the level's own ball.
    return this.ballIndex === 0 ? [r.x, r.y] : [r.x, r.y, this.ballIndex];
  }

  cancel() {
    this.velocity = null;
  }

  perform(args: number[], scene: GameScene): boolean {
    if (args.length !== 2 && args.length !== 3) return false;
    const index = args.length === 3 ? Math.trunc(args[2]) : 0;
    if (!scene.isPushable(index)) return false;
    this.launch(pt(args[0], args[1]), index, scene);
    return true;
  }

  private launch(v: Point, index: number, scene: GameScene) {
    const body = scene.balls[index]?.body;
    if (!body) return;
    body.setLinearVelocity(v);
    // Start it already rolling, so ground friction doesn't eat a third of the push.
    const radius = (scene.balls[index].path?.bounds()?.width ?? 2 * ballRadius(scene.spec)) / 2;
    body.setAngularVelocity(-v.x / radius);
    body.setAwake(true);
    scene.resetBallRest();
  }

  private aim(p: Point, scene: GameScene) {
    if (!scene.isPushable(this.ballIndex)) return;
    const origin = scene.balls[this.ballIndex].position;
    const raw = sub(p, origin);
    const length = Math.min(len(raw), PushMaxArrow);
    if (length <= 20) {
      this.velocity = null;
      scene.clearPreview();
      return;
    }
    const dir = norm(raw);
    const strength = length / PushMaxArrow;
    this.velocity = mul(dir, strength * scene.spec.limits.maxPushSpeed);
    const tip = add(origin, mul(dir, length));
    const side = pt(-dir.y, dir.x);
    const start = add(origin, mul(dir, ballRadius(scene.spec)));
    const a = add(sub(tip, mul(dir, 34)), mul(side, 22)), b = sub(sub(tip, mul(dir, 34)), mul(side, 22));
    const path = new Path().moveTo(start.x, start.y).lineTo(tip.x, tip.y).moveTo(a.x, a.y).lineTo(tip.x, tip.y).lineTo(b.x, b.y);
    // From pen blue (gentle) to marker red (full strength).
    const color = pushColor(strength);
    scene.showPreview(path, color, 10);
    scene.showLabel(`${Math.trunc(strength * 100)}%`, add(add(tip, mul(dir, 40)), pt(0, -10)), color);
  }
}

export function pushColor(strength: number) {
  return rgb(0.18 + 0.68 * strength, 0.36 - 0.11 * strength, 0.72 - 0.5 * strength);
}

// MARK: - Heavy block

/** Drops a heavy square block wherever the player releases, if the spot is free. */
class BlockTool implements ToolHandler {
  static info: ToolInfo = {
    id: "block",
    title: "Heavy Block",
    symbol: "block",
    instruction: "Touch where the block should go — drag to adjust, release to drop it.",
    detail: () => "very heavy",
    limitFields: [],
    makeHandler: () => new BlockTool(),
  };

  began(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  moved(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  ended(p: Point, scene: GameScene): number[] | null {
    const c = rounded(BlockTool.clamped(p));
    return this.place(c, scene) ? [c.x, c.y] : null;
  }

  cancel() {}

  perform(args: number[], scene: GameScene): boolean {
    if (args.length !== 2) return false;
    return this.place(BlockTool.clamped(pt(args[0], args[1])), scene);
  }

  private static clamped(p: Point): Point {
    const w = BlockSize.width / 2, h = BlockSize.height / 2;
    return pt(Math.min(Math.max(p.x, w), World.width - w), Math.min(Math.max(p.y, h), World.height - h));
  }

  private static rectAt(c: Point): Rect {
    return rect(c.x - BlockSize.width / 2, c.y - BlockSize.height / 2, BlockSize.width, BlockSize.height);
  }

  private ghost(p: Point, scene: GameScene) {
    const r = BlockTool.rectAt(BlockTool.clamped(p));
    const color = scene.isAreaFree(r) ? Palette.block : Palette.invalid;
    scene.showPreview(Path.rect(r), color, 4, withAlpha(color, 0.35));
  }

  private place(c: Point, scene: GameScene): boolean {
    if (!scene.isAreaFree(BlockTool.rectAt(c))) return false;
    const { width, height } = BlockSize;
    const node = new ShapeNode(Path.rect(rect(-width / 2, -height / 2, width, height)));
    node.position = c;
    sketchShape(node, centeredCorners(width, height), {
      fill: Palette.block, hatch: withAlpha(Palette.ink, 0.3), ink: Palette.ink, seed: Sketch.seed(c.x, c.y), spacing: 13, crossHatch: true,
    });
    const l = new LabelNode("10t");
    l.fontSize = 34;
    l.color = Palette.ink;
    l.vAlign = "center";
    node.addChild(l);
    scene.addChild(node);
    scene.attach(node, {
      shapes: [{ kind: "box", width, height }], density: BlockDensity, friction: 0.7, restitution: 0.05,
      category: Category.object, contactTest: Solid,  // for the thud when it lands
    });
    return true;
  }
}

// MARK: - Draw line

/** Free-drawn line that becomes a rigid body of uniform density when released. */
class LineTool implements ToolHandler {
  static info: ToolInfo = {
    id: "line",
    title: "Draw Line",
    symbol: "line",
    instruction: "Draw with your finger. Release to drop the line into the world.",
    detail: (l) => `max length ${Math.trunc(l.maxLineLength)}`,
    limitFields: [
      { key: "maxLineLength", label: "Max line length", type: num(100, 2000, 50, 800) },
      { key: "lineRedraws", label: "Redraws per try", type: num(0, 5, 1, 2) },
    ],
    retry: { title: "Redraw line", count: (l) => l.lineRedraws },
    makeHandler: () => new LineTool(),
  };

  private points: Point[] = [];
  private length = 0;
  /** The rivet the stroke started from: near it, the line may cross what it is joined to. */
  private rivet: RivetNode | null = null;

  began(p: Point, scene: GameScene) {
    this.points = [];
    this.length = 0;
    this.rivet = null;
    this.start(p, scene);
    this.redraw(p, scene);
  }

  /** A stroke starts on free space, or from a rivet (at its middle). */
  private start(p: Point, scene: GameScene) {
    const rivet = scene.rivetNear(p, rivetGrab(scene));
    if (rivet) {
      this.rivet = rivet;
      this.points = [rivet.scenePosition];
    } else if (scene.isPointFree(p, LineThickness / 2)) {
      this.points = [p];
    }
  }

  moved(p: Point, scene: GameScene) {
    const last = this.points[this.points.length - 1];
    if (!last) {
      this.start(p, scene);
      this.redraw(p, scene);
      return;
    }
    const stepLength = dist(p, last);
    if (stepLength < LineSampleSpacing) return;
    const remaining = scene.spec.limits.maxLineLength - this.length;
    if (remaining > 1) {
      // Clip to the remaining length, and stop at anything solid.
      const end = stepLength > remaining ? add(last, mul(norm(sub(p, last)), remaining)) : p;
      // Right around a rivet anything goes: the stroke may start there, or end there.
      const around = scene.rivets
        .filter((r) => r === this.rivet || dist(r.scenePosition, end) < RivetClearance)
        .map((r) => ({ center: r.scenePosition, radius: RivetClearance }));
      if (scene.isSegmentFree(last, end, LineThickness / 2, around)) {
        this.points.push(end);
        this.length += dist(end, last);
        Sound.pencil(dist(end, last));
      }
    }
    this.redraw(p, scene);
  }

  ended(p: Point, scene: GameScene): number[] | null {
    this.finish(p, scene);
    const r = this.points.map(rounded);
    const placed = this.place(r, scene);
    this.cancel();
    return placed ? r.flatMap((q) => [q.x, q.y]) : null;
  }

  /** A stroke that ends near a rivet ends on it, and is joined there. */
  private finish(p: Point, scene: GameScene) {
    if (this.points.length < 2) return;
    const center = this.endRivet(p, scene);
    if (center) {
      const first = this.points[0];
      this.points = this.points.filter((q) => q === first || dist(q, center) >= RivetClearance);
      this.points.push(center);
      if (!this.rivet) this.points.reverse();
      return;
    }
    if (this.rivet) return;
    const blocked = this.points.findIndex((q) => !scene.isPointFree(q, LineThickness / 2));
    if (blocked > 0) this.points.splice(blocked);
  }

  cancel() {
    this.points = [];
    this.length = 0;
    this.rivet = null;
    Sound.stopPencil();
  }

  perform(args: number[], scene: GameScene): boolean {
    const path: Point[] = [];
    for (let i = 0; i + 1 < args.length; i += 2) path.push(pt(args[i], args[i + 1]));
    return this.place(path, scene);
  }

  /** The middle of the rivet the stroke would end on if the finger lifted now. */
  private endRivet(finger: Point, scene: GameScene): Point | null {
    const grab = rivetGrab(scene);
    const last = this.points[this.points.length - 1];
    if (this.points.length < 2 || !last) return null;
    const target = [scene.rivetNear(finger, grab), scene.rivetNear(last, grab)].find((r) => r && r !== this.rivet);
    if (!target) return null;
    const center = target.scenePosition;
    const except = [{ center, radius: RivetClearance }];
    if (this.rivet) except.push({ center: this.rivet.scenePosition, radius: RivetClearance });
    if (this.length + dist(last, center) > scene.spec.limits.maxLineLength + 1) return null;
    if (!scene.isSegmentFree(last, center, LineThickness / 2, except)) return null;
    return center;
  }

  private redraw(finger: Point, scene: GameScene) {
    const path = new Path();
    if (this.points.length > 0) path.lines(this.points);
    const center = this.endRivet(finger, scene);
    if (center) path.lineTo(center.x, center.y);
    scene.showPreview(path, withAlpha(Palette.line, 0.55), LineThickness);
    const max = scene.spec.limits.maxLineLength;
    scene.showLabel(`${Math.trunc(this.length)} / ${Math.trunc(max)}`, add(finger, pt(0, 50)), this.length >= max - 1 ? Palette.invalid : Palette.white);
  }

  private place(points: Point[], scene: GameScene): boolean {
    if (points.length < 2) return false;
    const sum = points.reduce((a, b) => add(a, b), pt(0, 0));
    const centroid = mul(sum, 1 / points.length);
    const local = points.map((q) => sub(q, centroid));
    const half = LineBodyThickness / 2;

    // Drawn from a rivet, or to one: no body right around it, so the lines joined there don't block each other.
    const rivet = scene.rivetNear(points[0], 4);
    const endCandidate = scene.rivetNear(points[points.length - 1], 4);
    const endRivet = endCandidate === rivet ? null : endCandidate;
    let solid = rivet ? LineTool.trim(local, sub(rivet.scenePosition, centroid), RivetClearance) : local;
    if (endRivet) solid = LineTool.trim([...solid].reverse(), sub(endRivet.scenePosition, centroid), RivetClearance).reverse();
    if (solid.length < 2) return false;

    // One thin quad per segment plus a round cap at every point, combined into a single rigid body.
    const shapes: ShapeSpec[] = solid.map((c) => ({ kind: "circle", radius: half, center: c }));
    for (let i = 0; i < solid.length - 1; i++) {
      if (dist(solid[i], solid[i + 1]) < 1) continue;
      const dir = norm(sub(solid[i + 1], solid[i]));
      const n = mul(pt(-dir.y, dir.x), half);
      shapes.push({ kind: "polygon", points: [sub(solid[i], n), sub(solid[i + 1], n), add(solid[i + 1], n), add(solid[i], n)] });
    }

    // Ballpoint look: a smooth stroke with a fainter second pass beside it.
    const visual = new Path();
    Sketch.addSmooth(local, visual);
    const node = new DrawnLineNode(visual);
    node.points = local;
    node.name = "drawnLine";
    node.position = centroid;
    node.stroke = Palette.line;
    node.lineWidth = LineThickness;
    const pass = ink(visual, withAlpha(Palette.line, 0.45), 3);
    pass.position = pt(2, -3);
    node.addChild(pass);
    scene.addChild(node);
    scene.attach(node, { shapes, density: LineDensity, friction: 0.8, restitution: 0.1, category: Category.object });
    for (const joined of [rivet, endRivet]) {
      if (!joined) continue;
      scene.joinRivet(joined, node);
      // Redrawing it would take the rivet along.
      scene.noRetryForThisUse = true;
    }
    return true;
  }

  /** The line without its start, up to `distance` from `center` (the line starts at `center`). */
  static trim(points: Point[], center: Point, distance: number): Point[] {
    const i = points.findIndex((q) => dist(q, center) >= distance);
    if (i < 0) return [];
    if (i === 0) return points;
    let lo = points[i - 1], hi = points[i];
    for (let k = 0; k < 20; k++) {
      const mid = mul(add(lo, hi), 0.5);
      if (dist(mid, center) < distance) lo = mid;
      else hi = mid;
    }
    const rest = points.slice(i);
    return dist(hi, rest[0]) < 1 ? rest : [hi, ...rest];
  }
}

// MARK: - Extra ball

/** Adds a blue ball where the player taps, if the spot is free and not in a no-drop zone or the goal. */
class BallTool implements ToolHandler {
  static info: ToolInfo = {
    id: "ball",
    title: "Extra Ball",
    symbol: "ball",
    instruction: "Touch where the blue ball should go — drag to adjust, release to drop it. It can't be pushed: knock it with other things. Not in red no-drop zones.",
    detail: () => "blue, can't be pushed",
    limitFields: [],
    makeHandler: () => new BallTool(),
  };

  began(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  moved(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  ended(p: Point, scene: GameScene): number[] | null {
    const q = rounded(p);
    return this.place(q, scene) ? [q.x, q.y] : null;
  }

  cancel() {}

  perform(args: number[], scene: GameScene): boolean {
    return args.length === 2 && this.place(pt(args[0], args[1]), scene);
  }

  /** Why a ball can't go at `p`, or null if it can. */
  static problem(p: Point, scene: GameScene): string | null {
    const r = ballRadius(scene.spec);
    if (!rectContains(insetRect(World.bounds, r, r), p)) return "off the page";
    if (scene.isInNoDropZone(rect(p.x - r, p.y - r, 2 * r, 2 * r))) return "no-drop zone";
    if (dist(p, scene.spec.goal.position) < scene.spec.goal.radius + r) return "too close to the goal";
    if (!scene.isPointFree(p, r)) return "not enough room";
    return null;
  }

  private ghost(p: Point, scene: GameScene) {
    const r = ballRadius(scene.spec);
    const problem = BallTool.problem(p, scene);
    const color = problem === null ? Palette.passiveBall : Palette.invalid;
    scene.showPreview(Path.circle(r, p), color, 4, withAlpha(color, 0.3));
    if (problem) scene.showLabel(problem, add(p, pt(0, r + 24)), Palette.invalid);
    else scene.showLabel("", p, clear);
  }

  private place(p: Point, scene: GameScene): boolean {
    if (BallTool.problem(p, scene) !== null) return false;
    scene.addBall({ position: p, radius: ballRadius(scene.spec) }, false);
    return true;
  }
}

// MARK: - TNT

/** Places a bundle of TNT. It explodes when something hits it hard enough. */
class TNTTool implements ToolHandler {
  static info: ToolInfo = {
    id: "tnt",
    title: "TNT",
    symbol: "tnt",
    instruction: "Touch where the TNT should go — drag to adjust, release to place it. It explodes when something hits it.",
    detail: (l) => `explodes when hit, blast ${Math.trunc(l.tntRadius)}`,
    limitFields: [
      { key: "tntTriggerSpeed", label: "Hit speed that sets it off", type: num(20, 1000, 10, 150) },
      { key: "tntRadius", label: "Blast radius", type: num(100, 800, 25, 300) },
      { key: "tntPower", label: "Blast power", type: num(200, 4000, 100, 1600) },
    ],
    makeHandler: () => new TNTTool(),
  };

  began(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  moved(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  ended(p: Point, scene: GameScene): number[] | null {
    const q = rounded(p);
    return this.place(q, scene) ? [q.x, q.y] : null;
  }

  cancel() {}

  perform(args: number[], scene: GameScene): boolean {
    return args.length === 2 && this.place(pt(args[0], args[1]), scene);
  }

  private static rectAt(p: Point): Rect {
    return rect(p.x - TNTSize.width / 2, p.y - TNTSize.height / 2, TNTSize.width, TNTSize.height);
  }

  private static fits(p: Point, scene: GameScene): boolean {
    const r = TNTTool.rectAt(p);
    return rectContainsRect(World.bounds, r) && scene.isAreaFree(insetRect(r, 2, 2));
  }

  private ghost(p: Point, scene: GameScene) {
    const color = TNTTool.fits(p, scene) ? Palette.ball : Palette.invalid;
    // The blast radius, so the player can see what it will reach.
    scene.showPreview(Path.rect(TNTTool.rectAt(p)), color, 4, withAlpha(color, 0.12));
    scene.showDashedPreview(Path.circle(scene.spec.limits.tntRadius, p), color, 4, [16, 12]);
  }

  private place(p: Point, scene: GameScene): boolean {
    if (!TNTTool.fits(p, scene)) return false;
    scene.addTNT(p);
    return true;
  }
}

// MARK: - Rocket

/** Whether a rocket fits there: inside the level and not overlapping anything solid (checked as a row of squares). */
export function rocketFits(p: Point, angle: number, scene: GameScene): boolean {
  const dir = pt(Math.cos(angle), Math.sin(angle));
  const side = RocketSize.height;
  return [-40, 0, 40].every((t) => {
    const c = add(p, mul(dir, t));
    const r = rect(c.x - side / 2, c.y - side / 2, side, side);
    return rectContainsRect(World.bounds, r) && scene.isAreaFree(insetRect(r, 2, 2));
  });
}

/** Places a rocket. It fires when something hits it, flies straight on, and explodes when it hits something solid. */
class RocketTool implements ToolHandler {
  static info: ToolInfo = {
    id: "rocket",
    title: "Rocket",
    symbol: "rocket",
    instruction: "Touch where the rocket should go, drag to adjust, release to place it. Then turn it with its ↻ handle. It fires when something hits it, smashes glass and bricks, pushes things along, and explodes when it hits something solid.",
    detail: (l) => (l.rocketTriggerSpeed > 0 ? `fires when hit at ${Math.trunc(l.rocketTriggerSpeed)}+` : "fires when touched"),
    limitFields: [
      { key: "rocketTriggerSpeed", label: "Hit speed that fires it (0: any touch)", type: num(0, 1000, 10, 0) },
      { key: "rocketSpeed", label: "Rocket speed", type: num(400, 3000, 50, 1600) },
      { key: "rocketBlastRadius", label: "Rocket blast radius", type: num(80, 500, 20, 200) },
      { key: "rocketBlastPower", label: "Rocket blast power", type: num(200, 4000, 100, 1400) },
    ],
    makeHandler: () => new RocketTool(),
  };

  private point: Point | null = null;

  began(p: Point, scene: GameScene) {
    this.point = p;
    this.ghost(scene);
  }

  moved(p: Point, scene: GameScene) {
    this.point = p;
    this.ghost(scene);
  }

  ended(p: Point, scene: GameScene): number[] | null {
    const q = rounded(p);
    const degrees = round((scene.rocketAngle * 180) / Math.PI);
    const rocket = this.place(q, (degrees * Math.PI) / 180, scene);
    if (!rocket) return null;
    scene.startAiming(rocket);
    return [q.x, q.y, degrees];
  }

  cancel() {
    this.point = null;
  }

  /** `rocket:x,y,degrees` (degrees counter-clockwise from pointing right; 90 is straight up). */
  perform(args: number[], scene: GameScene): boolean {
    return args.length === 3 && this.place(pt(args[0], args[1]), (args[2] * Math.PI) / 180, scene) !== null;
  }

  private ghost(scene: GameScene) {
    const p = this.point;
    if (!p) return;
    const a = scene.rocketAngle;
    const color = rocketFits(p, a, scene) ? Palette.ball : Palette.invalid;
    const turn = (q: Point) => add(p, rotate(q, a));
    scene.showPreview(new Path().addPath(rocketOutline(), turn), color, 4, withAlpha(color, 0.15));
    // Where it will fly: a dashed line from the nose to beyond the edge of the level.
    const n0 = turn(pt(RocketSize.width / 2 + 20, 0)), n1 = turn(pt(2 * World.width, 0));
    scene.showDashedPreview(new Path().moveTo(n0.x, n0.y).lineTo(n1.x, n1.y), color, 4, [22, 16]);
  }

  private place(p: Point, angle: number, scene: GameScene) {
    if (!rocketFits(p, angle, scene)) return null;
    return scene.addRocket(p, angle);
  }
}


// MARK: - Rivet

/** How far from the finger a line may be to put the rivet on it (about a fingertip on screen). */
const rivetReach = (scene: GameScene) => Math.max(30, 30 * scene.cameraScale);
/** Within this distance of an end of the line, the rivet goes on the end. */
const rivetSnap = (scene: GameScene) => Math.max(40, 40 * scene.cameraScale);
/** A stroke starting (or ending) this close to a rivet starts (or ends) on it. */
export const rivetGrab = (scene: GameScene) => Math.max(45, 40 * scene.cameraScale);

/** A rivet joins drawn lines: lines drawn from it turn freely around it but stay joined there. */
class RivetTool implements ToolHandler {
  static info: ToolInfo = {
    id: "rivet",
    title: "Rivet",
    symbol: "rivet",
    instruction: "Put a rivet on the end of a line, or anywhere free. Then draw lines starting from the rivet: they stay joined there but turn freely around it.",
    detail: () => "joins lines",
    limitFields: [],
    makeHandler: () => new RivetTool(),
  };

  private point: Point | null = null;

  began(p: Point, scene: GameScene) {
    this.point = p;
    this.ghost(scene);
  }

  moved(p: Point, scene: GameScene) {
    this.point = p;
    this.ghost(scene);
  }

  /** Records where the rivet went (not where the finger was), so a replay on any screen puts it in the same place. */
  ended(p: Point, scene: GameScene): number[] | null {
    const spot = RivetTool.spot(p, scene, rivetReach(scene), rivetSnap(scene));
    if (!spot) return null;
    const q = rounded(spot.at);
    return this.place(q, scene) ? [q.x, q.y] : null;
  }

  cancel() {
    this.point = null;
  }

  perform(args: number[], scene: GameScene): boolean {
    return args.length === 2 && this.place(pt(args[0], args[1]), scene);
  }

  /** Where a rivet touched at `p` goes: on the nearest drawn line, or right there if free. Null if nowhere. */
  static spot(p: Point, scene: GameScene, reach = 30, snap = 40): { line: DrawnLineNode | null; at: Point } | null {
    let nearest: { line: DrawnLineNode; at: Point } | null = null;
    for (const node of scene.children) {
      if (!(node instanceof DrawnLineNode)) continue;
      const at = node.nearestPoint(p);
      if (!at || dist(at, p) > reach) continue;
      if (!nearest || dist(at, p) < dist(nearest.at, p)) nearest = { line: node, at };
    }
    let spot: { line: DrawnLineNode | null; at: Point };
    if (nearest) {
      const ends = nearest.line.ends;
      const end = ends.reduce<Point | null>((best, e) => (!best || dist(e, nearest!.at) < dist(best, nearest!.at) ? e : best), null);
      spot = { line: nearest.line, at: end && dist(end, nearest.at) <= snap ? end : nearest.at };
    } else if (rectContains(insetRect(World.bounds, RivetRadius, RivetRadius), p) && scene.isPointFree(p, RivetRadius)) {
      spot = { line: null, at: p };
    } else {
      return null;
    }
    // Not in a no-drop zone, nor on top of another rivet.
    const r = RivetRadius;
    if (scene.isInNoDropZone(rect(spot.at.x - r, spot.at.y - r, 2 * r, 2 * r))) return null;
    return scene.rivets.some((rv) => rv.inScene && dist(rv.scenePosition, spot.at) < 2 * r) ? null : spot;
  }

  private ghost(scene: GameScene) {
    const p = this.point;
    if (!p) return;
    const spot = RivetTool.spot(p, scene, rivetReach(scene), rivetSnap(scene));
    if (spot) scene.showPreview(Path.circle(RivetRadius, spot.at), Palette.target, 4, withAlpha(Palette.target, 0.35));
    else scene.showPreview(Path.circle(RivetRadius, p), Palette.invalid, 3, withAlpha(Palette.invalid, 0.2));
  }

  private place(p: Point, scene: GameScene): boolean {
    const spot = RivetTool.spot(p, scene);
    if (!spot) return false;
    const rivet = new RivetNode();
    if (spot.line) {
      rivet.host = spot.line;
      rivet.position = spot.line.convertFromScene(spot.at);
      spot.line.addChild(rivet);
    } else {
      rivet.position = spot.at;
      scene.addChild(rivet);
    }
    scene.rivets.push(rivet);
    return true;
  }
}

// MARK: - Clock

/** Places a clock. It counts down, then sets off every TNT and fires every rocket within its range, and is gone. */
class ClockTool implements ToolHandler {
  static info: ToolInfo = {
    id: "clock",
    title: "Clock",
    symbol: "clock",
    instruction: "Touch where the clock should go — drag to adjust, release to place it. When its countdown runs out it sets off the TNT and rockets within its range, then it is gone.",
    detail: (l) => `${Math.trunc(l.clockSeconds)} s, sets off TNT and rockets within ${Math.trunc(l.clockRadius)}`,
    limitFields: [
      { key: "clockSeconds", label: "Clock countdown (seconds)", type: num(1, 30, 1, 5) },
      { key: "clockRadius", label: "Clock range", type: num(100, 1200, 25, 350) },
    ],
    makeHandler: () => new ClockTool(),
  };

  began(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  moved(p: Point, scene: GameScene) {
    this.ghost(p, scene);
  }

  ended(p: Point, scene: GameScene): number[] | null {
    const q = rounded(p);
    return this.place(q, scene) ? [q.x, q.y] : null;
  }

  cancel() {}

  perform(args: number[], scene: GameScene): boolean {
    return args.length === 2 && this.place(pt(args[0], args[1]), scene);
  }

  private static fits(p: Point, scene: GameScene): boolean {
    const r = rect(p.x - ClockRadius, p.y - ClockRadius, 2 * ClockRadius, 2 * ClockRadius);
    return rectContainsRect(World.bounds, r) && scene.isPointFree(p, ClockRadius - 2);
  }

  /** The clock, its range, and a dashed line to each TNT and rocket it will set off. */
  private ghost(p: Point, scene: GameScene) {
    const color = ClockTool.fits(p, scene) ? Palette.ball : Palette.invalid;
    scene.showPreview(Path.circle(ClockRadius, p), color, 4, withAlpha(color, 0.12));
    const dashed = Path.circle(scene.spec.limits.clockRadius, p);
    for (const target of scene.clockTargets(p)) {
      const d = dist(target, p);
      if (d <= ClockRadius) continue;
      const from = add(p, mul(sub(target, p), ClockRadius / d));
      dashed.moveTo(from.x, from.y).lineTo(target.x, target.y);
    }
    scene.showDashedPreview(dashed, color, 4, [16, 12]);
  }

  private place(p: Point, scene: GameScene): boolean {
    if (!ClockTool.fits(p, scene)) return false;
    scene.addClock(p);
    return true;
  }
}

export const ToolInfos: ToolInfo[] = [
  PushTool.info, BlockTool.info, LineTool.info, BallTool.info, TNTTool.info, RocketTool.info, RivetTool.info, ClockTool.info,
];
