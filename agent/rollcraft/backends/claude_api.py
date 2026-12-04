"""Claude through the Anthropic API (Messages API, manual tool loop, screenshots in tool results)."""

from __future__ import annotations

import time
from typing import Any, Callable

from .base import Decision, Progress, png_block


class AnthropicBackend:
    """Claude via the Anthropic SDK.

    The conversation is append-only (screenshots stay in context), which keeps prompt caching effective and
    keeps earlier thinking blocks valid. One function call per turn (parallel tool use is disabled).
    """

    def __init__(self, model: str = "claude-opus-5-5", effort: str | None = "high", max_tokens: int = 64000,
                 thinking: bool = True, fallbacks: bool = True):
        import anthropic

        self.client = anthropic.Anthropic()
        self.model = model
        self.effort = effort
        self.max_tokens = max_tokens
        self.thinking = thinking
        # Server-side refusal fallbacks: if the model declines a turn, the API re-runs it on a fallback model.
        # Which model served each turn is recorded in the step's meta (`served_by`). Turn off for strict
        # single-model evaluations.
        self.fallbacks = fallbacks
        self.messages: list[dict[str, Any]] = []
        self.tools: list[dict[str, Any]] = []
        self.system = ""
        self.pending_tool_id: str | None = None

    def start(self, system: str, functions: list[dict[str, Any]], first_text: str, first_image: str) -> None:
        self.system = system
        self.tools = [
            {"name": f["name"], "description": f["description"], "input_schema": f["parameters"], "eager_input_streaming": True}
            for f in functions
        ]
        self.messages = [{"role": "user", "content": [png_block(first_image), {"type": "text", "text": first_text}]}]

    def decide(self, on_progress: Callable[[str], None] | None = None) -> Decision:
        import anthropic

        progress = Progress(on_progress)
        kwargs: dict[str, Any] = dict(
            model=self.model,
            max_tokens=self.max_tokens,
            system=self.system,
            tools=self.tools,
            tool_choice={"type": "auto", "disable_parallel_tool_use": True},
            messages=self.messages,
            cache_control={"type": "ephemeral"},
        )
        if self.thinking:
            kwargs["thinking"] = {"type": "adaptive", "display": "summarized"}
        if self.effort:
            kwargs["output_config"] = {"effort": self.effort}
        t0 = time.time()
        try:
            stream_cm = (
                self.client.beta.messages.stream(betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kwargs)
                if self.fallbacks
                else self.client.messages.stream(**kwargs)
            )
            with stream_cm as stream:
                # Forward the thinking summary and text as they arrive, so the UI shows the agent live.
                for event in stream:
                    if event.type == "content_block_delta":
                        d = event.delta
                        if d.type == "thinking_delta":
                            progress.thinking += d.thinking
                        elif d.type == "text_delta":
                            progress.text += d.text
                        else:
                            continue
                        progress.update()
                    elif event.type == "content_block_start" and getattr(event.content_block, "type", "") == "tool_use":
                        progress.tool = event.content_block.name
                        progress.update(force=True)
                resp = stream.get_final_message()
        except anthropic.RateLimitError as e:
            return Decision(None, stop=True, stop_reason=f"rate limited: {e}")
        except anthropic.BadRequestError as e:
            return Decision(None, stop=True, stop_reason=f"bad request: {e}")
        except anthropic.APIStatusError as e:
            return Decision(None, stop=True, stop_reason=f"API error {e.status_code}: {e}")
        except anthropic.APIConnectionError as e:
            return Decision(None, stop=True, stop_reason=f"connection error: {e}")
        except TypeError as e:
            # The SDK raises this when no credentials are configured.
            return Decision(None, stop=True, stop_reason=f"Anthropic client not configured: {e}. Set ANTHROPIC_API_KEY.")

        self.messages.append({"role": "assistant", "content": resp.content})
        text = "\n".join(b.text for b in resp.content if b.type == "text").strip()
        thinking = "\n".join(getattr(b, "thinking", "") or "" for b in resp.content if b.type == "thinking").strip()
        usage = resp.usage
        meta = {
            "model": self.model,
            "served_by": getattr(resp, "model", self.model),
            "stop_reason": resp.stop_reason,
            "latency_s": round(time.time() - t0, 2),
            "usage": {
                "input": usage.input_tokens,
                "output": usage.output_tokens,
                "cache_read": getattr(usage, "cache_read_input_tokens", 0) or 0,
                "cache_write": getattr(usage, "cache_creation_input_tokens", 0) or 0,
            },
        }
        fallbacks = [b for b in resp.content if b.type == "fallback"]
        if fallbacks:
            meta["fallback"] = [f"{b.from_.model} -> {b.to.model}" for b in fallbacks]

        if resp.stop_reason == "refusal":
            details = getattr(resp, "stop_details", None)
            return Decision(None, text=text, thinking=thinking, meta=meta, stop=True,
                            stop_reason=f"refusal ({getattr(details, 'category', None)})")
        tool_uses = [b for b in resp.content if b.type == "tool_use"]
        if resp.stop_reason == "max_tokens":
            # A tool call cut off by the token limit may be incomplete: don't run it.
            if tool_uses:
                self.messages.append({"role": "user", "content": [{
                    "type": "tool_result", "tool_use_id": tool_uses[0].id, "is_error": True,
                    "content": "The response hit the token limit and this call was not run. Please call the function again, concisely.",
                }]})
            return Decision(None, text=text, thinking=thinking, meta=meta)
        if not tool_uses:
            return Decision(None, text=text, thinking=thinking, meta=meta)
        call = tool_uses[0]
        self.pending_tool_id = call.id
        args = call.input if isinstance(call.input, dict) else {}
        return Decision(call.name, args, text=text, thinking=thinking, meta=meta)

    def observe(self, result_text: str, image_b64: str, ok: bool) -> None:
        """The result of the call just made: text and the new screenshot, as its tool_result."""
        assert self.pending_tool_id, "observe() without a pending tool call"
        self.messages.append({"role": "user", "content": [{
            "type": "tool_result",
            "tool_use_id": self.pending_tool_id,
            "is_error": not ok,
            "content": [{"type": "text", "text": result_text}, png_block(image_b64)],
        }]})
        self.pending_tool_id = None

    def nudge(self, text: str) -> None:
        self.messages.append({"role": "user", "content": [{"type": "text", "text": text}]})
