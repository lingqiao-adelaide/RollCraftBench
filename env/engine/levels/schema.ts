import type { Point } from "../game/geom";
import type { JsonObject } from "./json";
import { asBool, asNumber, asPoint, asPoints } from "./json";

/** One editable field of a level object. The level creator builds its controls and handles from these. */
export type FieldKind =
  /** A number with a slider. `fallback` is shown when the field is missing from the file. */
  | { kind: "number"; min: number; max: number; step: number; fallback: number }
  /** An angle in radians, shown in degrees. */
  | { kind: "angle"; min: number; max: number; fallback: number }
  /** A point stored as `[x, y]`. Moves with the object. */
  | { kind: "point" }
  /** A list of points (corners). Each corner gets a drag handle. */
  | { kind: "points"; min: number; max: number }
  /** A rectangle stored as the keys `x`, `y`, `width`, `height`. Gets a resize handle. */
  | { kind: "frame" }
  | { kind: "toggle"; fallback: boolean };

export interface FieldSpec {
  key: string;
  label: string;
  type: FieldKind;
  /** For an angle: a handle to turn the object, on a stick from its position. `zero`: the stick's direction at angle 0. */
  turnHandle?: { zero: number; length: number };
}

export const num = (min: number, max: number, step: number, fallback: number): FieldKind => ({ kind: "number", min, max, step, fallback });
export const angle = (min: number, max: number, fallback: number): FieldKind => ({ kind: "angle", min, max, fallback });

/** The JSON keys a field reads and writes. */
export function fieldKeys(f: FieldSpec): string[] {
  return f.type.kind === "frame" ? ["x", "y", "width", "height"] : [f.key];
}

/** Whether a value is something the field's control can show and produce. */
export function fieldAccepts(f: FieldSpec, fields: JsonObject): boolean {
  const t = f.type;
  switch (t.kind) {
    case "number":
    case "angle": {
      if (fields[f.key] === undefined) return true;
      const v = asNumber(fields[f.key]);
      return v !== undefined && v >= t.min && v <= t.max;
    }
    case "point":
      return asPoint(fields[f.key]) !== undefined;
    case "points": {
      const p = asPoints(fields[f.key]);
      return p !== undefined && p.length >= t.min && p.length <= t.max;
    }
    case "frame":
      return fieldKeys(f).every((k) => asNumber(fields[k]) !== undefined);
    case "toggle":
      return fields[f.key] === undefined || asBool(fields[f.key]) !== undefined;
  }
}

/** A palette entry: a ready-made object the player can drag into the level. */
export interface EntityPreset {
  type: string;
  title: string;
  symbol: string;
  /** The new object's fields (without `type`), centred near the given world point. */
  make: (p: Point) => JsonObject;
}

export const presetID = (p: EntityPreset) => `${p.type}/${p.title}`;

/** How the level creator presents one object type. */
export interface EntityEditorSpec {
  title: string;
  fields: FieldSpec[];
  presets: EntityPreset[];
}

export const BallFields: FieldSpec[] = [
  { key: "position", label: "Position", type: { kind: "point" } },
  { key: "radius", label: "Radius", type: num(15, 60, 1, 30) },
];

export const GoalFields: FieldSpec[] = [
  { key: "position", label: "Position", type: { kind: "point" } },
  { key: "radius", label: "Radius", type: num(40, 250, 5, 100) },
];
