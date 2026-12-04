#!/usr/bin/env python3
"""Evaluates your own agent over levels × seeds and writes a results file that summarize.py reads.

    python agent/examples/evaluate.py --agent template_agent:MyAgent --levels bundled:all --seeds 1 2 3 \\
        --out results/template.jsonl
    python agent/summarize.py results/*.jsonl --levels

--agent is "module:Class" (modules are looked up in agent/examples/ and agent/), or "module:function" for a
factory that returns the agent. The agent follows the same interface as the examples:

    agent.reset(session)                  # optional: a new episode begins
    agent.decide(session) -> (function name, arguments dict, reason text)
    agent.observe(action_result)          # optional: the result of that action

Every episode is a normal session: watch it live in the UI, and inspect it later at /?run=<session id>.
"""

from __future__ import annotations

import argparse
import importlib
import json
import sys
import time
import traceback
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]

from rollcraft import RollcraftEnv, Session  # noqa: E402


def load_agent(spec: str) -> Any:
    module, _, name = spec.partition(":")
    obj = getattr(importlib.import_module(module), name or "Agent")
    return obj()


def expand_levels(server: str, specs: list[str]) -> list[str]:
    out: list[str] = []
    for s in specs:
        source, _, ident = s.partition(":")
        if ident == "all":
            out += [f"{l['source']}:{l['id']}" for l in RollcraftEnv(server).levels(source) if l["source"] == source]
        else:
            out.append(s)
    return out


def run_episode(agent: Any, level: str, seed: int, server: str, config: dict[str, Any], name: str) -> dict[str, Any]:
    s = Session.start(level, server=server, agent_name=name, seed=seed, **config)
    if hasattr(agent, "reset"):
        agent.reset(s)
    stop_reason = ""
    t0 = time.time()
    try:
        while not s.done:
            fn, args, reason = agent.decide(s)
            r = s.act(fn, reason, **args)
            if hasattr(agent, "observe"):
                agent.observe(r)
    except Exception as e:  # an agent crash ends the episode but not the evaluation
        stop_reason = f"agent error: {e.__class__.__name__}: {e}"
        traceback.print_exc()
    row = {
        "level": level, "seed": seed, "backend": "custom", "model": name, "session": s.id,
        "status": s.status, "won": s.won, "steps": s.step_count, "attempt": s.attempt,
        "stop_reason": stop_reason or s.status, "wall_s": round(time.time() - t0, 1),
    }
    usage = getattr(agent, "usage", None)
    if isinstance(usage, dict):
        row["tokens"] = dict(usage)
    s.close()
    return row


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--agent", default="template_agent:MyAgent", help='"module:Class" or "module:factory"')
    p.add_argument("--name", help="the condition's name in the results (default: the agent spec)")
    p.add_argument("--levels", nargs="+", default=["bundled:all"], help="level refs, or source:all")
    p.add_argument("--seeds", nargs="+", type=int, default=[1, 2, 3])
    p.add_argument("--config", default="{}", help='environment settings as JSON, e.g. \'{"max_steps": 20, "humanize": {"enabled": false}}\'')
    p.add_argument("--server", default="http://127.0.0.1:8765")
    p.add_argument("--out", default=f"results/custom-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
    a = p.parse_args()

    config = json.loads(a.config)
    name = a.name or a.agent
    levels = expand_levels(a.server, a.levels)
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    print(f"{len(levels)} levels × {len(a.seeds)} seeds -> {out}")
    won = 0
    for i, level in enumerate(levels):
        for seed in a.seeds:
            row = run_episode(load_agent(a.agent), level, seed, a.server, config, name)  # a fresh agent per episode
            with out.open("a") as f:
                f.write(json.dumps(row) + "\n")
            won += row["won"]
            print(f"[{i + 1}/{len(levels)}] {level} seed {seed}: {'WON' if row['won'] else row['stop_reason']} in {row['steps']} steps")
    print(f"finished: {won} won. Summarize with: python agent/summarize.py {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
