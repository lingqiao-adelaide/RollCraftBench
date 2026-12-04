"""Session: the research interface for writing your own agent (query, decide, act, watch).

The workflow: start (or join) a session, query what you need, decide, act, repeat.

    from rollcraft import Session

    s = Session.start("bundled:tut-02", seed=1)        # or Session.attach("<session id from the UI>")
    while not s.done:
        img   = s.screenshot()                         # PNG bytes of what a player sees
        objs  = s.state()                              # where everything is (goal, balls, objects)
        ...                                            # your agent decides
        r = s.push(angle=30, strength=0.6, reason="aim at the ramp")
        r.ok, r.message, r.status                      # what the game said
        s.frames()                                     # the video of that action (JPEG frames)
        s.measurements()                               # ball trajectory, closest approach to the goal
    print(s.won)

Coordinates are screenshot pixels of the level area: origin top-left, x right, y down (s.size gives the
area). Angles are degrees counter-clockwise from pointing right as seen on screen (90 = up).
Every action is performed as a real touch gesture (with human-like imprecision unless humanize=False),
recorded in runs/<session>/ and visible live in the UI at http://127.0.0.1:8765/?run=<session id>.

Standard library only. `screenshot_array()` and `frames_array()` need Pillow and NumPy.
"""

from __future__ import annotations

import base64
import io
import shutil
import subprocess
import time
import urllib.request
import webbrowser
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

from .client import EnvError, RollcraftEnv, parse_level

__all__ = ["Session", "ActionResult", "EnvError", "levels"]

Point = Sequence[float]


@dataclass
class ActionResult:
    """What one action did."""

    ok: bool                 # the game accepted the operation (a spot taken, a blocked stroke, ... -> False)
    message: str             # the game's description of what happened
    status: str              # playing | attempt_lost | won | lost | out_of_steps
    step: int                # step number (screenshot img/sNNN.png, frames frames/sNNN/)
    measurements: dict[str, Any] = field(default_factory=dict)  # duration, trajectory, min/final goal distance, ball travel
    gesture: dict[str, Any] | None = None   # the touch events actually performed (after humanization)

    def __bool__(self) -> bool:
        return self.ok


def levels(source: str = "bundled", server: str = "http://127.0.0.1:8765") -> list[dict[str, Any]]:
    """The levels available: source "bundled" (tutorial) or "official" (from the level server)."""
    return RollcraftEnv(server).levels(source)


class Session:
    """One play session. Create it with Session.start(...) or Session.attach(...)."""

    def __init__(self, env: RollcraftEnv, obs: dict[str, Any]):
        self.env = env
        self._obs = obs
        self._marks: list[dict[str, Any]] = []
        # Seconds to pause after each action, so a person watching the UI can follow (0 = full speed).
        self.step_delay = 0.0

    # ---------------------------------------------------------------- starting

    @classmethod
    def start(cls, level: str | dict[str, str], server: str = "http://127.0.0.1:8765", agent_name: str = "custom",
              open_ui: bool = False, **config: Any) -> "Session":
        """Starts a new session on a level ("bundled:tut-02", "official:<ID>", "file:my.json").

        Any environment setting can be passed: seed=1, humanize=False (exact gestures), max_steps=20,
        max_attempts=3, obs_width=1024, grid="lines", settle="tools", record_frames=True, frame_fps=15, ...
        `humanize` may be a bool or a dict of the gesture-noise parameters.
        open_ui=True opens the session in the browser and waits for it to connect (see open_ui()).
        """
        if isinstance(config.get("humanize"), bool):
            config["humanize"] = {"enabled": config["humanize"]}
        env = RollcraftEnv(server)
        obs = env.reset(parse_level(level), config=config, agent={"backend": agent_name})
        s = cls(env, obs)
        if open_ui:
            s.open_ui()
        return s

    @classmethod
    def attach(cls, session_id: str, server: str = "http://127.0.0.1:8765", agent_name: str = "custom") -> "Session":
        """Joins a live session, e.g. one started in the UI with "Start (play by hand)"."""
        env = RollcraftEnv(server)
        obs = env.attach(session_id)
        env.set_agent_info({"backend": agent_name})
        return cls(env, obs)

    @property
    def id(self) -> str:
        return str(self.env.session_id)

    @property
    def url(self) -> str:
        """Where to watch this session in the UI."""
        return f"{self.env.server}/?run={self.id}"

    def close(self) -> None:
        """Ends the session (the record stays in runs/)."""
        self.env.close()

    # ---------------------------------------------------------------- querying

    def observe(self) -> dict[str, Any]:
        """Refreshes and returns the full observation (image base64, text, status, inventory, ...)."""
        self._obs = self.env.observe()
        return self._obs

    def screenshot(self) -> bytes:
        """The current screenshot (PNG bytes): the level, coordinate ticks and the toolbar strip below."""
        return base64.b64decode(self._obs["image"])

    def save_screenshot(self, path: str | Path) -> Path:
        p = Path(path)
        p.write_bytes(self.screenshot())
        return p

    def screenshot_array(self):
        """The screenshot as an H x W x 3 uint8 NumPy array (needs Pillow and NumPy)."""
        import numpy as np
        from PIL import Image

        return np.asarray(Image.open(io.BytesIO(self.screenshot())).convert("RGB"))

    @property
    def text(self) -> str:
        """The text a player could read: the last result, tools left, attempt, status."""
        return self._obs["text"]

    @property
    def size(self) -> tuple[int, int]:
        """(width, height) of the level area in pixels; the toolbar strip is below it."""
        return self._obs["image_width"], self._obs["level_height"]

    @property
    def status(self) -> str:
        return self._obs["status"]

    @property
    def done(self) -> bool:
        return bool(self._obs["done"])

    @property
    def won(self) -> bool:
        return bool(self._obs["won"])

    @property
    def attempt(self) -> int:
        return self._obs["attempt"]

    @property
    def step_count(self) -> int:
        return self._obs["step"]

    @property
    def inventory(self) -> dict[str, int]:
        """Tools left, by function name, e.g. {"push": 1, "draw_line": 2}."""
        return dict(self._obs["inventory"])

    @property
    def functions(self) -> list[dict[str, Any]]:
        """The actions this level allows, as JSON-schema function definitions (for LLM tool calling)."""
        return self.env.functions

    def state(self) -> dict[str, Any]:
        """Where everything is now, in screenshot pixels: goal, balls (center, radius, velocity), level
        objects (type, box, angle, properties), placed items, no-drop zones. Privileged information: a
        pure-vision agent should not use it."""
        return self.env._request("GET", f"/api/sessions/{self.id}/state")

    def step_record(self, step: int = -1) -> dict[str, Any]:
        """A step's full record: the call, result, gesture, the game's recorded move, measurements,
        and URLs of its screenshot and frames. step=-1 is the last one."""
        return self.env._request("GET", f"/api/sessions/{self.id}/steps/{step}")

    def measurements(self, step: int = -1) -> dict[str, Any]:
        """What happened during an action: duration (game s), trajectory (ball positions/velocities at
        frame_fps), min_goal_distance and final_goal_distance (px from the goal's edge; <= 0 is inside),
        ball_travel (px)."""
        return self.step_record(step).get("measurements") or {}

    def trajectory(self, step: int = -1) -> list[dict[str, Any]]:
        """The balls during an action: [{"t": seconds, "balls": [{"kind", "center": [x, y], "velocity"}]}]."""
        return self.measurements(step).get("trajectory", [])

    def frames(self, step: int = -1) -> list[bytes]:
        """The video of an action: JPEG frames at frame_fps (default 15 per game second, 512 px wide)."""
        urls = self.step_record(step).get("frame_urls", [])
        out = []
        for u in urls:
            with urllib.request.urlopen(self.env.server + u, timeout=60) as r:
                out.append(r.read())
        return out

    def frames_array(self, step: int = -1):
        """The frames as a T x H x W x 3 uint8 NumPy array (needs Pillow and NumPy)."""
        import numpy as np
        from PIL import Image

        return np.stack([np.asarray(Image.open(io.BytesIO(f)).convert("RGB")) for f in self.frames(step)])

    def save_video(self, path: str | Path, step: int = -1) -> Path:
        """Saves an action's video. `.mp4` needs ffmpeg; any other path is a folder of JPEG frames."""
        p = Path(path)
        frames = self.frames(step)
        fps = self.env.config.get("frame_fps", 15)
        if p.suffix == ".mp4" and shutil.which("ffmpeg"):
            p.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", str(fps), "-i", "-",
                            "-pix_fmt", "yuv420p", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", str(p)],
                           input=b"".join(frames), check=True)
            return p
        d = p.with_suffix("") if p.suffix else p
        d.mkdir(parents=True, exist_ok=True)
        for i, f in enumerate(frames):
            (d / f"{i:04d}.jpg").write_bytes(f)
        return d

    def history(self) -> list[dict[str, Any]]:
        """Every step so far (without images): call, ok, message, status, measurements."""
        return self.env.record().get("step_records", [])

    # ---------------------------------------------------------------- acting

    def act(self, name: str, reason: str = "", meta: dict[str, Any] | None = None, **arguments: Any) -> ActionResult:
        """Performs any action by name, e.g. act("place_block", x=300, y=200). `reason` (and `meta`) are stored
        with the step and shown in the UI."""
        m = dict(meta or {})
        if reason:
            m["reasoning"] = reason
        if self._marks:
            m["marks"] = self._marks        # kept with the step: the UI draws them over "what the agent saw"
            self._marks = []
        obs = self.env.step(name, arguments, meta=m)
        self._obs = obs
        rec: dict[str, Any] = {}
        try:
            rec = self.step_record(-1)
        except EnvError:
            pass
        if self.step_delay > 0:
            time.sleep(self.step_delay)
        return ActionResult(ok=obs["ok"], message=obs["message"], status=obs["status"], step=obs["step"],
                            measurements=rec.get("measurements") or {}, gesture=rec.get("gesture"))

    def push(self, angle: float, strength: float, ball: Point | None = None, reason: str = "") -> ActionResult:
        """Push the red ball: angle in degrees (0 right, 90 up), strength 0.06..1. `ball` = (x, y) picks one of several."""
        args: dict[str, Any] = {"angle": angle, "strength": strength}
        if ball is not None:
            args["ball_x"], args["ball_y"] = ball[0], ball[1]
        return self.act("push", reason, **args)

    def draw_line(self, points: Sequence[Point], reason: str = "") -> ActionResult:
        """Draw one stroke through 2..64 key points [(x, y), ...]; it becomes a rigid body when released."""
        return self.act("draw_line", reason, points=[[float(x), float(y)] for x, y in points])

    def place_block(self, x: float, y: float, reason: str = "") -> ActionResult:
        return self.act("place_block", reason, x=x, y=y)

    def place_ball(self, x: float, y: float, reason: str = "") -> ActionResult:
        return self.act("place_ball", reason, x=x, y=y)

    def place_tnt(self, x: float, y: float, reason: str = "") -> ActionResult:
        return self.act("place_tnt", reason, x=x, y=y)

    def place_rivet(self, x: float, y: float, reason: str = "") -> ActionResult:
        return self.act("place_rivet", reason, x=x, y=y)

    def place_clock(self, x: float, y: float, reason: str = "") -> ActionResult:
        return self.act("place_clock", reason, x=x, y=y)

    def place_rocket(self, x: float, y: float, angle: float, reason: str = "") -> ActionResult:
        return self.act("place_rocket", reason, x=x, y=y, angle=angle)

    def undo_line(self, reason: str = "") -> ActionResult:
        """Take back the last line (the Redraw button; limited per attempt)."""
        return self.act("undo_last_line", reason)

    def wait(self, seconds: float = 2, reason: str = "") -> ActionResult:
        return self.act("wait", reason, seconds=seconds)

    def restart(self, reason: str = "") -> ActionResult:
        """Start a new attempt (while attempts remain)."""
        return self.act("restart_level", reason)

    # ---------------------------------------------------------------- watching in the UI

    def open_ui(self, wait: bool = True, timeout: float = 30) -> bool:
        """Opens this session's live view in the browser. With wait=True, returns once the page is connected,
        so the first action is already shown (and played at real speed while someone watches)."""
        webbrowser.open(self.url)
        return self.wait_for_viewer(timeout) if wait else True

    def wait_for_viewer(self, timeout: float = 60) -> bool:
        """Blocks until someone watches this session in the UI (or `timeout` s). True if someone is."""
        end = time.time() + timeout
        while time.time() < end:
            if self.viewers > 0:
                return True
            time.sleep(0.5)
        return False

    @property
    def viewers(self) -> int:
        """How many UI pages are watching this session live."""
        return int(self.env._request("GET", f"/api/sessions/{self.id}/live")["viewers"])

    def set_realtime(self, on: bool = True) -> None:
        """Physics at real speed even when nobody watches (on), or only while watched (off, the default)."""
        self.env._request("POST", f"/api/sessions/{self.id}/settings", {"realtime": bool(on)})

    def display(self, height: int = 900):
        """In Jupyter: the live UI embedded in the notebook."""
        from IPython.display import IFrame

        return IFrame(self.url, width="100%", height=height)

    def say(self, text: str, state: str = "thinking") -> None:
        """Shows your agent's current thoughts in the UI's agent panel (live)."""
        self.env.status(state, text)

    def show(self, points: Sequence[Point] | None = None, arrow: tuple[Point, Point] | None = None,
             circle: tuple[Point, float] | None = None, box: Sequence[float] | None = None, label: str = "",
             color: str = "", connect: bool = True, numbered: bool = True, add: bool = False) -> None:
        """Draws your agent's plan over the live view, e.g. the key points of a line it proposes, before acting.

            s.show(points=[(400, 620), (560, 610), (830, 590)], label="proposed ramp")
            s.show(arrow=((285, 608), (400, 500)), label="push direction", color="red", add=True)
            s.show(circle=((885, 573), 60), label="target", add=True)
            s.show(box=(300, 500, 500, 700), label="looks unstable", add=True)

        Coordinates are screenshot pixels. add=True keeps the shapes shown so far (otherwise they are
        replaced). The shapes stay until the next action, are saved with that action, and are drawn on its
        "what the agent saw" picture when you look at the run later."""
        m: dict[str, Any] = {"label": label} if label else {}
        if color:
            m["color"] = color
        shapes: list[dict[str, Any]] = []
        if points is not None:
            shapes.append({**m, "type": "points", "points": [[float(x), float(y)] for x, y in points], "connect": connect, "numbered": numbered})
        if arrow is not None:
            shapes.append({**m, "type": "arrow", "from": [float(arrow[0][0]), float(arrow[0][1])], "to": [float(arrow[1][0]), float(arrow[1][1])]})
        if circle is not None:
            shapes.append({**m, "type": "circle", "center": [float(circle[0][0]), float(circle[0][1])], "radius": float(circle[1])})
        if box is not None:
            shapes.append({**m, "type": "box", "box": [float(v) for v in box]})
        if not shapes and label:
            shapes.append({**m, "type": "label", "at": [12, 80]})
        self._marks = (self._marks if add else []) + shapes
        self.env._request("POST", f"/api/sessions/{self.id}/marks", {"marks": self._marks})

    def clear_marks(self) -> None:
        """Removes the shapes drawn with show()."""
        self._marks = []
        self.env._request("POST", f"/api/sessions/{self.id}/marks", {"marks": []})

    def __repr__(self) -> str:
        return f"Session({self.id}, status={self.status}, step={self.step_count}, attempt={self.attempt}, tools={self.inventory})"
