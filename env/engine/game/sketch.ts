import { type Point, type Rect, add, dist, mul, pt, round, sub } from "./geom";
import { Path } from "./path";

const MASK = (1n << 64n) - 1n;
const GOLDEN = 0x9e3779b97f4a7c15n;

/** Wrapping 64-bit addition of seeds (Swift's `&+`). */
export function seedAdd(seed: bigint, n: number | bigint): bigint {
  return (seed + BigInt(n)) & MASK;
}

/** Small deterministic random generator (SplitMix64), so a sketch looks the same every time it is drawn. */
export class SketchRandom {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = (seed + GOLDEN) & MASK;
  }

  next(): number {
    this.state = (this.state + GOLDEN) & MASK;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
    z ^= z >> 31n;
    return Number(z >> 11n) / 2 ** 53;
  }

  /** A value in -1...1. */
  signed(): number {
    return this.next() * 2 - 1;
  }

  range(lo: number, hi: number): number {
    return lo + this.next() * (hi - lo);
  }
}

/** Hand-drawn geometry: wobbly pen strokes that overshoot corners, and pencil hatching. */
export const Sketch = {
  /** A seed from geometry, so the same object always gets the same wobble. */
  seed(...values: number[]): bigint {
    let hash = 1469598103934665603n;
    for (const v of values) {
      hash = ((hash ^ BigInt.asUintN(64, BigInt(round(v * 10)))) * 1099511628211n) & MASK;
    }
    return hash;
  },

  seedPoints(points: Point[]): bigint {
    return Sketch.seed(...points.flatMap((p) => [p.x, p.y]));
  },

  /** One pen line from `a` to `b`: overshoots both ends a little and bends gently. */
  addStroke(path: Path, a: Point, b: Point, wobble: number, overshoot: number, rng: SketchRandom) {
    const length = dist(a, b);
    if (length <= 0.5) return;
    const dir = mul(sub(b, a), 1 / length);
    const normal = pt(-dir.y, dir.x);
    const start = add(sub(a, mul(dir, overshoot * rng.range(0.2, 1))), mul(normal, wobble * 0.5 * rng.signed()));
    const end = add(add(b, mul(dir, overshoot * rng.range(0.2, 1))), mul(normal, wobble * 0.5 * rng.signed()));
    const bow = wobble * rng.signed() * Math.min(1, length / 200);
    const segments = Math.max(2, Math.trunc(length / 70));
    const points: Point[] = [];
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const base = add(start, mul(sub(end, start), t));
      const bend = bow * Math.sin(Math.PI * t);
      const tremor = i === 0 || i === segments ? 0 : wobble * 0.35 * rng.signed();
      points.push(add(base, mul(normal, bend + tremor)));
    }
    Sketch.addSmooth(points, path);
  },

  /** A smooth curve through `points` (quadratic segments between midpoints). */
  addSmooth(points: Point[], path: Path) {
    if (points.length === 0) return;
    path.moveTo(points[0].x, points[0].y);
    if (points.length <= 2) {
      if (points.length === 2) path.lineTo(points[1].x, points[1].y);
      return;
    }
    for (let i = 1; i < points.length - 1; i++) {
      const to = i === points.length - 2 ? points[i + 1] : mul(add(points[i], points[i + 1]), 0.5);
      path.quadTo(points[i].x, points[i].y, to.x, to.y);
    }
  },

  /** The outline of a polygon drawn edge by edge, `passes` times, like a quick pen sketch. */
  outline(polygon: Point[], opts: { closed?: boolean; seed: bigint; wobble?: number; overshoot?: number; passes?: number }): Path {
    const { closed = true, seed, wobble = 5, overshoot = 14, passes = 2 } = opts;
    const rng = new SketchRandom(seed);
    const path = new Path();
    if (polygon.length < 2) return path;
    const edges = closed ? polygon.length : polygon.length - 1;
    for (let pass = 0; pass < passes; pass++) {
      const w = wobble * (pass === 0 ? 1 : 1.4);
      for (let i = 0; i < edges; i++) {
        Sketch.addStroke(path, polygon[i], polygon[(i + 1) % polygon.length], w, overshoot, rng);
      }
    }
    return path;
  },

  /** A hand-drawn circle: a slightly uneven loop whose end runs past its start, drawn `passes` times. */
  circle(opts: { center?: Point; radius: number; seed: bigint; wobble?: number; passes?: number }): Path {
    const { center = pt(0, 0), radius, seed, wobble = 2.5, passes = 2 } = opts;
    const rng = new SketchRandom(seed);
    const path = new Path();
    for (let p = 0; p < passes; p++) {
      const start = rng.range(0, 2 * Math.PI);
      const sweep = 2 * Math.PI + rng.range(0.15, 0.45);
      const steps = 24;
      const squash = 1 + 0.03 * rng.signed();
      const points: Point[] = [];
      for (let i = 0; i <= steps; i++) {
        const a = start + (sweep * i) / steps;
        const r = radius + wobble * rng.signed() * 0.6 + wobble * Math.sin(a * 2 + start);
        points.push(add(center, pt(Math.cos(a) * r * squash, (Math.sin(a) * r) / squash)));
      }
      Sketch.addSmooth(points, path);
    }
    return path;
  },

  /** Pencil hatching that fills a polygon (any simple polygon, either winding). */
  hatch(polygon: Point[], opts: { spacing: number; angle?: number; seed: bigint; inset?: number }, into: Path = new Path()): Path {
    const { spacing, angle = Math.PI / 4, seed, inset = 4 } = opts;
    const rng = new SketchRandom(seed);
    const path = into;
    if (polygon.length < 3) return path;
    const c = Math.cos(-angle), s = Math.sin(-angle);
    const rot = (p: Point, c: number, s: number) => pt(p.x * c - p.y * s, p.x * s + p.y * c);
    const rotated = polygon.map((p) => rot(p, c, s));
    const ys = rotated.map((p) => p.y);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    let y = minY + spacing * rng.range(0.3, 0.8);
    while (y < maxY) {
      const xs: number[] = [];
      for (let i = 0; i < rotated.length; i++) {
        const a = rotated[i], b = rotated[(i + 1) % rotated.length];
        if ((a.y <= y) !== (b.y <= y)) xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x));
      }
      xs.sort((a, b) => a - b);
      let i = 0;
      while (i + 1 < xs.length) {
        const x0 = xs[i] + inset + rng.range(0, 3), x1 = xs[i + 1] - inset - rng.range(0, 3);
        if (x1 - x0 > 4) {
          const tilt = rng.signed() * 1.5;
          const p0 = rot(pt(x0, y - tilt), c, -s), p1 = rot(pt(x1, y + tilt), c, -s);
          path.moveTo(p0.x, p0.y).lineTo(p1.x, p1.y);
        }
        i += 2;
      }
      y += spacing * rng.range(0.85, 1.15);
    }
    return path;
  },

  /** Corner points of a rounded rectangle, for sketching boxes and buttons. */
  roundedRect(r: Rect, radius: number): Point[] {
    const rr = Math.min(radius, r.width / 2, r.height / 2);
    const points: Point[] = [];
    const cs: [Point, number][] = [
      [pt(r.x + r.width - rr, r.y + rr), -Math.PI / 2],
      [pt(r.x + r.width - rr, r.y + r.height - rr), 0],
      [pt(r.x + rr, r.y + r.height - rr), Math.PI / 2],
      [pt(r.x + rr, r.y + rr), Math.PI],
    ];
    for (const [center, start] of cs) {
      for (let i = 0; i <= 3; i++) {
        const a = start + (i / 3) * (Math.PI / 2);
        points.push(add(center, pt(Math.cos(a) * rr, Math.sin(a) * rr)));
      }
    }
    return points;
  },

  /** A rounded box drawn as two loose loops (used by the paper UI). */
  box(r: Rect, radius: number, seed: bigint, wobble = 1.6): Path {
    const rng = new SketchRandom(seed);
    const path = new Path();
    const corners = Sketch.roundedRect(r, radius);
    for (let pass = 0; pass < 2; pass++) {
      const shift = pt(rng.signed() * wobble, rng.signed() * wobble);
      let points = corners.map((c) => add(add(c, shift), pt(rng.signed() * wobble * 0.5, rng.signed() * wobble * 0.5)));
      const offset = (pass * 5 + Math.trunc(rng.range(0, 3))) % points.length;
      points = [...points.slice(offset), ...points.slice(0, offset)];
      points.push(...points.slice(0, 2));
      Sketch.addSmooth(points, path);
    }
    return path;
  },
};

/** Points of a circle, for hatching round things. */
export function circlePoints(radius: number, count = 28): Point[] {
  return Array.from({ length: count }, (_, i) => {
    const a = (i / count) * 2 * Math.PI;
    return pt(Math.cos(a) * radius, Math.sin(a) * radius);
  });
}

/** SVG path data for a Path drawn in a y-down space (the UI). */
export function svgPathData(path: Path): string {
  let d = "";
  const f = (n: number) => n.toFixed(1);
  for (const c of path.cmds) {
    if (c.k === "M") d += `M${f(c.x)} ${f(c.y)}`;
    else if (c.k === "L") d += `L${f(c.x)} ${f(c.y)}`;
    else if (c.k === "Q") d += `Q${f(c.cx)} ${f(c.cy)} ${f(c.x)} ${f(c.y)}`;
    else if (c.k === "Z") d += "Z";
  }
  return d;
}
