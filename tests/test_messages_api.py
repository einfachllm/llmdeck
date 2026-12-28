"""The translation between Claude Code's Messages API and the chat completions of the engines."""

import json

from llmdeck.messages_api import Reply, to_chat


def test_a_conversation_with_tools_is_translated():
    chat = to_chat({
        "system": [{"type": "text", "text": "You are"}, {"type": "text", "text": "helpful", "cache_control": {}}],
        "max_tokens": 32000, "thinking": {"type": "adaptive"}, "stop_sequences": ["END"],
        "messages": [
            {"role": "user", "content": "Build it"},
            {"role": "assistant", "content": [
                {"type": "thinking", "thinking": "Hm", "signature": ""}, {"type": "text", "text": "Sure"},
                {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}},
                {"type": "tool_use", "id": "t2", "name": "Read", "input": {}}]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "a.txt"},
                {"type": "tool_result", "tool_use_id": "t2", "is_error": True, "content": [{"type": "text", "text": "no"}]},
                {"type": "text", "text": "Go on"}]},
            {"role": "system", "content": "Be brief"},
        ],
        "tools": [{"name": "Bash", "description": "Runs", "input_schema": {"type": "object"}},
                  {"type": "web_search_20250305", "name": "web_search"}],
        "tool_choice": {"type": "any"},
    })
    assert chat["messages"] == [
        {"role": "system", "content": "You are\nhelpful"},
        {"role": "user", "content": "Build it"},
        {"role": "assistant", "content": "Sure", "reasoning_content": "Hm", "tool_calls": [
            {"id": "t1", "type": "function", "function": {"name": "Bash", "arguments": '{"command": "ls"}'}},
            {"id": "t2", "type": "function", "function": {"name": "Read", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "t1", "content": "a.txt"},
        {"role": "tool", "tool_call_id": "t2", "content": "Error: no"},
        {"role": "user", "content": "Go on"},
        {"role": "user", "content": "Be brief"},  # many chat templates refuse a system message here
    ]
    assert chat["tools"] == [{"type": "function", "function": {"name": "Bash", "description": "Runs",
                                                               "parameters": {"type": "object"}}}]
    assert chat["tool_choice"] == "required" and chat["stop"] == ["END"] and chat["stream"] is True
    assert "thinking" not in chat


def test_an_image_a_tool_returned_is_shown_to_the_model():
    image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}}
    chat = to_chat({"messages": [{"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "t", "content": [image]}]}]})
    assert chat["messages"][0] == {"role": "tool", "tool_call_id": "t", "content": ""}
    assert chat["messages"][1]["content"] == [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}]


def events(reply, *chunks):
    text = reply.begin() + "".join(e for c in chunks for e in reply.feed(c)) + "".join(reply.end())
    out = []
    for block in text.strip().split("\n\n"):
        name, data = block.split("\n")
        out.append(json.loads(data.removeprefix("data: ")))
        assert name == f"event: {out[-1]['type']}"
    return out


def delta(finish=None, **fields):
    return {"choices": [{"delta": fields, "finish_reason": finish}]}


def test_a_streamed_answer_becomes_blocks_in_order():
    got = events(
        Reply("x", "m"), delta(reasoning_content="Let me"), delta(content="Writing"),
        delta(tool_calls=[{"index": 0, "id": "c0", "function": {"name": "Write", "arguments": ""}}]),
        delta(tool_calls=[{"index": 1, "id": "c1", "function": {"name": "Bash", "arguments": '{"a"'}}]),
        delta(tool_calls=[{"index": 0, "function": {"arguments": '{"p":1}'}}]),  # back to the first one
        delta(tool_calls=[{"index": 1, "function": {"arguments": ":2}"}}]),
        delta("tool_calls"), {"choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 4}})
    starts = [(e["index"], e["content_block"]["type"]) for e in got if e["type"] == "content_block_start"]
    assert starts == [(0, "thinking"), (1, "text"), (2, "tool_use"), (3, "tool_use")]
    arguments = {2: "", 3: ""}
    for e in got:
        if e["type"] == "content_block_delta" and e["delta"]["type"] == "input_json_delta":
            arguments[e["index"]] += e["delta"]["partial_json"]
    assert arguments == {2: '{"p":1}', 3: '{"a":2}'}
    assert sorted(e["index"] for e in got if e["type"] == "content_block_stop") == [0, 1, 2, 3]
    assert got[-2]["delta"]["stop_reason"] == "tool_use" and got[-2]["usage"] == {"input_tokens": 9, "output_tokens": 4}
    assert got[-1] == {"type": "message_stop"}


def test_an_answer_that_was_cut_off_or_broke_off_says_so():
    assert events(Reply("x", "m"), delta("length", content="Hal"))[-2]["delta"]["stop_reason"] == "max_tokens"
    broken = events(Reply("x", "m"), delta(content="Hal"))
    assert broken[-1]["type"] == "error" and not any(e["type"] == "message_stop" for e in broken)
