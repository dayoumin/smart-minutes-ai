from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from pipeline.audio_preprocess import convert_to_wav  # noqa: E402


def verify_media(ffmpeg: Path, expected_version: str) -> None:
    version_output = subprocess.check_output([str(ffmpeg), "-version"], text=True, timeout=15)
    version_line = version_output.splitlines()[0]
    version_prefix = f"ffmpeg version {expected_version}"
    if version_line != version_prefix and not version_line.startswith((version_prefix + "-", version_prefix + " ")):
        raise RuntimeError(f"Expected FFmpeg {expected_version}, got {version_line}")
    print(version_line)

    codecs = {
        "mp4": ["-f", "lavfi", "-i", "color=black:s=64x64:r=10", "-c:v", "libx264", "-c:a", "aac"],
        "mp3": ["-c:a", "libmp3lame"],
        "wav": ["-c:a", "pcm_s16le"],
    }
    with tempfile.TemporaryDirectory(prefix="engine-media-smoke-") as temp_dir:
        directory = Path(temp_dir)
        for suffix, codec_args in codecs.items():
            source = directory / f"input.{suffix}"
            output = directory / f"from-{suffix}.wav"
            subprocess.run(
                [
                    str(ffmpeg), "-hide_banner", "-loglevel", "error", "-nostdin",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
                    *codec_args, "-t", "1", "-ac", "2", str(source),
                ],
                check=True,
                timeout=30,
            )
            convert_to_wav(str(source), str(output), str(ffmpeg), {"enabled": False})
            with wave.open(str(output), "rb") as audio:
                channels, sample_width, rate, frames, compression, _ = audio.getparams()
                if (channels, sample_width, rate, compression) != (1, 2, 16000, "NONE"):
                    raise RuntimeError(f"{suffix.upper()}: expected 16 kHz mono 16-bit PCM WAV")
                samples = audio.readframes(frames)
                if not 15_500 <= frames <= 16_500 or len(samples) != frames * sample_width or not any(samples):
                    raise RuntimeError(f"{suffix.upper()}: expected one second of non-silent audio, got {frames} samples")
            print(f"{suffix.upper()} -> 16 kHz mono PCM WAV: {frames} samples")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Check the bundled Windows FFmpeg against synthetic media")
    parser.add_argument("ffmpeg", type=Path)
    parser.add_argument("expected_version")
    arguments = parser.parse_args()
    verify_media(arguments.ffmpeg.resolve(strict=True), arguments.expected_version)
