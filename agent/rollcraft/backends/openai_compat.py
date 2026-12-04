"""Any OpenAI-compatible chat endpoint with vision and tool calling: vLLM, SGLang, LM Studio, OpenAI, DeepSeek."""

from __future__ import annotations

import json
import time
from typing import Any, Callable

from .base import Decision, Progress, call_in_text


class OpenAICompatBackend:
    """Any OpenAI-compatible chat-completions endpoint with vision and tool calling.

    For vLLM, serve with tool calling enabled, e.g.
    `vllm serve Qwen/Qwen2.5-VL-72B-Instruct --enable-auto-tool-choice --tool-call-parser hermes`.
    Models that answer with a JSON object {"name": ..., "arguments": {...}} in text instead of a tool call
    are understood too. `keep_images` > 0 keeps only the last N screenshots in the request (small contexts).
    """

    def __init__(self, model: str, base_url: str | None = None, api_key: str | None = None, max_tokens: int = 4096,
                 keep_images: int = 0, temperature: float | None = None, images: bool = True, reasoning_effort: str | None = None):
        import openai

        self.client = openai.OpenAI(base_url=base_url, api_key=api_key or "EMPTY") if base_url else openai.OpenAI()
        self.model = model
        self.max_tokens = max_tokens
        self.keep_images = keep_images
        self.temperature = temperature
        # False for text-only models: screenshots are left out (use include_state so the agent gets positions).
        self.images = images
        # Sent as `reasoning_effort` (reasoning models such as DeepSeek V4, OpenAI o-series); None: model default.
        self.reasoning_effort = reasoning_effort
        self.messages: list[dict[str, Any]] = []
        self.tools: list[dict[str, Any]] = []
        self.pending: dict[str, Any] | None = None
        self.names: set[str] = set()

    def _image(self, b64: str) -> dict[str, Any]:
        if not self.images:
            return {"type": "text", "text": "[screenshot not shown: text-only model]"}
        return {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}}

    def start(self, system: str, functions: list[dict[str, Any]], first_text: str, first_image: str) -> None:
        self.tools = [{"type": "function", "function": {"name": f["name"], "description": f["description"], "parameters": f["parameters"]}} for f in functions]
        self.names = {f["name"] for f in functions}
        self.messages = [
            {"role": "system", "content": system},
            {"role": "user", "content": [self._image(first_image), {"type": "text", "text": first_text}]},
        ]

    def _request_messages(self) -> list[dict[str, Any]]:
        if self.keep_images <= 0:
            return self.messages
        seen = 0
        out: list[dict[str, Any]] = []
        for m in reversed(self.messages):
            if m["role"] == "user" and isinstance(m["content"], list):
                content = []
                for part in m["content"]:
                    if part.get("type") == "image_url":
                        seen += 1
                        part = part if seen <= self.keep_images else {"type": "text", "text": "[earlier screenshot omitted]"}
                    content.append(part)
                m = {**m, "content": content}
            out.append(m)
        return list(reversed(out))

    def decide(self, on_progress: Callable[[str], None] | None = None) -> Decision:
        import openai

        t0 = time.time()
        progress = Progress(on_progress)
        kwargs: dict[str, Any] = dict(model=self.model, messages=self._request_messages(), tools=self.tools, tool_choice="auto",
                                      max_tokens=self.max_tokens, stream=True, stream_options={"include_usage": True})
        if self.temperature is not None:
            kwargs["temperature"] = self.temperature
        if self.reasoning_effort:
            kwargs["reasoning_effort"] = self.reasoning_effort
        calls: dict[int, dict[str, str]] = {}
        finish = None
        served_by = self.model
        usage = None
        try:
            # Streamed, so the UI shows the model's text as it is generated; tool calls arrive in pieces.
            for chunk in self.client.chat.completions.create(**kwargs):
                served_by = chunk.model or served_by
                if chunk.usage:
                    usage = chunk.usage
                if not chunk.choices:
                    continue
                c = chunk.choices[0]
                finish = c.finish_reason or finish
                d = c.delta
                if d.content:
                    progress.text += d.content
                if getattr(d, "reasoning_content", None):
                    progress.thinking += d.reasoning_content
                for tc in d.tool_calls or []:
                    slot = calls.setdefault(tc.index, {"id": "", "name": "", "arguments": ""})
                    if tc.id:
                        slot["id"] = tc.id
                    if tc.function and tc.function.name:
                        slot["name"] += tc.function.name
                        progress.tool = slot["name"]
                    if tc.function and tc.function.arguments:
                        slot["arguments"] += tc.function.arguments
                progress.update()
        except openai.APIError as e:
            return Decision(None, stop=True, stop_reason=f"API error: {e}")
        text = progress.text.strip()
        thinking = progress.thinking.strip()
        meta: dict[str, Any] = {"model": self.model, "served_by": served_by, "stop_reason": finish, "latency_s": round(time.time() - t0, 2)}
        if usage:
            meta["usage"] = {"input": usage.prompt_tokens, "output": usage.completion_tokens}
        ordered = [calls[i] for i in sorted(calls)]
        for i, c in enumerate(ordered):
            c["id"] = c["id"] or f"call_{int(t0)}_{i}"
        assistant: dict[str, Any] = {"role": "assistant", "content": progress.text}
        if ordered:
            assistant["tool_calls"] = [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["arguments"]}} for c in ordered]
        self.messages.append(assistant)
        if ordered:
            first = ordered[0]
            # Only one action per turn: answer any extra calls without running them.
            for extra in ordered[1:]:
                self.messages.append({"role": "tool", "tool_call_id": extra["id"], "content": "Not run: only one function call per turn is allowed."})
            try:
                args = json.loads(first["arguments"] or "{}")
            except json.JSONDecodeError:
                args = {"_unparsed": first["arguments"]}
            self.pending = {"id": first["id"]}
            return Decision(first["name"], args if isinstance(args, dict) else {}, text=text, thinking=thinking, meta=meta)
        # No tool call: maybe a JSON call in the text.
        parsed = call_in_text(text, self.names)
        if parsed:
            self.pending = {"id": None}
            return Decision(parsed[0], parsed[1], text=text, thinking=thinking, meta=meta)
        return Decision(None, text=text, thinking=thinking, meta=meta)

    def observe(self, result_text: str, image_b64: str, ok: bool) -> None:
        assert self.pending is not None
        if self.pending["id"]:
            self.messages.append({"role": "tool", "tool_call_id": self.pending["id"], "content": result_text})
            self.messages.append({"role": "user", "content": [self._image(image_b64), {"type": "text", "text": "Screenshot after that action."}]})
        else:
            self.messages.append({"role": "user", "content": [self._image(image_b64), {"type": "text", "text": result_text}]})
        self.pending = None

    def nudge(self, text: str) -> None:
        self.messages.append({"role": "user", "content": text})
