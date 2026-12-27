"""Verify and stage only the pinned speaker-separation model files."""
import argparse
import hashlib
import json
import shutil
import stat
from pathlib import Path


def stage_model(source: Path, destination: Path | None, release: dict) -> None:
    files = release["files"]
    for relative, expected_hash in files.items():
        path = source / relative
        for candidate in (source, *path.relative_to(source).parents):
            directory = candidate if candidate == source else source / candidate
            if directory.is_symlink() or getattr(directory.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise ValueError(f"Model path is a reparse point: {directory}")
        if not path.is_file() or path.is_symlink() or getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError(f"Missing or unsafe diarization file: {relative}")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected_hash:
                raise ValueError(f"Diarization model hash mismatch: {relative}")

    if destination is None:
        return
    destination.mkdir(parents=True, exist_ok=False)
    for relative in files:
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / relative, target)
    (destination / "MODEL-SOURCE.txt").write_text(
        f"{release['attribution']}\nSource: https://huggingface.co/{release['repository']}/tree/{release['revision']}\n",
        encoding="utf-8",
    )
    stage_model(destination, None, release)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("--destination", type=Path)
    args = parser.parse_args()
    release = json.loads(Path(__file__).with_name("diarization_model_release.json").read_text(encoding="utf-8"))
    stage_model(args.source, args.destination, release)
