"""Reuse the exact helpers from a checksum-verified NSIS installer; execute nothing."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import zlib

from PyInstaller.archive.readers import CArchiveReader

MAX_HELPER_BYTES = 64 * 1024 * 1024
HELPER_NAME = "barorok-installer-preflight.exe"
INSTALLER_DIR = Path(__file__).resolve().parents[1] / "installer"


def helper_options() -> set[str]:
    """Options that the current installer source passes to its helper."""
    calls = [line for path in INSTALLER_DIR.glob("*.ns?")
             for line in path.read_text(encoding="utf-8").splitlines()
             if "RunInstallerChild " in line and HELPER_NAME in line]
    return {option for line in calls for option in re.findall(r"--[a-z][a-z-]+", line)}


def _identity(value) -> tuple[int, str]:
    if (not isinstance(value, dict) or type(value.get("bytes")) is not int
            or not 0 <= value["bytes"] <= MAX_HELPER_BYTES
            or not re.fullmatch(r"[0-9a-f]{64}", str(value.get("sha256", "")))):
        raise ValueError("Reference installer helper record is invalid")
    return value["bytes"], value["sha256"]


def _wanted_files(metadata: dict) -> tuple[tuple[int, str], dict[str, tuple[int, str]]]:
    helper = metadata.get("helper")
    if not isinstance(helper, dict) or not isinstance(helper.get("setup"), list):
        raise ValueError("Reference installer is too old for this source, rebuild the normal installer first")
    setup = {}
    for item in helper["setup"]:
        path = str(item.get("path", "")) if isinstance(item, dict) else ""
        parts = PurePosixPath(path).parts
        if not parts or path != "/".join(parts) or ".." in parts or re.search(r'[\\:*?"<>|]', path) or path in setup:
            raise ValueError("Reference installer helper path is invalid")
        setup[path] = _identity(item)
    if HELPER_NAME not in setup:
        raise ValueError("Reference installer helper record has no program")
    return _identity(helper.get("installed")), setup


def _read_members(stream, wanted: set[tuple[int, str]]) -> dict[tuple[int, str], bytes]:
    """Read NSIS data blocks in order until every wanted file has been found."""
    found = {}
    largest = max(size for size, _ in wanted)
    while len(found) < len(wanted):
        raw_size = stream.read(4)
        if len(raw_size) != 4:
            break
        size = struct.unpack("<I", raw_size)[0]
        length = size & 0x7fffffff
        # Deflate adds only a few bytes to data that it cannot shrink.
        if length > largest + largest // 1000 + 1024:
            stream.seek(length, 1)
            continue
        packed = stream.read(length)
        if len(packed) != length:
            break
        if size & 0x80000000:
            reader = zlib.decompressobj(-15)
            data = reader.decompress(packed, largest + 1)
            if not reader.eof:
                continue  # Larger than any wanted file.
        else:
            data = packed
        key = (len(data), hashlib.sha256(data).hexdigest())
        if key in wanted:
            found[key] = data
    if len(found) < len(wanted):
        raise ValueError("Verified installer did not contain the expected helper")
    return found


def _check_program(path: Path, required: set[str]) -> None:
    archive = CArchiveReader(str(path))
    if not required.issubset(archive.toc):
        raise ValueError("NSIS member is not the installer preflight helper")
    program = archive.extract("web_local_engine_installer_preflight")
    missing = sorted(option for option in helper_options() if option.encode() not in program)
    if missing:
        raise ValueError("Reference installer helper is too old for this source, rebuild the "
                         f"normal installer first: {', '.join(missing)}")


def extract_helper(installer: Path, descriptor: Path, output: Path, setup_output: Path, engine_version: str) -> dict:
    metadata = json.loads(descriptor.read_text(encoding="utf-8-sig"))
    if (metadata.get("packageFormat") != "barorok-web-local-engine-installer-poc-v1"
            or metadata.get("engineVersion") != engine_version):
        raise ValueError("Reference installer format/version mismatch")
    identity = metadata["installer"]
    if (identity.get("file") != installer.name or type(identity.get("bytes")) is not int
            or not re.fullmatch(r"[0-9a-f]{64}", str(identity.get("sha256", "")))):
        raise ValueError("Reference installer descriptor is invalid")
    installed, setup = _wanted_files(metadata)
    with installer.open("rb") as stream:
        if installer.stat().st_size != identity["bytes"]:
            raise ValueError("Reference installer size mismatch")
        if hashlib.file_digest(stream, "sha256").hexdigest() != identity["sha256"]:
            raise ValueError("Reference installer SHA256 mismatch")
        stream.seek(0)
        header = stream.read(100000)
        signature = header.index(bytes.fromhex("efbeadde") + b"NullsoftInst")
        stream.seek(signature - 4 + 28)
        found = _read_members(stream, {installed, *setup.values()})
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as destination:
        destination.write(found[installed])
    try:
        setup_output.mkdir(parents=True)
        try:
            for path, key in setup.items():
                target = setup_output.joinpath(*PurePosixPath(path).parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(found[key])
            _check_program(output, {"web_local_engine_installer_preflight", "base_library.zip"})
            # The folder build keeps base_library.zip beside the program instead.
            _check_program(setup_output / HELPER_NAME, {"web_local_engine_installer_preflight"})
        except Exception:
            shutil.rmtree(setup_output)  # Only the folder created above; never an existing one.
            raise
    except Exception:
        output.unlink()  # Only the file created above; never an existing file.
        raise
    return {"referenceInstallerSha256": identity["sha256"], "helperBytes": installed[0],
            "helperSha256": installed[1], "setupHelperFiles": len(setup), "helperRebuilt": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installer", type=Path, required=True)
    parser.add_argument("--descriptor", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--setup-output", type=Path, required=True)
    parser.add_argument("--engine-version", required=True)
    args = parser.parse_args()
    print(json.dumps(extract_helper(args.installer, args.descriptor, args.output, args.setup_output, args.engine_version)))
