import type { Point } from "../game/geom";
import { type Json, type JsonObject, asArray, asObject } from "./json";

/** Reads one JSON object's fields the way Swift's decoder does: missing or wrong fields throw. */
export class Fields {
  constructor(readonly o: JsonObject) {}

  static of(json: Json | undefined, what: string): Fields {
    const o = asObject(json);
    if (!o) throw new Error(`Wrong value at ${what}`);
    return new Fields(o);
  }

  has(key: string): boolean {
    return this.o[key] !== undefined && this.o[key] !== null;
  }

  number(key: string, fallback?: number): number {
    const v = this.o[key];
    if (v === undefined || v === null) {
      if (fallback !== undefined) return fallback;
      throw new Error(`Missing field '${key}'`);
    }
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`Wrong value at ${key}`);
    return v;
  }

  int(key: string, fallback?: number): number {
    const v = this.number(key, fallback);
    if (!Number.isInteger(v)) throw new Error(`Wrong value at ${key}`);
    return v;
  }

  bool(key: string, fallback?: boolean): boolean {
    const v = this.o[key];
    if (v === undefined || v === null) {
      if (fallback !== undefined) return fallback;
      throw new Error(`Missing field '${key}'`);
    }
    if (typeof v !== "boolean") throw new Error(`Wrong value at ${key}`);
    return v;
  }

  string(key: string, fallback?: string): string {
    const v = this.o[key];
    if (v === undefined || v === null) {
      if (fallback !== undefined) return fallback;
      throw new Error(`Missing field '${key}'`);
    }
    if (typeof v !== "string") throw new Error(`Wrong value at ${key}`);
    return v;
  }

  point(key: string, fallback?: Point): Point {
    const v = this.o[key];
    if (v === undefined || v === null) {
      if (fallback !== undefined) return fallback;
      throw new Error(`Missing field '${key}'`);
    }
    const a = asArray(v);
    if (!a || a.length < 2 || typeof a[0] !== "number" || typeof a[1] !== "number") throw new Error(`Wrong value at ${key}`);
    return { x: a[0], y: a[1] };
  }

  points(key: string): Point[] {
    const a = asArray(this.o[key]);
    if (!a) throw new Error(this.o[key] === undefined ? `Missing field '${key}'` : `Wrong value at ${key}`);
    return a.map((_, i) => new Fields({ p: a[i] }).point("p"));
  }
}

