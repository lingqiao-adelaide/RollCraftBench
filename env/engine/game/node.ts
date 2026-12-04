import type { Body } from "planck";
import { type Point, type Rect, pt, unionRect } from "./geom";
import { type Color, clear } from "./palette";
import type { Path } from "./path";

/** A 2D affine transform [a, b, c, d, e, f], as canvas uses. */
export type Matrix = [number, number, number, number, number, number];

export const identity: Matrix = [1, 0, 0, 1, 0, 0];

export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

export function apply(m: Matrix, p: Point): Point {
  return pt(m[0] * p.x + m[2] * p.y + m[4], m[1] * p.x + m[3] * p.y + m[5]);
}

export function invert(m: Matrix): Matrix {
  const det = m[0] * m[3] - m[1] * m[2] || 1e-12;
  return [
    m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

// MARK: - Actions (like SKAction)

/** Runs an action on a node, frame by frame. `step` returns the time left over once it is done, or -1. */
interface Runner {
  step(dt: number): number;
}

export type Action = (node: Node) => Runner;

function timed(duration: number, start: (node: Node) => (t: number) => void): Action {
  return (node) => {
    let elapsed = 0;
    let apply: ((t: number) => void) | null = null;
    return {
      step(dt) {
        if (!apply) apply = start(node);
        elapsed += dt;
        apply(duration > 0 ? Math.min(1, elapsed / duration) : 1);
        return elapsed >= duration ? elapsed - duration : -1;
      },
    };
  };
}

export const Actions = {
  wait: (duration: number): Action => timed(duration, () => () => {}),
  run: (fn: () => void): Action => () => ({ step: (dt) => (fn(), dt) }),
  remove: (): Action => (node) => ({ step: (dt) => (node.removeFromParent(), dt) }),
  sequence: (...actions: Action[]): Action => (node) => {
    let i = 0;
    let current: Runner | null = null;
    return {
      step(dt) {
        let left = dt;
        while (i < actions.length) {
          current ??= actions[i](node);
          const r = current.step(left);
          if (r < 0) return -1;
          left = r;
          i++;
          current = null;
        }
        return left;
      },
    };
  },
  group: (...actions: Action[]): Action => (node) => {
    const runners = actions.map((a) => a(node));
    const done = runners.map(() => false);
    return {
      step(dt) {
        let rest = Infinity;
        runners.forEach((r, i) => {
          if (done[i]) return;
          const left = r.step(dt);
          if (left >= 0) {
            done[i] = true;
            rest = Math.min(rest, left);
          }
        });
        return done.every(Boolean) ? (rest === Infinity ? 0 : rest) : -1;
      },
    };
  },
  forever: (action: Action): Action => (node) => {
    let current = action(node);
    return {
      step(dt) {
        let left = current.step(dt);
        let guard = 0;
        while (left > 0 && guard++ < 8) {
          current = action(node);
          left = current.step(left);
        }
        if (left >= 0) current = action(node);
        return -1;
      },
    };
  },
  scaleTo: (scale: number, duration: number): Action =>
    timed(duration, (n) => {
      const x0 = n.xScale, y0 = n.yScale;
      return (t) => { n.xScale = x0 + (scale - x0) * t; n.yScale = y0 + (scale - y0) * t; };
    }),
  scaleXTo: (scale: number, duration: number): Action =>
    timed(duration, (n) => { const x0 = n.xScale; return (t) => { n.xScale = x0 + (scale - x0) * t; }; }),
  scaleYTo: (scale: number, duration: number): Action =>
    timed(duration, (n) => { const y0 = n.yScale; return (t) => { n.yScale = y0 + (scale - y0) * t; }; }),
  fadeTo: (alpha: number, duration: number): Action =>
    timed(duration, (n) => { const a0 = n.alpha; return (t) => { n.alpha = a0 + (alpha - a0) * t; }; }),
  fadeOut: (duration: number): Action => Actions.fadeTo(0, duration),
  fadeIn: (duration: number): Action => Actions.fadeTo(1, duration),
  moveBy: (dx: number, dy: number, duration: number): Action =>
    timed(duration, (n) => {
      const x0 = n.x, y0 = n.y;
      return (t) => { n.x = x0 + dx * t; n.y = y0 + dy * t; };
    }),
  moveToY: (y: number, duration: number): Action =>
    timed(duration, (n) => { const y0 = n.y; return (t) => { n.y = y0 + (y - y0) * t; }; }),
  rotateBy: (angle: number, duration: number): Action =>
    timed(duration, (n) => { const r0 = n.rotation; return (t) => { n.rotation = r0 + angle * t; }; }),
  /** `fn` gets the node and the seconds elapsed, every frame for `duration`. */
  custom: (duration: number, fn: (node: Node, elapsed: number) => void): Action =>
    timed(duration, (n) => (t) => fn(n, t * duration)),
};

// MARK: - Nodes (like SKNode)

export interface SceneHooks {
  /** A node with a physics body (or with one inside it) left the scene. */
  nodeRemoved(node: Node): void;
}

export class Node {
  name?: string;
  x = 0;
  y = 0;
  rotation = 0;
  xScale = 1;
  yScale = 1;
  alpha = 1;
  z = 0;
  hidden = false;
  parent: Node | null = null;
  children: Node[] = [];
  /** The physics body moving this node (only on the scene's own children). */
  body?: Body;
  private runners: Runner[] = [];
  /** Set on the scene root, to hear about removed nodes. */
  hooks?: SceneHooks;

  get position(): Point {
    return pt(this.x, this.y);
  }

  set position(p: Point) {
    this.x = p.x;
    this.y = p.y;
  }

  setScale(s: number) {
    this.xScale = s;
    this.yScale = s;
  }

  addChild(node: Node) {
    if (node.parent) node.parent.detach(node);
    node.parent = this;
    this.children.push(node);
  }

  private detach(node: Node) {
    const i = this.children.indexOf(node);
    if (i >= 0) this.children.splice(i, 1);
    node.parent = null;
  }

  get root(): Node {
    let n: Node = this;
    while (n.parent) n = n.parent;
    return n;
  }

  /** Whether the node is still in a scene. */
  get inScene(): boolean {
    return this.root.hooks !== undefined;
  }

  removeFromParent() {
    const parent = this.parent;
    if (!parent) return;
    const hooks = this.root.hooks;
    parent.detach(this);
    hooks?.nodeRemoved(this);
  }

  removeAllChildren() {
    for (const c of [...this.children]) c.removeFromParent();
  }

  /** Moves the node to another parent, keeping where it is in the scene. */
  moveToParent(parent: Node) {
    const p = this.parent ? this.parent.convertToScene(this.position) : this.position;
    if (this.parent) this.parent.detach(this);
    const local = parent.convertFromScene(p);
    this.x = local.x;
    this.y = local.y;
    parent.addChild(this);
  }

  run(action: Action) {
    this.runners.push(action(this));
  }

  removeAllActions() {
    this.runners = [];
  }

  get hasActions(): boolean {
    return this.runners.length > 0;
  }

  /** Steps this node's actions and its children's. */
  updateActions(dt: number) {
    if (this.runners.length > 0) {
      const runners = this.runners;
      this.runners = [];
      const keep = runners.filter((r) => r.step(dt) < 0);
      this.runners = [...keep, ...this.runners];
    }
    for (const c of [...this.children]) if (c.parent === this) c.updateActions(dt);
  }

  childNamed(name: string): Node | undefined {
    return this.children.find((c) => c.name === name);
  }

  /** Every node below this one, depth first. */
  walk(visit: (node: Node) => void) {
    for (const c of [...this.children]) {
      visit(c);
      c.walk(visit);
    }
  }

  get localMatrix(): Matrix {
    const c = Math.cos(this.rotation), s = Math.sin(this.rotation);
    return [c * this.xScale, s * this.xScale, -s * this.yScale, c * this.yScale, this.x, this.y];
  }

  /** From this node's coordinates to the scene's (the root's). */
  get sceneMatrix(): Matrix {
    let m = identity;
    for (let n: Node | null = this; n && n.parent; n = n.parent) m = multiply(n.localMatrix, m);
    return m;
  }

  convertToScene(p: Point): Point {
    return apply(this.sceneMatrix, p);
  }

  convertFromScene(p: Point): Point {
    return apply(invert(this.sceneMatrix), p);
  }

  /** Where the node is in the scene. */
  get scenePosition(): Point {
    return this.parent ? this.parent.convertToScene(this.position) : this.position;
  }

  /** The scene-space box around everything drawn by this node and its children. */
  accumulatedFrame(): Rect | null {
    let box: Rect | null = null;
    const visit = (node: Node, m: Matrix) => {
      const mm = multiply(m, node.localMatrix);
      const own = node.ownBounds();
      if (own) {
        for (const c of [pt(own.x, own.y), pt(own.x + own.width, own.y), pt(own.x, own.y + own.height), pt(own.x + own.width, own.y + own.height)]) {
          const q = apply(mm, c);
          box = unionRect(box, { x: q.x, y: q.y, width: 0, height: 0 });
        }
      }
      node.children.forEach((c) => visit(c, mm));
    };
    visit(this, this.parent ? this.parent.sceneMatrix : identity);
    return box;
  }

  /** The node's own drawing, in its coordinates. */
  ownBounds(): Rect | null {
    return null;
  }
}

export type LineCap = "round" | "butt" | "square";

/** A filled and/or stroked path (like SKShapeNode). */
export class ShapeNode extends Node {
  path: Path | null = null;
  fill: Color = clear;
  stroke: Color = clear;
  lineWidth = 1;
  lineCap: LineCap = "round";
  lineJoin: "round" | "miter" | "bevel" = "round";
  /** Dash lengths in path units. */
  dash?: number[];

  constructor(path: Path | null = null) {
    super();
    this.path = path;
  }

  ownBounds(): Rect | null {
    const b = this.path?.bounds();
    if (!b) return null;
    const w = this.stroke.a > 0 ? this.lineWidth / 2 : 0;
    return { x: b.x - w, y: b.y - w, width: b.width + 2 * w, height: b.height + 2 * w };
  }
}

export type FontKind = "marker" | "hand";

/** Text (like SKLabelNode). Default alignment: centred on its baseline. */
export class LabelNode extends Node {
  text: string;
  font: FontKind = "marker";
  fontSize = 32;
  color: Color = { r: 1, g: 1, b: 1, a: 1 };
  hAlign: "center" | "left" | "right" = "center";
  vAlign: "baseline" | "center" | "top" | "bottom" = "baseline";

  constructor(text = "") {
    super();
    this.text = text;
  }

  /** Roughly, for frames (text isn't measured off screen). */
  ownBounds(): Rect | null {
    const w = this.text.length * this.fontSize * 0.5, h = this.fontSize;
    const x = this.hAlign === "left" ? 0 : this.hAlign === "right" ? -w : -w / 2;
    const y = this.vAlign === "top" ? -h : this.vAlign === "bottom" ? 0 : this.vAlign === "center" ? -h / 2 : -h * 0.2;
    return { x, y, width: w, height: h };
  }
}

/** A picture (like SKSpriteNode). `anchor` 0…1 from the bottom left. */
export class SpriteNode extends Node {
  image: CanvasImageSource | null;
  width: number;
  height: number;
  anchorX = 0.5;
  anchorY = 0.5;
  /** Draw pixels crisp (a QR code). */
  nearest = false;

  constructor(image: CanvasImageSource | null, width: number, height: number) {
    super();
    this.image = image;
    this.width = width;
    this.height = height;
  }

  ownBounds(): Rect | null {
    return { x: -this.anchorX * this.width, y: -this.anchorY * this.height, width: this.width, height: this.height };
  }
}

/** A stroke-only node for ink lines and hatching. */
export function ink(path: Path, color: Color, width: number): ShapeNode {
  const node = new ShapeNode(path);
  node.stroke = color;
  node.lineWidth = width;
  return node;
}
