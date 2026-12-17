"""Phase 1 only. Synthetic inputs, offline unless --live-port is explicitly set."""

import argparse
import io
import json
import re
import sys
import tempfile
import urllib.request
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from tests import compare_prompt_inputs as audit
from tests import test_prompt_comparison as fixtures
from scripts.replay_summary_diagnostics import local_opener, runtime_identity


MODEL = "qwen3.5:4b"
gateway = fixtures.gateway


def identity(base):
    info = runtime_identity(base, MODEL)
    entry = info["model"]
    if (entry.get("remote_host") or entry.get("remote_model") or entry.get("name") != MODEL
            or not re.fullmatch(r"[a-f0-9]{64}", entry.get("digest") or "")):
        raise ValueError("Expected an installed local Qwen model with a digest")
    version = info.get("version")
    if not isinstance(version, dict) or not isinstance(version.get("version"), str) or not version["version"].strip():
        raise ValueError("Missing Ollama version")
    return {"model": MODEL, "digest": entry["digest"], "version": version["version"], "base": base}


def generate(base, body):
    request = urllib.request.Request(base + "/api/generate", data=body, headers={"Content-Type": "application/json"})
    with local_opener().open(request, timeout=600) as response:
        return json.load(response)


def simulate(base, body):
    prompt = json.loads(body)["prompt"]
    if "Source unit " in prompt:
        answer = fixtures.evidence_notes("시범 사업 예산 검토", concerns=["결과 미정"])
    elif "Notes:\n" in prompt:
        answer = fixtures.grouping_plan(prompt)
    else:
        answer = {"title": "개관 준비", "overview": "다음 주 월요일 개관을 확정했습니다.",
                  "topics": ["개관"], "decisions": ["다음 주 월요일 개관"], "actions": [], "needs_check": []}
    return {"model": MODEL, "response": json.dumps(answer), "done": True, "done_reason": "stop"}


def run_path(module, segments, base, provider, record, replay=None):
    calls = record["calls"] = []
    stage = None

    def diagnostic(event):
        nonlocal stage
        if event["event"] == "request":
            stage = event["stage"]

    def transport(request, **kwargs):
        if not stage or request.full_url != base + "/api/generate" or not request.data:
            raise ValueError("Unexpected transport call")
        body = json.loads(request.data)
        if body.get("model") != MODEL or body.get("stream") is not False or body.get("think") is not False:
            raise ValueError("Unexpected model or transport options")
        # Compare original application bytes AND the identical experiment controls.
        options = body.setdefault("options", {})
        options.update(seed=1, temperature=0)
        options.setdefault("num_ctx", 4096)
        sent = json.dumps(body).encode()
        index = len(calls)
        call = {"stage": stage, "original": audit.digest(request.data), "sent": audit.digest(sent), "body": body}
        calls.append(call)
        if replay is not None:
            if index >= len(replay) or any(call[k] != replay[index][k] for k in ("stage", "original", "sent")):
                raise ValueError("Request mismatch when replaying identical responses")
            reply = replay[index]["reply"]
        else:
            reply = provider(base, sent)
        call["reply"] = {k: reply[k] for k in ("model", "done", "done_reason", "response", "eval_count",
                                               "prompt_eval_count", "total_duration") if k in reply}
        if (reply.get("model") != MODEL or reply.get("done") is not True or reply.get("error")
                or reply.get("done_reason") != "stop" or not reply.get("response")):
            raise ValueError("Incomplete model response")
        return io.BytesIO(json.dumps(call["reply"]).encode())

    with (fixtures.phase_one_prompts(),
          patch.object(gateway, "get_ollama_base_url", return_value=base),
          patch.object(gateway, "ollama_host_is_local", return_value=gateway.ollama_host_is_local(base)),
          gateway.prepared_ollama_runtime(MODEL), gateway.generation_http_transport(transport)):
        result = module.summarize_meeting(deepcopy(segments), MODEL, meeting_context={}, diagnostic_callback=diagnostic)
    record["summary"] = result
    if (not calls or "generation_error" in result or any("reply" not in c for c in calls)
            or (replay is not None and len(calls) != len(replay))):
        raise ValueError("Incomplete generation or replay. Inspect the last recorded stage and summary.")


@contextmanager
def phase_one_assembly():
    """Replay the original character-only chunking for historical parity."""
    from pipeline import summary_evidence

    with (patch.object(summary_evidence, "evidence_units", side_effect=lambda chunks, limit: chunks),
          patch.object(summary_evidence, "preserve_numbered_items", side_effect=lambda _, topics, overview: (topics, overview))):
        yield


def pair(modules, case, base, provider, output):
    if case == "short":
        lines = audit.extra_cases()[0][2]
        segments = [{"speaker": f"참석자{i:02d}", "text": line} for i, line in enumerate(lines, 1)]
        order = ("legacy", "modular")
    else:
        segments = [{"speaker": "참석자01", "text": f"{i}번 사업. {fixtures.SOURCE}"} for i in range(1, 101)]
        order = ("modular", "legacy")
    output.update(segments=segments, order=order)
    for current, other in (order, order[::-1]):
        record = output[current] = {}
        run_path(modules[current], segments, base, provider, record)
        stages = {call["stage"].split("-")[0] for call in record["calls"]}
        if stages != ({"direct"} if case == "short" else {"partial", "merge"}):
            raise ValueError("Expected generation stages were not exercised")
        # The second implementation must reproduce every request before receiving
        # its recorded response. This adds no inference or extra Ollama traffic.
        check = {}
        run_path(modules[other], segments, base, None, check, replay=record["calls"])
        if record["summary"] != check["summary"]:
            raise ValueError("Postprocessing mismatch for identical responses")
        record["replayed_by"] = other
    left, right = output["legacy"], output["modular"]
    output["same_responses"] = ([c["reply"]["response"] for c in left["calls"]]
                                == [c["reply"]["response"] for c in right["calls"]])
    output["same_summary"] = left["summary"] == right["summary"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live-port", type=int, help="Existing local Ollama port, no startup or download")
    parser.add_argument("--case", choices=["short", "long", "both"], default="both")
    args = parser.parse_args()
    live = args.live_port is not None
    if live and not 1 <= args.live_port <= 65535:
        parser.error("Invalid local port")
    base = f"http://127.0.0.1:{args.live_port if live else 11434}"
    modules = {"legacy": audit.baseline_module(), "modular": fixtures.summarize}
    parent = audit.ROOT / ".tmp" / "prompt-pairs"
    parent.mkdir(parents=True, exist_ok=True)
    path = Path(tempfile.mkdtemp(dir=parent)) / "pairs.json"
    print(path, flush=True)
    report = {"mode": "live" if live else "offline", "status": "incomplete", "python": sys.version,
              "direct_prompt": "phase_one_before_quotation", "chunking": "phase_one_character_limit",
              "baseline": audit.BASE, "cases": {}, "working_hashes": {
                  name: audit.digest((audit.ROOT / "backend/pipeline" / f"{name}.py").read_bytes())
                  for name in (*audit.HASHES, "summary_prompts")}}
    try:
        if live:
            report["runtime"] = identity(base)
        for case in ("short", "long") if args.case == "both" else (args.case,):
            output = report["cases"][case] = {}
            with phase_one_assembly():
                pair(modules, case, base, generate if live else simulate, output)
            if live and identity(base) != report["runtime"]:
                raise ValueError("Model or runtime changed")
            print(case, "replay matched, same_responses:", output["same_responses"],
                  "same_summary:", output["same_summary"], flush=True)
        report["status"] = "replay_matched" if live else "simulation_only"
    finally:
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
