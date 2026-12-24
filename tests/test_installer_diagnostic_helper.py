import hashlib
import json
import os
from pathlib import Path
import random
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))  # Also allow running this file directly.

from scripts import extract_installer_diagnostic_helper as extraction

COMPILER = Path(os.environ.get("LMO_MAKENSIS", str(
    Path(os.environ.get("LOCALAPPDATA", "")) / "tauri/NSIS/makensis.exe"
)))
ONE_FILE = b"MZ one-file helper" + random.Random(1).randbytes(3000)
SETUP = {
    "barorok-installer-preflight.exe": b"MZ folder helper" + random.Random(2).randbytes(2000),
    "_internal/base_library.zip": b"library" * 200,
    "_internal/nested/same-a.dll": b"identical member",
    "_internal/nested/same-b.dll": b"identical member",
}


def record(data):
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def deflated(data):
    encoder = zlib.compressobj(wbits=-15)
    packed = encoder.compress(data) + encoder.flush()
    return struct.pack("<I", len(packed) | 0x80000000) + packed


def stored(data):
    return struct.pack("<I", len(data)) + data


class InstallerDiagnosticHelperTest(unittest.TestCase):
    def _describe(self, folder, installer):
        metadata = {
            "packageFormat": "barorok-web-local-engine-installer-poc-v1", "engineVersion": "fixture",
            "installer": {"file": installer.name, **record(installer.read_bytes())},
            "helper": {"installed": record(ONE_FILE),
                       "setup": [{"path": path, **record(data)} for path, data in SETUP.items()]},
        }
        descriptor = folder / "descriptor.json"
        descriptor.write_text(json.dumps(metadata), encoding="utf-8")
        return descriptor, metadata

    def _fixture(self, folder, one_file=ONE_FILE):
        header = b"\0" * 4 + bytes.fromhex("efbeadde") + b"NullsoftInst" + b"\0" * 8
        installer = folder / "reference.exe"
        # The one-file helper follows the engine files, some far larger than it.
        installer.write_bytes(header + deflated(b"installer header") + b"".join(
            stored(data) if name.endswith(".exe") else deflated(data) for name, data in SETUP.items()
        ) + stored(b"e" * 9000) + deflated(b"z" * 500_000) + stored(one_file) + b"crc!")
        descriptor, metadata = self._describe(folder, installer)
        return installer, descriptor, folder / "out/helper.exe", folder / "out/setup", metadata

    def _extract(self, *arguments, options=None):
        with patch.object(extraction, "CArchiveReader") as archive:
            archive.return_value.toc = {"web_local_engine_installer_preflight": None, "base_library.zip": None}
            archive.return_value.extract.return_value = " ".join(
                extraction.helper_options() if options is None else options).encode()
            return extraction.extract_helper(*arguments, "fixture")

    def _assert_extracted(self, output, setup):
        self.assertEqual(output.read_bytes(), ONE_FILE)
        self.assertEqual({path.relative_to(setup).as_posix(): path.read_bytes()
                          for path in setup.rglob("*") if path.is_file()}, SETUP)

    def test_both_helpers_are_reused_without_running_or_rebuilding_them(self):
        with tempfile.TemporaryDirectory(dir=ROOT / ".tmp") as value:
            installer, descriptor, output, setup, metadata = self._fixture(Path(value))
            self.assertFalse(output.parent.exists())
            report = self._extract(installer, descriptor, output, setup)
            self._assert_extracted(output, setup)
            self.assertEqual(report["helperSha256"], hashlib.sha256(ONE_FILE).hexdigest())
            self.assertEqual(report["setupHelperFiles"], 4)
            self.assertEqual(report["referenceInstallerSha256"], metadata["installer"]["sha256"])
            self.assertIs(report["helperRebuilt"], False)

    @unittest.skipUnless(os.name == "nt" and COMPILER.is_file(), "Windows NSIS compiler required")
    def test_both_helpers_are_found_in_an_installer_from_the_real_compiler(self):
        with tempfile.TemporaryDirectory(dir=ROOT / ".tmp") as value:
            folder = Path(value)
            for path, data in SETUP.items():
                target = folder / "setup-helper" / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            (folder / "one-file.exe").write_bytes(ONE_FILE)
            (folder / "engine.bin").write_bytes(random.Random(3).randbytes(200_000))
            script = folder / "reference.nsi"
            script.write_text(
                'Unicode True\nRequestExecutionLevel user\nSetCompressor zlib\nName "Inert reference"\n'
                f'OutFile "{folder / "reference.exe"}"\nSection\n  SetOutPath "$EXEDIR\\out"\n'
                f'  File /r "{folder / "setup-helper"}\\*.*"\n  File "{folder / "engine.bin"}"\n'
                f'  File "{folder / "one-file.exe"}"\n  WriteUninstaller "$EXEDIR\\out\\u.exe"\nSectionEnd\n'
                'Section "Uninstall"\nSectionEnd\n', encoding="utf-8")
            subprocess.run([COMPILER, "/V2", "/INPUTCHARSET", "UTF8", script], check=True, timeout=30)
            installer = folder / "reference.exe"
            descriptor, _ = self._describe(folder, installer)
            output, setup = folder / "out/helper.exe", folder / "out/setup"
            self._extract(installer, descriptor, output, setup)
            self._assert_extracted(output, setup)

    def test_helper_without_an_option_the_installer_uses_is_rejected(self):
        options = extraction.helper_options()
        self.assertLessEqual({"--wait-for-ready", "--wait-for-stop", "--validate-owned-tree"}, options)
        with tempfile.TemporaryDirectory(dir=ROOT / ".tmp") as value:
            installer, descriptor, output, setup, _ = self._fixture(Path(value))
            with self.assertRaisesRegex(ValueError, "too old for this source.*: --wait-for-ready$"):
                self._extract(installer, descriptor, output, setup, options=options - {"--wait-for-ready"})
            self.assertFalse(output.exists())
            self.assertFalse(setup.exists())

    def test_installer_without_a_usable_helper_record_is_rejected(self):
        unsafe = [{"path": "../escaped.exe", **record(b"x")}, {"path": "C:/escaped.exe", **record(b"x")},
                  {"path": "/escaped.exe", **record(b"x")}, {"path": "a\\b.exe", **record(b"x")}]
        cases = [(None, "too old for this source")] + [
            ({"installed": record(ONE_FILE), "setup": [item]}, "path is invalid") for item in unsafe
        ] + [({"installed": record(ONE_FILE), "setup": []}, "has no program"),
             ({"installed": {"bytes": 2**40, "sha256": "0" * 64},
               "setup": [{"path": "barorok-installer-preflight.exe", **record(b"x")}]}, "record is invalid")]
        for helper, message in cases:
            with self.subTest(helper=helper), tempfile.TemporaryDirectory(dir=ROOT / ".tmp") as value:
                installer, descriptor, output, setup, metadata = self._fixture(Path(value))
                metadata["helper"] = helper
                descriptor.write_text(json.dumps(metadata), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, message):
                    self._extract(installer, descriptor, output, setup)
                self.assertFalse(output.parent.exists())

    def test_mismatched_identity_is_rejected_before_creating_output(self):
        for field, replacement in (("sha256", "0" * 64), ("bytes", 1), ("engineVersion", "different")):
            with self.subTest(field=field), tempfile.TemporaryDirectory(dir=ROOT / ".tmp") as value:
                installer, descriptor, output, setup, metadata = self._fixture(Path(value))
                if field == "engineVersion":
                    metadata[field] = replacement
                else:
                    metadata["installer"][field] = replacement
                descriptor.write_text(json.dumps(metadata), encoding="utf-8")
                with self.assertRaises(ValueError):
                    self._extract(installer, descriptor, output, setup)
                self.assertFalse(output.parent.exists())

    def test_existing_output_is_preserved_and_a_changed_helper_is_not_accepted(self):
        with tempfile.TemporaryDirectory(dir=ROOT / ".tmp") as value:
            installer, descriptor, output, setup, _ = self._fixture(Path(value))
            output.parent.mkdir()
            output.write_bytes(b"user sentinel")
            with self.assertRaises(FileExistsError):
                self._extract(installer, descriptor, output, setup)
            self.assertEqual(output.read_bytes(), b"user sentinel")
            output.unlink()
            setup.mkdir()
            (setup / "kept.txt").write_bytes(b"user sentinel")
            with self.assertRaises(FileExistsError):
                self._extract(installer, descriptor, output, setup)
            self.assertEqual([path.name for path in setup.iterdir()], ["kept.txt"])
            self.assertFalse(output.exists())
        with tempfile.TemporaryDirectory(dir=ROOT / ".tmp") as value:
            installer, descriptor, output, setup, _ = self._fixture(Path(value), ONE_FILE[:-1] + b"?")
            with self.assertRaisesRegex(ValueError, "did not contain the expected helper"):
                self._extract(installer, descriptor, output, setup)
            self.assertFalse(output.parent.exists())


if __name__ == "__main__":
    unittest.main()
