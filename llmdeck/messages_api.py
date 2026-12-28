"""Claude Code speaks Anthropic's Messages API; the engines LLMDeck runs all speak OpenAI chat completions.

Translates a request one way and the streamed answer the other. Every coding agent on the Compare page thereby
uses the same endpoint of the same engine, with the same settings. Only what Claude Code sends is covered.
"""

import json
from typing import Any, Iterator, Optional


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "\n".join(b.get("text") or "" for b in _blocks(content) if b.get("type") == "text")


def _blocks(content: Any) -> list[dict]:
    if isinstance(content, str):
        return [{"type": "text", "text": content}] if content else []
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []


def _parts(blocks: list[dict]) -> Any:
    """User content: plain text, or OpenAI's list of parts when there is an image."""
    parts: list[dict] = []
    for b in blocks:
        if b.get("type") == "text":
            parts.append({"type": "text", "text": b.get("text") or ""})
        elif b.get("type") == "image" and (b.get("source") or {}).get("type") == "base64":
            source = b["source"]
            url = f"data:{source.get('media_type')};base64,{source.get('data')}"
            parts.append({"type": "image_url", "image_url": {"url": url}})
    if all(p["type"] == "text" for p in parts):
        return "\n\n".join(p["text"] for p in parts)
    return parts


def to_chat(body: dict) -> dict:
    """The chat completions request that asks the same."""
    messages: list[dict] = []
    if system := _text(body.get("system")):
        messages.append({"role": "system", "content": system})
    for m in body.get("messages") or []:
        blocks = _blocks(m.get("content"))
        if m.get("role") == "assistant":
            out: dict[str, Any] = {"role": "assistant", "content": _text(blocks)}
            if thinking := "".join(b.get("thinking") or "" for b in blocks if b.get("type") == "thinking"):
                out["reasoning_content"] = thinking
            if calls := [{"id": b.get("id"), "type": "function",
                          "function": {"name": b.get("name"), "arguments": json.dumps(b.get("input") or {})}}
                         for b in blocks if b.get("type") == "tool_use"]:
                out["tool_calls"] = calls
            messages.append(out)
            continue
        for b in blocks:
            if b.get("type") == "tool_result":
                text = _text(b.get("content"))
                messages.append({"role": "tool", "tool_call_id": b.get("tool_use_id"),
                                 "content": f"Error: {text}" if b.get("is_error") else text})
                # A tool message holds only text: what else it returned follows as the user's.
                blocks = blocks + [i for i in _blocks(b.get("content")) if i.get("type") == "image"]
        # Many chat templates take a system message only at the start, so a later one becomes the user's.
        if content := _parts([b for b in blocks if b.get("type") != "tool_result"]):
            messages.append({"role": "user", "content": content})
    chat: dict[str, Any] = {"messages": messages, "stream": True}
    for name in ("temperature", "top_p", "max_tokens"):
        if body.get(name) is not None:
            chat[name] = body[name]
    if body.get("stop_sequences"):
        chat["stop"] = body["stop_sequences"]
    # Tools without a schema run on Anthropic's servers (web search): no engine has them.
    if tools := [{"type": "function", "function": {"name": t.get("name"), "description": t.get("description") or "",
                                                   "parameters": t["input_schema"]}}
                 for t in body.get("tools") or [] if isinstance(t, dict) and t.get("input_schema")]:
        chat["tools"] = tools
        choice = body.get("tool_choice") or {}
        if choice.get("type") == "tool":
            chat["tool_choice"] = {"type": "function", "function": {"name": choice.get("name")}}
        elif choice.get("type") in ("any", "none"):
            chat["tool_choice"] = {"any": "required", "none": "none"}[choice["type"]]
    return chat


def error(status: int, message: str) -> dict:
    kind = {400: "invalid_request_error", 404: "not_found_error", 429: "rate_limit_error"}.get(status, "api_error")
    return {"type": "error", "error": {"type": kind, "message": message}}


def _event(data: dict) -> str:
    return f"event: {data['type']}\ndata: {json.dumps(data)}\n\n"


class Reply:
    """Turns the chunks of a streamed chat completion into the events of a Messages stream."""

    def __init__(self, request_id: str, model: str):
        self.id, self.model = request_id, model
        self.count = 0  # content blocks so far
        self.open: Optional[tuple[str, int]] = None  # the text or thinking block being written: (type, index)
        self.tools: dict[int, int] = {}  # OpenAI's index of a tool call -> the index of its block
        self.finish: Optional[str] = None
        self.usage: dict = {}

    def begin(self) -> str:
        return _event({"type": "message_start", "message": {
            "id": f"msg_{self.id}", "type": "message", "role": "assistant", "model": self.model, "content": [],
            "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 0, "output_tokens": 0}}})

    def _start(self, block: dict) -> str:
        self.count += 1
        return _event({"type": "content_block_start", "index": self.count - 1, "content_block": block})

    def _close(self) -> Iterator[str]:
        if self.open:
            yield _event({"type": "content_block_stop", "index": self.open[1]})
            self.open = None

    def _write(self, kind: str, text: str) -> Iterator[str]:
        if not self.open or self.open[0] != kind:
            yield from self._close()
            yield self._start({"type": "text", "text": ""} if kind == "text"
                              else {"type": "thinking", "thinking": "", "signature": ""})
            self.open = (kind, self.count - 1)
        delta = {"type": "text_delta", "text": text} if kind == "text" else {"type": "thinking_delta", "thinking": text}
        yield _event({"type": "content_block_delta", "index": self.open[1], "delta": delta})

    def feed(self, chunk: dict) -> Iterator[str]:
        self.usage = chunk.get("usage") or self.usage
        choice = (chunk.get("choices") or [{}])[0]
        delta = choice.get("delta") or {}
        if thinking := delta.get("reasoning_content") or delta.get("reasoning"):
            yield from self._write("thinking", thinking)
        if text := delta.get("content"):
            yield from self._write("text", text)
        for call in delta.get("tool_calls") or []:
            key, function = call.get("index") or 0, call.get("function") or {}
            if key not in self.tools:
                yield from self._close()
                yield self._start({"type": "tool_use", "id": call.get("id") or f"toolu_{self.id}_{key}",
                                   "name": function.get("name") or "", "input": {}})
                self.tools[key] = self.count - 1
            if arguments := function.get("arguments"):
                yield _event({"type": "content_block_delta", "index": self.tools[key],
                              "delta": {"type": "input_json_delta", "partial_json": arguments}})
        self.finish = choice.get("finish_reason") or self.finish

    def end(self) -> Iterator[str]:
        if not self.finish:  # the engine broke off: half an answer must not look like a whole one
            yield _event(error(500, "The model's answer ended early"))
            return
        yield from self._close()
        for index in self.tools.values():
            yield _event({"type": "content_block_stop", "index": index})
        reason = "max_tokens" if self.finish == "length" else "tool_use" if self.tools else "end_turn"
        yield _event({"type": "message_delta", "delta": {"stop_reason": reason, "stop_sequence": None},
                      "usage": {"input_tokens": self.usage.get("prompt_tokens") or 0,
                                "output_tokens": self.usage.get("completion_tokens") or 0}})
        yield _event({"type": "message_stop"})
