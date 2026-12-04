// Measurements of one action, for researchers: where the balls went while it ran, and how close they
// came to the goal. env.ts samples the balls at frame_fps during each action and stores the result in the
// step record (`measurements`), which the Python Session returns with every action.
import type { GameState, StateEntry } from "./state";

/** A sample of the balls during an action, in screenshot pixels; t is game seconds since the action began. */
export interface TrajectorySample {
  t: number;
  balls: { kind: string; id?: number; center: [number, number]; velocity?: [number, number] }[];
}

/** What happened while an action ran: the balls' path, and how close they got to the goal. */
export interface Measurements {
  /** Game seconds the action took (gesture + settling). */
  duration: number;
  /** The balls sampled at `frame_fps` (default 15 per game second). */
  trajectory: TrajectorySample[];
  /** Closest any ball came to the goal's edge during the action (px; <= 0 means inside). */
  min_goal_distance: number | null;
  /** The same, at the end of the action. */
  final_goal_distance: number | null;
  /** Total distance the balls travelled (px). */
  ball_travel: number;
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** The balls now, as one trajectory sample (t = game seconds since the action began). */
export function sampleBalls(state: GameState, t: number): TrajectorySample {
  const balls = state.balls.map((b) => ({
    kind: b.kind, ...(b.id !== undefined ? { id: b.id } : {}), center: b.center as [number, number], ...(b.velocity ? { velocity: b.velocity } : {}),
  }));
  return { t: round3(t), balls };
}

/** Summarizes an action's samples: closest and final distance to the goal's edge, and how far the balls went. */
export function measureAction(samples: TrajectorySample[], goal: StateEntry, duration: number): Measurements {
  const gc = goal.center!, gr = goal.radius ?? 0;
  const dist = (s: TrajectorySample) =>
    s.balls.length ? Math.min(...s.balls.map((b) => Math.round(Math.hypot(b.center[0] - gc[0], b.center[1] - gc[1]) - gr))) : null;
  const ds = samples.map(dist).filter((d): d is number => d !== null);
  let travel = 0;
  for (let i = 1; i < samples.length; i++) {
    for (const b of samples[i].balls) {
      const prev = samples[i - 1].balls.find((p) => p.kind === b.kind && p.id === b.id);
      if (prev) travel += Math.hypot(b.center[0] - prev.center[0], b.center[1] - prev.center[1]);
    }
  }
  return {
    duration: round3(duration), trajectory: samples,
    min_goal_distance: ds.length ? Math.min(...ds) : null, final_goal_distance: samples.length ? dist(samples[samples.length - 1]) : null,
    ball_travel: Math.round(travel),
  };
}
