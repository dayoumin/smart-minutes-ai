"""Exercise the exact bundled model on synthetic speech in the GitHub build."""
from __future__ import annotations

import argparse
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from pipeline.audio_preprocess import convert_to_wav
from pipeline.diarize import diarize_audio


def verify(model: Path, source: Path, ffmpeg: Path) -> None:
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["PYANNOTE_METRICS_ENABLED"] = "0"
    with tempfile.TemporaryDirectory(prefix="engine-diarization-smoke-") as directory:
        wav = Path(directory) / "sample.wav"
        convert_to_wav(str(source), str(wav), str(ffmpeg), {"enabled": False})
        segments = diarize_audio(str(wav), str(model.resolve(strict=True)))
        if not segments or not all(segment["speaker"] and 0 <= segment["start"] < segment["end"] for segment in segments):
            raise RuntimeError("The bundled speaker diarization model did not identify speech in the synthetic sample")
        print(f"Bundled speaker diarization recognized {len(segments)} segment(s) offline.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("model", type=Path)
    parser.add_argument("sample", type=Path)
    parser.add_argument("ffmpeg", type=Path)
    arguments = parser.parse_args()
    verify(arguments.model, arguments.sample, arguments.ffmpeg)
