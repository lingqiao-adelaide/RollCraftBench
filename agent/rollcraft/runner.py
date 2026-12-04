"""The episode loop for model agents: observation -> backend.decide() -> env.step() -> backend.observe().

Used by run_agent.py (one episode) and run_batch.py (many). Your own agents don't need it: see session.py.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from .backends import Decision, make_backend
from .client import EnvError, RollcraftEnv
from .prompts import NUDGE, SYSTEM_PROMPT, result_text, task_text

PROJECT = Path(__file__).resolve().parents[2]  # the Rollcraft_Research folder


def transcript_path(session_id: str | None) -> Path | None:
    """runs/<session>/agent_transcript.jsonl, when the server writes its runs on this machine."""
    run_dir = PROJECT / "runs" / str(session_id)
    return run_dir / "agent_transcript.jsonl" if run_dir.is_dir() else None


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def run_episode(env: RollcraftEnv, agent_cfg: dict[str, Any], obs: dict[str, Any], max_no_call: int = 3, transcript: Path | None = None) -> dict[str, Any]:
    """Plays until the episode is done (won, lost, out of steps) or the model stops. Returns a summary."""
    backend = make_backend(agent_cfg)
    backend.start(SYSTEM_PROMPT, env.functions, task_text(obs["text"], obs["image_width"], obs["level_height"]), obs["image"])
    no_call = 0
    turns = 0
    stop_reason = ""
    totals: dict[str, int] = {}
    cost = 0.0

    def write(entry: dict[str, Any]) -> None:
        if transcript:
            with transcript.open("a") as f:
                f.write(json.dumps(entry) + "\n")

    write({"type": "start", "agent": agent_cfg | {"api_key": None}, "system": SYSTEM_PROMPT, "functions": env.functions, "text": obs["text"]})
    while not obs["done"]:
        turns += 1
        env.status("thinking")
        d: Decision = backend.decide(on_progress=lambda text: env.status("thinking", text))
        for k, v in (d.meta.get("usage") or {}).items():
            totals[k] = totals.get(k, 0) + int(v or 0)
        cost = d.meta.get("spent_usd", cost)
        reasoning = "\n\n".join(x for x in (f"[thinking summary]\n{d.thinking}" if d.thinking else "", d.text) if x)
        write({"type": "turn", "turn": turns, "text": d.text, "thinking": d.thinking, "call": {"name": d.name, "arguments": d.arguments} if d.name else None, "meta": d.meta})
        if d.stop:
            stop_reason = d.stop_reason
            log(f"model stopped: {d.stop_reason}")
            break
        if not d.name:
            no_call += 1
            log(f"no function call ({no_call}/{max_no_call}): {d.text[:200]!r}")
            if no_call >= max_no_call:
                stop_reason = "no function call"
                break
            backend.nudge(NUDGE)
            continue
        no_call = 0
        log(f"{d.name}({json.dumps(d.arguments)[:300]})")
        env.status("acting", f"{reasoning}\n\n→ {d.name}({json.dumps(d.arguments)})")
        try:
            obs = env.step(d.name, d.arguments, meta={**d.meta, "reasoning": reasoning})
        except EnvError as e:
            stop_reason = f"environment error: {e}"
            log(stop_reason)
            break
        log(f"  -> {'ok' if obs['ok'] else 'FAILED'}: {obs['message']} [{obs['status']}]")
        write({"type": "result", "turn": turns, "ok": obs["ok"], "message": obs["message"], "text": obs["text"], "status": obs["status"]})
        backend.observe(result_text(obs), obs["image"], obs["ok"])

    summary = {
        "session": env.session_id,
        "status": obs["status"],
        "won": obs.get("won", False),
        "steps": obs.get("step"),
        "attempt": obs.get("attempt"),
        "turns": turns,
        "stop_reason": stop_reason or obs["status"],
        "tokens": totals,
    }
    if cost:
        summary["cost_usd"] = cost
    write({"type": "end", **summary})
    env.status("finished", f"{summary['status']} after {summary['steps']} steps ({summary['stop_reason']})")
    return summary
