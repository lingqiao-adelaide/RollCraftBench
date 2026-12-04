import { type Point, pt } from "../game/geom";

/** Any JSON value. The level creator edits level files through this, so it never needs the types of objects it edits. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** A number rounded to 0.01, so edited files don't fill up with floating-point noise. */
export function rounded(v: number): number {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

export function jsonPoint(p: Point): Json {
  return [rounded(p.x), rounded(p.y)];
}

export function jsonPoints(points: Point[]): Json {
  return points.map(jsonPoint);
}

export function asNumber(v: Json | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function asString(v: Json | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function asBool(v: Json | undefined): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

export function asObject(v: Json | undefined): JsonObject | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
}

export function asArray(v: Json | undefined): Json[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

/** A point stored as `[x, y]`. */
export function asPoint(v: Json | undefined): Point | undefined {
  const a = asArray(v);
  if (!a || a.length !== 2) return undefined;
  const x = asNumber(a[0]), y = asNumber(a[1]);
  return x === undefined || y === undefined ? undefined : pt(x, y);
}

export function asPoints(v: Json | undefined): Point[] | undefined {
  const a = asArray(v);
  if (!a) return undefined;
  const points = a.map(asPoint);
  return points.every((p) => p !== undefined) ? (points as Point[]) : undefined;
}

/** JSON with sorted keys and no spaces, as the app's `encoded(pretty: false)` (for hashes). */
export function canonical(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export function deepEqual(a: Json | undefined, b: Json | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonical(a) === canonical(b);
}

/** A short stable hash of some text (FNV-1a, 64 bits as hex). Only used on this device. */
export function hashText(text: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function clone<T extends Json>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}
