"""Shared Ollama generation gateway and user-safe failure contract."""

from __future__ import annotations

import json
import logging
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass

from ollama_utils import (
    ensure_ollama_server_running,
    find_ollama_executable,
    get_ollama_base_url,
    is_cloud_ollama_model,
    is_embedded_ollama_running,
    managed_ollama_update_lock,
    using_embedded_ollama,
    ollama_executable_available,
    ollama_host_is_local,
    ollama_subprocess_env,
)
from model_manager import read_ollama_model_inventory
from process_utils import run_hidden


GENERATION_ERROR_MESSAGES = {
    "runtime_missing": "요약 프로그램을 찾지 못했습니다. 설정에서 요약 프로그램을 준비한 뒤 다시 시도해 주세요.",
    "server_unreachable": "요약 프로그램에 연결하지 못했습니다. 프로그램을 다시 실행한 뒤 다시 시도해 주세요.",
    "runtime_preparing": "요약 프로그램을 준비하고 있습니다. 잠시 후 다시 시도해 주세요.",
    "model_missing": "사용할 요약 모델을 찾지 못했습니다. 설정에서 모델을 준비한 뒤 다시 시도해 주세요.",
    "model_too_large": "이 PC의 메모리가 부족해 요약 모델을 실행하지 못했습니다. 다른 프로그램을 닫거나 설정에서 더 가벼운 모델(권장 모델)로 바꾼 뒤 다시 시도해 주세요. 기존 대화록과 정리 결과는 보존되었습니다.",
    "request_timeout": "정리 시간이 초과되었습니다. 기존 대화록과 정리 결과는 보존되었습니다. 잠시 후 다시 시도해 주세요.",
    "model_too_slow": "요약 모델이 GPU 메모리에 다 들어가지 않아 느리게 실행되었고 시간이 초과되었습니다. 다른 프로그램을 닫거나 설정에서 더 가벼운 모델(권장 모델)로 바꾼 뒤 다시 시도해 주세요. 기존 대화록과 정리 결과는 보존되었습니다.",
    "invalid_model_response": "정리 결과의 형식을 읽을 수 없습니다. 설정에서 다른 요약 모델을 선택해 주세요.",
    "summary_content_empty": "전체 요약에 담을 내용이 나오지 않았습니다. 대화록에 주요 발언이 기록됐는지 확인해 주세요.",
    "summary_content_conflict": "전체 요약이 대화록과 맞지 않아 저장하지 않았습니다. 대화록의 일정과 수치를 확인해 주세요.",
    "generation_cancelled": "정리를 취소했습니다. 기존 결과는 보존되었습니다.",
    "generation_disabled": "정리 기능이 꺼져 있습니다. 설정에서 정리 기능을 켠 뒤 다시 시도해 주세요.",
    "generation_internal_error": "정리 중 내부 오류가 발생했습니다. 기존 대화록과 정리 결과는 보존되었습니다. 다시 시도해 주세요.",
    "summary_model_not_local": "클라우드 요약 모델은 회의 내용을 외부 서버로 보내므로 사용할 수 없습니다. 설정에서 이 PC에서 실행하는 요약 모델을 선택해 주세요.",
    "summary_runtime_not_local": "요약 프로그램(Ollama)이 이 PC가 아닌 다른 컴퓨터에 연결되도록 설정되어 있어 정리하지 않았습니다. 회의 내용은 보내지 않았습니다. 시스템 환경 변수 OLLAMA_HOST를 지운 뒤 PC를 다시 시작해 주세요.",
}


@dataclass
class GenerationFailure(RuntimeError):
    code: str
    retryable: bool
    user_action: str

    @property
    def user_message(self) -> str:
        return GENERATION_ERROR_MESSAGES[self.code]

    @property
    def http_status(self) -> int:
        return {
            "runtime_missing": 503,
            "server_unreachable": 503,
            "runtime_preparing": 503,
            "model_missing": 409,
            "model_too_large": 409,
            "request_timeout": 504,
            "model_too_slow": 504,
            "invalid_model_response": 502,
            "summary_content_empty": 502,
            "summary_content_conflict": 502,
            "generation_cancelled": 409,
            "generation_disabled": 409,
            "generation_internal_error": 500,
            "summary_model_not_local": 409,
            "summary_runtime_not_local": 409,
        }.get(self.code, 500)

    def as_detail(self, generation_kind: str) -> dict:
        return {
            "code": self.code,
            "message": self.user_message,
            "retryable": self.retryable,
            "user_action": self.user_action,
            "generation_kind": generation_kind,
        }


class StructuredOutputLimit(GenerationFailure):
    """A structured response stopped at the model's length limit."""

    def __init__(self):
        super().__init__("invalid_model_response", False, "open_settings")


def failure_for_code(code: str) -> GenerationFailure:
    if code in {"summary_content_empty", "summary_content_conflict"}:
        return GenerationFailure(code, False, "review_transcript")
    if code == "runtime_missing":
        return GenerationFailure(code, False, "open_settings")
    if code in {"model_missing", "model_too_large", "model_too_slow", "invalid_model_response"}:
        return GenerationFailure(code, False, "open_settings")
    if code in {"generation_disabled", "summary_model_not_local", "summary_runtime_not_local"}:
        return GenerationFailure(code, False, "open_settings")
    if code in {"server_unreachable", "runtime_preparing", "request_timeout"}:
        return GenerationFailure(code, True, "retry")
    if code == "generation_cancelled":
        return GenerationFailure(code, True, "retry")
    return GenerationFailure("generation_internal_error", True, "retry")


# Ollama's own wording when a model does not fit in RAM/VRAM ("model requires more system memory (...) than is
# available", "cudaMalloc failed: out of memory"). Retrying cannot help; a smaller model can.
_MODEL_TOO_LARGE_MARKERS = (
    "requires more system memory",
    "out of memory",
    "cudamalloc failed",
    "insufficient memory",
    "not enough memory",
    "unable to allocate",
    "paging file is too small",
)


def _http_error_text(error: urllib.error.HTTPError) -> str:
    """The error body, read once: the same error is classified for the log and again by the caller."""
    cached = getattr(error, "_generation_error_text", None)
    if cached is None:
        try:
            cached = (error.read() or b"").decode("utf-8", "replace")[:2000]
        except Exception:
            cached = ""
        try:
            error._generation_error_text = cached
        except Exception:
            pass
    return cached.lower()


def _mentions_model_too_large(text: str) -> bool:
    return any(marker in text for marker in _MODEL_TOO_LARGE_MARKERS)


def classify_generation_exception(error: BaseException) -> GenerationFailure:
    if isinstance(error, GenerationFailure):
        return error
    if isinstance(error, FileNotFoundError):
        return failure_for_code("runtime_missing")
    if isinstance(error, json.JSONDecodeError):
        return failure_for_code("invalid_model_response")
    if isinstance(error, (TimeoutError, socket.timeout, subprocess.TimeoutExpired)):
        return failure_for_code("request_timeout")
    if isinstance(error, urllib.error.HTTPError):
        if error.code >= 500 and _mentions_model_too_large(_http_error_text(error)):
            return failure_for_code("model_too_large")
        if error.code == 404:
            return failure_for_code("model_missing")
        if error.code in {408, 504}:
            return failure_for_code("request_timeout")
        if error.code in {502, 503}:
            return failure_for_code("server_unreachable")
        return failure_for_code("generation_internal_error")
    if isinstance(error, (urllib.error.URLError, ConnectionError)):
        reason = getattr(error, "reason", None)
        if isinstance(reason, (TimeoutError, socket.timeout)):
            return failure_for_code("request_timeout")
        return failure_for_code("server_unreachable")
    if isinstance(error, subprocess.CalledProcessError):
        output = f"{error.stdout or ''}\n{error.stderr or ''}".lower()
        if _mentions_model_too_large(output):
            return failure_for_code("model_too_large")
        if "model" in output and ("not found" in output or "missing" in output):
            return failure_for_code("model_missing")
        if "ollama" in output and ("not found" in output or "cannot find" in output):
            return failure_for_code("runtime_missing")
        if any(marker in output for marker in ("connection refused", "could not connect", "cannot connect")):
            return failure_for_code("server_unreachable")
    return failure_for_code("generation_internal_error")


_PREPARED_OLLAMA_MODEL: ContextVar[str] = ContextVar("prepared_ollama_model", default="")
_GENERATION_HTTP_TRANSPORT: ContextVar[object | None] = ContextVar("generation_http_transport", default=None)
_GENERATION_RESPONSE_SCHEMA: ContextVar[dict | None] = ContextVar("generation_response_schema", default=None)
_TITLE_ONLY: ContextVar[bool] = ContextVar("title_only", default=False)


@contextmanager
def generation_response_schema(schema: dict, *, title_only=False):
    """Constrain only this structured extraction, preserving ordinary requests."""
    token = _GENERATION_RESPONSE_SCHEMA.set(schema)
    mode = _TITLE_ONLY.set(title_only)
    try:
        yield
    finally:
        _TITLE_ONLY.reset(mode)
        _GENERATION_RESPONSE_SCHEMA.reset(token)


@contextmanager
def generation_http_transport(open_request):
    """Scope an explicit transport to a diagnostic operation, never the app globally."""
    token = _GENERATION_HTTP_TRANSPORT.set(open_request)
    try:
        yield
    finally:
        _GENERATION_HTTP_TRANSPORT.reset(token)


@contextmanager
def prepared_ollama_runtime(model_name: str):
    """Reuse this operation's preparation without changing other requests or models."""
    token = _PREPARED_OLLAMA_MODEL.set(model_name)
    try:
        yield
    finally:
        _PREPARED_OLLAMA_MODEL.reset(token)


def _ensure_runtime(model_name: str = "") -> None:
    if model_name and _PREPARED_OLLAMA_MODEL.get() == model_name:
        return
    if not ollama_executable_available():
        raise failure_for_code("runtime_missing")
    if not ensure_ollama_server_running(timeout_seconds=15):
        raise failure_for_code("server_unreachable")
    if model_name:
        _require_model_runs_here(model_name)


def _require_model_runs_here(model_name: str) -> None:
    """A local-looking name can still run on ollama.com; Ollama's model list says so (prepared runs check readiness)."""
    inventory = read_ollama_model_inventory(server_prepared=True)
    if not inventory.complete:
        raise failure_for_code("server_unreachable")
    if any(_same_ollama_model(name, model_name) for name in inventory.remote_models):
        raise failure_for_code("summary_model_not_local")


def _needs_non_thinking_json(model_name: str) -> bool:
    # Qwen 3.5 4B on Ollama 0.34.2 can put JSON entirely in `thinking`,
    # leaving `response` empty. Only the verified stock model is opted out;
    # other models (including ones with mandatory thinking) keep their defaults.
    name = model_name.strip().lower()
    return name in {
        "qwen3.5:4b",
        "library/qwen3.5:4b",
        "registry.ollama.ai/library/qwen3.5:4b",
    }


def _generate_with_http(model_name: str, prompt: str) -> str:
    _ensure_runtime(model_name)
    schema = _GENERATION_RESPONSE_SCHEMA.get()
    options = {
        "model": model_name,
        "prompt": prompt,
        "stream": False,
        "format": schema or "json",
    }
    if _needs_non_thinking_json(model_name):
        options["think"] = False
        if schema:
            # Categorized JSON exhausted Qwen's default 4096-token input/output
            # window. Scope the larger budget to verified structured HTTP runs.
            options["options"] = {"num_ctx": 8192}
    if _TITLE_ONLY.get():
        options.setdefault("options", {}).update(num_predict=128, temperature=0, seed=1)
    payload = json.dumps(options).encode("utf-8")
    request = urllib.request.Request(
        f"{get_ollama_base_url()}/api/generate",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    started = time.monotonic()
    logging.info("Ollama generation request begin")
    try:
        open_request = _GENERATION_HTTP_TRANSPORT.get() or urllib.request.urlopen
        with open_request(request, timeout=15 if _TITLE_ONLY.get() else 600) as response:
            data = json.loads(response.read().decode("utf-8"))
        result = data.get("response", "") if isinstance(data, dict) else ""
        if _TITLE_ONLY.get() and (not isinstance(data, dict) or data.get("done") is not True
                                  or data.get("done_reason") != "stop"):
            raise failure_for_code("invalid_model_response")
        if schema and isinstance(data, dict) and data.get("done_reason") == "length":
            raise StructuredOutputLimit()
        if not isinstance(result, str) or not result.strip():
            raise failure_for_code("invalid_model_response")
    except Exception as error:
        logging.info(
            "Ollama generation request end status=failed code=%s elapsed_seconds=%.3f",
            classify_generation_exception(error).code,
            time.monotonic() - started,
        )
        raise
    durations = {
        key: value if type(value) is int and value >= 0 else None
        for key in ("load_duration", "prompt_eval_duration", "eval_duration")
        for value in (data.get(key),)
    }
    logging.info(
        "Ollama generation request end status=completed elapsed_seconds=%.3f "
        "load_duration_ns=%s prompt_eval_duration_ns=%s eval_duration_ns=%s",
        time.monotonic() - started,
        durations["load_duration"], durations["prompt_eval_duration"], durations["eval_duration"],
    )
    return result


def _is_connection_refused(error: urllib.error.URLError) -> bool:
    reason = getattr(error, "reason", None)
    return isinstance(reason, ConnectionRefusedError) or getattr(reason, "errno", None) in {61, 10061}


def _generate_with_cli(model_name: str, prompt: str) -> str:
    _ensure_runtime(model_name)
    executable = find_ollama_executable()
    if not executable:
        raise failure_for_code("runtime_missing")
    command = [executable, "run", model_name]
    if _needs_non_thinking_json(model_name):
        command.append("--think=false")
    response = run_hidden(
        command,
        input=prompt,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=ollama_subprocess_env(),
        timeout=600,
    )
    if not response.stdout.strip():
        raise failure_for_code("invalid_model_response")
    return response.stdout


def _same_ollama_model(name: str, model_name: str) -> bool:
    def normalize(value: str) -> str:
        value = value.strip().lower()
        return value if ":" in value else f"{value}:latest"
    return bool(name) and normalize(name) == normalize(model_name)


def _loaded_model_memory(model_name: str) -> tuple[int, int] | None:
    """Return (0, 0) for a known absence and None for an unreliable snapshot."""
    try:
        request = urllib.request.Request(f"{get_ollama_base_url()}/api/ps", method="GET")
        open_request = _GENERATION_HTTP_TRANSPORT.get() or urllib.request.urlopen
        with open_request(request, timeout=3) as response:
            data = json.loads(response.read().decode("utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict) or not isinstance(data.get("models"), list):
        return None
    for entry in data["models"]:
        if not isinstance(entry, dict) or not any(
            isinstance(entry.get(key), str) and entry[key].strip() for key in ("name", "model")
        ):
            return None
        if not (_same_ollama_model(str(entry.get("name") or ""), model_name)
                or _same_ollama_model(str(entry.get("model") or ""), model_name)):
            continue
        size, size_vram = entry.get("size"), entry.get("size_vram")
        if type(size) is int and type(size_vram) is int and 0 <= size_vram <= size:
            return size, size_vram
        return None
    return 0, 0


def _model_partly_on_cpu(model_name: str) -> bool:
    """True only with evidence: Ollama reports this model loaded with part of it outside GPU memory.

    A 6000-character chunk normally finishes well inside the request timeout, so a timeout with the model split
    between GPU and CPU means the model is too heavy for this PC. No answer, no GPU (size_vram 0) or a model that
    is not loaded yet is not evidence, and the caller keeps the plain timeout.
    """
    size, size_vram = _loaded_model_memory(model_name) or (0, 0)
    if 0 < size_vram < size:
        logging.info("Ollama generation timeout with the model split between GPU and CPU gpu_share=%.2f", size_vram / size)
        return True
    return False


def _unload_model(model_name: str) -> bool:
    """Ask Ollama to drop this model once it is idle, so the next try places it again.

    Ollama reuses a loaded model as is for keep_alive (5 minutes by default): after closing other programs, a retry
    would otherwise run on the same GPU/CPU split and time out again. Best effort; failures are ignored.
    """
    request = urllib.request.Request(
        f"{get_ollama_base_url()}/api/generate",
        data=json.dumps({"model": model_name, "keep_alive": 0}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        open_request = _GENERATION_HTTP_TRANSPORT.get() or urllib.request.urlopen
        with open_request(request, timeout=3) as response:
            response.read()
        return True
    except Exception:
        return False


_generation_activity_lock = threading.Lock()
_active_requests = 0
_last_generated_model = ""


def release_idle_gpu_model(model_name: str, cancel_event: threading.Event | None = None) -> bool:
    """Recover from a speech GPU allocation failure without starting or stopping a server."""
    cancelled = cancel_event or threading.Event()
    with _generation_activity_lock:
        if _active_requests or cancelled.is_set():
            return False
        with managed_ollama_update_lock():
            if not using_embedded_ollama() or not is_embedded_ollama_running() or not ollama_host_is_local():
                return False
            # A fallback or a recent settings change can leave the actual last
            # model loaded. Never evict arbitrary entries from the inventory.
            for candidate in dict.fromkeys((_last_generated_model, model_name)):
                if not candidate or is_cloud_ollama_model(candidate):
                    continue
                memory = _loaded_model_memory(candidate)
                if memory is None or cancelled.is_set() or not is_embedded_ollama_running():
                    return False
                if not memory[1]:
                    continue
                if not _unload_model(candidate):
                    return False
                # HTTP acceptance precedes runner removal. Only retry speech
                # once the managed server reports no GPU allocation.
                deadline = time.monotonic() + 3
                while not cancelled.wait(0.15) and time.monotonic() < deadline:
                    if not is_embedded_ollama_running():
                        return False
                    current = _loaded_model_memory(candidate)
                    if current is None:
                        return False
                    if not current[1]:
                        # Runner removal can precede driver memory reclamation.
                        # Allow a short grace period without starting a GPU probe.
                        return not cancelled.wait(1.5)
                return False
            return False


def _require_on_device_generation(model_name: str) -> None:
    """Meeting text goes only to a model running on this PC, as the local-processing notice promises."""
    if is_cloud_ollama_model(model_name):
        raise failure_for_code("summary_model_not_local")
    if not ollama_host_is_local():
        raise failure_for_code("summary_runtime_not_local")


def generate_ollama_text(model_name: str, prompt: str) -> str:
    """Generate once, using CLI only when HTTP was definitely connection-refused."""
    global _active_requests, _last_generated_model
    # Checked before any request, HTTP or CLI: both follow OLLAMA_HOST and both send cloud models off the PC.
    _require_on_device_generation(model_name)
    with _generation_activity_lock:
        _active_requests += 1
    try:
        try:
            result_text = _generate_with_http(model_name, prompt)
        except urllib.error.URLError as error:
            if _TITLE_ONLY.get() or not _is_connection_refused(error) or _PREPARED_OLLAMA_MODEL.get() == model_name:
                raise
            result_text = _generate_with_cli(model_name, prompt)
        with _generation_activity_lock:
            _last_generated_model = model_name
        return result_text
    except Exception as error:
        failure = classify_generation_exception(error)
        # A retry of a model split between GPU and CPU times out the same way; a lighter model is the fix.
        if not _TITLE_ONLY.get() and failure.code == "request_timeout" and _model_partly_on_cpu(model_name):
            failure = failure_for_code("model_too_slow")
            _unload_model(model_name)
        raise failure from error
    finally:
        with _generation_activity_lock:
            _active_requests -= 1
