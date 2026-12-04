"""Ready-made VLMAgent factories for evaluate.py: one function per OpenRouter model.

    python agent/examples/evaluate.py --agent openrouter_agents:deepseek_flash --name deepseek-flash \\
        --levels bundled:all --seeds 1 2 3 --out results/deepseek-flash.jsonl

Add a function for any other model on https://openrouter.ai/models that accepts images and supports tools.
The key is read from OPENROUTER_API_KEY or openrouter_key.txt in the repository folder.
"""

from __future__ import annotations

import openai

from rollcraft.backends import OPENROUTER_URL
from rollcraft.backends.base import read_key
from vlm_agent import VLMAgent


def openrouter_agent(model: str, **kwargs) -> VLMAgent:
    client = openai.OpenAI(base_url=OPENROUTER_URL, api_key=read_key("openrouter_key.txt", "OPENROUTER_API_KEY"))
    return VLMAgent(client, model, **kwargs)


def deepseek_flash() -> VLMAgent:
    return openrouter_agent("deepseek/deepseek-v4.1-flash")


def claude_haiku() -> VLMAgent:
    return openrouter_agent("anthropic/claude-haiku-5.5")


def claude_sonnet() -> VLMAgent:
    return openrouter_agent("anthropic/claude-sonnet-5.5")


def qwen3_vl() -> VLMAgent:
    return openrouter_agent("qwen/qwen3-vl-235b-a22b-instruct")


def gemini() -> VLMAgent:
    return openrouter_agent("google/gemini-4-hydrogen")
