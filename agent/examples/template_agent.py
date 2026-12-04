#!/usr/bin/env python3
"""A template for your own agent: copy this file and replace `decide()`.

    # start a new session on a level
    python agent/examples/template_agent.py --level bundled:tut-01 --no-humanize
    # or start a session in the UI ("Start (play by hand)"), copy its id, and join it
    python agent/examples/template_agent.py --session 20261204-101500-tut-01-ab12

The example policy is deliberately simple and needs no model: it reads the object positions, pushes
the red ball towards the goal, and corrects its aim from the measured trajectory of the previous try.
It shows every query and action the interface offers.
"""

from __future__ import annotations

import argparse
import math
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rollcraft import ActionResult, Session  # noqa: E402


class MyAgent:
    """The agent interface (also used by evaluate.py): reset() at the start of an episode, decide() for the
    next action, observe() with its result."""

    def __init__(self):
        self.reset(None)

    def reset(self, s: Session | None) -> None:
        self.angle_offset = 35.0     # aim this many degrees above the straight line to the goal
        self.strength = 0.6
        self.last: ActionResult | None = None

    def observe(self, result: ActionResult) -> None:
        self.last = result

    def decide(self, s: Session) -> tuple[str, dict, str]:
        """Returns (function name, arguments, reason). Replace this with your agent (a VLM, a planner, ...)."""
        # 1. Query. Use whatever your agent is allowed to see:
        _png = s.screenshot()              # what a player sees (PNG bytes): give this to a VLM (unused by this policy)
        world = s.state()                  # privileged: exact positions (leave out for pure-vision agents)
        tools = s.inventory                # tools left, e.g. {"push": 1, "draw_line": 2}

        if s.status == "attempt_lost":
            return "restart_level", {}, "attempt lost, try again"

        # 2. Learn from the last action's measurements (trajectory, closest approach to the goal).
        if self.last and self.last.measurements:
            m = self.last.measurements
            traj = m.get("trajectory", [])
            if traj and traj[-1]["balls"]:
                end = traj[-1]["balls"][0]["center"]
                goal = world["goal"]["center"]
                # Landed short (left of goal when aiming right, etc.): push harder; overshot: softer.
                short = (end[0] - goal[0]) * (1 if goal[0] > end[0] else -1) > 0
                self.strength = min(1.0, max(0.1, self.strength + (0.15 if short else -0.1)))

        # 3. Decide.
        if tools.get("push", 0) > 0 and world["balls"]:
            ball = next((b for b in world["balls"] if "red" in b["kind"]), world["balls"][0])
            (bx, by), (gx, gy) = ball["center"], world["goal"]["center"]
            straight = math.degrees(math.atan2(by - gy, gx - bx))   # screen y is down, angles count upwards
            angle = straight + (self.angle_offset if gx >= bx else -self.angle_offset)
            return "push", {"angle": round(angle, 1), "strength": round(self.strength, 2)}, \
                f"ball at {ball['center']}, goal at {world['goal']['center']}: push at {angle:.0f}° ({self.strength:.2f})"
        if tools.get("draw_line", 0) > 0 and world["balls"]:
            # A ramp from just below the ball towards the goal, as key points.
            (bx, by), (gx, gy) = world["balls"][0]["center"], world["goal"]["center"]
            pts = [[bx - 40, by + 30], [(bx + gx) / 2, by + 60], [gx, gy + 80]]
            return "draw_line", {"points": pts}, "ramp towards the goal"
        return "wait", {"seconds": 2}, "nothing useful to do"


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--level", default="bundled:tut-01")
    p.add_argument("--session", help="join a live session (e.g. started in the UI) instead of starting one")
    p.add_argument("--server", default="http://127.0.0.1:8765")
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--no-humanize", action="store_true", help="exact gestures")
    p.add_argument("--max-steps", type=int, default=15)
    p.add_argument("--save", help="folder for each action's screenshot and video")
    p.add_argument("--watch", action="store_true", help="open the live UI first and slow down so you can follow")
    a = p.parse_args()

    if a.session:
        s = Session.attach(a.session, server=a.server, agent_name="template")
    else:
        s = Session.start(a.level, server=a.server, agent_name="template", seed=a.seed,
                          humanize=not a.no_humanize, max_steps=a.max_steps)
    print(f"{s}\nwatch: {s.url}")
    if a.watch:
        s.open_ui()          # opens the browser, waits until the page is connected
        s.step_delay = 1.5   # pause after each action so you can look at the result

    agent = MyAgent()
    agent.reset(s)
    while not s.done:
        name, args, reason = agent.decide(s)
        s.say(reason)                                   # live in the UI's agent panel
        if name == "draw_line":
            s.show(points=args["points"], label="proposed line")      # the plan, drawn over the live view
        elif name == "push":
            b = next((b for b in s.state()["balls"] if "red" in b["kind"]), None)
            if b:
                rad = math.radians(args["angle"])
                tip = (b["center"][0] + 150 * args["strength"] * math.cos(rad), b["center"][1] - 150 * args["strength"] * math.sin(rad))
                s.show(arrow=(b["center"], tip), label=f"push {args['angle']:.0f}°")
        if a.watch:
            time.sleep(1.0)                             # time to see the plan before it is executed
        r = s.act(name, reason, **args)
        agent.observe(r)
        m = r.measurements
        print(f"step {r.step}: {name}{args} -> {'ok' if r.ok else 'FAILED'}: {r.message} [{r.status}]"
              f"  closest to goal {m.get('min_goal_distance')} px, {len(m.get('trajectory', []))} samples")
        if a.save:
            out = Path(a.save)
            out.mkdir(parents=True, exist_ok=True)
            s.save_screenshot(out / f"s{r.step:03d}.png")
            s.save_video(out / f"s{r.step:03d}.mp4")
    print(f"done: {'WON' if s.won else s.status} after {s.step_count} steps")
    return 0


if __name__ == "__main__":
    sys.exit(main())
