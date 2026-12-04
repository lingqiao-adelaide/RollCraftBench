"""Claude through the `claude` CLI (Claude Code login, no API key): stateless, low-token turns."""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import time
from typing import Any, Callable

from .base import Decision, call_in_text, png_block


class ClaudeCodeBackend:
    """Claude through the `claude` CLI in headless mode (`claude -p`), built to keep token use low.

    Each turn is a separate, stateless CLI call with no Claude Code tools, MCP servers or settings. It sends
    the system prompt with the function list as text, a short text log of the last `history` actions and
    results, and only the *current* screenshot, so a turn costs about the same at step 1 and at step 40. The
    model answers with one JSON object {"name": ..., "arguments": {...}}. The episode stops when the summed
    `total_cost_usd` reported by the CLI reaches `budget_usd`. On a subscription that figure is the API-price
    equivalent, not a charge, but it is still a good measure of usage.
    """

    def __init__(self, model: str = "haiku", effort: str | None = "low", history: int = 8, budget_usd: float = 0.5,
                 timeout: float = 300, cli: str = "claude"):
        self.model = model
        self.effort = effort
        self.history = history
        self.budget_usd = budget_usd
        self.timeout = timeout
        self.cli = cli
        self.system = ""
        self.names: set[str] = set()
        self.task = ""
        self.log: list[str] = []
        self.image = ""
        self.last_result = ""
        self.pending: str | None = None
        self.notes: list[str] = []
        self.spent = 0.0

    def start(self, system: str, functions: list[dict[str, Any]], first_text: str, first_image: str) -> None:
        self.names = {f["name"] for f in functions}
        lines = [f"- {f['name']}({json.dumps(f['parameters'].get('properties', {}), separators=(',', ':'))}): {f['description']}"
                 for f in functions]
        self.system = (
            system.replace("through function calls", "by naming function calls")
            + "\nFunctions (name(parameters JSON schema): description):\n" + "\n".join(lines)
            + '\n\nAnswer format: one or two short sentences of reasoning, then exactly one JSON object on its own line: '
              '{"name": "<function>", "arguments": {...}}. Nothing after it.'
        )
        self.task = first_text
        self.image = first_image

    def _prompt(self) -> str:
        parts = [self.task]
        if self.log:
            parts.append("Your actions so far (oldest first" + (", earlier ones left out" if len(self.log) > self.history else "") + "):\n"
                         + "\n".join(self.log[-self.history:]))
            parts.append(f"Current state after your last action:\n{self.last_result}")
        parts += self.notes
        parts.append("The screenshot shows the current state. Your next function call?")
        return "\n\n".join(parts)

    def decide(self, on_progress: Callable[[str], None] | None = None) -> Decision:
        if self.spent >= self.budget_usd:
            return Decision(None, stop=True, stop_reason=f"budget reached (${self.spent:.3f} >= ${self.budget_usd})")
        if not shutil.which(self.cli):
            return Decision(None, stop=True, stop_reason=f"'{self.cli}' CLI not found (install Claude Code and log in)")
        cmd = [self.cli, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
               "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
               "--max-turns", "1", "--model", self.model, "--system-prompt", self.system]
        if self.effort:
            cmd += ["--effort", self.effort]
        remaining = self.budget_usd - self.spent
        cmd += ["--max-budget-usd", f"{max(remaining, 0.01):.4f}"]
        msg = {"type": "user", "message": {"role": "user", "content": [png_block(self.image), {"type": "text", "text": self._prompt()}]}}
        self.notes = []
        if on_progress:
            on_progress(f"[claude -p --model {self.model}] waiting for the answer…")
        t0 = time.time()
        try:
            out = subprocess.run(cmd, input=json.dumps(msg) + "\n", capture_output=True, text=True, timeout=self.timeout,
                                 cwd=tempfile.gettempdir())
        except subprocess.TimeoutExpired:
            return Decision(None, stop=True, stop_reason=f"claude CLI timed out after {self.timeout}s")
        result: dict[str, Any] = {}
        served_by = self.model
        for line in out.stdout.splitlines():
            try:
                o = json.loads(line)
            except json.JSONDecodeError:
                continue
            if o.get("type") == "result":
                result = o
            elif o.get("type") == "system" and o.get("subtype") == "init":
                served_by = o.get("model") or served_by
        if not result:
            return Decision(None, stop=True, stop_reason=f"claude CLI failed (exit {out.returncode}): {(out.stderr or out.stdout)[-500:]}")
        cost = float(result.get("total_cost_usd") or 0)
        self.spent += cost
        u = result.get("usage") or {}
        meta = {
            "model": self.model, "served_by": served_by, "stop_reason": result.get("subtype"),
            "latency_s": round(time.time() - t0, 2), "cost_usd": round(cost, 5), "spent_usd": round(self.spent, 5),
            "usage": {"input": u.get("input_tokens", 0), "output": u.get("output_tokens", 0),
                      "cache_read": u.get("cache_read_input_tokens", 0), "cache_write": u.get("cache_creation_input_tokens", 0)},
        }
        text = (result.get("result") or "").strip()
        if result.get("is_error"):
            return Decision(None, text=text, meta=meta, stop=True, stop_reason=f"claude CLI error: {result.get('subtype')}: {text[:300]}")
        call = call_in_text(text, self.names)
        if not call:
            return Decision(None, text=text, meta=meta)
        self.pending = f"{call[0]}({json.dumps(call[1], separators=(',', ':'))})"
        return Decision(call[0], call[1], text=text, meta=meta)

    def observe(self, result_text: str, image_b64: str, ok: bool) -> None:
        first = next((l for l in result_text.splitlines() if l.strip()), "")
        self.log.append(f"{len(self.log) + 1}. {self.pending} -> {'ok' if ok else 'FAILED'}: {first[:200]}")
        self.last_result = result_text
        self.image = image_b64
        self.pending = None

    def nudge(self, text: str) -> None:
        self.notes.append(text + ' Answer with one JSON object {"name": ..., "arguments": {...}}.')
