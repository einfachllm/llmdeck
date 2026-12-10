"""Authentication, session management, and user CRUD routes."""

import asyncio
import logging

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .. import auth
from ..db import LastAdmin
from ..schemas import LoginIn, PasswordChangeIn, UserIn, UserUpdateIn
from .deps import AppContext


def register(app: FastAPI, ctx: AppContext) -> None:
    db = ctx.db

    def session_cookie_secure(request: Request) -> bool:
        return request.url.scheme == "https" or request.headers.get("x-forwarded-proto", "").lower() == "https"

    def get_user_or_404(user_id: int) -> dict:
        u = db.get_user(user_id)
        if not u:
            raise HTTPException(404, "User not found")
        return u

    @app.post("/api/auth/login")
    async def login(body: LoginIn, request: Request):
        if not db.has_users():
            raise HTTPException(409, "There are no users yet: the dashboard is open without a login")
        client = ctx.client_ip(request)
        if locked := ctx.too_many(client):
            return locked
        user, verified = await asyncio.to_thread(auth.verify_login, db, body.username.strip(), body.password)
        # No session when the password changed while it was being checked (checking takes a moment).
        token = auth.new_session(db, user["id"], client, body.remember, verified) if user else None
        if not token:
            ctx.throttle.failed(client)
            logging.warning("Failed dashboard login from %s", client)
            raise HTTPException(401, "Wrong user name or password")
        ctx.throttle.succeeded(client)
        response = JSONResponse({"username": user["username"], "role": user["role"],
                                 "must_change_password": user["must_change_password"]})
        # Without max_age the browser drops the cookie when it closes (the hub ends it after 12 h anyway).
        response.set_cookie(auth.SESSION_COOKIE, token, max_age=auth.SESSION_DAYS * 86400 if body.remember else None,
                            httponly=True, samesite="lax", secure=session_cookie_secure(request), path="/")
        return response

    @app.post("/api/auth/logout", status_code=204)
    async def logout(request: Request):
        if token := request.cookies.get(auth.SESSION_COOKIE):
            db.delete_session(auth.token_hash(token))
        response = Response(status_code=204)
        response.delete_cookie(auth.SESSION_COOKIE, path="/")
        return response

    @app.get("/api/auth/me")
    async def me(request: Request):
        """Who is logged in. `login_required` false = no users yet, everyone is an admin."""
        user = request.state.user
        if not db.has_users():
            return {"login_required": False, "username": None, "role": "admin", "must_change_password": False}
        if not user:
            raise HTTPException(401, "Login required")
        return {"login_required": True, "username": user["username"], "role": user["role"],
                "must_change_password": user["must_change_password"]}

    @app.put("/api/auth/password", status_code=204)
    async def change_own_password(body: PasswordChangeIn, request: Request):
        user = request.state.user
        if not user:
            raise HTTPException(409, "There are no users yet: add one under Users first")
        ok, verified = await asyncio.to_thread(auth.verify_login, db, user["username"], body.current_password)
        if not ok:
            raise HTTPException(403, "The current password is wrong")
        if body.new_password == body.current_password:
            raise HTTPException(422, "Choose a new password, different from the current one")
        ctx.check_password(body.new_password, user["username"])
        # Clears must-change, logs out everywhere else (this session stays) - unless an admin reset the
        # password while the current one was being checked: then the reset wins.
        if not db.update_user(user["id"], password_hash=auth.hash_password(body.new_password),
                              expected_hash=verified,
                              keep_session=auth.token_hash(request.cookies.get(auth.SESSION_COOKIE, ""))):
            raise HTTPException(409, "Your password was just changed elsewhere (e.g. reset by an admin): log in again")
        ctx.basic_cache.clear()
        db.add_event(ctx.actor(request), "user", True, "Changed own password", target=user["username"])
        return Response(status_code=204)

    @app.get("/api/users")
    async def list_users():
        return db.list_users()

    @app.post("/api/users", status_code=201)
    async def create_user(body: UserIn, request: Request):
        if not db.has_users() and body.role != "admin":
            raise HTTPException(422, "The first user must be an admin (adding it turns on the login)")
        if db.get_user_login(body.username):
            raise HTTPException(409, "A user with this name already exists")
        ctx.check_password(body.password, body.username)
        # The new user picks their own password at the first login, so the admin does not keep knowing it.
        # Not for the very first user of an open dashboard: that is the person creating it.
        uid = db.create_user(body.username, auth.hash_password(body.password), body.role,
                             must_change=db.has_users())
        db.add_event(ctx.actor(request), "user", True, f"Added {body.role} {body.username}", target=body.username)
        return db.get_user(uid)

    @app.put("/api/users/{user_id}")
    async def update_user(user_id: int, body: UserUpdateIn, request: Request):
        u = get_user_or_404(user_id)
        # Everything is checked before anything changes, and role and password change together or not at all.
        role = body.role if body.role and body.role != u["role"] else None
        if body.password:
            ctx.check_password(body.password, u["username"])
        me_ = request.state.user
        own = bool(me_ and me_["id"] == user_id)
        try:
            # Someone else's new password works once: they choose their own at the next login. A new
            # password logs the user out everywhere (but keeps the admin's own session).
            db.update_user(user_id, role=role,
                           password_hash=auth.hash_password(body.password) if body.password else None,
                           must_change=not own,
                           keep_session=auth.token_hash(request.cookies.get(auth.SESSION_COOKIE, "")) if own else "")
        except LastAdmin:
            raise HTTPException(409, "This is the last admin: make another user an admin first")
        changes = ([f"role {role}"] if role else []) + (["new password"] if body.password else [])
        ctx.basic_cache.clear()
        if changes:
            db.add_event(ctx.actor(request), "user", True, f"Changed {u['username']}: {', '.join(changes)}",
                         target=u["username"])
        return db.get_user(user_id)

    @app.delete("/api/users/{user_id}", status_code=204)
    async def delete_user(user_id: int, request: Request):
        u = get_user_or_404(user_id)
        if request.state.user and request.state.user["id"] == user_id:
            raise HTTPException(409, "You cannot delete yourself: log in as another admin to do that")
        try:
            db.delete_user(user_id)
        except LastAdmin:
            raise HTTPException(409, "This is the last admin")
        ctx.basic_cache.clear()
        db.add_event(ctx.actor(request), "user", True, f"Deleted {u['username']}", target=u["username"])
        return Response(status_code=204)

