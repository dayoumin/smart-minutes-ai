import asyncio
import copy
import hashlib
import json
import os
import stat
import sys
import types
import tempfile
import threading
import unittest
import wave
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.datastructures import UploadFile

sys.path.insert(0, os.path.dirname(__file__))

import main
import model_manager
import ollama_utils
from analysis_jobs import AnalysisCancelledError, AnalysisJobRegistry, SpeechExecutionGate, SpeechWorkerFinishingError
from job_checkpoints import atomic_write_json, build_job_checkpoint_paths, load_json_checkpoint
from main import app, make_analysis_heartbeat, normalize_stt_config, process_audio_pipeline, stream_real_analysis
from model_manager import MODEL_MARKER_MIN_BYTES, get_model_status, list_ollama_models, normalize_windows_path, resolve_backend_path
from pipeline.audio_preprocess import resolve_preprocessing_plan
from pipeline.chunk_audio import ChunkTimestampError
from pipeline.diarize import _make_progress_hook
import pipeline.transcribe as transcribe_module
from pipeline.transcribe import transcribe_audio_fallback_whisper

BACKEND_DIR = os.path.dirname(__file__)
TEST_AUDIO_PATH = os.path.join(BACKEND_DIR, "test_audio.wav")


def _pcm_wav_fixture() -> bytes:
    buffer = BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(2)
        output.writeframes(b"\0\0" * 2)
    return buffer.getvalue()


def _ready_model(model="gemma4:e2b"):
    return {"ready": True, "status": "ready", "message": "", "model": model, "runtime_prepared": True}


def _unavailable_model(reason="model_missing", model="gemma4:e2b"):
    message = (
        f"요약 AI가 준비되지 않아 대화록만 생성했습니다. 요약을 사용하려면 Ollama에 {model} 모델을 준비해 주세요."
        if reason == "model_missing" else main.failure_for_code(reason).user_message
    )
    return {"ready": False, "status": "skipped", "reason": reason, "message": message}


class ConfigStorageTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(main, "BASE_DIR", str(self.root)))
        self.default = self.root / "config.json"
        self.local = self.root / "config.local.json"
        self.default.write_text('{"privacy":{"auto_save_hwpx_copy":false}}', encoding="utf-8")

    def test_source_settings_are_private_and_defaults_stay_unchanged(self):
        with patch.object(main, "__file__", str(self.root / "main.py")):
            original = self.default.read_bytes()
            config = main.load_config()
            self.assertFalse(config["privacy"]["auto_save_hwpx_copy"])
            config["privacy"]["auto_save_hwpx_copy"] = True
            main.save_config(config)
            self.assertTrue(main.load_config()["privacy"]["auto_save_hwpx_copy"])
            self.assertEqual(self.default.read_bytes(), original)
            self.local.write_text("{", encoding="utf-8")
            with self.assertRaises(json.JSONDecodeError):
                main.load_config()
            self.assertEqual(self.local.read_bytes(), b"{")

    def test_installed_backend_keeps_its_config_even_with_local_file(self):
        self.local.write_text("{}", encoding="utf-8")
        for frozen in (False, True):
            source = self.root / "main.py" if frozen else Path(main.__file__)
            with patch.object(main, "__file__", str(source)), patch.object(sys, "frozen", frozen, create=True):
                main.save_config({"privacy": {"auto_save_hwpx_copy": frozen}})
                self.assertEqual(main.load_config()["privacy"]["auto_save_hwpx_copy"], frozen)
                self.assertEqual(json.loads(self.default.read_bytes())["privacy"]["auto_save_hwpx_copy"], frozen)
                self.assertEqual(self.local.read_bytes(), b"{}")

    def test_settings_api_keeps_home_and_office_profiles_separate(self):
        office = self.root / "office"
        office.mkdir()
        defaults = self.default.read_bytes()
        (office / "config.json").write_bytes(defaults)
        office_local = office / "config.local.json"
        # A migrated file may have been saved by Windows PowerShell with a BOM.
        office_local.write_text(json.dumps({
            "privacy": {"auto_save_hwpx_copy": True},
            "summary": {"model": "gemma4:e4b"},
        }), encoding="utf-8-sig")
        imported = office_local.read_bytes()

        def select_source(root):
            return patch.multiple(main, BASE_DIR=str(root), __file__=str(root / "main.py"))

        with select_source(self.root), TestClient(app) as client:
            response = client.get("/api/settings")
            self.assertEqual(response.status_code, 200)
            self.assertFalse(response.json()["privacy"]["auto_save_hwpx_copy"])
            response = client.patch("/api/settings", json={"summary": {"model": "qwen3.5:4b"}})
            self.assertEqual(response.status_code, 200, response.text)
        home_settings = self.local.read_bytes()

        with select_source(office), TestClient(app) as client:
            settings = client.get("/api/settings").json()
            self.assertTrue(settings["privacy"]["auto_save_hwpx_copy"])
            self.assertEqual(settings["summary"]["model"], "gemma4:e4b")
            self.assertEqual(office_local.read_bytes(), imported)
            response = client.patch("/api/settings", json={"privacy": {"auto_save_hwpx_copy": False}})
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.local.read_bytes(), home_settings)

        for root, model in ((self.root, "qwen3.5:4b"), (office, "gemma4:e4b")):
            with select_source(root), TestClient(app) as client:
                settings = client.get("/api/settings").json()
                self.assertEqual(settings["summary"]["model"], model)
                self.assertFalse(settings["privacy"]["auto_save_hwpx_copy"])
                self.assertEqual((root / "config.json").read_bytes(), defaults)


class AnalyzeApiTest(unittest.TestCase):
    def test_speech_weight_removal_is_scoped(self) -> None:
        root = Path(self.temp_dir).parent.resolve()
        folder = root / "models" / "faster-whisper-large-v3"
        folder.mkdir(parents=True)
        weight = folder / "model.bin"
        weight.write_bytes(b"fixture")
        other = folder / "notes.txt"
        other.write_bytes(b"keep")
        key = "stt_faster_whisper"

        def remove(target=key, keep=main.NANO_STT_KEY, token="test"):
            return self.client.request("DELETE", "/api/models/speech", json={"key": target, "keep": keep},
                                       headers={main.DESKTOP_ACTION_TOKEN_HEADER: token})

        with (
            patch.object(main, "BASE_DIR", str(root / "backend")),
            patch.object(main, "DESKTOP_ACTION_TOKEN", "test"),
            patch.object(main, "MODEL_DOWNLOAD_STATUS", {}),
            patch.object(main, "model_exists", return_value=True) as exists,
            patch.object(main.ANALYSIS_JOBS, "has_active", return_value=False) as busy,
        ):
            self.assertEqual(remove(token="").status_code, 403)
            self.assertEqual(remove("../notes.txt").status_code, 400)
            self.assertEqual(remove(keep=key).status_code, 409)
            exists.return_value = False
            self.assertEqual(remove().status_code, 409)
            exists.return_value = True
            busy.return_value = True
            self.assertEqual(remove().status_code, 409)
            busy.return_value = False
            main.MODEL_DOWNLOAD_STATUS[key] = {"active": True}
            self.assertEqual(remove().status_code, 409)
            main.MODEL_DOWNLOAD_STATUS.clear()
            with patch.object(main, "resolve_model_path", return_value=str(root / "alias")):
                self.assertEqual(remove().status_code, 409)
            self.assertTrue(weight.exists())
            self.assertEqual(remove().status_code, 200)
            self.assertFalse(weight.exists())
            self.assertEqual(other.read_bytes(), b"keep")

    def test_summary_catalog_search_returns_results_without_starting_runtime(self) -> None:
        result = {"models": [{"model": "llama3.2:3b", "size": "2.0GB"}], "has_more": False}
        with (
            patch.object(main, "search_summary_models", return_value=result) as search,
            patch.object(main, "ensure_ollama_server_running") as start,
            patch.object(main, "_start_ollama_pull") as pull,
        ):
            response = self.client.get("/api/models/ollama/search", params={"q": "llama3.2"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), result)
        search.assert_called_once_with("llama3.2")
        start.assert_not_called()
        pull.assert_not_called()

    def test_summary_catalog_failures_are_safe_and_actionable(self) -> None:
        for endpoint, error, expected in (
            ("search", main.CatalogSelectionError("bad input"), 400),
            ("search", main.CatalogUnavailableError("private upstream detail"), 503),
            ("register", main.CatalogSelectionError("remote alias"), 400),
            ("register", main.CatalogUnavailableError("private upstream detail"), 503),
        ):
            target = "search_summary_models" if endpoint == "search" else "verify_summary_catalog_model"
            with (
                self.subTest(endpoint=endpoint, status=expected),
                patch.object(main, target, side_effect=error),
                patch.object(main, "save_config") as save,
            ):
                response = (self.client.get("/api/models/ollama/search", params={"q": "llama"})
                            if endpoint == "search" else self.client.post("/api/models/ollama/model", json={"model": "llama3.2:3b"}))
            self.assertEqual(response.status_code, expected, response.text)
            self.assertNotIn("private upstream detail", response.text)
            save.assert_not_called()

    def test_register_summary_catalog_model_only_updates_list_and_preserves_settings(self) -> None:
        config = main.normalize_app_config({"summary": {"provider": "ollama", "model": "gemma4:e2b"},
                                            "stt": {"device": "cpu"}, "paths": {}})
        original = copy.deepcopy(config)
        with (
            patch.object(main, "verify_summary_catalog_model") as verify,
            patch.object(main, "load_config", return_value=config),
            patch.object(main, "save_config") as save,
            patch.object(main, "ensure_ollama_server_running") as start,
            patch.object(main, "_start_ollama_pull") as pull,
        ):
            response = self.client.post("/api/models/ollama/model", json={"model": "llama3.2:3b"})
        self.assertEqual(response.status_code, 200, response.text)
        verify.assert_called_once_with("llama3.2:3b")
        self.assertEqual(response.json()["summary"]["model"], original["summary"]["model"])
        self.assertIn("llama3.2:3b", {item["model"] for item in response.json()["summary"]["user_models"]})
        self.assertEqual(config["stt"], original["stt"])
        self.assertEqual(config["privacy"], original["privacy"])
        self.assertEqual(config["paths"], original["paths"])
        save.assert_called_once()
        start.assert_not_called()
        pull.assert_not_called()

    def test_register_summary_catalog_model_is_idempotent_and_rejects_cloud(self) -> None:
        config = main.normalize_app_config({"summary": {"provider": "ollama", "model": "gemma4:e2b"}, "paths": {}})
        with (
            patch.object(main, "verify_summary_catalog_model"),
            patch.object(main, "load_config", return_value=config),
            patch.object(main, "save_config"),
        ):
            self.client.post("/api/models/ollama/model", json={"model": "llama3.2:3b"})
            self.client.post("/api/models/ollama/model", json={"model": "llama3.2:3b"})
        self.assertEqual(sum(item["model"] == "llama3.2:3b" for item in config["summary"]["user_models"]), 1)
        with patch.object(main, "verify_summary_catalog_model") as verify, patch.object(main, "save_config") as save:
            response = self.client.post("/api/models/ollama/model", json={"model": "gpt-oss:120b-cloud"})
        self.assertEqual(response.status_code, 400)
        verify.assert_not_called()
        save.assert_not_called()

    def test_summary_and_sync_preserve_display_precision_and_source_count(self) -> None:
        display = [
            {"start": 77.76, "end": 81.38, "speaker": "A", "text": "첫 문단", "source_segment_count": 3,
             "review_version": 1, "review_issues": []},
            {"start": 81.38, "end": 84.98, "speaker": "B", "text": "다음 문단", "source_segment_count": 4,
             "review_version": 1, "review_issues": []},
        ]
        payload = {"displaySegments": main.segments_for_ui(display)}
        for endpoint in ("sync-record", "generate-summary"):
            with self.subTest(endpoint=endpoint), tempfile.TemporaryDirectory() as tmp:
                job_id = "unit_display_metadata"
                result_path = Path(tmp) / f"{job_id}_result.json"
                original = {"segments": copy.deepcopy(display), "display_segments": copy.deepcopy(display), "summary": {}}
                result_path.write_text(json.dumps(original), encoding="utf-8")
                with (
                    patch.object(main, "_get_output_dir", return_value=tmp),
                    patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}) as exports,
                    patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()),
                    patch.object(main, "prepared_ollama_runtime", return_value=nullcontext()),
                    patch("pipeline.summarize.summarize_meeting", return_value={"overview": "정리 결과"}),
                ):
                    response = self.client.post(f"/api/outputs/{job_id}/{endpoint}", json=payload)
                self.assertEqual(response.status_code, 200, response.text)
                saved = json.loads(result_path.read_text(encoding="utf-8"))
                for actual in (saved["display_segments"], exports.call_args.args[1]["display_segments"]):
                    self.assertEqual([(s["start"], s["end"], s["source_segment_count"]) for s in actual],
                                     [(s["start"], s["end"], s["source_segment_count"]) for s in display])
                self.assertEqual(saved["segments"], original["segments"])
                # A repeated sync must not degrade metadata after the first save.
                repeated = main._apply_payload_transcript_override(copy.deepcopy(saved), payload)
                self.assertEqual(repeated["display_segments"], saved["display_segments"])

    def test_display_metadata_preservation_allows_edits_and_resegmentation(self) -> None:
        original = [{"start": 25.09, "end": 30.98, "speaker": "A", "text": "원문", "source_segment_count": 5}]
        ui = main.segments_for_ui(original)
        edited = [{**ui[0], "text": "수정한 본문", "speaker": "B"}]
        saved = main._apply_payload_transcript_override(
            {"display_segments": copy.deepcopy(original)}, {"displaySegments": ui, "editedDisplaySegments": edited})
        self.assertEqual(saved["display_segments"][0]["text"], "수정한 본문")
        self.assertEqual(saved["display_segments"][0]["speaker"], "B")
        self.assertEqual((saved["display_segments"][0]["start"], saved["display_segments"][0]["end"],
                          saved["display_segments"][0]["source_segment_count"]), (25.09, 30.98, 5))
        for changed in (
            [{**edited[0], "start": 26.25, "end": 29.75, "sourceSegmentCount": 2}],
            [{**edited[0], "end": "00:00:27"}, {**edited[0], "start": "00:00:27"}],
        ):
            with self.subTest(changed=changed):
                normalized = main._normalize_payload_segments(changed, {}, original_segments=original)
                self.assertEqual(len(normalized), len(changed))
                self.assertEqual(normalized[0]["start"], main._time_to_seconds(changed[0]["start"]))
                self.assertNotEqual(normalized[0].get("source_segment_count"), 5)

    def test_transcript_review_metadata_survives_ui_sync_and_export_normalization(self) -> None:
        source = {'start': 77.76, 'end': 81.38, 'speaker': 'A', 'text': '본문', 'review_version': 1,
                  'review_issues': [{'reason': 'short_speaker_overlap', 'start': 80.25, 'end': 80.75}]}
        ui = main.segments_for_ui([source])[0]
        normalized = main._normalize_payload_segments([ui], {})[0]
        self.assertEqual(normalized['review_issues'], source['review_issues'])
        self.assertEqual(normalized['review_version'], 1)
        suppressed = {**source, 'timing_approximate': True, 'review_issues': []}
        self.assertEqual(main._normalize_payload_segments(main.segments_for_ui([suppressed]), {})[0]['review_issues'], [])

    def setUp(self) -> None:
        # Keep API routes and their test fixtures on the same private paths.
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.output_dir = str(root / "outputs")
        self.temp_dir = str(root / "temp")
        config = main.load_config(os.path.join(BACKEND_DIR, "config.json"))
        config["paths"].update(output_dir=self.output_dir, temp_dir=self.temp_dir)
        config_file = root / "config.json"
        config_file.write_text(json.dumps(config), encoding="utf-8")
        self.enterContext(patch.object(main, "_config_file", return_value=config_file))
        self.client = TestClient(app)
        # Routes that reach ensure_ollama_server_running would start a real `ollama serve` whenever this PC has
        # a managed runtime (this checkout's runtime/ollama or an installed engine). Hand them an already-exited
        # process instead, so they see the same result as a PC without one; tests that exercise startup patch
        # start_owned_process themselves. The cleanup clears the retained fake so the next test starts clean.
        exited_process = types.SimpleNamespace(poll=lambda: 1, pid=None)
        start_guard = patch.object(ollama_utils, "start_owned_process", return_value=(exited_process, None))
        start_guard.start()
        self.addCleanup(start_guard.stop)
        self.addCleanup(ollama_utils.stop_embedded_ollama_server, timeout_seconds=1)

    def test_health_check(self) -> None:
        response = self.client.get("/api/health")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["ok"], True)
        self.assertIn("backend_dir", response.json())
        self.assertIn("python_executable", response.json())

    def test_embedded_ollama_runtime_is_preferred_over_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = Path(tmp) / "lmo_audio" / "backend"
            embedded_dir = backend_dir.parent / "runtime" / "ollama"
            embedded_dir.mkdir(parents=True)
            embedded_exe = embedded_dir / "ollama.exe"
            embedded_exe.write_text("fake", encoding="utf-8")

            with (
                patch.dict(os.environ, {"MEETING_AI_BACKEND_DIR": str(backend_dir)}, clear=False),
                patch.object(ollama_utils.shutil, "which", return_value=r"C:\Tools\ollama.exe"),
            ):
                os.environ.pop("OLLAMA_EXE", None)
                self.assertEqual(ollama_utils.find_ollama_executable(), str(embedded_exe))
                self.assertTrue(ollama_utils.using_embedded_ollama())

    def test_embedded_ollama_runtime_is_preferred_over_explicit_ollama_exe(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = Path(tmp) / "lmo_audio" / "backend"
            embedded_dir = backend_dir.parent / "runtime" / "ollama"
            embedded_dir.mkdir(parents=True)
            embedded_exe = embedded_dir / "ollama.exe"
            embedded_exe.write_text("fake", encoding="utf-8")

            external_exe = Path(tmp) / "external" / "ollama.exe"
            external_exe.parent.mkdir(parents=True)
            external_exe.write_text("fake", encoding="utf-8")

            with patch.dict(os.environ, {
                "MEETING_AI_BACKEND_DIR": str(backend_dir),
                "OLLAMA_EXE": str(external_exe),
            }, clear=False):
                self.assertEqual(ollama_utils.find_ollama_executable(), str(embedded_exe))
                self.assertTrue(ollama_utils.using_embedded_ollama())

    def test_embedded_ollama_uses_portable_model_store(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = Path(tmp) / "lmo_audio" / "backend"
            embedded_dir = backend_dir.parent / "runtime" / "ollama"
            embedded_dir.mkdir(parents=True)
            (embedded_dir / "ollama.exe").write_text("fake", encoding="utf-8")

            with patch.dict(os.environ, {
                "MEETING_AI_BACKEND_DIR": str(backend_dir),
                "LMO_EMBEDDED_OLLAMA_HOST": "127.0.0.1:11435",
            }, clear=False):
                os.environ.pop("OLLAMA_EXE", None)
                os.environ.pop("OLLAMA_HOST", None)
                os.environ.pop("OLLAMA_MODELS", None)

                env = ollama_utils.ollama_subprocess_env()

        self.assertEqual(env["OLLAMA_HOST"], "127.0.0.1:11435")
        self.assertTrue(env["OLLAMA_MODELS"].endswith(os.path.join("lmo_audio", "models", "ollama")))

    def test_local_appdata_ollama_runtime_is_app_managed_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = Path(tmp) / "lmo_audio" / "backend"
            local_app_data = Path(tmp) / "local-app-data"
            local_runtime_dir = local_app_data / "LMO_audio" / "runtime" / "ollama"
            local_runtime_dir.mkdir(parents=True)
            local_exe = local_runtime_dir / "ollama.exe"
            local_exe.write_text("fake", encoding="utf-8")

            with (
                patch.dict(os.environ, {
                    "MEETING_AI_BACKEND_DIR": str(backend_dir),
                    "LOCALAPPDATA": str(local_app_data),
                }, clear=False),
                patch.object(ollama_utils.shutil, "which", return_value=r"C:\Tools\ollama.exe"),
            ):
                os.environ.pop("OLLAMA_EXE", None)
                os.environ.pop("OLLAMA_MODELS", None)
                self.assertEqual(ollama_utils.find_ollama_executable(), str(local_exe))
                self.assertTrue(ollama_utils.using_embedded_ollama())
                env = ollama_utils.ollama_subprocess_env()

        self.assertTrue(env["OLLAMA_MODELS"].endswith(os.path.join("LMO_audio", "models", "ollama")))

    def test_embedded_ollama_ignores_system_host_and_model_store(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = Path(tmp) / "lmo_audio" / "backend"
            embedded_dir = backend_dir.parent / "runtime" / "ollama"
            embedded_dir.mkdir(parents=True)
            (embedded_dir / "ollama.exe").write_text("fake", encoding="utf-8")

            with patch.dict(os.environ, {
                "MEETING_AI_BACKEND_DIR": str(backend_dir),
                "OLLAMA_HOST": "127.0.0.1:11434",
                "OLLAMA_MODELS": r"C:\Users\someone\.ollama\models",
            }, clear=False):
                os.environ.pop("OLLAMA_EXE", None)
                os.environ.pop("LMO_EMBEDDED_OLLAMA_HOST", None)
                env = ollama_utils.ollama_subprocess_env()

        self.assertRegex(env["OLLAMA_HOST"], r"^127\.0\.0\.1:\d+$")
        self.assertNotEqual(env["OLLAMA_HOST"], "127.0.0.1:11434")
        self.assertTrue(env["OLLAMA_MODELS"].endswith(os.path.join("lmo_audio", "models", "ollama")))

    def test_embedded_ollama_serve_uses_internal_env(self) -> None:
        class FakeProcess:
            def __init__(self) -> None:
                self.terminated = False
                self.killed = False

            def poll(self):
                return None

            def terminate(self) -> None:
                self.terminated = True

            def wait(self, timeout=None) -> None:
                return None

            def kill(self) -> None:
                self.killed = True

        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = Path(tmp) / "lmo_audio" / "backend"
            embedded_dir = backend_dir.parent / "runtime" / "ollama"
            embedded_dir.mkdir(parents=True)
            embedded_exe = embedded_dir / "ollama.exe"
            embedded_exe.write_text("fake", encoding="utf-8")
            fake_process = FakeProcess()
            ready_calls = {"count": 0}

            def fake_ready() -> bool:
                ready_calls["count"] += 1
                return ready_calls["count"] >= 2

            try:
                with (
                    patch.dict(os.environ, {"MEETING_AI_BACKEND_DIR": str(backend_dir)}, clear=False),
                    patch.object(ollama_utils, "_ollama_api_ready", side_effect=fake_ready),
                    patch.object(ollama_utils, "_embedded_port_available", return_value=True),
                    patch.object(ollama_utils, "start_owned_process", return_value=(fake_process, None)) as popen_mock,
                ):
                    os.environ.pop("OLLAMA_EXE", None)
                    os.environ.pop("OLLAMA_HOST", None)
                    os.environ.pop("OLLAMA_MODELS", None)
                    os.environ.pop("LMO_EMBEDDED_OLLAMA_HOST", None)
                    os.environ.pop("LMO_EMBEDDED_OLLAMA_MODELS", None)
                    ollama_utils._EMBEDDED_OLLAMA_PROCESS = None

                    self.assertTrue(ollama_utils.ensure_ollama_server_running(timeout_seconds=1))

                popen_mock.assert_called_once()
                self.assertEqual(popen_mock.call_args.args[0], [str(embedded_exe), "serve"])
                popen_env = popen_mock.call_args.kwargs["env"]
                self.assertRegex(popen_env["OLLAMA_HOST"], r"^127\.0\.0\.1:\d+$")
                self.assertTrue(popen_env["OLLAMA_MODELS"].endswith(os.path.join("lmo_audio", "models", "ollama")))
            finally:
                ollama_utils.stop_embedded_ollama_server(timeout_seconds=1)

        self.assertTrue(fake_process.terminated)
        self.assertFalse(fake_process.killed)

    def test_stop_embedded_ollama_server_kills_process_after_terminate_timeout(self) -> None:
        class FakeProcess:
            def __init__(self) -> None:
                self.terminated = False
                self.killed = False

            def poll(self):
                return None

            def terminate(self) -> None:
                self.terminated = True

            def wait(self, timeout=None) -> None:
                raise TimeoutError("still running")

            def kill(self) -> None:
                self.killed = True

        fake_process = FakeProcess()
        ollama_utils._EMBEDDED_OLLAMA_PROCESS = fake_process

        ollama_utils.stop_embedded_ollama_server(timeout_seconds=1)

        self.assertTrue(fake_process.terminated)
        self.assertTrue(fake_process.killed)
        self.assertIsNone(ollama_utils._EMBEDDED_OLLAMA_PROCESS)

    def test_list_ollama_models_returns_empty_when_server_start_fails(self) -> None:
        with patch.object(model_manager, "ensure_ollama_server_running", side_effect=RuntimeError("blocked")):
            self.assertEqual(model_manager.list_ollama_models(), [])

    def test_generation_progress_reports_active_generation(self) -> None:
        generation_key = ("unit_progress_job", "diarization")
        with main.GENERATION_STATUS_LOCK:
            main.ACTIVE_GENERATIONS.discard(generation_key)
            main.GENERATION_PROGRESS.pop(generation_key, None)
            main.GENERATION_STOP_REQUESTS.pop(generation_key, None)
            key = main._begin_generation(*generation_key)
            main._set_generation_progress(key, 42, "참석자 음성 구간 분석 중", eta_seconds=25)

        try:
            response = self.client.get("/api/outputs/unit_progress_job/generation-progress/diarization")
            self.assertEqual(response.status_code, 200)
            payload = response.json()
            self.assertTrue(payload["active"])
            self.assertEqual(payload["progress"], 42)
            self.assertEqual(payload["message"], "참석자 음성 구간 분석 중")
            self.assertEqual(payload["eta_seconds"], 25)
        finally:
            with main.GENERATION_STATUS_LOCK:
                main._end_generation(generation_key)
                main.GENERATION_PROGRESS.pop(generation_key, None)
                main.GENERATION_STOP_REQUESTS.pop(generation_key, None)

    def test_generation_progress_idle_includes_null_eta_seconds(self) -> None:
        generation_key = ("unit_idle_progress_job", "diarization")
        with main.GENERATION_STATUS_LOCK:
            main.ACTIVE_GENERATIONS.discard(generation_key)
            main.GENERATION_PROGRESS.pop(generation_key, None)
            main.GENERATION_STOP_REQUESTS.pop(generation_key, None)

        response = self.client.get("/api/outputs/unit_idle_progress_job/generation-progress/diarization")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertFalse(payload["active"])
        self.assertIsNone(payload["eta_seconds"])

    def test_generation_stop_defers_active_diarization(self) -> None:
        with tempfile.TemporaryDirectory() as output_dir:
            job_id = "unit_stop_job"
            generation_key = (job_id, "diarization")
            result_path = Path(output_dir) / f"{job_id}_result.json"
            result_path.write_text(json.dumps({
                "job_id": job_id,
                "raw_stt_segments": [{"start": 0.0, "end": 1.0, "text": "raw hello", "speaker": "SPEAKER_00"}],
                "segments": [{"start": 0.0, "end": 1.0, "text": "diarized hello", "speaker": "SPEAKER_01"}],
                "summary": {
                    "speaker_context_summaries": [{"speaker": "SPEAKER_01", "summary": "old speaker summary"}],
                    "participant_summaries": [{"participant": "참석자02", "summary": "old participant summary"}],
                    "generation_status": {"speaker_context_summaries": "completed"},
                },
                "settings": {"diarization": False, "diarization_generation_status": "generating"},
            }, ensure_ascii=False), encoding="utf-8")

            with main.GENERATION_STATUS_LOCK:
                main.ACTIVE_GENERATIONS.discard(generation_key)
                main.GENERATION_PROGRESS.pop(generation_key, None)
                main.GENERATION_STOP_REQUESTS.pop(generation_key, None)
                key = main._begin_generation(*generation_key)
                main._set_generation_progress(key, 30, "참석자 음성 구간 분석 중")

            try:
                with (
                    patch.object(main, "_get_output_dir", return_value=output_dir),
                    patch.object(main, "_refresh_summary_exports", return_value={"job_id": job_id}),
                ):
                    response = self.client.post(
                        f"/api/outputs/{job_id}/generation-stop/diarization",
                        json={"action": "defer"},
                    )
                    self.assertEqual(response.status_code, 200, response.text)
                    payload = response.json()
                    self.assertTrue(payload["active"])
                    self.assertTrue(payload["running"])
                    self.assertTrue(payload["accepted"])
                    self.assertEqual(payload["status"], "stopping")

                    progress_response = self.client.get(f"/api/outputs/{job_id}/generation-progress/diarization")
                    self.assertEqual(progress_response.status_code, 200)
                    progress = progress_response.json()
                    self.assertTrue(progress["active"])
                    self.assertEqual(progress["status"], "stopping")
                    self.assertEqual(progress["action"], "defer")
                    self.assertIn("중지", progress["message"])
                    self.assertEqual(main.GENERATION_STOP_REQUESTS[generation_key]["action"], "defer")

                saved = json.loads(result_path.read_text(encoding="utf-8"))
                self.assertFalse(saved["settings"]["diarization"])
                self.assertTrue(saved["settings"]["diarization_requested"])
                self.assertTrue(saved["settings"]["diarization_deferred"])
                self.assertEqual(saved["settings"]["diarization_generation_status"], "deferred")
                self.assertEqual(saved["segments"][0]["text"], "raw hello")
                self.assertEqual(saved["summary"]["speaker_context_summaries"], [])
                self.assertEqual(saved["summary"]["participant_summaries"], [])
                self.assertEqual(saved["summary"]["generation_status"]["speaker_context_summaries"], "not_started")
                transcript_text = (Path(output_dir) / f"{job_id}_transcript.txt").read_text(encoding="utf-8")
                self.assertIn("raw hello", transcript_text)
                self.assertNotIn("diarized hello", transcript_text)
            finally:
                with main.GENERATION_STATUS_LOCK:
                    main._end_generation(generation_key)
                    main.GENERATION_PROGRESS.pop(generation_key, None)
                    main.GENERATION_STOP_REQUESTS.pop(generation_key, None)

    def test_generation_stop_cancel_marks_diarization_unused(self) -> None:
        with tempfile.TemporaryDirectory() as output_dir:
            job_id = "unit_cancel_diarization_job"
            generation_key = (job_id, "diarization")
            result_path = Path(output_dir) / f"{job_id}_result.json"
            result_path.write_text(json.dumps({
                "job_id": job_id,
                "raw_stt_segments": [{"start": 0.0, "end": 1.0, "text": "hello", "speaker": "Speaker"}],
                "segments": [{"start": 0.0, "end": 1.0, "text": "hello", "speaker": "Speaker"}],
                "summary": {
                    "speaker_context_summaries": [{"speaker": "Speaker", "summary": "old speaker summary"}],
                    "participant_summaries": [{"participant": "참석자", "summary": "old participant summary"}],
                    "generation_status": {"speaker_context_summaries": "completed"},
                },
                "settings": {
                    "diarization": False,
                    "diarization_requested": True,
                    "diarization_deferred": True,
                    "diarization_generation_status": "generating",
                },
            }, ensure_ascii=False), encoding="utf-8")

            with main.GENERATION_STATUS_LOCK:
                main.ACTIVE_GENERATIONS.discard(generation_key)
                main.GENERATION_PROGRESS.pop(generation_key, None)
                main.GENERATION_STOP_REQUESTS.pop(generation_key, None)
                key = main._begin_generation(*generation_key)
                main._set_generation_progress(key, 30, "참석자 음성 구간 분석 중")

            try:
                with (
                    patch.object(main, "_get_output_dir", return_value=output_dir),
                    patch.object(main, "_refresh_summary_exports", return_value={"job_id": job_id}),
                ):
                    response = self.client.post(
                        f"/api/outputs/{job_id}/generation-stop/diarization",
                        json={"action": "cancel"},
                    )
                    self.assertEqual(response.status_code, 200, response.text)
                    payload = response.json()
                    self.assertTrue(payload["active"])
                    self.assertTrue(payload["accepted"])
                    self.assertEqual(payload["status"], "stopping")
                    self.assertEqual(main.GENERATION_STOP_REQUESTS[generation_key]["action"], "cancel")

                saved = json.loads(result_path.read_text(encoding="utf-8"))
                self.assertFalse(saved["settings"]["diarization"])
                self.assertTrue(saved["settings"]["diarization_requested"])
                self.assertFalse(saved["settings"]["diarization_deferred"])
                self.assertEqual(saved["settings"]["diarization_defer_message"], "")
                self.assertEqual(saved["settings"]["diarization_generation_status"], "cancelled")
                self.assertEqual(saved["summary"]["speaker_context_summaries"], [])
                self.assertEqual(saved["summary"]["participant_summaries"], [])
                self.assertEqual(saved["summary"]["generation_status"]["speaker_context_summaries"], "not_started")
            finally:
                with main.GENERATION_STATUS_LOCK:
                    main._end_generation(generation_key)
                    main.GENERATION_PROGRESS.pop(generation_key, None)
                    main.GENERATION_STOP_REQUESTS.pop(generation_key, None)

    def test_generation_stop_noops_when_diarization_is_not_running(self) -> None:
        generation_key = ("unit_stop_idle_job", "diarization")
        with main.GENERATION_STATUS_LOCK:
            main.ACTIVE_GENERATIONS.discard(generation_key)
            main.GENERATION_PROGRESS.pop(generation_key, None)
            main.GENERATION_STOP_REQUESTS.pop(generation_key, None)

        response = self.client.post(
            "/api/outputs/unit_stop_idle_job/generation-stop/diarization",
            json={"action": "cancel"},
        )

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertFalse(payload["running"])
        self.assertFalse(payload["active"])
        self.assertFalse(payload["accepted"])
        self.assertNotIn(generation_key, main.GENERATION_STOP_REQUESTS)

    def test_generation_progress_is_limited_to_diarization(self) -> None:
        response = self.client.get("/api/outputs/unit_progress_job/generation-progress/summary")

        self.assertEqual(response.status_code, 404)

    def test_cancelled_diarization_request_cannot_overwrite_retry_progress(self) -> None:
        job_id = "unit_diarization_callback_after_request_cancel"
        generation_key = (job_id, "diarization")

        async def scenario(action):
            model_started = asyncio.Event()
            release = threading.Event()
            loop = asyncio.get_running_loop()
            report_step = None

            def wait_for_model(*_args, progress_callback):
                nonlocal report_step
                report_step = progress_callback
                loop.call_soon_threadsafe(model_started.set)
                self.assertTrue(release.wait(5))
                return []

            result = {"segments": [{"start": 0, "end": 1, "text": "hello"}], "settings": {}}
            with (
                patch.object(main, "_load_or_rebuild_job_result", return_value=(result, False)),
                patch.object(main, "load_config", return_value={"diarization": {"enabled": True}}),
                patch.object(main, "_resolve_job_audio_path", return_value=None),
                patch.object(main, "_restore_recoverable_job_audio", return_value=TEST_AUDIO_PATH),
                patch.object(main, "_delete_restored_diarization_audio") as cleanup,
                patch.object(main, "_apply_diarization_stop_to_result", return_value=False) as apply_stop,
                patch.object(main, "_require_analysis_wav_duration", return_value=1800),
                patch.object(main, "resolve_diarization_model_path", return_value=TEST_AUDIO_PATH),
                patch("pipeline.diarize.diarize_audio", side_effect=wait_for_model) as model,
            ):
                request = asyncio.create_task(main.generate_output_diarization(job_id, {}))
                await asyncio.wait_for(model_started.wait(), timeout=2)
                report_step("발화 구간 확인 중", {"completed": 5, "total": 100})
                try:
                    if action:
                        stop = await main.stop_output_generation(job_id, "diarization", {
                            "action": action, "attempt_id": main.GENERATION_PROGRESS[generation_key]["attempt_id"],
                        })
                        self.assertTrue(stop["accepted"])
                    for _ in range(2):
                        request.cancel()
                        await asyncio.sleep(0)
                    self.assertFalse(request.done())
                    self.assertIn(generation_key, main.ACTIVE_GENERATIONS)
                    cleanup.assert_not_called()
                    with self.assertRaises(HTTPException) as busy:
                        await main.generate_output_diarization(job_id, {})
                    self.assertEqual(busy.exception.status_code, 409)
                    model.assert_called_once()
                finally:
                    release.set()
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(request, 2)
                cleanup.assert_called_once()
                self.assertNotIn(generation_key, main.ACTIVE_GENERATIONS)
                self.assertEqual(apply_stop.call_count, int(bool(action)))
                progress = main.GENERATION_PROGRESS[generation_key]
                self.assertFalse(progress["active"])
                self.assertEqual(progress["status"], "deferred" if action == "defer" else "cancelled")

            with main.GENERATION_STATUS_LOCK:
                main._begin_generation(job_id, "diarization")
                try:
                    main._set_generation_progress(generation_key, 8, "새 작업 준비 중")
                    report_step("이전 작업의 늦은 알림", {"completed": 80, "total": 100})
                    progress = main.GENERATION_PROGRESS[generation_key]
                    self.assertEqual(progress["message"], "새 작업 준비 중")
                    self.assertIsNone(progress["diarization_step_progress"])
                finally:
                    main._end_generation(generation_key)

        for action in (None, "defer", "cancel"):
            with self.subTest(action=action):
                asyncio.run(scenario(action))

    def test_diarization_waiter_can_stop_before_loading_and_next_meeting_runs(self):
        waiting, cancel, entered = threading.Event(), threading.Event(), threading.Event()

        def check_stop():
            if cancel.is_set():
                raise AnalysisCancelledError()

        with ThreadPoolExecutor(max_workers=1) as executor:
            with main.DIARIZATION_EXECUTION:
                pending = executor.submit(main._run_diarization_exclusively, entered.set, check_stop, waiting.set)
                self.assertTrue(waiting.wait(2))
                cancel.set()
                with self.assertRaises(AnalysisCancelledError):
                    pending.result(timeout=2)
                self.assertFalse(entered.is_set())
            cancel.clear()
            main._run_diarization_exclusively(entered.set, check_stop, self.fail)
            self.assertTrue(entered.is_set())

    def test_manual_diarization_waits_for_automatic_job_and_cleans_restored_audio(self):
        async def scenario():
            waiting, release = asyncio.Event(), threading.Event()
            entered = threading.Event()
            loop = asyncio.get_running_loop()
            job_id = "unit_waiting_manual"
            result = {"segments": [{"start": 0, "end": 1, "text": "test"}], "settings": {}}
            report = main._record_generation_progress

            def track_progress(key, value, message, **kwargs):
                report(key, value, message, **kwargs)
                if "다른 회의" in message:
                    loop.call_soon_threadsafe(waiting.set)

            def automatic():
                entered.set()
                self.assertTrue(release.wait(5))

            with (
                patch.object(main, "_load_or_rebuild_job_result", return_value=(result, False)),
                patch.object(main, "load_config", return_value={"diarization": {"enabled": True}}),
                patch.object(main, "_resolve_job_audio_path", return_value=None),
                patch.object(main, "_restore_recoverable_job_audio", return_value=TEST_AUDIO_PATH),
                patch.object(main, "_delete_restored_diarization_audio") as cleanup,
                patch.object(main, "_require_analysis_wav_duration", return_value=1800),
                patch.object(main, "resolve_diarization_model_path", return_value=TEST_AUDIO_PATH),
                patch.object(main, "_record_generation_progress", side_effect=track_progress),
                patch("pipeline.diarize.diarize_audio") as model,
            ):
                first = loop.run_in_executor(None, main._run_diarization_exclusively, automatic, lambda: None, self.fail)
                try:
                    self.assertTrue(await asyncio.to_thread(entered.wait, 2))
                    request = asyncio.create_task(main.generate_output_diarization(job_id, {}))
                    await asyncio.wait_for(waiting.wait(), 2)
                    request.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(request, 2)
                    model.assert_not_called()
                    cleanup.assert_called_once()
                    self.assertNotIn((job_id, "diarization"), main.ACTIVE_GENERATIONS)
                finally:
                    release.set()
                    await first

        asyncio.run(scenario())

    def test_job_state_locks_release_after_concurrent_writers(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = build_job_checkpoint_paths(tmp, "mock_concurrent_writers")
            with ThreadPoolExecutor(max_workers=4) as executor:
                list(executor.map(lambda i: main._write_job_state(paths, {str(i): i}), range(12)))
            state = main._load_job_state(paths)
            self.assertEqual([state[str(i)] for i in range(12)], list(range(12)))
            self.assertNotIn(os.path.abspath(paths.state_path), main.JOB_STATE_LOCKS)

    def test_diarization_retry_starts_with_a_fresh_progress_timestamp(self) -> None:
        key = ("unit_diarization_retry_progress", "diarization")
        with main.GENERATION_STATUS_LOCK:
            main._begin_generation(*key)
            try:
                first_attempt = main.GENERATION_PROGRESS[key]["attempt_id"]
                main._set_generation_progress(key, 30, "첫 실행", diarization_step_progress={"completed": 25, "total": 100})
                main.GENERATION_PROGRESS[key]["started_at"] = "2026-12-10T09:00:00"
                main._end_generation(key)
                main._begin_generation(*key)
                progress = main.GENERATION_PROGRESS[key]
                self.assertNotEqual(progress["attempt_id"], first_attempt)
                self.assertNotEqual(progress["started_at"], "2026-12-10T09:00:00")
                self.assertEqual(progress["progress"], 0)
                self.assertIsNone(progress["diarization_step_progress"])
            finally:
                main._end_generation(key)
                main.GENERATION_PROGRESS.pop(key, None)

    def test_diarization_stop_only_applies_to_the_current_active_attempt(self) -> None:
        job_id = "unit_diarization_stop_attempt"
        key = (job_id, "diarization")
        path = f"/api/outputs/{job_id}/generation-stop/diarization"
        with main.GENERATION_STATUS_LOCK:
            main._begin_generation(*key)
            old_attempt = main.GENERATION_PROGRESS[key]["attempt_id"]
            main._end_generation(key)
            main._begin_generation(*key)
            current_attempt = main.GENERATION_PROGRESS[key]["attempt_id"]
        try:
            with patch.object(main, "_apply_diarization_stop_to_result", return_value=False) as apply_stop:
                stale_stop = self.client.post(path, json={"action": "cancel", "attempt_id": old_attempt})
                self.assertEqual(stale_stop.status_code, 409)
                self.assertEqual(stale_stop.json()["detail"], "diarization_attempt_changed")
                apply_stop.assert_not_called()
                current_stop = self.client.post(path, json={"action": "cancel", "attempt_id": current_attempt})
                self.assertTrue(current_stop.json()["accepted"])
                self.assertEqual(current_stop.json()["attempt_id"], current_attempt)
                apply_stop.assert_called_once()
                progress_path = f"/api/outputs/{job_id}/generation-progress/diarization"
                stopping = self.client.get(progress_path).json()
                self.assertEqual((stopping["attempt_id"], stopping["status"], stopping["action"]),
                                 (current_attempt, "stopping", "cancel"))
                conflicting_stop = self.client.post(path, json={"action": "defer", "attempt_id": current_attempt})
                self.assertTrue(conflicting_stop.json()["accepted"])
                self.assertEqual(conflicting_stop.json()["action"], "cancel")
                self.assertEqual(self.client.get(progress_path).json()["action"], "cancel")
                apply_stop.assert_called_once()
                with main.GENERATION_STATUS_LOCK:
                    main._set_generation_progress(key, 100, "완료", status="completed", active=False)
                already_completed = self.client.post(path, json={"action": "cancel", "attempt_id": current_attempt})
                self.assertFalse(already_completed.json()["accepted"])
                self.assertEqual(already_completed.json()["status"], "completed")
                self.assertNotIn("action", self.client.get(progress_path).json())
                apply_stop.assert_called_once()
        finally:
            with main.GENERATION_STATUS_LOCK:
                main._end_generation(key)
                main.GENERATION_PROGRESS.pop(key, None)

    def test_diarization_restore_uses_preserved_upload_source(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            job_id = "unit_restore_upload"
            config = {
                "paths": {"temp_dir": tmpdir, "ffmpeg": "ffmpeg.exe"},
                "preprocessing": {"enabled": True},
                "privacy": {"preserve_extracted_audio": True},
            }
            paths = build_job_checkpoint_paths(tmpdir, job_id)
            Path(paths.upload_dir).mkdir(parents=True, exist_ok=True)
            upload_path = Path(paths.upload_dir) / "source.mp4"
            upload_path.write_bytes(b"video")

            resolved = main._resolve_recoverable_source_path(
                config,
                job_id,
                {"sourceFile": "meeting.mp4"},
                {},
            )

        self.assertEqual(resolved, str(upload_path))

    def test_diarization_source_distinguishes_absent_wav_from_recoverable_original(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            job_id = "unit_diarization_source"
            output_dir = Path(work_dir) / "outputs"
            output_dir.mkdir()
            config = {"paths": {"temp_dir": work_dir, "output_dir": str(output_dir)}}
            url = f"/api/outputs/{job_id}/generation-diarization-source"
            headers = {"Origin": "http://tauri.localhost"}
            with patch.object(main, "load_config", return_value=config), patch.object(main, "_known_source_roots", return_value=[]):
                self.assertEqual(self.client.post(url, headers=headers).json(), {"available": None})
                (output_dir / f"{job_id}_result.json").write_text("{}", encoding="utf-8")
                self.assertEqual(self.client.post(url, headers=headers, json={"sourceFile": "meeting.mp4"}).json(), {"available": False})
                paths = build_job_checkpoint_paths(work_dir, job_id)
                upload = Path(paths.upload_dir) / "source.mp4"
                upload.parent.mkdir(parents=True)
                upload.write_bytes(b"video")
                self.assertEqual(self.client.post(url, headers=headers, json={"sourceFile": "meeting.mp4"}).json(), {"available": True})
                self.assertFalse(Path(paths.source_wav_path).exists())

    def test_diarization_source_requires_matching_contents_outside_the_job(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            root = Path(work_dir)
            output_dir = root / "outputs"
            first = root / "first"
            second = root / "second"
            for directory in (output_dir, first, second):
                directory.mkdir()
            job_id = "unit_diarization_same_filename"
            wrong_source = first / "meeting.mp4"
            wrong_source.write_bytes(b"different meeting")
            original = second / "meeting.mp4"
            original.write_bytes(_pcm_wav_fixture())
            config = {"paths": {"temp_dir": work_dir, "output_dir": str(output_dir)}}
            payload = {"sourceFile": "meeting.mp4"}
            url = f"/api/outputs/{job_id}/generation-diarization-source"
            headers = {"Origin": "http://tauri.localhost"}
            paths = build_job_checkpoint_paths(work_dir, job_id)
            with patch.object(main, "load_config", return_value=config), patch.object(
                main, "_known_source_roots", return_value=[str(first), str(second)],
            ):
                # A legacy result or caller-supplied name cannot identify an external file.
                self.assertEqual(self.client.post(url, headers=headers, json=payload).json(), {"available": False})
                main._write_job_state(paths, {"input_fingerprint": main.hash_file_contents(str(original))})
                self.assertEqual(self.client.post(url, headers=headers, json=payload).json(), {"available": True})
                self.assertEqual(main._resolve_recoverable_source_path(config, job_id, payload, {}), str(original.resolve()))

                # Re-resolve when starting generation, even if the source was available during the probe.
                original.write_bytes(b"source changed since the probe")
                self.assertIsNone(main._resolve_recoverable_source_path(config, job_id, payload, {}))
                upload = Path(paths.upload_dir) / "source.mp4"
                upload.parent.mkdir(parents=True)
                upload.write_bytes(wrong_source.read_bytes())
                self.assertEqual(self.client.post(url, headers=headers, json=payload).json(), {"available": False})

    def test_diarization_converts_only_a_verified_snapshot_when_external_source_changes(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            known_root = Path(work_dir) / "samples"
            locked_root = Path(work_dir) / "locked"
            known_root.mkdir()
            locked_root.mkdir()
            original = known_root / "meeting.mp4"
            locked = locked_root / "meeting.mp4"
            locked.write_bytes(b"different meeting")
            audio = _pcm_wav_fixture()
            original.write_bytes(audio)
            job_id = "unit_diarization_snapshot"
            config = {"paths": {"temp_dir": work_dir}}
            paths = build_job_checkpoint_paths(work_dir, job_id)
            main._write_job_state(paths, {"input_fingerprint": main.hash_file_contents(str(original))})
            payload = {"sourceFile": original.name}
            matches = main._matches_source_fingerprint

            def replace_after_copy(snapshot, fingerprint):
                original.write_bytes(b"different meeting")
                return matches(snapshot, fingerprint)

            def deny_locked_source(path, mode):
                if Path(path) == locked:
                    raise PermissionError("file is locked")
                return open(path, mode)

            def convert_snapshot(_config, _job_id, snapshot):
                self.assertNotEqual(Path(snapshot), original)
                self.assertEqual(Path(snapshot).read_bytes(), audio)
                return "restored.wav"

            with (
                patch.object(main, "_known_source_roots", return_value=[str(locked_root), str(known_root)]),
                patch.object(main, "open", side_effect=deny_locked_source, create=True),
                patch.object(main, "_matches_source_fingerprint", side_effect=replace_after_copy),
                patch.object(main, "_restore_job_audio_path_for_diarization", side_effect=convert_snapshot) as restore,
            ):
                self.assertEqual(main._restore_recoverable_job_audio(config, job_id, payload, {}, None), "restored.wav")
                self.assertIsNone(main._restore_recoverable_job_audio(config, job_id, payload, {}, None))
                restore.assert_called_once()
                self.assertFalse(Path(restore.call_args.args[2]).exists())

    def test_diarization_restore_requires_upload_source_filename(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            job_id = "unit_restore_upload_without_filename"
            config = {
                "paths": {"temp_dir": tmpdir, "ffmpeg": "ffmpeg.exe"},
                "preprocessing": {"enabled": True},
                "privacy": {"preserve_extracted_audio": True},
            }
            paths = build_job_checkpoint_paths(tmpdir, job_id)
            Path(paths.upload_dir).mkdir(parents=True, exist_ok=True)
            (Path(paths.upload_dir) / "source.mp4").write_bytes(b"video")

            resolved = main._resolve_recoverable_source_path(config, job_id, {}, {})

        self.assertIsNone(resolved)

    def test_diarization_restore_ignores_upload_with_mismatched_extension(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            job_id = "unit_restore_upload_mismatch"
            config = {
                "paths": {"temp_dir": tmpdir, "ffmpeg": "ffmpeg.exe"},
                "preprocessing": {"enabled": True},
                "privacy": {"preserve_extracted_audio": True},
            }
            paths = build_job_checkpoint_paths(tmpdir, job_id)
            Path(paths.upload_dir).mkdir(parents=True, exist_ok=True)
            (Path(paths.upload_dir) / "source.mp4").write_bytes(b"video")

            resolved = main._resolve_recoverable_source_path(
                config,
                job_id,
                {"sourceFile": "meeting.wav"},
                {},
            )

        self.assertIsNone(resolved)

    def test_diarization_restore_converts_known_sample_source(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            known_root = Path(tmpdir) / "samples"
            known_root.mkdir()
            source_path = known_root / "unit sample source.mp4"
            source_path.write_bytes(_pcm_wav_fixture())
            expected_source_path = str(source_path.resolve())
            with patch.object(main, "_known_source_roots", return_value=[str(known_root)]):
                job_id = "unit_restore_known_source"
                config = {
                    "paths": {"temp_dir": tmpdir, "ffmpeg": "ffmpeg.exe"},
                    "preprocessing": {"enabled": True},
                    "privacy": {"preserve_extracted_audio": True},
                }
                paths = build_job_checkpoint_paths(tmpdir, job_id)
                main._write_job_state(paths, {"input_fingerprint": main.hash_file_contents(str(source_path))})

                def fake_convert(input_path, output_path, ffmpeg_path, preprocessing):
                    self.assertEqual(input_path, expected_source_path)
                    self.assertEqual(ffmpeg_path, os.path.join(BACKEND_DIR, "ffmpeg.exe"))
                    self.assertTrue(preprocessing["enabled"])
                    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
                    Path(output_path).write_bytes(_pcm_wav_fixture())
                    return {"preprocessing": {"enabled": True}}

                recoverable_source = main._resolve_recoverable_source_path(
                    config,
                    job_id,
                    {"sourceFile": "unit_sample_source.mp4"},
                    {},
                )
                self.assertEqual(recoverable_source, expected_source_path)

                with patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert):
                    restored_path = main._restore_job_audio_path_for_diarization(
                        config,
                        job_id,
                        recoverable_source,
                    )

                self.assertEqual(restored_path, paths.source_wav_path)
                self.assertEqual(Path(restored_path).read_bytes(), _pcm_wav_fixture())
                state = load_json_checkpoint(paths.state_path)
                self.assertTrue(state["source_wav_restored"])
                self.assertEqual(state["source_filename"], source_path.name)

    def test_diarization_restore_uses_original_preprocessing_config(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            source_path = Path(tmpdir) / "meeting.mp4"
            source_path.write_bytes(_pcm_wav_fixture())
            job_id = "unit_restore_original_preprocessing"
            config = {
                "paths": {"temp_dir": tmpdir, "ffmpeg": "ffmpeg.exe"},
                "preprocessing": {"enabled": True, "normalize_audio": True},
                "privacy": {"preserve_extracted_audio": True},
            }
            paths = build_job_checkpoint_paths(tmpdir, job_id)
            atomic_write_json(paths.state_path, {
                "preprocessing_config": {"enabled": False, "normalize_audio": False},
            })

            def fake_convert(_input_path, output_path, _ffmpeg_path, preprocessing):
                self.assertEqual(preprocessing, {"enabled": False, "normalize_audio": False})
                Path(output_path).parent.mkdir(parents=True, exist_ok=True)
                Path(output_path).write_bytes(_pcm_wav_fixture())
                return {"preprocessing": preprocessing}

            with patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert):
                restored_path = main._restore_job_audio_path_for_diarization(
                    config,
                    job_id,
                    str(source_path),
                )

            self.assertEqual(restored_path, paths.source_wav_path)
            state = load_json_checkpoint(paths.state_path)
            self.assertEqual(state["preprocessing_config"], {"enabled": False, "normalize_audio": False})
            self.assertEqual(state["preprocessing_applied"], {"enabled": False, "normalize_audio": False})

    def test_known_source_roots_do_not_include_project_root(self) -> None:
        project_root = os.path.abspath(os.path.dirname(BACKEND_DIR))

        self.assertNotIn(project_root, main._known_source_roots())

    def test_diarization_restore_ignores_non_media_sources(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            known_root = Path(tmpdir) / "samples"
            known_root.mkdir()
            (known_root / "meeting.txt").write_text("not media", encoding="utf-8")
            config = {
                "paths": {"temp_dir": tmpdir, "ffmpeg": "ffmpeg.exe"},
                "preprocessing": {"enabled": True},
                "privacy": {"preserve_extracted_audio": True},
            }

            with patch.object(main, "_known_source_roots", return_value=[str(known_root)]):
                resolved = main._resolve_recoverable_source_path(
                    config,
                    "unit_restore_non_media",
                    {"sourceFile": "meeting.txt"},
                    {},
                )

        self.assertIsNone(resolved)

    def test_diarization_generation_omits_audio_output_when_restored_wav_is_deleted(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            job_id = "unit_diarization_restore_delete"
            attempt_id = "180cabb5-781b-4edc-91a3-052cbe78ac95"
            output_dir = os.path.join(tmpdir, "outputs")
            temp_dir = os.path.join(tmpdir, "temp")
            os.makedirs(output_dir, exist_ok=True)
            config = {
                "paths": {
                    "temp_dir": temp_dir,
                    "output_dir": output_dir,
                    "ffmpeg": "ffmpeg.exe",
                    "diarization_model": "model",
                },
                "preprocessing": {"enabled": True},
                "privacy": {
                    "preserve_extracted_audio": False,
                    "save_original_audio_copy": True,
                },
                "diarization": {"enabled": True},
            }
            paths = build_job_checkpoint_paths(temp_dir, job_id)
            Path(paths.upload_dir).mkdir(parents=True, exist_ok=True)
            (Path(paths.upload_dir) / "source.mp4").write_bytes(_pcm_wav_fixture())
            result_path = Path(output_dir) / f"{job_id}_result.json"
            result_path.write_text(json.dumps({
                "job_id": job_id,
                "source_file": "meeting.mp4",
                "stage_elapsed_ms": {"transcript": 74000},
                "raw_stt_segments": [{"start": 0.0, "end": 5.0, "text": "hello", "speaker": "Speaker"}],
                "segments": [{"start": 0.0, "end": 5.0, "text": "hello", "speaker": "Speaker"}],
                "summary": {"generation_status": {}},
                "settings": {"diarization": False},
            }, ensure_ascii=False), encoding="utf-8")

            def fake_convert(_input_path, output_path, _ffmpeg_path, preprocessing=None):
                Path(output_path).parent.mkdir(parents=True, exist_ok=True)
                Path(output_path).write_bytes(_pcm_wav_fixture())
                return {"preprocessing": {}}

            with (
                patch.object(main, "load_config", return_value=config),
                patch.object(main, "resolve_diarization_model_path", return_value=TEST_AUDIO_PATH),
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=5.0),
                patch("pipeline.diarize.diarize_audio", return_value=[{"start": 0.0, "end": 5.0, "speaker": "화자000"}]),
                patch("pipeline.align_speakers.align_segments_with_speakers", return_value=[
                    {"start": 0.0, "end": 5.0, "text": "hello", "speaker": "화자000"},
                ]),
                patch("pipeline.export_txt.export_txt"),
                patch.object(main, "_refresh_summary_exports", side_effect=lambda _job_id, _result_data: main._result_outputs(_job_id)),
            ):
                response = self.client.post(
                    f"/api/outputs/{job_id}/generate-diarization",
                    json={"sourceFile": "meeting.mp4", "attempt_id": attempt_id},
                )

            self.assertEqual(response.status_code, 200, response.text)
            progress = self.client.get(f"/api/outputs/{job_id}/generation-progress/diarization").json()
            self.assertEqual(progress["attempt_id"], attempt_id)
            payload = response.json()
            self.assertNotIn("audio", payload["outputs"])
            self.assertEqual(payload["stage_elapsed_ms"]["transcript"], 74000)
            self.assertGreaterEqual(payload["stage_elapsed_ms"]["diarization"], 0)
            self.assertEqual(load_json_checkpoint(result_path)["stage_elapsed_ms"], payload["stage_elapsed_ms"])
            self.assertFalse(Path(paths.source_wav_path).exists())
            state = load_json_checkpoint(paths.state_path)
            self.assertTrue(state["source_wav_deleted"])

    def test_diarization_stop_during_export_is_not_marked_completed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            job_id = "unit_diarization_stop_during_export"
            output_dir = os.path.join(tmpdir, "outputs")
            temp_dir = os.path.join(tmpdir, "temp")
            os.makedirs(output_dir, exist_ok=True)
            config = {
                "paths": {
                    "temp_dir": temp_dir,
                    "output_dir": output_dir,
                    "ffmpeg": "ffmpeg.exe",
                    "diarization_model": "model",
                },
                "preprocessing": {"enabled": True},
                "privacy": {"preserve_extracted_audio": True},
                "diarization": {"enabled": True},
            }
            result_path = Path(output_dir) / f"{job_id}_result.json"
            result_path.write_text(json.dumps({
                "job_id": job_id,
                "source_file": "meeting.wav",
                "raw_stt_segments": [{"start": 0.0, "end": 5.0, "text": "raw hello", "speaker": "SPEAKER_00"}],
                "segments": [{"start": 0.0, "end": 5.0, "text": "raw hello", "speaker": "SPEAKER_00"}],
                "summary": {
                    "speaker_context_summaries": [{"speaker": "SPEAKER_00", "summary": "old speaker summary"}],
                    "participant_summaries": [{"participant": "참석자01", "summary": "old participant summary"}],
                    "generation_status": {"speaker_context_summaries": "completed"},
                },
                "settings": {"diarization": False},
            }, ensure_ascii=False), encoding="utf-8")

            with (
                patch.object(main, "load_config", return_value=config),
                patch.object(main, "_resolve_job_audio_path", return_value=TEST_AUDIO_PATH),
                patch.object(main, "resolve_diarization_model_path", return_value=TEST_AUDIO_PATH),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=5.0),
                patch("pipeline.diarize.diarize_audio", return_value=[{"start": 0.0, "end": 5.0, "speaker": "SPEAKER_01"}]),
                patch("pipeline.align_speakers.align_segments_with_speakers", return_value=[
                    {"start": 0.0, "end": 5.0, "text": "diarized hello", "speaker": "SPEAKER_01"},
                ]),
                patch.object(
                    main,
                    "_refresh_transcript_and_summary_exports",
                    side_effect=main.HTTPException(status_code=409, detail=main.DETAIL_DIARIZATION_CANCELLED),
                ),
                patch.object(main.logging, "exception"),
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-diarization")

            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual(response.json()["detail"], main.DETAIL_DIARIZATION_CANCELLED)
            result_data = json.loads(result_path.read_text(encoding="utf-8"))
            self.assertFalse(result_data["settings"]["diarization"])
            self.assertTrue(result_data["settings"]["diarization_requested"])
            self.assertEqual(result_data["settings"]["diarization_generation_status"], "cancelled")
            self.assertEqual(result_data["segments"][0]["text"], "raw hello")
            self.assertEqual(result_data["summary"]["speaker_context_summaries"], [])
            self.assertEqual(result_data["summary"]["participant_summaries"], [])
            self.assertEqual(result_data["summary"]["generation_status"]["speaker_context_summaries"], "not_started")

    def test_generation_progress_prunes_inactive_entries(self) -> None:
        with main.GENERATION_STATUS_LOCK:
            original_progress = dict(main.GENERATION_PROGRESS)
            original_active = set(main.ACTIVE_GENERATIONS)
            main.GENERATION_PROGRESS.clear()
            main.ACTIVE_GENERATIONS.clear()
            try:
                for index in range(main.GENERATION_PROGRESS_MAX_ENTRIES + 5):
                    main.GENERATION_PROGRESS[(f"old_{index}", "diarization")] = {
                        "active": False,
                        "inactive_at_epoch": 0.0,
                        "updated_at_epoch": 0.0,
                    }
                main.GENERATION_PROGRESS[("active_job", "diarization")] = {
                    "active": True,
                    "updated_at_epoch": 0.0,
                }

                main._prune_generation_progress_locked(now=main.GENERATION_PROGRESS_TTL_SECONDS + 1.0)

                self.assertEqual(set(main.GENERATION_PROGRESS), {("active_job", "diarization")})
            finally:
                main.GENERATION_PROGRESS.clear()
                main.GENERATION_PROGRESS.update(original_progress)
                main.ACTIVE_GENERATIONS.clear()
                main.ACTIVE_GENERATIONS.update(original_active)

    def test_settings_and_model_status(self) -> None:
        settings_response = self.client.get("/api/settings")
        models_response = self.client.get("/api/models/status")

        self.assertEqual(settings_response.status_code, 200)
        self.assertEqual(models_response.status_code, 200)
        self.assertIn("processing", settings_response.json())
        self.assertIn("models", models_response.json())
        self.assertIsInstance(models_response.json()["models"], list)
        model_keys = {model["key"] for model in models_response.json()["models"]}
        self.assertIn("stt_faster_whisper", model_keys)
        self.assertIn("llm", model_keys)
        self.assertNotIn("stt_primary", model_keys)
        stt_model = next(model for model in models_response.json()["models"] if model["key"] == "stt_faster_whisper")
        diarization_model = next(model for model in models_response.json()["models"] if model["key"] == "diarization")
        self.assertEqual(stt_model["install_url"], "https://huggingface.co/Systran/faster-whisper-large-v3")
        self.assertEqual(diarization_model["install_url"], "https://huggingface.co/pyannote/speaker-diarization-community-1")
        llm_model = next(model for model in models_response.json()["models"] if model["key"] == "llm")
        configured_model = settings_response.json()["summary"]["model"]
        self.assertEqual(llm_model["configured_model"], configured_model)
        self.assertEqual(llm_model["install_command"], f"ollama run {configured_model}")
        self.assertEqual(
            llm_model["install_url"],
            f"https://ollama.com/library/{configured_model.replace(':', '%3A')}",
        )
        install_commands = {option["command"] for option in llm_model["install_options"] if option.get("command")}
        self.assertIn("ollama run gemma4:e2b", install_commands)
        self.assertIn("ollama run gemma4:e4b", install_commands)
        option_models = {option["model"] for option in llm_model["install_options"] if option.get("model")}
        self.assertIn("gemma4:e2b", option_models)
        self.assertIn("gemma4:e4b", option_models)
        self.assertEqual(settings_response.json()["stt"]["device"], "cpu")
        self.assertIn("stt_device_status", models_response.json())
        self.assertIn("system_profile", models_response.json())
        self.assertIn("summary_model_recommendation", models_response.json())

    def test_repository_default_config_matches_canonical_generation_defaults(self) -> None:
        repository_config = json.loads((Path(BACKEND_DIR) / "config.json").read_text(encoding="utf-8"))
        normalized_defaults = main.normalize_app_config({})

        self.assertTrue(repository_config["diarization"]["enabled"])
        self.assertTrue(repository_config["diarization"]["generate_during_analysis"])
        self.assertEqual(repository_config["summary"]["model"], "gemma4:e2b")
        self.assertEqual(repository_config["summary"]["user_models"], [])
        self.assertFalse(repository_config["privacy"]["auto_save_hwpx_copy"])
        self.assertEqual(
            repository_config["diarization"]["enabled"],
            normalized_defaults["diarization"]["enabled"],
        )
        self.assertEqual(
            repository_config["diarization"]["generate_during_analysis"],
            normalized_defaults["diarization"]["generate_during_analysis"],
        )
        self.assertEqual(repository_config["summary"]["model"], normalized_defaults["summary"]["model"])

    def test_summary_model_recommendation_prefers_4b_for_roomy_pc(self) -> None:
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "paths": {},
        })

        recommendation = main._summary_model_recommendation(config, 15.9)

        self.assertEqual(recommendation["model"], "gemma4:e4b")
        self.assertEqual(recommendation["basis"], "memory")
        self.assertIn("약 16GB", recommendation["message"])

    def test_summary_model_recommendation_prefers_light_model_for_low_memory(self) -> None:
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e4b"},
            "paths": {},
        })

        recommendation = main._summary_model_recommendation(config, 8.0)

        self.assertEqual(recommendation["model"], "gemma4:e2b")
        self.assertEqual(recommendation["basis"], "memory")

    def test_update_settings_volume_switch_preserves_other_preprocessing_options(self) -> None:
        config_ref = main.normalize_app_config({
            "preprocessing": {"enabled": True, "normalize_audio": True, "normalization_mode": "auto", "noise_gate": False, "denoise": False, "trim_silence": False},
        })
        def save(config, config_path="config.json"):
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))
        with patch.object(main, "load_config", side_effect=lambda: copy.deepcopy(config_ref)), patch.object(main, "save_config", side_effect=save):
            off = self.client.patch("/api/settings", json={"preprocessing": {"normalize_audio": False}})
            self.assertEqual(off.status_code, 200)
            self.assertIsNone(resolve_preprocessing_plan("unused", "unused", config_ref["preprocessing"])["audio_filter"])
            on = self.client.patch("/api/settings", json={"preprocessing": {"enabled": True, "normalize_audio": True}})
            self.assertEqual(on.status_code, 200)
            with patch("pipeline.audio_preprocess._probe_mean_volume", return_value=-25):
                self.assertTrue(resolve_preprocessing_plan("unused", "unused", config_ref["preprocessing"])["audio_filters"])
            self.assertEqual(config_ref["preprocessing"], {"enabled": True, "normalize_audio": True, "normalization_mode": "auto", "noise_gate": False, "denoise": False, "trim_silence": False})

    def test_update_settings_accepts_summary_model_name(self) -> None:
        config_ref = main.normalize_app_config({
            "paths": {"stt_model": "../models/faster-whisper-large-v3"},
            "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
            "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
            "preprocessing": {"enabled": True, "normalize_audio": True, "normalization_mode": "auto"},
            "diarization": {"enabled": False},
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "privacy": {"preserve_extracted_audio": True},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
        ):
            response = self.client.patch(
                "/api/settings",
                json={"summary": {"provider": "ollama", "model": "llama3.2:3b"}},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["summary"]["provider"], "ollama")
        self.assertEqual(response.json()["summary"]["model"], "llama3.2:3b")
        user_models = response.json()["summary"]["user_models"]
        self.assertIn("llama3.2:3b", {option["model"] for option in user_models})

    def test_update_settings_rejects_cloud_summary_model_without_saving(self) -> None:
        config_ref = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "paths": {},
        })
        before = copy.deepcopy(config_ref)

        for cloud_model in ("gpt-oss:120b-cloud", "glm-4.6:cloud"):
            with (
                self.subTest(model=cloud_model),
                patch("main.load_config", return_value=config_ref),
                patch("main.save_config") as save_config,
            ):
                response = self.client.patch("/api/settings", json={"summary": {"model": cloud_model}})

            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.json()["detail"], "summary_model_not_local")
            save_config.assert_not_called()
        self.assertEqual(config_ref, before)
        self.assertEqual(config_ref["summary"]["model"], "gemma4:e2b")
        self.assertNotIn("gpt-oss:120b-cloud", {option["model"] for option in config_ref["summary"].get("user_models", [])})

    def test_start_ollama_pull_rejects_cloud_model_before_pulling(self) -> None:
        with (
            patch.object(main, "_ollama_executable_available", return_value=True),
            patch.object(main, "_remember_summary_model") as remember_model,
            patch.object(main, "_start_ollama_pull") as start_pull,
        ):
            response = self.client.post("/api/models/ollama/pull", json={"model": "gpt-oss:120b-cloud"})

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"], "summary_model_not_local")
        remember_model.assert_not_called()
        start_pull.assert_not_called()

    def test_cloud_model_added_earlier_can_still_be_forgotten(self) -> None:
        # Removal keeps the plain name check, so the refusal never traps a cloud model in the list.
        self.assertEqual(main._validate_ollama_model_name("gpt-oss:120b-cloud"), "gpt-oss:120b-cloud")
        with patch.object(main, "_forget_summary_model", return_value={"ok": True}) as forget:
            response = self.client.delete("/api/models/ollama/model", params={"model": "gpt-oss:120b-cloud"})

        self.assertEqual(response.status_code, 200, response.text)
        forget.assert_called_once_with("gpt-oss:120b-cloud")

    def test_model_status_never_offers_cloud_models_as_installed(self) -> None:
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "paths": {},
        })
        inventory = model_manager.OllamaModelInventory(True, ("gemma4:e2b", "gpt-oss:120b-cloud", "glm-4.6:cloud"))

        with patch("model_manager.read_ollama_model_inventory", return_value=inventory):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        self.assertEqual(llm_model["installed_model"], "gemma4:e2b")
        self.assertEqual(llm_model["installed_models"], ["gemma4:e2b"])

    def test_model_status_hides_local_looking_alias_of_a_remote_model(self) -> None:
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "notes:latest"},
            "paths": {},
        })
        inventory = model_manager.OllamaModelInventory(True, ("gemma4:e2b", "notes:latest"), ("notes:latest",))

        with patch("model_manager.read_ollama_model_inventory", return_value=inventory):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        self.assertFalse(llm_model["installed"])
        self.assertNotIn("notes:latest", llm_model["installed_models"])
        self.assertIn("gemma4:e2b", llm_model["installed_models"])

    def test_summary_readiness_refuses_models_and_hosts_off_this_pc_up_front(self) -> None:
        local_inventory = model_manager.OllamaModelInventory(True, ("gemma4:e2b",))
        cases = [
            ("gpt-oss:120b-cloud", True, local_inventory, "summary_model_not_local"),
            ("notes:latest", True, model_manager.OllamaModelInventory(True, ("notes:latest",), ("notes:latest",)), "summary_model_not_local"),
            ("gemma4:e2b", False, local_inventory, "summary_runtime_not_local"),
        ]
        for model, host_is_local, inventory, reason in cases:
            config = main.normalize_app_config({"summary": {"enabled": True, "model": model}, "paths": {}})
            with (
                self.subTest(model=model, host_is_local=host_is_local),
                patch.object(main, "ollama_host_is_local", return_value=host_is_local),
                patch.object(main, "ollama_executable_available", return_value=True),
                patch.object(main, "wait_for_ollama_preparation", return_value=True) as prepare,
                patch.object(main, "read_ollama_model_inventory", return_value=inventory),
            ):
                readiness = main._summary_model_readiness(config)

            self.assertFalse(readiness["ready"])
            self.assertEqual(readiness["reason"], reason)
            self.assertEqual(readiness["message"], main.failure_for_code(reason).user_message)
            if reason == "summary_runtime_not_local" or model.endswith("-cloud"):
                prepare.assert_not_called()

        config = main.normalize_app_config({"summary": {"enabled": True, "model": "gemma4:e2b"}, "paths": {}})
        with (
            patch.object(main, "ollama_host_is_local", return_value=True),
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "wait_for_ollama_preparation", return_value=True),
            patch.object(main, "read_ollama_model_inventory", return_value=local_inventory),
        ):
            self.assertTrue(main._summary_model_readiness(config)["ready"])

    def test_model_delete_refuses_cloud_replacement(self) -> None:
        with patch.object(main, "_remove_ollama_model") as remove_model:
            response = self.client.delete(
                "/api/models/ollama/model",
                params={"model": "gemma4:e4b", "delete_files": "true", "replacement_model": "gpt-oss:120b-cloud"},
            )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"], "summary_model_not_local")
        remove_model.assert_not_called()

    def test_model_status_treats_configured_cloud_model_as_not_ready(self) -> None:
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gpt-oss:120b-cloud"},
            "paths": {},
        })
        inventory = model_manager.OllamaModelInventory(True, ("gpt-oss:120b-cloud",))

        with patch("model_manager.read_ollama_model_inventory", return_value=inventory):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        self.assertFalse(llm_model["installed"])
        self.assertEqual(llm_model["installed_model"], "")
        self.assertEqual(llm_model["installed_models"], [])

    def test_normalize_app_config_migrates_legacy_gemma4_short_tags(self) -> None:
        config = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:2b",
                "model_options": [
                    {"model": "gemma4:2b", "command": "ollama run gemma4:2b"},
                    {"model": "gemma4:4b", "command": "ollama run gemma4:4b"},
                ],
                "user_models": [{"model": "gemma4:4b"}],
            },
            "paths": {},
        })

        self.assertEqual(config["summary"]["model"], "gemma4:e2b")
        option_models = {option["model"] for option in config["summary"]["model_options"]}
        self.assertEqual(option_models, {"gemma4:e2b", "gemma4:e4b"})
        option_commands = {option["command"] for option in config["summary"]["model_options"]}
        self.assertIn("ollama run gemma4:e2b", option_commands)
        self.assertIn("ollama run gemma4:e4b", option_commands)
        self.assertEqual(config["summary"]["user_models"][0]["model"], "gemma4:e4b")

    def test_model_status_lists_direct_summary_model_after_save(self) -> None:
        config = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "llama3.2:3b",
                "user_models": [{"model": "llama3.2:3b", "label": "직접 입력", "managed_by_app": True}],
            },
            "paths": {},
        })

        with (
            patch("model_manager.read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("llama3.2:3b",))),
            patch("model_manager.ollama_executable_available", return_value=True),
        ):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        self.assertTrue(llm_model["installed"])
        self.assertTrue(llm_model["ollama_available"])
        self.assertEqual(llm_model["installed_model"], "llama3.2:3b")
        self.assertIn("llama3.2:3b", llm_model["installed_models"])
        self.assertIn("llama3.2:3b", {option["model"] for option in llm_model["install_options"] if option.get("model")})

    def test_model_status_reports_missing_ollama_runtime_separately(self) -> None:
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "paths": {},
        })

        with (
            patch("model_manager.read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(False)),
            patch("model_manager.ollama_executable_available", return_value=False),
        ):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        self.assertFalse(llm_model["installed"])
        self.assertFalse(llm_model["ollama_available"])

    def test_model_status_tracks_installed_ollama_models_without_showing_unregistered_cards(self) -> None:
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "paths": {},
        })

        with patch("model_manager.read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("llama3.2:3b",))):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        self.assertIn("llama3.2:3b", llm_model["installed_models"])
        visible_options = [option for option in llm_model["install_options"] if option.get("model") == "llama3.2:3b"]
        self.assertEqual(visible_options, [])

    def test_model_status_normalizes_installed_ollama_aliases(self) -> None:
        config = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "model_options": [
                    {"model": "gemma4:e2b", "label": "2B"},
                    {"model": "gemma4:e4b", "label": "4B"},
                ],
            },
            "paths": {},
        })

        with patch("model_manager.read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("gemma4:2b",))):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        option_models = [option["model"] for option in llm_model["install_options"] if option.get("model")]
        self.assertIn("gemma4:e2b", option_models)
        self.assertNotIn("gemma4:2b", option_models)
        self.assertIn("gemma4:e2b", llm_model["installed_models"])

    def test_update_settings_accepts_diarization_auto_generation_flag(self) -> None:
        config_ref = main.normalize_app_config({
            "paths": {"stt_model": "../models/faster-whisper-large-v3"},
            "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
            "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
            "preprocessing": {"enabled": True, "normalize_audio": True, "normalization_mode": "auto"},
            "diarization": {"enabled": False, "generate_during_analysis": False},
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "privacy": {"preserve_extracted_audio": True},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
        ):
            response = self.client.patch(
                "/api/settings",
                json={"diarization": {"generate_during_analysis": True}},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["diarization"]["enabled"])
        self.assertTrue(response.json()["diarization"]["generate_during_analysis"])

    def test_analysis_request_diarization_mode_is_applied_per_job(self) -> None:
        auto_config = {"diarization": {"enabled": False, "generate_during_analysis": False}}
        manual_config = {"diarization": {"enabled": True, "generate_during_analysis": True}}

        main._apply_analysis_request_diarization_mode(auto_config, True)
        main._apply_analysis_request_diarization_mode(manual_config, False)

        self.assertTrue(auto_config["diarization"]["enabled"])
        self.assertTrue(auto_config["diarization"]["generate_during_analysis"])
        self.assertTrue(manual_config["diarization"]["enabled"])
        self.assertFalse(manual_config["diarization"]["generate_during_analysis"])

    def test_update_settings_clamps_audio_auto_save_when_audio_not_preserved(self) -> None:
        config_ref = main.normalize_app_config({
            "paths": {"stt_model": "../models/faster-whisper-large-v3"},
            "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
            "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
            "preprocessing": {"enabled": True, "normalize_audio": True, "normalization_mode": "auto"},
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "privacy": {"preserve_extracted_audio": True, "auto_save_audio_copy": True},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
        ):
            response = self.client.patch(
                "/api/settings",
                json={"privacy": {"preserve_extracted_audio": False, "auto_save_audio_copy": True}},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(response.json()["privacy"]["preserve_extracted_audio"])
        self.assertFalse(response.json()["privacy"]["auto_save_audio_copy"])
        self.assertFalse(config_ref["privacy"]["auto_save_audio_copy"])

    def test_normalize_app_config_clamps_audio_auto_save_when_audio_not_preserved(self) -> None:
        config = main.normalize_app_config({
            "privacy": {"preserve_extracted_audio": False, "auto_save_audio_copy": True},
            "paths": {},
        })

        self.assertFalse(config["privacy"]["preserve_extracted_audio"])
        self.assertFalse(config["privacy"]["auto_save_audio_copy"])

    def test_start_ollama_pull_accepts_manual_user_action(self) -> None:
        with (
            patch.object(main, "_ollama_executable_available", return_value=True),
            patch.object(main, "_remember_summary_model") as remember_model,
            patch.object(main, "_start_ollama_pull", return_value={
                "model": "llama3.2:3b",
                "active": True,
                "status": "running",
                "message": "llama3.2:3b 모델을 받는 중입니다.",
            }) as start_pull,
        ):
            response = self.client.post("/api/models/ollama/pull", json={"model": "llama3.2:3b"})

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "running")
        remember_model.assert_called_once_with("llama3.2:3b", managed_by_app=True)
        start_pull.assert_called_once_with("llama3.2:3b")

    def test_start_ollama_pull_reports_missing_ollama_without_registering_model(self) -> None:
        with (
            patch.object(main, "_ollama_executable_available", return_value=False),
            patch.object(main, "_remember_summary_model") as remember_model,
            patch.object(main, "_start_ollama_pull") as start_pull,
            patch.object(main, "_support_contact_email", return_value="ecomarine@korea.kr"),
        ):
            response = self.client.post("/api/models/ollama/pull", json={"model": "gemma4:e2b"})

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["model"], "gemma4:e2b")
        self.assertFalse(payload["active"])
        self.assertEqual(payload["status"], "failed")
        self.assertEqual(payload["error"], "ollama executable not found")
        self.assertIn("요약 프로그램(Ollama)", payload["message"])
        self.assertIn("ecomarine@korea.kr", payload["message"])
        remember_model.assert_not_called()
        start_pull.assert_not_called()

    def test_ollama_runtime_status_reports_idle_download_target(self) -> None:
        with main.OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
            main.OLLAMA_RUNTIME_DOWNLOAD_STATUS.pop(main.OLLAMA_RUNTIME_DOWNLOAD_KEY, None)

        with patch.object(main, "find_embedded_ollama_executable", return_value=""):
            response = self.client.get("/api/models/ollama/runtime-status")

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertFalse(payload["available"])
        self.assertFalse(payload["active"])
        self.assertEqual(payload["status"], "idle")
        self.assertIn("ollama-windows-amd64.zip", payload["download_url"])
        self.assertTrue(payload["target_path"].endswith(os.path.join("runtime", "ollama")))

    def test_start_ollama_runtime_download_endpoint_uses_runtime_worker(self) -> None:
        with patch.object(main, "_start_ollama_runtime_download", return_value={
            "key": main.OLLAMA_RUNTIME_DOWNLOAD_KEY,
            "available": False,
            "active": True,
            "status": "starting",
            "message": "요약 프로그램 받기를 시작합니다.",
        }) as start_download:
            response = self.client.post("/api/models/ollama/runtime/download")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "starting")
        start_download.assert_called_once_with()

    def test_start_ollama_runtime_download_requires_desktop_token_when_configured(self) -> None:
        with (
            patch.object(main, "DESKTOP_ACTION_TOKEN", "secret"),
            patch.object(main, "_start_ollama_runtime_download", return_value={"status": "starting"}) as start_download,
        ):
            response = self.client.post("/api/models/ollama/runtime/download")

        self.assertEqual(response.status_code, 403, response.text)
        start_download.assert_not_called()

    def test_start_ollama_runtime_download_accepts_desktop_token(self) -> None:
        with (
            patch.object(main, "DESKTOP_ACTION_TOKEN", "secret"),
            patch.object(main, "_start_ollama_runtime_download", return_value={"status": "starting"}) as start_download,
        ):
            response = self.client.post(
                "/api/models/ollama/runtime/download",
                headers={main.DESKTOP_ACTION_TOKEN_HEADER: "secret"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "starting")
        start_download.assert_called_once_with()

    def test_ollama_follow_up_starts_once_and_cannot_restart_after_stop(self) -> None:
        speech_id = "a" * 32
        path = "/api/models/ollama/runtime/download"
        params = {"speech_download_id": speech_id}
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.dict(main.MODEL_DOWNLOAD_STATUS, {"stt_faster_whisper": {
                "key": "stt_faster_whisper", "status": "completed", "active": False, "download_id": speech_id,
            }}, clear=True),
            patch.dict(main.OLLAMA_RUNTIME_DOWNLOAD_STATUS, {}, clear=True),
            patch.object(main, "find_embedded_ollama_executable", return_value=""),
            patch.object(main, "_resolve_ollama_runtime_download_target", return_value=(Path(folder), "")),
            patch.object(main.UPDATE_REQUEST_ACTIVITY, "start_background") as start_worker,
        ):
            with ThreadPoolExecutor(max_workers=2) as executor:
                replies = list(executor.map(lambda _: self.client.post(path, params=params), range(2)))
            for reply in replies:
                self.assertEqual(reply.status_code, 200, reply.text)
                self.assertTrue(reply.json()["active"])
            start_worker.assert_called_once_with(main._run_ollama_runtime_download, Path(folder))

            # The first response could have been lost after admission. The caller retries after Stop.
            self.assertEqual(self.client.post("/api/models/ollama/runtime/stop").json()["status"], "cancelling")
            during_stop = self.client.post(path, params=params)
            self.assertEqual(during_stop.json()["status"], "cancelling")
            main._mark_ollama_runtime_cancelled(folder)
            after_stop = self.client.post(path, params=params)
            self.assertEqual(after_stop.status_code, 200, after_stop.text)
            self.assertEqual(after_stop.json()["status"], "cancelled")
            self.assertEqual(start_worker.call_count, 1)

            self.assertEqual(self.client.post(path, params={"speech_download_id": "b" * 32}).status_code, 409)
            self.assertEqual(start_worker.call_count, 1)
            # An explicit click in Settings can still resume a cancelled download.
            self.assertEqual(self.client.post(path).json()["status"], "starting")
            self.assertEqual(start_worker.call_count, 2)

    def test_stop_ollama_runtime_download_marks_cancelling(self) -> None:
        with main.OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
            main.OLLAMA_RUNTIME_DOWNLOAD_STATUS[main.OLLAMA_RUNTIME_DOWNLOAD_KEY] = {
                "key": main.OLLAMA_RUNTIME_DOWNLOAD_KEY,
                "available": False,
                "active": True,
                "status": "running",
                "message": "요약 프로그램을 받는 중입니다.",
                "target_path": r"C:\temp\lmo_audio\runtime\ollama",
                "executable_path": "",
                "started_at": "",
                "updated_at": "",
                "error": "",
                "downloaded_bytes": 1,
                "expected_bytes": 10,
                "cancel_requested": False,
            }
        try:
            with patch.object(main, "find_embedded_ollama_executable", return_value=""):
                response = self.client.post("/api/models/ollama/runtime/stop")
        finally:
            with main.OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
                main.OLLAMA_RUNTIME_DOWNLOAD_STATUS.pop(main.OLLAMA_RUNTIME_DOWNLOAD_KEY, None)

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertTrue(payload["active"])
        self.assertEqual(payload["status"], "cancelling")
        self.assertTrue(payload["cancel_requested"])

    def test_ollama_runtime_download_target_falls_back_to_local_appdata(self) -> None:
        portable_target = Path(r"C:\blocked\lmo_audio\runtime\ollama")
        local_target = Path(r"C:\Users\User\AppData\Local\LMO_audio\runtime\ollama")

        def fake_preflight(target: Path) -> str:
            if target == portable_target:
                return "portable blocked"
            if target == local_target:
                return ""
            return "unexpected target"

        with (
            patch.object(main, "_ollama_runtime_target_candidates", return_value=[portable_target, local_target]),
            patch.object(main, "_prepare_first_runtime_download_cache"),
            patch.object(main, "_ollama_runtime_download_preflight", side_effect=fake_preflight),
        ):
            target, error = main._resolve_ollama_runtime_download_target()

        self.assertEqual(target, local_target)
        self.assertEqual(error, "")

    def test_safe_extract_ollama_runtime_zip_rejects_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            zip_path = Path(tmp) / "unsafe.zip"
            extract_dir = Path(tmp) / "extract"
            outside_path = Path(tmp) / "evil.txt"
            with zipfile.ZipFile(zip_path, "w") as archive:
                archive.writestr("../evil.txt", "escape")

            with zipfile.ZipFile(zip_path) as archive:
                with self.assertRaisesRegex(RuntimeError, "unsafe path"):
                    main._safe_extract_zip(archive, extract_dir)

            self.assertFalse(outside_path.exists())

    def test_safe_extract_ollama_runtime_zip_rejects_too_many_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            zip_path = Path(tmp) / "too_many.zip"
            extract_dir = Path(tmp) / "extract"
            with zipfile.ZipFile(zip_path, "w") as archive:
                archive.writestr("ollama/ollama.exe", "fake")
                archive.writestr("ollama/ollama.dll", "fake")

            with (
                patch.object(main, "OLLAMA_RUNTIME_MAX_ZIP_MEMBERS", 1),
                zipfile.ZipFile(zip_path) as archive,
            ):
                with self.assertRaisesRegex(RuntimeError, "too many files"):
                    main._safe_extract_zip(archive, extract_dir)

    def test_safe_extract_ollama_runtime_zip_rejects_large_uncompressed_size(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            zip_path = Path(tmp) / "too_large.zip"
            extract_dir = Path(tmp) / "extract"
            with zipfile.ZipFile(zip_path, "w") as archive:
                archive.writestr("ollama/ollama.exe", "fake exe")

            with (
                patch.object(main, "OLLAMA_RUNTIME_MAX_EXTRACTED_BYTES", 3),
                zipfile.ZipFile(zip_path) as archive,
            ):
                with self.assertRaisesRegex(RuntimeError, "too large"):
                    main._safe_extract_zip(archive, extract_dir)

    def test_download_ollama_runtime_zip_rejects_checksum_mismatch(self) -> None:
        class FakeResponse:
            def __init__(self, payload: bytes) -> None:
                self.payload = payload
                self.offset = 0
                self.headers = {"Content-Length": str(len(payload))}

            def __enter__(self):
                return self

            def __exit__(self, _exc_type, _exc, _traceback) -> None:
                return None

            def read(self, size: int) -> bytes:
                if self.offset >= len(self.payload):
                    return b""
                chunk = self.payload[self.offset:self.offset + size]
                self.offset += len(chunk)
                return chunk

        with tempfile.TemporaryDirectory() as tmp:
            target_dir = Path(tmp) / "runtime" / "ollama"
            zip_part_path = Path(tmp) / "ollama.zip.part"
            with (
                patch.object(main, "OLLAMA_RUNTIME_SHA256", "0" * 64),
                patch.object(main, "OLLAMA_RUNTIME_EXPECTED_BYTES", len(b"not expected")),
                patch.object(main.urllib.request, "urlopen", return_value=FakeResponse(b"not expected")),
            ):
                with self.assertRaisesRegex(RuntimeError, "checksum"):
                    main._download_ollama_runtime_zip(target_dir, zip_part_path)

    def test_run_ollama_runtime_download_extracts_cli_zip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target_dir = Path(tmp) / "runtime" / "ollama"
            target_dir.mkdir(parents=True)
            (target_dir / "README.txt").write_bytes(b"portable instructions")

            def fake_download_runtime_zip(target_path: Path, zip_part_path: Path) -> None:
                self.assertEqual(target_path, target_dir)
                with zipfile.ZipFile(zip_part_path, "w") as archive:
                    archive.writestr("ollama/ollama.exe", "fake exe")
                    archive.writestr("ollama/ollama.dll", "fake dll")
                    archive.writestr("ollama/lib/ollama/runner.dll", "fake runner")
                main._set_ollama_runtime_download_status(
                    available=False,
                    active=True,
                    status="running",
                    message="요약 프로그램을 받는 중입니다.",
                    target_path=str(target_path),
                    executable_path="",
                    downloaded_bytes=20,
                    expected_bytes=20,
                    error="",
                )

            with main.OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
                main.OLLAMA_RUNTIME_DOWNLOAD_STATUS.pop(main.OLLAMA_RUNTIME_DOWNLOAD_KEY, None)
            try:
                with (
                    patch.object(main, "_download_ollama_runtime_zip", side_effect=fake_download_runtime_zip),
                    patch.object(main, "_ollama_runtime_target_candidates", return_value=[target_dir]),
                    patch.object(
                        main,
                        "find_embedded_ollama_executable",
                        side_effect=lambda: str(target_dir / "ollama.exe") if (target_dir / "ollama.exe").exists() else "",
                    ),
                ):
                    main._run_ollama_runtime_download(target_dir)
                    status = main._ollama_runtime_snapshot()
            finally:
                with main.OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
                    main.OLLAMA_RUNTIME_DOWNLOAD_STATUS.pop(main.OLLAMA_RUNTIME_DOWNLOAD_KEY, None)

            self.assertTrue((target_dir / "ollama.exe").is_file())
            self.assertTrue((target_dir / "ollama.dll").is_file())
            self.assertTrue((target_dir / "lib/ollama/runner.dll").is_file())
            self.assertEqual((target_dir / "README.txt").read_bytes(), b"portable instructions")
            self.assertFalse((target_dir / ".download").exists())
            self.assertFalse(status["active"])
            self.assertTrue(status["available"])
            self.assertEqual(status["status"], "completed")

    def test_first_runtime_install_failed_publish_preserves_files_and_can_retry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "runtime" / "ollama"
            target.mkdir(parents=True)
            (target / "README.txt").write_bytes(b"portable instructions")
            download = target / ".download"
            events = []

            def fake_download(_target, part):
                with zipfile.ZipFile(part, "w") as archive:
                    archive.writestr("ollama.exe", "new executable")
                    archive.writestr("lib/ollama/library.dll", "new library")

            rename = Path.rename

            def fail_once(source, destination):
                if destination == target and source.name == "bundle" and not events:
                    events.append("publish blocked")
                    raise PermissionError("simulated locked target")
                return rename(source, destination)

            with (
                patch.dict(main.OLLAMA_RUNTIME_DOWNLOAD_STATUS, {}, clear=True),
                patch.object(main, "find_embedded_ollama_executable", return_value=""),
                patch.object(main, "_ollama_runtime_target_candidates", return_value=[target]),
                patch.object(main, "_download_ollama_runtime_zip", side_effect=fake_download),
                patch.object(Path, "rename", fail_once),
            ):
                with self.assertLogs(level="ERROR"):
                    main._run_ollama_runtime_download(target)
                self.assertEqual(events, ["publish blocked"])
                self.assertEqual(main._ollama_runtime_snapshot()["status"], "failed")
                self.assertFalse((target / "ollama.exe").exists())
                self.assertFalse((target / "lib").exists())
                self.assertEqual((target / "README.txt").read_bytes(), b"portable instructions")
                self.assertTrue((download / "ollama-windows-amd64.zip.part").is_file())
                main._run_ollama_runtime_download(target)
                self.assertEqual(main._ollama_runtime_snapshot()["status"], "completed")
                self.assertEqual((target / "ollama.exe").read_bytes(), b"new executable")
                self.assertFalse(download.exists())

    def test_first_runtime_install_preserves_unrecognized_existing_files(self) -> None:
        for name in ("old.dll", "models/config.json", ".download/saved-file.txt", ".download/extracted"):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                target = Path(tmp) / "ollama"
                previous = target / name
                previous.parent.mkdir(parents=True)
                previous.write_bytes(b"preserve")
                with (
                    patch.dict(main.OLLAMA_RUNTIME_DOWNLOAD_STATUS, {}, clear=True),
                    patch.object(main, "_ollama_runtime_target_candidates", return_value=[target]),
                    patch.object(main, "_download_ollama_runtime_zip") as download,
                    self.assertLogs(level="ERROR"),
                ):
                    main._run_ollama_runtime_download(target)
                    status = main._ollama_runtime_snapshot()
                self.assertEqual(previous.read_bytes(), b"preserve")
                self.assertFalse((target / "ollama.exe").exists())
                self.assertEqual(status["status"], "failed")
                self.assertIn(str(target), status["message"])
                download.assert_not_called()

    def test_first_runtime_install_preflight_preserves_redirected_extraction(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "ollama"
            extract = target / ".download/extracted"
            extract.mkdir(parents=True)
            saved = extract / "keep.txt"
            saved.write_bytes(b"keep")
            lstat = Path.lstat

            def redirected(path):
                info = lstat(path)
                if path == extract:
                    return types.SimpleNamespace(st_mode=info.st_mode, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
                return info

            with (
                patch.object(main, "_ollama_runtime_target_candidates", return_value=[target]),
                patch.object(Path, "lstat", redirected),
            ):
                _, error = main._resolve_ollama_runtime_download_target()
            self.assertIn(str(target), error)
            self.assertEqual(saved.read_bytes(), b"keep")

    def test_first_runtime_install_preserves_backup_when_restore_is_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "ollama"
            target.mkdir()
            (target / "README.txt").write_bytes(b"original")

            def write_zip(_target, part):
                with zipfile.ZipFile(part, "w") as archive:
                    archive.writestr("ollama.exe", "new")
                    archive.writestr("lib/ollama/runner.dll", "new")

            rename = Path.rename

            def deny_publish_and_restore(source, destination):
                if destination == target:
                    raise PermissionError("target locked")
                return rename(source, destination)

            with (
                patch.dict(main.OLLAMA_RUNTIME_DOWNLOAD_STATUS, {}, clear=True),
                patch.object(main, "_ollama_runtime_target_candidates", return_value=[target]),
                patch.object(main, "find_embedded_ollama_executable", return_value=""),
                patch.object(main, "_download_ollama_runtime_zip", side_effect=write_zip),
                patch.object(Path, "rename", deny_publish_and_restore),
                self.assertLogs(level="ERROR"),
            ):
                main._run_ollama_runtime_download(target)
                status = main._ollama_runtime_snapshot()
            backup, = target.parent.glob(".ollama-backup-*")
            self.assertEqual((backup / "README.txt").read_bytes(), b"original")
            self.assertTrue((backup / ".download/ollama-windows-amd64.zip.part").is_file())
            self.assertFalse(target.exists())
            self.assertEqual(status["status"], "failed")
            self.assertIn(str(backup), status["message"])

    def test_first_runtime_install_recovers_crashed_extraction_before_space_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "ollama"
            cache = target / ".download"
            extract = cache / "extracted"
            extract.mkdir(parents=True)
            (extract / "unfinished.dll").write_bytes(b"incomplete")
            finished = cache / "ollama-windows-amd64.zip"
            with zipfile.ZipFile(finished, "w") as archive:
                archive.writestr("ollama.exe", "new")
                archive.writestr("lib/ollama/runner.dll", "new library")
            payload = finished.read_bytes()
            sha256 = hashlib.sha256(payload).hexdigest()
            identity = dict(url=main.OLLAMA_RUNTIME_DOWNLOAD_URL, sha256=sha256, expected_bytes=len(payload))
            (cache / "ollama-windows-amd64.zip.part.json").write_text(json.dumps(identity), encoding="utf-8")
            available = (main.runtime_download_peak_bytes(len(payload)) - len(payload)
                         + main.OLLAMA_RUNTIME_FREE_SPACE_BUFFER_BYTES)

            def disk_usage(_path):
                return types.SimpleNamespace(free=0 if extract.exists() else available)

            with (
                patch.dict(main.OLLAMA_RUNTIME_DOWNLOAD_STATUS, {}, clear=True),
                patch.object(main, "_ollama_runtime_target_candidates", return_value=[target]),
                patch.object(main, "find_embedded_ollama_executable", return_value=""),
                patch.object(main, "OLLAMA_RUNTIME_SHA256", sha256),
                patch.object(main, "OLLAMA_RUNTIME_EXPECTED_BYTES", len(payload)),
                patch.object(main.shutil, "disk_usage", side_effect=disk_usage),
                patch("resumable_download.urllib.request.urlopen") as network,
            ):
                self.assertEqual(main._resolve_ollama_runtime_download_target(), (target, ""))
                main._run_ollama_runtime_download(target)
                self.assertEqual(main._ollama_runtime_snapshot()["status"], "completed")
                network.assert_not_called()
            self.assertEqual((target / "lib/ollama/runner.dll").read_bytes(), b"new library")
            self.assertFalse(cache.exists())

    def test_first_runtime_install_reports_extraction_space_shortfall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "ollama"
            target.mkdir()

            def write_zip(_target, part):
                with zipfile.ZipFile(part, "w") as archive:
                    archive.writestr("ollama.exe", "new")

            with (
                patch.dict(main.OLLAMA_RUNTIME_DOWNLOAD_STATUS, {}, clear=True),
                patch.object(main, "_ollama_runtime_target_candidates", return_value=[target]),
                patch.object(main, "find_embedded_ollama_executable", return_value=""),
                patch.object(main, "_download_ollama_runtime_zip", side_effect=write_zip),
                patch.object(main.shutil, "disk_usage", return_value=types.SimpleNamespace(free=0)),
                self.assertLogs(level="ERROR"),
            ):
                main._run_ollama_runtime_download(target)
                status = main._ollama_runtime_snapshot()
                self.assertEqual(status["status"], "failed")
                self.assertIn("여유 공간을 확보", status["message"])
                self.assertTrue((target / ".download/ollama-windows-amd64.zip.part").is_file())

    def test_run_ollama_runtime_download_reports_completed_after_publication(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target_dir = Path(tmp) / "runtime" / "ollama"
            target_dir.mkdir(parents=True)

            def fake_download_runtime_zip(_target_path: Path, zip_part_path: Path) -> None:
                with zipfile.ZipFile(zip_part_path, "w") as archive:
                    archive.writestr("ollama/ollama.exe", "fake exe")

            def fake_install_runtime(_extract_dir: Path, target_path: Path, _download_dir: Path) -> str:
                executable_path = target_path / "ollama.exe"
                executable_path.write_text("fake exe", encoding="utf-8")
                main._set_ollama_runtime_download_status(cancel_requested=True, status="cancelling")
                return str(executable_path)

            with main.OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
                main.OLLAMA_RUNTIME_DOWNLOAD_STATUS.pop(main.OLLAMA_RUNTIME_DOWNLOAD_KEY, None)
            try:
                with (
                    patch.object(main, "_download_ollama_runtime_zip", side_effect=fake_download_runtime_zip),
                    patch.object(main, "_install_extracted_ollama_runtime", side_effect=fake_install_runtime),
                    patch.object(main, "_ollama_runtime_target_candidates", return_value=[target_dir]),
                    patch.object(
                        main,
                        "find_embedded_ollama_executable",
                        side_effect=lambda: str(target_dir / "ollama.exe") if (target_dir / "ollama.exe").exists() else "",
                    ),
                ):
                    main._set_ollama_runtime_download_status(active=True, status="running", cancel_requested=False)
                    main._run_ollama_runtime_download(target_dir)
                    status = main._ollama_runtime_snapshot()
            finally:
                with main.OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
                    main.OLLAMA_RUNTIME_DOWNLOAD_STATUS.pop(main.OLLAMA_RUNTIME_DOWNLOAD_KEY, None)

            self.assertFalse(status["active"])
            self.assertTrue(status["available"])
            self.assertEqual(status["status"], "completed")
            self.assertTrue(Path(status["executable_path"]).is_file())

    def test_model_status_marks_stt_downloadable_only(self) -> None:
        response = self.client.get("/api/models/status")

        self.assertEqual(response.status_code, 200, response.text)
        models = {model["key"]: model for model in response.json()["models"]}
        self.assertTrue(models["stt_faster_whisper"]["downloadable"])
        self.assertFalse(models["diarization"]["downloadable"])

    def test_list_ollama_models_passive_does_not_start_server(self) -> None:
        with (
            patch("model_manager.probe_ollama_server", return_value=False) as probe_server,
            patch("model_manager.ensure_ollama_server_running") as ensure_server,
            patch("model_manager.urllib.request.urlopen") as urlopen_mock,
        ):
            models = list_ollama_models(start_server=False)

        self.assertEqual(models, [])
        probe_server.assert_called_once_with(timeout_seconds=2)
        ensure_server.assert_not_called()
        urlopen_mock.assert_not_called()

    def test_connect_ollama_models_only_starts_existing_runtime(self) -> None:
        with (
            patch.object(main, "ensure_ollama_server_running", return_value=True) as ensure,
            patch.object(main, "_start_ollama_pull") as pull,
            patch.object(main, "_start_ollama_runtime_download") as download,
        ):
            response = self.client.post("/api/models/ollama/connect")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["ready"])
        ensure.assert_called_once_with(timeout_seconds=15)
        pull.assert_not_called()
        download.assert_not_called()

    def test_connect_ollama_models_reports_unavailable_without_download(self) -> None:
        for result in (False, RuntimeError("private runtime path")):
            with (
                self.subTest(result=result),
                patch.object(main, "ensure_ollama_server_running", **(
                    {"side_effect": result} if isinstance(result, Exception) else {"return_value": result}
                )),
                patch.object(main, "_start_ollama_pull") as pull,
                patch.object(main, "_start_ollama_runtime_download") as download,
            ):
                response = self.client.post("/api/models/ollama/connect")
                self.assertEqual(response.status_code, 503, response.text)
                self.assertNotIn("private runtime path", response.text)
                pull.assert_not_called()
                download.assert_not_called()

    def test_connect_ollama_models_requires_desktop_action_token(self) -> None:
        with (
            patch.object(main, "DESKTOP_ACTION_TOKEN", "connect-test-token"),
            patch.object(main, "ensure_ollama_server_running", return_value=True) as ensure,
        ):
            response = self.client.post("/api/models/ollama/connect")
            self.assertEqual(response.status_code, 403, response.text)
            ensure.assert_not_called()
            response = self.client.post("/api/models/ollama/connect", headers={main.DESKTOP_ACTION_TOKEN_HEADER: "connect-test-token"})
            self.assertEqual(response.status_code, 200, response.text)
            ensure.assert_called_once()

    def test_models_status_uses_passive_ollama_checks(self) -> None:
        config = main.normalize_app_config({})
        model_status = {"models": [], "ready": True}
        connection_status = {"status": "managed_stopped"}
        with (
            patch.object(main, "load_config", return_value=config),
            patch.object(main, "get_model_status", return_value=model_status) as get_status,
            patch.object(main, "get_stt_device_status", return_value={"gpu_usable": False}),
            patch.object(main, "_summary_model_readiness_from_status", return_value={"ready": False, "status": "skipped", "message": ""}) as summary_readiness,
            patch.object(main, "_ollama_connection_status", return_value=connection_status),
        ):
            response = self.client.get("/api/models/status")

        self.assertEqual(response.status_code, 200, response.text)
        get_status.assert_called_once_with(main.BASE_DIR, config, start_ollama=False)
        summary_readiness.assert_called_once_with(config, model_status, connection_status)

    def test_cpu_nano_readiness_is_independent_of_whisper_gpu(self) -> None:
        config = main.normalize_app_config({"stt": {"device": "cuda"}, "diarization": {"enabled": True}})
        for diarization_installed in (True, False):
            with self.subTest(diarization_installed=diarization_installed):
                inventory = {"models": [
                    {"key": "stt_faster_whisper", "installed": True},
                    {"key": main.NANO_STT_KEY, "installed": True},
                    {"key": "diarization", "installed": diarization_installed},
                ]}
                with (
                    patch.object(main, "load_config", return_value=config),
                    patch.object(main, "DESKTOP_ACTION_TOKEN", ""),
                    patch.object(main, "_should_generate_diarization_during_analysis", return_value=True),
                    patch.object(main, "get_model_status", return_value=inventory),
                    patch.object(main, "get_stt_device_status", return_value={"gpu_usable": False}),
                    patch.object(main, "_ollama_connection_status", return_value={"status": "missing"}),
                ):
                    response = self.client.get("/api/models/status")

                self.assertEqual(response.status_code, 200, response.text)
                self.assertFalse(response.json()["ready"])
                self.assertEqual(response.json()["nano_stt_ready"], diarization_installed)

    def test_nano_runtime_support_gates_model_inventory(self) -> None:
        for supported in (True, False):
            with (
                self.subTest(supported=supported),
                patch.object(model_manager, "nano_runtime_available", return_value=supported),
                patch.object(model_manager, "model_exists", return_value=True),
                patch.object(model_manager, "resolve_diarization_model_path", return_value="fixture"),
                patch.object(main, "get_stt_device_status", return_value={"gpu_usable": False}),
                patch.object(main, "_ollama_connection_status", return_value={"status": "missing"}),
            ):
                response = self.client.get("/api/models/status")
                self.assertEqual(response.status_code, 200, response.text)
                status = response.json()
                models = {entry["key"]: entry for entry in status["models"]}
                self.assertEqual(status["nano_stt_ready"], supported)
                self.assertEqual(main.NANO_STT_KEY in models, supported)
                self.assertEqual(status["full_stt_ready"], supported)
                self.assertEqual(main.FULL_STT_KEY in models, supported)
                if supported:
                    self.assertTrue(models[main.FULL_STT_KEY]["downloadable"])
                self.assertTrue(models["stt_faster_whisper"]["installed"])
                self.assertTrue(models["stt_faster_whisper"]["downloadable"])

    def test_unsupported_nano_rejects_download_and_analysis_before_writing(self) -> None:
        with (
            patch.object(main, "nano_runtime_available", return_value=False),
            patch.object(main, "model_exists", return_value=True),
            patch.object(main, "_discard_abandoned_model_downloads") as cleanup,
            patch.object(main, "save_analysis_upload") as save,
        ):
            download = self.client.post("/api/models/download", json={"key": main.NANO_STT_KEY})
            analysis = self.client.post("/api/analyze", data={"title": "Nano test", "date": "2026-12-10",
                                        "stt_model": main.NANO_STT_MODEL},
                                        files={"file": ("fixture.wav", _pcm_wav_fixture(), "audio/wav")})
            resume = self.client.post("/api/analyze/resume-candidates", json={
                "source_filename": "fixture.wav", "stt_model": main.NANO_STT_MODEL,
            })

        for response in (download, analysis, resume):
            self.assertEqual(response.status_code, 409, response.text)
            self.assertIn("Whisper", response.json()["detail"])
        cleanup.assert_not_called()
        save.assert_not_called()

    def test_nano_only_inventory_preserves_legacy_whisper_contract(self) -> None:
        inventory = {"models": [
            {"key": "stt_faster_whisper", "installed": False},
            {"key": main.NANO_STT_KEY, "installed": True},
        ]}
        with (
            patch.object(main, "get_model_status", return_value=inventory),
            patch.object(main, "get_stt_device_status", return_value={"gpu_usable": False}),
            patch.object(main, "_ollama_connection_status", return_value={"status": "missing"}),
            patch.object(main, "model_exists", side_effect=lambda _base, spec: spec.key == main.NANO_STT_KEY),
            patch.object(main, "save_analysis_upload") as save,
        ):
            status = self.client.get("/api/models/status").json()
            response = self.client.post("/api/analyze", data={"mode": "real", "title": "legacy", "date": "2026-12-10"},
                                        files={"file": ("fixture.wav", _pcm_wav_fixture(), "audio/wav")})

        self.assertFalse(status["ready"])
        self.assertTrue(status["nano_stt_ready"])
        self.assertTrue(next(row for row in status["models"] if row["key"] == "stt_faster_whisper")["required"])
        self.assertEqual(response.status_code, 409, response.text)
        save.assert_not_called()

    def test_legacy_nano_draft_recheck_requires_current_config(self) -> None:
        config = main.normalize_app_config({"paths": {"temp_dir": "."}, "stt": {"language": "ko"}})
        nano_config = copy.deepcopy(config)
        main._prepare_nano_analysis_config(nano_config)
        fingerprint = main._analysis_config_fingerprint(nano_config)
        with (
            patch.object(main, "load_config", return_value=config),
            patch.object(main, "nano_runtime_available", return_value=True),
            patch.object(main, "model_exists", return_value=True),
            patch.object(main, "_load_job_state", side_effect=[
                {"config_fingerprint": fingerprint}, {"config_fingerprint": "from-different-settings"},
            ]),
        ):
            response = self.client.post("/api/analyze/draft-statuses", json={
                "job_ids": ["matching-nano", "incompatible-nano"], "check_nano_resume": True,
            })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([draft["nano_resume_compatible"] for draft in response.json()["drafts"]], [True, False])

    def test_full_stt_draft_recheck_requires_its_own_installed_model_and_config(self) -> None:
        config = main.normalize_app_config({"paths": {"temp_dir": "."}, "stt": {"language": "ko"}})
        fingerprints = []
        for model in (main.FULL_STT_MODEL, main.NANO_STT_MODEL):
            prepared = copy.deepcopy(config)
            main._prepare_nano_analysis_config(prepared, model)
            fingerprints.append(main._analysis_config_fingerprint(prepared))
        for full_installed in (True, False):
            with (
                self.subTest(full_installed=full_installed),
                patch.object(main, "load_config", return_value=config),
                patch.object(main, "nano_runtime_available", return_value=True),
                patch.object(main, "model_exists", side_effect=lambda _, spec: (
                    spec.key == main.NANO_STT_KEY or full_installed
                )),
                patch.object(main, "_load_job_state", side_effect=[
                    {"config_fingerprint": fingerprint} for fingerprint in (*fingerprints, "different-settings")
                ]),
            ):
                response = self.client.post("/api/analyze/draft-statuses", json={
                    "job_ids": ["matching-full", "matching-nano", "different-settings"],
                    "check_full_stt_resume": True, "check_nano_resume": True,
                })
                self.assertEqual(response.status_code, 200, response.text)
                drafts = response.json()["drafts"]
                self.assertEqual([draft["nano_resume_compatible"] for draft in drafts], [False, True, False])
                self.assertEqual([draft.get("full_stt_resume_compatible") for draft in drafts],
                                 [True, False, False] if full_installed else [None, None, None])

    def test_summary_readiness_from_status_distinguishes_stopped_runtime(self) -> None:
        config = main.normalize_app_config({"summary": {"enabled": True, "model": "gemma4:e2b"}})
        model_status = {
            "models": [{"key": "llm", "configured_model": "gemma4:e2b", "installed": False}],
        }

        readiness = main._summary_model_readiness_from_status(
            config,
            model_status,
            {"status": "managed_stopped"},
        )

        self.assertFalse(readiness["ready"])
        self.assertEqual(readiness["reason"], "server_unreachable")

    def test_summary_readiness_from_status_accepts_installed_model(self) -> None:
        config = main.normalize_app_config({"summary": {"enabled": True, "model": "gemma4:e2b"}})
        model_status = {
            "models": [{"key": "llm", "configured_model": "gemma4:e2b", "installed": True}],
        }

        readiness = main._summary_model_readiness_from_status(
            config,
            model_status,
            {"status": "managed_ready"},
        )

        self.assertTrue(readiness["ready"])
        self.assertEqual(readiness["status"], "ready")

    def test_summary_model_readiness_passive_does_not_start_ollama(self) -> None:
        config = main.normalize_app_config({"summary": {"enabled": True, "model": "gemma4:e2b"}})
        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "probe_ollama_server", return_value=True),
            patch.object(main, "wait_for_ollama_preparation") as prepare,
            patch.object(main, "read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True)) as inventory,
        ):
            readiness = main._summary_model_readiness(config, start_ollama=False)

        self.assertFalse(readiness["ready"])
        self.assertEqual(readiness["reason"], "model_missing")
        inventory.assert_called_once_with(server_prepared=True)
        prepare.assert_not_called()

    def test_manual_diarization_request_applies_limits_when_auto_is_disabled(self) -> None:
        decision = main._diarization_resource_decision(
            {
                "diarization": {
                    "enabled": False,
                    "max_duration_seconds": 10,
                    "max_waveform_mb": 0,
                }
            },
            20.0,
            requested_override=True,
        )

        self.assertTrue(decision["requested"])
        self.assertTrue(decision["skipped"])
        self.assertFalse(decision["run"])
        self.assertEqual(decision["skip_reason"], "duration_limit")

    def test_mark_diarization_failed_persists_recovery_state(self) -> None:
        cases = {
            "diarization_resource_limit": "resource_limit",
            "audio_required_for_diarization": "source_not_preserved",
            "diarization_model_not_ready": "model_not_ready",
            main.DETAIL_DIARIZATION_RUNTIME_ERROR: "runtime_error",
        }
        for detail, expected_reason in cases.items():
            with self.subTest(detail=detail):
                result_data = {"settings": {}}
                with (
                    patch.object(main, "_get_job_result_path", return_value=TEST_AUDIO_PATH),
                    patch.object(main, "_load_latest_generation_result", return_value=result_data),
                    patch.object(main, "_save_job_result") as save_result,
                ):
                    main._mark_diarization_failed("unit_failure_state", result_data, detail, "failure")

                saved = save_result.call_args.args[1]
                self.assertEqual(saved["settings"]["diarization_generation_status"], "failed")
                self.assertTrue(saved["settings"]["diarization_requested"])
                self.assertTrue(saved["settings"]["diarization_skipped"])
                self.assertFalse(saved["settings"]["diarization_deferred"])
                self.assertEqual(saved["settings"]["diarization_skip_reason"], expected_reason)
                self.assertTrue(saved["settings"]["diarization_skip_message"])

    def test_ollama_connection_status_reports_missing_runtime(self) -> None:
        with (
            patch.object(main, "ollama_executable_available", return_value=False),
            patch.object(main, "probe_ollama_server") as probe_server,
        ):
            status = main._ollama_connection_status()

        self.assertEqual(status["status"], "missing")
        self.assertEqual(status["source"], "none")
        self.assertFalse(status["executable_available"])
        self.assertFalse(status["server_ready"])
        probe_server.assert_not_called()

    def test_ollama_connection_status_reports_system_install_not_running(self) -> None:
        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "find_embedded_ollama_executable", return_value=""),
            patch.object(main, "find_ollama_executable", return_value=r"C:\Users\User\AppData\Local\Programs\Ollama\ollama.exe"),
            patch.object(main, "using_embedded_ollama", return_value=False),
            patch.object(main, "probe_ollama_server", return_value=False),
        ):
            status = main._ollama_connection_status()

        self.assertEqual(status["status"], "system_stopped")
        self.assertEqual(status["source"], "system")
        self.assertTrue(status["executable_available"])
        self.assertFalse(status["server_ready"])
        self.assertFalse(status["can_auto_start"])

    def test_ollama_connection_status_reports_managed_runtime_ready(self) -> None:
        executable = r"D:\Apps\lmo_audio\runtime\ollama\ollama.exe"
        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "find_embedded_ollama_executable", return_value=executable),
            patch.object(main, "find_ollama_executable", return_value=executable),
            patch.object(main, "using_embedded_ollama", return_value=True),
            patch.object(main, "probe_ollama_server", return_value=True),
        ):
            status = main._ollama_connection_status()

        self.assertEqual(status["status"], "managed_ready")
        self.assertEqual(status["source"], "managed")
        self.assertTrue(status["server_ready"])
        self.assertTrue(status["can_auto_start"])
        self.assertTrue(status["managed_runtime_available"])

    def test_ollama_connection_status_reports_managed_runtime_stopped(self) -> None:
        executable = r"D:\Apps\lmo_audio\runtime\ollama\ollama.exe"
        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "find_embedded_ollama_executable", return_value=executable),
            patch.object(main, "find_ollama_executable", return_value=executable),
            patch.object(main, "using_embedded_ollama", return_value=True),
            patch.object(main, "probe_ollama_server", return_value=False),
            patch.object(main, "is_embedded_ollama_running", return_value=False),
        ):
            status = main._ollama_connection_status()

        self.assertEqual(status["status"], "managed_stopped")
        self.assertEqual(status["source"], "managed")
        self.assertFalse(status["server_ready"])
        self.assertTrue(status["can_auto_start"])
        self.assertTrue(status["managed_runtime_available"])

    def test_start_model_download_accepts_stt_only(self) -> None:
        for model_key in ("stt_faster_whisper", main.NANO_STT_KEY):
            with self.subTest(model_key=model_key), patch.object(main, "_start_model_download", return_value={
                "key": model_key,
                "active": True,
                "status": "starting",
                "message": "",
            }) as start_download:
                response = self.client.post("/api/models/download", json={"key": model_key})

                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["status"], "starting")
                start_download.assert_called_once_with(model_key)

    def test_start_model_download_rejects_diarization(self) -> None:
        response = self.client.post("/api/models/download", json={"key": "diarization"})

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"], "이 모델은 앱에서 직접 받을 수 없습니다.")

    def test_run_model_download_completes_when_markers_exist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            os.makedirs(backend_dir, exist_ok=True)

            def fake_snapshot_download(repo_id: str, target_dir: str) -> None:
                self.assertEqual(repo_id, "Systran/faster-whisper-large-v3")
                running = main._model_download_snapshot("stt_faster_whisper")
                self.assertEqual(running["status"], "running")
                self.assertEqual(running["download_id"], accepted["download_id"])
                os.makedirs(target_dir, exist_ok=True)
                for filename in ("model.bin", "tokenizer.json", "config.json"):
                    with open(os.path.join(target_dir, filename), "wb") as handle:
                        handle.write(b"ok")

            with (
                patch.object(main, "BASE_DIR", backend_dir),
                patch.object(main, "_download_huggingface_snapshot", side_effect=fake_snapshot_download),
                patch.object(main, "_model_download_preflight", return_value=""),
                patch.object(main.UPDATE_REQUEST_ACTIVITY, "start_background") as start_background,
                patch.dict(main.MODEL_DOWNLOAD_STATUS, {}, clear=True),
                patch.dict(MODEL_MARKER_MIN_BYTES["stt_faster_whisper"], {
                    "model.bin": 1,
                    "tokenizer.json": 1,
                    "config.json": 1,
                }),
            ):
                accepted = main._start_model_download("stt_faster_whisper")
                self.assertEqual(accepted["status"], "starting")
                self.assertTrue(accepted["download_id"])
                start_background.assert_called_once_with(main._run_model_download, "stt_faster_whisper")
                main._run_model_download("stt_faster_whisper")
                status = main._model_download_snapshot("stt_faster_whisper")
                self.assertEqual(status["download_id"], accepted["download_id"])
                main._claim_ollama_speech_follow_up(accepted["download_id"])
                replay = main._start_model_download("stt_faster_whisper")
                self.assertEqual(replay["download_id"], accepted["download_id"])
                self.assertTrue(replay["ollama_follow_up_claimed"])
                with patch.object(main, "model_exists", return_value=False):
                    new_download = main._start_model_download("stt_faster_whisper")
                self.assertNotEqual(new_download["download_id"], accepted["download_id"])
                self.assertFalse(new_download.get("ollama_follow_up_claimed"))
            self.assertFalse(status["active"])
            self.assertEqual(status["status"], "completed")
            self.assertTrue(os.path.exists(os.path.join(tmp, "models", "faster-whisper-large-v3", "model.bin")))

    def test_support_contact_email_switches_after_march_2027(self) -> None:
        self.assertEqual(
            main._support_contact_email(main.datetime(2027, 3, 31, 23, 59)),
            "ecomarine@korea.kr",
        )
        self.assertEqual(
            main._support_contact_email(main.datetime(2027, 4, 1, 0, 0)),
            "ecomarin@naver.com",
        )

    def test_run_model_download_failure_has_short_recovery_message(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            os.makedirs(backend_dir, exist_ok=True)

            with (
                patch.object(main, "BASE_DIR", backend_dir),
                patch.object(main, "_download_huggingface_snapshot", side_effect=RuntimeError("blocked")),
                patch.object(main, "_support_contact_email", return_value="ecomarine@korea.kr"),
            ):
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)
                main._run_model_download("stt_faster_whisper")
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    status = dict(main.MODEL_DOWNLOAD_STATUS.get("stt_faster_whisper") or {})
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)

        self.assertFalse(status["active"])
        self.assertEqual(status["status"], "failed")
        self.assertIn("인터넷 연결", status["message"])
        self.assertNotIn("ecomarine@korea.kr", status["message"])
        self.assertLess(len(status["message"]), 60)
        self.assertEqual(status["error"], "blocked")

    def test_model_download_snapshot_reports_progress(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target_dir = os.path.join(tmp, "model")
            os.makedirs(target_dir, exist_ok=True)
            with open(os.path.join(target_dir, "partial.bin"), "wb") as handle:
                handle.write(b"x" * 1024)

            with main.MODEL_DOWNLOAD_STATUS_LOCK:
                main.MODEL_DOWNLOAD_STATUS["stt_faster_whisper"] = {
                    "key": "stt_faster_whisper",
                    "active": True,
                    "status": "running",
                    "message": "",
                    "target_path": target_dir,
                    "started_at": main.datetime.now().isoformat(),
                    "updated_at": main.datetime.now().isoformat(),
                    "error": "",
                }

            try:
                with patch.dict(main.MODEL_DOWNLOAD_EXPECTED_BYTES, {"stt_faster_whisper": 2048}):
                    status = main._model_download_snapshot("stt_faster_whisper")
            finally:
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)

            self.assertEqual(status["downloaded_bytes"], 1024)
            self.assertEqual(status["expected_bytes"], 2048)
            self.assertEqual(status["progress_percent"], 50.0)

    def test_nano_requires_chat_template_and_generation_config(self) -> None:
        from model_manager import path_has_model_payload

        with tempfile.TemporaryDirectory() as tmp:
            spec = main.get_model_spec(main.NANO_STT_KEY)
            target = Path(tmp) / "model"
            for name in spec.marker_files:
                path = target / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"x")
            with patch.dict(MODEL_MARKER_MIN_BYTES[main.NANO_STT_KEY], {"model.safetensors": 1}):
                self.assertTrue(path_has_model_payload(str(target), spec))
                for name in ("chat_template.jinja", "generation_config.json", "tokenizer_config.json"):
                    with self.subTest(name=name):
                        path = target / name
                        path.unlink()
                        self.assertFalse(path_has_model_payload(str(target), spec))
                        path.write_bytes(b"x")

    def test_model_retry_removes_only_abandoned_transfer_before_checking_disk(self) -> None:
        import base64
        from filelock import FileLock
        from model_download_worker import discard_abandoned_snapshot_transfers

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)
            cache = target / ".cache" / "huggingface" / "download" / "alignment_tokenizer"
            cache.mkdir(parents=True)
            prefix = base64.urlsafe_b64encode(hashlib.sha1(b"tokenizer.json.metadata").digest()).decode()
            abandoned = cache / f"{prefix}.etag.ab1200cd.incomplete"
            legacy = cache / f"{prefix}.etag.incomplete"
            model_file = target / "model.safetensors"
            for path in (abandoned, legacy, model_file):
                path.write_bytes(b"x")
            with FileLock(cache / "tokenizer.json.lock"):
                discard_abandoned_snapshot_transfers(str(target), ("alignment_tokenizer/tokenizer.json",))
                self.assertTrue(abandoned.is_file(), "another downloader owns this file")
            def preflight(_key, _path):
                self.assertFalse(abandoned.exists())
                self.assertTrue(legacy.is_file())
                self.assertTrue(model_file.is_file())
                return "space check"

            key = main.NANO_STT_KEY
            with (
                patch.dict(main.MODEL_DOWNLOAD_STATUS, clear=True),
                patch.object(main, "nano_runtime_available", return_value=True),
                patch.object(main, "resolve_model_path", return_value=str(target)),
                patch.object(main, "model_exists", return_value=False),
                patch.object(main, "_model_download_preflight", side_effect=preflight),
            ):
                status = main._start_model_download(key)
            self.assertEqual(status["status"], "failed")
            self.assertFalse(status["can_resume"])

    def test_model_download_stop_marks_active_download_as_cancelling(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with main.MODEL_DOWNLOAD_STATUS_LOCK:
                main.MODEL_DOWNLOAD_STATUS["stt_faster_whisper"] = {
                    "key": "stt_faster_whisper",
                    "active": True,
                    "status": "running",
                    "message": "",
                    "target_path": tmp,
                    "started_at": main.datetime.now().isoformat(),
                    "updated_at": main.datetime.now().isoformat(),
                    "error": "",
                    "cancel_requested": False,
                }

            try:
                response = self.client.post("/api/models/download/stop", json={"key": "stt_faster_whisper"})
            finally:
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertTrue(payload["active"])
        self.assertEqual(payload["status"], "cancelling")
        self.assertTrue(payload["cancel_requested"])

    def test_model_download_worker_honors_cancel_request_after_snapshot_returns(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            os.makedirs(backend_dir, exist_ok=True)

            def fake_snapshot_download(repo_id: str, target_dir: str) -> None:
                self.assertEqual(repo_id, "Systran/faster-whisper-large-v3")
                main._request_model_download_stop("stt_faster_whisper")

            with (
                patch.object(main, "BASE_DIR", backend_dir),
                patch.object(main, "_download_huggingface_snapshot", side_effect=fake_snapshot_download),
            ):
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)
                try:
                    main._run_model_download("stt_faster_whisper")
                    status = main._model_download_snapshot("stt_faster_whisper")
                finally:
                    with main.MODEL_DOWNLOAD_STATUS_LOCK:
                        main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)

        self.assertFalse(status["active"])
        self.assertEqual(status["status"], "cancelled")
        self.assertIn("중지", status["message"])

    def test_start_model_download_skips_when_markers_already_exist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            model_dir = os.path.join(tmp, "models", "faster-whisper-large-v3")
            os.makedirs(backend_dir, exist_ok=True)
            os.makedirs(model_dir, exist_ok=True)
            for filename in ("model.bin", "tokenizer.json", "config.json"):
                with open(os.path.join(model_dir, filename), "wb") as handle:
                    handle.write(b"ok")

            with (
                patch.object(main, "BASE_DIR", backend_dir),
                patch.object(main.threading, "Thread") as thread_cls,
                patch.dict(MODEL_MARKER_MIN_BYTES["stt_faster_whisper"], {
                    "model.bin": 1,
                    "tokenizer.json": 1,
                    "config.json": 1,
                }),
            ):
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)
                status = main._start_model_download("stt_faster_whisper")

            self.assertFalse(status["active"])
            self.assertEqual(status["status"], "completed")
            thread_cls.assert_not_called()

    def test_start_model_download_fails_before_thread_when_disk_space_is_low(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            os.makedirs(backend_dir, exist_ok=True)

            with (
                patch.object(main, "BASE_DIR", backend_dir),
                patch.object(main.shutil, "disk_usage", return_value=types.SimpleNamespace(free=128 * 1024 * 1024)),
                patch.object(main.threading, "Thread") as thread_cls,
            ):
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)
                status = main._start_model_download("stt_faster_whisper")
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)

            self.assertFalse(status["active"])
            self.assertEqual(status["status"], "failed")
            self.assertIn("저장 공간이 부족합니다", status["message"])
            thread_cls.assert_not_called()

    def test_start_model_download_preflight_does_not_trust_partial_files_for_free_space(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            os.makedirs(backend_dir, exist_ok=True)

            with (
                patch.object(main, "BASE_DIR", backend_dir),
                patch.object(main, "_directory_size_bytes", return_value=3_000_000_000),
                patch.object(main.shutil, "disk_usage", return_value=types.SimpleNamespace(free=900 * 1024 * 1024)),
                patch.object(main.threading, "Thread") as thread_cls,
            ):
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)
                status = main._start_model_download("stt_faster_whisper")
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)

            self.assertFalse(status["active"])
            self.assertEqual(status["status"], "failed")
            self.assertIn("저장 공간이 부족합니다", status["message"])
            thread_cls.assert_not_called()

    def test_tiny_stt_marker_files_do_not_count_as_installed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            model_dir = os.path.join(tmp, "models", "faster-whisper-large-v3")
            os.makedirs(backend_dir, exist_ok=True)
            os.makedirs(model_dir, exist_ok=True)
            for filename in ("model.bin", "tokenizer.json", "config.json"):
                with open(os.path.join(model_dir, filename), "wb") as handle:
                    handle.write(b"ok")

            status = get_model_status(backend_dir, main.normalize_app_config({}))
            models = {model["key"]: model for model in status["models"]}
            self.assertFalse(models["stt_faster_whisper"]["installed"])

    def test_start_model_download_returns_progress_when_already_active(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            backend_dir = os.path.join(tmp, "backend")
            target_dir = os.path.join(tmp, "models", "faster-whisper-large-v3")
            os.makedirs(backend_dir, exist_ok=True)
            os.makedirs(target_dir, exist_ok=True)
            with open(os.path.join(target_dir, "partial.bin"), "wb") as handle:
                handle.write(b"x" * 1024)

            with (
                patch.object(main, "BASE_DIR", backend_dir),
                patch.dict(main.MODEL_DOWNLOAD_EXPECTED_BYTES, {"stt_faster_whisper": 2048}),
                patch.object(main.threading, "Thread") as thread_cls,
            ):
                with main.MODEL_DOWNLOAD_STATUS_LOCK:
                    main.MODEL_DOWNLOAD_STATUS["stt_faster_whisper"] = {
                        "key": "stt_faster_whisper",
                        "active": True,
                        "status": "running",
                        "message": "",
                        "target_path": target_dir,
                        "started_at": main.datetime.now().isoformat(),
                        "updated_at": main.datetime.now().isoformat(),
                        "error": "",
                    }
                try:
                    status = main._start_model_download("stt_faster_whisper")
                finally:
                    with main.MODEL_DOWNLOAD_STATUS_LOCK:
                        main.MODEL_DOWNLOAD_STATUS.pop("stt_faster_whisper", None)

            self.assertTrue(status["active"])
            self.assertEqual(status["progress_percent"], 50.0)
            thread_cls.assert_not_called()

    def test_start_ollama_pull_registers_direct_model(self) -> None:
        config_ref = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "paths": {},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        with (
            patch.object(main, "_ollama_executable_available", return_value=True),
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
            patch.object(main, "_start_ollama_pull", return_value={
                "model": "llama3.2:3b",
                "active": True,
                "status": "starting",
                "message": "llama3.2:3b 모델 받기 또는 업데이트 확인을 시작합니다.",
            }),
        ):
            response = self.client.post("/api/models/ollama/pull", json={"model": "llama3.2:3b"})

        self.assertEqual(response.status_code, 200, response.text)
        self.assertIn("llama3.2:3b", {option["model"] for option in config_ref["summary"]["user_models"]})
        user_model = next(option for option in config_ref["summary"]["user_models"] if option["model"] == "llama3.2:3b")
        self.assertTrue(user_model["managed_by_app"])

    def test_start_ollama_pull_normalizes_legacy_gemma4_short_tag(self) -> None:
        with (
            patch.object(main, "_ollama_executable_available", return_value=True),
            patch.object(main, "_remember_summary_model") as remember_model,
            patch.object(main, "_start_ollama_pull", return_value={
                "model": "gemma4:e2b",
                "active": True,
                "status": "starting",
                "message": "gemma4:e2b 모델 받기 또는 업데이트 확인을 시작합니다.",
            }) as start_pull,
        ):
            response = self.client.post("/api/models/ollama/pull", json={"model": "gemma4:2b"})

        self.assertEqual(response.status_code, 200, response.text)
        remember_model.assert_called_once_with("gemma4:e2b", managed_by_app=True)
        start_pull.assert_called_once_with("gemma4:e2b")

    def test_start_ollama_pull_rejects_invalid_model_name(self) -> None:
        response = self.client.post("/api/models/ollama/pull", json={"model": "--help"})

        self.assertEqual(response.status_code, 400)

    def test_ollama_pull_status_returns_idle_snapshot(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)

        response = self.client.get("/api/models/ollama/pull-status", params={"model": "llama3.2:3b"})

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["model"], "llama3.2:3b")
        self.assertFalse(payload["active"])
        self.assertEqual(payload["status"], "idle")

    def test_ollama_pull_progress_is_parsed_from_output(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS["llama3.2:3b"] = {
                "model": "llama3.2:3b",
                "active": True,
                "status": "running",
                "message": "",
                "started_at": main.datetime.now().isoformat(),
                "updated_at": main.datetime.now().isoformat(),
                "exit_code": None,
            }

        try:
            main._update_ollama_pull_progress_from_output("llama3.2:3b", "pulling layer 42.5%")
            status = main._ollama_pull_snapshot("llama3.2:3b")
        finally:
            with main.OLLAMA_PULL_STATUS_LOCK:
                main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)

        self.assertEqual(status["progress_percent"], 42.5)
        self.assertIsInstance(status["eta_seconds"], int)

    def test_ollama_pull_stop_terminates_active_process(self) -> None:
        class FakeProcess:
            def __init__(self) -> None:
                self.terminated = False

            def poll(self):
                return None

            def terminate(self) -> None:
                self.terminated = True

        fake_process = FakeProcess()
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS["llama3.2:3b"] = {
                "model": "llama3.2:3b",
                "active": True,
                "status": "running",
                "message": "",
                "started_at": main.datetime.now().isoformat(),
                "updated_at": main.datetime.now().isoformat(),
                "exit_code": None,
                "cancel_requested": False,
            }
            main.OLLAMA_PULL_PROCESSES["llama3.2:3b"] = fake_process

        try:
            response = self.client.post("/api/models/ollama/pull/stop", json={"model": "llama3.2:3b"})
        finally:
            with main.OLLAMA_PULL_STATUS_LOCK:
                main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)
                main.OLLAMA_PULL_PROCESSES.pop("llama3.2:3b", None)

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertTrue(payload["active"])
        self.assertEqual(payload["status"], "cancelling")
        self.assertTrue(payload["cancel_requested"])
        self.assertTrue(fake_process.terminated)

    def test_ollama_pull_worker_honors_cancel_before_process_starts(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS["llama3.2:3b"] = {
                "model": "llama3.2:3b",
                "active": True,
                "status": "cancelling",
                "message": "",
                "started_at": main.datetime.now().isoformat(),
                "updated_at": main.datetime.now().isoformat(),
                "exit_code": None,
                "cancel_requested": True,
            }

        try:
            with patch.object(main.subprocess, "Popen") as popen_mock:
                main._run_ollama_pull("llama3.2:3b")
                popen_mock.assert_not_called()
            status = main._ollama_pull_snapshot("llama3.2:3b")
        finally:
            with main.OLLAMA_PULL_STATUS_LOCK:
                main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)

        self.assertFalse(status["active"])
        self.assertEqual(status["status"], "cancelled")
        self.assertFalse(status["cancel_requested"])

    def test_ollama_pull_worker_honors_cancel_after_server_start_wait(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS["llama3.2:3b"] = {
                "model": "llama3.2:3b",
                "active": True,
                "status": "running",
                "message": "",
                "started_at": main.datetime.now().isoformat(),
                "updated_at": main.datetime.now().isoformat(),
                "exit_code": None,
                "cancel_requested": False,
            }

        def cancel_during_server_start(*args, **kwargs) -> bool:
            with main.OLLAMA_PULL_STATUS_LOCK:
                current = dict(main.OLLAMA_PULL_STATUS["llama3.2:3b"])
                current["cancel_requested"] = True
                current["status"] = "cancelling"
                main.OLLAMA_PULL_STATUS["llama3.2:3b"] = current
            return True

        try:
            with (
                patch.object(main, "ensure_ollama_server_running", side_effect=cancel_during_server_start),
                patch.object(main.subprocess, "Popen") as popen_mock,
            ):
                main._run_ollama_pull("llama3.2:3b")
                popen_mock.assert_not_called()
            status = main._ollama_pull_snapshot("llama3.2:3b")
        finally:
            with main.OLLAMA_PULL_STATUS_LOCK:
                main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)

        self.assertFalse(status["active"])
        self.assertEqual(status["status"], "cancelled")
        self.assertFalse(status["cancel_requested"])

    def test_start_ollama_pull_runs_pull_even_when_model_exists(self) -> None:
        with (
            patch.object(main, "_ollama_executable_available", return_value=True),
            patch.object(main, "_remember_summary_model"),
            patch.object(main, "ollama_model_exists", return_value=True),
            patch.object(main, "OLLAMA_PULL_STATUS", {}),
            patch.object(main.UPDATE_REQUEST_ACTIVITY, "start_background") as start_background,
        ):
            response = self.client.post("/api/models/ollama/pull", json={"model": "llama3.2:3b"})

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["status"], "starting")
        self.assertTrue(payload["active"])
        start_background.assert_called_once_with(main._run_ollama_pull, "llama3.2:3b")

    def test_update_settings_rejects_invalid_summary_model_name(self) -> None:
        config_ref = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "gemma4:e2b"},
            "paths": {},
        })

        with patch("main.load_config", return_value=config_ref):
            response = self.client.patch("/api/settings", json={"summary": {"model": "--help"}})

        self.assertEqual(response.status_code, 400)

    def test_unavailable_server_blocks_model_commands(self) -> None:
        model = "llama3.2:3b"
        with (
            patch.dict(main.OLLAMA_PULL_STATUS, {}, clear=True),
            patch.object(main, "ensure_ollama_server_running", return_value=False),
            patch.object(main.subprocess, "Popen") as popen,
            patch.object(main.subprocess, "run") as run,
        ):
            main._run_ollama_pull(model)
            self.assertEqual(main._ollama_pull_snapshot(model)["error_code"], "server_unreachable")
            with self.assertRaises(main.HTTPException) as failure:
                main._ollama_model_exists_strict(model)
            self.assertEqual(failure.exception.status_code, 503)
            popen.assert_not_called()
            run.assert_not_called()

    def test_ollama_model_status_uses_structured_safe_errors(self) -> None:
        with (
            patch.object(main, "ensure_ollama_server_running", return_value=True),
            patch.object(main.subprocess, "run", side_effect=FileNotFoundError("private runtime path")),
        ):
            with self.assertRaises(main.HTTPException) as missing_runtime:
                main._ollama_model_exists_strict("gemma4:e2b")

        self.assertEqual(missing_runtime.exception.detail["code"], "runtime_missing")
        self.assertNotIn("private runtime path", missing_runtime.exception.detail["message"])

        failed = types.SimpleNamespace(returncode=1, stdout="", stderr="connection refused: private details")
        with (
            patch.object(main, "ensure_ollama_server_running", return_value=True),
            patch.object(main.subprocess, "run", return_value=failed),
        ):
            with self.assertRaises(main.HTTPException) as connection_failure:
                main._ollama_model_exists_strict("gemma4:e2b")

        self.assertEqual(connection_failure.exception.detail["code"], "server_unreachable")
        self.assertNotIn("private details", connection_failure.exception.detail["message"])

    def test_delete_ollama_model_rejects_configured_model(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)
        config = main.normalize_app_config({
            "summary": {"enabled": True, "provider": "ollama", "model": "llama3.2:3b"},
            "paths": {},
        })

        with patch("main.load_config", return_value=config):
            response = self.client.delete("/api/models/ollama/model", params={"model": "llama3.2:3b"})

        self.assertEqual(response.status_code, 409)

    def test_delete_ollama_model_switches_configured_model_to_replacement(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("gemma4:e2b", None)
        config_ref = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "model_options": [
                    {"model": "gemma4:e2b", "label": "2B"},
                    {"model": "gemma4:e4b", "label": "4B"},
                ],
            },
            "paths": {},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        fake_completed = types.SimpleNamespace(returncode=0, stdout="deleted", stderr="")
        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
            patch.object(main, "_ollama_model_exists_strict", return_value=True),
            patch.object(main, "ensure_ollama_server_running", return_value=True),
            patch.object(main.subprocess, "run", return_value=fake_completed) as run_mock,
        ):
            response = self.client.delete(
                "/api/models/ollama/model",
                params={"model": "gemma4:e2b", "delete_files": "true", "replacement_model": "gemma4:e4b"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["removed"])
        self.assertEqual(response.json()["replacement_model"], "gemma4:e4b")
        self.assertEqual(config_ref["summary"]["model"], "gemma4:e4b")
        run_mock.assert_called_once()

    def test_delete_ollama_model_rejects_uninstalled_replacement(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("gemma4:e2b", None)
        config_ref = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "model_options": [
                    {"model": "gemma4:e2b", "label": "2B"},
                    {"model": "gemma4:e4b", "label": "4B"},
                ],
            },
            "paths": {},
        })

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch.object(main, "_ollama_model_exists_strict", side_effect=lambda model: model == "gemma4:e2b"),
            patch.object(main.subprocess, "run") as run_mock,
        ):
            response = self.client.delete(
                "/api/models/ollama/model",
                params={"model": "gemma4:e2b", "delete_files": "true", "replacement_model": "gemma4:e4b"},
            )

        self.assertEqual(response.status_code, 400)
        self.assertIn("설치된 모델", response.json()["detail"])
        self.assertEqual(config_ref["summary"]["model"], "gemma4:e2b")
        run_mock.assert_not_called()

    def test_delete_ollama_model_removes_user_model_reference_by_default(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)
        config_ref = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "user_models": [{"model": "llama3.2:3b", "label": "직접 입력", "managed_by_app": True}],
            },
            "paths": {},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
            patch.object(main, "_ollama_model_exists_strict") as exists_mock,
            patch.object(main.subprocess, "run") as run_mock,
        ):
            response = self.client.delete("/api/models/ollama/model", params={"model": "llama3.2:3b"})

        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["removed"])
        self.assertNotIn("llama3.2:3b", {option["model"] for option in config_ref["summary"]["user_models"]})
        exists_mock.assert_not_called()
        run_mock.assert_not_called()

    def test_delete_ollama_model_deletes_pc_file_when_requested(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("llama3.2:3b", None)
        config_ref = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "user_models": [{"model": "llama3.2:3b", "label": "직접 입력", "managed_by_app": True}],
            },
            "paths": {},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        fake_completed = types.SimpleNamespace(returncode=0, stdout="deleted", stderr="")
        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
            patch.object(main, "_ollama_model_exists_strict", return_value=True),
            patch.object(main, "ensure_ollama_server_running", return_value=True),
            patch.object(main.subprocess, "run", return_value=fake_completed) as run_mock,
        ):
            with patch.object(main, "ensure_ollama_server_running", return_value=False):
                blocked = self.client.delete("/api/models/ollama/model", params={"model": "llama3.2:3b", "delete_files": "true"})
                self.assertEqual(blocked.status_code, 503, blocked.text)
                run_mock.assert_not_called()
                self.assertIn("llama3.2:3b", {option["model"] for option in config_ref["summary"]["user_models"]})
            response = self.client.delete("/api/models/ollama/model", params={"model": "llama3.2:3b", "delete_files": "true"})

        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["removed"])
        self.assertNotIn("llama3.2:3b", {option["model"] for option in config_ref["summary"]["user_models"]})
        run_mock.assert_called_once()

    def test_delete_ollama_model_rejects_untracked_pc_file_delete(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("external-model:latest", None)
        config_ref = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "user_models": [],
            },
            "paths": {},
        })

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch.object(main, "_ollama_model_exists_strict") as exists_mock,
            patch.object(main.subprocess, "run") as run_mock,
        ):
            response = self.client.delete(
                "/api/models/ollama/model",
                params={"model": "external-model:latest", "delete_files": "true"},
            )

        self.assertEqual(response.status_code, 403)
        exists_mock.assert_not_called()
        run_mock.assert_not_called()

    def test_delete_ollama_model_deletes_registered_user_model_without_app_pull(self) -> None:
        with main.OLLAMA_PULL_STATUS_LOCK:
            main.OLLAMA_PULL_STATUS.pop("external-model:latest", None)
        config_ref = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "user_models": [{"model": "external-model:latest", "label": "직접 입력"}],
            },
            "paths": {},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        fake_completed = types.SimpleNamespace(returncode=0, stdout="deleted", stderr="")
        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
            patch.object(main, "_ollama_model_exists_strict", return_value=True),
            patch.object(main, "ensure_ollama_server_running", return_value=True),
            patch.object(main.subprocess, "run", return_value=fake_completed) as run_mock,
        ):
            response = self.client.delete(
                "/api/models/ollama/model",
                params={"model": "external-model:latest", "delete_files": "true"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["removed"])
        self.assertNotIn("external-model:latest", {option["model"] for option in config_ref["summary"]["user_models"]})
        run_mock.assert_called_once()

    def test_update_settings_remembered_model_is_not_app_managed_for_pc_delete(self) -> None:
        config_ref = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "provider": "ollama",
                "model": "gemma4:e2b",
                "user_models": [],
            },
            "paths": {},
        })

        def fake_save_config(config: dict, config_path: str = "config.json") -> None:
            config_ref.clear()
            config_ref.update(copy.deepcopy(config))

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy(config_ref)),
            patch("main.save_config", side_effect=fake_save_config),
        ):
            response = self.client.patch(
                "/api/settings",
                json={"summary": {"provider": "ollama", "model": "external-model:latest"}},
            )

        self.assertEqual(response.status_code, 200, response.text)
        user_model = next(option for option in config_ref["summary"]["user_models"] if option["model"] == "external-model:latest")
        self.assertNotIn("managed_by_app", user_model)

        with (
            patch("main.load_config", side_effect=lambda: copy.deepcopy({
                **config_ref,
                "summary": {**config_ref["summary"], "model": "gemma4:e2b"},
            })),
            patch("main.save_config", side_effect=fake_save_config),
            patch.object(main, "_ollama_model_exists_strict", return_value=True),
            patch.object(main, "ensure_ollama_server_running", return_value=True),
            patch.object(main.subprocess, "run", return_value=types.SimpleNamespace(returncode=0, stdout="deleted", stderr="")) as run_mock,
        ):
            delete_response = self.client.delete(
                "/api/models/ollama/model",
                params={"model": "external-model:latest", "delete_files": "true"},
            )

        self.assertEqual(delete_response.status_code, 200, delete_response.text)
        self.assertTrue(delete_response.json()["removed"])
        run_mock.assert_called_once()

    def test_model_status_uses_faster_whisper_even_with_legacy_selection(self) -> None:
        fake_status = {
            "models": [
                {"key": "stt_faster_whisper", "installed": False, "required": True},
                {"key": "diarization", "installed": True, "required": True},
            ]
        }

        with (
            patch("main.get_model_status", return_value=fake_status),
            patch("main.load_config", return_value={"stt": {"selected_model": "qwen3-asr"}, "diarization": {"enabled": False}}),
            patch("main.get_stt_device_status", return_value={"gpu_usable": False, "gpu_reason": "GPU unavailable", "recommended_device": "cpu", "selected_device_allowed": ["cpu"]}),
            patch.object(main, "ollama_model_exists", return_value=False),
        ):
            response = self.client.get("/api/models/status")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        required_by_key = {model["key"]: model["required"] for model in payload["models"]}
        self.assertTrue(required_by_key["stt_faster_whisper"])
        self.assertFalse(required_by_key["diarization"])
        self.assertFalse(payload["diarization_enabled"])
        self.assertFalse(payload["ready"])
        self.assertEqual(payload["selected_stt_model"], "faster-whisper-large-v3")

    def test_summary_model_readiness_reports_missing_default_ollama_model(self) -> None:
        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "wait_for_ollama_preparation", return_value=True),
            patch.object(main, "read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True)),
        ):
            readiness = main._summary_model_readiness({"summary": {"enabled": True}, "paths": {}})

        self.assertFalse(readiness["ready"])
        self.assertEqual(readiness["status"], "skipped")
        self.assertIn("gemma4:e2b", readiness["message"])

    def test_summary_model_readiness_accepts_available_ollama_model(self) -> None:
        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "wait_for_ollama_preparation", return_value=True),
            patch.object(main, "read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("gemma-4b",))),
        ):
            readiness = main._summary_model_readiness({"summary": {"enabled": True, "model": "gemma-4b"}, "paths": {}})

        self.assertTrue(readiness["ready"])
        self.assertEqual(readiness["status"], "ready")

    def test_summary_model_readiness_accepts_available_gemma4_4b_fallback(self) -> None:
        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "wait_for_ollama_preparation", return_value=True),
            patch.object(main, "read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("gemma4:e4b",))),
        ):
            readiness = main._summary_model_readiness({"summary": {"enabled": True, "model": "gemma4:e2b"}, "paths": {}})
            resolved_model = readiness["model"]

        self.assertTrue(readiness["ready"])
        self.assertEqual(readiness["status"], "ready")
        self.assertEqual(resolved_model, "gemma4:e4b")
        self.assertEqual(readiness, _ready_model("gemma4:e4b"))

    def test_unavailable_model_fixture_matches_runtime_response(self):
        with patch.object(main, "ollama_executable_available", return_value=False):
            result = main._summary_model_readiness({"summary": {"model": "gemma4:e2b"}})
        self.assertEqual(result, _unavailable_model("runtime_missing"))

    def test_models_status_marks_llm_ready_when_configured_option_fallback_installed(self) -> None:
        config = main.normalize_app_config({
            "paths": {"stt_model": "../models/faster-whisper-large-v3"},
            "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
            "diarization": {"enabled": False},
            "summary": {"enabled": True, "model": "gemma4:e2b"},
        })

        def fake_ollama_exists(model_name: str, *, start_server: bool = True) -> bool:
            return model_name == "gemma4:e4b"

        with (
            patch("main.load_config", return_value=config),
            patch("main.get_stt_device_status", return_value={"gpu_usable": False, "gpu_reason": "GPU unavailable", "recommended_device": "cpu", "selected_device_allowed": ["cpu"]}),
            patch("model_manager.read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("gemma4:e4b",))),
            patch.object(main, "ollama_model_exists", side_effect=fake_ollama_exists),
        ):
            response = self.client.get("/api/models/status")

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        llm_model = next(model for model in payload["models"] if model["key"] == "llm")
        self.assertTrue(payload["summary_ready"])
        self.assertTrue(llm_model["installed"])
        self.assertEqual(llm_model["installed_model"], "gemma4:e4b")

    def test_summary_model_readiness_does_not_fallback_for_custom_missing_model(self) -> None:
        config = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "model": "custom-summary:latest",
                "user_models": [{"model": "custom-summary:latest", "label": "직접 입력"}],
            },
            "paths": {},
        })

        with (
            patch.object(main, "ollama_executable_available", return_value=True),
            patch.object(main, "wait_for_ollama_preparation", return_value=True),
            patch.object(main, "read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("gemma4:e4b",))),
        ):
            readiness = main._summary_model_readiness(config)
            resolved_model = main._resolve_summary_model(config, ollama_models=("gemma4:e4b",))

        self.assertFalse(readiness["ready"])
        self.assertEqual(readiness["status"], "skipped")
        self.assertEqual(resolved_model, "custom-summary:latest")
        self.assertIn("custom-summary:latest", readiness["message"])
        self.assertEqual(readiness, _unavailable_model(model=resolved_model))

    def test_summary_model_readiness_treats_missing_extensionless_absolute_path_as_local(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing_model = str(Path(tmp) / "summary-model")
            config = main.normalize_app_config({
                "summary": {"enabled": True, "model": missing_model},
                "paths": {},
            })

            with patch.object(main, "ollama_model_exists") as model_exists:
                readiness = main._summary_model_readiness(config, start_ollama=False)

        self.assertFalse(readiness["ready"])
        self.assertEqual(readiness["reason"], "model_missing")
        model_exists.assert_not_called()

    def test_model_status_uses_summary_model_options_from_config(self) -> None:
        config = main.normalize_app_config({
            "summary": {
                "enabled": True,
                "model": "llama3.2:3b",
                "model_options": [
                    {
                        "model": "llama3.2:3b",
                        "label": "선택 3B",
                        "description": "사용자 지정 요약 모델입니다.",
                        "url": "https://ollama.com/library/llama3.2",
                        "command": "ollama run llama3.2:3b",
                    }
                ],
            },
            "paths": {},
        })

        with patch("model_manager.read_ollama_model_inventory", return_value=model_manager.OllamaModelInventory(True, ("llama3.2:3b",))):
            status = get_model_status(main.BASE_DIR, config)

        llm_model = next(model for model in status["models"] if model["key"] == "llm")
        self.assertTrue(llm_model["installed"])
        self.assertEqual(llm_model["configured_model"], "llama3.2:3b")
        self.assertEqual(llm_model["install_command"], "ollama run llama3.2:3b")
        self.assertEqual(llm_model["install_options"][0]["model"], "llama3.2:3b")

    def test_export_download_title_prefers_custom_filename(self) -> None:
        title = main._export_download_title(
            {"exportScope": "organized", "downloadFilename": "사용자 지정 파일명"},
            "원래 제목",
        )

        self.assertEqual(title, "사용자 지정 파일명")

    def test_save_copy_rejects_missing_origin(self) -> None:
        response = self.client.post("/api/export-record/txt/save-copy", json={"title": "테스트 회의"})

        self.assertEqual(response.status_code, 403)

    def test_save_copy_rejects_disallowed_origin(self) -> None:
        response = self.client.post(
            "/api/export-record/txt/save-copy",
            json={"title": "테스트 회의"},
            headers={"Origin": "https://example.invalid"},
        )

        self.assertEqual(response.status_code, 403)

    def test_save_copy_accepts_allowed_origin(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            target_path = Path(tmpdir) / "meeting.txt"

            def fake_export_record_to_download_path(kind, payload, output_path):
                output_path.write_text("ok", encoding="utf-8")
                return {"summary": {"title": payload.get("title") or "회의록"}}

            with (
                patch.object(main, "_unique_download_path", return_value=target_path),
                patch.object(main, "_export_record_to_download_path", side_effect=fake_export_record_to_download_path),
            ):
                response = self.client.post(
                    "/api/export-record/txt/save-copy",
                    json={"title": "테스트 회의"},
                    headers={"Origin": "http://localhost:5173"},
                )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["kind"], "txt")

    def test_save_copy_accepts_env_configured_origin(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            target_path = Path(tmpdir) / "meeting.txt"

            def fake_export_record_to_download_path(kind, payload, output_path):
                output_path.write_text("ok", encoding="utf-8")
                return {"summary": {"title": payload.get("title") or "회의록"}}

            with (
                patch.dict(os.environ, {"MEETING_AI_SAVE_COPY_ALLOWED_ORIGINS": "http://localhost:5174"}),
                patch.object(main, "_unique_download_path", return_value=target_path),
                patch.object(main, "_export_record_to_download_path", side_effect=fake_export_record_to_download_path),
            ):
                response = self.client.post(
                    "/api/export-record/txt/save-copy",
                    json={"title": "테스트 회의"},
                    headers={"Origin": "http://localhost:5174"},
                )

        self.assertEqual(response.status_code, 200, response.text)

    def test_extract_audio_copy_rejects_missing_origin(self) -> None:
        response = self.client.post(
            "/api/tools/extract-audio/save-copy",
            files={"file": ("meeting.mp4", b"video", "video/mp4")},
        )

        self.assertEqual(response.status_code, 403)

    def test_extract_audio_copy_saves_converted_wav(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            target_path = Path(tmpdir) / "meeting.wav"
            fake_config = {
                "paths": {"temp_dir": tmpdir, "ffmpeg": "ffmpeg.exe"},
                "preprocessing": {},
            }

            def fake_convert(input_path, output_path, ffmpeg_path, preprocessing):
                self.assertTrue(input_path.endswith("source.mp4"))
                self.assertEqual(ffmpeg_path, os.path.join(BACKEND_DIR, "ffmpeg.exe"))
                self.assertEqual(preprocessing, {"enabled": False})
                Path(output_path).write_bytes(b"wav")
                return {"path": output_path, "preprocessing": {}}

            with (
                patch.object(main, "load_config", return_value=fake_config),
                patch.object(main, "_unique_download_path", return_value=target_path),
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert),
            ):
                response = self.client.post(
                    "/api/tools/extract-audio/save-copy",
                    files={"file": ("meeting.mp4", b"video", "video/mp4")},
                    headers={"Origin": "http://localhost:5173"},
                )

            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["kind"], "audio")
            self.assertEqual(response.json()["saved_path"], str(target_path))
            self.assertEqual(target_path.read_bytes(), b"wav")

    def test_extract_audio_copy_rejects_unsupported_extension(self) -> None:
        response = self.client.post(
            "/api/tools/extract-audio/save-copy",
            files={"file": ("meeting.txt", b"text", "text/plain")},
            headers={"Origin": "http://localhost:5173"},
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"], "지원하지 않는 파일 형식입니다.")

    def test_audio_output_rejects_missing_origin(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            paths = build_job_checkpoint_paths(tmpdir, "unit_audio_origin")
            os.makedirs(os.path.dirname(paths.source_wav_path), exist_ok=True)
            Path(paths.source_wav_path).write_bytes(b"wav")
            with patch.object(main, "load_config", return_value={"paths": {"temp_dir": tmpdir}}):
                response = self.client.get("/api/outputs/unit_audio_origin/audio")

        self.assertEqual(response.status_code, 403)

    def test_audio_output_accepts_allowed_origin(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            paths = build_job_checkpoint_paths(tmpdir, "unit_audio_origin_ok")
            os.makedirs(os.path.dirname(paths.source_wav_path), exist_ok=True)
            Path(paths.source_wav_path).write_bytes(b"wav")
            with patch.object(main, "load_config", return_value={"paths": {"temp_dir": tmpdir}}):
                for origin in ("http://localhost:5173", "tauri://localhost"):
                    with self.subTest(origin=origin):
                        response = self.client.get(
                            "/api/outputs/unit_audio_origin_ok/audio",
                            headers={"Origin": origin},
                        )
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertEqual(response.content, b"wav")
                        head = self.client.head(
                            "/api/outputs/unit_audio_origin_ok/audio",
                            headers={"Origin": origin},
                        )
                        self.assertEqual(head.status_code, 200)
                        self.assertEqual(head.content, b"")
                        self.assertEqual(head.headers["content-length"], "3")

    def test_auto_save_completed_outputs_copies_enabled_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            source_dir = Path(tmpdir) / "source"
            download_dir = Path(tmpdir) / "downloads"
            source_dir.mkdir()
            download_dir.mkdir()
            hwpx_path = source_dir / "report.hwpx"
            audio_path = source_dir / "source.wav"
            hwpx_path.write_bytes(b"hwpx")
            audio_path.write_bytes(b"wav")

            def fake_unique_download_path(filename: str) -> Path:
                return download_dir / filename

            with patch.object(main, "_unique_download_path", side_effect=fake_unique_download_path):
                saved, errors = main._auto_save_completed_outputs(
                    result_data={"summary": {"title": "회의"}},
                    title="회의",
                    hwpx_path=str(hwpx_path),
                    audio_path=str(audio_path),
                    privacy_config={
                        "auto_save_hwpx_copy": True,
                        "auto_save_audio_copy": True,
                    },
                )

        self.assertEqual(errors, {})
        self.assertIn("hwpx", saved)
        self.assertIn("audio", saved)
        self.assertTrue(saved["hwpx"].endswith(".hwpx"))
        self.assertTrue(saved["audio"].endswith(".wav"))

    def test_auto_save_completed_outputs_respects_disabled_options(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            source_path = Path(tmpdir) / "report.hwpx"
            source_path.write_bytes(b"hwpx")

            with patch.object(main, "_unique_download_path") as unique_download_path:
                saved, errors = main._auto_save_completed_outputs(
                    result_data={"summary": {"title": "회의"}},
                    title="회의",
                    hwpx_path=str(source_path),
                    audio_path=None,
                    privacy_config={
                        "auto_save_hwpx_copy": False,
                        "auto_save_audio_copy": False,
                    },
                )

        self.assertEqual(saved, {})
        self.assertEqual(errors, {})
        unique_download_path.assert_not_called()

    def test_auto_save_completed_outputs_reports_enabled_missing_artifact(self) -> None:
        saved, errors = main._auto_save_completed_outputs(
            result_data={"summary": {"title": "회의"}},
            title="회의",
            hwpx_path=None,
            audio_path=None,
            privacy_config={
                "auto_save_hwpx_copy": True,
                "auto_save_audio_copy": True,
            },
        )

        self.assertEqual(saved, {})
        self.assertIn("hwpx", errors)
        self.assertIn("audio", errors)

    def test_model_status_requires_diarization_only_when_auto_generation_is_enabled(self) -> None:
        fake_status = {
            "models": [
                {"key": "stt_faster_whisper", "installed": True, "required": True},
                {"key": "diarization", "installed": False, "required": True},
            ]
        }

        with (
            patch("main.get_model_status", return_value=fake_status),
            patch("main.load_config", return_value={
                "stt": {"selected_model": "faster-whisper-large-v3"},
                "diarization": {"enabled": True, "generate_during_analysis": True},
            }),
            patch("main.get_stt_device_status", return_value={"gpu_usable": False, "gpu_reason": "GPU unavailable", "recommended_device": "cpu", "selected_device_allowed": ["cpu"]}),
        ):
            response = self.client.get("/api/models/status")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        required_by_key = {model["key"]: model["required"] for model in payload["models"]}
        self.assertTrue(required_by_key["diarization"])
        self.assertTrue(payload["diarization_enabled"])
        self.assertTrue(payload["diarization_generate_during_analysis"])
        self.assertFalse(payload["ready"])

    def test_model_status_does_not_require_diarization_for_manual_only_mode(self) -> None:
        fake_status = {
            "models": [
                {"key": "stt_faster_whisper", "installed": True, "required": True},
                {"key": "diarization", "installed": False, "required": True},
            ]
        }

        with (
            patch("main.get_model_status", return_value=fake_status),
            patch("main.load_config", return_value={
                "stt": {"selected_model": "faster-whisper-large-v3"},
                "diarization": {"enabled": True, "generate_during_analysis": False},
            }),
            patch("main.get_stt_device_status", return_value={"gpu_usable": False, "gpu_reason": "GPU unavailable", "recommended_device": "cpu", "selected_device_allowed": ["cpu"]}),
        ):
            response = self.client.get("/api/models/status")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        required_by_key = {model["key"]: model["required"] for model in payload["models"]}
        self.assertFalse(required_by_key["diarization"])
        self.assertTrue(payload["diarization_enabled"])
        self.assertFalse(payload["diarization_generate_during_analysis"])
        self.assertTrue(payload["ready"])

    def test_desktop_model_status_keeps_auto_diarization_on_without_blocking_transcription(self) -> None:
        with (
            patch("main.DESKTOP_ACTION_TOKEN", "unit-desktop-token"),
            patch("main.get_model_status", return_value={"models": [
                {"key": "stt_faster_whisper", "installed": True, "required": True},
                {"key": "diarization", "installed": False, "required": True},
            ]}),
            patch("main.load_config", return_value={"diarization": {"enabled": True, "generate_during_analysis": True}}),
            patch("main.get_stt_device_status", return_value={"gpu_usable": False}),
        ):
            response = self.client.get("/api/models/status", headers={"X-LMO-Desktop-Action-Token": "unit-desktop-token"})

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["ready"])
        self.assertTrue(payload["diarization_generate_during_analysis"])
        self.assertFalse(payload["models"][1]["installed"])
        self.assertFalse(payload["models"][1]["required"])

    def test_model_status_blocks_cuda_when_gpu_is_not_ready(self) -> None:
        fake_status = {
            "models": [
                {"key": "stt_faster_whisper", "installed": True, "required": True},
            ]
        }

        with (
            patch("main.get_model_status", return_value=fake_status),
            patch("main.load_config", return_value={"stt": {"selected_model": "faster-whisper-large-v3", "device": "cuda"}, "diarization": {"enabled": False}}),
            patch("main.get_stt_device_status", return_value={"gpu_usable": False, "gpu_reason": "CUDA 런타임 DLL이 준비되지 않았습니다.", "recommended_device": "cpu", "selected_device_allowed": ["cpu"]}),
        ):
            response = self.client.get("/api/models/status")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["selected_stt_device"], "cuda")
        self.assertFalse(payload["ready"])
        self.assertIn("CUDA 런타임 DLL이 준비되지 않았습니다.", payload["errors"][0])

    def test_legacy_cohere_stt_config_migrates_to_faster_whisper(self) -> None:
        config = {
            "paths": {"stt_model": "./models/stt/cohere-transcribe-03-2026"},
            "stt": {"selected_model": "cohere-transcribe-03-2026", "default_model": "cohere-transcribe-03-2026"},
        }

        migrated = normalize_stt_config(config)

        self.assertEqual(migrated["paths"]["stt_model"], "../models/faster-whisper-large-v3")
        self.assertEqual(migrated["stt"]["selected_model"], "faster-whisper-large-v3")
        self.assertEqual(migrated["stt"]["default_model"], "faster-whisper-large-v3")

    def test_config_normalization_adds_chunk_defaults(self) -> None:
        normalized = normalize_stt_config({
            "paths": {"stt_model": "../models/faster-whisper-large-v3"},
            "stt": {"selected_model": "faster-whisper-large-v3"},
            "processing": {},
        })

        self.assertEqual(normalized["stt"]["chunk_seconds"], 30)
        self.assertEqual(normalized["stt"]["device"], "cpu")
        self.assertEqual(normalized["processing"]["long_audio_chunk_seconds"], 30)
        self.assertTrue(normalized["diarization"]["enabled"])
        self.assertTrue(normalized["diarization"]["generate_during_analysis"])

    def test_generic_models_path_migrates_to_default_model_path(self) -> None:
        normalized = normalize_stt_config({
            "paths": {"stt_model": "../models"},
            "stt": {"selected_model": "qwen3-asr"},
        })

        self.assertEqual(normalized["paths"]["stt_model"], "../models/faster-whisper-large-v3")
        self.assertEqual(normalized["stt"]["selected_model"], "faster-whisper-large-v3")

    def test_settings_patch_rejects_auto_device(self) -> None:
        response = self.client.patch("/api/settings", json={"stt": {"device": "auto"}})

        self.assertEqual(response.status_code, 400)
        self.assertIn("cpu or cuda", response.json()["detail"])

    def test_model_path_resolution_removes_windows_extended_prefix(self) -> None:
        resolved = resolve_backend_path(
            "\\\\?\\D:\\Projects\\audio\\lmo_audio\\backend",
            "../models/faster-whisper-large-v3",
        )

        self.assertEqual(
            resolved,
            "D:\\Projects\\audio\\lmo_audio\\models\\faster-whisper-large-v3",
        )
        self.assertEqual(
            normalize_windows_path("\\\\?\\UNC\\server\\share\\models"),
            "\\\\server\\share\\models",
        )

    def test_analysis_job_registry_cancel_lifecycle(self) -> None:
        registry = AnalysisJobRegistry()
        cancel_event = registry.create("unit_job")

        self.assertFalse(cancel_event.is_set())
        self.assertTrue(registry.cancel("unit_job"))
        self.assertTrue(cancel_event.is_set())
        self.assertEqual(registry.get_action("unit_job"), "stop")
        registry.remove("unit_job")
        self.assertFalse(registry.cancel("unit_job"))

    def test_analysis_job_registry_records_cancel_action(self) -> None:
        registry = AnalysisJobRegistry()
        cancel_event = registry.create("unit_job")

        self.assertTrue(registry.cancel("unit_job", "cancel"))
        self.assertTrue(cancel_event.is_set())
        self.assertEqual(registry.get_action("unit_job"), "cancel")
        registry.remove("unit_job")

    def test_analysis_job_registry_rejects_duplicate_job_id(self) -> None:
        registry = AnalysisJobRegistry()
        first_event = registry.create("unit_job")

        with self.assertRaises(ValueError):
            registry.create("unit_job")

        self.assertTrue(registry.cancel("unit_job"))
        self.assertTrue(first_event.is_set())
        registry.remove("unit_job")

    def test_analysis_job_registry_remove_does_not_delete_newer_event(self) -> None:
        registry = AnalysisJobRegistry()
        stale_event = registry.create("unit_job")
        registry.remove("unit_job")
        current_event = registry.create("unit_job")

        registry.remove("unit_job", stale_event)

        self.assertTrue(registry.cancel("unit_job"))
        self.assertTrue(current_event.is_set())
        registry.remove("unit_job", current_event)
        self.assertFalse(registry.cancel("unit_job"))

    def test_analysis_heartbeat_marks_progress_without_changing_percent(self) -> None:
        heartbeat = make_analysis_heartbeat({
            "type": "progress",
            "mode": "real",
            "progress": 30,
            "message": "음성 인식 중입니다.",
            "status": "processing",
        })

        self.assertEqual(heartbeat["type"], "progress")
        self.assertEqual(heartbeat["mode"], "real")
        self.assertEqual(heartbeat["progress"], 30)
        self.assertTrue(heartbeat["heartbeat"])
        self.assertEqual(heartbeat["message"], "음성 인식 중입니다.")

    def test_analysis_heartbeat_preserves_eta_seconds_in_job_state(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            job_id = "unit_heartbeat_eta"
            paths = build_job_checkpoint_paths(temp_dir, job_id)
            Path(paths.root_dir).mkdir(parents=True, exist_ok=True)
            atomic_write_json(paths.state_path, {"stage": "transcribing"})
            fake_config = {"paths": {"temp_dir": temp_dir}}

            with patch("main.load_config", return_value=fake_config):
                main._record_analysis_heartbeat(job_id, {
                    "message": "Transcribing chunk 1/3...",
                    "progress": 30,
                    "status": "processing",
                    "eta_seconds": 123,
                })

            state = load_json_checkpoint(paths.state_path)
            self.assertEqual(state["last_progress"]["eta_seconds"], 123)

    def test_analysis_heartbeat_preserves_diarization_step_progress_in_job_state(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            job_id = "unit_heartbeat_null_eta"
            paths = build_job_checkpoint_paths(temp_dir, job_id)
            Path(paths.root_dir).mkdir(parents=True, exist_ok=True)
            atomic_write_json(paths.state_path, {"stage": "diarization"})
            fake_config = {"paths": {"temp_dir": temp_dir}}

            with patch("main.load_config", return_value=fake_config):
                main._record_analysis_heartbeat(job_id, {
                    "message": "Speaker Diarization & Alignment...",
                    "progress": 70,
                    "status": "processing",
                    "eta_seconds": None,
                    "diarization_step_progress": {"completed": 25, "total": 100},
                })

            state = load_json_checkpoint(paths.state_path)
            self.assertIsNone(state["last_progress"]["eta_seconds"])
            self.assertEqual(state["last_progress"]["diarization_step_progress"], {"completed": 25, "total": 100})

    def test_diarization_hook_limits_updates_without_delaying_step_boundaries(self) -> None:
        updates = []
        hook = _make_progress_hook(lambda message, step: updates.append((message, step)))

        with patch("pipeline.diarize.time.monotonic", side_effect=[1.0, 1.4, 2.1, 2.2, 2.3]):
            hook("segmentation", None, completed=0, total=100)
            hook("segmentation", None, completed=10, total=100)
            hook("segmentation", None, completed=50, total=100)
            hook("segmentation", None, completed=100, total=100)
            hook("embeddings", None, completed=0, total=50)
            hook("embeddings", None)

        self.assertEqual([step for _, step in updates], [
            {"completed": 0, "total": 100}, {"completed": 50, "total": 100},
            {"completed": 100, "total": 100}, {"completed": 0, "total": 50}, None,
        ])
        self.assertNotEqual(updates[2][0], updates[3][0])
        self.assertNotEqual(updates[3][0], updates[4][0])

    def test_real_analysis_stream_sends_heartbeat_during_long_worker_gap(self) -> None:
        work_dir = self.enterContext(tempfile.TemporaryDirectory(prefix="analysis-heartbeat-"))
        fake_config = {
            "paths": {
                "temp_dir": os.path.join(work_dir, "temp"),
                "stt_model": "../models/faster-whisper-large-v3",
                "qwen_aligner_model": "../models/Qwen3-ForcedAligner-0.6B",
            },
            "stt": {"selected_model": "faster-whisper-large-v3"},
            "diarization": {"enabled": False},
            "privacy": {"save_original_audio_copy": False},
        }

        def fake_process_audio_pipeline(upload_path, job_id, config, progress_callback, cancel_event=None):
            import time

            time.sleep(0.05)
            return {
                "job_id": job_id,
                "result_data": {
                    "summary": {
                        "overview": "테스트 회의 요약",
                        "topics": [],
                        "actions": [],
                    },
                    "segments": [],
                },
            }

        async def collect_events() -> list[str]:
            upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio"))
            events = []
            async for event in stream_real_analysis(
                "테스트 회의",
                "2026-05-08T10:00",
                "홍길동",
                upload,
                "unit_heartbeat_stream",
            ):
                events.append(event)
                if "event: done" in event:
                    break
            return events

        with (
            patch("main.ANALYSIS_HEARTBEAT_SECONDS", 0.01),
            patch("main.load_config", return_value=fake_config),
            patch("main.model_exists", return_value=True),
            patch("main.resolve_model_path", return_value="mock-model-path"),
            patch("main.process_audio_pipeline", side_effect=fake_process_audio_pipeline),
        ):
            events = asyncio.run(collect_events())

        body = "\n".join(events)
        self.assertIn('"heartbeat": true', body)
        self.assertIn("event: result", body)
        self.assertIn("event: done", body)

    def test_real_analysis_stream_sends_transcript_ready_marker(self) -> None:
        work_dir = self.enterContext(tempfile.TemporaryDirectory(prefix="analysis-transcript-ready-"))
        fake_config = {
            "paths": {
                "temp_dir": os.path.join(work_dir, "temp"),
                "stt_model": "../models/faster-whisper-large-v3",
                "qwen_aligner_model": "../models/Qwen3-ForcedAligner-0.6B",
            },
            "stt": {"selected_model": "faster-whisper-large-v3"},
            "diarization": {"enabled": False},
            "privacy": {"save_original_audio_copy": False},
        }

        def fake_process_audio_pipeline(upload_path, job_id, config, progress_callback, cancel_event=None):
            progress_callback(
                "대화록 저장이 완료되었습니다. 후속 정리를 확인하고 있습니다.",
                66,
                {"transcript_ready": True},
            )
            return {
                "job_id": job_id,
                "result_data": {
                    "summary": {"overview": "transcript ready test", "topics": [], "actions": []},
                    "segments": [{"start": 0.0, "end": 1.0, "text": "hello"}],
                },
            }

        async def collect_events() -> list[str]:
            upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio"))
            events = []
            async for event in stream_real_analysis(
                "transcript ready test",
                "2026-05-08T10:00",
                "tester",
                upload,
                "unit_transcript_ready_stream",
            ):
                events.append(event)
                if "event: done" in event:
                    break
            return events

        with (
            patch("main.load_config", return_value=fake_config),
            patch("main.model_exists", return_value=True),
            patch("main.resolve_model_path", return_value="mock-model-path"),
            patch("main.process_audio_pipeline", side_effect=fake_process_audio_pipeline),
        ):
            events = asyncio.run(collect_events())

        body = "\n".join(events)
        self.assertIn("event: progress", body)
        self.assertIn('"transcript_ready": true', body)
        self.assertIn("event: result", body)
        self.assertIn("event: done", body)

    def test_analyze_meeting_saves_upload_before_streaming(self) -> None:
        work_dir = self.enterContext(tempfile.TemporaryDirectory(prefix="analysis-upload-"))
        fake_config = {
            "paths": {
                "temp_dir": os.path.join(work_dir, "temp"),
                "output_dir": os.path.join(work_dir, "outputs"),
                "stt_model": "../models/faster-whisper-large-v3",
                "qwen_aligner_model": "../models/Qwen3-ForcedAligner-0.6B",
            },
            "stt": {"selected_model": "faster-whisper-large-v3"},
            "diarization": {"enabled": False},
            "privacy": {"save_original_audio_copy": False},
        }
        seen = {}

        def fake_process_audio_pipeline(upload_path, job_id, config, progress_callback, cancel_event=None):
            seen["upload_exists"] = os.path.exists(upload_path)
            seen["upload_size"] = os.path.getsize(upload_path)
            return {
                "job_id": job_id,
                "result_data": {
                    "summary": {
                        "overview": "테스트 회의 요약",
                        "topics": [],
                        "actions": [],
                    },
                    "segments": [],
                },
            }

        async def collect_events() -> list[str]:
            upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio bytes"))
            response = await main.analyze_meeting(
                title="테스트 회의",
                date="2026-05-12T10:00",
                participants="홍길동",
                file=upload,
                mode="real",
                job_id="unit_saved_before_stream",
                file_size=None,
                file_last_modified=None,
                resume_requested=False,
                meeting_purpose="",
                selected_report_template_id="standard-minutes",
                report_template="",
                selected_context_template_id="general",
                context_template="",
                selected_term_glossary_ids="",
                term_glossaries="",
            )
            upload.file.close()
            events = []
            async for chunk in response.body_iterator:
                events.append(chunk.decode("utf-8") if isinstance(chunk, bytes) else chunk)
                if "event: done" in events[-1]:
                    break
            return events

        with (
            patch("main.load_config", return_value=fake_config),
            patch("main.validate_media_duration", return_value=1),
            patch("main.model_exists", return_value=True),
            patch("main.resolve_model_path", return_value="mock-model-path"),
            patch("main.process_audio_pipeline", side_effect=fake_process_audio_pipeline),
        ):
            events = asyncio.run(collect_events())

        body = "\n".join(events)
        self.assertTrue(seen["upload_exists"])
        self.assertEqual(seen["upload_size"], len(b"audio bytes"))
        self.assertIn("event: result", body)
        self.assertIn("test_audio.wav", body)

    def test_real_analysis_stream_errors_after_stall_timeout(self) -> None:
        body = self._transcription_timeout_stream(waiting=False)
        self.assertIn("event: error", body)
        self.assertIn("너무 오래", body)
        self.assertIn("event: done", body)

    def test_real_analysis_does_not_timeout_while_waiting_for_stt(self) -> None:
        body = self._transcription_timeout_stream(waiting=True)
        self.assertIn('"stage": "stt_waiting"', body)
        self.assertIn("event: result", body)
        self.assertNotIn("event: error", body)

    def test_speech_waiter_can_retry_after_cancelled_native_owner_returns(self) -> None:
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        gate = SpeechExecutionGate()
        owner_cancelled = Event()
        waiter_reported = Event()

        def wait_for_speech():
            with gate.claim(None, waiter_reported.set):
                self.fail("waiter ran while cancelled native work still owned the slot")

        with ThreadPoolExecutor(max_workers=1) as executor:
            with gate.claim(owner_cancelled, lambda: self.fail("initial owner waited")):
                waiter = executor.submit(wait_for_speech)
                self.assertTrue(waiter_reported.wait(timeout=2))
                owner_cancelled.set()
                with self.assertRaises(SpeechWorkerFinishingError):
                    waiter.result(timeout=2)
            with gate.claim(None, lambda: self.fail("slot was not released")):
                pass

    def _transcription_timeout_stream(self, *, waiting: bool) -> str:
        work_dir = self.enterContext(tempfile.TemporaryDirectory(prefix="analysis-stall-"))
        fake_config = {
            "paths": {
                "temp_dir": os.path.join(work_dir, "temp"),
                "stt_model": "../models/faster-whisper-large-v3",
                "qwen_aligner_model": "../models/Qwen3-ForcedAligner-0.6B",
            },
            "stt": {"selected_model": "faster-whisper-large-v3"},
            "diarization": {"enabled": False},
            "privacy": {"save_original_audio_copy": False},
        }

        def fake_process_audio_pipeline(upload_path, job_id, config, progress_callback, cancel_event=None):
            import time

            if waiting:
                progress_callback("Waiting for STT", 25, {"stage": "stt_waiting"})
            else:
                progress_callback("Transcribing chunk 1/10...", 30)
            time.sleep(0.2)
            return {
                "job_id": job_id,
                "result_data": {"summary": {}, "segments": []},
            }

        async def collect_events() -> list[str]:
            upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio"))
            events = []
            async for event in stream_real_analysis(
                "stall test",
                "2026-05-08T10:00",
                "tester",
                upload,
                "unit_stall_timeout",
            ):
                events.append(event)
                if "event: done" in event:
                    break
            return events

        with (
            patch("main.ANALYSIS_HEARTBEAT_SECONDS", 0.01),
            patch("main.get_analysis_stall_timeout_seconds", side_effect=lambda progress: (
                0.02 if progress.get("stage") == "stt_waiting"
                or str(progress.get("message")).startswith("Transcribing chunk") else 5
            )),
            patch("main.load_config", return_value=fake_config),
            patch("main.model_exists", return_value=True),
            patch("main.resolve_model_path", return_value="mock-model-path"),
            patch("main.process_audio_pipeline", side_effect=fake_process_audio_pipeline),
        ):
            events = asyncio.run(collect_events())

        return "\n".join(events)

    def test_real_analysis_stream_rejects_duplicate_job_id_without_overwriting_registry(self) -> None:
        async def collect_events() -> list[str]:
            upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio"))
            events = []
            async for event in stream_real_analysis(
                "테스트 회의",
                "2026-05-08T10:00",
                "홍길동",
                upload,
                "unit_duplicate_job",
            ):
                events.append(event)
                if "event: done" in event:
                    break
            return events

        cancel_event = main.ANALYSIS_JOBS.create("unit_duplicate_job")
        try:
            events = asyncio.run(collect_events())
        finally:
            main.ANALYSIS_JOBS.remove("unit_duplicate_job", cancel_event)

        body = "\n".join(events)
        self.assertIn("event: error", body)
        self.assertIn("already exists", body)
        self.assertFalse(cancel_event.is_set())

    def test_real_analysis_stream_emits_cancelled_even_when_cleanup_fails(self) -> None:
        work_dir = self.enterContext(tempfile.TemporaryDirectory(prefix="analysis-cancel-cleanup-"))
        fake_config = {
            "paths": {
                "temp_dir": os.path.join(work_dir, "temp"),
                "stt_model": "../models/faster-whisper-large-v3",
                "qwen_aligner_model": "../models/Qwen3-ForcedAligner-0.6B",
            },
            "stt": {"selected_model": "faster-whisper-large-v3"},
            "diarization": {"enabled": False},
            "privacy": {"save_original_audio_copy": False},
        }

        def fake_process_audio_pipeline(upload_path, job_id, config, progress_callback, cancel_event):
            raise AnalysisCancelledError("분석이 취소되었습니다.")

        async def collect_events() -> list[str]:
            upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio"))
            events = []
            async for event in stream_real_analysis(
                "테스트 회의",
                "2026-05-08T10:00",
                "홍길동",
                upload,
                "unit_cancel_cleanup",
            ):
                events.append(event)
                if "event: done" in event:
                    break
            return events

        with (
            patch("main.load_config", return_value=fake_config),
            patch("main.model_exists", return_value=True),
            patch("main.resolve_model_path", return_value="mock-model-path"),
            patch("main.process_audio_pipeline", side_effect=fake_process_audio_pipeline),
            patch("main._delete_job_artifacts", side_effect=RuntimeError("cleanup failed")),
            patch("main.logging.exception"),
        ):
            events = asyncio.run(collect_events())

        body = "\n".join(events)
        self.assertIn("event: stopped", body)
        self.assertIn("event: done", body)
        self.assertFalse(main.ANALYSIS_JOBS.cancel("unit_cancel_cleanup"))

    def test_real_analysis_cancel_persists_checkpoint_state(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            fake_config = {
                "paths": {
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "stt_model": "../models/faster-whisper-large-v3",
                    "qwen_aligner_model": "../models/Qwen3-ForcedAligner-0.6B",
                },
                "stt": {"selected_model": "faster-whisper-large-v3"},
                "diarization": {"enabled": False},
                "privacy": {"save_original_audio_copy": False},
            }

            def fake_process_audio_pipeline(upload_path, job_id, config, progress_callback, cancel_event):
                raise AnalysisCancelledError("분석이 취소되었습니다.")

            async def collect_events() -> list[str]:
                upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio"))
                events = []
                async for event in stream_real_analysis(
                    "테스트 회의",
                    "2026-05-08T10:00",
                    "홍길동",
                    upload,
                    "unit_cancel_persist",
                ):
                    events.append(event)
                    if "event: done" in event:
                        break
                return events

            with (
                patch("main.load_config", return_value=fake_config),
                patch("main.model_exists", return_value=True),
                patch("main.resolve_model_path", return_value="mock-model-path"),
                patch("main.process_audio_pipeline", side_effect=fake_process_audio_pipeline),
            ):
                events = asyncio.run(collect_events())

            body = "\n".join(events)
            paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "unit_cancel_persist")
            state = load_json_checkpoint(paths.state_path)

            self.assertIn("event: stopped", body)
            self.assertIn('"status": "stopped"', body)
            self.assertIn("분석을 중지했습니다", body)
            self.assertEqual(state["stage"], "stopped")
            self.assertTrue(state["cancelled"])
            self.assertEqual(state["cancel_action"], "stop")
            self.assertTrue(state["resume_supported"])
            self.assertIsNone(state["last_progress"]["eta_seconds"])

    def test_real_analysis_cancel_action_deletes_resume_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            fake_config = {
                "paths": {
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "stt_model": "../models/faster-whisper-large-v3",
                    "qwen_aligner_model": "../models/Qwen3-ForcedAligner-0.6B",
                },
                "stt": {"selected_model": "faster-whisper-large-v3"},
                "diarization": {"enabled": False},
                "privacy": {"save_original_audio_copy": False},
            }

            def fake_process_audio_pipeline(upload_path, job_id, config, progress_callback, cancel_event):
                main.ANALYSIS_JOBS.cancel(job_id, "cancel")
                raise AnalysisCancelledError("분석이 취소되었습니다.")

            async def collect_events() -> list[str]:
                upload = UploadFile(filename="test_audio.wav", file=BytesIO(b"audio"))
                events = []
                async for event in stream_real_analysis(
                    "테스트 회의",
                    "2026-05-08T10:00",
                    "홍길동",
                    upload,
                    "unit_cancel_delete",
                ):
                    events.append(event)
                    if "event: done" in event:
                        break
                return events

            with (
                patch("main.load_config", return_value=fake_config),
                patch("main.model_exists", return_value=True),
                patch("main.resolve_model_path", return_value="mock-model-path"),
                patch("main.process_audio_pipeline", side_effect=fake_process_audio_pipeline),
            ):
                events = asyncio.run(collect_events())

            body = "\n".join(events)
            paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "unit_cancel_delete")

            self.assertIn('"action": "cancel"', body)
            self.assertIn('"status": "cancelled"', body)
            self.assertFalse(os.path.exists(paths.state_path))

    def test_resume_candidates_returns_matching_unfinished_job(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            fake_config = {
                "paths": {
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "stt_model": "../models/faster-whisper-large-v3",
                    "diarization_model": "",
                    "llm_model": "",
                },
                "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            matching_paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "resume_match")
            os.makedirs(os.path.dirname(matching_paths.state_path), exist_ok=True)
            atomic_write_json(matching_paths.state_path, {
                "job_id": "resume_match",
                "stage": "cancelled",
                "resume_supported": True,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "config_fingerprint": main._analysis_config_fingerprint(fake_config),
                "completed_chunk_indices": [0, 1],
                "chunk_count": 4,
                "last_progress": {
                    "message": "대화록 저장이 완료되었습니다. 후속 정리를 확인하고 있습니다.",
                    "progress": 66,
                    "status": "processing",
                    "transcript_ready": True,
                },
                "transcript_ready": True,
                "updated_at": "2026-05-13T09:30:00",
            })
            completed_paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "resume_done")
            os.makedirs(os.path.dirname(completed_paths.state_path), exist_ok=True)
            atomic_write_json(completed_paths.state_path, {
                "job_id": "resume_done",
                "stage": "completed",
                "resume_supported": True,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "config_fingerprint": main._analysis_config_fingerprint(fake_config),
                "updated_at": "2026-05-13T09:40:00",
            })

            with patch("main.load_config", return_value=fake_config):
                response = self.client.post(
                    "/api/analyze/resume-candidates",
                    json={
                        "source_filename": "meeting.mp4",
                        "source_size": 1234,
                        "source_last_modified": 987654321,
                    },
                )

            self.assertEqual(response.status_code, 200)
            payload = response.json()
            self.assertEqual(payload["recommended_job_id"], "resume_match")
            self.assertEqual(len(payload["candidates"]), 1)
            self.assertEqual(payload["candidates"][0]["job_id"], "resume_match")
            self.assertEqual(payload["candidates"][0]["completed_chunk_count"], 2)
            self.assertTrue(payload["candidates"][0]["last_progress"]["transcript_ready"])

    def test_duplicate_source_is_blocked_before_first_checkpoint(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = main.normalize_app_config({"paths": {"temp_dir": work_dir, "output_dir": work_dir}})
            audio = _pcm_wav_fixture()
            source = {"source_filename": " early.wav", "source_size": len(audio), "source_last_modified": 1234}
            form = {"title": "회의", "date": "2026-11-20", "file_size": str(len(audio)), "file_last_modified": "1234"}
            files = {"file": (source["source_filename"], audio, "audio/wav")}
            observed = {}

            def inspect_pending_admission(_terms, _model_path):
                for name, terms in (("legacy", {}), ("same_terms", {"stt_hotwords": ["EFSA"]})):
                    observed[name] = self.client.post("/api/analyze/resume-candidates", json={**source, **terms}).json()
                observed["draft"] = self.client.post("/api/analyze/draft-statuses", json={"job_ids": ["first"]}).json()
                observed["duplicate"] = self.client.post("/api/analyze", data={**form, "job_id": "duplicate"}, files=files)
                observed["other"] = self.client.post("/api/analyze/resume-candidates", json={
                    **source, "source_last_modified": 5678,
                }).json()
                observed["different_filename"] = self.client.post("/api/analyze/resume-candidates", json={
                    **source, "source_filename": "early.wav",
                }).json()

            async def stream(_title, _date, _participants, _file, job_id, **options):
                try:
                    if job_id == "first":
                        observed["before_first_chunk"] = await main.analyze_resume_candidates({**source, "stt_hotwords": ["BioHub"]})
                    yield main.sse_event("[DONE]", event="done")
                finally:
                    main.ANALYSIS_JOBS.remove(job_id, options["prepared_cancel_event"])

            with (
                patch("main.load_config", return_value=config),
                patch("main.validate_media_duration"),
                patch("main.validate_stt_hotword_budget", side_effect=inspect_pending_admission),
                patch("main.stream_real_analysis", new=stream),
            ):
                first = self.client.post("/api/analyze", data={
                    **form, "job_id": "first", "stt_hotwords": '["EFSA"]',
                }, files=files)
                after = self.client.post("/api/analyze/resume-candidates", json=source).json()
                retry = self.client.post("/api/analyze", data={**form, "job_id": "retry"}, files=files)

            self.assertEqual(first.status_code, 200, first.text)
            for name, same_terms in (("legacy", False), ("same_terms", True), ("before_first_chunk", False)):
                with self.subTest(name=name):
                    payload = observed[name]
                    self.assertIsNone(payload["recommended_job_id"])
                    self.assertEqual(len(payload["candidates"]), 1)
                    candidate = payload["candidates"][0]
                    self.assertEqual(candidate["job_id"], "first")
                    self.assertTrue(candidate["active"])
                    self.assertEqual(candidate["completed_chunk_count"], 0)
                    self.assertEqual(candidate["stt_hotwords_match"], same_terms)
            self.assertEqual(observed["draft"]["drafts"][0]["status"], "active")
            duplicate = observed["duplicate"]
            self.assertEqual(duplicate.status_code, 409, duplicate.text)
            self.assertEqual(duplicate.json()["detail"]["code"], "analysis_source_active")
            self.assertFalse(Path(build_job_checkpoint_paths(work_dir, "duplicate").root_dir).exists())
            self.assertEqual(observed["other"]["candidates"], [])
            self.assertEqual(observed["different_filename"]["candidates"], [])
            self.assertEqual(after["candidates"], [])
            self.assertEqual(retry.status_code, 200, retry.text)

    def test_hotword_mismatch_rejects_both_same_job_entry_paths_before_upload(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = main.normalize_app_config({"paths": {"temp_dir": work_dir, "output_dir": work_dir}})
            job_id = "hotwords_a"
            paths = build_job_checkpoint_paths(work_dir, job_id)
            atomic_write_json(paths.state_path, {
                "stt_hotwords_fingerprint": main.stt_hotwords_fingerprint(["EFSA"]),
                "config_fingerprint": main._analysis_config_fingerprint(config),
                "stage": "transcribing",
                "resume_supported": True,
                "source_filename": "meeting.wav",
                "completed_chunk_indices": [0],
            })
            state_before = Path(paths.state_path).read_bytes()
            with patch("main.load_config", return_value=config), patch("main.save_analysis_upload") as upload:
                for terms, resume in ((["BioHub"], "true"), ([], "false")):
                    response = self.client.post("/api/analyze", data={
                        "title": "회의", "date": "2026-11-20", "job_id": job_id,
                        "resume_requested": resume, "stt_hotwords": json.dumps(terms),
                    }, files={"file": ("meeting.wav", _pcm_wav_fixture(), "audio/wav")})
                    self.assertEqual(response.status_code, 409, response.text)
                    self.assertEqual(response.json()["detail"]["code"], "stt_hotwords_mismatch")
                    self.assertFalse(main.ANALYSIS_JOBS.has(job_id))
                upload.assert_not_called()
                for terms, expected in ((["EFSA"], True), (["BioHub"], False), ([], False)):
                    candidates = self.client.post("/api/analyze/resume-candidates", json={
                        "source_filename": "meeting.wav", "stt_hotwords": terms,
                    }).json()["candidates"]
                    self.assertEqual(candidates[0]["job_id"], job_id)
                    self.assertEqual(candidates[0]["stt_hotwords_match"], expected)
                legacy_request = {"source_filename": "meeting.wav"}
                legacy = self.client.post("/api/analyze/resume-candidates", json=legacy_request).json()
                self.assertEqual(legacy, {"candidates": [], "recommended_job_id": None})
                active_job = main.ANALYSIS_JOBS.create(job_id)
                try:
                    legacy = self.client.post("/api/analyze/resume-candidates", json=legacy_request).json()
                    self.assertIsNone(legacy["recommended_job_id"])
                    self.assertTrue(legacy["candidates"][0]["active"])
                finally:
                    main.ANALYSIS_JOBS.remove(job_id, active_job)
            self.assertEqual(Path(paths.state_path).read_bytes(), state_before)

    def test_hotwords_pass_from_multipart_through_admission_to_analysis_stream(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = main.normalize_app_config({"paths": {"temp_dir": work_dir, "output_dir": work_dir}})
            audio = _pcm_wav_fixture()
            for job_id, raw_terms, expected in (
                ("multipart_with_terms", '[" EFSA ", "A-007", "1,000톤", "EFSA"]', ["EFSA", "A-007", "1,000톤"]),
                ("multipart_without_terms", None, []),
            ):
                with self.subTest(job_id=job_id):
                    async def stream(_title, _date, _participants, _file, admitted_job_id, **options):
                        self.assertEqual(admitted_job_id, job_id)
                        self.assertEqual(options["stt_hotwords"], expected)
                        self.assertEqual(Path(options["prepared_upload_path"]).read_bytes(), audio)
                        main.ANALYSIS_JOBS.remove(job_id, options["prepared_cancel_event"])
                        yield main.sse_event("[DONE]", event="done")

                    form = {"title": "회의", "date": "2026-11-20", "job_id": job_id}
                    if raw_terms is not None:
                        form["stt_hotwords"] = raw_terms
                    with (
                        patch("main.load_config", return_value=config),
                        patch("main.validate_media_duration"),
                        patch("main.validate_stt_hotword_budget") as validate_budget,
                        patch("main.stream_real_analysis", new=stream),
                    ):
                        response = self.client.post("/api/analyze", data=form,
                            files={"file": ("meeting.wav", audio, "audio/wav")})
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertIn("event: done", response.text)
                    if expected:
                        validate_budget.assert_called_once()
                        self.assertEqual(validate_budget.call_args.args[0], expected)
                    else:
                        validate_budget.assert_not_called()
                    paths = build_job_checkpoint_paths(work_dir, job_id)
                    state = load_json_checkpoint(paths.state_path)
                    self.assertEqual(state["stt_hotwords_fingerprint"], main.stt_hotwords_fingerprint(expected))

    def test_hotword_precheck_reports_the_engine_reason_before_any_upload(self) -> None:
        # N3-WR-1: the web app asks before uploading, so an over-budget list never reaches /api/analyze.
        with patch("main.validate_stt_hotword_budget") as validate_budget:
            response = self.client.post("/api/analyze/stt-hotwords/check", json={"stt_hotwords": [" 수산과학원 ", "수산과학원"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"ok": True, "stt_hotwords": ["수산과학원"]})
        validate_budget.assert_called_once()
        self.assertEqual(validate_budget.call_args.args[0], ["수산과학원"])

        too_long = "주요 용어가 너무 깁니다. 목록의 용어 수나 길이를 줄여 주세요."
        with patch("main.validate_stt_hotword_budget", side_effect=ValueError(too_long)):
            response = self.client.post("/api/analyze/stt-hotwords/check", json={"stt_hotwords": ["용어"]})
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["detail"], {"code": "invalid_stt_hotwords", "message": too_long})

        with patch("main.validate_stt_hotword_budget") as validate_budget:
            response = self.client.post("/api/analyze/stt-hotwords/check", json={"stt_hotwords": ["용어"] * 31})
            empty = self.client.post("/api/analyze/stt-hotwords/check", json={"stt_hotwords": []})
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["detail"]["code"], "invalid_stt_hotwords")
        self.assertEqual(empty.json(), {"ok": True, "stt_hotwords": []})
        validate_budget.assert_not_called()


    def test_stop_or_cancel_during_failed_hotword_validation_preserves_resume_state(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = main.normalize_app_config({"paths": {"temp_dir": work_dir, "output_dir": work_dir}})
            terms = ["EFSA"]
            for action, event in (("stop", "stopped"), ("cancel", "cancelled")):
                with self.subTest(action=action):
                    job_id = f"validating_{action}"
                    paths = build_job_checkpoint_paths(work_dir, job_id)
                    atomic_write_json(paths.state_path, {
                        "stt_hotwords_fingerprint": main.stt_hotwords_fingerprint(terms),
                        "completed_chunk_indices": [0],
                    })
                    state_before = Path(paths.state_path).read_bytes()

                    def stop_during_validation(_terms, _model_path):
                        response = self.client.post(f"/api/analyze/{job_id}/cancel", json={"action": action})
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertTrue(response.json()["cancel_requested"])
                        self.assertTrue(response.json()["preserve_existing"])
                        raise ValueError("model tokenizer is not available")

                    with (
                        patch("main.load_config", return_value=config),
                        patch("main.validate_stt_hotword_budget", side_effect=stop_during_validation),
                        patch("main.save_analysis_upload") as upload,
                    ):
                        response = self.client.post("/api/analyze", data={
                            "title": "회의", "date": "2026-11-20", "job_id": job_id,
                            "resume_requested": "true", "stt_hotwords": json.dumps(terms),
                        }, files={"file": ("meeting.wav", _pcm_wav_fixture(), "audio/wav")})
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertIn(f"event: {event}", response.text)
                    self.assertIn('"preserve_existing": true', response.text)
                    upload.assert_not_called()
                    self.assertFalse(main.ANALYSIS_JOBS.has(job_id))
                    self.assertEqual(Path(paths.state_path).read_bytes(), state_before)

    def test_hotword_reanalysis_isolated_and_same_terms_resume(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = main.normalize_app_config({
                "paths": {
                    "temp_dir": work_dir, "output_dir": work_dir, "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3", "diarization_model": "", "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True},
                "diarization": {"enabled": False}, "summary": {"enabled": False},
                "preprocessing": {"enabled": False},
            })
            chunks = [
                {"path": TEST_AUDIO_PATH, "offset": index * 0.5, "duration": 0.5}
                for index in range(2)
            ]
            input_path = Path(work_dir) / "source.wav"
            input_path.write_bytes(_pcm_wav_fixture())

            def convert(_source, output, *_args, **_kwargs):
                Path(output).write_bytes(_pcm_wav_fixture())
                return {}

            def decode(text, expected_terms):
                def transcribe(*_args, **kwargs):
                    self.assertEqual(kwargs.get("hotwords"), expected_terms)
                    return [{"start": 0.0, "end": 0.4, "text": text}]
                return transcribe

            def pipeline(job, terms):
                return process_audio_pipeline(str(input_path), job, config, meeting_context={"stt_hotwords": terms})

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=convert),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=chunks),
                patch("pipeline.export_txt.export_txt"),
                patch("pipeline.transcribe.transcribe_audio") as model,
            ):
                old_paths = build_job_checkpoint_paths(work_dir, "terms_a")
                old_chunk = Path(old_paths.stt_dir) / "chunk_001.json"
                def stop_after_first(*args, **kwargs):
                    if model.call_count == 2:
                        raise AnalysisCancelledError("stop")
                    return decode("old first", "EFSA")(*args, **kwargs)

                model.side_effect = stop_after_first
                with self.assertRaises(AnalysisCancelledError):
                    pipeline("terms_a", ["EFSA"])
                old_bytes = old_chunk.read_bytes()
                main._write_job_state(old_paths, {"resume_requested": True})
                model.reset_mock()
                model.side_effect = decode("old second", "EFSA")
                resumed = pipeline("terms_a", ["EFSA"])
                self.assertEqual(resumed["resume"]["reused_chunk_count"], 1)
                self.assertEqual(model.call_count, 1)
                self.assertEqual([seg["text"] for seg in resumed["result_data"]["raw_stt_segments"]],
                                 ["old first", "old second"])

                for job, terms, expected in (("terms_b", ["BioHub"], "BioHub"), ("terms_off", [], None)):
                    model.reset_mock()
                    model.side_effect = decode(job, expected)
                    new = pipeline(job, terms)
                    self.assertEqual(new["resume"]["reused_chunk_count"], 0)
                    self.assertEqual(model.call_count, 2)
                    self.assertEqual([seg["text"] for seg in new["result_data"]["raw_stt_segments"]], [job, job])
                    with patch("main.load_config", return_value=config):
                        saved = self.client.get(f"/api/analyze/{job}/recoverable-result")
                    self.assertEqual(saved.status_code, 200, saved.text)
                    self.assertEqual(saved.json()["stt_hotwords"], terms)
                self.assertEqual(old_chunk.read_bytes(), old_bytes)

    def test_full_cohere_separates_nano_checkpoints(self):
        full = main.load_config()
        nano = copy.deepcopy(full)
        main._prepare_nano_analysis_config(nano)
        model = main._validate_analysis_stt_model("cohere-transcribe-2.0")
        main._prepare_nano_analysis_config(full, model)
        full = normalize_stt_config(full)
        self.assertEqual(full["stt"]["selected_model"], model)
        self.assertTrue(full["paths"]["stt_model"].endswith(model))
        self.assertNotIn(main._analysis_config_fingerprint(nano), main._analysis_compatible_config_fingerprints(full))
        self.assertEqual(main._validate_downloadable_model_key("stt_cohere_full"), main.FULL_STT_KEY)

    def test_nano_job_configuration_cannot_reuse_whisper_checkpoints(self) -> None:
        whisper = normalize_stt_config({})
        nano = copy.deepcopy(whisper)
        nano["stt"]["device"] = "cuda"
        main._prepare_nano_analysis_config(nano)
        nano = normalize_stt_config(nano)
        self.assertEqual(nano["stt"]["selected_model"], main.NANO_STT_MODEL)
        self.assertEqual(nano["stt"]["device"], "cpu")
        self.assertTrue(nano["paths"]["stt_model"].endswith(main.NANO_STT_MODEL))
        self.assertTrue(main._analysis_compatible_config_fingerprints(whisper).isdisjoint(
            main._analysis_compatible_config_fingerprints(nano)))

    def test_full_cohere_unavailable_before_upload(self) -> None:
        for supported, detail in (
            (False, "이 분석 엔진에서 Transcribe 2를 실행할 수 없습니다. Whisper를 선택해 주세요."),
            (True, "설정의 모델에서 Transcribe 2를 먼저 받아 주세요."),
        ):
            with (
                self.subTest(supported=supported),
                patch.object(main, "nano_runtime_available", return_value=supported),
                patch.object(main, "model_exists", return_value=False),
                patch.object(main, "save_analysis_upload") as save,
            ):
                response = self.client.post("/api/analyze", data={
                    "title": "Transcribe 2", "date": "2026-12-16", "stt_model": "cohere-transcribe-2.0",
                }, files={"file": ("fixture.wav", _pcm_wav_fixture(), "audio/wav")})
                self.assertEqual(response.status_code, 409, response.text)
                self.assertEqual(response.json()["detail"], detail)
                save.assert_not_called()

    def test_nano_requested_without_model_rejects_before_upload(self) -> None:
        with (
            patch.object(main, "nano_runtime_available", return_value=True),
            patch.object(main, "model_exists", return_value=False),
            patch.object(main, "save_analysis_upload") as save,
        ):
            result = self.client.post("/api/analyze", data={"title": "Nano test", "date": "2026-12-10",
                                      "stt_model": main.NANO_STT_MODEL},
                                      files={"file": ("fixture.wav", _pcm_wav_fixture(), "audio/wav")})
        self.assertEqual(result.status_code, 409, result.text)
        self.assertIn("먼저 받아 주세요", result.json()["detail"])
        save.assert_not_called()

    def test_analysis_config_fingerprint_ignores_summary_and_diarization_execution_policy(self) -> None:
        base_config = {
            "paths": {
                "stt_model": "../models/faster-whisper-large-v3",
                "diarization_model": "../models",
                "llm_model": "./models/llm/old.gguf",
            },
            "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
            "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
            "preprocessing": {"enabled": True},
            "diarization": {"enabled": True, "generate_during_analysis": False},
            "summary": {"enabled": True, "model": "old-model"},
        }
        changed_summary_config = copy.deepcopy(base_config)
        changed_summary_config["summary"] = {
            "enabled": False,
            "model": "new-model",
            "generate_during_analysis": True,
        }
        changed_summary_config["diarization"]["generate_during_analysis"] = True
        changed_summary_config["paths"]["llm_model"] = "./models/llm/new.gguf"
        changed_summary_config["paths"]["stt_model"] = "D:/resolved/models/faster-whisper-large-v3"
        changed_summary_config["paths"]["diarization_model"] = "D:/resolved/models/diarization"

        self.assertEqual(
            main._analysis_config_fingerprint(base_config),
            main._analysis_config_fingerprint(changed_summary_config),
        )
        self.assertIn(
            main._analysis_previous_config_fingerprint(changed_summary_config),
            main._analysis_compatible_config_fingerprints(base_config),
        )
        previous_missing_model = copy.deepcopy(changed_summary_config)
        previous_missing_model["diarization"]["enabled"] = False
        self.assertIn(
            main._analysis_config_fingerprint(previous_missing_model),
            main._analysis_compatible_config_fingerprints(changed_summary_config),
        )

    def test_resume_candidates_accepts_legacy_summary_fingerprint(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            fake_config = {
                "paths": {
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "stt_model": "../models/faster-whisper-large-v3",
                    "diarization_model": "",
                    "llm_model": "./models/llm/gemma.gguf",
                },
                "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": True, "model": "gemma4:e2b"},
                "privacy": {"auto_delete_temp_audio": True},
            }
            paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "legacy_resume")
            os.makedirs(os.path.dirname(paths.state_path), exist_ok=True)
            atomic_write_json(paths.state_path, {
                "job_id": "legacy_resume",
                "stage": "cancelled",
                "resume_supported": True,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "config_fingerprint": main._analysis_legacy_config_fingerprint(fake_config),
                "completed_chunk_indices": [0, 1, 2],
                "chunk_count": 3,
                "last_progress": {"message": "Summarizing with Local LLM...", "progress": 85, "status": "processing"},
            })

            with patch("main.load_config", return_value=fake_config):
                response = self.client.post(
                    "/api/analyze/resume-candidates",
                    json={
                        "source_filename": "meeting.mp4",
                        "source_size": 1234,
                        "source_last_modified": 987654321,
                    },
                )

            self.assertEqual(response.status_code, 200)
            payload = response.json()
            self.assertEqual(payload["recommended_job_id"], "legacy_resume")

    def test_resume_candidates_accepts_prepared_legacy_model_paths(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            fake_config = {
                "paths": {
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "stt_model": "../models/faster-whisper-large-v3",
                    "diarization_model": "../models",
                    "llm_model": "./models/llm/gemma.gguf",
                },
                "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": True, "generate_during_analysis": True},
                "summary": {"enabled": True, "model": "gemma4:e2b"},
                "privacy": {"auto_delete_temp_audio": True},
            }
            prepared_config = copy.deepcopy(fake_config)
            prepared_config["paths"]["stt_model"] = os.path.join(work_dir, "models", "faster-whisper-large-v3")
            prepared_config["paths"]["diarization_model"] = os.path.join(work_dir, "models", "speaker-diarization-community-1")
            paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "prepared_legacy_resume")
            os.makedirs(os.path.dirname(paths.state_path), exist_ok=True)
            atomic_write_json(paths.state_path, {
                "job_id": "prepared_legacy_resume",
                "stage": "cancelled",
                "resume_supported": True,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "config_fingerprint": main._analysis_legacy_config_fingerprint(prepared_config),
                "completed_chunk_indices": [0, 1, 2],
                "chunk_count": 3,
                "last_progress": {"message": "Summarizing with Local LLM...", "progress": 85, "status": "processing"},
            })

            with (
                patch("main.load_config", return_value=fake_config),
                patch("main.model_exists", return_value=True),
                patch("main.resolve_model_path", side_effect=[
                    prepared_config["paths"]["stt_model"],
                    prepared_config["paths"]["diarization_model"],
                ]),
            ):
                response = self.client.post(
                    "/api/analyze/resume-candidates",
                    json={
                        "source_filename": "meeting.mp4",
                        "source_size": 1234,
                        "source_last_modified": 987654321,
                    },
                )

            self.assertEqual(response.status_code, 200)
            payload = response.json()
            self.assertEqual(payload["recommended_job_id"], "prepared_legacy_resume")

    def test_draft_statuses_returns_backend_truth_for_active_and_completed_jobs(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            fake_config = {
                "paths": {
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "stt_model": "../models/faster-whisper-large-v3",
                    "diarization_model": "",
                    "llm_model": "",
                },
                "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            active_paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "draft_active")
            completed_paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], "draft_done")
            os.makedirs(os.path.dirname(active_paths.state_path), exist_ok=True)
            os.makedirs(os.path.dirname(completed_paths.state_path), exist_ok=True)
            atomic_write_json(active_paths.state_path, {
                "job_id": "draft_active",
                "stage": "transcribing",
                "resume_supported": True,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "last_progress": {
                    "message": "대화록 저장이 완료되었습니다. 후속 정리를 확인하고 있습니다.",
                    "progress": 66,
                    "status": "processing",
                    "transcript_ready": True,
                },
                "transcript_ready": True,
                "updated_at": "2026-05-13T09:30:00",
            })
            atomic_write_json(completed_paths.state_path, {
                "job_id": "draft_done",
                "stage": "completed",
                "resume_supported": True,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "updated_at": "2026-05-13T09:40:00",
            })

            cancel_event = main.ANALYSIS_JOBS.create("draft_active")
            try:
                with patch("main.load_config", return_value=fake_config):
                    response = self.client.post(
                        "/api/analyze/draft-statuses",
                        json={"job_ids": ["draft_active", "draft_done", "missing_job"]},
                    )
            finally:
                main.ANALYSIS_JOBS.remove("draft_active", cancel_event)

            self.assertEqual(response.status_code, 200)
            payload = response.json()
            by_job = {item["job_id"]: item for item in payload["drafts"]}
            self.assertEqual(by_job["draft_active"]["status"], "active")
            self.assertTrue(by_job["draft_active"]["active"])
            self.assertTrue(by_job["draft_active"]["last_progress"]["transcript_ready"])
            self.assertEqual(by_job["draft_done"]["status"], "completed")
            self.assertEqual(by_job["missing_job"]["status"], "missing")

    def test_analyze_rejects_active_job_before_overwriting_upload_or_state(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            fake_config = {
                "paths": {
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "stt_model": "../models/faster-whisper-large-v3",
                    "diarization_model": "",
                    "llm_model": "",
                },
                "stt": {"selected_model": "faster-whisper-large-v3", "device": "cpu"},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            job_id = "active_resume_job"
            checkpoint_paths = build_job_checkpoint_paths(fake_config["paths"]["temp_dir"], job_id)
            os.makedirs(checkpoint_paths.upload_dir, exist_ok=True)
            upload_path = os.path.join(checkpoint_paths.upload_dir, "source.mp4")
            with open(upload_path, "wb") as handle:
                handle.write(b"existing upload")
            atomic_write_json(checkpoint_paths.state_path, {
                "job_id": job_id,
                "stage": "transcribing",
                "resume_supported": True,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "config_fingerprint": main._analysis_config_fingerprint(fake_config),
                "completed_chunk_indices": [0],
                "chunk_count": 4,
            })

            cancel_event = main.ANALYSIS_JOBS.create(job_id)
            try:
                with patch("main.load_config", return_value=fake_config):
                    response = self.client.post(
                        "/api/analyze",
                        data={
                            "title": "중복 분석",
                            "date": "2026-05-13T10:00",
                            "participants": "홍길동",
                            "mode": "real",
                            "job_id": job_id,
                            "file_size": "1234",
                            "file_last_modified": "987654321",
                        },
                        files={"file": ("meeting.mp4", b"new upload", "video/mp4")},
                    )
            finally:
                main.ANALYSIS_JOBS.remove(job_id, cancel_event)

            self.assertEqual(response.status_code, 409)
            with open(upload_path, "rb") as handle:
                self.assertEqual(handle.read(), b"existing upload")
            state = load_json_checkpoint(checkpoint_paths.state_path)
            self.assertEqual(state["stage"], "transcribing")
            self.assertEqual(state["completed_chunk_indices"], [0])

    def test_pipeline_reset_preserves_current_upload_for_same_job_rerun(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            job_id = "unit_resume_reset"
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], job_id)
            os.makedirs(checkpoint_paths.upload_dir, exist_ok=True)
            upload_path = os.path.join(checkpoint_paths.upload_dir, "source.wav")
            with open(upload_path, "wb") as handle:
                handle.write(_pcm_wav_fixture())
            atomic_write_json(checkpoint_paths.state_path, {
                "job_id": job_id,
                "input_fingerprint": "old-fingerprint",
                "config_fingerprint": "old-config",
                "source_file": "meeting.mp4",
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
            })

            seen = {}

            def fake_convert_to_wav(input_file, output_path, _ffmpeg_path, preprocessing):
                seen["input_exists_at_convert"] = os.path.exists(input_file)
                with open(output_path, "wb") as handle:
                    handle.write(_pcm_wav_fixture())
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": upload_path, "offset": 0.0, "duration": 1.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 2.0, "text": "hello"}]),
                patch("pipeline.export_txt.export_txt"),
            ):
                result = process_audio_pipeline(upload_path, job_id, config)

            state = load_json_checkpoint(checkpoint_paths.state_path)
            self.assertTrue(seen["input_exists_at_convert"])
            self.assertEqual(state["source_filename"], "meeting.mp4")
            self.assertEqual(state["source_size"], 1234)
            self.assertEqual(result["result_data"]["raw_stt_segments"][0]["end"], 1.0)
            self.assertTrue(result["result_data"]["raw_stt_segments"][0]["timing_approximate"])
            self.assertEqual(result["result_data"]["raw_stt_segments"][0]["text"], "hello")

    def test_pipeline_returns_resume_reuse_metadata_when_chunk_checkpoint_exists(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            job_id = "unit_resume_reuse_metadata"
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], job_id)
            os.makedirs(checkpoint_paths.stt_dir, exist_ok=True)
            input_fingerprint = main.hash_file_contents(TEST_AUDIO_PATH)
            config_fingerprint = main._analysis_config_fingerprint(main.normalize_app_config(config))
            execution_fingerprint = main._stt_execution_fingerprint(
                config["paths"]["stt_model"],
                config["stt"]["device"],
                config["stt"]["chunk_seconds"],
            )
            chunk_path = os.path.abspath(TEST_AUDIO_PATH)
            chunk_size = os.path.getsize(chunk_path)
            atomic_write_json(checkpoint_paths.state_path, {
                "job_id": job_id,
                "resume_requested": True,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "pipeline_version": main.ANALYSIS_PIPELINE_VERSION,
                "checkpoint_version": main.ANALYSIS_CHECKPOINT_VERSION,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "completed_chunk_indices": [],
                "resume_supported": True,
            })
            atomic_write_json(os.path.join(checkpoint_paths.stt_dir, "chunk_001.json"), {
                "chunk_index": 0,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "source_wav_size": len(_pcm_wav_fixture()),
                "source_wav_duration": 1.0,
                "chunk_path": chunk_path,
                "chunk_size_bytes": chunk_size,
                "offset": 0.0,
                "duration": 1.0,
                "stt_execution_fingerprint": execution_fingerprint,
                "segments": [{"start": 0.0, "end": 2.0, "text": "hello"}],
            })
            checkpoint_path = Path(checkpoint_paths.stt_dir) / "chunk_001.json"
            checkpoint_before = checkpoint_path.read_bytes()

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(_pcm_wav_fixture())
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", side_effect=AssertionError("transcribe should not run")),
                patch("pipeline.export_txt.export_txt"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, job_id, config)

            self.assertEqual(result["resume"]["mode"], "reused_stt")
            self.assertEqual(result["resume"]["reused_chunk_count"], 1)
            self.assertEqual(checkpoint_path.read_bytes(), checkpoint_before)
            self.assertEqual(result["result_data"]["raw_stt_segments"][0]["end"], 1.0)
            self.assertTrue(result["result_data"]["raw_stt_segments"][0]["timing_approximate"])
            self.assertEqual(result["result_data"]["display_segments"][0]["text"], "hello")
            saved = load_json_checkpoint(result["json_file"])
            self.assertEqual(saved["raw_stt_segments"], result["result_data"]["raw_stt_segments"])

            # A corrupt cached timestamp is not a failed model invocation. Even
            # when a fallback model is available, preserve the original cache.
            invalid_cache = load_json_checkpoint(str(checkpoint_path))
            invalid_cache["segments"][0]["end"] = float("nan")
            atomic_write_json(str(checkpoint_path), invalid_cache)
            invalid_before = checkpoint_path.read_bytes()
            with (
                patch("main.model_exists", return_value=True),
                patch("main.resolve_model_path", return_value="different-fallback-model"),
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", side_effect=AssertionError("cached timestamp error must not rerun STT")),
                self.assertRaises(ChunkTimestampError),
            ):
                process_audio_pipeline(TEST_AUDIO_PATH, job_id, config)
            self.assertEqual(checkpoint_path.read_bytes(), invalid_before)

    def test_pipeline_preserves_reused_chunk_progress_when_resume_is_cancelled(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "primary-model",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            job_id = "unit_resume_cancel_after_reuse"
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], job_id)
            os.makedirs(checkpoint_paths.stt_dir, exist_ok=True)
            input_fingerprint = main.hash_file_contents(TEST_AUDIO_PATH)
            config_fingerprint = main._analysis_config_fingerprint(main.normalize_app_config(config))
            execution_fingerprint = main._stt_execution_fingerprint(
                config["paths"]["stt_model"],
                config["stt"]["device"],
                config["stt"]["chunk_seconds"],
            )
            chunk_path = os.path.abspath(TEST_AUDIO_PATH)
            chunk_size = os.path.getsize(chunk_path)
            atomic_write_json(checkpoint_paths.state_path, {
                "job_id": job_id,
                "resume_requested": True,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "pipeline_version": main.ANALYSIS_PIPELINE_VERSION,
                "checkpoint_version": main.ANALYSIS_CHECKPOINT_VERSION,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "completed_chunk_indices": [],
                "resume_supported": True,
            })
            atomic_write_json(os.path.join(checkpoint_paths.stt_dir, "chunk_001.json"), {
                "chunk_index": 0,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "source_wav_size": len(_pcm_wav_fixture()),
                "source_wav_duration": 1.0,
                "chunk_path": chunk_path,
                "chunk_size_bytes": chunk_size,
                "offset": 0.0,
                "duration": 1.0,
                "stt_execution_fingerprint": execution_fingerprint,
                "segments": [{"start": 0.0, "end": 1.0, "text": "hello"}],
            })

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(_pcm_wav_fixture())
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                    {"path": TEST_AUDIO_PATH, "offset": 1.0, "duration": 1.0, "index": 1},
                ]),
                patch("pipeline.transcribe.transcribe_audio", side_effect=AnalysisCancelledError("stop")),
                patch("pipeline.export_txt.export_txt"),
                patch("main.model_exists", return_value=True),
                patch("main.resolve_model_path", return_value=os.path.join(work_dir, "fallback-model")),
            ):
                with self.assertRaises(AnalysisCancelledError):
                    process_audio_pipeline(TEST_AUDIO_PATH, job_id, config)

            state = load_json_checkpoint(checkpoint_paths.state_path)
            self.assertEqual(state["completed_chunk_indices"], [0])
            self.assertTrue(state["resume_supported"])

    def test_pipeline_reuses_diarization_checkpoints_when_available(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": True, "generate_during_analysis": True},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            job_id = "unit_resume_diarization_reuse"
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], job_id)
            os.makedirs(checkpoint_paths.stt_dir, exist_ok=True)
            input_fingerprint = main.hash_file_contents(TEST_AUDIO_PATH)
            config_fingerprint = main._analysis_config_fingerprint(main.normalize_app_config(config))
            base_segments = [{"start": 0.0, "end": 1.0, "text": "hello"}]
            segments_fingerprint = main._segment_fingerprint(base_segments)
            execution_fingerprint = main._stt_execution_fingerprint(
                config["paths"]["stt_model"],
                config["stt"]["device"],
                config["stt"]["chunk_seconds"],
            )
            chunk_path = os.path.abspath(TEST_AUDIO_PATH)
            chunk_size = os.path.getsize(chunk_path)
            atomic_write_json(checkpoint_paths.state_path, {
                "job_id": job_id,
                "resume_requested": True,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "pipeline_version": main.ANALYSIS_PIPELINE_VERSION,
                "checkpoint_version": main.ANALYSIS_CHECKPOINT_VERSION,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "completed_chunk_indices": [0],
                "resume_supported": True,
                "diarization_completed": True,
                "transcript_elapsed_ms": 74000,
            })
            atomic_write_json(os.path.join(checkpoint_paths.stt_dir, "chunk_001.json"), {
                "chunk_index": 0,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "source_wav_size": len(_pcm_wav_fixture()),
                "source_wav_duration": 1.0,
                "chunk_path": chunk_path,
                "chunk_size_bytes": chunk_size,
                "offset": 0.0,
                "duration": 1.0,
                "stt_execution_fingerprint": execution_fingerprint,
                "segments": base_segments,
            })
            atomic_write_json(checkpoint_paths.diarization_segments_path, {
                "speaker_segments": [{"speaker": "SPEAKER_00", "start": 0.0, "end": 1.0}],
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "segments_fingerprint": segments_fingerprint,
            })
            atomic_write_json(checkpoint_paths.aligned_segments_path, {
                "segments": [{"start": 0.0, "end": 1.0, "speaker": "화자000", "text": "hello"}],
                "diarization_elapsed_ms": 26000,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "segments_fingerprint": segments_fingerprint,
            })
            atomic_write_json(checkpoint_paths.display_segments_path, {
                "segments": [{"start": 0.0, "end": 1.0, "speaker": "화자000", "speaker_name": "화자000", "text": "hello"}],
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "segments_fingerprint": segments_fingerprint,
            })

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(_pcm_wav_fixture())
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", side_effect=AssertionError("transcribe should not run")),
                patch("pipeline.diarize.diarize_audio", side_effect=AssertionError("diarization should not run")),
                patch("pipeline.align_speakers.align_segments_with_speakers", side_effect=AssertionError("alignment should not run")),
                patch("pipeline.export_txt.export_txt"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, job_id, config)

            self.assertEqual(result["resume"]["mode"], "reused_stt_and_diarization")
            self.assertEqual(result["result_data"]["segments"][0]["speaker"], "화자000")
            self.assertEqual(result["result_data"]["display_segments"][0]["speaker_name"], "화자000")
            self.assertEqual(result["result_data"]["stage_elapsed_ms"], {"transcript": 74000, "diarization": 26000})

    def test_pipeline_returns_resume_fallback_metadata_on_fingerprint_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            job_id = "unit_resume_fallback_metadata"
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], job_id)
            os.makedirs(checkpoint_paths.root_dir, exist_ok=True)
            atomic_write_json(checkpoint_paths.state_path, {
                "job_id": job_id,
                "resume_requested": True,
                "input_fingerprint": "mismatch",
                "config_fingerprint": "mismatch",
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "completed_chunk_indices": [0],
                "resume_supported": True,
            })

            progress_messages: list[str] = []

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(_pcm_wav_fixture())
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 1.0, "text": "hello"}]),
                patch("pipeline.export_txt.export_txt"),
            ):
                result = process_audio_pipeline(
                    TEST_AUDIO_PATH,
                    job_id,
                    config,
                    progress_callback=lambda message, _progress: progress_messages.append(message),
                )

            self.assertEqual(result["resume"]["mode"], "fallback_fresh_start")
            self.assertEqual(result["resume"]["fallback_reason"], "fingerprint_mismatch")
            self.assertIn("이전 분석 기록과 일치하지 않아 처음부터 다시 분석합니다.", progress_messages)

    def test_pipeline_does_not_reuse_stt_chunk_from_different_execution_fingerprint(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            job_id = "unit_resume_execution_fingerprint"
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], job_id)
            os.makedirs(checkpoint_paths.stt_dir, exist_ok=True)
            input_fingerprint = main.hash_file_contents(TEST_AUDIO_PATH)
            config_fingerprint = main._analysis_config_fingerprint(main.normalize_app_config(config))
            atomic_write_json(checkpoint_paths.state_path, {
                "job_id": job_id,
                "resume_requested": True,
                "input_fingerprint": input_fingerprint,
                "config_fingerprint": config_fingerprint,
                "source_filename": "meeting.mp4",
                "source_size": 1234,
                "source_last_modified": 987654321,
                "completed_chunk_indices": [0],
                "resume_supported": True,
            })
            atomic_write_json(os.path.join(checkpoint_paths.stt_dir, "chunk_001.json"), {
                "chunk_index": 0,
                "offset": 0.0,
                "duration": 1.0,
                "stt_execution_fingerprint": "different-execution",
                "segments": [{"start": 0.0, "end": 1.0, "text": "old"}],
            })

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(_pcm_wav_fixture())
                return {"preprocessing": preprocessing or {}}

            transcribe_calls: list[str] = []

            def fake_transcribe(*_args, **_kwargs):
                transcribe_calls.append("called")
                return [{"start": 0.0, "end": 1.0, "text": "new"}]

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", side_effect=fake_transcribe),
                patch("pipeline.export_txt.export_txt"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, job_id, config)

            self.assertEqual(len(transcribe_calls), 1)
            self.assertEqual(result["resume"]["mode"], "fresh_start")
            self.assertEqual(result["result_data"]["segments"][0]["text"], "new")

    def test_pipeline_uses_configured_outer_chunk_seconds(self) -> None:
        seen = {}

        def fake_split(wav_path, chunk_dir, chunk_seconds, ffmpeg_path):
            seen["chunk_seconds"] = chunk_seconds
            return [{"path": wav_path, "offset": 0.0, "duration": 1.0, "index": 0}]

        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", return_value={"preprocessing": {}}),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=1.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", side_effect=fake_split),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 1.0, "text": "hello"}]),
                patch("pipeline.export_txt.export_txt"),
            ):
                process_audio_pipeline(TEST_AUDIO_PATH, "unit_chunk_seconds", config)

        self.assertEqual(seen["chunk_seconds"], 30)

    def test_pipeline_normalizes_missing_chunk_defaults(self) -> None:
        seen = {}

        def fake_split(wav_path, chunk_dir, chunk_seconds, ffmpeg_path):
            seen["outer_chunk_seconds"] = chunk_seconds
            return [{"path": wav_path, "offset": 0.0, "duration": 1.0, "index": 0}]

        def fake_transcribe(wav_path, model_path, language, device, chunk_seconds, fallback_model_path):
            seen["stt_chunk_seconds"] = chunk_seconds
            return [{"start": 0.0, "end": 1.0, "text": "hello"}]

        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu"},
                "processing": {"enable_long_audio_chunking": True},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", return_value={"preprocessing": {}}),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=1.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", side_effect=fake_split),
                patch("pipeline.transcribe.transcribe_audio", side_effect=fake_transcribe),
                patch("pipeline.export_txt.export_txt"),
            ):
                process_audio_pipeline(TEST_AUDIO_PATH, "unit_default_chunk_seconds", config)

        self.assertEqual(seen["outer_chunk_seconds"], 30)
        self.assertEqual(seen["stt_chunk_seconds"], 30)

    def test_pipeline_skips_diarization_and_summary_when_transcript_is_empty(self) -> None:
        work_dir = self.enterContext(tempfile.TemporaryDirectory())
        config = {
            "paths": {
                "ffmpeg": "ffmpeg",
                "stt_model": "faster-whisper-large-v3",
                "diarization_model": "pyannote-model",
                "output_dir": os.path.join(work_dir, "outputs"),
                "temp_dir": os.path.join(work_dir, "temp"),
                "llm_model": "",
            },
            "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
            "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
            "preprocessing": {"enabled": False},
            "diarization": {"enabled": True, "generate_during_analysis": True},
            "summary": {"enabled": True, "generate_during_analysis": True},
            "privacy": {"auto_delete_temp_audio": True},
        }

        with (
            patch("main.resolve_model_path", return_value="resolved-model"),
            patch("main.model_exists", return_value=False),
            patch("pipeline.audio_preprocess.convert_to_wav", return_value={"preprocessing": {}}),
            patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=1.0),
            patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[{"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0}]),
            patch("pipeline.transcribe.transcribe_audio", return_value=[]),
            patch("pipeline.diarize.diarize_audio") as diarize_mock,
            patch("pipeline.summarize.summarize_meeting") as summarize_mock,
            patch("pipeline.export_txt.export_txt"),
        ):
            result = process_audio_pipeline(TEST_AUDIO_PATH, "unit_empty_transcript", config)

        self.assertEqual(result["result_data"]["segments"], [])
        self.assertEqual(result["result_data"]["summary"]["overview"], "")
        self.assertEqual(result["result_data"]["summary"]["generation_status"]["summary"], "skipped")
        diarize_mock.assert_not_called()
        summarize_mock.assert_not_called()

    def test_pipeline_auto_skips_diarization_for_long_audio(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {
                    "enabled": True,
                    "generate_during_analysis": True,
                    "auto_skip_long_audio": True,
                    "max_duration_seconds": 60,
                    "max_waveform_mb": 256,
                },
                "summary": {"enabled": True},
                "privacy": {"auto_delete_temp_audio": True},
            }

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(b"wav")
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=61.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 61.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 61.0, "text": "hello"}]),
                patch("pipeline.diarize.diarize_audio") as diarize_mock,
                patch("pipeline.summarize.summarize_meeting", return_value={"overview": "요약"}),
                patch("pipeline.export_txt.export_txt"),
                patch("pipeline.export_markdown.export_markdown"),
                patch("pipeline.export_docx.export_docx"),
                patch("pipeline.export_hwpx.export_hwpx"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, "unit_long_audio_skip_diarization", config)

            settings = result["result_data"]["settings"]
            self.assertTrue(settings["diarization_requested"])
            self.assertTrue(settings["diarization_skipped"])
            self.assertFalse(settings["diarization"])
            self.assertEqual(settings["diarization_skip_reason"], "duration_limit")
            diarize_mock.assert_not_called()

    def test_pipeline_marks_summary_skipped_when_summary_model_is_not_ready(self) -> None:
        progress_events = []

        def collect_progress(_message, _progress, metadata):
            progress_events.append(metadata)

        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": True, "generate_during_analysis": True, "model": "missing-model"},
                "privacy": {"auto_delete_temp_audio": True},
            }

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(b"wav")
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=5.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 5.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 5.0, "text": "hello"}]),
                patch("pipeline.summarize.summarize_meeting") as summarize_mock,
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_unavailable_model()) as readiness,
                patch("pipeline.export_txt.export_txt"),
                patch("pipeline.export_markdown.export_markdown"),
                patch("pipeline.export_docx.export_docx"),
                patch("pipeline.export_hwpx.export_hwpx"),
            ):
                result = process_audio_pipeline(
                    TEST_AUDIO_PATH, "unit_summary_model_skip", config, progress_callback=collect_progress,
                )

            self.assertEqual(readiness.call_args.kwargs["preparation_timeout_seconds"], 300)
            preparation, unavailable = [event for event in progress_events if event["stage"] == "summary"]
            self.assertGreater(
                main.get_analysis_stall_timeout_seconds(preparation),
                readiness.call_args.kwargs["preparation_timeout_seconds"],
            )
            self.assertEqual(main.get_analysis_stall_timeout_seconds(unavailable), main.ANALYSIS_STALL_ERROR_SECONDS)
            summarize_mock.assert_not_called()
            summary = result["result_data"]["summary"]
            self.assertEqual(summary["generation_status"]["summary"], "skipped")
            self.assertEqual(summary["overview"], "")
            self.assertEqual(summary["needs_check"], [])
            self.assertEqual(summary["generation_error"]["code"], "model_missing")
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], "unit_summary_model_skip")
            with open(checkpoint_paths.state_path, "r", encoding="utf-8") as handle:
                state = json.load(handle)
            self.assertFalse(state["summary_completed"])
            self.assertTrue(state["summary_skipped"])

    def test_pipeline_defers_summary_by_default_after_transcript(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": True},
                "privacy": {"auto_delete_temp_audio": True},
            }

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(b"wav")
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=5.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 5.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 5.0, "text": "hello"}]),
                patch("pipeline.summarize.summarize_meeting") as summarize_mock,
                patch.object(main, "_summary_model_readiness") as readiness_mock,
                patch("pipeline.export_txt.export_txt"),
                patch("pipeline.export_markdown.export_markdown"),
                patch("pipeline.export_docx.export_docx"),
                patch("pipeline.export_hwpx.export_hwpx"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, "unit_summary_deferred_default", config)

            summarize_mock.assert_not_called()
            readiness_mock.assert_not_called()
            summary = result["result_data"]["summary"]
            self.assertEqual(summary["generation_status"]["summary"], "skipped")
            self.assertEqual(summary["overview"], "")
            self.assertEqual(summary["needs_check"], [])
            self.assertNotIn("generation_error", summary)
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], "unit_summary_deferred_default")
            with open(checkpoint_paths.state_path, "r", encoding="utf-8") as handle:
                state = json.load(handle)
            self.assertTrue(state["summary_skipped"])

    def test_pipeline_keeps_diarization_manual_when_auto_generation_is_off(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": True, "generate_during_analysis": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True, "preserve_extracted_audio": True},
            }

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(b"wav")
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=5.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 5.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 5.0, "text": "hello"}]),
                patch("pipeline.diarize.diarize_audio") as diarize_mock,
                patch("pipeline.export_txt.export_txt"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, "unit_diarization_manual_default", config)

            settings = result["result_data"]["settings"]
            self.assertTrue(settings["diarization_requested"])
            self.assertTrue(settings["diarization_deferred"])
            self.assertFalse(settings["diarization"])
            self.assertFalse(settings["diarization_skipped"])
            self.assertTrue(settings["diarization_defer_message"])
            diarize_mock.assert_not_called()

    def test_pipeline_saves_meeting_when_auto_diarization_fails_or_model_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": True, "generate_during_analysis": True},
                "summary": {"enabled": False},
                "privacy": {
                    "auto_delete_temp_audio": True,
                    "preserve_extracted_audio": True,
                    "save_original_audio_copy": False,
                },
            }
            job_id = "unit_diarization_runtime_error_keeps_meeting"

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(b"wav")
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=5.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 5.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 5.0, "text": "hello"}]),
                patch("pipeline.diarize.diarize_audio", side_effect=RuntimeError("out of memory")) as diarize_mock,
                patch("pipeline.export_txt.export_txt"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, job_id, config)
                missing_config = copy.deepcopy(config)
                missing_config["paths"]["diarization_model"] = ""
                missing_result = process_audio_pipeline(TEST_AUDIO_PATH, f"{job_id}_missing", missing_config)

            settings = result["result_data"]["settings"]
            self.assertTrue(settings["diarization_requested"])
            self.assertFalse(settings["diarization_deferred"])
            self.assertTrue(settings["diarization_skipped"])
            self.assertEqual(settings["diarization_skip_reason"], "runtime_error")
            self.assertIn("회의록만 저장", settings["diarization_skip_message"])
            self.assertEqual(result["result_data"]["segments"][0]["text"], "hello")
            diarize_mock.assert_called_once()
            missing_data = missing_result["result_data"]
            self.assertEqual(missing_data["settings"]["diarization_skip_reason"], "model_not_ready")
            self.assertTrue(missing_data["settings"]["diarization_requested"])
            self.assertTrue(missing_data["settings"]["diarization_skipped"])
            self.assertEqual(missing_data["segments"][0]["text"], "hello")

            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], job_id)
            state = load_json_checkpoint(checkpoint_paths.state_path)
            self.assertTrue(state["diarization_skipped"])
            self.assertTrue(state["resume_supported"])

    def test_pipeline_saves_partial_result_before_auto_diarization(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            output_dir = os.path.join(work_dir, "outputs")
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": output_dir,
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": True, "generate_during_analysis": True},
                "summary": {"enabled": False},
                "privacy": {
                    "auto_delete_temp_audio": True,
                    "preserve_extracted_audio": True,
                    "save_original_audio_copy": False,
                },
            }
            config["_meeting_context"] = {"source_filename": "원본 회의.mp4"}
            job_id = "unit_partial_saved_before_diarization"
            partial_path = os.path.join(output_dir, f"{job_id}_partial_result.json")

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(b"wav")
                return {"preprocessing": preprocessing or {}}

            def assert_partial_then_fail(*_args, **_kwargs):
                self.assertTrue(os.path.exists(partial_path))
                partial_result = load_json_checkpoint(partial_path)
                self.assertTrue(partial_result["settings"]["partial"])
                self.assertEqual(partial_result["source_file"], "원본 회의.mp4")
                self.assertEqual(partial_result["segments"][0]["text"], "saved first")
                self.assertGreaterEqual(partial_result["stage_elapsed_ms"]["transcript"], 0)
                self.assertNotIn("diarization", partial_result["stage_elapsed_ms"])
                raise RuntimeError("diarization failed after partial save")

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=5.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 5.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[
                    {"start": 0.0, "end": 5.0, "text": "saved first"},
                ]),
                patch("pipeline.diarize.diarize_audio", side_effect=assert_partial_then_fail),
                patch("pipeline.export_txt.export_txt"),
                ThreadPoolExecutor(max_workers=1) as executor,
            ):
                waiting = threading.Event()

                def track_wait(_message, _progress, metadata):
                    if metadata["stage"] == "diarization_waiting":
                        waiting.set()

                with main.DIARIZATION_EXECUTION:
                    pipeline = executor.submit(process_audio_pipeline, TEST_AUDIO_PATH, job_id, config, track_wait)
                    self.assertTrue(waiting.wait(5))
                    self.assertTrue(os.path.exists(partial_path))
                    self.assertFalse(pipeline.done())
                result = pipeline.result(timeout=5)

            self.assertEqual(result["result_data"]["segments"][0]["text"], "saved first")
            self.assertTrue(result["result_data"]["settings"]["diarization_skipped"])
            self.assertEqual(set(result["result_data"]["stage_elapsed_ms"]), {"transcript"})

    def test_partial_result_endpoint_returns_saved_transcript_for_ui(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            job_id = "unit_partial_result_endpoint"
            partial_path = os.path.join(work_dir, f"{job_id}_partial_result.json")
            with open(partial_path, "w", encoding="utf-8") as handle:
                json.dump({
                    "job_id": job_id,
                    "source_file": "meeting.wav",
                    "created_at": "2026-07-30T12:00:00",
                    "selected_report_template_id": "standard-minutes",
                    "report_template": {},
                    "selected_context_template_id": "general",
                    "context_template": {},
                    "selected_term_glossary_ids": [],
                    "term_glossaries": [],
                    "settings": {"diarization_requested": True, "partial": True},
                    "stage_elapsed_ms": {"transcript": 74000},
                    "segments": [{"start": 0.0, "end": 5.0, "speaker": "", "text": "saved transcript"}],
                    "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "", "text": "saved transcript"}],
                    "summary": {"title": "중간 저장 테스트", "overview": "대화록 저장 완료"},
                }, handle, ensure_ascii=False)

            with patch("main.load_config", return_value={
                "paths": {"output_dir": work_dir},
            }):
                response = self.client.get(f"/api/analyze/{job_id}/partial-result")

            self.assertEqual(response.status_code, 200, response.text)
            payload = response.json()
            self.assertTrue(payload["partial"])
            self.assertTrue(payload["diarization_requested"])
            self.assertEqual(payload["source_file"], "meeting.wav")
            self.assertEqual(payload["segments"][0]["text"], "saved transcript")
            self.assertEqual(payload["display_segments"][0]["text"], "saved transcript")
            self.assertEqual(payload["stage_elapsed_ms"], {"transcript": 74000})
            self.assertEqual(payload["summary"], "")

            final_path = os.path.join(work_dir, f"{job_id}_result.json")
            with open(final_path, "w", encoding="utf-8") as handle:
                json.dump({
                    "job_id": job_id,
                    "source_file": "meeting.wav",
                    "created_at": "2026-07-30T12:00:00",
                    "settings": {
                        "diarization_requested": True,
                        "diarization": True,
                        "diarization_skipped": False,
                    },
                    "segments": [{"start": 0.0, "end": 5.0, "speaker": "SPEAKER_00", "text": "final transcript"}],
                    "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "SPEAKER_00", "text": "final transcript"}],
                    "summary": {"title": "복구 테스트", "overview": "최종 저장 완료"},
                    "stage_elapsed_ms": {"transcript": 74000, "diarization": 26000},
                }, handle, ensure_ascii=False)

            with patch("main.load_config", return_value={
                "paths": {"output_dir": work_dir},
            }):
                recovered = self.client.get(f"/api/analyze/{job_id}/recoverable-result")

            self.assertEqual(recovered.status_code, 200, recovered.text)
            recovered_payload = recovered.json()
            self.assertFalse(recovered_payload["partial"])
            self.assertTrue(recovered_payload["diarization_applied"])
            self.assertEqual(recovered_payload["segments"][0]["text"], "final transcript")
            self.assertEqual(recovered_payload["summary"], "최종 저장 완료")
            self.assertEqual(recovered_payload["stage_elapsed_ms"], {"transcript": 74000, "diarization": 26000})

            missing_job_id = "unit_missing_recoverable_result"
            with patch("main.load_config", return_value={
                "paths": {"output_dir": work_dir},
            }):
                missing_partial = self.client.get(f"/api/analyze/{missing_job_id}/partial-result")
                missing_recoverable = self.client.get(f"/api/analyze/{missing_job_id}/recoverable-result")
                invalid_job = self.client.get("/api/analyze/unit..bad/partial-result")

            self.assertEqual(missing_partial.status_code, 404, missing_partial.text)
            self.assertEqual(missing_recoverable.status_code, 404, missing_recoverable.text)
            self.assertEqual(invalid_job.status_code, 400, invalid_job.text)

            os.remove(final_path)
            with patch("main.load_config", return_value={
                "paths": {"output_dir": work_dir},
            }):
                partial_recovered = self.client.get(f"/api/analyze/{job_id}/recoverable-result")

            self.assertEqual(partial_recovered.status_code, 200, partial_recovered.text)
            partial_recovered_payload = partial_recovered.json()
            self.assertTrue(partial_recovered_payload["partial"])
            self.assertEqual(partial_recovered_payload["segments"][0]["text"], "saved transcript")

    def test_recoverable_result_preserves_edited_record_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            job_id = "unit_recoverable_metadata"
            edited = {"start": 0.0, "end": 5.0, "speaker": "SPEAKER_00", "text": "수정한 대화록"}
            original = {**edited, "text": "원래 대화록"}
            stopped_base = {**edited, "text": "구분 전 대화록"}
            report = {"templateId": "standard-minutes", "generatedAt": "2026-12-01T09:00", "content": "복구할 보고서"}
            glossary = [{"id": "meeting-key-terms", "entries": [{"canonical": "수산과학원"}]}]
            atomic_write_json(os.path.join(work_dir, f"{job_id}_result.json"), {
                "job_id": job_id, "source_file": "meeting.wav", "created_at": "2026-12-01T18:00:00",
                "meeting_title": "정확한 회의 제목", "meeting_date": "2026-12-01T09:00:00", "participants": "담당자",
                "meeting_purpose": "이전 기록 확인", "speaker_labels": {}, "meeting_report": report,
                "segments": [original], "raw_stt_segments": [stopped_base], "summary": {"title": "회의록"},
            })
            with (
                patch("main.load_config", return_value={"paths": {"output_dir": work_dir, "temp_dir": work_dir}}),
                patch("main._refresh_transcript_and_summary_exports", return_value={}),
            ):
                synced = self.client.post(f"/api/outputs/{job_id}/sync-record", json={
                    "editedDisplaySegments": [edited], "transcriptEditMeta": {"edited": True, "summaryOutdated": True},
                    "termGlossaries": glossary,
                })
                self.assertEqual(synced.status_code, 200, synced.text)
                before_stop = self.client.get(f"/api/outputs/{job_id}/json?for_recovery=true")
                self.assertEqual(before_stop.json()["recovery_metadata"]["original_display_segments"][0]["text"], "원래 대화록")
                self.assertTrue(main._apply_diarization_stop_to_result(job_id, {}, "defer"))
                response = self.client.get(f"/api/outputs/{job_id}/json?for_recovery=true")
                analysis = self.client.get(f"/api/analyze/{job_id}/recoverable-result")
                cleared = self.client.post(f"/api/outputs/{job_id}/sync-record", json={"termGlossaries": []})
                self.assertEqual(cleared.status_code, 200, cleared.text)
                recovered_after_clear = self.client.get(f"/api/outputs/{job_id}/json?for_recovery=true")
                self.assertEqual(recovered_after_clear.status_code, 200, recovered_after_clear.text)
                self.assertEqual(recovered_after_clear.json()["term_glossaries"], [])

            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["term_glossaries"], glossary)
            self.assertEqual(analysis.status_code, 200, analysis.text)
            self.assertNotIn("recovery_metadata", analysis.json())
            self.assertFalse(response.json()["partial"])
            metadata = response.json()["recovery_metadata"]
            self.assertEqual(metadata.pop("original_display_segments")[0]["text"], "구분 전 대화록")
            self.assertEqual(metadata, {
                "title": "정확한 회의 제목", "date": "2026-12-01T09:00:00", "participants": "담당자",
                "meeting_purpose": "이전 기록 확인", "speaker_labels": {}, "meeting_report": report,
                "transcript_edit_meta": {"edited": True, "summaryOutdated": True},
            })
            self.assertEqual(response.json()["display_segments"][0]["text"], "수정한 대화록")

    def test_rebuild_result_keeps_transcript_original_and_edited_text(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            segment = {"start": 0.0, "end": 5.0, "speaker": "SPEAKER_00", "text": "원래 대화록"}
            with patch("main._get_job_result_path", return_value=os.path.join(work_dir, "rebuild_result.json")):
                rebuilt, existed = main._load_or_rebuild_job_result("rebuild", {
                    "segments": [segment], "editedDisplaySegments": [{**segment, "text": "수정한 대화록"}],
                    "transcriptEditMeta": {"edited": True, "summaryOutdated": True},
                }, persist_rebuilt=False)
            self.assertFalse(existed)
            self.assertEqual(rebuilt["original_display_segments"][0]["text"], "원래 대화록")
            self.assertEqual(rebuilt["display_segments"][0]["text"], "수정한 대화록")
            self.assertTrue(rebuilt["transcript_edit_meta"]["summaryOutdated"])

    def test_rebuild_and_recover_result_preserves_known_stage_elapsed_times(self) -> None:
        with (
            tempfile.TemporaryDirectory() as work_dir,
            patch("main.load_config", return_value={"paths": {"output_dir": work_dir, "temp_dir": work_dir}}),
            patch("main._refresh_transcript_and_summary_exports", return_value={}),
        ):
            segment = {"start": 0.0, "end": 5.0, "speaker": "SPEAKER_00", "text": "복구할 기록"}
            cases = (
                ("complete", {"analysisStageElapsedMs": {"transcript": 0, "diarization": 26000}, "diarizationApplied": True},
                 {"transcript": 0, "diarization": 26000}, True),
                ("partial-times", {"analysisStageElapsedMs": {"transcript": 74000, "diarization": False, "unknown": 42}},
                 {"transcript": 74000}, False),
                ("legacy", {}, None, False),
                ("invalid", {"analysisStageElapsedMs": {"transcript": -1, "diarization": "26000"}}, None, False),
            )
            for name, metadata, expected_times, applied in cases:
                with self.subTest(case=name):
                    job_id = f"rebuild_stage_times_{name}"
                    synced = self.client.post(f"/api/outputs/{job_id}/sync-record", json={"segments": [segment], **metadata})
                    self.assertEqual(synced.status_code, 200, synced.text)
                    # A later browser edit without timings cannot replace existing measurements.
                    synced_edit = self.client.post(f"/api/outputs/{job_id}/sync-record", json={"segments": [segment]})
                    self.assertEqual(synced_edit.status_code, 200, synced_edit.text)
                    saved = load_json_checkpoint(os.path.join(work_dir, f"{job_id}_result.json"))
                    if expected_times is None:
                        self.assertNotIn("stage_elapsed_ms", saved)
                    else:
                        self.assertEqual(saved["stage_elapsed_ms"], expected_times)
                    recovered = self.client.get(f"/api/outputs/{job_id}/json?for_recovery=true")
                    self.assertEqual(recovered.status_code, 200, recovered.text)
                    self.assertEqual(recovered.json()["stage_elapsed_ms"], expected_times)
                    self.assertEqual(recovered.json()["diarization_applied"], applied)

    def test_recovery_accepts_clock_and_numeric_segment_times_without_rewriting_file(self) -> None:
        with (
            tempfile.TemporaryDirectory() as work_dir,
            patch("main.load_config", return_value={"paths": {"output_dir": work_dir, "temp_dir": work_dir}}),
        ):
            job_id = "recover_clock_times"
            path = Path(work_dir) / f"{job_id}_result.json"
            original = json.dumps({
                "job_id": job_id,
                "segments": [{"start": "00:00:00", "end": 65.5, "text": "첫 구간"}],
                "display_segments": [{"start": "01:05.5", "end": "01:02:03", "text": "다음 구간"}],
                "summary": {"title": "복구 테스트"},
            })
            path.write_text(original, encoding="utf-8")
            recovered = self.client.get(f"/api/outputs/{job_id}/json?for_recovery=true")
            self.assertEqual(recovered.status_code, 200, recovered.text)
            for key, start, end in (("segments", "00:00:00", "00:01:05"), ("display_segments", "00:01:05", "01:02:03")):
                segment = recovered.json()[key][0]
                self.assertEqual((segment["start"], segment["end"]), (start, end))
            self.assertEqual(path.read_text(encoding="utf-8"), original)

    def test_recoverable_result_falls_back_when_final_json_is_corrupt(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            job_id = "unit_corrupt_final_result"
            partial_path = os.path.join(work_dir, f"{job_id}_partial_result.json")
            final_path = os.path.join(work_dir, f"{job_id}_result.json")
            with open(partial_path, "w", encoding="utf-8") as handle:
                json.dump({
                    "job_id": job_id,
                    "source_file": "meeting.wav",
                    "settings": {"diarization_requested": True, "partial": True},
                    "segments": [{"start": 0.0, "end": 5.0, "speaker": "", "text": "saved transcript"}],
                    "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "", "text": "saved transcript"}],
                    "summary": {"title": "중간 저장 테스트", "overview": "대화록 저장 완료"},
                }, handle, ensure_ascii=False)

            for corrupt_payload in ("", "{not-json"):
                with open(final_path, "w", encoding="utf-8") as handle:
                    handle.write(corrupt_payload)
                with patch("main.load_config", return_value={
                    "paths": {"output_dir": work_dir},
                }):
                    recovered = self.client.get(f"/api/analyze/{job_id}/recoverable-result")
                self.assertEqual(recovered.status_code, 200, recovered.text)
                recovered_payload = recovered.json()
                self.assertTrue(recovered_payload["partial"])
                self.assertEqual(recovered_payload["segments"][0]["text"], "saved transcript")

            empty_partial_job_id = "unit_empty_partial_result"
            empty_partial_path = os.path.join(work_dir, f"{empty_partial_job_id}_partial_result.json")
            with open(empty_partial_path, "w", encoding="utf-8") as handle:
                handle.write("")
            with patch("main.load_config", return_value={
                "paths": {"output_dir": work_dir},
            }):
                empty_partial = self.client.get(f"/api/analyze/{empty_partial_job_id}/partial-result")
            self.assertEqual(empty_partial.status_code, 404, empty_partial.text)

    def test_pipeline_reports_post_transcription_progress_before_later_steps(self) -> None:
        progress_events = []
        progress_payloads = []

        def report(step, progress, extra=None):
            progress_events.append((step, progress))
            progress_payloads.append((step, progress, extra or {}))

        def fake_diarize(*_args, progress_callback):
            progress_callback("참석자 음성 구간 찾는 중", {"completed": 20, "total": 100})
            progress_callback("참석자 음성 구간 찾는 중", {"completed": 60, "total": 100})
            progress_callback("같은 참석자의 음성 구간 묶는 중", None)
            return []

        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "pyannote-model",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": True, "generate_during_analysis": True},
                "summary": {"enabled": True, "generate_during_analysis": True},
                "privacy": {"auto_delete_temp_audio": True},
            }
            with (
                patch("main.resolve_model_path", return_value="resolved-model"),
                patch("main.model_exists", return_value=False),
                patch("pipeline.audio_preprocess.convert_to_wav", return_value={"preprocessing": {}}),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=2.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                    {"path": TEST_AUDIO_PATH, "offset": 1.0, "duration": 1.0, "index": 1},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 1.0, "text": "hello"}]),
                patch("pipeline.diarize.diarize_audio", side_effect=fake_diarize),
                patch("pipeline.align_speakers.align_segments_with_speakers", side_effect=lambda segments, speakers: segments),
                patch("pipeline.summarize.summarize_meeting", return_value={"overview": "요약"}) as summarize,
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model("gemma4:e4b")),
                patch.object(main, "prepared_ollama_runtime", wraps=main.prepared_ollama_runtime) as prepared,
                patch("pipeline.export_txt.export_txt"),
                patch("pipeline.export_markdown.export_markdown"),
                patch("pipeline.export_docx.export_docx"),
                patch("pipeline.export_hwpx.export_hwpx"),
            ):
                result = process_audio_pipeline(TEST_AUDIO_PATH, "unit_post_transcription_progress", config, progress_callback=report)

        prepared.assert_called_once_with("gemma4:e4b")
        summarize.assert_called_once()
        self.assertEqual(summarize.call_args.kwargs["model_name_or_path"], "gemma4:e4b")
        self.assertIn(("음성 인식이 완료되었습니다. 후처리를 준비하고 있습니다.", 65), progress_events)
        self.assertIn(("Speaker Diarization & Alignment...", 70), progress_events)
        diarization_steps = [payload for _, _, payload in progress_payloads if "diarization_step_progress" in payload]
        self.assertEqual(
            [(payload["stage"], payload["diarization_step_progress"]) for payload in diarization_steps],
            [("diarization", {"completed": 20, "total": 100}),
             ("diarization", {"completed": 60, "total": 100}), ("diarization", None)],
        )
        step_etas = [payload["eta_seconds"] for payload in diarization_steps]
        self.assertTrue(all(isinstance(eta, int) and 0 < eta <= 60 for eta in step_etas))
        self.assertEqual(step_etas, sorted(step_etas, reverse=True))
        self.assertIn(("Summarizing with Local LLM...", 85), progress_events)
        self.assertIn(("Saving results...", 95), progress_events)
        first_transcribe_payload = next(
            payload for step, _progress, payload in progress_payloads
            if step == "Transcribing chunk 1/2..."
        )
        second_transcribe_payload = next(
            payload for step, _progress, payload in progress_payloads
            if step == "Transcribing chunk 2/2..."
        )
        post_transcription_payload = next(
            payload for step, _progress, payload in progress_payloads
            if step == "음성 인식이 완료되었습니다. 후처리를 준비하고 있습니다."
        )
        diarization_payload = next(
            payload for step, _progress, payload in progress_payloads
            if step == "Speaker Diarization & Alignment..."
        )
        self.assertEqual(first_transcribe_payload["total_chunk_count"], 2)
        self.assertEqual(first_transcribe_payload["total_audio_seconds"], 2.0)
        self.assertIsInstance(first_transcribe_payload["eta_seconds"], int)
        self.assertGreaterEqual(first_transcribe_payload["eta_seconds"], 1)
        self.assertEqual(second_transcribe_payload["completed_chunk_count"], 1)
        self.assertGreater(second_transcribe_payload["completed_audio_seconds"], 0)
        self.assertIsNone(post_transcription_payload["eta_seconds"])
        self.assertIn("eta_seconds", diarization_payload)
        self.assertEqual(len(result["result_data"]["raw_stt_segments"]), 2)
        self.assertEqual(len(result["result_data"]["aligned_segments"]), 2)
        self.assertIn("display_segments", result["result_data"])

    def test_pipeline_estimates_stt_progress_when_chunk_durations_are_missing(self) -> None:
        progress_payloads = []

        def report(step, progress, extra=None):
            progress_payloads.append((step, progress, extra or {}))

        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False, "generate_during_analysis": False},
                "summary": {"enabled": False, "generate_during_analysis": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            execution_fingerprint = main._stt_execution_fingerprint("faster-whisper-large-v3", "cpu", 30)
            main._record_stt_eta_baseline(
                config,
                "cpu",
                measured_audio_seconds=60.0,
                measured_real_seconds=30.0,
                execution_fingerprint=execution_fingerprint,
            )
            self.assertEqual(main._stt_eta_baseline_rate(config, "cpu", execution_fingerprint), 2.0)
            self.assertIsNone(main._stt_eta_baseline_rate(config, "cpu", "different-fingerprint"))

            with (
                patch("main.resolve_model_path", return_value="resolved-model"),
                patch("main.model_exists", return_value=False),
                patch("pipeline.audio_preprocess.convert_to_wav", return_value={"preprocessing": {}}),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=100.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "index": 0},
                    {"path": TEST_AUDIO_PATH, "offset": 30.0, "index": 1},
                    {"path": TEST_AUDIO_PATH, "offset": 80.0, "index": 2},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 1.0, "text": "hello"}]),
                patch("pipeline.export_txt.export_txt"),
                patch("pipeline.export_markdown.export_markdown"),
                patch("pipeline.export_docx.export_docx"),
                patch("pipeline.export_hwpx.export_hwpx"),
            ):
                process_audio_pipeline(TEST_AUDIO_PATH, "unit_missing_chunk_duration_progress", config, progress_callback=report)

        first_transcribe_payload = next(
            payload for step, _progress, payload in progress_payloads
            if step == "Transcribing chunk 1/3..."
        )
        second_transcribe_payload = next(
            payload for step, _progress, payload in progress_payloads
            if step == "Transcribing chunk 2/3..."
        )
        self.assertEqual(first_transcribe_payload["total_audio_seconds"], 100.0)
        self.assertIsInstance(first_transcribe_payload["eta_seconds"], int)
        self.assertEqual(first_transcribe_payload["eta_seconds"], 50)
        self.assertEqual(second_transcribe_payload["total_audio_seconds"], 100.0)
        self.assertEqual(second_transcribe_payload["completed_chunk_count"], 1)
        self.assertEqual(second_transcribe_payload["completed_audio_seconds"], 30.0)
        self.assertEqual(second_transcribe_payload["eta_seconds"], 35)

    def test_pipeline_eta_ignores_reused_stt_chunks_for_measured_throughput(self) -> None:
        progress_payloads = []

        def report(step, progress, extra=None):
            progress_payloads.append((step, progress, extra or {}))

        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False, "generate_during_analysis": False},
                "summary": {"enabled": False, "generate_during_analysis": False},
                "privacy": {"auto_delete_temp_audio": True},
            }
            checkpoint_paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], "unit_reused_chunk_eta")
            Path(checkpoint_paths.audio_dir).mkdir(parents=True, exist_ok=True)
            Path(checkpoint_paths.chunks_dir).mkdir(parents=True, exist_ok=True)
            Path(checkpoint_paths.stt_dir).mkdir(parents=True, exist_ok=True)
            chunk_paths = [Path(checkpoint_paths.chunks_dir) / f"chunk_{idx + 1:03d}.wav" for idx in range(3)]
            for chunk_path in chunk_paths:
                chunk_path.write_bytes(b"chunk")
            chunks = [
                {"path": str(chunk_paths[0]), "offset": 0.0, "duration": 30.0, "index": 0},
                {"path": str(chunk_paths[1]), "offset": 30.0, "duration": 30.0, "index": 1},
                {"path": str(chunk_paths[2]), "offset": 60.0, "duration": 30.0, "index": 2},
            ]
            Path(checkpoint_paths.source_wav_path).write_bytes(b"source")
            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                Path(output_path).parent.mkdir(parents=True, exist_ok=True)
                Path(output_path).write_bytes(b"source")
                return {"preprocessing": preprocessing or {}}

            with (
                patch("main.resolve_model_path", return_value="resolved-model"),
                patch("main.model_exists", return_value=False),
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=90.0),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=chunks),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 1.0, "text": "fresh"}]),
                patch("pipeline.export_txt.export_txt"),
                patch("pipeline.export_markdown.export_markdown"),
                patch("pipeline.export_docx.export_docx"),
                patch("pipeline.export_hwpx.export_hwpx"),
            ):
                normalized_config = main.normalize_app_config(copy.deepcopy(config))
                input_fingerprint = main.hash_file_contents(TEST_AUDIO_PATH)
                config_fingerprint = main._analysis_config_fingerprint(normalized_config)
                atomic_write_json(checkpoint_paths.state_path, {
                    "job_id": "unit_reused_chunk_eta",
                    "input_fingerprint": input_fingerprint,
                    "config_fingerprint": config_fingerprint,
                    "source_filename": os.path.basename(TEST_AUDIO_PATH),
                    "source_wav_completed": True,
                    "resume_requested": True,
                    "resume_supported": True,
                })
                execution_fingerprint = main._stt_execution_fingerprint(normalized_config["paths"]["stt_model"], "cpu", 30)
                atomic_write_json(main.get_stt_chunk_checkpoint_path(checkpoint_paths, 0), {
                    "chunk_index": 0,
                    "input_fingerprint": input_fingerprint,
                    "config_fingerprint": config_fingerprint,
                    "source_wav_size": os.path.getsize(checkpoint_paths.source_wav_path),
                    "source_wav_duration": 90.0,
                    "chunk_path": os.path.abspath(str(chunk_paths[0])),
                    "chunk_size_bytes": os.path.getsize(chunk_paths[0]),
                    "offset": 0.0,
                    "duration": 30.0,
                    "stt_execution_fingerprint": execution_fingerprint,
                    "segments": [{"start": 0.0, "end": 1.0, "text": "cached"}],
                })
                process_audio_pipeline(TEST_AUDIO_PATH, "unit_reused_chunk_eta", config, progress_callback=report)

        second_transcribe_payload = next(
            payload for step, _progress, payload in progress_payloads
            if step == "Transcribing chunk 2/3..."
        )
        self.assertEqual(second_transcribe_payload["completed_audio_seconds"], 30.0)
        self.assertIsNone(second_transcribe_payload["audio_seconds_per_real_second"])
        self.assertEqual(second_transcribe_payload["eta_seconds"], 240)

    def test_resume_status_payload_preserves_eta_seconds(self) -> None:
        state = {
            "stage": "transcribing",
            "resume_supported": True,
            "chunk_count": 4,
            "completed_chunk_indices": [0, 1],
            "last_progress": {
                "message": "Transcribing chunk 3/4...",
                "progress": 47,
                "status": "processing",
                "eta_seconds": 123,
            },
        }

        resume_payload = main._build_resume_candidate_payload("unit_eta_resume", state)
        draft_payload = main._build_analysis_draft_status("unit_eta_resume", state)

        self.assertEqual(resume_payload["last_progress"]["eta_seconds"], 123)
        self.assertEqual(draft_payload["last_progress"]["eta_seconds"], 123)

    def test_resume_status_payload_preserves_null_eta_seconds(self) -> None:
        state = {
            "stage": "diarization",
            "resume_supported": True,
            "last_progress": {
                "message": "Speaker Diarization & Alignment...",
                "progress": 70,
                "status": "processing",
                "eta_seconds": None,
            },
        }

        draft_payload = main._build_analysis_draft_status("unit_eta_resume_null", state)

        self.assertIsNone(draft_payload["last_progress"]["eta_seconds"])

    def test_pipeline_writes_job_state_and_stt_checkpoints(self) -> None:
        with tempfile.TemporaryDirectory() as work_dir:
            config = {
                "paths": {
                    "ffmpeg": "ffmpeg",
                    "stt_model": "faster-whisper-large-v3",
                    "diarization_model": "",
                    "output_dir": os.path.join(work_dir, "outputs"),
                    "temp_dir": os.path.join(work_dir, "temp"),
                    "llm_model": "",
                },
                "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
                "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
                "preprocessing": {"enabled": False},
                "diarization": {"enabled": False},
                "summary": {"enabled": False},
                "privacy": {"auto_delete_temp_audio": True},
            }

            def fake_convert_to_wav(_input_file, output_path, _ffmpeg_path, preprocessing):
                with open(output_path, "wb") as handle:
                    handle.write(_pcm_wav_fixture())
                return {"preprocessing": preprocessing or {}}

            with (
                patch("pipeline.audio_preprocess.convert_to_wav", side_effect=fake_convert_to_wav),
                patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                    {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
                ]),
                patch("pipeline.transcribe.transcribe_audio", return_value=[{"start": 0.0, "end": 1.0, "text": "hello"}]),
                patch("pipeline.export_txt.export_txt"),
            ):
                process_audio_pipeline(TEST_AUDIO_PATH, "unit_job_checkpoints", config)

            paths = build_job_checkpoint_paths(config["paths"]["temp_dir"], "unit_job_checkpoints")
            state = load_json_checkpoint(paths.state_path)
            chunk_payload = load_json_checkpoint(os.path.join(paths.stt_dir, "chunk_001.json"))
            merged_payload = load_json_checkpoint(paths.stt_merged_path)

            self.assertEqual(state["stage"], "completed")
            self.assertTrue(state["stt_completed"])
            self.assertEqual(state["completed_chunk_indices"], [0])
            self.assertTrue(os.path.exists(paths.source_wav_path))
            self.assertEqual(chunk_payload["segments"][0]["text"], "hello")
            self.assertEqual(merged_payload["segments"][0]["text"], "hello")

    def test_cuda_chunk_retries_once_only_after_releasing_idle_summary_model(self):
        config = {
            "paths": {"ffmpeg": "ffmpeg", "stt_model": "faster-whisper-large-v3", "diarization_model": "",
                      "output_dir": self.output_dir, "temp_dir": self.temp_dir, "llm_model": ""},
            "stt": {"language": "ko", "device": "cuda", "chunk_seconds": 30},
            "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
            "preprocessing": {"enabled": False},
            "diarization": {"enabled": False},
            "summary": {"enabled": False, "model": "local:2b"},
            "privacy": {"auto_delete_temp_audio": True},
        }
        transcript = [{"start": 0, "end": 1, "text": "ok"}]
        oom = RuntimeError("CUDA failed with error out of memory")
        with (
            patch("main.model_exists", return_value=False),
            patch("pipeline.audio_preprocess.convert_to_wav", return_value={"preprocessing": {}}),
            patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=1.0),
            patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[
                {"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0},
            ]),
            patch("pipeline.transcribe.transcribe_audio") as transcribe,
            patch("main.release_idle_gpu_model", return_value=True) as release,
            patch("pipeline.export_txt.export_txt"),
        ):
            transcribe.side_effect = [oom, transcript]
            result = process_audio_pipeline(TEST_AUDIO_PATH, "unit_gpu_retry", config)
            self.assertEqual(result["result_data"]["segments"][0]["text"], "ok")
            self.assertEqual(transcribe.call_count, 2)
            release.assert_called_once_with("local:2b", None)
            for scenario, released, active, expected in (
                ("retry_fails", True, set(), 2),
                ("unavailable", False, set(), 1),
                ("busy", True, {("other", "summary")}, 1),
            ):
                release.reset_mock()
                release.return_value = released
                transcribe.reset_mock()
                transcribe.side_effect = oom
                with patch.object(main, "ACTIVE_GENERATIONS", active), self.assertRaisesRegex(RuntimeError, "out of memory"):
                    process_audio_pipeline(TEST_AUDIO_PATH, f"unit_gpu_{scenario}", config)
                self.assertEqual(transcribe.call_count, expected)
                self.assertEqual(release.call_count, 0 if active else 1)

    def test_pipeline_does_not_retry_same_model_as_fallback(self) -> None:
        work_dir = tempfile.TemporaryDirectory()
        self.addCleanup(work_dir.cleanup)
        config = {
            "paths": {
                "ffmpeg": "ffmpeg",
                "stt_model": "same-model-path",
                "diarization_model": "",
                "output_dir": os.path.join(work_dir.name, "outputs"),
                "temp_dir": os.path.join(work_dir.name, "temp"),
                "llm_model": "",
            },
            "stt": {"language": "ko", "device": "cpu", "chunk_seconds": 30},
            "processing": {"enable_long_audio_chunking": True, "long_audio_chunk_seconds": 30},
            "preprocessing": {"enabled": False},
            "diarization": {"enabled": False},
            "summary": {"enabled": False},
            "privacy": {"auto_delete_temp_audio": True},
        }

        with (
            patch("main.get_model_spec"),
            patch("main.model_exists", return_value=True),
            patch("main.resolve_model_path", return_value="same-model-path"),
            patch("pipeline.audio_preprocess.convert_to_wav", return_value={"preprocessing": {}}),
            patch("pipeline.chunk_audio.get_wav_duration_seconds", return_value=1.0),
            patch("pipeline.chunk_audio.split_wav_by_duration", return_value=[{"path": TEST_AUDIO_PATH, "offset": 0.0, "duration": 1.0, "index": 0}]),
            patch("pipeline.transcribe.transcribe_audio", side_effect=RuntimeError("stt failed")) as transcribe_mock,
            patch("pipeline.export_txt.export_txt"),
        ):
            with self.assertRaises(RuntimeError):
                process_audio_pipeline(TEST_AUDIO_PATH, "unit_same_fallback", config)

        self.assertEqual(transcribe_mock.call_count, 1)

    def test_analyze_streams_progress_and_result(self) -> None:
        with open(TEST_AUDIO_PATH, "rb") as audio_file:
            with self.client.stream(
                "POST",
                "/api/analyze",
                data={
                    "title": "테스트 회의",
                    "date": "2026-04-26T17:00",
                    "participants": "홍길동, 김철수",
                    "mode": "mock",
                },
                files={"file": ("test_audio.wav", audio_file, "audio/wav")},
                headers={"Accept": "text/event-stream"},
            ) as response:
                self.assertEqual(response.status_code, 200)
                self.assertIn("text/event-stream", response.headers["content-type"])
                body = "\n".join(response.iter_lines())

        data_events = [
            line.removeprefix("data: ").strip()
            for line in body.splitlines()
            if line.startswith("data: ")
        ]
        json_events = [json.loads(event) for event in data_events if event != "[DONE]"]

        self.assertGreaterEqual(len(json_events), 2)
        self.assertTrue(any(event.get("type") == "progress" for event in json_events))

        result = next(event for event in json_events if event.get("type") == "result")
        self.assertEqual(result["mode"], "mock")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["progress"], 100)
        self.assertIn("테스트 회의", result["summary"])
        self.assertGreater(len(result["segments"]), 0)
        self.assertEqual(data_events[-1], "[DONE]")

    def test_analyze_rejects_unknown_mode(self) -> None:
        with open(TEST_AUDIO_PATH, "rb") as audio_file:
            response = self.client.post(
                "/api/analyze",
                data={
                    "title": "테스트 회의",
                    "date": "2026-04-26T17:00",
                    "participants": "홍길동, 김철수",
                    "mode": "unknown",
                },
                files={"file": ("test_audio.wav", audio_file, "audio/wav")},
            )

        self.assertEqual(response.status_code, 400)

    def test_speechnorm_preprocessing_plan(self) -> None:
        plan = resolve_preprocessing_plan(
            input_path="unused.wav",
            ffmpeg_path="ffmpeg",
            preprocessing={
                "enabled": True,
                "normalize_audio": True,
                "normalization_mode": "speechnorm",
            },
        )

        self.assertEqual(plan["resolved_mode"], "speechnorm")
        self.assertEqual(plan["audio_filter"], "speechnorm")

    def test_faster_whisper_auto_retries_on_cpu_when_cuda_runtime_breaks_during_transcribe(self) -> None:
        received_hints: list[str] = []

        class FailingCudaModel:
            def transcribe(self, *args, **kwargs):
                received_hints.append(kwargs["hotwords"])
                raise RuntimeError("Library cublas64_12.dll is not found or cannot be loaded")

        class CpuModel:
            def transcribe(self, *args, **kwargs):
                received_hints.append(kwargs["hotwords"])
                segment = types.SimpleNamespace(start=0.0, end=1.0, text="안녕하세요")
                return iter([segment]), {}

        calls: list[str] = []

        def fake_whisper_model(model_path, device, compute_type, **kwargs):
            calls.append(device)
            if device == "auto":
                return FailingCudaModel()
            return CpuModel()

        fake_faster_whisper = types.SimpleNamespace(WhisperModel=fake_whisper_model)
        fake_torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None)
        )

        with (
            patch.dict(sys.modules, {"faster_whisper": fake_faster_whisper, "torch": fake_torch}),
            patch("pipeline.transcribe._windows_cuda_runtime_is_usable", return_value=True),
        ):
            segments = transcribe_audio_fallback_whisper("dummy.wav", "dummy-model", device="auto", hotwords="EFSA, A-007")

        self.assertEqual(calls, ["auto", "cpu"])
        self.assertEqual(received_hints, ["EFSA, A-007", "EFSA, A-007"])
        self.assertEqual(len(segments), 1)
        self.assertEqual(segments[0]["text"], "안녕하세요")

    def test_faster_whisper_auto_skips_gpu_when_windows_cuda_dlls_are_missing(self) -> None:
        class CpuModel:
            def transcribe(self, *args, **kwargs):
                segment = types.SimpleNamespace(start=0.0, end=1.0, text="테스트")
                return iter([segment]), {}

        calls: list[str] = []

        def fake_whisper_model(model_path, device, compute_type, **kwargs):
            calls.append(device)
            return CpuModel()

        fake_faster_whisper = types.SimpleNamespace(WhisperModel=fake_whisper_model)
        fake_torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: True, empty_cache=lambda: None)
        )

        transcribe_module._clear_faster_whisper_model_cache()
        with (
            patch.dict(sys.modules, {"faster_whisper": fake_faster_whisper, "torch": fake_torch}),
            patch("pipeline.transcribe.sys.platform", "win32"),
            patch("pipeline.transcribe.ctypes.WinDLL", side_effect=OSError("missing cuda dll")),
        ):
            segments = transcribe_audio_fallback_whisper("dummy.wav", "dummy-model", device="auto")
        transcribe_module._clear_faster_whisper_model_cache()

        self.assertEqual(calls, ["cpu"])
        self.assertEqual(len(segments), 1)
        self.assertEqual(segments[0]["text"], "테스트")

    def test_faster_whisper_reuses_cached_model_between_calls(self) -> None:
        class FakeModel:
            def __init__(self):
                self.transcribe_calls = 0

            def transcribe(self, *args, **kwargs):
                self.transcribe_calls += 1
                segment = types.SimpleNamespace(start=0.0, end=1.0, text=f"segment-{self.transcribe_calls}")
                return iter([segment]), {}

        load_calls: list[tuple[str, str]] = []
        fake_model = FakeModel()

        def fake_whisper_model(model_path, device, compute_type, **kwargs):
            load_calls.append((device, compute_type))
            return fake_model

        fake_faster_whisper = types.SimpleNamespace(WhisperModel=fake_whisper_model)
        fake_torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None)
        )

        transcribe_module._clear_faster_whisper_model_cache()
        with patch.dict(sys.modules, {"faster_whisper": fake_faster_whisper, "torch": fake_torch}):
            first = transcribe_audio_fallback_whisper("dummy.wav", "dummy-model", device="cpu")
            second = transcribe_audio_fallback_whisper("dummy.wav", "dummy-model", device="cpu")
        transcribe_module._clear_faster_whisper_model_cache()

        self.assertEqual(load_calls, [("cpu", "int8")])
        self.assertEqual(first[0]["text"], "segment-1")
        self.assertEqual(second[0]["text"], "segment-2")

    def test_faster_whisper_cache_resets_when_runtime_changes(self) -> None:
        class FakeModel:
            def __init__(self, label: str):
                self.label = label

            def transcribe(self, *args, **kwargs):
                segment = types.SimpleNamespace(start=0.0, end=1.0, text=self.label)
                return iter([segment]), {}

        load_calls: list[tuple[str, str]] = []

        def fake_whisper_model(model_path, device, compute_type, **kwargs):
            load_calls.append((device, compute_type))
            return FakeModel(f"{device}:{compute_type}")

        fake_faster_whisper = types.SimpleNamespace(WhisperModel=fake_whisper_model)
        fake_torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None)
        )

        transcribe_module._clear_faster_whisper_model_cache()
        with (
            patch.dict(sys.modules, {"faster_whisper": fake_faster_whisper, "torch": fake_torch}),
            patch("pipeline.transcribe._windows_cuda_runtime_is_usable", return_value=True),
        ):
            cpu_segments = transcribe_audio_fallback_whisper("dummy.wav", "dummy-model", device="cpu")
            cuda_segments = transcribe_audio_fallback_whisper("dummy.wav", "dummy-model", device="cuda")
        transcribe_module._clear_faster_whisper_model_cache()

        self.assertEqual(load_calls, [("cpu", "int8"), ("cuda", "float16")])
        self.assertEqual(cpu_segments[0]["text"], "cpu:int8")
        self.assertEqual(cuda_segments[0]["text"], "cuda:float16")

    def test_delete_outputs_removes_job_artifacts(self) -> None:
        output_dir = self.output_dir
        temp_dir = self.temp_dir
        os.makedirs(output_dir, exist_ok=True)
        os.makedirs(temp_dir, exist_ok=True)
        job_id = "unit_delete_outputs"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")
        export_path = os.path.join(output_dir, f"{job_id}_export_20260505_current.txt")
        collision_output_path = os.path.join(output_dir, f"{job_id}_other_result.json")
        temp_path = os.path.join(temp_dir, f"{job_id}.wav")
        chunk_dir = os.path.join(temp_dir, f"{job_id}_chunks")
        collision_temp_path = os.path.join(temp_dir, f"{job_id}_other.wav")
        os.makedirs(chunk_dir, exist_ok=True)

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump({"ok": True}, f)
            with open(export_path, "w", encoding="utf-8") as f:
                f.write("export")
            with open(collision_output_path, "w", encoding="utf-8") as f:
                json.dump({"keep": True}, f)
            with open(temp_path, "w", encoding="utf-8") as f:
                f.write("temp")
            with open(os.path.join(chunk_dir, "chunk.wav"), "w", encoding="utf-8") as f:
                f.write("chunk")
            with open(collision_temp_path, "w", encoding="utf-8") as f:
                f.write("keep")

            response = self.client.delete(f"/api/outputs/{job_id}")

            self.assertEqual(response.status_code, 200)
            self.assertFalse(os.path.exists(output_path))
            self.assertFalse(os.path.exists(export_path))
            self.assertFalse(os.path.exists(temp_path))
            self.assertFalse(os.path.exists(chunk_dir))
            self.assertTrue(os.path.exists(collision_output_path))
            self.assertTrue(os.path.exists(collision_temp_path))
        finally:
            for path in [output_path, export_path, collision_output_path, temp_path, collision_temp_path]:
                if os.path.exists(path):
                    os.remove(path)
            if os.path.isdir(chunk_dir):
                import shutil

                shutil.rmtree(chunk_dir)

    def test_delete_outputs_keeps_failed_cleanup_discoverable_and_retryable(self) -> None:
        for failure in ("checkpoint", "export", "result"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as root:
                output_dir = Path(root) / "outputs"
                temp_dir = Path(root) / "temp"
                job_id = "cleanup-retry"
                audio = temp_dir / "jobs" / job_id / "audio" / "source.wav"
                audio.parent.mkdir(parents=True)
                audio.write_bytes(b"retained audio")
                output_dir.mkdir()
                result = output_dir / f"{job_id}_result.json"
                result.write_text("{}", encoding="utf-8")
                export = output_dir / f"{job_id}_transcript.txt"
                export.write_text("transcript", encoding="utf-8")
                config = {"paths": {"output_dir": str(output_dir), "temp_dir": str(temp_dir)}}
                remove = main.os.remove
                rmtree = main.shutil.rmtree

                def remove_file(path):
                    if Path(path) == (export if failure == "export" else result) and failure != "checkpoint":
                        raise PermissionError("locked test artifact")
                    return remove(path)

                def remove_tree(path, *args, **kwargs):
                    if failure == "checkpoint" and Path(path) == temp_dir / "jobs" / job_id:
                        raise PermissionError("locked test audio")
                    return rmtree(path, *args, **kwargs)

                with patch("main.load_config", return_value=config):
                    with patch("main.os.remove", side_effect=remove_file), patch("main.shutil.rmtree", side_effect=remove_tree):
                        response = self.client.delete(f"/api/outputs/{job_id}")
                    self.assertEqual(response.status_code, 500, response.text)
                    self.assertEqual(response.json()["detail"], "output_delete_failed")
                    self.assertTrue(result.exists(), "the completed marker must survive partial deletion")
                    stored = self.client.get("/api/stored-analyses").json()["analyses"]
                    self.assertEqual([item["job_id"] for item in stored], [job_id])
                    if failure == "checkpoint":
                        self.assertTrue(audio.exists())
                    retried = self.client.delete(f"/api/outputs/{job_id}")
                    self.assertEqual(retried.status_code, 200, retried.text)
                    self.assertEqual(self.client.get("/api/stored-analyses").json(), {"analyses": []})
                    self.assertFalse(result.exists())
                    self.assertFalse(audio.exists())
                    self.assertFalse(export.exists())

    @unittest.skipUnless(os.name == "nt", "requires Windows file sharing semantics")
    def test_delete_outputs_recovers_after_a_real_windows_audio_lock(self) -> None:
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                      wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.CloseHandle.restype = wintypes.BOOL
        with tempfile.TemporaryDirectory() as root:
            output_dir = Path(root) / "outputs"
            temp_dir = Path(root) / "temp"
            job_id = "cleanup-windows-lock"
            audio = temp_dir / "jobs" / job_id / "audio" / "source.wav"
            audio.parent.mkdir(parents=True)
            audio.write_bytes(b"locked synthetic audio")
            output_dir.mkdir()
            result = output_dir / f"{job_id}_result.json"
            result.write_text("{}", encoding="utf-8")
            config = {"paths": {"output_dir": str(output_dir), "temp_dir": str(temp_dir)}}
            # Allow reads/writes but deny FILE_SHARE_DELETE until this handle is closed.
            handle = kernel.CreateFileW(str(audio), 0x80000000, 0x1 | 0x2, None, 3, 0, None)
            self.assertNotEqual(handle, wintypes.HANDLE(-1).value, ctypes.get_last_error())
            with patch("main.load_config", return_value=config):
                try:
                    response = self.client.delete(f"/api/outputs/{job_id}")
                    self.assertEqual(response.status_code, 500, response.text)
                    self.assertTrue(audio.exists())
                    self.assertTrue(result.exists())
                    stored = self.client.get("/api/stored-analyses").json()["analyses"]
                    self.assertEqual([item["job_id"] for item in stored], [job_id])
                finally:
                    self.assertTrue(kernel.CloseHandle(handle))
                retried = self.client.delete(f"/api/outputs/{job_id}")
                self.assertEqual(retried.status_code, 200, retried.text)
                self.assertFalse(audio.exists())
                self.assertFalse(result.exists())
                self.assertEqual(self.client.get("/api/stored-analyses").json(), {"analyses": []})

    def test_stored_analyses_lists_completed_jobs_newest_first_with_their_size(self) -> None:
        with tempfile.TemporaryDirectory() as output_dir, tempfile.TemporaryDirectory() as temp_dir:
            def write(directory: str, name: str, size: int) -> str:
                path = os.path.join(directory, name)
                with open(path, "w", encoding="utf-8") as file:
                    file.write("x" * size)
                return path

            write(output_dir, "job-new_result.json", 10)
            write(output_dir, "job-new_transcript.txt", 5)
            write(output_dir, "job-new_export_20261020_current.txt", 3)
            write(temp_dir, "job-new.wav", 20)
            os.makedirs(os.path.join(temp_dir, "job-new_chunks"))
            write(os.path.join(temp_dir, "job-new_chunks"), "chunk_0.wav", 7)
            os.makedirs(os.path.join(temp_dir, "jobs", "job-new", "audio"))
            write(os.path.join(temp_dir, "jobs", "job-new", "audio"), "source.wav", 100)
            os.utime(write(output_dir, "job-old_result.json", 4), (1_700_000_000, 1_700_000_000))
            write(output_dir, "job-new2_result.json", 2)
            os.utime(os.path.join(output_dir, "job-new2_result.json"), (1_600_000_000, 1_600_000_000))
            write(output_dir, "job-resumable_partial_result.json", 9)
            write(output_dir, "job-running_result.json", 9)
            write(output_dir, "notes.txt", 9)

            with (
                patch("main.load_config", return_value={"paths": {"output_dir": output_dir, "temp_dir": temp_dir}}),
                patch.object(main.ANALYSIS_JOBS, "has", side_effect=lambda job_id: job_id == "job-running"),
            ):
                response = self.client.get("/api/stored-analyses")

        self.assertEqual(response.status_code, 200, response.text)
        analyses = response.json()["analyses"]
        # Partial results belong to resumable drafts and a running analysis is not a leftover.
        self.assertEqual([item["job_id"] for item in analyses], ["job-new", "job-old", "job-new2"])
        self.assertEqual([item["size_bytes"] for item in analyses], [10 + 5 + 3 + 20 + 7 + 100, 4, 2])
        self.assertEqual(analyses[1]["completed_at"], "2023-11-14T22:13:20+00:00")

    def test_stored_analyses_answers_an_empty_list_without_an_output_folder(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            missing = os.path.join(root, "missing")
            with patch("main.load_config", return_value={"paths": {"output_dir": missing, "temp_dir": missing}}):
                response = self.client.get("/api/stored-analyses")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"analyses": []})

    def test_delete_outputs_rejects_invalid_job_id(self) -> None:
        response = self.client.delete("/api/outputs/bad..job")

        self.assertEqual(response.status_code, 400)

    def test_delete_outputs_rejects_active_analysis_job(self) -> None:
        with patch.object(main.ANALYSIS_JOBS, "has", return_value=True):
            response = self.client.delete("/api/outputs/unit_active_delete")

        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["detail"], "analysis_job_active")

    def test_delete_outputs_waits_until_generation_for_that_job_finishes(self) -> None:
        with tempfile.TemporaryDirectory() as output_dir, tempfile.TemporaryDirectory() as temp_dir:
            job_id = "unit_active_generation_delete"
            result = Path(output_dir, f"{job_id}_result.json")
            result.write_text("{}", encoding="utf-8")
            config = {"paths": {"output_dir": output_dir, "temp_dir": temp_dir}}
            with main.GENERATION_STATUS_LOCK:
                generation_key = main._admit_generation(job_id, "summary")
            try:
                with patch.object(main, "load_config", return_value=config):
                    response = self.client.delete(f"/api/outputs/{job_id}")
                self.assertEqual(response.status_code, 409, response.text)
                self.assertEqual(response.json()["detail"], "analysis_job_active")
                self.assertEqual(result.read_text(encoding="utf-8"), "{}")
            finally:
                with main.GENERATION_STATUS_LOCK:
                    main._end_generation(generation_key)

            with patch.object(main, "load_config", return_value=config):
                retried = self.client.delete(f"/api/outputs/{job_id}")
            self.assertEqual(retried.status_code, 200, retried.text)
            self.assertFalse(result.exists())

    def test_delete_analysis_draft_removes_resume_artifacts_without_outputs(self) -> None:
        output_dir = self.output_dir
        temp_dir = self.temp_dir
        os.makedirs(output_dir, exist_ok=True)
        os.makedirs(temp_dir, exist_ok=True)
        job_id = "unit_delete_resume_artifacts"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")
        partial_result_path = os.path.join(output_dir, f"{job_id}_partial_result.json")
        partial_transcript_path = os.path.join(output_dir, f"{job_id}_partial_transcript.txt")
        temp_path = os.path.join(temp_dir, f"{job_id}.wav")
        chunk_dir = os.path.join(temp_dir, f"{job_id}_chunks")
        checkpoint_root = os.path.join(temp_dir, "jobs", job_id)
        os.makedirs(chunk_dir, exist_ok=True)
        os.makedirs(checkpoint_root, exist_ok=True)

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump({"keep": True}, f)
            with open(partial_result_path, "w", encoding="utf-8") as f:
                json.dump({"partial": True}, f)
            with open(partial_transcript_path, "w", encoding="utf-8") as f:
                f.write("partial")
            with open(temp_path, "w", encoding="utf-8") as f:
                f.write("temp")
            with open(os.path.join(chunk_dir, "chunk.wav"), "w", encoding="utf-8") as f:
                f.write("chunk")
            with open(os.path.join(checkpoint_root, "job_state.json"), "w", encoding="utf-8") as f:
                json.dump({"job_id": job_id}, f)

            response = self.client.delete(f"/api/analyze/drafts/{job_id}")

            self.assertEqual(response.status_code, 200)
            self.assertTrue(os.path.exists(output_path))
            self.assertFalse(os.path.exists(partial_result_path))
            self.assertFalse(os.path.exists(partial_transcript_path))
            self.assertFalse(os.path.exists(temp_path))
            self.assertFalse(os.path.exists(chunk_dir))
            self.assertFalse(os.path.exists(checkpoint_root))
        finally:
            for path in [output_path, partial_result_path, partial_transcript_path, temp_path]:
                if os.path.exists(path):
                    os.remove(path)
            for path in [chunk_dir, checkpoint_root]:
                if os.path.isdir(path):
                    import shutil

                    shutil.rmtree(path, ignore_errors=True)

    def test_delete_analysis_draft_rejects_active_analysis_job(self) -> None:
        with patch.object(main.ANALYSIS_JOBS, "has", return_value=True):
            response = self.client.delete("/api/analyze/drafts/unit_active_draft_delete")

        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["detail"], "analysis_job_active")

    def test_topic_and_speaker_generation_can_start_without_whole_summary(self) -> None:
        job_id = "unit_organize_from_transcript"
        output_path = Path(self.output_dir) / f"{job_id}_result.json"
        segments = [{"start": 0, "end": 5, "speaker": "SPEAKER_00", "text": "금요일까지 장비 목록을 확인합니다."}]
        topic = {"topic": "장비 목록 점검", "summary": "금요일까지 확인합니다."}
        speaker = {"speaker": "SPEAKER_00", "display_name": "참석자01", "summary": "장비 점검 기한을 알렸습니다."}
        cases = (
            ("generate-topic-sections", "generate_topic_sections", "topic_sections", [topic], {}),
            ("generate-topic-section", "generate_topic_section_for_title", "topic_sections", topic, {"topicTitle": topic["topic"]}),
            ("generate-speaker-context", "generate_speaker_context_summaries", "speaker_context_summaries", [speaker], {}),
        )
        for state in ("skipped", "failed", "completed"):
            for endpoint, function, field, generated, payload in cases:
                with self.subTest(state=state, endpoint=endpoint):
                    saved = {
                        "segments": segments,
                        "summary": {
                            "overview": "이전 요약 또는 안내",
                            "generation_status": {"summary": state},
                        },
                    }
                    if state == "completed":
                        saved["transcript_edit_meta"] = {"summaryOutdated": True, "topic_sections_outdated": True}
                        saved["summary"]["topic_sections"] = [{"topic": "이전 주제"}]
                    if state == "failed":
                        main._set_generation_error(saved["summary"], "invalid_model_response", "summary")
                    if field == "topic_sections":
                        saved["summary"]["speaker_context_summaries"] = [speaker]
                        if state == "skipped":
                            saved["transcript_edit_meta"] = {"speakerContextOutdated": True}
                    atomic_write_json(str(output_path), saved)

                    active_kind = "speaker_context_summaries" if field == "topic_sections" else "topic_sections"
                    before = output_path.read_bytes()
                    with patch.object(main, "ACTIVE_GENERATIONS", {(job_id, active_kind)}):
                        blocked = self.client.post(f"/api/outputs/{job_id}/{endpoint}", json=payload)
                    self.assertEqual(blocked.status_code, 409, blocked.text)
                    self.assertEqual(output_path.read_bytes(), before)

                    stale_snapshot = {**payload, "speakerContextSummaries": [], "participantSummaries": [], "topicSections": []}
                    if field == "topic_sections" and state == "completed":
                        snapshot = {"topicSections": saved["summary"]["topic_sections"], "speakerContextSummaries": [speaker]}
                        for incomplete in (stale_snapshot, payload, {"topicSections": snapshot["topicSections"]},
                                           {"speakerContextSummaries": [speaker]},
                                           {**snapshot, "topicSections": [{"topic": " "}]}):
                            with self.subTest(incomplete=incomplete):
                                stale = self.client.post(f"/api/outputs/{job_id}/{endpoint}", json={**payload, **incomplete})
                                self.assertEqual(stale.status_code, 409, stale.text)
                                self.assertEqual(output_path.read_bytes(), before)
                        payload = {**payload, **snapshot}
                    elif field == "topic_sections":
                        if state == "failed":
                            stale_snapshot["topicSections"] = [{"topic": "이미 없어진 이전 주제"}]
                        payload = {**stale_snapshot, "transcriptEditMeta": {}}

                    if state == "completed":
                        payload = {**payload, "transcriptEditMeta": {}}
                    with (
                        patch(f"pipeline.summarize.{function}", return_value=generated) as generate,
                        patch.object(main, "_resolve_summary_model", return_value="gemma4:e2b"),
                        patch.object(main, "_summary_model_readiness", return_value=_ready_model()),
                        patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}),
                    ):
                        response = self.client.post(f"/api/outputs/{job_id}/{endpoint}", json=payload)

                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(generate.call_args.args[0][0]["text"], segments[0]["text"])
                    self.assertEqual(generate.call_args.args[1], {})
                    if endpoint == "generate-speaker-context":
                        self.assertEqual(generate.call_args.args[2], [])
                    result = json.loads(output_path.read_text(encoding="utf-8"))
                    self.assertEqual(result["summary"]["generation_status"][field], "completed")
                    self.assertEqual(result["summary"]["generation_status"]["summary"], state)
                    if state == "completed":
                        self.assertTrue(result["transcript_edit_meta"]["summaryOutdated"])
                    self.assertEqual(result["summary"]["overview"], saved["summary"]["overview"])
                    self.assertEqual(result["summary"].get("generation_error"), saved["summary"].get("generation_error"))
                    self.assertEqual(result["segments"], segments)
                    if field == "topic_sections":
                        expected_speakers = [] if state == "completed" else [speaker]
                        self.assertEqual(result["summary"]["speaker_context_summaries"], expected_speakers)
                        if state != "completed":
                            self.assertEqual(result["summary"]["topic_sections"], [topic])
                        if state == "skipped":
                            self.assertTrue(result["transcript_edit_meta"]["speakerContextOutdated"])

    def test_failed_topic_generation_keeps_saved_summary_outdated(self) -> None:
        job_id = "unit_stale_summary_after_failure"
        output_path = Path(self.output_dir) / f"{job_id}_result.json"
        atomic_write_json(str(output_path), {
            "segments": [{"speaker": "SPEAKER_00", "text": "예산을 다시 검토합니다."}],
            "summary": {"overview": "편집 전 내용", "generation_status": {"summary": "completed"}},
            "transcript_edit_meta": {"summary_outdated": True},
        })
        with (
            patch("pipeline.summarize.generate_topic_sections", return_value=[]) as generate,
            patch.object(main, "_resolve_summary_model", return_value="gemma4:e2b"),
        ):
            response = self.client.post(
                f"/api/outputs/{job_id}/generate-topic-sections",
                json={"transcriptEditMeta": {"summaryOutdated": False, "edited": True}},
            )
        self.assertEqual(response.status_code, 502, response.text)
        self.assertEqual(generate.call_args.args[1], {})
        saved = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertTrue(saved["transcript_edit_meta"]["summaryOutdated"])
        self.assertTrue(saved["transcript_edit_meta"]["edited"])
        self.assertEqual(saved["summary"]["overview"], "편집 전 내용")

    def test_failed_generation_cannot_replace_saved_organization_from_stale_snapshot(self) -> None:
        job_id = "unit_stale_generation_snapshot"
        path = Path(self.output_dir) / f"{job_id}_result.json"
        segments = [{"speaker": "SPEAKER_00", "text": "Discuss budget."}]
        saved = {
            "overview": "new", "topics": ["budget"], "decisions": ["approved"],
            "actions": ["send"], "needs_check": ["deadline"],
            "topic_sections": [{"topic": "budget", "summary": "approved"}],
            "speaker_context_summaries": [{"speaker": "SPEAKER_00", "summary": "approved"}],
            "participant_summaries": [{"participant": "Kim", "summary": "approved"}],
        }
        snapshot = {
            "jobId": job_id, "segments": segments, "summary": "old", "topics": [], "decisions": [],
            "actions": [], "needsCheck": [], "topicSections": [], "speakerContextSummaries": [],
            "participantSummaries": [], "transcriptEditMeta": {},
        }
        report = {"content": "latest report", "sections": [{"title": "Plan", "content": "new"}]}
        statuses = dict.fromkeys(("summary", "topic_sections", "speaker_context_summaries", "meeting_report"), "completed")
        for route, key in (
            ("generate-summary", "meetingReport"), ("generate-summary", "meeting_report"),
            ("generate-report", "meetingReport"), ("generate-report", "meeting_report"),
        ):
            with self.subTest(route=route, key=key):
                atomic_write_json(str(path), {
                    "segments": segments, "summary": {**saved, "generation_status": statuses}, "meeting_report": report,
                })
                payload = {**snapshot, key: {"content": "old"}, "generationStatus": {"meetingReport": "not_started"}}
                with patch.object(main, "_summary_model_readiness", return_value={"ready": False, "reason": "model_missing"}):
                    response = self.client.post(f"/api/outputs/{job_id}/{route}", json=payload)
                self.assertEqual(response.status_code, 409, response.text)
                record = json.loads(path.read_text(encoding="utf-8"))
                result = record["summary"]
                self.assertEqual({key: result[key] for key in saved}, saved)
                self.assertEqual(record["meeting_report"], report)
                self.assertEqual(result["generation_status"], statuses)
                before = path.read_bytes()
                with patch.object(main, "_summary_model_readiness") as ready:
                    stale = {**payload, "title": "old", "participants": "old", "meetingPurpose": "old",
                             "speakerLabels": {"SPEAKER_00": "old"}, "selectedReportTemplateId": "old"}
                    response = self.client.post(f"/api/outputs/{job_id}/{route}", json=stale)
                    self.assertEqual(response.status_code, 409, response.text)
                    ready.assert_not_called()
                self.assertEqual(path.read_bytes(), before)

    def test_incomplete_report_snapshot_cannot_stage_over_saved_lists(self) -> None:
        for key in ("topic_sections", "speaker_context_summaries", "participant_summaries"):
            with self.subTest(key=key):
                stored = {"summary": {"overview": "new", key: [{"summary": "new"}]}}
                payload = {"jobId": "meeting", "title": "old", "summary": "old"}
                self.assertFalse(main._can_stage_report_record("meeting", stored, payload))
                self.assertFalse(main._can_stage_report_record("meeting", stored, {**payload, key: []}))
                self.assertTrue(main._can_stage_report_record("meeting", stored, {**payload, key: stored["summary"][key]}))

    def test_first_report_stages_browser_record_until_success(self) -> None:
        job_id = "unit_first_report_staging"
        path = Path(self.output_dir) / f"{job_id}_result.json"
        stored = {
            "segments": [{"speaker": "SPEAKER_00", "text": "Discuss budget."}],
            "summary": {"overview": "saved", "generation_status": {"summary": "completed"}},
        }
        atomic_write_json(str(path), stored)
        url = f"/api/outputs/{job_id}/generate-report"
        payload = {"jobId": job_id, "title": "browser", "summary": "browser overview", "topics": ["updated"]}
        with patch.object(main, "_summary_model_readiness", return_value={"ready": False}):
            response = self.client.post(url, json=payload)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["summary"]["overview"], "saved")

        def concurrent_edit(*args, **kwargs):
            self.assertEqual(args[1]["overview"], "browser overview")
            current = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(current["summary"]["overview"], "saved")
            current["summary"]["overview"] = "concurrent edit"
            atomic_write_json(str(path), current)
            return {"content": "report"}

        with (
            patch.object(main, "_summary_model_readiness", return_value=_ready_model()),
            patch.object(main, "_resolve_summary_model", return_value="test"),
            patch("pipeline.summarize.generate_meeting_report", side_effect=concurrent_edit),
        ):
            response = self.client.post(url, json=payload)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["detail"], "report_input_changed")
        saved = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(saved["summary"]["overview"], "concurrent edit")
        self.assertNotIn("meeting_report", saved)

    def test_stale_snapshot_cannot_clear_generation_flags_before_success(self) -> None:
        job_id = "unit_stale_organization_flags"
        path = Path(self.output_dir) / f"{job_id}_result.json"
        flags = ("summaryOutdated", "topicSectionsOutdated", "speakerContextOutdated")
        for key in ("summary_outdated", "topicSectionsOutdated", "speaker_context_outdated"):
            with self.subTest(key=key):
                atomic_write_json(str(path), {
                    "segments": [{"speaker": "SPEAKER_00", "text": "Discuss budget."}],
                    "summary": {"overview": "old", "generation_status": {"summary": "completed"}},
                    "transcript_edit_meta": {key: True},
                })
                with patch.object(main, "_summary_model_readiness") as ready:
                    response = self.client.post(f"/api/outputs/{job_id}/generate-report", json={"transcriptEditMeta": {}})
                    self.assertEqual(response.status_code, 409, response.text)
                    self.assertEqual(response.json()["detail"], "report_input_changed")
                    ready.assert_not_called()
                    self.assertTrue(json.loads(path.read_text(encoding="utf-8"))["transcript_edit_meta"][key])

        atomic_write_json(str(path), {
            "segments": [{"speaker": "SPEAKER_00", "text": "Discuss budget."}],
            "summary": {"overview": "old", "generation_status": {"summary": "completed"}},
            "transcript_edit_meta": dict.fromkeys(flags, True),
        })
        url = f"/api/outputs/{job_id}/generate-summary"
        with patch.object(main, "_summary_model_readiness", return_value={"ready": False, "reason": "model_missing"}):
            response = self.client.post(url, json={"transcriptEditMeta": {}})
        self.assertEqual(response.status_code, 409, response.text)
        saved = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(saved["summary"]["overview"], "old")
        self.assertEqual(saved["transcript_edit_meta"], dict.fromkeys(flags, True))
        with (
            patch.object(main, "_summary_model_readiness", return_value=_ready_model()),
            patch("pipeline.summarize.summarize_meeting", return_value={"overview": "new"}),
            patch.object(main, "_refresh_transcript_and_summary_exports", return_value=main._result_outputs(job_id)),
        ):
            response = self.client.post(url, json={"transcript_edit_meta": dict.fromkeys(flags, False)})
        self.assertEqual(response.status_code, 200, response.text)
        saved = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(saved["summary"]["overview"], "new")
        from datetime import datetime, timezone
        meta = saved["transcript_edit_meta"]
        self.assertEqual(datetime.fromisoformat(meta["aiSavedAt"]).tzinfo, timezone.utc)
        self.assertEqual(meta, {
            **dict.fromkeys(flags, False),
            "summaryEdited": False,
            "aiSavedAt": meta["aiSavedAt"],
            "aiHistory": [{"summary": "old", "actions": [], "decisions": [], "outdated": True}],
        })

    def test_generate_summary_resets_downstream_sections(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_summary_reset"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "meeting_title": "기획팀 예산 검토",
                        "source_file": "recording.wav",
                        "segments": [{"speaker": "SPEAKER_00", "speaker_name": "화자00", "text": "Discuss budget."}],
                        "display_segments": [{"speaker": "SPEAKER_00", "speaker_name": "화자00", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "old overview",
                            "topics": ["old topic"],
                            "topic_sections": [{"topic": "예산", "summary": "old section"}],
                            "speaker_context_summaries": [{"speaker": "SPEAKER_00", "summary": "old speaker"}],
                            "participant_summaries": [{"participant": "화자00", "summary": "old participant"}],
                            "generation_status": {
                                "summary": "completed",
                                "topic_sections": "completed",
                                "speaker_context_summaries": "completed",
                            },
                        },
                    },
                    f,
                )

            with patch(
                "pipeline.summarize.summarize_meeting",
                return_value={
                    "overview": "new overview",
                    "topics": ["new topic"],
                    "decisions": ["new decision"],
                    "actions": ["new action"],
                    "needs_check": ["new check"],
                },
            ) as generate, patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()), patch.object(
                main, "_refresh_transcript_and_summary_exports", return_value=main._result_outputs(job_id),
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary")

            self.assertEqual(response.status_code, 200)
            context = generate.call_args.kwargs["meeting_context"]
            self.assertEqual(context["meeting_title"], "기획팀 예산 검토")
            self.assertEqual(context["source_filename"], "recording.wav")
            payload = response.json()
            self.assertEqual(payload["summary"], "new overview")
            self.assertEqual(payload["generation_status"]["summary"], "completed")
            self.assertEqual(payload["generation_status"]["topic_sections"], "not_started")
            self.assertEqual(payload["generation_status"]["speaker_context_summaries"], "not_started")
            self.assertEqual(payload["topic_sections"], [])
            self.assertEqual(payload["speaker_context_summaries"], [])
            self.assertTrue(payload["cleared_topic_sections"])
            self.assertTrue(payload["cleared_speaker_context_summaries"])

            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            self.assertEqual(result_data["summary"]["overview"], "new overview")
            self.assertEqual(result_data["summary"]["topic_sections"], [])
            self.assertEqual(result_data["summary"]["speaker_context_summaries"], [])
            self.assertEqual(result_data["summary"]["participant_summaries"], [])
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_generate_summary_returns_model_missing_when_summary_model_is_not_ready(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_summary_model_skip"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"speaker": "SPEAKER_00", "speaker_name": "화자00", "text": "Discuss budget."}],
                        "display_segments": [{"speaker": "SPEAKER_00", "speaker_name": "화자00", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "",
                            "generation_status": {"summary": "not_started"},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            with (
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_unavailable_model()),
                patch("pipeline.summarize.summarize_meeting") as summarize_mock,
                patch.object(main, "_refresh_summary_exports", return_value=main._result_outputs(job_id)),
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary")

            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual(response.json()["detail"]["code"], "model_missing")
            self.assertFalse(response.json()["detail"]["retryable"])
            self.assertEqual(response.json()["detail"]["user_action"], "open_settings")
            summarize_mock.assert_not_called()
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_first_manual_summary_can_retry_after_preparation_and_missing_model(self) -> None:
        job_id = "first_manual_summary"
        segments = [{"speaker": "SPEAKER_00", "text": "예산을 논의했다."}]
        before = {
            "segments": segments,
            "display_segments": segments,
            "summary": main._skipped_summary(),
        }
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(main, "_get_output_dir", return_value=tmp),
            patch.object(main, "load_config", return_value={"summary": {"model": "test-model"}}),
            patch.object(main, "_summary_model_readiness", autospec=True, side_effect=[
                _unavailable_model("runtime_preparing"),
                _unavailable_model(),
                _ready_model("test-model"),
            ]),
            patch("pipeline.summarize.summarize_meeting", return_value={"overview": "예산 논의"}) as summarize,
            patch.object(main, "_refresh_transcript_and_summary_exports", return_value=main._result_outputs(job_id)),
        ):
            path = Path(tmp) / f"{job_id}_result.json"
            path.write_text(json.dumps(before, ensure_ascii=False), encoding="utf-8")
            endpoint = f"/api/outputs/{job_id}/generate-summary"
            for code, state in (("runtime_preparing", "not_started"), ("model_missing", "failed")):
                response = self.client.post(endpoint)
                self.assertEqual(response.status_code, main.failure_for_code(code).http_status)
                self.assertEqual(response.json()["detail"]["code"], code)
                saved = json.loads(path.read_text(encoding="utf-8"))
                self.assertEqual(saved["summary"]["generation_status"]["summary"], state)
                self.assertEqual(saved["summary"]["generation_error"], response.json()["detail"])
                self.assertEqual(saved["segments"], segments)
                summarize.assert_not_called()

            response = self.client.post(endpoint)
            self.assertEqual(response.status_code, 200, response.text)
            saved = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(saved["summary"]["generation_status"]["summary"], "completed")
            self.assertEqual(saved["summary"]["overview"], "예산 논의")
            self.assertNotIn("generation_error", saved["summary"])
            self.assertNotIn("generation_error_detail", saved["summary"])
            self.assertEqual(saved["segments"], segments)
            summarize.assert_called_once()

    def test_interrupted_summary_failure_restores_previous_content_or_first_run(self) -> None:
        job_id = "interrupted_summary"
        segments = [{"speaker": "A", "text": "예산을 논의했다."}]
        deferred = main._skipped_summary()
        existing = {"overview": "예산 합의", "actions": ["금요일 공유"]}
        for summary, reason, expected in (
            (deferred, "runtime_preparing", "not_started"),
            (deferred, "model_missing", "failed"),
            (main._failed_summary(main.failure_for_code("request_timeout")), "model_missing", "failed"),
            (existing, "model_missing", "completed"),
            ({"decisions": ["예산 확정"]}, "model_missing", "completed"),
            ({"overview": "예산 미확정", "needs_check": ["예산 미확정"]}, "model_missing", "completed"),
            ({"overview": "이전 안내", "summary_completed_before_generation": False}, "model_missing", "failed"),
        ):
            with (
                self.subTest(summary=summary, reason=reason),
                tempfile.TemporaryDirectory() as tmp,
                patch.object(main, "_get_output_dir", return_value=tmp),
                patch.object(main, "load_config", return_value={}),
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_unavailable_model(reason)),
                patch("pipeline.summarize.summarize_meeting") as generate,
            ):
                before = copy.deepcopy(summary)
                before.setdefault("generation_status", {})["summary"] = "generating"
                path = Path(tmp) / f"{job_id}_result.json"
                path.write_text(json.dumps({"segments": segments, "summary": before}), encoding="utf-8")
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary")
                self.assertEqual(response.status_code, main.failure_for_code(reason).http_status, response.text)
                self.assertEqual(response.json()["detail"]["code"], reason)
                saved = json.loads(path.read_text(encoding="utf-8"))
                self.assertEqual(saved["summary"]["generation_status"]["summary"], expected)
                self.assertEqual(saved["summary"]["generation_error"], response.json()["detail"])
                for field in ("overview", "decisions", "actions", "needs_check"):
                    self.assertEqual(saved["summary"].get(field), before.get(field))
                self.assertNotIn("summary_completed_before_generation", saved["summary"])
                self.assertEqual(saved["segments"], segments)
                generate.assert_not_called()

    def test_interrupted_summary_retries_once_and_rejects_overlapping_post(self) -> None:
        job_id = "interrupted_summary_single_worker"
        endpoint = f"/api/outputs/{job_id}/generate-summary"
        segments = [{"speaker": "A", "text": "예산을 논의했다."}]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / f"{job_id}_result.json"
            path.write_text(json.dumps({
                "segments": segments,
                "summary": {"overview": "이전 요약", "generation_status": {"summary": "generating"}},
            }), encoding="utf-8")

            def generate(*_args, **_kwargs):
                before = path.read_bytes()
                running = json.loads(before)["summary"]
                self.assertTrue(running["summary_completed_before_generation"])
                self.assertEqual(running["generation_status"]["summary"], "generating")
                duplicate = self.client.post(endpoint)
                self.assertEqual(duplicate.status_code, 409, duplicate.text)
                self.assertEqual(duplicate.json()["detail"], "Summary is already being generated")
                self.assertEqual(path.read_bytes(), before)
                return {"overview": "새 요약"}

            with (
                patch.object(main, "_get_output_dir", return_value=tmp),
                patch.object(main, "load_config", return_value={}),
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model("fixture")),
                patch("pipeline.summarize.summarize_meeting", side_effect=generate) as summarize,
                patch.object(main, "_refresh_transcript_and_summary_exports", return_value=main._result_outputs(job_id)),
            ):
                response = self.client.post(endpoint)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["summary"], "새 요약")
            saved = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(saved["segments"], segments)
            self.assertEqual(saved["summary"]["generation_status"]["summary"], "completed")
            self.assertNotIn("summary_completed_before_generation", saved["summary"])
            self.assertNotIn((job_id, "summary"), main.ACTIVE_GENERATIONS)
            summarize.assert_called_once()

    def test_generate_summary_preserves_existing_summary_when_summary_model_is_not_ready(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_summary_model_skip_preserve"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"speaker": "SPEAKER_00", "speaker_name": "화자00", "text": "Discuss budget."}],
                        "display_segments": [{"speaker": "SPEAKER_00", "speaker_name": "화자00", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "기존 요약",
                            "topic_sections": [{"topic": "예산", "summary": "기존 주제 정리"}],
                            "speaker_context_summaries": [{"speaker": "SPEAKER_00", "summary": "기존 참석자 정리"}],
                            "participant_summaries": [{"participant": "화자00", "summary": "기존 참석자 정리"}],
                            "generation_status": {
                                "summary": "completed",
                                "topic_sections": "completed",
                                "speaker_context_summaries": "completed",
                            },
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            with (
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_unavailable_model()),
                patch("pipeline.summarize.summarize_meeting") as summarize_mock,
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary")

            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual(response.json()["detail"]["code"], "model_missing")
            self.assertEqual(response.json()["detail"]["user_action"], "open_settings")
            summarize_mock.assert_not_called()
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            self.assertEqual(result_data["summary"]["overview"], "기존 요약")
            self.assertEqual(result_data["summary"]["topic_sections"][0]["summary"], "기존 주제 정리")
            self.assertEqual(result_data["summary"]["generation_status"]["summary"], "completed")
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_generate_summary_returns_structured_timeout_and_preserves_existing_result(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_summary_timeout_preserve"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")
        failure = main.failure_for_code("request_timeout")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"speaker": "SPEAKER_00", "text": "Discuss budget."}],
                        "display_segments": [{"speaker": "SPEAKER_00", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "기존 요약",
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            with (
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()),
                patch(
                    "pipeline.summarize.summarize_meeting",
                    return_value={
                        "overview": failure.user_message,
                        "generation_status": {"summary": "failed"},
                        "generation_error_detail": failure.code,
                        "generation_error": failure.as_detail("summary"),
                    },
                ),
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary")

            self.assertEqual(response.status_code, 504, response.text)
            self.assertEqual(response.json()["detail"]["code"], "request_timeout")
            self.assertTrue(response.json()["detail"]["retryable"])
            self.assertEqual(response.json()["detail"]["user_action"], "retry")
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            self.assertEqual(result_data["summary"]["overview"], "기존 요약")
            self.assertEqual(result_data["summary"]["generation_status"]["summary"], "completed")
            self.assertEqual(result_data["summary"]["generation_error_detail"], "request_timeout")
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_sync_preserves_announced_heading_until_manual_rename_or_source_edit(self):
        output_dir = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(main, "_get_output_dir", return_value=output_dir))
        self.enterContext(patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}))
        job = "unit-title-sync"
        path = os.path.join(output_dir, f"{job}_result.json")
        original = {"meeting_title": "recording", "source_file": "recording.wav",
                    "segments": [{"speaker": "A", "text": "이번 분기 설계 회의를 시작합니다."}],
                    "summary": {"title": "분기 설계 회의", "overview": "설계 회의"}}
        for title, replacement, expected in [
            ("recording", None, "분기 설계 회의"),
            ("수동 변경", None, "수동 변경"),
            ("recording", [{"speaker": "A", "text": "자료를 확인합니다."}], "recording"),
        ]:
            with self.subTest(title=title, replacement=replacement):
                main._save_job_result(job, original)
                payload = {"title": title, "sourceFile": "recording.wav"}
                if replacement:
                    payload["displaySegments"] = replacement
                response = self.client.post(f"/api/outputs/{job}/sync-record", json=payload)
                self.assertEqual(response.status_code, 200)
                with open(path, encoding="utf-8") as stream:
                    saved = json.load(stream)
                self.assertEqual(saved["summary"]["title"], expected)
                self.assertEqual(saved["meeting_title"], title)

    def test_sync_identifier_filename_keeps_generic_heading_until_manual_edit(self):
        stem = "00112233-4455-6677-8899-AABBCCDDEEFF"
        result = {"meeting_title": stem, "source_file": stem + ".wav",
                  "summary": {"title": "회의록", "overview": "검토"}}
        synced = main._apply_payload_transcript_override(result, {"title": stem})
        self.assertEqual(synced["summary"]["title"], "회의록")
        self.assertEqual(synced["meeting_title"], stem)
        synced["summary"]["title"] = "제품 점검 회의"
        synced["segments"] = [{"speaker": "A", "text": "제품 점검 회의를 시작합니다."}]
        synced = main._apply_payload_transcript_override(synced, {"title": stem})
        self.assertEqual(synced["summary"]["title"], "제품 점검 회의")
        synced = main._apply_payload_transcript_override(synced, {
            "title": stem, "displaySegments": [{"speaker": "A", "text": "점검을 시작합니다."}],
        })
        self.assertEqual(synced["summary"]["title"], "회의록")
        renamed = main._apply_payload_transcript_override(synced, {"title": "내 회의"})
        self.assertEqual(renamed["summary"]["title"], "내 회의")

    def test_sync_record_clears_speaker_labels_and_reverts_display_segments(self) -> None:
        output_dir = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(main, "_get_output_dir", return_value=output_dir))
        job_id = "unit_sync_record_clear_labels"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "김철수", "text": "원본 조각"}],
                        "display_segments": [{"start": 0.0, "end": 8.0, "speaker": "화자000", "speaker_name": "김철수", "text": "이전 수정본"}],
                        "speaker_labels": {"화자000": "김철수"},
                        "summary": {
                            "overview": "기존 요약",
                            "speaker_context_summaries": [
                                {
                                    "speaker": "화자000",
                                    "display_name": "김철수",
                                    "summary": "이전 참석자 정리",
                                    "key_points": ["이전 발언"],
                                    "actions": [],
                                }
                            ],
                            "participant_summaries": [{"participant": "김철수", "summary": "이전 참석자 정리"}],
                            "generation_status": {},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            payload = {
                "id": job_id,
                "jobId": job_id,
                "title": "새 회의 제목",
                "date": "2026-05-13 10:00",
                "participants": "새 참석자",
                "segments": [{"start": "00:00:00", "end": "00:00:05", "speaker": "화자000", "text": "원본 조각"}],
                "displaySegments": [{"start": "00:00:00", "end": "00:00:05", "speaker": "화자000", "text": "기본 표시본"}],
                "editedDisplaySegments": [],
                "speakerLabels": {},
                "speaker_labels": {"화자000": "김철수"},
            }

            response = self.client.post(f"/api/outputs/{job_id}/sync-record", json=payload)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertIsNone(response.json()["export_error"])
            for suffix in ("transcript.txt", "report.md", "report.docx", "report.hwpx"):
                self.assertGreater((Path(output_dir) / f"{job_id}_{suffix}").stat().st_size, 0)
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)

            self.assertEqual(result_data["speaker_labels"], {})
            self.assertEqual(result_data["segments"][0]["speaker_name"], "참석자01")
            self.assertEqual(result_data["display_segments"][0]["speaker_name"], "참석자01")
            self.assertEqual(result_data["display_segments"][0]["text"], "기본 표시본")
            self.assertEqual(result_data["summary"]["title"], "새 회의 제목")
            self.assertEqual(result_data["participants"], "새 참석자")
            self.assertEqual(result_data["created_at"], "2026-05-13 10:00")
            self.assertEqual(result_data["summary"]["speaker_context_summaries"][0]["display_name"], "참석자01")
            self.assertEqual(result_data["summary"]["participant_summaries"][0]["participant"], "참석자01")
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_common_minutes_legacy_rebuild_and_report_fingerprint(self) -> None:
        payload = {"summary": "계획 검토", "participants": "김하늘",
                   "segments": [{"start": "00:00:00", "end": "00:00:04", "text": "검사를 연기하기로 했습니다."}]}
        with tempfile.TemporaryDirectory() as root, patch.object(main, "_get_output_dir", return_value=root):
            def rebuild(data):
                return main._load_or_rebuild_job_result("unit_legacy_minutes", data, persist_rebuilt=False)[0]
            record = rebuild(payload)
            self.assertNotIn("decisions", record["summary"])
            self.assertNotIn("actions", record["summary"])
            cleared = rebuild({**payload, "actions": [], "decisions": []})
            self.assertEqual(cleared["summary"]["decisions"], [])
            fingerprint = main._report_generation_fingerprint(record, record["segments"])
            for changed in (cleared, rebuild({**payload, "participants": "다른 참석자"})):
                self.assertNotEqual(fingerprint, main._report_generation_fingerprint(changed, changed["segments"]))

    def test_common_minutes_report_rebuild_sync_export_and_stale_edit(self) -> None:
        job_id = "unit_common_minutes"
        path = f"/api/outputs/{job_id}"
        payload = {
            "jobId": job_id, "title": "장비 회의", "summary": "현장 점검 계획",
            "segments": [{"start": "00:00:01", "end": "00:00:04", "speaker": "참석자01",
                          "text": "김하늘 씨는 금요일까지 안내문을 작성해 주세요."}],
            "topicSections": [{"topic": "현장 안내", "summary": "공사장 안내문을 준비합니다."}],
            "generationStatus": {"summary": "completed", "topicSections": "completed"},
            "actions": [], "decisions": [], "speakerLabels": {},
            "selectedReportTemplateId": "standard-minutes",
            "reportTemplate": {"id": "standard-minutes", "name": "기본 보고서", "builtIn": True,
                               "tone": "report", "detailLevel": "standard",
                               "sections": ["보고 개요", "주요 논의", "결정사항", "후속 조치", "확인 필요"]},
        }
        with tempfile.TemporaryDirectory() as root, \
                patch.object(main, "_get_output_dir", return_value=root), \
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()), \
                patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}), \
                patch("pipeline.summarize._generate_json_once", side_effect=AssertionError("unexpected model")):
            response = self.client.post(path + "/generate-report", json=payload)
            self.assertEqual(response.status_code, 200, response.text)
            report = response.json()["meeting_report"]
            self.assertIn("금요일까지", report["content"])
            self.assertNotIn("결정사항", report["content"])
            payload["meetingReport"] = report
            with patch.object(main, "_refresh_summary_exports", return_value={}):
                synced = self.client.post(path + "/sync-record", json=payload)
            self.assertEqual(synced.status_code, 200, synced.text)
            saved = Path(root, f"{job_id}_result.json")
            self.assertEqual(json.loads(saved.read_text(encoding="utf-8"))["meeting_report"]["sections"],
                             report["sections"])
            download = self.client.post("/api/export-record/txt", json={**payload, "exportScope": "report"})
            self.assertEqual(download.status_code, 200, download.text)
            self.assertIn("금요일까지", download.content.decode("utf-8-sig"))
            snapshot = saved.read_bytes()
            for key in ("summaryOutdated", "topic_sections_outdated", "speakerContextOutdated"):
                response = self.client.post(path + "/generate-report",
                                            json={**payload, "transcriptEditMeta": {key: True}})
                self.assertEqual(response.status_code, 409, response.text)
                self.assertEqual(saved.read_bytes(), snapshot)

    def test_sync_record_updates_speaker_summary_labels(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_sync_record_summary_labels"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "이전 이름", "text": "원본 조각"}],
                        "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "이전 이름", "text": "원본 조각"}],
                        "speaker_labels": {"화자000": "이전 이름"},
                        "summary": {
                            "overview": "기존 요약",
                            "speaker_context_summaries": [
                                {
                                    "speaker": "화자000",
                                    "display_name": "이전 이름",
                                    "summary": "참석자 발언 정리",
                                    "key_points": ["예산을 언급함"],
                                    "actions": [],
                                }
                            ],
                            "participant_summaries": [{"participant": "이전 이름", "summary": "참석자 발언 정리"}],
                            "generation_status": {"speaker_context_summaries": "completed"},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            payload = {
                "id": job_id,
                "jobId": job_id,
                "title": "새 회의 제목",
                "date": "2026-05-13 10:00",
                "participants": "새 참석자",
                "segments": [{"start": "00:00:00", "end": "00:00:05", "speaker": "화자000", "text": "원본 조각"}],
                "displaySegments": [{"start": "00:00:00", "end": "00:00:05", "speaker": "화자000", "text": "원본 조각"}],
                "editedDisplaySegments": [],
                "speakerLabels": {"화자000": "김철수"},
            }

            with patch.object(main, "_refresh_summary_exports", return_value=main._result_outputs(job_id)):
                response = self.client.post(f"/api/outputs/{job_id}/sync-record", json=payload)

            self.assertEqual(response.status_code, 200, response.text)
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)

            self.assertEqual(result_data["speaker_labels"], {"화자000": "김철수"})
            self.assertEqual(result_data["segments"][0]["speaker_name"], "김철수")
            self.assertEqual(result_data["display_segments"][0]["speaker_name"], "김철수")
            self.assertEqual(result_data["summary"]["speaker_context_summaries"][0]["display_name"], "김철수")
            self.assertEqual(result_data["summary"]["participant_summaries"][0]["participant"], "김철수")
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_generate_summary_keeps_newer_speaker_labels(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_summary_latest_labels"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "이전 이름", "text": "Discuss budget."}],
                        "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "이전 이름", "text": "Discuss budget."}],
                        "speaker_labels": {"화자000": "이전 이름"},
                        "summary": {"overview": "old overview", "generation_status": {"summary": "not_started"}},
                    },
                    f,
                    ensure_ascii=False,
                )

            def summarize_side_effect(*_args, **_kwargs):
                with open(output_path, "r", encoding="utf-8") as f:
                    concurrent_result = json.load(f)
                concurrent_result["speaker_labels"] = {"화자000": "최신 이름"}
                with open(output_path, "w", encoding="utf-8") as f:
                    json.dump(concurrent_result, f, ensure_ascii=False, indent=2)
                return {
                    "overview": "new overview",
                    "topics": ["new topic"],
                    "actions": [],
                    "decisions": [],
                    "needs_check": [],
                }

            payload = {
                "id": job_id,
                "jobId": job_id,
                "title": "테스트 회의",
                "date": "2026-05-13 10:00",
                "participants": "참석자",
                "speakerLabels": {"화자000": "이전 이름"},
                "displaySegments": [{"start": "00:00:00", "end": "00:00:05", "speaker": "화자000", "text": "Discuss budget."}],
            }

            with (
                patch("pipeline.summarize.summarize_meeting", side_effect=summarize_side_effect),
                patch.object(main, "_refresh_summary_exports", return_value=main._result_outputs(job_id)),
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()),
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary", json=payload)

            self.assertEqual(response.status_code, 200, response.text)
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)

            self.assertEqual(result_data["speaker_labels"], {"화자000": "최신 이름"})
            self.assertEqual(result_data["summary"]["overview"], "new overview")
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_manual_summary_report_uses_edits_and_keeps_removed_actions_empty(self):
        job = "unit-manual-report"
        endpoint = f"/api/outputs/{job}"
        payload = {
            "jobId": job, "title": "안내 회의", "summary": "사용자 개요",
            "segments": [{"speaker": "A", "text": "김하늘 씨는 금요일까지 안내문을 작성해 주세요."}],
            "topicSections": [{"topic": "안내", "summary": "공사장 안내를 논의했습니다."}],
            "transcriptEditMeta": {"summaryEdited": True},
            "generationStatus": {"summary": "completed", "topicSections": "completed"},
            "actions": [], "decisions": ["발언자 표기를 유지합니다."],
            "selectedReportTemplateId": "standard-minutes",
            "reportTemplate": {"id": "standard-minutes", "name": "기본 보고서", "builtIn": True,
                               "tone": "report", "detailLevel": "standard",
                               "sections": ["보고 개요", "주요 논의", "결정사항", "후속 조치", "확인 필요"]},
        }
        self.enterContext(patch.object(main, "_summary_model_readiness", return_value=_ready_model()))
        self.enterContext(patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}))
        self.enterContext(patch("pipeline.summarize._generate_json_once", side_effect=AssertionError("unexpected model")))
        saved = self.client.post(endpoint + "/sync-record", json=payload)
        self.assertEqual(saved.status_code, 200, saved.text)
        stale = self.client.post(endpoint + "/generate-report", json={**payload, "summary": "옛 개요"})
        self.assertEqual(stale.status_code, 409, stale.text)
        response = self.client.post(endpoint + "/generate-report", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        content = response.json()["meeting_report"]["content"]
        self.assertIn("사용자 개요", content)
        self.assertIn("발언자 표기를 유지합니다.", content)
        self.assertNotIn("금요일까지", content)

    def test_manual_summary_sync_and_concurrent_regeneration(self):
        job = "unit-manual-overview"
        endpoint = f"/api/outputs/{job}"
        os.makedirs(self.output_dir, exist_ok=True)
        main._save_job_result(job, {
            "segments": [{"speaker": "A", "text": "일정 검토"}],
            "summary": {"overview": "기존 요약", "actions": ["삭제할 일"],
                        "generation_status": {"summary": "completed", "meeting_report": "completed"}},
            "meeting_report": {"content": "예전 보고서"},
        })
        payload = {"summary": "발언자와 화자 구분을 검토합니다.", "actions": [], "decisions": ["안건을 검토합니다."],
                   "transcriptEditMeta": {"summaryEdited": True}}
        self.enterContext(patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}))
        self.assertEqual(self.client.post(endpoint + "/sync-record", json=payload).status_code, 200)
        result = main._load_job_result(job)
        self.assertEqual(result["summary"]["actions"], [])
        self.assertEqual(result["summary"]["overview"], payload["summary"])
        self.assertEqual(result["summary"]["generation_status"]["meeting_report"], "not_started")
        self.assertEqual(result["meeting_report"]["content"], "예전 보고서")
        self.assertEqual(self.client.post(endpoint + "/generate-summary", json={"summary": "옛 요약"}).status_code, 409)
        self.assertEqual(self.client.post(endpoint + "/generate-summary", json=payload).status_code, 409)
        self.assertEqual(self.client.post(endpoint + "/generate-summary").status_code, 409)
        self.assertEqual(result["transcript_edit_meta"]["aiSummary"]["summary"], "기존 요약")
        self.assertEqual(self.client.post(endpoint + "/generate-summary", json={**payload, "replaceEditedSummary": True}).status_code, 409)
        payload["preserveUserSummary"] = True

        def edit_during_generation(*args, **kwargs):
            self.assertEqual(self.client.post(endpoint + "/sync-record", json={**payload, "actions": ["새 작업"]}).status_code, 200)
            return {"overview": "늦은 응답", "decisions": [], "actions": []}

        self.enterContext(patch.object(main, "_summary_model_readiness", return_value=_ready_model()))
        with patch("pipeline.summarize.summarize_meeting", side_effect=edit_during_generation):
            response = self.client.post(endpoint + "/generate-summary", json=payload)
        self.assertEqual(response.status_code, 409, response.text)
        result = main._load_job_result(job)
        self.assertEqual(result["summary"]["overview"], payload["summary"])
        self.assertEqual(result["summary"]["actions"], ["새 작업"])
        self.assertEqual(result["summary"]["generation_status"]["summary"], "completed")
        with patch("pipeline.summarize.summarize_meeting", return_value={"overview": "새 응답", "decisions": [], "actions": []}):
            response = self.client.post(endpoint + "/generate-summary", json={**payload, "actions": ["새 작업"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["summary"], "새 응답")
        saved = main._load_job_result(job)
        self.assertTrue(main._summary_edited(saved))
        self.assertEqual(saved["summary"]["overview"], payload["summary"])
        self.assertEqual(saved["summary"]["actions"], ["새 작업"])
        ai = {"summary": "새 응답", "actions": [], "decisions": []}
        self.assertEqual(saved["transcript_edit_meta"]["aiSummary"], ai)
        stale = {**payload, "actions": ["새 작업"], "transcriptEditMeta": {
            "summaryEdited": True, "aiSummary": {**ai, "summary": "이전 창"}}}
        with patch("pipeline.summarize.summarize_meeting", return_value={
            "generation_status": {"summary": "failed"}, "overview": "",
        }):
            response = self.client.post(endpoint + "/generate-summary", json=stale)
        self.assertGreaterEqual(response.status_code, 400)
        self.assertEqual(main._load_job_result(job)["transcript_edit_meta"]["aiSummary"], ai)
        self.assertEqual(self.client.post(endpoint + "/sync-record", json=payload).status_code, 200)
        self.assertEqual(main._load_job_result(job)["transcript_edit_meta"]["aiSummary"], ai)
        with patch("pipeline.summarize.summarize_meeting", return_value={"overview": "최종", "decisions": [], "actions": ["AI 업무"]}):
            response = self.client.post(endpoint + "/generate-summary", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        final = main._load_job_result(job)
        self.assertEqual(final["transcript_edit_meta"]["aiSummary"]["actions"], ["AI 업무"])
        self.assertEqual(final["transcript_edit_meta"]["aiHistory"][0]["summary"], "새 응답")
        self.assertEqual(final["transcript_edit_meta"]["aiHistory"][1]["summary"], "기존 요약")
        self.assertEqual(final["summary"]["actions"], [])
        final["transcript_edit_meta"]["summaryOutdated"] = True
        main._save_job_result(job, final)
        second_edit = {**final["transcript_edit_meta"], "aiSummary": {
            **final["transcript_edit_meta"]["aiSummary"], "outdated": True}}
        self.assertEqual(self.client.post(endpoint + "/sync-record", json={
            **payload, "transcriptEditMeta": second_edit}).status_code, 200)
        self.assertTrue(main._load_job_result(job)["transcript_edit_meta"]["aiSummary"]["outdated"])

    def test_manual_summary_history_limit_and_stale_sync(self):
        job = "manual-history"
        endpoint = f"/api/outputs/{job}"
        os.makedirs(self.output_dir, exist_ok=True)
        main._save_job_result(job, {
            "segments": [{"speaker": "A", "text": "예산 검토"}],
            "summary": {"overview": "초안", "decisions": [], "actions": [], "generation_status": {"summary": "completed"}},
        })
        self.enterContext(patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}))
        self.enterContext(patch.object(main, "_summary_model_readiness", return_value=_ready_model()))
        for i in range(12):
            with patch("pipeline.summarize.summarize_meeting", return_value={
                "overview": f"AI {i}", "actions": [], "decisions": [],
            }):
                response = self.client.post(endpoint + "/generate-summary")
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([v["summary"] for v in response.json()["ai_history"]], [f"AI {i}" for i in range(10, 0, -1)])
        draft = {"summary": "검토본", "decisions": [], "actions": []}
        first = {**draft, "transcriptEditMeta": {"summaryEdited": True, "userSavedAt": "v1"}}
        second = {**draft, "summary": "확정본", "transcriptEditMeta": {
            "summaryEdited": True, "userSavedAt": "v2", "userHistory": [{**draft, "savedAt": "v1"}]}}
        for payload in (first, second):
            self.assertEqual(self.client.post(endpoint + "/sync-record", json=payload).status_code, 200)
        self.assertEqual(self.client.post(endpoint + "/sync-record", json=first).status_code, 409)
        saved = main._load_job_result(job)
        self.assertEqual(saved["summary"]["overview"], "확정본")
        self.assertEqual(saved["transcript_edit_meta"]["userHistory"][0]["summary"], "검토본")
        self.assertEqual(saved["transcript_edit_meta"]["aiSummary"]["summary"], "AI 11")
        offline = {**draft, "summary": "오프라인에서 복원", "transcriptEditMeta": {
            "summaryEdited": True, "userSavedAt": "v14", "syncedUserAt": "v2", "summaryOutdated": True,
            "userHistory": [{**draft, "savedAt": f"v{i}"} for i in range(13, 3, -1)]}}
        response = self.client.post(endpoint + "/sync-record", json=offline)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["user_saved_at"], "v14")
        meta = main._load_job_result(job)["transcript_edit_meta"]
        self.assertFalse(meta["aiSummary"].get("outdated"))
        self.assertFalse(any(item.get("outdated") for item in meta["aiHistory"]))
        self.assertEqual(meta["syncedUserAt"], "v14")

    def test_manual_summary_without_ai_or_after_failure(self):
        for state in ("not_started", "failed", "skipped"):
            job = "manual-" + state
            endpoint = f"/api/outputs/{job}"
            data = {"segments": [{"speaker": "A", "text": "일정 검토"}],
                    "summary": {"overview": "실패 안내", "generation_status": {"summary": state}}}
            os.makedirs(self.output_dir, exist_ok=True)
            main._save_job_result(job, data)
            payload = {"summary": "직접 작성", "decisions": [], "actions": ["검토"],
                       "transcriptEditMeta": {"summaryEdited": True}}
            with patch.object(main, "_refresh_transcript_and_summary_exports", return_value={}):
                self.assertEqual(self.client.post(endpoint + "/sync-record", json=payload).status_code, 200)
            result = main._load_job_result(job)
            self.assertNotIn("aiSummary", result["transcript_edit_meta"])
            self.assertEqual(result["summary"]["overview"], "직접 작성")
            self.assertEqual(result["summary"]["generation_status"]["summary"], "completed")

    def test_generate_summary_rejects_meeting_purpose_change(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_summary_purpose_stale"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "created_at": "2026-05-13 10:00",
                        "meeting_purpose": "기존 목적",
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "summary": {
                            "title": "테스트 회의",
                            "overview": "old overview",
                            "generation_status": {"summary": "not_started"},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            def summarize_side_effect(*_args, **_kwargs):
                with open(output_path, "r", encoding="utf-8") as f:
                    concurrent_result = json.load(f)
                concurrent_result["meeting_purpose"] = "변경된 목적"
                with open(output_path, "w", encoding="utf-8") as f:
                    json.dump(concurrent_result, f, ensure_ascii=False, indent=2)
                return {
                    "overview": "new overview",
                    "topics": [],
                    "actions": [],
                    "decisions": [],
                    "needs_check": [],
                }

            with (
                patch("pipeline.summarize.summarize_meeting", side_effect=summarize_side_effect),
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()),
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary")

            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual(response.json()["detail"], main.DETAIL_SUMMARY_INPUT_CHANGED)
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            self.assertEqual(result_data["summary"]["overview"], "old overview")
            self.assertEqual(result_data["summary"]["generation_status"]["summary"], "not_started")
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_generate_summary_ignores_failure_after_transcript_edit(self) -> None:
        job_id = "failed_summary_older_input"
        segments = [{"speaker": "A", "text": "수정 전 발언"}]
        with tempfile.TemporaryDirectory() as tmp, patch.object(main, "_get_output_dir", return_value=tmp):
            path = Path(tmp) / f"{job_id}_result.json"
            path.write_text(json.dumps({
                "segments": segments,
                "summary": {"overview": "기존 요약", "generation_status": {"summary": "completed"}},
            }), encoding="utf-8")

            def edit_then_fail(*_args, **_kwargs):
                current = json.loads(path.read_text(encoding="utf-8"))
                current["segments"][0]["text"] = "수정 후 발언"
                path.write_text(json.dumps(current), encoding="utf-8")
                raise RuntimeError("model stopped")

            with (
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model("test")),
                patch("pipeline.summarize.summarize_meeting", side_effect=edit_then_fail),
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-summary")
            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual(response.json()["detail"], main.DETAIL_SUMMARY_INPUT_CHANGED)
            saved = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(saved["segments"][0]["text"], "수정 후 발언")
            self.assertEqual(saved["summary"]["overview"], "기존 요약")
            self.assertEqual(saved["summary"]["generation_status"]["summary"], "not_started")
            self.assertNotIn("generation_error", saved["summary"])

    def test_generate_summary_does_not_persist_rebuilt_result_when_generation_fails(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_summary_rebuild_failure"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        payload = {
            "id": job_id,
            "jobId": job_id,
            "title": "테스트 회의",
            "date": "2026-05-13 10:00",
            "participants": "참석자",
            "displaySegments": [{"start": "00:00:00", "end": "00:00:05", "speaker": "화자000", "text": "Discuss budget."}],
        }

        with (
            patch("pipeline.summarize.summarize_meeting", side_effect=RuntimeError("boom")),
            patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()),
        ):
            response = self.client.post(f"/api/outputs/{job_id}/generate-summary", json=payload)

        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.json()["detail"]["code"], "generation_internal_error")
        self.assertTrue(response.json()["detail"]["retryable"])
        self.assertFalse(os.path.exists(output_path))

    def test_generate_topic_sections_rejects_stale_input_change(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_topic_sections_stale"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "old overview",
                            "topics": ["old topic"],
                            "generation_status": {"topic_sections": "not_started"},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            def side_effect(*_args, **_kwargs):
                with open(output_path, "r", encoding="utf-8") as f:
                    concurrent_result = json.load(f)
                concurrent_result["summary"]["overview"] = "newer overview"
                with open(output_path, "w", encoding="utf-8") as f:
                    json.dump(concurrent_result, f, ensure_ascii=False, indent=2)
                return [
                    {"topic": "예산", "summary": "예산 논의"},
                    {"topic": "일정", "summary": "일정 논의"},
                ]

            with patch("pipeline.summarize.generate_topic_sections", side_effect=side_effect):
                response = self.client.post(f"/api/outputs/{job_id}/generate-topic-sections")

            self.assertEqual(response.status_code, 409, response.text)
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            self.assertEqual(result_data["summary"]["generation_status"]["topic_sections"], "not_started")
            self.assertEqual(result_data["summary"].get("topic_sections", []), [])
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_generate_topic_sections_rejects_single_broad_topic(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_topic_sections_single_topic"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "old overview",
                            "topics": ["old topic"],
                            "generation_status": {"summary": "completed", "topic_sections": "not_started"},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            with patch(
                "pipeline.summarize.generate_topic_sections",
                return_value=[{"topic": "핵심 주제", "summary": "전체 대화 요약", "evidence": [], "actions": []}],
            ):
                response = self.client.post(f"/api/outputs/{job_id}/generate-topic-sections")

            self.assertEqual(response.status_code, 502, response.text)
            self.assertEqual(response.json()["detail"], main.DETAIL_TOPIC_EMPTY_RESULT)
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            self.assertEqual(result_data["summary"]["generation_status"]["topic_sections"], "failed")
            self.assertEqual(result_data["summary"]["generation_error_detail"], main.DETAIL_TOPIC_EMPTY_RESULT)
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_generate_single_topic_section_completes_topic_sections(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_single_topic_section"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "old overview",
                            "topics": [],
                            "generation_status": {"summary": "completed", "topic_sections": "not_started"},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            with (
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()),
                patch(
                    "pipeline.summarize.generate_topic_section_for_title",
                    return_value={"topic": "예산", "summary": "예산 논의", "evidence": [], "actions": []},
                ),
            ):
                response = self.client.post(
                    f"/api/outputs/{job_id}/generate-topic-section",
                    json={"topicTitle": "예산"},
                )

            self.assertEqual(response.status_code, 200, response.text)
            payload = response.json()
            self.assertEqual(payload["generation_status"]["topic_sections"], "completed")
            self.assertEqual(len(payload["topic_sections"]), 1)
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)

    def test_generate_single_topic_section_failure_preserves_completed_topic_sections(self) -> None:
        output_dir = self.output_dir
        os.makedirs(output_dir, exist_ok=True)
        job_id = "unit_generate_single_topic_section_failure_preserve"
        output_path = os.path.join(output_dir, f"{job_id}_result.json")

        try:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "display_segments": [{"start": 0.0, "end": 5.0, "speaker": "화자000", "speaker_name": "화자000", "text": "Discuss budget."}],
                        "summary": {
                            "overview": "old overview",
                            "topics": ["예산", "일정"],
                            "topic_sections": [
                                {"topic": "예산", "summary": "예산 논의"},
                                {"topic": "일정", "summary": "일정 논의"},
                            ],
                            "generation_status": {"summary": "completed", "topic_sections": "completed"},
                        },
                    },
                    f,
                    ensure_ascii=False,
                )

            with (
                patch.object(main, "_summary_model_readiness", autospec=True, return_value=_ready_model()),
                patch("pipeline.summarize.generate_topic_section_for_title", return_value={}),
            ):
                response = self.client.post(
                    f"/api/outputs/{job_id}/generate-topic-section",
                    json={"topicTitle": "추가 검토"},
                )

            self.assertEqual(response.status_code, 502, response.text)
            with open(output_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            self.assertEqual(result_data["summary"]["generation_status"]["topic_sections"], "completed")
            self.assertEqual(len(result_data["summary"]["topic_sections"]), 2)
            self.assertNotIn("generation_error_detail", result_data["summary"])
        finally:
            if os.path.exists(output_path):
                os.remove(output_path)


if __name__ == "__main__":
    unittest.main()
