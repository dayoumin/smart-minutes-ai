import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests import run_prompt_pairs as pairs


class PromptPairsTest(unittest.TestCase):
    def test_offline_exercises_both_orders_without_network(self):
        with (tempfile.TemporaryDirectory() as tmp,
              patch.object(pairs.tempfile, "mkdtemp", return_value=tmp),
              patch.object(sys, "argv", ["pairs"]),
              patch.object(pairs, "identity") as identity,
              patch.object(pairs, "generate") as generate,
              patch.object(pairs.gateway, "_generate_with_cli") as cli,
              patch.object(pairs.gateway.urllib.request, "urlopen") as http):
            pairs.main()
            report = json.loads((Path(tmp) / "pairs.json").read_bytes())
            self.assertEqual(report["status"], "simulation_only")
            for case, first in (("short", "legacy"), ("long", "modular")):
                result = report["cases"][case]
                self.assertEqual(result["order"][0], first)
                self.assertTrue(result["same_summary"])
                for name in result["order"]:
                    self.assertNotEqual(result[name]["replayed_by"], name)
                    for call in result[name]["calls"]:
                        self.assertEqual(call["body"]["options"],
                                         {"seed": 1, "temperature": 0, "num_ctx": 4096 if case == "short" else 8192})
            for blocked in (identity, generate, cli, http):
                blocked.assert_not_called()

    def test_provider_variation_is_separate_from_replay(self):
        def different(base, body):
            reply = pairs.simulate(base, body)
            reply["response"] = json.dumps({**json.loads(reply["response"]), "title": next(titles)})
            return reply

        titles = iter(["개관 준비", "개관 논의"])
        modules = {"legacy": pairs.audit.baseline_module(), "modular": pairs.fixtures.summarize}
        output = {}
        pairs.pair(modules, "short", "http://127.0.0.1:19467", different, output)
        self.assertFalse(output["same_responses"])
        self.assertFalse(output["same_summary"])
        self.assertEqual(output["modular"]["replayed_by"], "legacy")

    def test_changed_input_and_incomplete_reply_cannot_pass(self):
        module = pairs.fixtures.summarize
        args = (module, pairs.fixtures.SEGMENTS, "http://127.0.0.1:19467")
        record = {}
        pairs.run_path(*args, pairs.simulate, record)
        for key in ("sent", "original", "stage"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                pairs.run_path(*args, None, {}, replay=[{**record["calls"][0], key: "changed"}])
        with self.assertRaises(ValueError):
            pairs.run_path(*args, lambda *a: {**pairs.simulate(*a), "done_reason": "length"}, {})

    def test_live_flag_with_fake_transport_checks_runtime_after_generation(self):
        with (tempfile.TemporaryDirectory() as tmp,
              patch.object(pairs.tempfile, "mkdtemp", return_value=tmp),
              patch.object(sys, "argv", ["pairs", "--live-port", "19467", "--case", "short"]),
              patch.object(pairs, "identity", side_effect=[{"digest": "a"}, {"digest": "b"}]),
              patch.object(pairs, "generate", side_effect=pairs.simulate) as generate):
            with self.assertRaisesRegex(ValueError, "runtime changed"):
                pairs.main()
            self.assertEqual(generate.call_count, 2)
            self.assertEqual(json.loads((Path(tmp) / "pairs.json").read_bytes())["status"], "incomplete")

    def test_reject_remote_alias_or_missing_digest(self):
        entry = {"name": pairs.MODEL, "digest": "a" * 64}
        for override in ({"remote_host": "cloud"}, {"remote_model": "cloud"}, {"digest": ""}):
            info = {"model": {**entry, **override}, "version": {"version": "0.34.2"}}
            with (patch.object(pairs, "runtime_identity", return_value=info),
                  self.assertRaisesRegex(ValueError, "installed local")):
                pairs.identity("http://127.0.0.1:19467")

    def test_require_runtime_version(self):
        base = "http://127.0.0.1:19467"
        entry = {"name": pairs.MODEL, "digest": "a" * 64}
        for version in ({}, {"version": ""}, None):
            with (patch.object(pairs, "runtime_identity", return_value={"model": entry, "version": version}),
                  self.assertRaisesRegex(ValueError, "Missing Ollama version")):
                pairs.identity(base)
        with patch.object(pairs, "runtime_identity", return_value={"model": entry, "version": {"version": "0.34.2"}}):
            self.assertEqual(pairs.identity(base)["version"], "0.34.2")
