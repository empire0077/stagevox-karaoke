"""Decides which web pages may talk to the helper."""

from __future__ import annotations

import os
import re

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import JSONResponse

ALLOWED_ORIGINS = {
    "https://karaoke.nawapat.tech",
    "https://stagevox-karaoke-638035331950.asia-east1.run.app",
}
if public_url := os.environ.get("STAGEVOX_PUBLIC_URL", "").rstrip("/"):
    ALLOWED_ORIGINS.add(public_url)
LOCAL_ORIGIN = r"http://(localhost|127\.0\.0\.1)(:\d+)?"


class RejectOtherOrigins:
    """CORS only hides responses; this stops the request itself from running.

    Requests without an Origin (the StageVox web server, <audio>) pass through.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            origin = dict(scope["headers"]).get(b"origin", b"").decode("latin-1")
            if origin and origin not in ALLOWED_ORIGINS and not re.fullmatch(LOCAL_ORIGIN, origin):
                return await JSONResponse({"detail": "Origin not allowed"}, 403)(scope, receive, send)
        return await self.app(scope, receive, send)


def restrict_access(app: FastAPI) -> None:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(ALLOWED_ORIGINS),
        allow_origin_regex=LOCAL_ORIGIN,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )
    app.add_middleware(RejectOtherOrigins)
    # A foreign domain pointed at 127.0.0.1 (DNS rebinding) sends its own Host
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
