import os
import errno
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))

from job_checkpoints import (
    CorruptCheckpointError,
    atomic_write_json,
    build_config_fingerprint,
    build_job_checkpoint_paths,
    ensure_job_checkpoint_dirs,
    hash_file_contents,
    load_json_checkpoint,
)


class JobCheckpointTest(unittest.TestCase):
    def test_process_exit_at_replace_keeps_last_committed_record(self) -> None:
        # os._exit skips Python cleanup, including atomic_write_json's finally.
        writer = """
import json, os, sys
from unittest.mock import patch
from job_checkpoints import atomic_write_json

replace = os.replace
def interrupt(source, target):
    if sys.argv[2] == 'after':
        replace(source, target)
    os._exit(37)

with patch('job_checkpoints.os.replace', interrupt):
    atomic_write_json(sys.argv[1], json.loads(sys.argv[3]))
"""
        reader = """
import json, sys
from job_checkpoints import load_json_checkpoint
print(json.dumps(load_json_checkpoint(sys.argv[1])))
"""
        for filename, field in (("meeting_result.json", "summary"), ("job_state.json", "stage")):
            for boundary in ("before", "after"):
                with self.subTest(filename=filename, boundary=boundary), tempfile.TemporaryDirectory() as root:
                    path = Path(root) / filename
                    previous = {"job_id": "meeting", field: "이전", "revision": 1}
                    edited = {"job_id": "meeting", field: "수정", "revision": 2}
                    atomic_write_json(str(path), previous)
                    command = [sys.executable, "-B", "-c"]
                    cwd = Path(__file__).resolve().parent
                    stopped = subprocess.run(
                        [*command, writer, str(path), boundary, json.dumps(edited)], cwd=cwd, timeout=15,
                    )
                    self.assertEqual(stopped.returncode, 37)
                    reopened = subprocess.check_output([*command, reader, str(path)], cwd=cwd, timeout=15)
                    self.assertEqual(json.loads(reopened), previous if boundary == "before" else edited)
                    # A stranded temporary file must not prevent the next save.
                    retry = {**edited, "revision": 3}
                    atomic_write_json(str(path), retry)
                    self.assertEqual(load_json_checkpoint(str(path)), retry)

    def test_build_job_checkpoint_paths_scopes_everything_under_job_dir(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            paths = build_job_checkpoint_paths(temp_dir, "job-123")

            self.assertTrue(paths.root_dir.startswith(os.path.abspath(temp_dir)))
            self.assertEqual(paths.state_path, os.path.join(paths.root_dir, "job_state.json"))
            self.assertEqual(paths.audio_dir, os.path.join(paths.root_dir, "audio"))
            self.assertEqual(paths.source_wav_path, os.path.join(paths.audio_dir, "source.wav"))
            self.assertEqual(paths.chunks_dir, os.path.join(paths.root_dir, "chunks"))
            self.assertEqual(paths.chunk_manifest_path, os.path.join(paths.chunks_dir, "manifest.json"))
            self.assertEqual(paths.stt_dir, os.path.join(paths.root_dir, "stt"))

    def test_ensure_job_checkpoint_dirs_creates_expected_directories(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            paths = build_job_checkpoint_paths(temp_dir, "job-123")
            ensure_job_checkpoint_dirs(paths)

            self.assertTrue(os.path.isdir(paths.root_dir))
            self.assertTrue(os.path.isdir(paths.audio_dir))
            self.assertTrue(os.path.isdir(paths.chunks_dir))
            self.assertTrue(os.path.isdir(paths.stt_dir))
            self.assertTrue(os.path.isdir(paths.diarization_dir))
            self.assertTrue(os.path.isdir(paths.transcript_dir))

    def test_atomic_write_json_replaces_target_payload(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            target = os.path.join(temp_dir, "job_state.json")
            atomic_write_json(target, {"stage": "stt", "completed_chunk_indices": [0, 1]})
            payload = load_json_checkpoint(target)

            self.assertEqual(payload, {"stage": "stt", "completed_chunk_indices": [0, 1]})
            self.assertFalse(os.path.exists(f"{target}.tmp"))

    def test_atomic_write_json_preserves_original_when_write_or_replace_fails(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            target = Path(temp_dir, "saved_result.json")
            atomic_write_json(str(target), {"title": "기존 회의록"})
            original = target.read_bytes()

            def partial_write(_payload, handle, **_options):
                handle.write('{"title":')
                raise OSError(errno.ENOSPC, "test disk full")

            failures = (
                patch("job_checkpoints.json.dump", side_effect=partial_write),
                patch("job_checkpoints.os.replace", side_effect=OSError(errno.ENOSPC, "test replace failure")),
            )
            for failure in failures:
                with failure, self.assertRaises(OSError):
                    atomic_write_json(str(target), {"title": "새 회의록"})
                self.assertEqual(target.read_bytes(), original)
                self.assertEqual(list(Path(temp_dir).iterdir()), [target])

    def test_load_json_checkpoint_raises_for_corrupt_payload(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            target = os.path.join(temp_dir, "job_state.json")
            with open(target, "w", encoding="utf-8") as handle:
                handle.write("{not-json")

            with self.assertRaises(CorruptCheckpointError):
                load_json_checkpoint(target)

    def test_hash_file_contents_is_stable_for_same_file(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            target = os.path.join(temp_dir, "sample.bin")
            with open(target, "wb") as handle:
                handle.write(b"smart-minutes-audio")

            first = hash_file_contents(target)
            second = hash_file_contents(target)

            self.assertEqual(first, second)

    def test_build_config_fingerprint_changes_with_config(self) -> None:
        first = build_config_fingerprint({"stt": {"device": "cpu"}, "processing": {"long_audio_chunk_seconds": 90}})
        second = build_config_fingerprint({"stt": {"device": "cpu"}, "processing": {"long_audio_chunk_seconds": 30}})

        self.assertNotEqual(first, second)


if __name__ == "__main__":
    unittest.main()
