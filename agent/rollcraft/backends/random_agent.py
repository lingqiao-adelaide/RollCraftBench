"""Random valid-looking calls: a lower baseline, and a pipeline test that needs no model."""

from __future__ import annotations

import random
import re
from typing import Any, Callable

from .base import Decision


class RandomBackend:
    """Random valid-looking calls: a lower baseline, and a way to test the whole pipeline without a model."""

    def __init__(self, seed: int = 0, **_: Any):
        self.rng = random.Random(seed)
        self.functions: list[dict[str, Any]] = []
        self.width = 1024
        self.height = 768
        self.last_text = ""

    def start(self, system: str, functions: list[dict[str, Any]], first_text: str, first_image: str) -> None:
        self.functions = functions
        self.last_text = first_text
        m = re.search(r"level area is (\d+) x (\d+)", first_text)
        if m:
            self.width, self.height = int(m.group(1)), int(m.group(2))

    def decide(self, on_progress: Callable[[str], None] | None = None) -> Decision:
        names = [f["name"] for f in self.functions if f["name"] not in ("wait", "restart_level", "undo_last_line")]
        if "attempt is lost" in self.last_text and any(f["name"] == "restart_level" for f in self.functions):
            return Decision("restart_level", {}, text="Attempt lost; restarting.", meta={"model": "random"})
        name = self.rng.choice(names) if names else "wait"
        x, y = self.rng.uniform(40, self.width - 40), self.rng.uniform(40, self.height - 40)
        args: dict[str, Any]
        if name == "push":
            args = {"angle": self.rng.uniform(-180, 180), "strength": self.rng.uniform(0.2, 1)}
        elif name == "draw_line":
            n = self.rng.randint(2, 4)
            args = {"points": [[round(x + self.rng.uniform(-150, 150)), round(y + self.rng.uniform(-150, 150))] for _ in range(n)]}
        elif name == "place_rocket":
            args = {"x": round(x), "y": round(y), "angle": self.rng.choice([0, 45, 90, 135, 180, -45, -90])}
        elif name == "wait":
            args = {"seconds": 2}
        else:
            args = {"x": round(x), "y": round(y)}
        return Decision(name, args, text=f"Random choice: {name}", meta={"model": "random"})

    def observe(self, result_text: str, image_b64: str, ok: bool) -> None:
        self.last_text = result_text

    def nudge(self, text: str) -> None:
        pass
