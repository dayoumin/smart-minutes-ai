import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests import run_model_review as review


class ModelReviewTest(unittest.TestCase):
    def test_structured_length_retries_only_the_truncated_unit_in_order(self):
        turns = [{"speaker": speaker, "text": text} for speaker, text in
                 zip("ABC", ["Budget review", "Equipment order", "Maintenance"])]
        sources = []

        def generate(base, body):
            prompt = json.loads(body)["prompt"]
            if "Notes:\n" in prompt:
                data = review.fixtures.grouping_plan(prompt)
            else:
                spans = json.loads(prompt.split(":\n")[-1])["spans"]
                sources.append([s["quote"] for s in spans])
                if len(sources) == 1:
                    return dict(done=True, model="test", done_reason="length", response="{}")
                data = review.fixtures.evidence_notes(sources[-1][0])
            return dict(done=True, model="test", done_reason="stop", response=json.dumps(data))

        with patch.object(review.fixtures.summarize, "MAX_DIRECT_SUMMARY_CHARS", 1), patch.object(
                review, "generate", side_effect=generate):
            result = review.run("test", turns, False)
        self.assertNotIn("generation_error", result["summary"])
        self.assertEqual(result["calls"][0]["invalid"], "incomplete")
        self.assertEqual(len(sources), 3)
        self.assertEqual(sources[0], sources[1] + sources[2])

    def test_transition_sample_exercises_real_split_path(self):
        def generate(base, body):
            prompt = json.loads(body)["prompt"]
            if "앞 대화" in prompt:
                self.assertIn("도서관", prompt)
                self.assertIn("체육관", prompt)
                data = {"boundary": "change"}
            elif "Notes:\n" in prompt:
                data = review.fixtures.grouping_plan(prompt)
            else:
                data = review.fixtures.evidence_notes("견적 검토")
            return dict(done=True, model="test", done_reason="stop", response=json.dumps(data))

        with patch.object(review, "generate", side_effect=generate):
            result = review.run("test", review.sample_segments("transition"), True)
        self.assertNotIn("generation_error", result["summary"])
        self.assertEqual(result["boundaries"], [[1, 11, 9, "change"]])

    def test_sample_review_records_same_input_without_live_calls(self):
        for sample in review.SAMPLES:
            with self.subTest(sample=sample), tempfile.TemporaryDirectory() as folder, patch(
                    "sys.argv", ["review", "--model", "test", "--sample", sample]), patch.object(
                    review, "identity", return_value={"model": "test"}), patch.object(
                    review, "private_run_directory", return_value=Path(folder)), patch.object(
                    review, "run", side_effect=lambda *a, **kw: dict(summary={}, calls=[{}], boundaries=[])) as run:
                review.main()
                segments = review.sample_segments(sample)
                digest = hashlib.sha256(json.dumps(segments, ensure_ascii=False).encode()).hexdigest()
                self.assertEqual([call.args for call in run.call_args_list],
                                 [("test", segments, False), ("test", segments, True)])
                for name in ("baseline", "candidate"):
                    data = json.loads((Path(folder) / f"{name}.json").read_bytes())
                    self.assertEqual((data["sample"], data["input_sha256"]), (sample, digest))

    def test_remote_and_missing_digest_blocked(self):
        for metadata in [{"remote_host": "external"}, {"remote_model": "other"}, {"digest": ""}]:
            with patch.object(review, "runtime_identity", return_value={
                "model": {"name": "test", "digest": "1" * 64, **metadata}
            }), self.assertRaises(ValueError):
                review.identity("test")

    def test_direct_does_not_request_boundary(self):
        def generate(base, payload):
            self.assertEqual(base, "http://127.0.0.1:11434")
            return {"model": "test", "done": True, "done_reason": "stop",
                    "response": '{"overview":"다음 회의에서 결정합니다."}'}
        with patch.object(review, "generate", side_effect=generate), patch.object(
                review.gateway, "ollama_host_is_local", return_value=True):
            result = review.run("test", [{"text": "다음 회의에서 결정합니다."}], True)
        self.assertEqual(result["boundaries"], [])
        self.assertEqual([c["kind"] for c in result["calls"]], ["summary"])

    def run_split(self, position, choice="change", done=True):
        lines = ["A: " + str(i) for i in range(20)]
        lines[position] += "다음 업무 " * 14
        source = "\n".join(lines)
        baseline = review.summary_evidence.evidence_units([source], 128)
        self.assertEqual([len(u.splitlines()) for u in baseline], [10, 10])

        def summarize(*args, **kwargs):
            units = review.summary_evidence.evidence_units([source], 128)
            self.assertEqual("\n".join(units).splitlines(), lines)
            return [len(u.splitlines()) for u in units]

        with patch.object(review.fixtures.summarize, "summarize_meeting", side_effect=summarize), patch.object(
                review, "generate", return_value={"model": "test", "done": done, "done_reason": "stop",
                                                "response": '{"boundary":"' + choice + '"}'}):
            return review.run("test", [], True)

    def test_adaptive_split_preserves_order_and_limits(self):
        for position in range(3, 18):
            for choice in ("change", "same"):
                with self.subTest(position=position, choice=choice):
                    result = self.run_split(position, choice)
                    ask = 8 <= position <= 12 and position != 10
                    sizes = [position, 20 - position] if ask and choice == "change" else [10, 10]
                    self.assertEqual(result["summary"], sizes)
                    self.assertEqual(result["boundaries"], [[1, 10, position, choice]] if ask else [])
                    self.assertEqual([c["kind"] for c in result["calls"]], ["boundary"] if ask else [])

    def test_adaptive_split_rejects_incomplete_or_invalid_response(self):
        for done, value in [(False, "same"), (True, "invalid")]:
            with self.assertRaisesRegex(ValueError, "Invalid boundary" if done else "incomplete"):
                self.run_split(9, value, done)
