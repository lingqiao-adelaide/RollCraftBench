import { type Point, type Rect, centeredCorners, corners, dist, pt, sub } from "./geom";
import { Actions, LabelNode, Node, ShapeNode, ink } from "./node";
import { type Color, Palette, clear, darker, withAlpha } from "./palette";
import { Path } from "./path";
import { Sketch, SketchRandom, seedAdd } from "./sketch";

/**
 * Paper look for a filled shape: a flat fill, pencil hatching and a sketched ink outline.
 * `polygon` is in the node's own coordinates. The hatching and outline are child nodes, so the
 * node's path (used by the editor's hit test) stays exact.
 */
export function sketchShape(
  node: ShapeNode,
  polygon: Point[],
  o: { fill: Color; hatch: Color | null; ink: Color; seed: bigint; spacing?: number; angle?: number; crossHatch?: boolean; lineWidth?: number },
) {
  const { spacing = 18, angle = Math.PI / 4, crossHatch = false, lineWidth = 5 } = o;
  node.fill = o.fill;
  node.stroke = clear;
  node.lineWidth = 0;
  if (o.hatch) {
    const lines = Sketch.hatch(polygon, { spacing, angle, seed: o.seed });
    if (crossHatch) Sketch.hatch(polygon, { spacing: spacing * 1.2, angle: angle - Math.PI / 2, seed: seedAdd(o.seed, 7) }, lines);
    node.addChild(ink(lines, o.hatch, 2.2));
  }
  node.addChild(ink(Sketch.outline(polygon, { seed: seedAdd(o.seed, 1) }), o.ink, lineWidth));
}

export function label(text: string, o: { font?: "marker" | "hand"; size: number; color: Color; v?: LabelNode["vAlign"]; h?: LabelNode["hAlign"] }): LabelNode {
  const l = new LabelNode(text);
  l.font = o.font ?? "marker";
  l.fontSize = o.size;
  l.color = o.color;
  l.vAlign = o.v ?? "baseline";
  l.hAlign = o.h ?? "center";
  return l;
}

/** One brick of a breakable wall: a static block that TNT can knock out. */
export class BrickNode extends ShapeNode {
  /** Which wall it belongs to, and whether it is in the wall's bottom row. */
  wall = "";
  isFoundation = false;
  rect: Rect = { x: 0, y: 0, width: 0, height: 0 };
}

/** The glass panel in the scene. Breaking hides it and turns off its body; `repair` undoes that. */
export class GlassNode extends ShapeNode {
  static readonly color: Color = { r: 0.55, g: 0.8, b: 0.92, a: 1 };
  isBroken = false;
  readonly size: { width: number; height: number };

  constructor(readonly rectInWorld: Rect, readonly breakSpeed: number) {
    super();
    const w = rectInWorld.width / 2, h = rectInWorld.height / 2;
    this.size = { width: rectInWorld.width, height: rectInWorld.height };
    this.path = Path.rect({ x: -w, y: -h, width: rectInWorld.width, height: rectInWorld.height });
    this.x = rectInWorld.x + w;
    this.y = rectInWorld.y + h;
    sketchShape(this, centeredCorners(rectInWorld.width, rectInWorld.height), {
      fill: withAlpha(GlassNode.color, 0.35), hatch: null, ink: darker(GlassNode.color),
      seed: Sketch.seed(rectInWorld.x, rectInWorld.y, rectInWorld.width), lineWidth: 4,
    });
    // Two white glints.
    const s = Math.min(w, h);
    const glint = new Path()
      .moveTo(-w * 0.6, h * 0.1 - s * 0.4).lineTo(-w * 0.6 + s * 0.6, h * 0.1 + s * 0.2)
      .moveTo(-w * 0.2, -h * 0.3 - s * 0.3).lineTo(-w * 0.2 + s * 0.4, -h * 0.3 + s * 0.1);
    this.addChild(ink(glint, withAlpha(Palette.white, 0.9), 4));
  }
}

/** The spring in the scene: a base plate, a coil and a pad, all one static body. */
export class SpringNode extends ShapeNode {
  static readonly height = 64;
  static readonly plate = 12;
  static readonly padThickness = 14;

  /** The last launch of each body, so quick re-bounces get weaker. */
  private launches = new Map<Node, { time: number; speed: number }>();
  readonly coil: Node;
  readonly pad: Node;

  constructor(position: Point, readonly springWidth: number, angle: number, readonly power: number) {
    super();
    const w = springWidth / 2, h = SpringNode.height;
    const base = { x: -w, y: 0, width: springWidth, height: SpringNode.plate };
    const top = { x: -w, y: h - SpringNode.padThickness, width: springWidth, height: SpringNode.padThickness };
    const seed = Sketch.seed(position.x, position.y, springWidth);

    // The coil is drawn from its own bottom, sitting on the plate, so scaling squashes it onto the plate.
    const zigzag = new Path().moveTo(0, 0);
    const turns = 5;
    const span = (top.y - (base.y + base.height)) / (turns * 2);
    for (let i = 1; i <= turns * 2; i++) {
      const x = i === turns * 2 ? 0 : i % 2 === 1 ? -w * 0.6 : w * 0.6;
      zigzag.lineTo(x, span * i);
    }
    this.coil = ink(zigzag, Palette.ink, 4);
    this.coil.y = base.y + base.height;

    const padNode = new ShapeNode(Path.rect(top));
    sketchShape(padNode, corners(top), { fill: Palette.ball, hatch: null, ink: Palette.ink, seed: seedAdd(seed, 2), lineWidth: 3 });
    this.pad = padNode;

    this.path = Path.rect(base);
    sketchShape(this, corners(base), { fill: Palette.block, hatch: null, ink: Palette.ink, seed, lineWidth: 3 });
    this.addChild(this.coil);
    this.addChild(this.pad);
    this.x = position.x;
    this.y = position.y;
    this.rotation = angle;
    this.z = 1;
  }

  /** The direction the spring throws, in scene coordinates. */
  get direction(): Point {
    return pt(-Math.sin(this.rotation), Math.cos(this.rotation));
  }

  /** Whether a scene point is on the pad (the top), not the sides or the base. */
  isOnPad(p: Point): boolean {
    if (!this.parent) return false;
    return this.convertFromScene(p).y > SpringNode.height - SpringNode.padThickness - 10;
  }

  /** The speed to throw a body at `now` (game time), or null when its bounces have died down. */
  launchSpeed(node: Node, gravity: number, now: number): number | null {
    let speed = this.power;
    const last = this.launches.get(node);
    if (last) {
      // Back down within about one flight of the last throw: a re-bounce.
      const flight = (2 * last.speed) / Math.max(gravity, 1) + 0.6;
      if (now - last.time < flight) speed = last.speed * 0.6;
    }
    if (speed < 150) return null;
    this.launches.set(node, { time: now, speed });
    return speed;
  }

  animateBounce() {
    this.coil.removeAllActions();
    this.pad.removeAllActions();
    this.coil.run(Actions.sequence(Actions.scaleYTo(0.55, 0.04), Actions.scaleYTo(1.15, 0.08), Actions.scaleYTo(1, 0.12)));
    const drop = SpringNode.height - SpringNode.padThickness - SpringNode.plate;
    this.pad.run(Actions.sequence(Actions.moveToY(-drop * 0.45, 0.04), Actions.moveToY(drop * 0.15, 0.08), Actions.moveToY(0, 0.12)));
  }
}

/** A TNT bundle in the scene. It is fixed in place until it explodes. */
export class TNTNode extends ShapeNode {
  exploded = false;
}

/** A rocket in the scene: fixed in place until it fires, then flying straight on. */
export class RocketNode extends ShapeNode {
  launched = false;
  direction: Point = pt(0, 1);
  trailTime = 0;
  /** How long it has been flying, and how long it has hardly moved: a stuck rocket explodes. */
  flightTime = 0;
  stuckTime = 0;
  brokeBricks = false;
}

/** A clock in the scene, counting down. */
export class ClockNode extends ShapeNode {
  /** The whole countdown, and what is left of it (seconds). */
  countdown = 5;
  remaining = 5;
  readonly label = new LabelNode();
  readonly wedge = new ShapeNode();
}

/** A line drawn by the player. Keeps its points (in its own coordinates), to find where a rivet can go on it. */
export class DrawnLineNode extends ShapeNode {
  points: Point[] = [];

  /** Its two ends, in scene coordinates. */
  get ends(): Point[] {
    if (!this.inScene || this.points.length === 0) return [];
    return [this.convertToScene(this.points[0]), this.convertToScene(this.points[this.points.length - 1])];
  }

  /** The point of the line (in scene coordinates) nearest to `p`. */
  nearestPoint(p: Point): Point | null {
    if (!this.inScene || this.points.length < 2) return null;
    const q = this.convertFromScene(p);
    let best: Point | null = null, bestDistance = Infinity;
    for (let i = 0; i < this.points.length - 1; i++) {
      const a = this.points[i], ab = sub(this.points[i + 1], a);
      const l2 = ab.x * ab.x + ab.y * ab.y;
      const t = l2 > 0 ? Math.min(Math.max(((q.x - a.x) * ab.x + (q.y - a.y) * ab.y) / l2, 0), 1) : 0;
      const c = pt(a.x + ab.x * t, a.y + ab.y * t);
      if (dist(c, q) < bestDistance) {
        bestDistance = dist(c, q);
        best = c;
      }
    }
    return best ? this.convertToScene(best) : null;
  }
}

export const RivetRadius = 12;

/** A rivet: a round metal head. A child of the line it rides on (`host`), or of the scene while no line has been drawn from it yet. */
export class RivetNode extends ShapeNode {
  host: DrawnLineNode | null = null;

  constructor() {
    super(Path.circle(RivetRadius));
    this.fill = Palette.block;
    this.stroke = Palette.ink;
    this.lineWidth = 2.5;
    this.z = 5;
    const dot = new ShapeNode(Path.circle(2.5));
    dot.fill = Palette.ink;
    this.addChild(dot);
    const arc = new Path().arc(0, 0, RivetRadius * 0.6, Math.PI * 0.55, Math.PI * 0.95, false);
    const shine = ink(arc, withAlpha(Palette.white, 0.8), 2);
    this.addChild(shine);
  }
}

/** A deterministic random generator for one-off effects seeded from geometry. */
export function rng(...values: number[]): SketchRandom {
  return new SketchRandom(Sketch.seed(...values));
}

/** The rocket's outline, in its own coordinates (nose towards +x), shared by the scene and the ghost. */
export const RocketShape = {
  body: [pt(-50, -18), pt(26, -18), pt(60, 0), pt(26, 18), pt(-50, 18)],
  fins: [
    [pt(-50, 18), pt(-60, 36), pt(-24, 18)],
    [pt(-50, -18), pt(-60, -36), pt(-24, -18)],
  ],
};

export function rocketOutline(): Path {
  const path = Path.polygon(RocketShape.body);
  for (const fin of RocketShape.fins) path.lines(fin);
  return path;
}
