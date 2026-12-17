import unittest
from unittest.mock import patch

from tests import run_model_review as review


class ModelReviewTest(unittest.TestCase):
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

    def test_adaptive_split_preserves_order_and_limits(self):
        lines = ["A: " + str(i) for i in range(20)]
        lines[10] += "다음 업무 " * 14
        def summarize(*args, **kwargs):
            units = review.summary_evidence.evidence_units(["\n".join(lines)], 128)
            self.assertEqual("\n".join(units).splitlines(), lines)
            self.assertEqual([len(u.splitlines()) for u in units], [10, 10])
            return {}
        with patch.object(review.fixtures.summarize, "summarize_meeting", side_effect=summarize), patch.object(
                review, "generate", return_value={"model": "test", "done": True, "done_reason": "stop",
                                                "response": '{"boundary":"change"}'}):
            self.assertEqual(review.run("test", [], True)["boundaries"], [[1, 12, 10, "change"]])
        for done, value in [(False, "same"), (True, "invalid")]:
            with patch.object(review.fixtures.summarize, "summarize_meeting", side_effect=summarize), patch.object(
                    review, "generate", return_value={"model": "test", "done": done, "done_reason": "stop",
                                                     "response": '{"boundary":"' + value + '"}'}):
                with self.assertRaises(ValueError):
                    review.run("test", [], True)
