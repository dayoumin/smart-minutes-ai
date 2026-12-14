"""Compare portable ZIPs before publishing. Never remove files from an archive."""
import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile


def inspect_zip(path, prefix, reviewed):
    root = prefix + "binaries/_internal/"
    libraries = {}
    groups = {}
    with ZipFile(path) as archive:
        commit = json.loads(archive.read(prefix + "release-manifest.json").decode("utf-8-sig"))["commit"]
        for item in archive.infolist():
            name = item.filename.replace("\\", "/")
            if not name.lower().endswith(".dll"):
                continue
            with archive.open(item) as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            libraries[name] = digest
            groups.setdefault(digest, []).append((name, item.compress_size))
    duplicates = [entries for entries in groups.values() if len(entries) > 1]
    extra = sum(size for entries in duplicates for _, size in sorted(entries)[1:])
    print(f"{path.name}  {path.stat().st_size:,} bytes  {len(duplicates)} duplicate DLL groups (~{extra:,} bytes)")
    for entries in duplicates:
        print("  ", " = ".join(name for name, _ in entries))
    for nested, digest in reviewed.items():
        if libraries.get(root + nested) == libraries.get(root + Path(nested).name) == digest.lower():
            raise ValueError(f"Reviewed duplicate still packaged: {nested}")
    return commit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("install", type=Path)
    parser.add_argument("update", type=Path, nargs="?")
    args = parser.parse_args()
    reviewed = json.loads(Path(__file__).with_name("handoff_dll_copies.json").read_text(encoding="utf-8-sig"))
    commit = inspect_zip(args.install, "lmo_audio/", reviewed)
    if args.update:
        if inspect_zip(args.update, "payload/", reviewed) != commit:
            raise ValueError("Install and update builds differ")
        if args.update.stat().st_size >= args.install.stat().st_size:
            print("Review size increase before uploading the update.")


if __name__ == "__main__":
    main()
