import type { Fields } from "../levels/fields";
import { type JsonObject, jsonPoint, jsonPoints, rounded } from "../levels/json";
import { type EntityEditorSpec, type FieldSpec, BallFields, angle, num } from "../levels/schema";
import { type Point, type Rect, World, add, centeredCorners, corners, len, mul, norm, pt, rect, rectContains } from "./geom";
import { LabelNode, ShapeNode, ink } from "./node";
import { GlassNode, SpringNode, sketchShape } from "./objects";
import { type Color, Palette, rgb, withAlpha } from "./palette";
import { Path } from "./path";
import { RestSpeed } from "./constants";
import { Category, Solid, planck } from "./physics";
import type { GameScene } from "./scene";
import { Sketch, seedAdd } from "./sketch";

/** A kind of object a level file can place in the world. */
export interface LevelEntity {
  type: string;
  build(scene: GameScene): void;
  validate(): string[];
}

export interface EntityType {
  type: string;
  editor: EntityEditorSpec;
  /** Hidden from the palette (old levels that have one still load). */
  hidden?: boolean;
  decode(f: Fields): LevelEntity;
}

const sortedCorners = (r: Rect) => corners(r);

function framePreset(p: Point, w: number, h: number): JsonObject {
  return { x: rounded(p.x - w / 2), y: rounded(p.y - h / 2), width: w, height: h };
}

function readRect(f: Fields): Rect {
  return rect(f.number("x"), f.number("y"), f.number("width"), f.number("height"));
}

const frameField: FieldSpec = { key: "frame", label: "Frame", type: { kind: "frame" } };
const areaField: FieldSpec = { key: "frame", label: "Area", type: { kind: "frame" } };

// MARK: - Terrain

/** Static axis-aligned block of ground. With `breakable: true` it is built from bricks. */
export const TerrainRect: EntityType = {
  type: "rect",
  editor: {
    title: "Block",
    fields: [frameField, { key: "breakable", label: "Breakable bricks (TNT blows holes)", type: { kind: "toggle", fallback: false } }],
    presets: [
      { type: "rect", title: "Block", symbol: "block", make: (p) => framePreset(p, 300, 200) },
      { type: "rect", title: "Brick Wall", symbol: "bricks", make: (p) => ({ ...framePreset(p, 80, 400), breakable: true }) },
    ],
  },
  decode(f) {
    const r = readRect(f);
    const breakable = f.bool("breakable", false);
    return {
      type: "rect",
      build(scene) {
        if (breakable) scene.addBrickWall(r);
        else scene.addTerrainRect(r);
      },
      validate: () => (r.width > 0 && r.height > 0 ? [] : ["rect has non-positive size"]),
    };
  },
};

function signedArea(p: Point[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

function isConvex(p: Point[]): boolean {
  let sign = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length], c = p[(i + 2) % p.length];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (cross !== 0) {
      if (sign !== 0 && cross > 0 !== sign > 0) return false;
      sign = cross;
    }
  }
  return true;
}

/** Static polygon (ramps, wedges, hills). Convex shapes with up to 8 corners are solid; others are an outline. */
export const TerrainPolygon: EntityType = {
  type: "polygon",
  editor: {
    title: "Shape",
    fields: [{ key: "points", label: "Corners", type: { kind: "points", min: 3, max: 12 } }],
    presets: [
      { type: "polygon", title: "Ramp", symbol: "ramp", make: (p) => ({ points: jsonPoints([add(p, pt(-200, -100)), add(p, pt(200, -100)), add(p, pt(200, 100))]) }) },
      { type: "polygon", title: "Hill", symbol: "hill", make: (p) => ({ points: jsonPoints([add(p, pt(-250, -80)), add(p, pt(250, -80)), add(p, pt(80, 80)), add(p, pt(-80, 80))]) }) },
    ],
  },
  decode(f) {
    const points = f.points("points");
    return {
      type: "polygon",
      build(scene) {
        if (points.length < 3) return;
        const ordered = signedArea(points) < 0 ? [...points].reverse() : points;
        const sum = ordered.reduce((a, b) => add(a, b), pt(0, 0));
        const centroid = mul(sum, 1 / ordered.length);
        const local = ordered.map((q) => pt(q.x - centroid.x, q.y - centroid.y));
        const node = new ShapeNode(Path.polygon(local));
        node.position = centroid;
        const solid = ordered.length <= 8 && isConvex(ordered) && Math.abs(signedArea(ordered)) > 1;
        scene.addTerrain(node, local, Sketch.seedPoints(points), [solid ? { kind: "polygon", points: local } : { kind: "loop", points: local }]);
      },
      validate: () => (points.length >= 3 ? [] : [`polygon needs at least 3 points, has ${points.length}`]),
    };
  },
};

// MARK: - Seesaw

/** A plank pinned to a fixed pivot, with a lip on the right end to cradle the ball. */
export const Seesaw: EntityType = {
  type: "seesaw",
  editor: {
    title: "Seesaw",
    fields: [
      { key: "pivot", label: "Pivot", type: { kind: "point" } },
      { key: "leftArm", label: "Left arm", type: num(50, 1000, 10, 300) },
      { key: "rightArm", label: "Right arm", type: num(50, 1000, 10, 600) },
      { key: "lowerLimit", label: "Lowest tilt", type: angle(-1.5, 1.5, -0.4) },
      { key: "upperLimit", label: "Highest tilt", type: angle(-1.5, 1.5, -0.05) },
    ],
    presets: [
      { type: "seesaw", title: "Seesaw", symbol: "seesaw", make: (p) => ({ pivot: jsonPoint(p), leftArm: 300, rightArm: 600, lowerLimit: -0.4, upperLimit: -0.05 }) },
    ],
  },
  decode(f) {
    const pivot = f.point("pivot"), leftArm = f.number("leftArm"), rightArm = f.number("rightArm");
    const lowerLimit = f.number("lowerLimit"), upperLimit = f.number("upperLimit");
    return {
      type: "seesaw",
      build(scene) {
        const thickness = 20;
        // Stand: blocks the ball and loose objects, but not the plank itself.
        const standPoints = [pt(-70, World.groundTop - pivot.y), pt(70, World.groundTop - pivot.y), pt(0, -thickness / 2)];
        const stand = new ShapeNode(Path.polygon(standPoints));
        stand.position = pivot;
        sketchShape(stand, standPoints, { fill: Palette.terrain, hatch: Palette.terrainHatch, ink: Palette.terrainEdge, seed: Sketch.seed(pivot.x, pivot.y), spacing: 14 });
        scene.addChild(stand);
        scene.attach(stand, { shapes: [{ kind: "polygon", points: standPoints }], dynamic: false, category: Category.pivot });

        const plankRect = rect(-leftArm, -thickness / 2, leftArm + rightArm, thickness);
        const lipRect = rect(rightArm - 16, thickness / 2, 16, 36);
        const shape = Path.rect(plankRect).addPath(Path.rect(lipRect));
        const plank = new ShapeNode(shape);
        plank.position = pivot;
        const seed = Sketch.seed(pivot.x, pivot.y, leftArm, rightArm);
        sketchShape(plank, sortedCorners(plankRect), {
          fill: Palette.plank, hatch: withAlpha(Palette.terrainHatch, 0.35), ink: Palette.terrainEdge, seed, spacing: 7, angle: 0, lineWidth: 3,
        });
        plank.addChild(ink(Sketch.outline(sortedCorners(lipRect), { seed: seedAdd(seed, 3), wobble: 1.5, overshoot: 4 }), Palette.terrainEdge, 3));
        scene.addChild(plank);
        const plankBody = scene.attach(plank, {
          shapes: [
            { kind: "box", width: plankRect.width, height: plankRect.height, center: pt(plankRect.x + plankRect.width / 2, 0) },
            { kind: "box", width: lipRect.width, height: lipRect.height, center: pt(lipRect.x + lipRect.width / 2, lipRect.y + lipRect.height / 2) },
          ],
          density: 1, friction: 0.9, category: Category.object, collision: (Solid & ~Category.pivot) | Category.water,
        });

        const hinge = new ShapeNode(Path.circle(9));
        hinge.position = pivot;
        hinge.fill = Palette.paper;
        hinge.addChild(ink(Sketch.circle({ radius: 9, seed: seedAdd(seed, 5), wobble: 1, passes: 1 }), Palette.ink, 3));
        hinge.z = 2;
        scene.addChild(hinge);
        const hingeBody = scene.attach(hinge, { shapes: [], dynamic: false, category: 0, collision: 0 });
        scene.world.createJoint(new planck.RevoluteJoint({ enableLimit: true, lowerAngle: lowerLimit, upperAngle: upperLimit }, hingeBody, plankBody, pivot));
      },
      validate: () => (lowerLimit < upperLimit ? [] : ["seesaw lowerLimit must be below upperLimit"]),
    };
  },
};

// MARK: - Balls

/** An extra ball placed by the level. With `pushable: false` it is blue and the Push tool can't move it. */
export const BallEntity: EntityType = {
  type: "ball",
  editor: {
    title: "Ball",
    fields: [...BallFields, { key: "pushable", label: "Player can push it (blue if off)", type: { kind: "toggle", fallback: true } }],
    presets: [{ type: "ball", title: "Blue Ball", symbol: "blueBall", make: (p) => ({ position: jsonPoint(p), radius: 30, pushable: false }) }],
  },
  decode(f) {
    const position = f.point("position"), radius = f.number("radius", 30), pushable = f.bool("pushable", true);
    return {
      type: "ball",
      build: (scene) => void scene.addBall({ position, radius }, pushable),
      validate: () => (rectContains({ x: radius, y: radius, width: World.width - 2 * radius, height: World.height - 2 * radius }, position) ? [] : ["a ball starts outside the world"]),
    };
  },
};

// MARK: - Zones

/** A see-through zone: tinted paper, a dashed sketched border, a pattern and a small label. */
function zoneNode(r: Rect, color: Color, pattern: Path, text: string): ShapeNode {
  const w = r.width / 2, h = r.height / 2;
  const node = new ShapeNode(Path.rect(rect(-w, -h, r.width, r.height)));
  node.position = pt(r.x + w, r.y + h);
  node.fill = withAlpha(color, 0.12);
  node.z = -2;
  node.addChild(ink(pattern, withAlpha(color, 0.45), 3));
  const border = ink(Sketch.outline(centeredCorners(r.width, r.height), { seed: Sketch.seed(r.x, r.y, r.width), wobble: 3, overshoot: 6, passes: 1 }), color, 4);
  border.dash = [22, 14];
  border.lineCap = "butt";
  node.addChild(border);
  const l = new LabelNode(text);
  l.font = "marker";
  l.fontSize = 26;
  l.color = color;
  l.hAlign = "left";
  l.vAlign = "top";
  l.position = pt(-w + 12, h - 10);
  node.addChild(l);
  return node;
}

/** Rows of little waves, for slow zones. */
function waves(r: Rect): Path {
  const path = new Path();
  const w = r.width / 2, h = r.height / 2;
  for (let y = -h + 40; y < h - 30; y += 55) {
    const points: Point[] = [];
    for (let x = -w + 20; x <= w - 20; x += 12) points.push(pt(x, y + 8 * Math.sin(x / 18)));
    Sketch.addSmooth(points, path);
  }
  return path;
}

/** Chevrons pointing along `a`, or plus signs when the boost follows the motion. */
function chevrons(r: Rect, a: number | null): Path {
  const path = new Path();
  const w = r.width / 2, h = r.height / 2;
  for (let y = -h + 50; y < h - 30; y += 70) {
    for (let x = -w + 45; x < w - 25; x += 80) {
      if (a !== null) {
        const d = pt(Math.cos(a), Math.sin(a)), s = pt(-d.y, d.x);
        path.moveTo(x - d.x * 14 + s.x * 16, y - d.y * 14 + s.y * 16).lineTo(x + d.x * 10, y + d.y * 10).lineTo(x - d.x * 14 - s.x * 16, y - d.y * 14 - s.y * 16);
      } else {
        path.moveTo(x - 14, y).lineTo(x + 14, y).moveTo(x, y - 14).lineTo(x, y + 14);
      }
    }
  }
  return path;
}

const sizeIssue = (r: Rect, what: string) => (r.width > 0 && r.height > 0 ? [] : [`${what} has non-positive size`]);

/** Slows everything moving through it: `strength` is how fast speed fades inside (per second). */
export const SlowZone: EntityType = {
  type: "slowZone",
  editor: {
    title: "Slow Zone",
    fields: [areaField, { key: "strength", label: "Slowing", type: num(0.5, 10, 0.5, 3) }],
    presets: [{ type: "slowZone", title: "Slow Zone", symbol: "slow", make: (p) => ({ ...framePreset(p, 300, 220), strength: 3 }) }],
  },
  decode(f) {
    const r = readRect(f), strength = f.number("strength", 3);
    return {
      type: "slowZone",
      build(scene) {
        scene.addChild(zoneNode(r, rgb(0.2, 0.45, 0.85), waves(r), "slow"));
        scene.addFieldZone(r, (body, dt) => {
          const keep = Math.exp(-strength * dt);
          const v = body.getLinearVelocity();
          body.setLinearVelocity({ x: v.x * keep, y: v.y * keep });
          body.setAngularVelocity(body.getAngularVelocity() * keep);
        });
      },
      validate: () => sizeIssue(r, "slow zone"),
    };
  },
};

/** Speeds things up, along their own motion, or towards `angle` like a wind tunnel. */
export const BoostZone: EntityType = {
  type: "boostZone",
  editor: {
    title: "Boost Zone",
    fields: [
      areaField,
      { key: "strength", label: "Boost (pt/s²)", type: num(200, 5000, 100, 1500) },
      { key: "alongMotion", label: "Boost in the direction of motion", type: { kind: "toggle", fallback: true } },
      { key: "angle", label: "Direction (when not along motion)", type: angle(-3.14, 3.14, 0) },
    ],
    presets: [{ type: "boostZone", title: "Boost Zone", symbol: "boost", make: (p) => ({ ...framePreset(p, 300, 220), strength: 1500 }) }],
  },
  decode(f) {
    const r = readRect(f), strength = f.number("strength", 1500), a = f.number("angle", 0), alongMotion = f.bool("alongMotion", true);
    return {
      type: "boostZone",
      build(scene) {
        scene.addChild(zoneNode(r, rgb(0.9, 0.45, 0.1), chevrons(r, alongMotion ? null : a), "boost"));
        const direction = pt(Math.cos(a), Math.sin(a));
        scene.addFieldZone(r, (body, dt) => {
          const v = body.getLinearVelocity();
          let push: Point;
          if (alongMotion) {
            // A resting ball stays at rest; anything moving gets faster.
            if (len(v) <= RestSpeed) return;
            push = norm(v);
          } else {
            push = direction;
          }
          body.setLinearVelocity({ x: v.x + push.x * strength * dt, y: v.y + push.y * strength * dt });
        });
      },
      validate: () => sizeIssue(r, "boost zone"),
    };
  },
};

/** The player can't put anything here. Things may still roll or fall through it. */
export const NoDropZone: EntityType = {
  type: "noDropZone",
  editor: {
    title: "No-Drop Zone",
    fields: [areaField],
    presets: [{ type: "noDropZone", title: "No-Drop Zone", symbol: "noDrop", make: (p) => framePreset(p, 400, 400) }],
  },
  decode(f) {
    const r = readRect(f);
    return {
      type: "noDropZone",
      build(scene) {
        const hatch = Sketch.hatch(centeredCorners(r.width, r.height), { spacing: 34, angle: -Math.PI / 4, seed: Sketch.seed(r.x, r.y), inset: 2 });
        scene.addChild(zoneNode(r, Palette.invalid, hatch, "no drop"));
        scene.addNoDropZone(r);
      },
      validate: () => sizeIssue(r, "no-drop zone"),
    };
  },
};

// MARK: - Glass

/** A glass panel. Solid until a ball hits it at `breakSpeed` or faster; then it shatters and the ball flies on. */
export const GlassEntity: EntityType = {
  type: "glass",
  editor: {
    title: "Glass",
    fields: [{ key: "frame", label: "Panel", type: { kind: "frame" } }, { key: "breakSpeed", label: "Breaks at speed", type: num(100, 2500, 50, 700) }],
    presets: [{ type: "glass", title: "Glass", symbol: "glass", make: (p) => ({ x: rounded(p.x - 150), y: rounded(p.y - 15), width: 300, height: 30, breakSpeed: 700 }) }],
  },
  decode(f) {
    const r = readRect(f), breakSpeed = f.number("breakSpeed", 700);
    return {
      type: "glass",
      build(scene) {
        const glass = new GlassNode(r, breakSpeed);
        scene.addChild(glass);
        scene.attach(glass, { shapes: [{ kind: "box", width: r.width, height: r.height }], dynamic: false, friction: 0.3, category: Category.glass });
      },
      validate: () => sizeIssue(r, "glass"),
    };
  },
};

// MARK: - Water bucket

const metal = rgb(0.62, 0.68, 0.75);
const water = rgb(0.25, 0.55, 0.92);
const dropRadius = 9;

/** A bucket full of water: tip it and the water pours out and pushes things. Hidden from the palette for now. */
export const BucketEntity: EntityType = {
  type: "bucket",
  hidden: true,
  editor: {
    title: "Water Bucket",
    fields: [
      { key: "position", label: "Bottom middle", type: { kind: "point" } },
      { key: "width", label: "Width", type: num(100, 400, 10, 200) },
      { key: "height", label: "Height", type: num(80, 300, 10, 160) },
      { key: "water", label: "Water drops", type: num(0, 80, 1, 30) },
    ],
    presets: [],
  },
  decode(f) {
    const position = f.point("position"), width = f.number("width", 200), height = f.number("height", 160), drops = f.int("water", 30);
    return {
      type: "bucket",
      build(scene) {
        const w = width / 2, t = 14;
        const outline = [pt(-w, height), pt(-w, 0), pt(w, 0), pt(w, height), pt(w - t, height), pt(w - t, t), pt(-w + t, t), pt(-w + t, height)];
        const bucket = new ShapeNode(Path.polygon(outline));
        bucket.position = position;
        sketchShape(bucket, outline, { fill: metal, hatch: withAlpha(Palette.ink, 0.25), ink: Palette.ink, seed: Sketch.seed(position.x, position.y, width), spacing: 10, angle: Math.PI / 2, lineWidth: 4 });
        scene.addChild(bucket);
        scene.attach(bucket, {
          shapes: [rect(-w, 0, width, t), rect(-w, 0, t, height), rect(w - t, 0, t, height)].map((r) => ({
            kind: "box" as const, width: r.width, height: r.height, center: pt(r.x + r.width / 2, r.y + r.height / 2),
          })),
          density: 0.8, friction: 0.6, restitution: 0.05, category: Category.object,
        });
        // Drops fill the bucket from the bottom, row by row.
        const gap = 1, inner = width - 2 * t;
        const perRow = Math.max(1, Math.trunc((inner - gap) / (2 * dropRadius + gap)));
        for (let i = 0; i < Math.max(0, drops); i++) {
          const row = Math.trunc(i / perRow), col = i % perRow;
          const x = -inner / 2 + dropRadius + gap + col * (2 * dropRadius + gap) + (row % 2 === 0 ? 0 : dropRadius / 2);
          const y = t + dropRadius + gap + row * (2 * dropRadius + gap);
          // Drawn a little bigger than its body, so neighbouring drops merge into one body of water.
          const drop = new ShapeNode(Path.circle(dropRadius * 1.45));
          drop.position = add(position, pt(x, y));
          drop.fill = withAlpha(water, 0.7);
          drop.z = 1;
          scene.addChild(drop);
          scene.attach(drop, {
            shapes: [{ kind: "circle", radius: dropRadius }], density: 0.6, friction: 0, restitution: 0, linearDamping: 0.1,
            fixedRotation: true, category: Category.water,
          });
        }
      },
      validate: () => (rectContains(World.bounds, position) ? [] : ["bucket is outside the world"]),
    };
  },
};

// MARK: - TNT and rockets placed by the level

export const TNTEntity: EntityType = {
  type: "tnt",
  editor: {
    title: "TNT",
    fields: [{ key: "position", label: "Position", type: { kind: "point" } }],
    presets: [{ type: "tnt", title: "TNT", symbol: "tnt", make: (p) => ({ position: jsonPoint(p) }) }],
  },
  decode(f) {
    const position = f.point("position");
    return { type: "tnt", build: (scene) => scene.addTNT(position), validate: () => [] };
  },
};

export const RocketEntity: EntityType = {
  type: "rocket",
  editor: {
    title: "Rocket",
    fields: [
      { key: "position", label: "Position", type: { kind: "point" } },
      { key: "angle", label: "Aim", type: angle(-3.14, 3.14, Math.PI / 2), turnHandle: { zero: 0, length: 140 } },
    ],
    presets: [{ type: "rocket", title: "Rocket", symbol: "rocket", make: (p) => ({ position: jsonPoint(p), angle: Math.PI / 2 }) }],
  },
  decode(f) {
    const position = f.point("position"), a = f.number("angle", Math.PI / 2);
    return { type: "rocket", build: (scene) => void scene.addRocket(position, a), validate: () => [] };
  },
};

// MARK: - Spring

/** A spring pad fixed in place. Anything that lands on its top is thrown off at `power`, along the spring. */
export const SpringEntity: EntityType = {
  type: "spring",
  editor: {
    title: "Spring",
    fields: [
      { key: "position", label: "Position", type: { kind: "point" } },
      { key: "width", label: "Width", type: num(60, 300, 10, 120) },
      { key: "angle", label: "Tilt", type: angle(-3.14, 3.14, 0), turnHandle: { zero: Math.PI / 2, length: 170 } },
      { key: "power", label: "Launch speed", type: num(300, 2500, 50, 1200) },
    ],
    presets: [{ type: "spring", title: "Spring", symbol: "spring", make: (p) => ({ position: jsonPoint(p), width: 120, angle: 0, power: 1200 }) }],
  },
  decode(f) {
    const position = f.point("position"), width = f.number("width", 120), a = f.number("angle", 0), power = f.number("power", 1200);
    return {
      type: "spring",
      build(scene) {
        const spring = new SpringNode(position, width, a, power);
        scene.addChild(spring);
        const top = SpringNode.height - SpringNode.padThickness, base = SpringNode.plate;
        scene.attach(spring, {
          shapes: [
            { kind: "box", width, height: base, center: pt(0, base / 2) },
            { kind: "box", width: width * 0.6, height: top - base, center: pt(0, (base + top) / 2) },
            { kind: "box", width, height: SpringNode.padThickness, center: pt(0, top + SpringNode.padThickness / 2) },
          ],
          dynamic: false, friction: 0.6, category: Category.terrain, contactTest: Category.ball | Category.object,
        });
      },
      validate: () => (rectContains(World.bounds, position) ? [] : ["spring is outside the world"]),
    };
  },
};

// MARK: - Cart

const deckThickness = 22;

/** A flat cart on two free wheels. It stands still until something knocks it, then rolls on. */
export const CartEntity: EntityType = {
  type: "cart",
  editor: {
    title: "Cart",
    fields: [
      { key: "position", label: "Position", type: { kind: "point" } },
      { key: "width", label: "Width", type: num(120, 600, 10, 260) },
      { key: "wheelRadius", label: "Wheel size", type: num(14, 50, 1, 24) },
    ],
    presets: [{ type: "cart", title: "Cart", symbol: "cart", make: (p) => ({ position: jsonPoint(p), width: 260, wheelRadius: 24 }) }],
  },
  decode(f) {
    const position = f.point("position"), width = f.number("width", 260), wheelRadius = f.number("wheelRadius", 24);
    return {
      type: "cart",
      build(scene) {
        const w = width / 2, h = deckThickness / 2;
        const seed = Sketch.seed(position.x, position.y, width);
        const deck = new ShapeNode(Path.rect(rect(-w, -h, width, deckThickness)));
        deck.position = position;
        sketchShape(deck, centeredCorners(width, deckThickness), {
          fill: Palette.plank, hatch: withAlpha(Palette.terrainHatch, 0.35), ink: Palette.terrainEdge, seed, spacing: 8, angle: 0, lineWidth: 3,
        });
        deck.z = 2;
        scene.addChild(deck);
        const deckBody = scene.attach(deck, {
          shapes: [{ kind: "box", width, height: deckThickness }], density: 1, friction: 0.8, linearDamping: 0.02,
          category: Category.object, collision: (Solid & ~Category.wheel) | Category.water,
        });
        // Wheels hang under the deck and overlap it at the axle, so wheels and deck don't collide.
        const inset = Math.min(wheelRadius + 12, w * 0.45);
        [-w + inset, w - inset].forEach((x, i) => {
          const center = add(position, pt(x, -h - wheelRadius * 0.55));
          const wheel = new ShapeNode(Path.circle(wheelRadius));
          wheel.position = center;
          wheel.fill = Palette.block;
          wheel.z = 3;
          wheel.addChild(ink(Sketch.circle({ radius: wheelRadius, seed: seedAdd(seed, 10 + i), wobble: 1.2, passes: 2 }), Palette.ink, 3));
          const spokes = new Path().moveTo(-wheelRadius * 0.7, 0).lineTo(wheelRadius * 0.7, 0).moveTo(0, -wheelRadius * 0.7).lineTo(0, wheelRadius * 0.7);
          wheel.addChild(ink(spokes, withAlpha(Palette.ink, 0.7), 2.5));
          const hub = new ShapeNode(Path.circle(Math.max(3, wheelRadius * 0.18)));
          hub.fill = Palette.ink;
          wheel.addChild(hub);
          scene.addChild(wheel);
          const body = scene.attach(wheel, {
            shapes: [{ kind: "circle", radius: wheelRadius }], density: 1, friction: 1, restitution: 0.1, linearDamping: 0.02, angularDamping: 0.02,
            category: Category.wheel, collision: (Solid & ~Category.object) | Category.water,
          });
          scene.world.createJoint(new planck.RevoluteJoint({}, deckBody, body, center));
        });
      },
      validate: () => (rectContains(World.bounds, position) ? [] : ["cart is outside the world"]),
    };
  },
};

/** Every object type a level can use, in palette order. */
export const EntityTypes: EntityType[] = [
  TerrainRect, TerrainPolygon, Seesaw, BallEntity, SlowZone, BoostZone, NoDropZone, GlassEntity, BucketEntity,
  TNTEntity, RocketEntity, SpringEntity, CartEntity,
];
