/** Points in level coordinates: origin bottom-left, y up, `World.size` points. */
export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const World = {
  /** Logical size of every level. The camera scales it to fit the screen. */
  width: 2048,
  height: 1536,
  groundTop: 80,
  bounds: { x: 0, y: 0, width: 2048, height: 1536 } as Rect,
};

export const pt = (x: number, y: number): Point => ({ x, y });
export const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
export const mul = (a: Point, s: number): Point => ({ x: a.x * s, y: a.y * s });
export const len = (a: Point): number => Math.hypot(a.x, a.y);
export const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
export const norm = (a: Point): Point => {
  const l = len(a);
  return l > 0 ? mul(a, 1 / l) : { x: 0, y: 0 };
};
export const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y;

/** Swift's `.rounded()`: halves away from zero. */
export function round(v: number): number {
  return v < 0 ? -Math.round(-v) : Math.round(v);
}

export const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
export const maxX = (r: Rect) => r.x + r.width;
export const maxY = (r: Rect) => r.y + r.height;
export const midX = (r: Rect) => r.x + r.width / 2;
export const midY = (r: Rect) => r.y + r.height / 2;

export function insetRect(r: Rect, dx: number, dy: number): Rect {
  return { x: r.x + dx, y: r.y + dy, width: r.width - 2 * dx, height: r.height - 2 * dy };
}

export function rectContains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

export function rectContainsRect(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && maxX(inner) <= maxX(outer) && maxY(inner) <= maxY(outer);
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < maxX(b) && b.x < maxX(a) && a.y < maxY(b) && b.y < maxY(a);
}

export function unionRect(a: Rect | null, b: Rect): Rect {
  if (!a) return { ...b };
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(maxX(a), maxX(b)) - x, height: Math.max(maxY(a), maxY(b)) - y };
}

export function distanceToRect(p: Point, r: Rect): number {
  const dx = Math.max(r.x - p.x, 0, p.x - maxX(r));
  const dy = Math.max(r.y - p.y, 0, p.y - maxY(r));
  return Math.hypot(dx, dy);
}

/** Even-odd point in polygon. */
export function polygonContains(poly: Point[], p: Point): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function rotate(p: Point, angle: number): Point {
  const c = Math.cos(angle), s = Math.sin(angle);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}

export function corners(r: Rect): Point[] {
  return [pt(r.x, r.y), pt(maxX(r), r.y), pt(maxX(r), maxY(r)), pt(r.x, maxY(r))];
}

/** Corners of a rect of `w` × `h` centred on the origin. */
export function centeredCorners(w: number, h: number): Point[] {
  return [pt(-w / 2, -h / 2), pt(w / 2, -h / 2), pt(w / 2, h / 2), pt(-w / 2, h / 2)];
}
