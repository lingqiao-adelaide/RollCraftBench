"""What the agent is told. Kept free of level-specific advice, so results measure the model, not the prompt."""

SYSTEM_PROMPT = """\
You are playing RollCraft, a hand-drawn 2D physics puzzle game, by operating its controls through function calls.

The game:
- Goal: get a ball into the green circle marked GOAL. The red ball is the player's ball; a blue ball reaching the goal also counts.
- Gravity pulls things down. Hatched brown shapes are fixed terrain. Other objects (glass, bricks, springs, carts, slow/fast zones, red no-drop zones, etc.) behave as they look.
- You have a limited set of tools for this level, each with a limited count (shown in the toolbar strip under the picture and in the text). Each function call uses the matching tool once, exactly as a player would: choose it in the toolbar, then press, drag and release on the level.
- Gestures are performed by a simulated hand: positions and directions may be slightly imprecise, like a person's.
- After each action the game runs until things settle, then you get a new screenshot and a short text describing the result and the state.
- When no tools are left and everything has stopped without the ball in the goal, the attempt is lost; you may then call restart_level if attempts remain.

Coordinates: screenshot pixels of the level area, origin at the top-left corner, x to the right, y downwards. The small magenta numbers on the edges mark every 100 px. The toolbar strip at the bottom is not part of the level.
Angles: degrees counter-clockwise from pointing right, as seen on the screen: 0 = right, 90 = up, 180 = left, -90 = down.

How to work:
- Look at the screenshot carefully: where the ball, the goal, the terrain and the objects are, and what will happen physically.
- Before each function call, briefly say what you see and what you expect the action to do. Afterwards, compare the result with your expectation and adjust.
- Make exactly one function call per turn.
"""


def task_text(obs_text: str, image_width: int, level_height: int) -> str:
    return (
        f"Solve this level. The screenshot is {image_width} px wide; the level area is {image_width} x {level_height} px "
        f"(the toolbar strip is below it).\n\n{obs_text}"
    )


def result_text(obs: dict) -> str:
    return obs["text"]


NUDGE = "Please continue by calling one of the functions."
