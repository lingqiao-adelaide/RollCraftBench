"""RollCraft research toolkit.

    rollcraft/
      session.py      Session: start or join a session, query, act, watch in the UI   <- write your agent with this
      client.py       RollcraftEnv: the low-level HTTP client of the environment server
      runner.py       run_episode(): the loop that lets a model backend play an episode
      prompts.py      what model agents are told (no level-specific advice)
      backends/       model backends (Claude API, Claude Code CLI, OpenAI-compatible/DeepSeek, random)

    from rollcraft import Session
    s = Session.start("bundled:tut-02", open_ui=True)
"""

from .client import EnvError, RollcraftEnv, parse_level
from .session import ActionResult, Session, levels

__all__ = ["ActionResult", "EnvError", "RollcraftEnv", "Session", "levels", "parse_level"]
