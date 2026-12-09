"""In-memory request lifetime tracking for explicit update guidance."""

import threading
from collections.abc import Callable

from starlette.responses import JSONResponse


class UpdateRequestActivity:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active = 0
        self._admitting = True

    def begin(self) -> bool:
        with self._lock:
            if not self._admitting:
                return False
            self._active += 1
            return True

    def end(self) -> None:
        with self._lock:
            self._active -= 1

    def is_active(self) -> bool:
        with self._lock:
            return self._active > 0 or not self._admitting

    def pause_if_idle(self) -> bool:
        with self._lock:
            if not self._admitting or self._active:
                return False
            self._admitting = False
            return True

    def resume(self) -> None:
        with self._lock:
            self._admitting = True

    def start_background(self, target: Callable, *args) -> None:
        if not self.begin():
            raise RuntimeError("The engine is stopping for an installer update")

        def run() -> None:
            try:
                target(*args)
            finally:
                self.end()

        try:
            threading.Thread(target=run, daemon=True).start()
        except BaseException:
            self.end()
            raise


class UpdateActivityMiddleware:
    def __init__(self, app, *, activity: UpdateRequestActivity) -> None:
        self.app = app
        self.activity = activity

    async def __call__(self, scope, receive, send) -> None:
        path = scope.get("path", "")
        excluded = path in {"/api/update-activity", "/api/health", "/api/probe"}
        excluded = excluded or path.startswith(("/api/pair/", "/api/session/"))
        if scope.get("type") != "http" or scope.get("method") == "OPTIONS" or not path.startswith("/api/") or excluded:
            await self.app(scope, receive, send)
            return
        if not self.activity.begin():
            await JSONResponse({"detail": "engine_updating"}, status_code=503, headers={"Cache-Control": "no-store"})(
                scope, receive, send,
            )
            return
        try:
            # Keep the lease until streaming bodies, cleanup and background tasks finish.
            await self.app(scope, receive, send)
        finally:
            self.activity.end()
