import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.run_audio_performance_eval import prepare_output


class EvaluationOutputTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.base = self.root / "backend/temp/audio_performance_eval"
        self.report = self.base / "trial-1/results.json"

    def test_clean_reuses_only_its_own_run(self):
        relative = str(self.report.relative_to(self.root))
        self.assertEqual(prepare_output(self.root, relative, True, []), self.report)
        old = self.report.parent / "chunk.wav"
        old.touch()
        sibling = self.base / "comparison.json"
        sibling.touch()
        prepare_output(self.root, relative, True, [])
        self.assertFalse(old.exists())
        self.assertTrue(sibling.exists())

    def test_non_clean_output_and_unowned_run_are_preserved(self):
        for report in (self.root / "report.json", self.base / "latest.json", self.report):
            with self.subTest(report=report):
                prepare_output(self.root, str(report), False, []).touch()
                with self.assertRaises(ValueError):
                    prepare_output(self.root, str(report), True, [])
                self.assertTrue(report.exists())

    def test_rejects_other_reports_and_directory_escape(self):
        prepare_output(self.root, str(self.report), True, []).touch()
        for report in (self.report.with_name("other.json"), self.base / "../results.json",
                       self.base / "nested/sub/results.json", self.base / "trial-1/.. /results.json"):
            with self.subTest(report=report), self.assertRaises(ValueError):
                prepare_output(self.root, str(report), True, [])
        self.assertTrue(self.report.exists())

    def test_rejects_redirected_run_before_deletion(self):
        prepare_output(self.root, str(self.report), True, []).touch()
        with patch.object(Path, "resolve", return_value=self.root), self.assertRaises(ValueError):
            prepare_output(self.root, str(self.report), True, [])
        self.assertTrue(self.report.exists())

    def test_protects_inputs_and_manifest_even_outside_limited_sample(self):
        prepare_output(self.root, str(self.report), True, []).touch()
        for name in ("manifest.csv", "take.wav"):
            source = self.report.parent / name
            source.touch()
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "input file"):
                prepare_output(self.root, str(self.report), True, [self.base / "outside.wav", source])
            self.assertTrue(source.exists())

    def test_non_clean_run_cannot_mix_reports_in_a_dedicated_folder(self):
        prepare_output(self.root, str(self.report), True, []).touch()
        with self.assertRaises(ValueError):
            prepare_output(self.root, str(self.report.with_name("other.json")), False, [])
        self.assertTrue(self.report.exists())
