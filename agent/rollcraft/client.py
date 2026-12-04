"""Low-level HTTP client for the environment server (env/, `npm start`): one method per API route.

Researchers normally use `Session` (session.py), which is built on this. Standard library only.

    from rollcraft.client import RollcraftEnv
    env = RollcraftEnv("http://127.0.0.1:8765")
    obs = env.reset({"source": "bundled", "id": "tut-03"}, config={"humanize": {"enabled": True}})
    obs = env.step("place_block", {"x": 300, "y": 200}, meta={"reasoning": "..."})
    obs["image"]  # PNG, base64;  obs["text"], obs["done"], obs["won"]
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any


class EnvError(RuntimeError):
    pass


class RollcraftEnv:
    """One session on the environment server (a gym-like wrapper over its HTTP API)."""

    def __init__(self, server: str = "http://127.0.0.1:8765", timeout: float = 600.0):
        self.server = server.rstrip("/")
        self.timeout = timeout
        self.session_id: str | None = None
        self.functions: list[dict[str, Any]] = []
        self.config: dict[str, Any] = {}
        self.last_observation: dict[str, Any] | None = None

    # -- HTTP --------------------------------------------------------------

    def _request(self, method: str, path: str, body: Any = None) -> Any:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            f"{self.server}{path}", data=data, method=method, headers={"content-type": "application/json"}
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            try:
                message = json.loads(e.read().decode()).get("error", str(e))
            except Exception:
                message = str(e)
            raise EnvError(f"{method} {path}: {message}") from None
        except urllib.error.URLError as e:
            raise EnvError(f"Can't reach the environment server at {self.server} ({e.reason}). Start it with `npm start` in env/.") from None

    # -- Sessions ----------------------------------------------------------

    def reset(self, level: dict[str, str], config: dict[str, Any] | None = None, agent: dict[str, Any] | None = None) -> dict[str, Any]:
        """Starts a new session on `level` ({"source": "bundled"|"official"|"cloud"|"file", "id": ...})."""
        r = self._request("POST", "/api/sessions", {"level": level, "config": config or {}, "agent": agent or {}})
        self.session_id = r["session_id"]
        self.functions = r["functions"]
        self.config = r["config"]
        self.last_observation = r["observation"]
        return r["observation"]

    def attach(self, session_id: str) -> dict[str, Any]:
        """Joins a session that already exists (e.g. started from the UI)."""
        self.session_id = session_id
        record = self._request("GET", f"/api/sessions/{session_id}")
        if not record.get("live"):
            raise EnvError(f"Session {session_id} is not live any more.")
        self.config = record["config"]
        self.functions = self._request("GET", f"/api/sessions/{session_id}/functions")["functions"]
        self.last_observation = self.observe()
        return self.last_observation

    def observe(self) -> dict[str, Any]:
        return self._request("GET", f"/api/sessions/{self._sid()}/observation")

    def step(self, name: str, arguments: dict[str, Any] | None = None, meta: dict[str, Any] | None = None) -> dict[str, Any]:
        """Calls one function. Returns the observation, with `ok` and `message` (the result) added."""
        r = self._request("POST", f"/api/sessions/{self._sid()}/act", {"name": name, "arguments": arguments or {}, "meta": meta or {}})
        obs = dict(r["observation"])
        obs["ok"] = r["ok"]
        obs["message"] = r["message"]
        self.last_observation = obs
        return obs

    def status(self, state: str, text: str = "") -> None:
        """Tells the UI what the agent is doing ("thinking", "acting", "finished", …) with its text so far.
        Best effort: a failure here never stops the agent."""
        try:
            self._request("POST", f"/api/sessions/{self._sid()}/agent_status", {"state": state, "text": text})
        except EnvError:
            pass

    def set_agent_info(self, info: dict[str, Any]) -> None:
        self._request("POST", f"/api/sessions/{self._sid()}/settings", {"agent": info})

    def record(self) -> dict[str, Any]:
        """The full run record (every step, without images)."""
        return self._request("GET", f"/api/sessions/{self._sid()}")

    def close(self) -> None:
        if self.session_id:
            self._request("DELETE", f"/api/sessions/{self.session_id}")

    def _sid(self) -> str:
        if not self.session_id:
            raise EnvError("No session: call reset() or attach() first.")
        return self.session_id

    # -- Levels ------------------------------------------------------------

    def levels(self, source: str = "bundled") -> list[dict[str, Any]]:
        return self._request("GET", f"/api/levels?source={source}")["levels"]


def parse_level(level: str | dict[str, str]) -> dict[str, str]:
    """A level reference: "bundled:tut-03", "official:<ID>", "cloud:<ID>", "file:my.json", or a bare ID."""
    if isinstance(level, dict):
        return level
    source, _, ident = level.partition(":")
    if not ident:
        return {"source": "bundled", "id": level} if level.startswith("tut-") else {"source": "cloud", "id": level}
    return {"source": source, "id": ident}
