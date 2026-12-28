"""Compare page: load a recipe, ask it, and keep what came of a comparison.

The page measures and tests the answers in the browser, where they are shown as they arrive. The hub loads
the models one after another, passes the requests on to their engines and stores the results.
"""

import json
import time

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response, StreamingResponse

from ..gateway import NEVER_BUFFER
from ..schemas import AgentRunIn, ComparisonIn
from .deps import AppContext


def register(app: FastAPI, ctx: AppContext) -> None:
    db, gateway, agents = ctx.db, ctx.gateway, ctx.coding_agents

    @app.post("/api/compare/{recipe_id}/load")
    async def load(recipe_id: int, request: Request):
        """Switch to this model unless it is ready, and answer once it is. 504 `model_loading`: ask again."""
        recipe = ctx.get_recipe_or_404(recipe_id)
        if recipe.get("kind") == "agent":
            raise HTTPException(422, "Agents serve no LLM API — pick a model recipe")
        began = time.monotonic()
        _, problem = await gateway.load(recipe, ctx.actor(request))
        return problem or {"seconds": round(time.monotonic() - began, 1)}

    @app.post("/api/compare/{recipe_id}/chat")
    async def chat(recipe_id: int, request: Request):
        """A chat completion of this recipe, streamed as its engine sends it. By recipe and not by model
        name as in /v1, because two recipes to compare often serve the same name."""
        body = bytearray()
        async for chunk in request.stream():
            body += chunk
            if len(body) > ctx.max_body_bytes():
                raise HTTPException(413, "The request is too large")
        try:
            data = json.loads(bytes(body))
        except ValueError:
            data = None
        if not isinstance(data, dict):
            raise HTTPException(422, "The request must be a JSON object")
        recipe, _, served = await ctx.ready_model_target(recipe_id)
        data["model"] = served or recipe.get("model") or recipe["name"]
        version = db.get_running_version(recipe_id) or db.latest_version(recipe_id)
        track = {"client": "compare", "model": data["model"], "endpoint": "chat/completions",
                 "stream": bool(data.get("stream")), "started": time.monotonic()}
        response = await gateway.forward(recipe, "POST", "chat/completions", "", {"content-type": "application/json"},
                                         json.dumps(data).encode(), track=track)
        if version:
            response.headers["X-Recipe-Version"] = str(version["version"])
        return response

    @app.get("/api/compare/agents")
    async def agents_state():
        return await agents.state()

    @app.post("/api/compare/agents/install", status_code=202)
    async def install_agents():
        """Build the image the agents run in, on the hub (admin). Progress: GET /api/compare/agents."""
        agents.install()
        return {"installing": True}

    @app.post("/api/compare/{recipe_id}/agent")
    async def run_agent(recipe_id: int, body: AgentRunIn):
        """A coding agent does the task in a sandbox on the hub, with this recipe as its model. Streams what
        happens as one JSON object per line; closing the connection stops the agent."""
        recipe, endpoint, served = await ctx.ready_model_target(recipe_id)
        state = await agents.state()
        if not state["docker"]:
            raise HTTPException(409, "Coding agents run in Docker, which does not answer on the machine of the hub")
        if not state["installed"]:
            raise HTTPException(409, "The coding agents are not installed yet. An admin can do that in the settings")
        if agents.full:
            raise HTTPException(429, "Too many coding agents are running already")
        version = db.get_running_version(recipe_id) or db.latest_version(recipe_id)
        headers = {**NEVER_BUFFER, **({"X-Recipe-Version": str(version["version"])} if version else {})}
        return StreamingResponse(agents.run(recipe, endpoint, served or recipe.get("model") or recipe["name"], body.agent,
                                            body.prompt, body.options), media_type="application/x-ndjson", headers=headers)

    @app.get("/api/comparisons")
    async def list_comparisons(limit: int = 100):
        return db.list_comparisons(max(1, min(limit, 500)))

    @app.post("/api/comparisons", status_code=201)
    async def add_comparison(body: ComparisonIn, request: Request):
        entries = []
        for entry in body.entries:
            recipe = ctx.get_recipe_or_404(entry.recipe_id)
            host = db.get_host(recipe.get("host_id") or db.local_host_id())
            entries.append({**entry.model_dump(), "recipe_name": recipe["name"], "host_name": (host or {}).get("name", "")})
        settings = {"temperature": body.temperature, "max_tokens": body.max_tokens, "order": body.order}
        cid = db.add_comparison(body.task, body.prompt, settings, entries, ctx.actor(request))
        return db.get_comparison(cid)

    @app.delete("/api/comparisons/{comparison_id}", status_code=204)
    async def delete_comparison(comparison_id: int):
        if not db.get_comparison(comparison_id):
            raise HTTPException(404, "Comparison not found")
        db.delete_comparison(comparison_id)
        return Response(status_code=204)
