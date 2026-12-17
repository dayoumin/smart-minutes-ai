import unittest
from unittest.mock import Mock

from tests.prompt_review_experiment import review


class ReviewTest(unittest.TestCase):
    def setUp(self):
        self.spans = [{"id": f"s{i}", "quote": str(i)} for i in range(6)]

    def test_extract_before_comparison(self):
        item = {"id": "s5", "fact": "후속 업무"}
        model = Mock(side_effect=[{"facts": []}, {"facts": [item]}, {"0": "missing"}])
        self.assertEqual(review(self.spans, ["기존 요약"], model), [dict(item, status="missing")])
        self.assertNotIn("기존 요약", model.call_args_list[0].args[0])
        self.assertIn("기존 요약", model.call_args_list[-1].args[0])
        self.assertNotIn("status", item)

    def test_empty_and_invalid(self):
        self.assertEqual(review(self.spans, [], Mock(return_value={"facts": []})), [])
        with self.assertRaises(ValueError):
            review(self.spans, [], Mock(return_value={"facts": [{"id": "s5", "fact": "다른 구간"}]}))
        for bad in [{}, {"0": "unknown"}]:
            with self.assertRaises(ValueError):
                review(self.spans[:1], [], Mock(side_effect=[
                    {"facts": [{"id": "s0", "fact": "확인"}]}, bad]))

    def test_retry_saturated_groups_without_losing_tail(self):
        items = [{"id": f"s{i}", "fact": str(i)} for i in range(5)]
        model = Mock(side_effect=[
            {"facts": group} for group in (items[:3], items[:2], items[2:], items[2:3], items[3:])
        ] + [{str(i): "covered" if i < 3 else "missing" for i in range(5)}])
        result = review(self.spans[:5], [], model)
        self.assertEqual([v["id"] for v in result if v["status"] == "missing"], ["s3", "s4"])
