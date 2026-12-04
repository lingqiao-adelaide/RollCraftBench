#!/usr/bin/env python3
"""Runs a VLM agent on one RollCraft level through the environment server.

Examples:
    # Claude on a bundled level (needs ANTHROPIC_API_KEY or an `ant auth login` profile)
    python agent/run_agent.py --level bundled:tut-03

    # An official level from the level server, exact gestures, objects listed as text too
    python agent/run_agent.py --level official:CH1YDV6SDS --config '{"humanize": {"enabled": false}, "include_state": true}'

    # DeepSeek (key in deepseek_key.txt or DEEPSEEK_API_KEY); deepseek-flash sees images
    python agent/run_agent.py --level bundled:tut-04 --backend deepseek

    # An open VLM served by vLLM
    python agent/run_agent.py --level bundled:tut-02 --backend openai --model Qwen/Qwen2.5-VL-72B-Instruct --base-url http://localhost:8000/v1

    # Claude through Claude Code (your `claude` login, no API key); Haiku, effort low, $0.50 cap by default
    python agent/run_agent.py --level bundled:tut-02 --backend claude-code --config '{"max_steps": 15}'

    # Random baseline (no model)
    python agent/run_agent.py --level bundled:tut-01 --backend random

    # Play a session started in the UI (Start session), continuing from where it stands
    python agent/run_agent.py --session 20261127-120000-tut-03-ab12 --backend claude-code

The episode loop itself is rollcraft/runner.py; the model backends are in rollcraft/backends/.
The run (every step, screenshot and gesture) is recorded by the server in runs/<session>/ and shown in the UI.
This script also writes the model conversation (without images) to runs/<session>/agent_transcript.jsonl
when it runs on the same machine as the server.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from rollcraft import EnvError, RollcraftEnv, parse_level  # noqa: E402
from rollcraft.backends import BACKENDS  # noqa: E402
from rollcraft.runner import log, run_episode, transcript_path  # noqa: E402


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--server", default=os.environ.get("ROLLCRAFT_ENV", "http://127.0.0.1:8765"))
    p.add_argument("--level", help="source:id, e.g. bundled:tut-03, official:CH1YDV6SDS, cloud:CH1YD-V6SDS, file:my.json")
    p.add_argument("--session", help="attach to an existing live session instead of starting one")
    p.add_argument("--config", default="{}", help="environment settings as JSON (see env/src/env.ts EnvConfig)")
    p.add_argument("--state", action="store_true", help="also give the agent object positions as text (include_state)")
    p.add_argument("--backend", default="anthropic", choices=BACKENDS)
    p.add_argument("--model")
    p.add_argument("--effort", help="Claude effort: low|medium|high|xhigh|max ('' to omit; default high, claude-code: low)")
    p.add_argument("--budget-usd", type=float, help="claude-code: stop the episode at this summed cost (default 0.5)")
    p.add_argument("--history", type=int, help="claude-code: past actions kept in the prompt as text (default 8)")
    p.add_argument("--no-thinking", action="store_true", help="omit the thinking parameter (for models without adaptive thinking)")
    p.add_argument("--no-fallbacks", action="store_true", help="Claude: no server-side refusal fallback to another model")
    p.add_argument("--base-url", help="OpenAI-compatible endpoint, e.g. http://localhost:8000/v1")
    p.add_argument("--api-key-file", help="read the API key from this file (deepseek: defaults to deepseek_key.txt)")
    p.add_argument("--no-images", action="store_true", help="text-only model: don't send screenshots (use with --state)")
    p.add_argument("--keep-images", type=int, default=0, help="OpenAI-compatible: keep only the last N screenshots in context (0 = all)")
    p.add_argument("--max-tokens", type=int)
    p.add_argument("--seed", type=int, default=0, help="random backend seed")
    p.add_argument("--agent-json", help="all agent settings as JSON; overrides the flags above")
    args = p.parse_args()

    agent_cfg: dict[str, Any] = {
        "backend": args.backend,
        "model": args.model,
        "effort": args.effort,  # None: the backend's default (high; claude-code: low)
        "budget_usd": args.budget_usd,
        "history": args.history,
        "thinking": not args.no_thinking,
        "fallbacks": not args.no_fallbacks,
        "base_url": args.base_url,
        "keep_images": args.keep_images,
        "api_key_file": args.api_key_file,
        "images": not args.no_images,
        "seed": args.seed,
    }
    if args.max_tokens:
        agent_cfg["max_tokens"] = args.max_tokens
    if args.agent_json:
        agent_cfg.update({k: v for k, v in json.loads(args.agent_json).items() if v is not None})
    agent_cfg = {k: v for k, v in agent_cfg.items() if v is not None}
    if agent_cfg["backend"] == "openai":
        agent_cfg.setdefault("api_key", os.environ.get("OPENAI_API_KEY"))

    env = RollcraftEnv(args.server)
    public_cfg = {k: v for k, v in agent_cfg.items() if k != "api_key"}
    try:
        if args.session:
            obs = env.attach(args.session)
            env.set_agent_info(public_cfg)
        elif args.level:
            config = json.loads(args.config)
            if args.state:
                config["include_state"] = True
            obs = env.reset(parse_level(args.level), config=config, agent=public_cfg)
        else:
            p.error("give --level or --session")
    except EnvError as e:
        log(str(e))
        return 2
    log(f"session {env.session_id} — open the UI at {args.server} to watch")

    def on_term(*_: Any) -> None:
        log("stopped")
        sys.exit(130)

    signal.signal(signal.SIGTERM, on_term)
    summary = run_episode(env, agent_cfg, obs, transcript=transcript_path(env.session_id))
    log(f"done: {json.dumps(summary)}")
    print(json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
