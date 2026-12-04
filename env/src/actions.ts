// The functions an agent can call. Each is one clickable operation in the game (choose the tool in
// the toolbar, then press/drag/release on the level, or press a button), and the environment turns
// it into exactly those touch events. Coordinates are screenshot pixels of the level area:
// origin top-left, x to the right, y downwards. Angles are degrees counter-clockwise from pointing
// right, as seen on screen: 0 = right, 90 = up, 180 = left, -90 = down.
import type { ToolLimits } from "../engine/levels/spec";

export interface FunctionDef {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}

/** Game tool id (as in level files) for each tool function. */
export const ToolFunction: Record<string, string> = {
  force: "push",
  block: "place_block",
  line: "draw_line",
  ball: "place_ball",
  tnt: "place_tnt",
  rocket: "place_rocket",
  rivet: "place_rivet",
  clock: "place_clock",
};
export const FunctionTool: Record<string, string> = Object.fromEntries(Object.entries(ToolFunction).map(([k, v]) => [v, k]));

const xy = (what: string) => ({
  x: { type: "number", description: `x of ${what}, in screenshot pixels from the left edge of the level` },
  y: { type: "number", description: `y of ${what}, in screenshot pixels from the top edge of the level` },
});

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, properties, required, additionalProperties: false as const });

/**
 * The functions for one level: a function per tool the level provides, plus the buttons.
 * `px` converts world points to screenshot pixels, so limits are stated in the agent's units.
 */
export function functionsFor(inventory: Record<string, number>, limits: ToolLimits, px: (world: number) => number, o: { allowRestart: boolean; pushMaxArrow: number }): FunctionDef[] {
  const defs: FunctionDef[] = [];
  const has = (id: string) => inventory[id] !== undefined;
  const r = (v: number) => Math.round(px(v));
  if (has("force")) {
    defs.push({
      name: "push",
      description:
        `Push the red ball once (Push tool: press on the ball, drag away from it, release). The ball is launched in the drag direction; ` +
        `a longer drag is stronger (full strength = an arrow of ${r(o.pushMaxArrow)} px, i.e. ${Math.trunc(limits.maxPushSpeed)} points/s). ` +
        `Only red balls can be pushed, and only while everything is at rest.`,
      parameters: obj({
        angle: { type: "number", description: "Direction in degrees, counter-clockwise from pointing right as seen on screen (0 = right, 90 = up, 180 = left, -90 = down)." },
        strength: { type: "number", description: "0.06 to 1.0: fraction of full strength (the drag length)." },
        ball_x: { type: "number", description: "Optional: x of the red ball to push, when there is more than one." },
        ball_y: { type: "number", description: "Optional: y of the red ball to push, when there is more than one." },
      }, ["angle", "strength"]),
    });
  }
  if (has("block")) {
    defs.push({
      name: "place_block",
      description: `Drop a very heavy square block (${r(110)} px wide) centred at (x, y). It falls under gravity. Nothing is placed if the square overlaps something.`,
      parameters: obj(xy("the block's centre"), ["x", "y"]),
    });
  }
  if (has("line")) {
    defs.push({
      name: "draw_line",
      description:
        `Draw a line with the finger through the given points (Draw Line tool), like a person drawing: the stroke follows the points in order. ` +
        `When released it becomes a solid rigid object that falls under gravity (unless it starts or ends on a rivet, which joins it there). ` +
        `At most ${r(limits.maxLineLength)} px of ink per line; the stroke stops where it would run into something solid, and must start on free space.`,
      parameters: obj({
        points: {
          type: "array",
          description: "The stroke's corner points in drawing order, as [x, y] pairs in screenshot pixels (2 to 64 points; straight segments between them).",
          items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
          minItems: 2,
          maxItems: 64,
        },
      }, ["points"]),
    });
  }
  if (has("ball")) {
    defs.push({
      name: "place_ball",
      description: "Drop an extra blue ball centred at (x, y). Blue balls can't be pushed; knock them with other things. Not allowed in red no-drop zones, too close to the goal, or overlapping anything. A blue ball reaching the goal also wins.",
      parameters: obj(xy("the ball's centre"), ["x", "y"]),
    });
  }
  if (has("tnt")) {
    defs.push({
      name: "place_tnt",
      description: `Place a bundle of TNT centred at (x, y). It explodes when something hits it (at ${Math.trunc(limits.tntTriggerSpeed)}+ points/s) or when a clock or another blast sets it off, throwing things within about ${r(limits.tntRadius)} px.`,
      parameters: obj(xy("the TNT's centre"), ["x", "y"]),
    });
  }
  if (has("rocket")) {
    defs.push({
      name: "place_rocket",
      description:
        `Place a rocket centred at (x, y), then turn it by its handle to point at \`angle\` (turns in 5° steps; it can't turn into anything). ` +
        `It fires when something touches it (or a clock sets it off), flies straight, smashes glass and bricks, and explodes when it hits something solid.`,
      parameters: obj({
        ...xy("the rocket's centre"),
        angle: { type: "number", description: "Direction the nose points, degrees counter-clockwise from right as seen on screen (90 = up)." },
      }, ["x", "y", "angle"]),
    });
  }
  if (has("rivet")) {
    defs.push({
      name: "place_rivet",
      description: "Put a rivet at (x, y): on the nearest drawn line (snapping to its end when close), or on free space. Then draw lines starting (or ending) on the rivet: they stay joined there but turn freely around it.",
      parameters: obj(xy("the rivet"), ["x", "y"]),
    });
  }
  if (has("clock")) {
    defs.push({
      name: "place_clock",
      description: `Place a clock centred at (x, y). After ${Math.trunc(limits.clockSeconds)} s it sets off every TNT and rocket within ${r(limits.clockRadius)} px, then disappears.`,
      parameters: obj(xy("the clock"), ["x", "y"]),
    });
  }
  if ((limits.lineRedraws ?? 0) > 0 && has("line")) {
    defs.push({
      name: "undo_last_line",
      description: "Press the 'Redraw line' button: take back the line just drawn. The world is rewound to just before it was drawn and the line is returned to the toolbar. Limited uses per attempt; not possible after another tool was used or for a line joined to a rivet.",
      parameters: obj({}, []),
    });
  }
  defs.push({
    name: "wait",
    description: "Do nothing and watch for some seconds (things keep moving). After every other action the environment already waits until everything has settled.",
    parameters: obj({ seconds: { type: "number", description: "0.5 to 30" } }, ["seconds"]),
  });
  if (o.allowRestart) {
    defs.push({
      name: "restart_level",
      description: "Press the restart button: start a new attempt with the level as it was and all tools back. Counts as a new attempt.",
      parameters: obj({}, []),
    });
  }
  return defs;
}

/** Function definitions in the shapes the common LLM APIs take. */
export function toAnthropicTools(defs: FunctionDef[]) {
  return defs.map((d) => ({ name: d.name, description: d.description, input_schema: d.parameters }));
}
export function toOpenAITools(defs: FunctionDef[]) {
  return defs.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: d.parameters } }));
}
