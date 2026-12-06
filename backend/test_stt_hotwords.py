import unittest

from stt_hotwords import normalize_stt_hotwords

# Keep these cases in step with desktop-app/scripts/test-meeting-key-terms.mjs.
NORMALIZATION_CASES = [
    ("pasted zero-width space", "LMO​회의록", "LMO회의록"),
    ("soft hyphen and joiner", "diari­zation‍", "diarization"),
    ("byte order mark at start", "﻿바로록", "바로록"),
    ("invisible character between spaces", "a ​ b", "a b"),
    ("tabs, newlines and no-break spaces", " 회의\t\n요약 문서 ", "회의 요약 문서"),
    ("control characters", "a\u0007b\u001cc", "abc"),
]


class NormalizeSttHotwordsTest(unittest.TestCase):
    def test_matches_frontend_normalization(self) -> None:
        for name, raw, expected in NORMALIZATION_CASES:
            with self.subTest(name):
                self.assertEqual(normalize_stt_hotwords([raw]), [expected])

    def test_invisible_only_term_is_dropped(self) -> None:
        self.assertEqual(normalize_stt_hotwords(["​‌", "회의"]), ["회의"])

    def test_terms_differing_only_by_invisible_characters_are_merged(self) -> None:
        self.assertEqual(normalize_stt_hotwords(["회의록", "회의​록"]), ["회의록"])

    def test_private_use_character_is_reported_as_unsupported(self) -> None:
        with self.assertRaisesRegex(ValueError, "입력할 수 없는 문자"):
            normalize_stt_hotwords(["회의록"])

    def test_length_limit_is_forty_characters(self) -> None:
        self.assertEqual(normalize_stt_hotwords(["가" * 40]), ["가" * 40])
        with self.assertRaisesRegex(ValueError, "40자"):
            normalize_stt_hotwords(["가" * 41])

    def test_more_than_thirty_terms_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "30개"):
            normalize_stt_hotwords([f"용어{index}" for index in range(31)])


if __name__ == "__main__":
    unittest.main()
