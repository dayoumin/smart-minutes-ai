import json
import re
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import model_manager


class DiarizationModelPathTest(unittest.TestCase):
    def test_speech_models_on_screen_match_the_engine(self):
        # The screen keeps names, descriptions and sizes in one list; the engine owns the downloads.
        import main
        source = (Path(__file__).resolve().parents[1] / "desktop-app/src/writerSpeechChoices.ts").read_text(encoding="utf-8")
        shown = dict(re.findall(r"engineKey: '([^']+)'.*?size: '([^']+)'", source))
        engine = {spec.key: f"{main.MODEL_DOWNLOAD_EXPECTED_BYTES[spec.key] / 1e9:.1f} GB"
                  for spec in model_manager.MODEL_SPECS if spec.key.startswith("stt_")}
        self.assertEqual(shown, engine)

    def test_portable_speech_requirements_match_runtime(self):
        layout_path = Path(__file__).resolve().parents[1] / "scripts" / "portable_model_layout.json"
        layout = json.loads(layout_path.read_text(encoding="utf-8"))
        speech = {model["key"]: model for model in layout["models"] + layout["fullBuildModels"]
                  if model["role"] in {"default_stt", "alternative_stt"}}
        self.assertEqual(set(speech), {"stt_faster_whisper", model_manager.NANO_STT_KEY})
        for key, model in speech.items():
            with self.subTest(key=key):
                spec = model_manager.get_model_spec(key)
                self.assertEqual(model["portableDir"], Path(spec.local_dir).name)
                self.assertCountEqual(model["requiredMarkers"], spec.marker_files)
                self.assertEqual(model["minimumBytes"], model_manager.MODEL_MARKER_MIN_BYTES[key])
                with tempfile.TemporaryDirectory() as root:
                    for marker in spec.marker_files:
                        file = Path(root, marker)
                        file.parent.mkdir(exist_ok=True, parents=True)
                        file.write_bytes(b"x")
                    self.assertFalse(model_manager.path_has_model_payload(root, spec))

    def test_portable_nano_files_match_runtime(self):
        layout_path = Path(__file__).resolve().parents[1] / "scripts" / "portable_model_layout.json"
        layout = json.loads(layout_path.read_text(encoding="utf-8"))
        nano = next(item for item in layout["fullBuildModels"] if item["key"] == model_manager.NANO_STT_KEY)
        spec = model_manager.get_model_spec(nano["key"])
        ci = (layout_path.parent / "prepare_portable_ci_models.ps1").read_text(encoding="utf-8")
        block = ci.split(f"Repository = '{spec.repo_id}'", 1)[1].split("}", 1)[0]
        self.assertIn(f"Revision = '{model_manager.NANO_STT_REVISION}'", block)
        self.assertIn(f"Folder = '{nano['portableDir']}'", block)
        self.assertCountEqual(re.findall(r"'([^']+)' = '[a-f0-9]{64}'", block), spec.marker_files)

    def test_portable_layout_contains_every_diarization_runtime_marker(self):
        layout_path = Path(__file__).resolve().parents[1] / "scripts" / "portable_model_layout.json"
        layout = json.loads(layout_path.read_text(encoding="utf-8"))
        bundled = next(model for model in layout["models"] if model["key"] == "diarization")
        markers = model_manager.get_model_spec("diarization").marker_files
        self.assertIn("plda/xvec_transform.npz", markers)
        self.assertCountEqual(bundled["requiredMarkers"], markers)

    def test_web_bundle_is_fallback_for_user_and_configured_models(self):
        with tempfile.TemporaryDirectory() as work_dir:
            root = Path(work_dir)
            backend = root / "data" / "config"
            backend.mkdir(parents=True)
            bundle = root / "program" / "defaults" / "models" / "speaker-diarization-community-1"
            user_model = backend.parent / "models" / bundle.name
            custom = root / "custom"
            config = {"paths": {"diarization_model": str(custom)}}
            markers = model_manager.get_model_spec("diarization").marker_files

            def make_model(path):
                for name in markers:
                    marker = path / name
                    marker.parent.mkdir(parents=True, exist_ok=True)
                    marker.write_bytes(b"fixture")

            def assert_model(expected):
                self.assertEqual(model_manager.resolve_diarization_model_path(str(backend), config), str(expected) if expected else None)
                status = model_manager.get_model_status(str(backend), config, start_ollama=False)
                row = next(item for item in status["models"] if item["key"] == "diarization")
                self.assertEqual(row["installed"], expected is not None)
                if expected:
                    self.assertEqual(row["path"], str(expected))

            with patch.dict("os.environ", {"LMO_BUNDLED_DIARIZATION_MODEL_DIR": str(bundle)}), patch.object(model_manager, "_summary_model_status", return_value={"required": False}):
                assert_model(None)
                make_model(bundle)
                assert_model(bundle)
                (bundle / markers[0]).write_bytes(b"")
                assert_model(None)
                make_model(bundle)
                make_model(custom)
                assert_model(custom)
                make_model(user_model)
                assert_model(user_model)
                self.assertEqual((custom / markers[0]).read_bytes(), b"fixture")
                self.assertEqual((user_model / markers[0]).read_bytes(), b"fixture")

    def test_status_and_runner_resolve_the_bundled_or_configured_complete_model(self):
        with tempfile.TemporaryDirectory() as work_dir:
            portable = Path(work_dir) / "회사 회의록"
            backend = portable / "backend"
            backend.mkdir(parents=True)
            bundled = portable / "models" / "speaker-diarization-community-1"
            configured = portable / "이전 모델"
            config = {"paths": {"diarization_model": "../이전 모델/config.yaml"}}
            markers = model_manager.get_model_spec("diarization").marker_files

            def make_bundle(path, files):
                for name in files:
                    marker = path / name
                    marker.parent.mkdir(parents=True, exist_ok=True)
                    marker.write_bytes(b"marker")

            def assert_status(expected):
                self.assertEqual(model_manager.resolve_diarization_model_path(str(backend), config), expected)
                status = model_manager.get_model_status(str(backend), config, start_ollama=False)
                diarization = next(model for model in status["models"] if model["key"] == "diarization")
                self.assertEqual(diarization["installed"], expected is not None)
                self.assertEqual(diarization["path"], expected or str(bundled))

            with patch.object(model_manager, "_summary_model_status", return_value={"required": False}):
                make_bundle(bundled, [marker for marker in markers if marker != "plda/xvec_transform.npz"])
                assert_status(None)
                make_bundle(configured, markers)
                assert_status(str(configured))
                make_bundle(bundled, ["plda/xvec_transform.npz"])
                assert_status(str(bundled))


class OllamaModelListTest(unittest.TestCase):
    def test_reads_names_from_configured_runtime_without_starting_cli(self):
        payload = {"models": [{"name": "gemma4:e2b"}, {"name": "gemma4:e4b"},
                              {"name": "gemma4:e2b"}, None, {"name": 2}, {"name": " "}]}
        with (
            patch.object(model_manager, "ensure_ollama_server_running", return_value=True) as start,
            patch.object(model_manager, "get_ollama_base_url", return_value="http://127.0.0.1:12281"),
            patch.object(model_manager.urllib.request, "urlopen", return_value=BytesIO(json.dumps(payload).encode())) as request,
            patch("subprocess.Popen") as subprocess_start,
        ):
            self.assertEqual(model_manager.list_ollama_models(), ["gemma4:e2b", "gemma4:e4b"])
        start.assert_called_once_with(timeout_seconds=10)
        request.assert_called_once_with("http://127.0.0.1:12281/api/tags", timeout=5)
        subprocess_start.assert_not_called()

    def test_inventory_marks_models_that_run_on_another_computer(self):
        payload = {"models": [
            {"name": "gemma4:e2b"},
            {"name": "gpt-oss:120b-cloud", "remote_model": "gpt-oss:120b", "remote_host": "https://ollama.com:443"},
            {"name": "notes:latest", "remote_host": "https://ollama.com:443"},
            {"name": "glm-4.6:cloud"},
            {"name": "llama3.2:3b", "remote_host": ""},
        ]}
        with patch.object(model_manager.urllib.request, "urlopen", return_value=BytesIO(json.dumps(payload).encode())):
            inventory = model_manager.read_ollama_model_inventory(server_prepared=True)
        self.assertTrue(inventory.complete)
        self.assertEqual(inventory.models, ("gemma4:e2b", "gpt-oss:120b-cloud", "notes:latest", "glm-4.6:cloud", "llama3.2:3b"))
        self.assertEqual(inventory.remote_models, ("gpt-oss:120b-cloud", "notes:latest", "glm-4.6:cloud"))

    def test_passive_lookup_reads_running_server_without_starting_it(self):
        with (
            patch.object(model_manager, "probe_ollama_server", return_value=True),
            patch.object(model_manager, "ensure_ollama_server_running") as start,
            patch.object(model_manager.urllib.request, "urlopen", return_value=BytesIO(b'{"models":[{"name":"gemma4:e2b"}]}')),
        ):
            self.assertTrue(model_manager.ollama_model_exists("gemma4:e2b", start_server=False))
        start.assert_not_called()

    def test_unavailable_server_does_not_attempt_model_request(self):
        for passive in (False, True):
            with (
                self.subTest(passive=passive),
                patch.object(model_manager, "probe_ollama_server", return_value=False),
                patch.object(model_manager, "ensure_ollama_server_running", return_value=False),
                patch.object(model_manager.urllib.request, "urlopen") as request,
            ):
                self.assertEqual(model_manager.list_ollama_models(start_server=not passive), [])
                request.assert_not_called()

    def test_failed_or_malformed_response_returns_empty_list(self):
        for body in (b'not json', b'null', b'[]', b'{"models":null}', b'{"models":{}}', b'{}'):
            with (
                self.subTest(body=body),
                patch.object(model_manager, "ensure_ollama_server_running", return_value=True),
                patch.object(model_manager.urllib.request, "urlopen", return_value=BytesIO(body)),
            ):
                self.assertEqual(model_manager.list_ollama_models(), [])
        with (
            patch.object(model_manager, "ensure_ollama_server_running", return_value=True),
            patch.object(model_manager.urllib.request, "urlopen", side_effect=TimeoutError("busy")),
        ):
            self.assertEqual(model_manager.list_ollama_models(), [])

    def test_strict_inventory_distinguishes_empty_store_from_failed_lookup(self):
        for body, complete in (
            (b'{"models":[]}', True), (b'{}', False), (b'{"models":[{"name":3}]}', False),
        ):
            with (
                self.subTest(body=body),
                patch.object(model_manager.urllib.request, "urlopen", return_value=BytesIO(body)),
                patch.object(model_manager, "ensure_ollama_server_running") as start,
                patch.object(model_manager, "probe_ollama_server") as probe,
            ):
                inventory = model_manager.read_ollama_model_inventory(server_prepared=True)
            self.assertEqual(inventory.complete, complete)
            self.assertEqual(inventory.models, ())
            start.assert_not_called()
            probe.assert_not_called()

    def test_strict_inventory_http_and_timeout_failures_are_not_confirmed_absence(self):
        import urllib.error

        for error in (TimeoutError("busy"), urllib.error.HTTPError("http://local", 503, "busy", {}, None)):
            with (
                self.subTest(error=type(error).__name__),
                patch.object(model_manager.urllib.request, "urlopen", side_effect=error),
            ):
                inventory = model_manager.read_ollama_model_inventory(server_prepared=True)
            self.assertFalse(inventory.complete)
            self.assertEqual(inventory.models, ())


if __name__ == "__main__":
    unittest.main()
