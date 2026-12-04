// Turns an intended operation into the touch events a person's finger (or mouse) would make:
// where it goes down, the path it moves along with timing, and where it lifts. With humanization on,
// the gesture has the imperfections of a real hand; with it off, it is exact (but still a gesture).
//
// All coordinates here are world points (y up). Noise sizes come in as world points too; the
// environment converts them from screenshot pixels.
import type { Point } from "../engine/game/geom";

export interface TouchEvent {
  /** Seconds after the gesture starts. */
  t: number;
  kind: "down" | "move" | "up";
  x: number;
  y: number;
}

export interface HumanizeConfig {
  /** Off: gestures go exactly where asked. */
  enabled: boolean;
  /** Standard deviation of where a tap or a stroke's end lands, in screenshot pixels. */
  position_sigma: number;
  /** Standard deviation of a push's or rocket's direction, in degrees. */
  angle_sigma: number;
  /** Relative standard deviation of a push's strength (0.05 = ±5%). */
  strength_sigma: number;
  /** Slow sideways wander of a drawn stroke, in screenshot pixels. */
  wobble: number;
  /** Fast hand tremor along a drawn stroke, in screenshot pixels. */
  tremor: number;
  /** Corners of a drawn polyline are rounded over about this many screenshot pixels. */
  corner_rounding: number;
  /** How fast the finger draws, in screenshot pixels per second (varies ±20% per stroke). */
  draw_speed: number;
}

export const DefaultHumanize: HumanizeConfig = {
  enabled: true,
  position_sigma: 3,
  angle_sigma: 1.5,
  strength_sigma: 0.04,
  wobble: 2.5,
  tremor: 0.5,
  corner_rounding: 6,
  draw_speed: 450,
};

/** Small seeded random number generator (mulberry32), so runs are reproducible from the seed. */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 0x9e3779b9;
  }
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  normal(sigma = 1): number {
    const u = Math.max(1e-12, this.next()), v = this.next();
    return sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
}

const SampleRate = 60; // touch events per second, like a display's pointer events

/** Noise sizes in world points (the environment converts from screenshot pixels). */
export interface Noise {
  enabled: boolean;
  position: number;
  angleDeg: number;
  strength: number;
  wobble: number;
  tremor: number;
  corner: number;
  speed: number;
}

const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const mul = (a: Point, s: number): Point => ({ x: a.x * s, y: a.y * s });
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const lerp = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Minimum-jerk position profile (how people move between two points): 0…1 over 0…1. */
const minJerk = (u: number) => u * u * u * (10 - 15 * u + 6 * u * u);

export class GestureMaker {
  constructor(private readonly noise: Noise, private readonly rng: Rng) {}

  private jitter(sigma: number): Point {
    if (!this.noise.enabled || sigma <= 0) return { x: 0, y: 0 };
    return { x: this.rng.normal(sigma), y: this.rng.normal(sigma) };
  }

  /** Touch down, settle onto the spot, lift: placing a block, ball, TNT, rivet, clock, rocket. */
  tap(target: Point): TouchEvent[] {
    const n = this.noise;
    const final = add(target, this.jitter(n.position));
    if (!n.enabled) {
      return [
        { t: 0, kind: "down", ...target },
        { t: 0.05, kind: "move", ...target },
        { t: 0.1, kind: "up", ...target },
      ];
    }
    // The finger lands a little off and corrects towards where it means to be.
    const start = add(final, this.jitter(n.position * 1.5));
    const duration = this.rng.range(0.12, 0.3);
    const events: TouchEvent[] = [{ t: 0, kind: "down", ...start }];
    const steps = Math.max(2, Math.round(duration * SampleRate));
    for (let i = 1; i <= steps; i++) {
      const p = lerp(start, final, minJerk(i / steps));
      events.push({ t: (i / steps) * duration, kind: "move", ...add(p, this.jitter(n.tremor * 0.5)) });
    }
    events[events.length - 1] = { ...events[events.length - 1], x: final.x, y: final.y };
    events.push({ t: duration + this.rng.range(0.03, 0.08), kind: "up", ...final });
    return events;
  }

  /** A straight drag from `from` to `to` (a push's arrow). The finger ends exactly at its (noisy) target. */
  drag(from: Point, to: Point, o: { duration?: number } = {}): TouchEvent[] {
    const n = this.noise;
    const start = add(from, this.jitter(n.position));
    const duration = o.duration ?? (n.enabled ? this.rng.range(0.3, 0.6) : 0.4);
    const steps = Math.max(3, Math.round(duration * SampleRate));
    const events: TouchEvent[] = [{ t: 0, kind: "down", ...start }];
    const d = sub(to, start);
    const side = Math.hypot(d.x, d.y) > 0 ? { x: -d.y / Math.hypot(d.x, d.y), y: d.x / Math.hypot(d.x, d.y) } : { x: 0, y: 0 };
    const bow = n.enabled ? this.rng.normal(n.wobble) : 0;
    for (let i = 1; i <= steps; i++) {
      const u = i / steps;
      let p = lerp(start, to, minJerk(u));
      if (n.enabled && i < steps) p = add(add(p, mul(side, bow * Math.sin(Math.PI * u))), this.jitter(n.tremor));
      events.push({ t: (i / steps) * duration, kind: "move", ...p });
    }
    events.push({ t: duration + (n.enabled ? this.rng.range(0.02, 0.06) : 0.03), kind: "up", ...to });
    return events;
  }

  /** Drags around `center` from angle `fromDeg` to `toDeg` at `radius` (turning a rocket by its handle). */
  arc(center: Point, radius: number, fromDeg: number, toDeg: number, start: Point): TouchEvent[] {
    const n = this.noise;
    const sweep = toDeg - fromDeg;
    const duration = Math.max(0.25, Math.abs(sweep) / 360) * (n.enabled ? this.rng.range(0.9, 1.3) : 1);
    const steps = Math.max(4, Math.round(duration * SampleRate));
    const events: TouchEvent[] = [{ t: 0, kind: "down", ...start }];
    const r = radius * (n.enabled ? this.rng.range(0.95, 1.15) : 1.05);
    for (let i = 1; i <= steps; i++) {
      const a = ((fromDeg + sweep * minJerk(i / steps)) * Math.PI) / 180;
      const p = add(center, { x: Math.cos(a) * r, y: Math.sin(a) * r });
      events.push({ t: (i / steps) * duration, kind: "move", ...add(p, this.jitter(n.tremor)) });
    }
    const last = events[events.length - 1];
    events.push({ t: duration + 0.04, kind: "up", x: last.x, y: last.y });
    return events;
  }

  /**
   * Draws through the intended corner points. Humanized: the corners are rounded, the stroke wanders
   * sideways a little (slow wobble plus tremor), its start and end land a little off target, and the
   * finger speeds up and slows down like a hand does.
   */
  stroke(points: Point[]): TouchEvent[] {
    const n = this.noise;
    if (points.length === 1) points = [points[0], points[0]];
    // Where the ends really land, and the error blended along the stroke.
    const e0 = this.jitter(n.position), e1 = this.jitter(n.position);
    let path = n.enabled && n.corner > 0 ? roundCorners(points, n.corner) : points;
    path = resample(path, 2);
    const total = pathLength(path);
    let s = 0;
    // Smooth sideways wander: a few sine waves with random phase, plus a little tremor.
    const waves = n.enabled
      ? [0, 1, 2].map(() => ({ len: this.rng.range(120, 600), phase: this.rng.range(0, 2 * Math.PI), amp: this.rng.range(0.4, 1) }))
      : [];
    const ampSum = waves.reduce((a, w) => a + w.amp, 0) || 1;
    const shaped: Point[] = path.map((p, i) => {
      if (i > 0) s += dist(p, path[i - 1]);
      if (!n.enabled) return p;
      const u = total > 0 ? s / total : 0;
      const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
      const d = sub(b, a), l = Math.hypot(d.x, d.y) || 1;
      const normal = { x: -d.y / l, y: d.x / l };
      // Wander fades in and out at the ends, where the finger is placed deliberately.
      const envelope = Math.sin(Math.PI * Math.min(1, Math.max(0, u)));
      const wander = (n.wobble * envelope * waves.reduce((acc, w) => acc + w.amp * Math.sin((2 * Math.PI * s) / w.len + w.phase), 0)) / ampSum;
      return add(add(add(p, lerp(e0, e1, u)), mul(normal, wander)), this.jitter(n.tremor));
    });
    // Timing: minimum-jerk along the whole stroke, at about the configured speed.
    const speed = n.speed * (n.enabled ? this.rng.range(0.8, 1.2) : 1);
    const duration = Math.max(0.2, 0.15 + total / Math.max(speed, 1));
    const cumulative: number[] = [0];
    for (let i = 1; i < shaped.length; i++) cumulative.push(cumulative[i - 1] + dist(shaped[i], shaped[i - 1]));
    const shapedLength = cumulative[cumulative.length - 1];
    const events: TouchEvent[] = [{ t: 0, kind: "down", ...shaped[0] }];
    const hesitate = n.enabled ? this.rng.range(0.04, 0.12) : 0.05;
    const steps = Math.max(2, Math.round(duration * SampleRate));
    let j = 0;
    for (let i = 1; i <= steps; i++) {
      const target = minJerk(i / steps) * shapedLength;
      while (j < cumulative.length - 2 && cumulative[j + 1] < target) j++;
      const segment = cumulative[j + 1] - cumulative[j];
      const p = segment > 0 ? lerp(shaped[j], shaped[j + 1], (target - cumulative[j]) / segment) : shaped[j + 1];
      events.push({ t: hesitate + (i / steps) * duration, kind: "move", ...p });
    }
    const end = shaped[shaped.length - 1];
    events.push({ t: hesitate + duration + (n.enabled ? this.rng.range(0.03, 0.08) : 0.03), kind: "up", ...end });
    return events;
  }

  /** A push's target: the arrow from the ball, with noisy direction and strength. */
  pushTip(ball: Point, angleDeg: number, strength: number, maxArrow: number): Point {
    const n = this.noise;
    const a = ((angleDeg + (n.enabled ? this.rng.normal(n.angleDeg) : 0)) * Math.PI) / 180;
    const s = Math.min(1, Math.max(0, strength * (1 + (n.enabled ? this.rng.normal(n.strength) : 0))));
    return add(ball, { x: Math.cos(a) * s * maxArrow, y: Math.sin(a) * s * maxArrow });
  }

  /** A rocket's final direction, as aimed by hand. */
  aimAngle(angleDeg: number): number {
    return angleDeg + (this.noise.enabled ? this.rng.normal(this.noise.angleDeg) : 0);
  }
}

function pathLength(p: Point[]): number {
  let l = 0;
  for (let i = 1; i < p.length; i++) l += dist(p[i], p[i - 1]);
  return l;
}

/** Points every `spacing` along the polyline. */
function resample(points: Point[], spacing: number): Point[] {
  const out: Point[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const l = dist(a, b);
    const n = Math.max(1, Math.ceil(l / spacing));
    for (let k = 1; k <= n; k++) out.push(lerp(a, b, k / n));
  }
  return out;
}

/** Replaces each inner corner by a quadratic curve spanning `r` either side (a hand doesn't turn sharply). */
function roundCorners(points: Point[], r: number): Point[] {
  if (points.length < 3) return points;
  const out: Point[] = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i], a = points[i - 1], b = points[i + 1];
    const la = dist(a, p), lb = dist(p, b);
    const ra = Math.min(r, la / 2), rb = Math.min(r, lb / 2);
    const s = la > 0 ? lerp(p, a, ra / la) : p;
    const e = lb > 0 ? lerp(p, b, rb / lb) : p;
    out.push(s);
    for (let k = 1; k < 6; k++) {
      const t = k / 6;
      out.push(lerp(lerp(s, p, t), lerp(p, e, t), t));
    }
    out.push(e);
  }
  out.push(points[points.length - 1]);
  return out;
}
