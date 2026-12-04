#!/usr/bin/env python3
"""A minimal vision-language-model agent built on Session, using OpenRouter (or any OpenAI-compatible endpoint).

    # OpenRouter (key in OPENROUTER_API_KEY or openrouter_key.txt); any model with image input and tools
    python agent/examples/vlm_agent.py --level bundled:tut-02
    python agent/examples/vlm_agent.py --level bundled:tut-02 --model anthropic/claude-haiku-5.5
    # an open VLM on your own GPU, behind vLLM
    python agent/examples/vlm_agent.py --level bundled:tut-02 --base-url http://localhost:8000/v1 --model Qwen/Qwen3-VL-30B-A3B-Instruct

Each turn is stateless and cheap: the system prompt, the level's functions as tools, a short text log of
the previous actions and their measured outcomes, and only the current screenshot. Change `decide()` to
try other designs (more history, planning, self-critique, several samples, ...).
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rollcraft import ActionResult, Session  # noqa: E402
from rollcraft.backends import OPENROUTER_DEFAULT_MODEL, OPENROUTER_URL  # noqa: E402
from rollcraft.backends.base import call_in_text, read_key  # noqa: E402
from rollcraft.prompts import SYSTEM_PROMPT  # noqa: E402


class VLMAgent:
    """reset() at the start of an episode, decide() -> (function, arguments, reason), observe() its result."""

    def __init__(self, client: Any, model: str, history: int = 8, max_tokens: int = 4096):
        self.client = client
        self.model = model
        self.history = history
        self.max_tokens = max_tokens
        self.log: list[str] = []
        self.usage = {"input": 0, "output": 0}

    def reset(self, s: Session) -> None:
        self.log = []
        self.tools = [{"type": "function", "function": {"name": f["name"], "description": f["description"], "parameters": f["parameters"]}}
                      for f in s.functions]
        self.names = {f["name"] for f in s.functions}
        w, h = s.size
        self.task = f"Solve this level. The screenshot is {w} px wide; the level area is {w} x {h} px (the toolbar strip is below it)."

    def decide(self, s: Session) -> tuple[str, dict, str]:
        text = [self.task]
        if self.log:
            text.append("Your actions so far:\n" + "\n".join(self.log[-self.history:]))
        text.append(f"Current state:\n{s.text}\n\nThe screenshot shows the current state. Call exactly one function.")
        image = "data:image/png;base64," + base64.b64encode(s.screenshot()).decode()
        resp = self.client.chat.completions.create(
            model=self.model, max_tokens=self.max_tokens, tools=self.tools, tool_choice="auto",
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": [{"type": "image_url", "image_url": {"url": image}}, {"type": "text", "text": "\n\n".join(text)}]},
            ],
        )
        if resp.usage:
            self.usage["input"] += resp.usage.prompt_tokens
            self.usage["output"] += resp.usage.completion_tokens
        msg = resp.choices[0].message
        reason = (msg.content or "").strip()
        if msg.tool_calls:
            call = msg.tool_calls[0].function
            try:
                args = json.loads(call.arguments or "{}")
            except json.JSONDecodeError:
                args = {}
            return call.name, args if isinstance(args, dict) else {}, reason
        parsed = call_in_text(reason, self.names)        # models that write the call as JSON text
        if parsed:
            return parsed[0], parsed[1], reason
        return "wait", {"seconds": 1}, reason or "(no function call)"

    def observe(self, r: ActionResult) -> None:
        m = r.measurements
        outcome = f"closest to goal {m.get('min_goal_distance')} px" if m else ""
        self.log.append(f"{len(self.log) + 1}. {'ok' if r.ok else 'FAILED'}: {r.message} [{r.status}] {outcome}".strip())


def make_client(a: argparse.Namespace) -> tuple[Any, str]:
    import openai

    if a.base_url:  # your own endpoint (vLLM, SGLang, LM Studio, ...)
        return openai.OpenAI(base_url=a.base_url, api_key=os.environ.get("OPENAI_API_KEY", "EMPTY")), a.model
    key = read_key("openrouter_key.txt", "OPENROUTER_API_KEY")
    return openai.OpenAI(base_url=OPENROUTER_URL, api_key=key), a.model or OPENROUTER_DEFAULT_MODEL


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--level", default="bundled:tut-02")
    p.add_argument("--session", help="join a live session (e.g. started in the UI)")
    p.add_argument("--server", default="http://127.0.0.1:8765")
    p.add_argument("--model", help=f"OpenRouter model id (default {OPENROUTER_DEFAULT_MODEL}), or your endpoint's model")
    p.add_argument("--base-url", help="use your own OpenAI-compatible endpoint instead of OpenRouter, e.g. http://localhost:8000/v1")
    p.add_argument("--max-steps", type=int, default=20)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--watch", action="store_true", help="open the live UI first")
    a = p.parse_args()

    client, model = make_client(a)
    agent = VLMAgent(client, model)
    if a.session:
        s = Session.attach(a.session, server=a.server, agent_name=f"vlm:{model}")
    else:
        s = Session.start(a.level, server=a.server, agent_name=f"vlm:{model}", seed=a.seed, max_steps=a.max_steps, open_ui=a.watch)
    print(f"{s}\nwatch: {s.url}")
    agent.reset(s)
    while not s.done:
        s.say(f"asking {model}…")
        name, args, reason = agent.decide(s)
        if name == "draw_line" and isinstance(args.get("points"), list):
            s.show(points=args["points"], label="proposed line")
        r = s.act(name, reason, meta={"model": model}, **args)
        agent.observe(r)
        print(f"step {r.step}: {name}({json.dumps(args)}) -> {'ok' if r.ok else 'FAILED'}: {r.message} [{r.status}]")
    print(f"done: {'WON' if s.won else s.status} after {s.step_count} steps, tokens {agent.usage}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
