import { type Point, World, dist, insetRect, rectContains } from "../game/geom";
import { EntityRegistry, ToolRegistry, type LevelEntity } from "../game/registry";
import { Fields } from "./fields";
import { type Json, asArray, asObject } from "./json";

export { Fields };

export interface BallSpec {
  position: Point;
  radius: number;
}

export interface GoalSpec {
  position: Point;
  radius: number;
}

/** Per-level tuning of the tools. */
export interface ToolLimits {
  maxLineLength: number;
  /** Speed (points/s) given by a full-strength push. */
  maxPushSpeed: number;
  /** How many times per try the player can take back a drawn line and draw it again. */
  lineRedraws: number;
  /** TNT explodes when something hits it at least this fast (points/s). */
  tntTriggerSpeed: number;
  tntRadius: number;
  /** Speed (points/s) given to a ball right next to the blast; less further out, and less for heavy things. */
  tntPower: number;
  /** A rocket fires when something hits it at least this fast (points/s); 0: any touch. */
  rocketTriggerSpeed: number;
  /** Top speed (points/s) of a fired rocket. */
  rocketSpeed: number;
  /** The small explosion where a flying rocket hits something. */
  rocketBlastRadius: number;
  rocketBlastPower: number;
  /** A clock sets off the TNT and rockets this close to it. */
  clockRadius: number;
  /** How long a clock counts down before it goes off. */
  clockSeconds: number;
}

export const DefaultLimits: ToolLimits = {
  maxLineLength: 800,
  maxPushSpeed: 1800,
  lineRedraws: 2,
  tntTriggerSpeed: 150,
  tntRadius: 300,
  tntPower: 1600,
  rocketTriggerSpeed: 0,
  rocketSpeed: 1600,
  rocketBlastRadius: 200,
  rocketBlastPower: 1400,
  clockRadius: 350,
  clockSeconds: 5,
};

/** One level, decoded from its JSON file. */
export interface LevelSpec {
  schemaVersion: number;
  id: string;
  name: string;
  hint: string;
  /** A tutorial level's "How it works", shown on a card when the level opens. Empty for other levels. */
  howItWorks: string;
  /** The red ball the player pushes. A level may have none. */
  ball: BallSpec | null;
  goal: GoalSpec;
  /** Adds a ground slab along the bottom of the world. */
  ground: boolean;
  objects: LevelEntity[];
  inventory: Record<string, number>;
  limits: ToolLimits;
  /** Scripted tool actions that solve the level, e.g. `"force:850,1600"`. */
  solution: string[];
}

export const currentSchemaVersion = 1;

/** Decodes a level file. Throws with a readable message for anything the game can't play. */
export function decodeLevel(json: Json): LevelSpec {
  const f = Fields.of(json, "level");
  const schemaVersion = f.int("schemaVersion", 1);
  if (schemaVersion > currentSchemaVersion) {
    throw new Error(`Level needs schema ${schemaVersion}, app supports ${currentSchemaVersion}`);
  }
  const ballF = f.has("ball") ? Fields.of(f.o.ball, "ball") : null;
  const goalF = Fields.of(f.o.goal ?? (() => { throw new Error("Missing field 'goal'"); })(), "goal");
  const inventoryJson = asObject(f.o.inventory);
  if (!inventoryJson) throw new Error(f.o.inventory === undefined ? "Missing field 'inventory'" : "Wrong value at inventory");
  const inventory: Record<string, number> = {};
  for (const [k, v] of Object.entries(inventoryJson)) {
    if (typeof v !== "number" || !Number.isInteger(v)) throw new Error(`Wrong value at inventory.${k}`);
    inventory[k] = v;
  }
  const limits = { ...DefaultLimits };
  if (f.has("limits")) {
    const l = Fields.of(f.o.limits, "limits");
    for (const key of Object.keys(DefaultLimits) as (keyof ToolLimits)[]) {
      limits[key] = key === "lineRedraws" ? l.int(key, limits[key]) : l.number(key, limits[key]);
    }
  }
  const objectsJson = f.has("objects") ? asArray(f.o.objects) : [];
  if (!objectsJson) throw new Error("Wrong value at objects");
  const objects = objectsJson.map((o, i) => {
    const of = Fields.of(o, `objects.${i}`);
    const type = of.string("type");
    const entity = EntityRegistry.byName[type];
    if (!entity) throw new Error(`Unknown object type '${type}'`);
    return entity.decode(of);
  });
  const solutionJson = f.has("solution") ? asArray(f.o.solution) : [];
  if (!solutionJson || !solutionJson.every((s) => typeof s === "string")) throw new Error("Wrong value at solution");
  return {
    schemaVersion,
    id: f.string("id"),
    name: f.string("name"),
    hint: f.string("hint", ""),
    howItWorks: f.string("howItWorks", ""),
    ball: ballF ? { position: ballF.point("position"), radius: ballF.number("radius", 30) } : null,
    goal: { position: goalF.point("position"), radius: goalF.number("radius", 100) },
    ground: f.bool("ground", true),
    objects,
    inventory,
    limits,
    solution: solutionJson as string[],
  };
}

/** The size of the level's balls: the red ball's, and that of balls the player adds. */
export function ballRadius(spec: LevelSpec): number {
  return spec.ball?.radius ?? 30;
}

/** Problems a level designer should fix. Empty means the level looks sane. */
export function validateLevel(spec: LevelSpec): string[] {
  const issues: string[] = [];
  const { ball, goal } = spec;
  if (ball) {
    if (!rectContains(insetRect(World.bounds, ball.radius, ball.radius), ball.position)) issues.push("ball starts outside the world");
    if (dist(ball.position, goal.position) < goal.radius) issues.push("ball starts inside the goal");
  } else if ((spec.inventory.ball ?? 0) === 0 && !spec.objects.some((o) => o.type === "ball")) {
    issues.push("no ball can reach the goal: add the red ball, a ball, or the Extra Ball tool");
  }
  if (!rectContains(World.bounds, goal.position)) issues.push("goal is outside the world");
  for (const tool of Object.keys(spec.inventory)) {
    if (!ToolRegistry.info(tool)) issues.push(`unknown tool '${tool}' in inventory`);
  }
  if (Object.values(spec.inventory).reduce((a, b) => a + b, 0) === 0) issues.push("inventory is empty");
  if (spec.solution.length === 0) issues.push("no solution recorded");
  for (const o of spec.objects) issues.push(...o.validate());
  return issues;
}
