import asyncio
import os
import sys
import threading
import unittest
from contextlib import ExitStack
from unittest.mock import patch

from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(__file__))

import main
from analysis_jobs import AnalysisJobRegistry
from test_local_engine_security import build_isolated_main_app
from update_activity import (
    BrowserPresenceReport, HIDDEN_IDLE_SECONDS, MAX_BROWSER_PRESENCES,
    PRESENCE_STALE_SECONDS, VISIBLE_IDLE_SECONDS,
    UpdateActivityMiddleware, UpdateRequestActivity,
)


OWNER = ("https://update.example", "test-browser")


class UpdateActivityApiTest(unittest.TestCase):
    def setUp(self) -> None:
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.dict(os.environ, {
            "LMO_RUNTIME_PROFILE": "production", "LMO_API_AUTH_ENFORCEMENT": "enabled",
            "LMO_WEB_ALLOWED_ORIGINS": "https://update.example",
        }))
        for name, value in (
            ("ANALYSIS_JOBS", AnalysisJobRegistry()), ("ACTIVE_GENERATIONS", set()),
            ("MODEL_DOWNLOAD_STATUS", {}), ("OLLAMA_RUNTIME_DOWNLOAD_STATUS", {}), ("OLLAMA_PULL_STATUS", {}),
        ):
            self.stack.enter_context(patch.object(main, name, value))
        app, sessions = build_isolated_main_app()
        self.sessions = sessions
        token, _ = sessions.issue(origin="https://update.example", capabilities=["analysis"])
        self.client = TestClient(app)
        self.headers = {"Authorization": f"Bearer {token}", "Origin": "https://update.example"}

    def get_activity(self) -> dict:
        response = self.client.get("/api/update-activity", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(set(response.json()), {"busy"})
        return response.json()

    def test_idle_reads_do_not_count_their_own_activity(self) -> None:
        self.assertEqual(self.get_activity(), {"busy": False})
        self.assertEqual(self.get_activity(), {"busy": False})

    def test_admission_and_cancelled_analysis_remain_busy_until_cleanup_finishes(self) -> None:
        event = main.ANALYSIS_JOBS.create("private-job-id", admission_pending=True)
        self.assertEqual(self.get_activity(), {"busy": True})
        main.ANALYSIS_JOBS.cancel("private-job-id")
        self.assertEqual(self.get_activity(), {"busy": True})
        main.ANALYSIS_JOBS.remove("private-job-id", event)
        self.assertEqual(self.get_activity(), {"busy": False})

    def test_generation_and_downloads_outlive_settings_dialog(self) -> None:
        main.ACTIVE_GENERATIONS.add(("private-job-id", "summary"))
        self.assertEqual(self.get_activity(), {"busy": True})
        main.ACTIVE_GENERATIONS.clear()
        for statuses in (main.MODEL_DOWNLOAD_STATUS, main.OLLAMA_RUNTIME_DOWNLOAD_STATUS, main.OLLAMA_PULL_STATUS):
            with self.subTest(statuses=id(statuses)):
                statuses["private-custom-model"] = {"active": True, "status": "cancelling", "target_path": "private-path"}
                self.assertEqual(self.get_activity(), {"busy": True})
                statuses["private-custom-model"]["active"] = False
                self.assertEqual(self.get_activity(), {"busy": False})
                statuses.clear()

    def test_pending_http_work_blocks_until_request_finishes(self) -> None:
        main.UPDATE_REQUEST_ACTIVITY.begin()
        try:
            self.assertEqual(self.get_activity(), {"busy": True})
        finally:
            main.UPDATE_REQUEST_ACTIVITY.end()
        self.assertEqual(self.get_activity(), {"busy": False})

    def test_unauthorized_request_cannot_read_activity(self) -> None:
        self.assertEqual(self.client.get("/api/update-activity").status_code, 401)
        token, _ = self.sessions.issue(origin="https://update.example", capabilities=["export"])
        self.assertEqual(self.client.get("/api/update-activity", headers={
            "Authorization": f"Bearer {token}", "Origin": "https://update.example",
        }).status_code, 403)

    def test_browser_presence_requires_an_authenticated_web_session(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        with (
            patch.object(main, "UPDATE_REQUEST_ACTIVITY", activity),
            patch.object(main, "LOCAL_ENGINE_SESSION_STORE", self.sessions),
        ):
            path = "/api/session/presence"
            self.assertEqual(self.client.post(path, headers=self.headers).status_code, 404)
            activity.enable_browser_presence(start_idle_timer=False)
            self.assertEqual(self.client.post(path).status_code, 401)
            self.assertEqual(self.client.post(path, headers={**self.headers, "Origin": "https://other.example"}).status_code, 401)
            now = 600.0
            self.assertFalse(activity.pause_if_browser_idle())
            response = self.client.post(path, headers=self.headers)
            self.assertEqual(response.status_code, 204)
            self.assertEqual(response.content, b"")
            self.assertEqual(response.headers["cache-control"], "no-store")
            now = 1199.0
            self.assertFalse(activity.pause_if_browser_idle())
            now = 1200.0
            self.assertTrue(activity.pause_if_browser_idle())
            self.assertEqual(self.client.post(path, headers=self.headers).status_code, 503)

    def test_browser_presence_json_validates_state_and_leaves_legacy_body_compatible(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=False)
        path = "/api/session/presence"
        valid = {"tab_id": "a-new-tab-123", "visible": True, "idle_seconds": 0, "playing": False, "sequence": 1}
        with (
            patch.object(main, "UPDATE_REQUEST_ACTIVITY", activity),
            patch.object(main, "LOCAL_ENGINE_SESSION_STORE", self.sessions),
        ):
            for changes in (
                {"tab_id": ""}, {"tab_id": "x" * 65}, {"tab_id": "bad tab"},
                {"visible": "false"}, {"playing": 0}, {"idle_seconds": True},
                {"idle_seconds": -1}, {"idle_seconds": VISIBLE_IDLE_SECONDS + 1},
                {"sequence": 0}, {"sequence": 2**53}, {"sequence": True}, {"extra": True},
            ):
                with self.subTest(changes=changes):
                    response = self.client.post(path, headers=self.headers, json={**valid, **changes})
                    self.assertEqual(response.status_code, 422)
            self.assertEqual(self.client.post(path, headers=self.headers, content=b"not-json").status_code, 422)
            self.assertEqual(self.client.post(path, headers=self.headers, content=b"x" * 1025).status_code, 413)
            self.assertFalse(activity.record_activity())
            self.assertEqual(self.client.post(path, json=valid).status_code, 401)
            self.assertEqual(self.client.post(path, headers=self.headers, json=valid).status_code, 204)
            now = 30.0
            hidden = {**valid, "visible": False, "sequence": 2}
            self.assertEqual(self.client.post(path, headers=self.headers, json=hidden).status_code, 204)
            now = 31.0
            self.assertEqual(self.client.post(path, headers=self.headers, json=valid).status_code, 204)
            now = 629.0
            self.assertFalse(activity.pause_if_browser_idle())
            now = 630.0
            self.assertTrue(activity.pause_if_browser_idle())


class UpdateActivityMiddlewareTest(unittest.IsolatedAsyncioTestCase):
    async def test_streamed_cached_result_keeps_activity_until_body_finishes(self) -> None:
        activity = UpdateRequestActivity()
        body_waiting = asyncio.Event()
        finish_body = asyncio.Event()

        async def app(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": []})
            body_waiting.set()
            await finish_body.wait()
            await send({"type": "http.response.body", "body": b"private audio"})

        async def noop(*args):
            return None

        middleware = UpdateActivityMiddleware(app, activity=activity)
        task = asyncio.create_task(middleware({"type": "http", "method": "GET", "path": "/api/outputs/private/audio"}, noop, noop))
        await body_waiting.wait()
        self.assertTrue(activity.is_active())
        self.assertFalse(activity.pause_if_idle())
        finish_body.set()
        await task
        self.assertFalse(activity.is_active())

    async def test_installer_stop_reservation_rejects_new_work_until_released(self) -> None:
        activity = UpdateRequestActivity()
        dispatched = []
        response = []

        async def app(scope, receive, send):
            dispatched.append(scope["path"])

        async def send(message):
            response.append(message)

        middleware = UpdateActivityMiddleware(app, activity=activity)
        self.assertTrue(activity.pause_if_idle())
        self.assertFalse(activity.pause_if_idle())
        analyze = {"type": "http", "method": "POST", "path": "/api/analyze"}
        await middleware(analyze, None, send)
        self.assertEqual(response[0]["status"], 503)
        self.assertIn(b"engine_updating", response[1]["body"])
        await middleware({"type": "http", "method": "GET", "path": "/api/health"}, None, send)
        self.assertEqual(dispatched, ["/api/health"])
        activity.resume()
        await middleware(analyze, None, send)
        self.assertEqual(dispatched, ["/api/health", "/api/analyze"])

    async def test_failed_requests_release_activity(self) -> None:
        activity = UpdateRequestActivity()

        async def failing(*args):
            raise RuntimeError("request stopped")

        with self.assertRaises(RuntimeError):
            await UpdateActivityMiddleware(failing, activity=activity)(
                {"type": "http", "method": "PATCH", "path": "/api/settings"}, None, None,
            )
        self.assertFalse(activity.is_active())

    async def test_passive_status_polling_does_not_extend_idle_timeout(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)

        async def noop(*args):
            return None

        middleware = UpdateActivityMiddleware(noop, activity=activity)
        now = HIDDEN_IDLE_SECONDS - 1
        for method, path in (
            ("GET", "/api/models/status"),
            ("GET", "/api/probe"),
            ("POST", "/api/analyze/draft-statuses"),
            ("POST", "/api/analyze/resume-candidates"),
        ):
            await middleware({"type": "http", "method": method, "path": path}, noop, noop)
        now = HIDDEN_IDLE_SECONDS
        self.assertTrue(activity.pause_if_browser_idle())
        activity.resume()
        await middleware({"type": "http", "method": "PATCH", "path": "/api/settings"}, noop, noop)
        now += HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(activity.pause_if_browser_idle())
        now += 1
        self.assertTrue(activity.pause_if_browser_idle())


class IdleActivityTest(unittest.TestCase):
    def test_presence_and_genuine_work_renew_idle_limit(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        self.assertFalse(activity.pause_if_browser_idle())
        self.assertFalse(activity.record_activity())
        self.assertFalse(activity.record_browser_presence(OWNER))
        activity.enable_browser_presence(start_idle_timer=True)
        now = HIDDEN_IDLE_SECONDS - 1
        self.assertTrue(activity.record_browser_presence(OWNER))
        now += HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(activity.pause_if_browser_idle())
        self.assertTrue(activity.begin())
        now += HIDDEN_IDLE_SECONDS * 2
        self.assertFalse(activity.pause_if_browser_idle())
        activity.end()
        now += HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(activity.pause_if_browser_idle())
        now += 1
        self.assertTrue(activity.pause_if_browser_idle())
        self.assertFalse(activity.record_activity())
        self.assertFalse(activity.record_browser_presence(OWNER))
        self.assertFalse(activity.begin())

    def test_manual_start_waits_for_first_supported_browser_and_not_generic_activity(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        self.assertFalse(activity.browser_presence_enabled())
        activity.enable_browser_presence(start_idle_timer=False)
        self.assertTrue(activity.browser_presence_enabled())
        now = HIDDEN_IDLE_SECONDS * 2
        self.assertFalse(activity.record_activity())
        self.assertTrue(activity.begin())
        activity.end()
        self.assertFalse(activity.pause_if_browser_idle())
        self.assertTrue(activity.record_browser_presence(OWNER))
        now += HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(activity.pause_if_browser_idle())
        now += 1
        self.assertTrue(activity.pause_if_browser_idle())

    def test_visible_heartbeats_only_protect_sixty_minutes_without_interaction(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        for now in range(0, VISIBLE_IDLE_SECONDS, 30):
            self.assertTrue(activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, now, False)))
            self.assertFalse(activity.pause_if_browser_idle())
        now = VISIBLE_IDLE_SECONDS - 1
        self.assertFalse(activity.pause_if_browser_idle())
        now = VISIBLE_IDLE_SECONDS
        self.assertTrue(activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, now, False)))
        self.assertTrue(activity.pause_if_browser_idle())

    def test_visible_interaction_and_genuine_work_restart_sixty_minute_timer(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        self.assertTrue(activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, 0, False)))
        now = 3540.0
        self.assertTrue(activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, 0, False)))
        for now in range(3570, 7140, 30):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, now - 3540, False))
            self.assertFalse(activity.pause_if_browser_idle())
        now = 7110.0
        self.assertTrue(activity.begin())
        activity.end()
        for now in range(7140, 10710, 30):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, min(now - 3540, VISIBLE_IDLE_SECONDS), False))
            self.assertFalse(activity.pause_if_browser_idle())
        now = 10710.0
        self.assertTrue(activity.pause_if_browser_idle())

    def test_hidden_reports_do_not_restart_ten_minute_timer(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, 0, False))
        now = 30.0
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", False, 30, False))
        for now in range(60, 630, 30):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", False, now, False))
            self.assertFalse(activity.pause_if_browser_idle())
        now = 629.0
        self.assertFalse(activity.pause_if_browser_idle())
        now = 630.0
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", False, now, False))
        self.assertTrue(activity.pause_if_browser_idle())

    def test_closed_or_crashed_visible_tab_uses_ten_minutes_from_last_report(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        now = 30.0
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, 30, False))
        now += PRESENCE_STALE_SECONDS + 1
        self.assertFalse(activity.pause_if_browser_idle())
        now = 629.0
        self.assertFalse(activity.pause_if_browser_idle())
        now = 630.0
        self.assertTrue(activity.pause_if_browser_idle())

    def test_other_visible_tab_prevents_hidden_tab_from_shortening_timeout(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab-1", True, 0, False))
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab-2", True, 0, False))
        now = 30.0
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab-1", False, 30, False))
        for now in range(30, VISIBLE_IDLE_SECONDS, 30):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab-2", True, now, False))
            self.assertFalse(activity.pause_if_browser_idle())
        now = VISIBLE_IDLE_SECONDS
        self.assertTrue(activity.pause_if_browser_idle())

    def test_playback_protects_hidden_tab_until_playback_finishes(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        for now in range(0, 7200, 30):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", False, min(now, VISIBLE_IDLE_SECONDS), True))
            self.assertFalse(activity.pause_if_browser_idle())
        now = 7200.0
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", False, VISIBLE_IDLE_SECONDS, False))
        now += HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(activity.pause_if_browser_idle())
        now += 1
        self.assertTrue(activity.pause_if_browser_idle())

    def test_crashed_hidden_playback_uses_last_playing_report_for_grace(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        for now in range(0, 7200, 30):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", False, min(now, VISIBLE_IDLE_SECONDS), True))
            self.assertFalse(activity.pause_if_browser_idle())
        last_report_at = now
        now = last_report_at + PRESENCE_STALE_SECONDS + 1
        self.assertFalse(activity.pause_if_browser_idle())
        now = last_report_at + HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(activity.pause_if_browser_idle())
        now += 1
        self.assertTrue(activity.pause_if_browser_idle())

    def test_distinct_authenticated_owners_cannot_override_each_others_tabs(self) -> None:
        now = 0.0
        other_owner = (OWNER[0], "another-browser")
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, 0, False, 1))
        now = 30.0
        activity.record_browser_presence(other_owner, BrowserPresenceReport("tab", False, 0, False, 10))
        for i, now in enumerate(range(30, 900, 30), 2):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, now, False, i))
            self.assertFalse(activity.pause_if_browser_idle())

    def test_return_from_hidden_resets_visible_timeout(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, 0, False))
        now = 30.0
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", False, 30, False))
        now = 629.0
        activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, 0, False))
        # This tab returns just before the hidden deadline, then keeps reporting.
        for now in range(630, 4229, 30):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("tab", True, now - 629, False))
            self.assertFalse(activity.pause_if_browser_idle())
        now = 4229.0
        self.assertTrue(activity.pause_if_browser_idle())

    def test_tab_limit_prunes_absent_reports_without_evicting_live_tabs(self) -> None:
        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        for index in range(MAX_BROWSER_PRESENCES):
            activity.record_browser_presence(OWNER, BrowserPresenceReport(f"tab-{index}", True, 0, False))
        with self.assertRaises(OverflowError):
            activity.record_browser_presence(OWNER, BrowserPresenceReport("extra-tab", True, 0, False))
        now = HIDDEN_IDLE_SECONDS
        self.assertTrue(activity.record_browser_presence(OWNER, BrowserPresenceReport("extra-tab", True, 0, False)))
        self.assertFalse(activity.pause_if_browser_idle())

    def test_inactivity_reservation_rechecks_background_and_keeps_activity_alive(self) -> None:
        from web_local_engine_server import _accept_inactivity_stop

        now = 0.0
        activity = UpdateRequestActivity(clock=lambda: now)
        activity.enable_browser_presence(start_idle_timer=True)
        now = HIDDEN_IDLE_SECONDS
        self.assertFalse(_accept_inactivity_stop(activity, lambda: True))
        now += HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(_accept_inactivity_stop(activity, lambda: False))
        now += 1
        # A background job detected after reservation must reopen requests and
        # start a fresh grace period rather than shutting the process down.
        busy = iter((False, True))
        self.assertFalse(_accept_inactivity_stop(activity, lambda: next(busy)))
        self.assertTrue(activity.begin(genuine_activity=False))
        activity.end(genuine_activity=False)
        now += HIDDEN_IDLE_SECONDS - 1
        self.assertFalse(_accept_inactivity_stop(activity, lambda: False))
        now += 1
        self.assertTrue(_accept_inactivity_stop(activity, lambda: False))
        self.assertFalse(activity.begin())


class UpdateBackgroundActivityTest(unittest.TestCase):
    def test_background_worker_holds_admission_until_its_cleanup_finishes(self) -> None:
        activity = UpdateRequestActivity()
        start_cleanup = threading.Event()
        finish_cleanup = threading.Event()
        released = threading.Event()
        end_activity = activity.end

        def perform():
            start_cleanup.set()
            finish_cleanup.wait(timeout=5)

        def record_release():
            end_activity()
            released.set()

        with patch.object(activity, "end", side_effect=record_release):
            activity.start_background(perform)
            try:
                self.assertTrue(start_cleanup.wait(timeout=2))
                self.assertFalse(activity.pause_if_idle())
            finally:
                finish_cleanup.set()
            self.assertTrue(released.wait(timeout=2))
        self.assertTrue(activity.pause_if_idle())


if __name__ == "__main__":
    unittest.main()
