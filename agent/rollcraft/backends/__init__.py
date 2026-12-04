"""Model backends: each turns the conversation so far into the agent's next function call.

    anthropic     Claude via the Anthropic API              claude_api.py
    claude-code   Claude via the `claude` CLI (low cost)    claude_code.py
    openrouter    any model on OpenRouter (one API key)     openai_compat.py
    openai        any OpenAI-compatible endpoint (vLLM...)  openai_compat.py
    deepseek      DeepSeek's API (OpenAI-compatible)        openai_compat.py
    random        random calls, a baseline                  random_agent.py

Each backend module is imported only when used, so e.g. the `openai` package is optional.
"""

from __future__ import annotations

from typing import Any

from .base import Decision, read_key

BACKENDS = ("anthropic", "claude-code", "openrouter", "openai", "deepseek", "random")

OPENROUTER_URL = "https://openrouter.ai/api/v1"
OPENROUTER_DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash"  # vision + tool calls, low cost

__all__ = ["BACKENDS", "OPENROUTER_DEFAULT_MODEL", "OPENROUTER_URL", "Decision", "make_backend"]


def make_backend(cfg: dict[str, Any]):
    """Builds a backend from settings: {"backend": "anthropic" | "claude-code" | "openai" | "deepseek" | "random", "model": ..., ...}."""
    backend = cfg.get("backend", "anthropic")
    if backend == "anthropic":
        from .claude_api import AnthropicBackend

        return AnthropicBackend(
            model=cfg.get("model") or "claude-opus-5-5",
            effort=cfg.get("effort", "high") or None,
            max_tokens=int(cfg.get("max_tokens", 64000)),
            thinking=cfg.get("thinking", True),
            fallbacks=cfg.get("fallbacks", True),
        )
    if backend in ("openrouter", "openai", "deepseek"):
        from .openai_compat import OpenAICompatBackend
    if backend == "openrouter":
        # OpenRouter's OpenAI-compatible API: one key (OPENROUTER_API_KEY or openrouter_key.txt) for many models,
        # e.g. deepseek/deepseek-v4.1-flash, anthropic/claude-haiku-5.5, qwen/qwen3-vl-235b-a22b-instruct.
        return OpenAICompatBackend(
            model=cfg.get("model") or OPENROUTER_DEFAULT_MODEL,
            base_url=cfg.get("base_url") or OPENROUTER_URL,
            api_key=cfg.get("api_key") or read_key(cfg.get("api_key_file") or "openrouter_key.txt", "OPENROUTER_API_KEY"),
            max_tokens=int(cfg.get("max_tokens", 8192)),
            keep_images=int(cfg.get("keep_images", 0) or 0),
            temperature=cfg.get("temperature"),
            images=cfg.get("images", True),
            reasoning_effort=cfg.get("effort") or None,
        )
    if backend == "openai":
        return OpenAICompatBackend(
            model=cfg.get("model") or "Qwen/Qwen2.5-VL-72B-Instruct",
            base_url=cfg.get("base_url"),
            api_key=cfg.get("api_key") or (read_key(cfg["api_key_file"], "OPENAI_API_KEY") if cfg.get("api_key_file") else None),
            images=cfg.get("images", True),
            max_tokens=int(cfg.get("max_tokens", 4096)),
            keep_images=int(cfg.get("keep_images", 0) or 0),
            temperature=cfg.get("temperature"),
            reasoning_effort=cfg.get("reasoning_effort"),
        )
    if backend == "deepseek":
        # DeepSeek's OpenAI-compatible API. deepseek-flash (V4.1-Flash) takes images; deepseek-v4-pro is text-only
        # (give it the object list with include_state, and images=False).
        return OpenAICompatBackend(
            model=cfg.get("model") or "deepseek-flash",
            base_url=cfg.get("base_url") or "https://api.deepseek.com",
            api_key=cfg.get("api_key") or read_key(cfg.get("api_key_file") or "deepseek_key.txt", "DEEPSEEK_API_KEY"),
            max_tokens=int(cfg.get("max_tokens", 32000)),
            keep_images=int(cfg.get("keep_images", 0) or 0),
            temperature=cfg.get("temperature"),
            images=cfg.get("images", True),
            reasoning_effort=cfg.get("effort") or None,  # low | high | max
        )
    if backend == "claude-code":
        from .claude_code import ClaudeCodeBackend

        return ClaudeCodeBackend(
            model=cfg.get("model") or "haiku",
            effort=cfg.get("effort", "low") or None,
            history=int(cfg.get("history", 8)),
            budget_usd=float(cfg.get("budget_usd", 0.5)),
        )
    if backend == "random":
        from .random_agent import RandomBackend

        return RandomBackend(seed=int(cfg.get("seed", 0)))
    raise ValueError(f"Unknown backend '{backend}' (one of {', '.join(BACKENDS)})")
