"""In-memory request admission and web-engine idle tracking."""

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
import re

from starlette.responses import JSONResponse


VISIBLE_IDLE_SECONDS = 60 * 60
HIDDEN_IDLE_SECONDS = 10 * 60
PRESENCE_STALE_SECONDS = 90
MAX_BROWSER_PRESENCES = 256


@dataclass(frozen=True)
class BrowserPresenceReport:
    tab_id: str
    visible: bool
    idle_seconds: float
    playing: bool
    sequence: int | None = None

    @classmethod
    def from_json(cls, payload: object) -> "BrowserPresenceReport":
        if not isinstance(payload, dict) or not {"tab_id", "visible", "idle_seconds", "playing"} <= payload.keys():
            raise ValueError("Invalid browser presence")
        if payload.keys() - {"tab_id", "visible", "idle_seconds", "playing", "sequence"}:
            raise ValueError("Invalid browser presence")
        tab_id = payload["tab_id"]
        age = payload["idle_seconds"]
        sequence = payload.get("sequence")
        if not isinstance(tab_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", tab_id):
            raise ValueError("Invalid browser presence tab ID")
        if type(payload["visible"]) is not bool or type(payload["playing"]) is not bool:
            raise ValueError("Invalid browser presence state")
        if type(age) not in (int, float) or not 0 <= age <= VISIBLE_IDLE_SECONDS:
            raise ValueError("Invalid browser idle duration")
        if "sequence" in payload and (type(sequence) is not int or not 1 <= sequence <= 2**53 - 1):
            raise ValueError("Invalid browser presence sequence")
        return cls(tab_id, payload["visible"], float(age), payload["playing"], sequence)


@dataclass(frozen=True)
class BrowserPresence:
    visible: bool
    playing: bool
    last_seen_at: float
    last_interaction_at: float
    hidden_since: float | None
    sequence: int | None


class UpdateRequestActivity:
    def __init__(self, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._lock = threading.Lock()
        self._active = 0
        self._admitting = True
        self._clock = clock
        self._browser_presence_enabled = False
        self._last_activity_at: float | None = None
        self._browser_presence: dict[tuple[tuple[str, str], str], BrowserPresence] = {}

    def enable_browser_presence(self, *, start_idle_timer: bool) -> None:
        with self._lock:
            self._browser_presence_enabled = True
            # A manual/installer launch may still be serving an older web page
            # that cannot send presence. Only a protocol launch starts idle
            # management before the first supported browser has checked in.
            if start_idle_timer:
                self._last_activity_at = self._clock()

    def browser_presence_enabled(self) -> bool:
        with self._lock:
            return self._browser_presence_enabled

    def _remove_stale_browser_presence(self, now: float) -> None:
        # An absent tab no longer has a live lease after the hidden grace period.
        # Keep recent hidden reports, even when already idle, so they cannot
        # restart their timer just by repeating the same state.
        self._browser_presence = {
            key: presence for key, presence in self._browser_presence.items()
            if now - presence.last_seen_at < HIDDEN_IDLE_SECONDS
        }

    def record_browser_presence(
        self, owner: tuple[str, str], report: BrowserPresenceReport | None = None,
    ) -> bool:
        with self._lock:
            if not self._admitting or not self._browser_presence_enabled:
                return False
            now = self._clock()
            self._remove_stale_browser_presence(now)
            # Older web builds did not report per-tab state. Preserve their
            # previous behavior while receiving heartbeats, then expire when absent.
            key = (owner, report.tab_id if report is not None else "")
            previous = self._browser_presence.get(key)
            if previous is None and len(self._browser_presence) >= MAX_BROWSER_PRESENCES:
                raise OverflowError("Too many live browser presence reports")
            if previous is not None and previous.sequence is not None and (
                report is None or report.sequence is None or report.sequence <= previous.sequence
            ):
                return True
            if self._last_activity_at is None:
                self._last_activity_at = now
            if report is None:
                presence = BrowserPresence(True, False, now, now, None, None)
            else:
                interaction = now - report.idle_seconds
                if previous is not None:
                    interaction = max(interaction, previous.last_interaction_at)
                if report.playing or (previous is not None and previous.playing) or (
                    report.visible and (previous is None or not previous.visible)
                ):
                    interaction = now
                hidden_since = None
                if not report.visible:
                    hidden_since = now
                    if (previous is not None and previous.hidden_since is not None
                        and not previous.playing and not report.playing):
                        hidden_since = previous.hidden_since
                presence = BrowserPresence(
                    report.visible, report.playing, now, interaction, hidden_since, report.sequence,
                )
            self._browser_presence[key] = presence
            return True

    def _touch_if_tracking(self) -> None:
        if self._last_activity_at is not None:
            self._last_activity_at = self._clock()

    def record_activity(self) -> bool:
        with self._lock:
            if not self._admitting or self._last_activity_at is None:
                return False
            self._touch_if_tracking()
            return True

    def begin(self, *, genuine_activity: bool = True) -> bool:
        with self._lock:
            if not self._admitting:
                return False
            self._active += 1
            if genuine_activity:
                self._touch_if_tracking()
            return True

    def end(self, *, genuine_activity: bool = True) -> None:
        with self._lock:
            self._active -= 1
            if genuine_activity:
                self._touch_if_tracking()

    def is_active(self) -> bool:
        with self._lock:
            return self._active > 0 or not self._admitting

    def pause_if_idle(self) -> bool:
        with self._lock:
            if not self._admitting or self._active:
                return False
            self._admitting = False
            return True

    def pause_if_browser_idle(self) -> bool:
        with self._lock:
            if not self._admitting or self._active or self._last_activity_at is None:
                return False
            now = self._clock()
            if now - self._last_activity_at < HIDDEN_IDLE_SECONDS:
                return False
            self._remove_stale_browser_presence(now)
            for presence in self._browser_presence.values():
                fresh = now - presence.last_seen_at <= PRESENCE_STALE_SECONDS
                if fresh and presence.playing:
                    return False
                if fresh and presence.visible:
                    last_activity = max(self._last_activity_at, presence.last_interaction_at)
                    if now - last_activity < VISIBLE_IDLE_SECONDS:
                        return False
                else:
                    # Heartbeats can disappear if a tab closes or the browser
                    # crashes. Start its hidden grace at its last known report.
                    absent_since = presence.hidden_since
                    if absent_since is None or presence.playing:
                        absent_since = presence.last_seen_at
                    if now - absent_since < HIDDEN_IDLE_SECONDS:
                        return False
            self._admitting = False
            return True

    def resume(self, *, genuine_activity: bool = False) -> None:
        with self._lock:
            self._admitting = True
            if genuine_activity:
                self._touch_if_tracking()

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
        # Keep all in-flight requests protected, but periodic reads (including
        # read-only status POSTs) must not keep a closed or hidden tab's engine alive.
        method = scope.get("method")
        read_only_posts = {"/api/analyze/resume-candidates", "/api/analyze/draft-statuses"}
        genuine_activity = method not in {"GET", "HEAD"} and path not in read_only_posts
        if method == "GET" and path.startswith("/api/outputs/") and path.endswith("/audio"):
            genuine_activity = True
        if not self.activity.begin(genuine_activity=genuine_activity):
            await JSONResponse({"detail": "engine_updating"}, status_code=503, headers={"Cache-Control": "no-store"})(
                scope, receive, send,
            )
            return
        try:
            # Keep the lease until streaming bodies, cleanup and background tasks finish.
            await self.app(scope, receive, send)
        finally:
            self.activity.end(genuine_activity=genuine_activity)
