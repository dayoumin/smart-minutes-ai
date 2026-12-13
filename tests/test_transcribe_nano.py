import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, call

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from pipeline.transcribe_nano import _decode_with_alignment_retry, nano_segments


class NanoAlignmentTest(unittest.TestCase):
    def test_silence_and_valid_speech_do_not_change_decoding(self):
        for segments in ([], [{"text": "안녕하세요.", "start": 0, "end": 1}]):
            decode = Mock(return_value=segments)
            self.assertEqual(_decode_with_alignment_retry(decode), segments)
            decode.assert_called_once_with()

    def test_empty_alignment_retries_only_the_failed_chunk(self):
        recovered = nano_segments([
            {"text": "넘어가시죠.", "timestamp": (25.2, 25.84)},
            {"text": "다음입니다.", "timestamp": (26.32, 29.84)},
        ], 30)
        decode = Mock(side_effect=[None, recovered])
        self.assertEqual(_decode_with_alignment_retry(decode), [
            {"text": "넘어가시죠.", "start": 25.2, "end": 25.84},
            {"text": "다음입니다.", "start": 26.32, "end": 29.84},
        ])
        self.assertEqual(decode.call_args_list, [call(), call(no_repeat_ngram_size=5)])

    def test_failed_retry_does_not_silently_drop_speech(self):
        for retry in (None, []):
            decode = Mock(side_effect=[None, retry])
            with self.assertRaisesRegex(RuntimeError, "발화 시각"):
                _decode_with_alignment_retry(decode)
            self.assertEqual(decode.call_count, 2)

    def test_model_error_is_not_an_alignment_failure(self):
        decode = Mock(side_effect=RuntimeError("model unavailable"))
        with self.assertRaisesRegex(RuntimeError, "model unavailable"):
            _decode_with_alignment_retry(decode)
        decode.assert_called_once_with()
