#!/usr/bin/env python3
"""Runs an agent over many levels (and seeds), one episode each, and writes a results table.

    python agent/run_batch.py --levels bundled:all --seeds 1 2 3 --backend anthropic --model claude-opus-5-5
    python agent/run_batch.py --levels official:all --backend random --out results/random.jsonl
    python agent/run_batch.py --levels bundled:tut-01 bundled:tut-02 --config '{"humanize": {"enabled": false}}'

Each line of the output (JSON Lines) is one episode: level, seed, model, won, steps, attempts, tokens,
and the session id, whose full record (screenshots, gestures, frames) is in runs/<session>/.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from rollcraft import EnvError, RollcraftEnv, parse_level  # noqa: E402
from rollcraft.backends import BACKENDS  # noqa: E402
from rollcraft.runner import log, run_episode, transcript_path  # noqa: E402


def expand(env: RollcraftEnv, specs: list[str]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for s in specs:
        source, _, ident = s.partition(":")
        if ident == "all":
            out += [{"source": l["source"], "id": l["id"]} for l in env.levels(source) if l["source"] == source]
        else:
            out.append(parse_level(s))
    return out


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--server", default="http://127.0.0.1:8765")
    p.add_argument("--levels", nargs="+", required=True, help="source:id or source:all (bundled, official)")
    p.add_argument("--seeds", nargs="+", type=int, default=[1], help="environment seeds (humanized gestures differ per seed)")
    p.add_argument("--config", default="{}", help="environment settings as JSON")
    p.add_argument("--agent-json", default="{}", help="agent settings as JSON")
    p.add_argument("--state", action="store_true", help="also give the agent object positions as text (include_state)")
    p.add_argument("--backend", default="anthropic", choices=BACKENDS)
    p.add_argument("--model")
    p.add_argument("--effort", help="default: the backend's (high; claude-code: low)")
    p.add_argument("--base-url")
    p.add_argument("--out", default=f"results/batch-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
    args = p.parse_args()

    agent_cfg: dict[str, Any] = {"backend": args.backend, "model": args.model, "effort": args.effort, "base_url": args.base_url}
    agent_cfg.update(json.loads(args.agent_json))
    agent_cfg = {k: v for k, v in agent_cfg.items() if v is not None}
    base_config = json.loads(args.config)
    if args.state:
        base_config["include_state"] = True

    env = RollcraftEnv(args.server)
    levels = expand(env, args.levels)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    log(f"{len(levels)} levels × {len(args.seeds)} seeds -> {out}")
    won = total = 0
    for level in levels:
        for seed in args.seeds:
            env = RollcraftEnv(args.server)
            try:
                obs = env.reset(level, config={**base_config, "seed": seed}, agent=agent_cfg)
            except EnvError as e:
                log(f"skip {level}: {e}")
                continue
            log(f"{level['source']}:{level['id']} seed {seed} -> session {env.session_id}")
            summary = run_episode(env, {**agent_cfg, "seed": seed}, obs, transcript=transcript_path(env.session_id))
            env.close()
            row = {"level": f"{level['source']}:{level['id']}", "seed": seed, "backend": agent_cfg.get("backend"), "model": agent_cfg.get("model"), **summary}
            with out.open("a") as f:
                f.write(json.dumps(row) + "\n")
            total += 1
            won += bool(summary["won"])
            log(f"  {'WON' if summary['won'] else summary['status']} in {summary['steps']} steps ({won}/{total} won so far)")
    log(f"finished: {won}/{total} won. Results: {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
