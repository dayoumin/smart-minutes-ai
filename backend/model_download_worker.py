"""A separately owned download process lets Stop close an in-flight request."""

import argparse
import base64
import hashlib
import os
import re
import stat
import traceback
from pathlib import Path


def discard_abandoned_snapshot_transfers(target: str, filenames: tuple[str, ...]) -> None:
    """Remove only process-specific downloads which HF cannot reuse."""
    from filelock import FileLock, Timeout

    cache = Path(os.path.abspath(target)) / ".cache" / "huggingface" / "download"
    for filename in filenames:
        model_file = Path(filename)
        directory = cache / model_file.parent
        if not all(_plain_path(path, stat.S_ISDIR) for path in (*reversed(directory.parents), directory)):
            continue
        # Hugging Face 2.6.0 names local partials from the hash of "<filename>.metadata"
        # and uses "<filename>.lock" for downloading and publishing that file.
        metadata_name = f"{model_file.name}.metadata"
        prefix = base64.urlsafe_b64encode(hashlib.sha1(metadata_name.encode()).digest()).decode()
        partials = [
            path for path in directory.glob(f"{prefix}.*.incomplete")
            if re.search(r"\.[0-9a-f]{8}\.incomplete$", path.name)
        ]
        if not partials:
            continue
        lock = directory / f"{model_file.name}.lock"
        if lock.is_symlink() or (lock.exists() and not _plain_path(lock, stat.S_ISREG)) or lock.with_suffix(".lock.soft").exists():
            continue
        try:
            with FileLock(lock, timeout=0):
                for path in partials:
                    if _plain_path(path, stat.S_ISREG):
                        path.unlink(missing_ok=True)
        except Timeout:
            continue


def _plain_path(path: Path, is_type) -> bool:
    try:
        entry = path.lstat()
    except FileNotFoundError:
        return False
    return is_type(entry.st_mode) and not getattr(entry, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--error-file")
    parser.add_argument("--revision")
    parser.add_argument("--allow", action="append")
    args = parser.parse_args(argv)
    try:
        from huggingface_hub import snapshot_download

        snapshot_download(repo_id=args.repo, local_dir=args.target, revision=args.revision, allow_patterns=args.allow)
    except Exception:
        # Windowed frozen Python must not send an unhandled exception to the
        # bootloader's modal error dialog. The parent owns this diagnostic file.
        if args.error_file:
            try:
                Path(args.error_file).write_text(traceback.format_exc(), encoding="utf-8")
            except OSError:
                pass
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
