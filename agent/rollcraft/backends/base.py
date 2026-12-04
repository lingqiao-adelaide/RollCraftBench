"""What every backend shares: the Decision it returns, streamed-progress reporting, and small helpers.

A backend is any object with these four methods (see the files next to this one):

    start(system, functions, first_text, first_image)   # a new episode: prompt, function list, first screenshot
    decide(on_progress=None) -> Decision                # the next function call (or none / stop)
    observe(result_text, image_b64, ok)                 # the result of that call and the new screenshot
    nudge(text)                                         # a reminder when the model made no call
"""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

PROJECT = Path(__file__).resolve().parents[3]  # the Rollcraft_Research folder


@dataclass
class Decision:
    """The model's next move: a function call (or none), its visible text and reasoning summary, and bookkeeping."""

    name: str | None
    arguments: dict[str, Any] = field(default_factory=dict)
    text: str = ""
    thinking: str = ""
    meta: dict[str, Any] = field(default_factory=dict)
    stop: bool = False
    stop_reason: str = ""


class Progress:
    """Collects the model's streamed thinking and text and reports it (at most every `every` seconds)."""

    def __init__(self, report: Callable[[str], None] | None, every: float = 0.4):
        self.report = report
        self.every = every
        self.thinking = ""
        self.text = ""
        self.tool = ""
        self.last = 0.0

    def render(self) -> str:
        parts = []
        if self.thinking:
            parts.append(f"[thinking]\n{self.thinking}")
        if self.text:
            parts.append(self.text)
        if self.tool:
            parts.append(f"→ calling {self.tool}")
        return "\n\n".join(parts)

    def update(self, force: bool = False) -> None:
        if self.report and (force or time.time() - self.last >= self.every):
            self.last = time.time()
            self.report(self.render())


def png_block(b64: str) -> dict[str, Any]:
    return {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64}}


def call_in_text(text: str, names: set[str]) -> tuple[str, dict[str, Any]] | None:
    """A function call written as JSON {"name": ..., "arguments": {...}} in the model's text, if any."""
    for m in re.finditer(r"\{.*\}", text, re.S):
        try:
            o = json.loads(m.group(0))
        except json.JSONDecodeError:
            continue
        if isinstance(o, dict) and o.get("name") in names:
            args = o.get("arguments", o.get("parameters", {}))
            return o["name"], args if isinstance(args, dict) else {}
    return None


def read_key(path: str, env_var: str) -> str:
    """An API key from the environment, or from a file (relative paths: the project folder)."""
    if os.environ.get(env_var):
        return os.environ[env_var]
    p = Path(path)
    if not p.is_absolute():
        p = PROJECT / p
    if not p.exists():
        raise RuntimeError(f"No API key: set {env_var} or put the key in {p}")
    return p.read_text().strip()
