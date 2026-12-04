import * as planck from "planck";
import type { Point } from "./geom";
import type { Node } from "./node";

// Level points are the physics' length unit, with SpriteKit's 150 points per meter: gravity is
// 9.8 m/s² = 1470 points/s², and the engine's tolerances scale with it.
planck.Settings.lengthUnitsPerMeter = 150;

export const Gravity = -9.8 * 150;

export const Category = {
  ball: 1 << 0,
  terrain: 1 << 1,
  object: 1 << 2,
  pivot: 1 << 3,
  glass: 1 << 4,
  water: 1 << 6,
  /** Cart wheels: like objects, but they don't hit their own cart's deck. */
  wheel: 1 << 7,
  /** Bits flying from explosions and broken glass: they only hit terrain. */
  debris: 1 << 8,
  /** A flying rocket's feeler for the fixed things it flies through. */
  sensor: 1 << 9,
  all: 0xffff,
};

/** What tools can't be placed into. Water isn't solid: it just gets pushed aside. */
export const Solid = Category.ball | Category.terrain | Category.object | Category.pivot | Category.glass | Category.wheel;

export type ShapeSpec =
  | { kind: "circle"; radius: number; center?: Point }
  | { kind: "box"; width: number; height: number; center?: Point }
  | { kind: "polygon"; points: Point[] }
  /** An outline only (SpriteKit's edge loop): for concave terrain and the world's border. */
  | { kind: "loop"; points: Point[] };

/** A physics body as SpriteKit describes one; defaults are SpriteKit's. */
export interface BodySpec {
  shapes: ShapeSpec[];
  dynamic?: boolean;
  density?: number;
  friction?: number;
  restitution?: number;
  linearDamping?: number;
  angularDamping?: number;
  category?: number;
  collision?: number;
  /** Which categories' touches are reported (SpriteKit's contactTestBitMask). */
  contactTest?: number;
  bullet?: boolean;
  fixedRotation?: boolean;
  gravity?: boolean;
}

/** Kept on every body: its node and the SpriteKit-style settings the game asks about. */
export interface BodyInfo {
  node: Node;
  spec: BodySpec;
  category: number;
  contactTest: number;
  density: number;
}

export function info(body: planck.Body): BodyInfo {
  return body.getUserData() as BodyInfo;
}

export function makeShape(s: ShapeSpec): planck.Shape {
  switch (s.kind) {
    case "circle":
      return new planck.CircleShape(s.center ?? { x: 0, y: 0 }, s.radius);
    case "box":
      return new planck.BoxShape(s.width / 2, s.height / 2, s.center ?? { x: 0, y: 0 }, 0);
    case "polygon":
      return new planck.PolygonShape(s.points);
    case "loop":
      return new planck.ChainShape(s.points, true);
  }
}

export function createBody(world: planck.World, node: Node, spec: BodySpec): planck.Body {
  const dynamic = spec.dynamic ?? true;
  const body = world.createBody({
    type: dynamic ? "dynamic" : "static",
    position: { x: node.x, y: node.y },
    angle: node.rotation,
    linearDamping: spec.linearDamping ?? 0.1,
    angularDamping: spec.angularDamping ?? 0.1,
    bullet: spec.bullet ?? false,
    fixedRotation: spec.fixedRotation ?? false,
    gravityScale: spec.gravity === false ? 0 : 1,
  });
  const category = spec.category ?? Category.all;
  for (const s of spec.shapes) {
    body.createFixture(makeShape(s), {
      density: spec.density ?? 1,
      friction: spec.friction ?? 0.2,
      restitution: spec.restitution ?? 0.2,
      filterCategoryBits: category,
      filterMaskBits: spec.collision ?? Category.all,
    });
  }
  body.setUserData({ node, spec, category, contactTest: spec.contactTest ?? 0, density: spec.density ?? 1 } satisfies BodyInfo);
  return body;
}

/** Whether a body moves (and has mass: the border's edges don't). */
export function isMoving(body: planck.Body): boolean {
  return body.isDynamic() && body.getMass() > 0;
}

export function speed(body: planck.Body): number {
  const v = body.getLinearVelocity();
  return Math.hypot(v.x, v.y);
}

export { planck };
