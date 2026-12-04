import { type Point, type Rect, pt } from "./geom";

type Command =
  | { k: "M"; x: number; y: number }
  | { k: "L"; x: number; y: number }
  | { k: "Q"; cx: number; cy: number; x: number; y: number }
  | { k: "Z" }
  /** A full ellipse as its own subpath. */
  | { k: "E"; x: number; y: number; rx: number; ry: number }
  /** An arc on a circle, angles in radians, y up (counter-clockwise positive). */
  | { k: "A"; x: number; y: number; r: number; a0: number; a1: number; clockwise: boolean };

/**
 * A vector path in level coordinates (y up), like CGPath. Kept as commands so it can be measured
 * and drawn anywhere: the browser's Path2D is made when first drawn.
 */
export class Path {
  readonly cmds: Command[] = [];
  private cached?: Path2D;
  private box?: Rect | null;

  static rect(r: Rect): Path {
    const p = new Path();
    p.moveTo(r.x, r.y).lineTo(r.x + r.width, r.y).lineTo(r.x + r.width, r.y + r.height).lineTo(r.x, r.y + r.height).close();
    return p;
  }

  static ellipse(r: Rect): Path {
    const p = new Path();
    p.ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2);
    return p;
  }

  static circle(radius: number, center: Point = pt(0, 0)): Path {
    const p = new Path();
    p.ellipse(center.x, center.y, radius, radius);
    return p;
  }

  static polygon(points: Point[], closed = true): Path {
    const p = new Path();
    p.lines(points);
    if (closed) p.close();
    return p;
  }

  private touch() {
    this.cached = undefined;
    this.box = undefined;
  }

  moveTo(x: number, y: number): this {
    this.cmds.push({ k: "M", x, y });
    this.touch();
    return this;
  }

  lineTo(x: number, y: number): this {
    this.cmds.push({ k: "L", x, y });
    this.touch();
    return this;
  }

  quadTo(cx: number, cy: number, x: number, y: number): this {
    this.cmds.push({ k: "Q", cx, cy, x, y });
    this.touch();
    return this;
  }

  close(): this {
    this.cmds.push({ k: "Z" });
    this.touch();
    return this;
  }

  ellipse(x: number, y: number, rx: number, ry: number): this {
    this.cmds.push({ k: "E", x, y, rx, ry });
    this.touch();
    return this;
  }

  arc(x: number, y: number, r: number, a0: number, a1: number, clockwise: boolean): this {
    this.cmds.push({ k: "A", x, y, r, a0, a1, clockwise });
    this.touch();
    return this;
  }

  /** `addLines(between:)`: a new subpath through the points. */
  lines(points: Point[]): this {
    points.forEach((p, i) => (i === 0 ? this.moveTo(p.x, p.y) : this.lineTo(p.x, p.y)));
    return this;
  }

  addPath(other: Path, transform?: (p: Point) => Point): this {
    if (!transform) {
      this.cmds.push(...other.cmds);
    } else {
      for (const c of other.cmds) {
        switch (c.k) {
          case "M":
          case "L": {
            const p = transform(c);
            this.cmds.push({ k: c.k, x: p.x, y: p.y });
            break;
          }
          case "Q": {
            const ctl = transform(pt(c.cx, c.cy)), p = transform(c);
            this.cmds.push({ k: "Q", cx: ctl.x, cy: ctl.y, x: p.x, y: p.y });
            break;
          }
          case "Z":
            this.cmds.push(c);
            break;
          case "E":
          case "A":
            // Only translations and rotations are used with these: sample them as lines.
            this.addPath(Path.sampled(c), transform);
            break;
        }
      }
    }
    this.touch();
    return this;
  }

  private static sampled(c: Command): Path {
    const p = new Path();
    if (c.k === "E") {
      for (let i = 0; i <= 32; i++) {
        const a = (i / 32) * 2 * Math.PI;
        const q = pt(c.x + Math.cos(a) * c.rx, c.y + Math.sin(a) * c.ry);
        i === 0 ? p.moveTo(q.x, q.y) : p.lineTo(q.x, q.y);
      }
      p.close();
    } else if (c.k === "A") {
      let sweep = c.a1 - c.a0;
      if (c.clockwise && sweep > 0) sweep -= 2 * Math.PI;
      if (!c.clockwise && sweep < 0) sweep += 2 * Math.PI;
      for (let i = 0; i <= 24; i++) {
        const a = c.a0 + (sweep * i) / 24;
        const q = pt(c.x + Math.cos(a) * c.r, c.y + Math.sin(a) * c.r);
        i === 0 ? p.moveTo(q.x, q.y) : p.lineTo(q.x, q.y);
      }
    }
    return p;
  }

  get isEmpty(): boolean {
    return this.cmds.length === 0;
  }

  /** The bounding box (control points included), or null when empty. */
  bounds(): Rect | null {
    if (this.box !== undefined) return this.box;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const grow = (x: number, y: number) => {
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    };
    for (const c of this.cmds) {
      if (c.k === "M" || c.k === "L") grow(c.x, c.y);
      else if (c.k === "Q") { grow(c.cx, c.cy); grow(c.x, c.y); }
      else if (c.k === "E") { grow(c.x - c.rx, c.y - c.ry); grow(c.x + c.rx, c.y + c.ry); }
      else if (c.k === "A") { grow(c.x - c.r, c.y - c.r); grow(c.x + c.r, c.y + c.r); }
    }
    this.box = x0 === Infinity ? null : { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    return this.box;
  }

  /** The browser path (drawn with a y-up transform, so arcs turn the other way round). */
  path2D(): Path2D {
    if (this.cached) return this.cached;
    const p = new Path2D();
    for (const c of this.cmds) {
      switch (c.k) {
        case "M": p.moveTo(c.x, c.y); break;
        case "L": p.lineTo(c.x, c.y); break;
        case "Q": p.quadraticCurveTo(c.cx, c.cy, c.x, c.y); break;
        case "Z": p.closePath(); break;
        case "E":
          p.moveTo(c.x + c.rx, c.y);
          p.ellipse(c.x, c.y, Math.abs(c.rx), Math.abs(c.ry), 0, 0, 2 * Math.PI);
          p.closePath();
          break;
        case "A":
          // In y-up space a counter-clockwise arc is the canvas' clockwise one (`anticlockwise: false`
          // draws increasing angles, which with y flipped is counter-clockwise on screen).
          p.arc(c.x, c.y, c.r, c.a0, c.a1, c.clockwise);
          break;
      }
    }
    this.cached = p;
    return p;
  }
}
