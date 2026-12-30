import argparse
import asyncio
import copy
import errno
import hashlib
import hmac
import os
import json
import logging
import math
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import weakref
import zipfile
from datetime import datetime, timezone
from contextvars import copy_context
from pathlib import Path
from typing import AsyncIterator, Iterator
from uuid import UUID, uuid4
from xml.etree import ElementTree

# Packaged executables use the interpreter checked by the build scripts.
_runtime_id = None
if sys.platform == "win32" and not getattr(sys, "frozen", False):
    import runpy

    _policy = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "python_security.py"))
    _policy["check"]()
    _runtime_id = _policy["runtime_id"]()

from fastapi import Body, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse, JSONResponse
from starlette.types import Receive, Scope, Send

from analysis_jobs import (
    AnalysisCancelledError, AnalysisJobRegistry, AnalysisSourceActiveError, AnalysisSourceKey,
    SpeechExecutionGate, SpeechWorkerFinishingError,
)
from update_activity import BrowserPresenceReport, UpdateActivityMiddleware, UpdateRequestActivity
from resumable_download import download_pinned_file, partial_size
from windows_process_job import start_owned_process
from brand import BRAND_NAME, with_josa
from config_normalization import (
    DEFAULT_LONG_AUDIO_CHUNK_SECONDS,
    DEFAULT_SUMMARY_MODEL,
    DEFAULT_STT_CHUNK_SECONDS,
    FULL_STT_MODEL,
    add_summary_user_model,
    get_summary_candidate_models,
    get_summary_model_options,
    get_summary_option_models,
    is_local_summary_model_path,
    normalize_summary_model_name,
    normalize_app_config,
    remove_summary_user_model,
)
from generation_gateway import classify_generation_exception, failure_for_code, prepared_ollama_runtime, release_idle_gpu_model
from local_engine_security import (
    LocalEngineAuthMiddleware,
    LocalEnginePairingCoordinator,
    LocalEngineSessionStore,
    PairingRateLimitError,
    PairingRejectedError,
    PairingUnavailableError,
    api_auth_enforcement_enabled,
    bearer_token_from_headers,
    build_probe_payload,
    configured_exact_origins,
)
from local_engine_browser_approval import BrowserApprovalCoordinator
from job_checkpoints import (
    CorruptCheckpointError,
    atomic_write_json,
    build_config_fingerprint,
    build_job_checkpoint_paths,
    ensure_job_checkpoint_dirs,
    get_job_upload_path,
    get_stt_chunk_checkpoint_path,
    hash_file_contents,
    load_json_checkpoint,
)
from model_manager import (
    NANO_STT_KEY, NANO_STT_MODEL, COHERE_KEYS, COHERE_REVISIONS, FULL_STT_KEY,
    candidate_paths,
    get_model_status,
    model_exists,
    get_model_spec,
    normalize_windows_path,
    ollama_model_exists,
    list_ollama_models,
    read_ollama_model_inventory,
    resolve_diarization_model_path,
    resolve_model_path,
)
from pipeline.transcribe_nano import nano_runtime_available
from ollama_catalog import (
    CatalogSelectionError, CatalogUnavailableError, search_summary_models, verify_summary_catalog_model,
)
from media_limits import MediaDurationError, enforce_media_duration, validate_media_duration
from pipeline.diarize import DiarizationStepProgress
from web_local_engine_download_sizes import (
    DOWNLOAD_FREE_SPACE_BUFFER_BYTES,
    STT_MODEL_BYTES,
    runtime_archive_bytes,
    runtime_download_peak_bytes,
)
from analysis_errors import INSUFFICIENT_MEMORY, classify_analysis_failure
from ollama_utils import (
    ensure_ollama_server_running,
    find_embedded_ollama_executable,
    find_ollama_executable,
    get_local_ollama_runtime_dir,
    get_portable_ollama_runtime_dir,
    is_cloud_ollama_model,
    is_embedded_ollama_running,
    ollama_executable_available,
    ollama_host_is_local,
    ollama_subprocess_env,
    probe_ollama_server,
    using_embedded_ollama,
    wait_for_ollama_preparation,
    managed_ollama_update_lock,
    stop_managed_ollama_for_update,
    verify_managed_ollama_version,
)
from ollama_runtime_update import RuntimeOwnershipError, RuntimeRecoveryError, checked_runtime_path, replace_runtime_bundle
from pipeline.transcribe import get_stt_device_status
from pipeline.transcript_display import SPEAKER_REVIEW_FLAG_ALIASES, speaker_review_flags
from pipeline.transcript_review import review_fields
from pipeline.summary_title import filename_title, identifier_only, is_announced_title, saved_title_context
from process_utils import hidden_subprocess_kwargs
from stt_hotwords import (
    format_stt_hotwords,
    normalize_stt_hotwords,
    stt_hotwords_fingerprint,
    validate_stt_hotword_budget,
)
from storage_preflight import build_analysis_storage_preflight

BASE_DIR = os.path.abspath(
    os.environ.get(
        "MEETING_AI_BACKEND_DIR",
        getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__))),
    )
)
BASE_DIR = normalize_windows_path(BASE_DIR)

app = FastAPI(title="NIFS AI Meeting API")

ANALYSIS_JOBS = AnalysisJobRegistry()
UPDATE_REQUEST_ACTIVITY = UpdateRequestActivity()
GENERATION_STATUS_LOCK = threading.RLock()
LOCAL_ENGINE_SESSION_STORE = LocalEngineSessionStore()
LOCAL_ENGINE_BROWSER_APPROVAL = BrowserApprovalCoordinator(LOCAL_ENGINE_SESSION_STORE)
LOCAL_ENGINE_PAIRING = LocalEnginePairingCoordinator(
    session_store=LOCAL_ENGINE_SESSION_STORE,
)


def _parse_json_form_field(raw_value: str | None, fallback):
    if not raw_value:
        return fallback
    try:
        parsed = json.loads(raw_value)
    except (TypeError, json.JSONDecodeError):
        return fallback
    return parsed if isinstance(parsed, type(fallback)) else fallback
OLLAMA_PULL_STATUS_LOCK = threading.RLock()
OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK = threading.RLock()
OLLAMA_MAINTENANCE_LOCK = threading.RLock()
MODEL_DOWNLOAD_STATUS_LOCK = threading.RLock()
CONFIG_LOCK = threading.RLock()
JOB_STATE_LOCKS_LOCK = threading.Lock()
# Writers and waiters keep the lock alive only while the checkpoint is in use.
JOB_STATE_LOCKS = weakref.WeakValueDictionary()
DIARIZATION_EXECUTION = threading.Lock()
ACTIVE_GENERATIONS: set[tuple[str, str]] = set()
GENERATION_PROGRESS: dict[tuple[str, str], dict] = {}
GENERATION_STOP_REQUESTS: dict[tuple[str, str], dict] = {}
OLLAMA_PULL_STATUS: dict[str, dict] = {}
OLLAMA_PULL_PROCESSES: dict[str, subprocess.Popen] = {}
OLLAMA_RUNTIME_DOWNLOAD_STATUS: dict[str, dict] = {}
MODEL_DOWNLOAD_STATUS: dict[str, dict] = {}
MODEL_DOWNLOAD_EXPECTED_BYTES = {
    "stt_faster_whisper": STT_MODEL_BYTES,
    NANO_STT_KEY: 920_000_000,
    FULL_STT_KEY: 4_320_000_000,
}
MODEL_DOWNLOAD_FREE_SPACE_BUFFER_BYTES = DOWNLOAD_FREE_SPACE_BUFFER_BYTES
OLLAMA_RUNTIME_DOWNLOAD_KEY = "ollama_runtime"
OLLAMA_RUNTIME_DEFAULT_VERSION = os.environ.get("LMO_OLLAMA_RUNTIME_VERSION", "v0.40.10")
OLLAMA_RUNTIME_DOWNLOAD_URL = os.environ.get(
    "LMO_OLLAMA_RUNTIME_DOWNLOAD_URL",
    f"https://github.com/ollama/ollama/releases/download/{OLLAMA_RUNTIME_DEFAULT_VERSION}/ollama-windows-amd64.zip",
)
OLLAMA_RUNTIME_SHA256 = os.environ.get(
    "LMO_OLLAMA_RUNTIME_SHA256",
    "d52aea2d323bdd324bf66a4b1226844aa5fb665cc5974fbcceceda1ce3d934eb"
    if OLLAMA_RUNTIME_DEFAULT_VERSION == "v0.40.10" and "LMO_OLLAMA_RUNTIME_DOWNLOAD_URL" not in os.environ else "",
).strip().lower()
OLLAMA_RUNTIME_EXPECTED_BYTES = runtime_archive_bytes(os.environ.get("LMO_OLLAMA_RUNTIME_EXPECTED_BYTES"))
OLLAMA_RUNTIME_FREE_SPACE_BUFFER_BYTES = DOWNLOAD_FREE_SPACE_BUFFER_BYTES
OLLAMA_RUNTIME_DOWNLOAD_CHUNK_BYTES = 1024 * 1024
try:
    OLLAMA_RUNTIME_MAX_ZIP_MEMBERS = int(os.environ.get("LMO_OLLAMA_RUNTIME_MAX_ZIP_MEMBERS", "5000"))
except ValueError:
    OLLAMA_RUNTIME_MAX_ZIP_MEMBERS = 5000
try:
    OLLAMA_RUNTIME_MAX_EXTRACTED_BYTES = int(os.environ.get("LMO_OLLAMA_RUNTIME_MAX_EXTRACTED_BYTES", str(8 * 1024 * 1024 * 1024)))
except ValueError:
    OLLAMA_RUNTIME_MAX_EXTRACTED_BYTES = 8 * 1024 * 1024 * 1024
DESKTOP_ACTION_TOKEN = os.environ.get("LMO_DESKTOP_ACTION_TOKEN", "").strip()
DESKTOP_ACTION_TOKEN_HEADER = "X-LMO-Desktop-Action-Token"
SUPPORT_EMAIL_WORK = "ecomarine@korea.kr"
SUPPORT_EMAIL_PERSONAL = "ecomarin@naver.com"
SUPPORT_EMAIL_PERSONAL_FROM = datetime(2027, 4, 1).date()
ANALYSIS_HEARTBEAT_SECONDS = 15
ANALYSIS_STALL_ERROR_SECONDS = 180
SUMMARY_PREPARATION_SECONDS = 300
ANALYSIS_STALL_ERROR_SECONDS_PREPROCESS = 600
ANALYSIS_STALL_ERROR_SECONDS_PREPARE = 300
ANALYSIS_STALL_ERROR_SECONDS_TRANSCRIBE = 600
ANALYSIS_DIARIZATION_TIMEOUT_MIN_SECONDS = 600
ANALYSIS_DIARIZATION_TIMEOUT_MAX_SECONDS = 7200
GENERATION_PROGRESS_TTL_SECONDS = 60 * 60
GENERATION_PROGRESS_MAX_ENTRIES = 128
DETAIL_SUMMARY_INPUT_CHANGED = "summary_input_changed"
DETAIL_TOPIC_INPUT_CHANGED = "topic_input_changed"
DETAIL_SPEAKER_INPUT_CHANGED = "speaker_input_changed"
DETAIL_REPORT_INPUT_CHANGED = "report_input_changed"
DETAIL_TOPIC_EMPTY_RESULT = "topic_generation_empty"
DETAIL_SPEAKER_EMPTY_RESULT = "speaker_context_generation_empty"
DETAIL_REPORT_EMPTY_RESULT = "meeting_report_generation_empty"
DETAIL_DIARIZATION_RUNTIME_ERROR = "diarization_runtime_error"
DETAIL_DIARIZATION_CANCELLED = "diarization_cancelled"
DETAIL_DIARIZATION_DEFERRED = "diarization_deferred"
GENERIC_SINGLE_TOPIC_TITLES = {"핵심 주제", "주요 주제", "전체 요약", "회의 요약", "전체 대화"}
ANALYSIS_CHECKPOINT_VERSION = 1
ANALYSIS_PIPELINE_VERSION = "2026-06-10-postprocessing-v2"
MAX_EXPORT_STEM_CHARS = 96
HWPX_REQUIRED_ENTRIES = {
    "mimetype",
    "META-INF/container.xml",
    "META-INF/manifest.xml",
    "version.xml",
    "Contents/content.hpf",
    "Contents/header.xml",
    "Contents/section0.xml",
    "settings.xml",
    "Preview/PrvText.txt",
}
DIARIZATION_WAVEFORM_SAMPLE_RATE = 16000
DIARIZATION_WAVEFORM_CHANNELS = 1
DIARIZATION_WAVEFORM_BYTES_PER_SAMPLE = 4
SUMMARY_4B_MEMORY_THRESHOLD_GB = 15.5
RECOVERABLE_SOURCE_EXTENSIONS = {
    ".aac",
    ".avi",
    ".flac",
    ".m4a",
    ".mkv",
    ".mov",
    ".mp3",
    ".mp4",
    ".ogg",
    ".wav",
    ".webm",
    ".wma",
}
AUDIO_EXTRACT_SOURCE_EXTENSIONS = RECOVERABLE_SOURCE_EXTENSIONS

app.add_middleware(UpdateActivityMiddleware, activity=UPDATE_REQUEST_ACTIVITY)
app.add_middleware(
    LocalEngineAuthMiddleware,
    enforcement_enabled=api_auth_enforcement_enabled,
    desktop_token=lambda: DESKTOP_ACTION_TOKEN,
    session_store=LOCAL_ENGINE_SESSION_STORE,
    allowed_origins=configured_exact_origins(),
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(configured_exact_origins()),
    allow_credentials=True,
    allow_methods=["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Accept", "Authorization", "Content-Type", "Range", DESKTOP_ACTION_TOKEN_HEADER],
    expose_headers=["Content-Disposition", "WWW-Authenticate", "Content-Range", "Accept-Ranges"],
)


def has_background_update_activity() -> bool:
    busy = ANALYSIS_JOBS.has_active()
    with GENERATION_STATUS_LOCK:
        busy = busy or bool(ACTIVE_GENERATIONS)
    for lock, statuses in (
        (MODEL_DOWNLOAD_STATUS_LOCK, MODEL_DOWNLOAD_STATUS),
        (OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK, OLLAMA_RUNTIME_DOWNLOAD_STATUS),
        (OLLAMA_PULL_STATUS_LOCK, OLLAMA_PULL_STATUS),
    ):
        with lock:
            busy = busy or any(bool(status.get("active")) for status in statuses.values())
    return busy


@app.get("/api/update-activity")
async def update_activity() -> JSONResponse:
    busy = UPDATE_REQUEST_ACTIVITY.is_active() or has_background_update_activity()
    return JSONResponse({"busy": busy}, headers={"Cache-Control": "no-store"})


def sse_event(payload: dict | str, event: str | None = None) -> str:
    lines = []
    if event:
        lines.append(f"event: {event}")
    if isinstance(payload, str):
        data = payload
    else:
        data = json.dumps(payload, ensure_ascii=False)
    lines.append(f"data: {data}")
    return "\n".join(lines) + "\n\n"


def make_analysis_heartbeat(last_progress: dict) -> dict:
    return {
        **last_progress,
        "type": "progress",
        "heartbeat": True,
    }


def _analysis_config_fingerprint(config: dict) -> str:
    diarization_config = dict(config.get("diarization", {}))
    # This controls when optional diarization runs, not how STT is produced.
    # Changing it must not discard a resumable transcription checkpoint.
    diarization_config.pop("generate_during_analysis", None)
    return build_config_fingerprint({
        "stt": config.get("stt", {}),
        "processing": config.get("processing", {}),
        "preprocessing": config.get("preprocessing", {}),
        "diarization": diarization_config,
    })


def _analysis_previous_config_fingerprint(config: dict) -> str:
    """Fingerprint used immediately before execution policy became resume-neutral."""
    return build_config_fingerprint({
        "stt": config.get("stt", {}),
        "processing": config.get("processing", {}),
        "preprocessing": config.get("preprocessing", {}),
        "diarization": config.get("diarization", {}),
    })


def _analysis_legacy_config_fingerprint(config: dict) -> str:
    return build_config_fingerprint({
        "stt": config.get("stt", {}),
        "processing": config.get("processing", {}),
        "preprocessing": config.get("preprocessing", {}),
        "diarization": config.get("diarization", {}),
        "summary": {
            "enabled": config.get("summary", {}).get("enabled", True),
            "model": config.get("summary", {}).get("model", ""),
        },
        "paths": {
            "stt_model": config.get("paths", {}).get("stt_model", ""),
            "diarization_model": config.get("paths", {}).get("diarization_model", ""),
            "llm_model": config.get("paths", {}).get("llm_model", ""),
        },
    })


def _analysis_prepared_legacy_config(config: dict) -> dict:
    prepared = copy.deepcopy(config)
    prepared.setdefault("stt", {})["selected_model"] = "faster-whisper-large-v3"
    try:
        stt_spec = get_model_spec("stt_faster_whisper")
        prepared.setdefault("paths", {})["stt_model"] = resolve_model_path(BASE_DIR, stt_spec)
    except Exception:
        pass
    try:
        diarization_spec = get_model_spec("diarization")
        if model_exists(BASE_DIR, diarization_spec):
            prepared.setdefault("paths", {})["diarization_model"] = resolve_model_path(BASE_DIR, diarization_spec)
    except Exception:
        pass
    return prepared


def _analysis_compatible_config_fingerprints(config: dict) -> set[str]:
    if config.get("stt", {}).get("selected_model") in COHERE_KEYS:
        return {_analysis_config_fingerprint(config)}
    prepared_legacy = _analysis_prepared_legacy_config(config)
    previous_auto = copy.deepcopy(config)
    previous_auto.setdefault("diarization", {})["generate_during_analysis"] = True
    previous_manual = copy.deepcopy(config)
    previous_manual.setdefault("diarization", {})["generate_during_analysis"] = False
    fingerprints = {
        _analysis_config_fingerprint(config),
        _analysis_previous_config_fingerprint(previous_auto),
        _analysis_previous_config_fingerprint(previous_manual),
        _analysis_legacy_config_fingerprint(config),
        _analysis_legacy_config_fingerprint(prepared_legacy),
    }
    if config.get("diarization", {}).get("enabled"):
        # The previous missing-model fallback wrote STT checkpoints with diarization disabled in the job copy.
        previous_missing_model = copy.deepcopy(config)
        previous_missing_model["diarization"]["enabled"] = False
        fingerprints.add(_analysis_config_fingerprint(previous_missing_model))
    return fingerprints


def _load_job_state(paths) -> dict:
    try:
        return load_json_checkpoint(paths.state_path) or {}
    except CorruptCheckpointError:
        return {}


def _write_job_state(paths, payload: dict) -> dict:
    state_path = os.path.abspath(paths.state_path)
    with JOB_STATE_LOCKS_LOCK:
        lock = JOB_STATE_LOCKS.setdefault(state_path, threading.RLock())
    with lock:
        current = _load_job_state(paths)
        merged = {
            **current,
            **payload,
            "updated_at": datetime.now().isoformat(),
        }
        atomic_write_json(paths.state_path, merged)
        return merged


def _estimate_diarization_waveform_mb(duration_seconds: float) -> float:
    if duration_seconds <= 0:
        return 0.0
    bytes_count = (
        duration_seconds
        * DIARIZATION_WAVEFORM_SAMPLE_RATE
        * DIARIZATION_WAVEFORM_CHANNELS
        * DIARIZATION_WAVEFORM_BYTES_PER_SAMPLE
    )
    return bytes_count / (1024 * 1024)


def _diarization_resource_decision(config: dict, source_wav_duration: float, requested_override: bool | None = None) -> dict:
    diarization_config = config.get("diarization", {})
    enabled = bool(diarization_config.get("enabled", False))
    requested = enabled if requested_override is None else bool(requested_override)
    max_duration = int(diarization_config.get("max_duration_seconds") or 0)
    max_waveform_mb = int(diarization_config.get("max_waveform_mb") or 0)
    estimated_waveform_mb = _estimate_diarization_waveform_mb(source_wav_duration)
    decision = {
        "requested": requested,
        "run": requested,
        "skipped": False,
        "skip_reason": "",
        "skip_message": "",
        "duration_seconds": float(source_wav_duration or 0.0),
        "estimated_waveform_mb": round(estimated_waveform_mb, 1),
        "max_duration_seconds": max_duration,
        "max_waveform_mb": max_waveform_mb,
    }
    if not requested:
        decision["run"] = False
        return decision
    if not diarization_config.get("auto_skip_long_audio", True):
        return decision
    if max_duration > 0 and source_wav_duration > max_duration:
        decision.update({
            "run": False,
            "skipped": True,
            "skip_reason": "duration_limit",
            "skip_message": "긴 음성 파일이라 참석자 구분은 제외하고 대화록을 먼저 저장했습니다.",
        })
        return decision
    if max_waveform_mb > 0 and estimated_waveform_mb > max_waveform_mb:
        decision.update({
            "run": False,
            "skipped": True,
            "skip_reason": "memory_limit",
            "skip_message": "음성 파일이 커서 참석자 구분은 제외하고 대화록을 먼저 저장했습니다.",
        })
    return decision


def _defer_diarization_decision(decision: dict) -> dict:
    deferred = {**decision}
    deferred.update({
        "run": False,
        "skipped": False,
        "deferred": True,
        "defer_reason": "manual",
        "defer_message": "참석자 구분은 회의 기록에서 별도로 실행할 수 있습니다.",
    })
    return deferred


def _source_not_preserved_diarization_decision(decision: dict) -> dict:
    skipped = {**decision}
    skipped.update({
        "run": False,
        "skipped": True,
        "deferred": False,
        "skip_reason": "source_not_preserved",
        "skip_message": "음성 파일 보존 설정이 꺼져 있어 참석자 구분은 별도로 실행할 수 없습니다. 필요하면 다시 분석해 주세요.",
        "defer_reason": "",
        "defer_message": "",
    })
    return skipped


def _failed_diarization_decision(decision: dict, message: str | None = None) -> dict:
    failed = {**decision}
    failed.update({
        "run": False,
        "skipped": True,
        "deferred": False,
        "skip_reason": "runtime_error",
        "skip_message": message or "참석자 구분 중 문제가 있어 회의록만 저장했습니다. 결과 화면에서 다시 실행할 수 있습니다.",
        "defer_reason": "",
        "defer_message": "",
    })
    return failed


def _can_defer_diarization_for_later(config: dict) -> bool:
    privacy_config = config.get("privacy", {})
    return bool(
        privacy_config.get("preserve_extracted_audio", False)
        or privacy_config.get("save_original_audio_copy", False)
    )


def _should_generate_diarization_during_analysis(config: dict) -> bool:
    diarization_config = config.get("diarization", {})
    return bool(diarization_config.get("enabled", False)) and bool(
        diarization_config.get("generate_during_analysis", False)
    )


def _apply_analysis_request_diarization_mode(config: dict, enabled: bool) -> dict:
    diarization = config.setdefault("diarization", {})
    diarization["generate_during_analysis"] = bool(enabled)
    if enabled:
        diarization["enabled"] = True
    return config


def _normalize_resume_file_size(value: int | None) -> int | None:
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _normalize_resume_last_modified(value: int | None) -> int | None:
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _analysis_source_key(
    filename: str | None, size: int | None, last_modified: int | None,
) -> AnalysisSourceKey | None:
    filename = filename or ""
    size = _normalize_resume_file_size(size)
    last_modified = _normalize_resume_last_modified(last_modified)
    if not filename.strip() or size is None or size <= 0 or last_modified is None or last_modified < 0:
        return None
    return filename, size, last_modified


def _stt_execution_fingerprint(model_path: str, device: str, chunk_seconds: int) -> str:
    payload = json.dumps(
        {
            "model_path": os.path.normcase(os.path.normpath(model_path)),
            "device": device,
            "chunk_seconds": int(chunk_seconds),
            "pipeline_version": ANALYSIS_PIPELINE_VERSION,
            "checkpoint_version": ANALYSIS_CHECKPOINT_VERSION,
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _preserved_analysis_resume_progress(state: dict, config: dict) -> dict:
    indices = state.get("completed_chunk_indices")
    if (
        not state.get("resume_supported")
        or state.get("stage") == "completed"
        or not isinstance(indices, list) or not indices
        or any(isinstance(index, bool) or not isinstance(index, int) or index < 0 for index in indices)
        or state.get("config_fingerprint") not in _analysis_compatible_config_fingerprints(config)
    ):
        return {}
    # This preserves discovery metadata only. Each STT file still has to pass its
    # input/config/execution/chunk validation before it can bypass transcription.
    return {
        key: copy.deepcopy(state[key])
        for key in (
            "chunk_count", "completed_chunk_indices", "stt_completed", "diarization_completed",
            "summary_completed", "resume_supported", "last_progress",
        )
        if key in state
    }


def _seed_analysis_job_state(
    *,
    job_id: str,
    config: dict,
    source_filename: str | None,
    source_size: int | None,
    source_last_modified: int | None,
    resume_requested: bool,
    hotwords_fingerprint: str = "",
) -> None:
    temp_dir = resolve_config_path(config["paths"]["temp_dir"])
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    ensure_job_checkpoint_dirs(checkpoint_paths)
    previous = _load_job_state(checkpoint_paths)
    same_source_metadata = (
        str(previous.get("source_filename") or "") == str(source_filename or "")
        and _normalize_resume_file_size(previous.get("source_size")) == _normalize_resume_file_size(source_size)
        and _normalize_resume_last_modified(previous.get("source_last_modified")) == _normalize_resume_last_modified(source_last_modified)
    )
    preserved_progress = (
        _preserved_analysis_resume_progress(previous, config)
        if resume_requested and same_source_metadata else {}
    )
    _write_job_state(checkpoint_paths, {
        "job_id": job_id,
        "source_file": source_filename or job_id,
        "source_filename": source_filename or "",
        "source_size": _normalize_resume_file_size(source_size),
        "source_last_modified": _normalize_resume_last_modified(source_last_modified),
        # Keep the cache's identity until the pipeline checks the actual input.
        # Relabeling old checkpoints with a new config could wrongly reuse audio.
        "config_fingerprint": previous.get("config_fingerprint") if previous else _analysis_config_fingerprint(config),
        "stt_hotwords_fingerprint": hotwords_fingerprint,
        "pipeline_version": ANALYSIS_PIPELINE_VERSION,
        "checkpoint_version": ANALYSIS_CHECKPOINT_VERSION,
        "resume_requested": bool(resume_requested),
        "stage": "uploaded",
        "cancelled": False,
        "failed": False,
        "chunk_count": 0,
        "completed_chunk_indices": [],
        "resume_supported": False,
        "cleanup_policy": "preserve_checkpoints",
        "last_progress": {
            "message": "업로드 파일 저장 완료",
            "progress": 0,
            "status": "processing",
        },
        "last_heartbeat_at": datetime.now().isoformat(),
        **preserved_progress,
    })


def _last_progress_snapshot(progress_payload: dict, state: dict | None = None) -> dict:
    state = state or {}
    snapshot = {
        "message": str(progress_payload.get("message") or ""),
        "progress": int(progress_payload.get("progress") or 0),
        "status": str(progress_payload.get("status") or ""),
        "transcript_ready": bool(progress_payload.get("transcript_ready") or state.get("transcript_ready")),
    }
    if "eta_seconds" in progress_payload:
        eta_seconds = progress_payload.get("eta_seconds")
        snapshot["eta_seconds"] = int(eta_seconds) if isinstance(eta_seconds, (int, float)) and eta_seconds >= 0 else None
    return snapshot


def _build_resume_candidate_payload(job_id: str, state: dict, hotwords_fingerprint: str | None = None) -> dict:
    progress_payload = state.get("last_progress") or {}
    completed_chunk_count = len(state.get("completed_chunk_indices") or [])
    candidate = {
        "job_id": job_id,
        "stage": state.get("stage") or "unknown",
        "updated_at": state.get("updated_at"),
        "created_at": state.get("created_at"),
        "resume_supported": bool(state.get("resume_supported")),
        "active": ANALYSIS_JOBS.has(job_id),
        "chunk_count": int(state.get("chunk_count") or 0),
        "completed_chunk_count": completed_chunk_count,
        "last_progress": _last_progress_snapshot(progress_payload, state),
    }
    if hotwords_fingerprint is not None:
        candidate["stt_hotwords_match"] = state.get("stt_hotwords_fingerprint", "") == hotwords_fingerprint
    return candidate


def _find_resume_candidates(
    *,
    config: dict,
    source_filename: str,
    source_size: int | None,
    source_last_modified: int | None,
    hotwords_fingerprint: str | None = None,
) -> list[dict]:
    temp_dir = resolve_config_path(config["paths"]["temp_dir"])
    jobs_root = os.path.join(os.path.abspath(temp_dir), "jobs")
    candidates: list[dict] = []
    active = ANALYSIS_JOBS.active_source(_analysis_source_key(source_filename, source_size, source_last_modified))
    active_job_id = None
    if active is not None:
        active_job_id, active_fingerprint = active
        paths = build_job_checkpoint_paths(temp_dir, active_job_id)
        state = _load_job_state(paths) or {"stage": "uploading"}
        candidate = _build_resume_candidate_payload(
            active_job_id, {**state, "stt_hotwords_fingerprint": active_fingerprint}, hotwords_fingerprint,
        )
        # The source reservation is authoritative even before a checkpoint exists.
        candidate["active"] = True
        candidates.append(candidate)
    if not os.path.isdir(jobs_root):
        return candidates

    expected_size = _normalize_resume_file_size(source_size)
    expected_last_modified = _normalize_resume_last_modified(source_last_modified)
    compatible_config_fingerprints = _analysis_compatible_config_fingerprints(config)
    for entry in os.scandir(jobs_root):
        if not entry.is_dir():
            continue
        job_id = entry.name
        if job_id == active_job_id:
            continue
        checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
        state = _load_job_state(checkpoint_paths)
        if not state:
            continue
        if state.get("stage") == "completed":
            continue
        if not state.get("resume_supported"):
            continue
        completed_chunk_count = len(state.get("completed_chunk_indices") or [])
        if completed_chunk_count <= 0:
            continue
        if state.get("config_fingerprint") not in compatible_config_fingerprints:
            continue
        if str(state.get("source_filename") or "") != source_filename:
            continue
        if expected_size is not None and _normalize_resume_file_size(state.get("source_size")) != expected_size:
            continue
        if (
            expected_last_modified is not None
            and _normalize_resume_last_modified(state.get("source_last_modified")) != expected_last_modified
        ):
            continue
        candidates.append(_build_resume_candidate_payload(job_id, state, hotwords_fingerprint))

    candidates.sort(
        key=lambda item: (
            int(item.get("completed_chunk_count") or 0),
            item.get("updated_at") or item.get("created_at") or "",
        ),
        reverse=True,
    )
    return candidates


def _build_analysis_draft_status(job_id: str, state: dict) -> dict:
    progress_payload = state.get("last_progress") or {}
    stage = str(state.get("stage") or "unknown")
    completed_chunk_count = len(state.get("completed_chunk_indices") or [])
    if state.get("cancelled"):
        status = "stopped" if state.get("cancel_action") == "stop" else "cancelled"
    elif state.get("failed"):
        status = "failed"
    elif stage == "completed":
        status = "completed"
    elif ANALYSIS_JOBS.has(job_id):
        status = "active"
    else:
        status = "stopped"
    return {
        "job_id": job_id,
        "status": status,
        "stage": stage,
        "active": ANALYSIS_JOBS.has(job_id),
        "resume_supported": bool(state.get("resume_supported")),
        "completed_chunk_count": completed_chunk_count,
        "updated_at": state.get("updated_at"),
        "created_at": state.get("created_at"),
        "source_filename": str(state.get("source_filename") or ""),
        "source_size": _normalize_resume_file_size(state.get("source_size")),
        "source_last_modified": _normalize_resume_last_modified(state.get("source_last_modified")),
        "last_progress": _last_progress_snapshot(progress_payload, state),
        "last_error": str(state.get("last_error") or ""),
    }


def _reset_checkpoint_root_for_new_run(paths, preserve_upload_path: str | None = None) -> None:
    if not os.path.isdir(paths.root_dir):
        return

    preserved_name = None
    if preserve_upload_path:
        try:
            preserved_name = os.path.basename(os.path.dirname(os.path.abspath(preserve_upload_path)))
        except OSError:
            preserved_name = None

    for child_name in os.listdir(paths.root_dir):
        if preserved_name and child_name == preserved_name:
            continue
        child_path = os.path.join(paths.root_dir, child_name)
        if os.path.isdir(child_path):
            shutil.rmtree(child_path, ignore_errors=True)
        else:
            try:
                os.remove(child_path)
            except FileNotFoundError:
                pass


def _record_analysis_heartbeat(job_id: str, progress_payload: dict) -> None:
    try:
        config = load_config()
        temp_dir = resolve_config_path(config["paths"]["temp_dir"])
        paths = build_job_checkpoint_paths(temp_dir, job_id)
        if not os.path.exists(paths.state_path):
            return
        last_progress = {
            "message": str(progress_payload.get("message") or ""),
            "progress": int(progress_payload.get("progress") or 0),
            "status": str(progress_payload.get("status") or ""),
        }
        if "eta_seconds" in progress_payload:
            eta_seconds = progress_payload.get("eta_seconds")
            last_progress["eta_seconds"] = (
                int(eta_seconds)
                if isinstance(eta_seconds, (int, float)) and eta_seconds >= 0
                else None
            )
        if "diarization_step_progress" in progress_payload:
            last_progress["diarization_step_progress"] = progress_payload["diarization_step_progress"]
        _write_job_state(paths, {
            "last_heartbeat_at": datetime.now().isoformat(),
            "last_progress": last_progress,
        })
    except Exception:
        logging.exception("Failed to record analysis heartbeat")


def _is_diarization_progress(last_progress: dict) -> bool:
    return last_progress.get("stage") == "diarization" or str(last_progress.get("message") or "").startswith("Speaker Diarization")


def get_analysis_stall_timeout_seconds(last_progress: dict) -> int:
    message = str(last_progress.get("message") or "")
    progress_value = int(last_progress.get("progress") or 0)
    if last_progress.get("stage") == "summary" and last_progress.get("summary_preparing") is True:
        # The readiness wait is followed by one model inventory request (up to five seconds).
        return SUMMARY_PREPARATION_SECONDS + ANALYSIS_HEARTBEAT_SECONDS
    if _is_diarization_progress(last_progress):
        duration = last_progress.get("total_audio_seconds")
        eta = last_progress.get("eta_seconds")
        if isinstance(duration, (int, float)) and not isinstance(duration, bool) and math.isfinite(duration) and duration > 0:
            eta = _initial_diarization_eta_seconds(min(duration, ANALYSIS_DIARIZATION_TIMEOUT_MAX_SECONDS))
        if not isinstance(eta, (int, float)) or isinstance(eta, bool) or not math.isfinite(eta) or eta <= 0:
            eta = 0
        return min(
            ANALYSIS_DIARIZATION_TIMEOUT_MAX_SECONDS,
            max(ANALYSIS_DIARIZATION_TIMEOUT_MIN_SECONDS, math.ceil(min(eta, ANALYSIS_DIARIZATION_TIMEOUT_MAX_SECONDS) * 2)),
        )
    if message.startswith("Converting to WAV"):
        return ANALYSIS_STALL_ERROR_SECONDS_PREPROCESS
    if message.startswith("Transcribing chunk"):
        return ANALYSIS_STALL_ERROR_SECONDS_TRANSCRIBE
    if progress_value <= 25 or message.startswith("Preparing audio chunks"):
        return ANALYSIS_STALL_ERROR_SECONDS_PREPARE
    return ANALYSIS_STALL_ERROR_SECONDS


@app.get("/api/probe")
async def local_engine_probe() -> dict:
    payload = build_probe_payload(pairing_available=LOCAL_ENGINE_BROWSER_APPROVAL.available or LOCAL_ENGINE_PAIRING.available)
    if LOCAL_ENGINE_BROWSER_APPROVAL.available:
        payload["pairing_mode"] = "browser-connection"
    return payload


@app.post("/api/pair/start")
async def start_local_engine_pairing(request: Request, payload: dict = Body(default={})) -> dict:
    try:
        if payload.get("mode") == "browser-connection":
            return LOCAL_ENGINE_BROWSER_APPROVAL.start(request.headers.get("origin", ""), str(payload.get("browser_token") or ""))
        return LOCAL_ENGINE_PAIRING.start(origin=request.headers.get("origin", ""))
    except PairingUnavailableError as exc:
        raise HTTPException(status_code=503, detail="pairing helper unavailable") from exc
    except PairingRateLimitError as exc:
        raise HTTPException(
            status_code=429,
            detail="pairing temporarily unavailable",
            headers={"Retry-After": "60"},
        ) from exc
    except PairingRejectedError as exc:
        raise HTTPException(status_code=403, detail="browser approval rejected") from exc


@app.post("/api/pair/complete")
async def complete_local_engine_pairing(request: Request, payload: dict = Body(...)) -> dict:
    pairing_id = str(payload.get("pairing_id") or "").strip()
    if payload.get("mode") == "browser-connection":
        try:
            result = LOCAL_ENGINE_BROWSER_APPROVAL.complete(pairing_id, request.headers.get("origin", ""))
            return result if result is not None else JSONResponse({"pending": True}, status_code=202)
        except PairingRejectedError as exc:
            raise HTTPException(status_code=403, detail="browser approval rejected or expired") from exc
        except (OSError, PairingUnavailableError) as exc:
            raise HTTPException(status_code=503, detail="browser approval unavailable") from exc
    code = str(payload.get("code") or "").strip()
    if not pairing_id or not code:
        raise HTTPException(status_code=400, detail="pairing information required")
    try:
        token, grant = LOCAL_ENGINE_PAIRING.complete(
            pairing_id=pairing_id,
            code=code,
            origin=request.headers.get("origin", ""),
        )
    except PairingRateLimitError as exc:
        raise HTTPException(status_code=429, detail="pairing temporarily unavailable") from exc
    except PairingRejectedError as exc:
        raise HTTPException(status_code=401, detail="pairing could not be completed") from exc
    return {
        "session_token": token,
        "expires_at": grant.expires_at,
        "capabilities": sorted(grant.capabilities),
    }


@app.post("/api/pair/restore")
async def restore_local_engine_browser(request: Request, payload: dict = Body(...)) -> dict:
    try:
        return LOCAL_ENGINE_BROWSER_APPROVAL.restore(str(payload.get("browser_token") or ""), request.headers.get("origin", ""))
    except PairingRejectedError as exc:
        raise HTTPException(status_code=401, detail="browser approval no longer valid") from exc
    except PairingUnavailableError as exc:
        raise HTTPException(status_code=503, detail="browser approval unavailable") from exc


@app.post("/api/pair/forget")
async def forget_local_engine_browser(request: Request, payload: dict = Body(...)) -> dict:
    try:
        LOCAL_ENGINE_BROWSER_APPROVAL.revoke(str(payload.get("browser_token") or ""), request.headers.get("origin", ""))
        return {"revoked": True}
    except PairingRejectedError as exc:
        raise HTTPException(status_code=401, detail="browser approval no longer valid") from exc
    except (OSError, PairingUnavailableError) as exc:
        raise HTTPException(status_code=503, detail="browser approval could not be removed") from exc


@app.post("/api/session/renew")
async def renew_local_engine_session(request: Request) -> dict:
    origin = request.headers.get("origin", "")
    token = bearer_token_from_headers(request.headers)
    grant = LOCAL_ENGINE_SESSION_STORE.refresh_if_valid(token, origin=origin)
    if grant is None:
        raise HTTPException(status_code=401, detail="local engine session expired")
    return {
        "session_token": token,
        "expires_at": grant.expires_at,
        "capabilities": sorted(grant.capabilities),
    }


@app.post("/api/session/revoke")
async def revoke_local_engine_session(request: Request) -> dict:
    origin = request.headers.get("origin", "")
    token = bearer_token_from_headers(request.headers)
    if not LOCAL_ENGINE_SESSION_STORE.revoke_if_valid(token, origin=origin):
        raise HTTPException(status_code=401, detail="local engine session expired")
    return {"revoked": True}


@app.post("/api/session/presence", status_code=204)
async def record_web_browser_presence(request: Request) -> Response:
    if not UPDATE_REQUEST_ACTIVITY.browser_presence_enabled():
        raise HTTPException(status_code=404, detail="browser presence unavailable")
    origin = request.headers.get("origin", "")
    token = bearer_token_from_headers(request.headers)
    # The middleware also allows a desktop action token. Presence is only a
    # lease for an authenticated web browser, never for that alternate token.
    grant = LOCAL_ENGINE_SESSION_STORE.validate(token, origin=origin)
    if grant is None:
        raise HTTPException(status_code=401, detail="local engine session expired")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 1024:
            raise HTTPException(status_code=413, detail="browser presence too large")
        body.extend(chunk)
    report = None
    if body:
        try:
            report = BrowserPresenceReport.from_json(json.loads(body))
        except (UnicodeError, ValueError) as exc:
            raise HTTPException(status_code=422, detail="invalid browser presence") from exc
    # Browser IDs survive the renewal of a session token. Sessions without a
    # browser approval ID remain isolated using their authenticated token digest.
    owner = (grant.origin, grant.browser_id or hashlib.sha256(token.encode("utf-8")).hexdigest())
    try:
        accepted = UPDATE_REQUEST_ACTIVITY.record_browser_presence(owner, report)
    except OverflowError as exc:
        raise HTTPException(status_code=429, detail="too many browser presence reports") from exc
    if not accepted:
        raise HTTPException(status_code=503, detail="local engine is stopping")
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@app.get("/api/health")
async def health_check() -> dict:
    return {
        "ok": True,
        "service": "NIFS AI Meeting API",
        "backend_dir": BASE_DIR,
        "python_executable": sys.executable,
        **({"runtime_id": _runtime_id} if _runtime_id else {}),
    }


@app.get("/api/settings")
async def get_settings() -> dict:
    config = load_config()
    return {
        "app_name": config.get("app_name"),
        "offline_mode": config.get("offline_mode", True),
        "analysis_mode": os.environ.get("ANALYSIS_MODE", "mock"),
        "paths": config.get("paths", {}),
        "processing": config.get("processing", {}),
        "preprocessing": config.get("preprocessing", {}),
        "privacy": config.get("privacy", {}),
        "summary": config.get("summary", {}),
        "diarization": config.get("diarization", {}),
        "stt": config.get("stt", {}),
    }


@app.patch("/api/settings")
async def update_settings(payload: dict = Body(...)) -> dict:
    with CONFIG_LOCK:
        config = load_config()

        if "processing" in payload:
            processing = payload["processing"] or {}
            if "enable_long_audio_chunking" in processing:
                config.setdefault("processing", {})["enable_long_audio_chunking"] = bool(processing["enable_long_audio_chunking"])
            if "long_audio_chunk_seconds" in processing:
                chunk_seconds = int(processing["long_audio_chunk_seconds"])
                if chunk_seconds < 10 or chunk_seconds > 3600:
                    raise HTTPException(status_code=400, detail="long_audio_chunk_seconds must be between 10 and 3600")
                config.setdefault("processing", {})["long_audio_chunk_seconds"] = chunk_seconds

        if "preprocessing" in payload:
            preprocessing = payload["preprocessing"] or {}
            target = config.setdefault("preprocessing", {})
            if "enabled" in preprocessing:
                target["enabled"] = bool(preprocessing["enabled"])
            if "normalize_audio" in preprocessing:
                target["normalize_audio"] = bool(preprocessing["normalize_audio"])
            if "normalization_mode" in preprocessing:
                mode = str(preprocessing["normalization_mode"]).lower()
                if mode not in {"auto", "loudnorm", "dynaudnorm", "speechnorm"}:
                    raise HTTPException(status_code=400, detail="preprocessing.normalization_mode must be auto, loudnorm, dynaudnorm, or speechnorm")
                target["normalization_mode"] = mode

        if "diarization" in payload:
            diarization = payload["diarization"] or {}
            target = config.setdefault("diarization", {})
            if "enabled" in diarization:
                target["enabled"] = bool(diarization["enabled"])
            if "generate_during_analysis" in diarization:
                generate_during_analysis = bool(diarization["generate_during_analysis"])
                target["generate_during_analysis"] = generate_during_analysis
                if generate_during_analysis:
                    target["enabled"] = True

        if "stt" in payload:
            stt = payload["stt"] or {}
            config.setdefault("stt", {})["selected_model"] = "faster-whisper-large-v3"
            if "device" in stt:
                device = str(stt["device"])
                if device not in {"cpu", "cuda"}:
                    raise HTTPException(status_code=400, detail="stt.device must be cpu or cuda")
                config.setdefault("stt", {})["device"] = device

        if "summary" in payload:
            summary = payload["summary"] or {}
            target = config.setdefault("summary", {})
            if "provider" in summary:
                provider = str(summary["provider"]).strip().lower()
                if provider not in {"ollama"}:
                    raise HTTPException(status_code=400, detail="summary.provider must be ollama")
                target["provider"] = provider
            if "model" in summary:
                model = _validate_local_summary_model_name(str(summary["model"]))
                target["model"] = model
                add_summary_user_model(config, model)

        if "privacy" in payload:
            privacy = payload["privacy"] or {}
            privacy_config = config.setdefault("privacy", {})
            if "preserve_extracted_audio" in privacy:
                privacy_config["preserve_extracted_audio"] = bool(privacy["preserve_extracted_audio"])
            if "auto_save_hwpx_copy" in privacy:
                privacy_config["auto_save_hwpx_copy"] = bool(privacy["auto_save_hwpx_copy"])
            if "auto_save_audio_copy" in privacy:
                privacy_config["auto_save_audio_copy"] = bool(privacy["auto_save_audio_copy"])
            if not privacy_config.get("preserve_extracted_audio", True):
                privacy_config["auto_save_audio_copy"] = False

        save_config(config)
    return await get_settings()


@app.get("/api/models/status")
async def models_status() -> dict:
    try:
        config = load_config()
        status, stt_device_status, ollama_connection = await asyncio.gather(
            asyncio.to_thread(get_model_status, BASE_DIR, config, start_ollama=False),
            asyncio.to_thread(get_stt_device_status),
            asyncio.to_thread(_ollama_connection_status),
        )
        summary_readiness = _summary_model_readiness_from_status(config, status, ollama_connection)
        installed_keys = {model.get("key") for model in status.get("models", []) if model.get("installed")}
        selected_device = config.get("stt", {}).get("device", "cpu")
        diarization_enabled = bool(config.get("diarization", {}).get("enabled", False))
        diarization_during_analysis = _should_generate_diarization_during_analysis(config)
        memory_gb = _system_memory_gb()
        for model in status.get("models", []):
            key = model.get("key")
            if key in {"stt_faster_whisper", *COHERE_REVISIONS}:
                # The unqualified analysis contract used by older clients defaults to Whisper.
                model["required"] = key == "stt_faster_whisper"
                model["removable"] = bool(model.get("installed") and _speech_weight(key))
            elif key == "diarization":
                model["required"] = diarization_during_analysis and not DESKTOP_ACTION_TOKEN
        required_models = [model for model in status.get("models", []) if model.get("required")]
        status["ready"] = all(model.get("installed") for model in required_models)
        other_models_ready = all(
            model.get("installed") for model in required_models if model.get("key") != "stt_faster_whisper"
        )
        status["nano_stt_ready"] = NANO_STT_KEY in installed_keys and other_models_ready
        status["full_stt_ready"] = FULL_STT_KEY in installed_keys and other_models_ready
        status["selected_stt_model"] = "faster-whisper-large-v3"
        status["selected_stt_device"] = selected_device
        status["stt_hotwords_supported"] = True
        # The web app checks key terms against the token budget before uploading a file (N3-WR-1).
        status["stt_hotwords_check_supported"] = True
        status["diarization_enabled"] = diarization_enabled
        status["diarization_generate_during_analysis"] = diarization_during_analysis
        status["summary_ready"] = bool(summary_readiness.get("ready"))
        status["summary_status"] = summary_readiness.get("status")
        status["summary_reason"] = summary_readiness.get("reason", "")
        status["summary_message"] = summary_readiness.get("message", "")
        status["system_profile"] = {"memory_gb": memory_gb}
        status["summary_model_recommendation"] = _summary_model_recommendation(config, memory_gb)
        status["stt_device_status"] = stt_device_status
        status["ollama_runtime_status"] = _ollama_runtime_snapshot()
        status["ollama_connection"] = ollama_connection
        if selected_device == "cuda" and not stt_device_status.get("gpu_usable"):
            status["ready"] = False
            errors = list(status.get("errors") or [])
            errors.append(stt_device_status.get("gpu_reason") or "GPU 가속 조건이 아직 준비되지 않았습니다.")
            status["errors"] = errors
        return status
    except Exception as exc:
        logging.exception("Failed to inspect model status")
        return {
            "ready": False,
            "models": [],
            "errors": [
                f"모델 상태를 확인하지 못했습니다. 앱을 다시 실행해 주세요. 계속되면 {with_josa(BRAND_NAME, '을/를')} 다시 설치해 주세요.",
                str(exc),
            ],
        }


def _system_memory_gb() -> float | None:
    try:
        if sys.platform.startswith("win"):
            import ctypes

            class MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = MemoryStatusEx()
            status.dwLength = ctypes.sizeof(MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return round(status.ullTotalPhys / (1024 ** 3), 1)
            return None
        if hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            return round((pages * page_size) / (1024 ** 3), 1)
    except Exception:
        return None
    return None


def _ollama_connection_status(timeout_seconds: int = 3) -> dict:
    executable_available = ollama_executable_available()
    embedded_executable = find_embedded_ollama_executable()
    executable_path = find_ollama_executable() if executable_available else ""
    source = "none"
    if executable_available:
        source = "managed" if using_embedded_ollama() else "system"

    server_ready = False
    if executable_available:
        try:
            server_ready = bool(probe_ollama_server(timeout_seconds))
        except Exception:
            server_ready = False

    if not executable_available:
        status = "missing"
    elif source == "managed" and server_ready:
        status = "managed_ready"
    elif source == "managed" and is_embedded_ollama_running():
        status = "managed_starting"
    elif source == "managed":
        status = "managed_stopped"
    elif server_ready:
        status = "system_ready"
    else:
        status = "system_stopped"

    return {
        "status": status,
        "source": source,
        "executable_available": executable_available,
        "server_ready": server_ready,
        # Starting a managed runtime is allowed only for an explicit model action;
        # this status probe itself must remain side-effect free.
        "can_auto_start": source == "managed",
        "managed_runtime_available": bool(embedded_executable),
        "executable_path": executable_path,
    }


def _summary_model_recommendation(config: dict, memory_gb: float | None) -> dict:
    option_models = [
        option.get("model", "")
        for option in get_summary_model_options(config)
        if option.get("model")
    ]
    if "gemma4:e4b" in option_models and memory_gb is not None and memory_gb >= SUMMARY_4B_MEMORY_THRESHOLD_GB:
        memory_label = f"약 {round(memory_gb):g}GB"
        return {
            "model": "gemma4:e4b",
            "basis": "memory",
            "message": f"이 PC 메모리는 {memory_label}입니다. 4B를 권장합니다. 속도나 저장 공간이 걱정되면 2B를 선택하세요.",
        }

    fallback_model = DEFAULT_SUMMARY_MODEL if DEFAULT_SUMMARY_MODEL in option_models else (option_models[0] if option_models else DEFAULT_SUMMARY_MODEL)
    message = (
        "PC 메모리를 확인하지 못해 가벼운 2B 모델을 권장합니다."
        if memory_gb is None
        else f"이 PC 메모리는 약 {round(memory_gb):g}GB입니다. 2B를 권장합니다. 여유가 충분하면 4B도 선택할 수 있습니다."
    )
    return {
        "model": fallback_model,
        "basis": "memory",
        "message": message,
    }


def _validate_ollama_model_name(model_name: str) -> str:
    model_name = normalize_summary_model_name(model_name)
    if not model_name:
        raise HTTPException(status_code=400, detail="model is required")
    if model_name.startswith("-") or any(character.isspace() for character in model_name):
        raise HTTPException(status_code=400, detail="model must be a valid Ollama model name")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}", model_name):
        raise HTTPException(status_code=400, detail="model must be a valid Ollama model name")
    return model_name


def _validate_local_summary_model_name(model_name: str) -> str:
    """A model to use or download for summaries; cloud models would send meeting text to ollama.com.

    Removing or checking a model keeps the plain validator, so a cloud model added earlier can still be removed.
    """
    model_name = _validate_ollama_model_name(model_name)
    if is_cloud_ollama_model(model_name):
        raise HTTPException(status_code=400, detail="summary_model_not_local")
    return model_name


DOWNLOADABLE_MODEL_KEYS = {"stt_faster_whisper", *COHERE_REVISIONS}
STT_EXECUTION = SpeechExecutionGate()


def _validate_downloadable_model_key(model_key: str) -> str:
    model_key = (model_key or "").strip()
    if model_key not in DOWNLOADABLE_MODEL_KEYS:
        raise HTTPException(status_code=400, detail="이 모델은 앱에서 직접 받을 수 없습니다.")
    spec = get_model_spec(model_key)
    if spec.gated or spec.requires_token or not spec.repo_id:
        raise HTTPException(status_code=400, detail="이 모델은 관리자가 직접 준비해야 합니다.")
    return model_key


def _directory_size_bytes(path: str) -> int:
    root = Path(path)
    if not root.exists():
        return 0
    if root.is_file():
        try:
            return root.stat().st_size
        except OSError:
            return 0
    total = 0
    for child in root.rglob("*"):
        if not child.is_file():
            continue
        try:
            total += child.stat().st_size
        except OSError:
            continue
    return total


def _parse_iso_datetime(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


def _model_download_progress(model_key: str, target_path: str, started_at: str | None, active: bool, initial_bytes: int = 0) -> dict:
    expected_bytes = MODEL_DOWNLOAD_EXPECTED_BYTES.get(model_key, 0)
    downloaded_bytes = _directory_size_bytes(target_path) if target_path else 0
    progress_percent = None
    eta_seconds = None
    if expected_bytes > 0:
        capped_bytes = min(downloaded_bytes, expected_bytes)
        progress_percent = round((capped_bytes / expected_bytes) * 100, 1)
        if active and progress_percent >= 100:
            progress_percent = 99.9
        started = _parse_iso_datetime(started_at)
        if active and started and downloaded_bytes > 0:
            elapsed_seconds = max((datetime.now() - started).total_seconds(), 1)
            bytes_per_second = max(0, downloaded_bytes - initial_bytes) / elapsed_seconds
            remaining_bytes = max(expected_bytes - downloaded_bytes, 0)
            if bytes_per_second > 0 and remaining_bytes > 0:
                eta_seconds = int(remaining_bytes / bytes_per_second)
    return {
        "downloaded_bytes": downloaded_bytes,
        "expected_bytes": expected_bytes,
        "progress_percent": progress_percent,
        "eta_seconds": eta_seconds,
    }


def _model_download_snapshot(model_key: str) -> dict:
    with MODEL_DOWNLOAD_STATUS_LOCK:
        status = dict(MODEL_DOWNLOAD_STATUS.get(model_key) or {})
    if status:
        status.update(_model_download_progress(
            model_key,
            str(status.get("target_path") or ""),
            str(status.get("started_at") or ""),
            bool(status.get("active")),
            int(status.get("initial_bytes") or 0),
        ))
        # The pinned HF client reuses completed files. It restarts a partial file.
        status["can_resume"] = False
        return status
    return {
        "key": model_key,
        "active": False,
        "status": "idle",
        "message": "",
        "target_path": "",
        "started_at": "",
        "updated_at": "",
        "error": "",
        "downloaded_bytes": 0,
        "expected_bytes": MODEL_DOWNLOAD_EXPECTED_BYTES.get(model_key, 0),
        "progress_percent": None,
        "eta_seconds": None,
    }


def _set_model_download_status(model_key: str, **updates) -> dict:
    now = datetime.now().isoformat()
    with MODEL_DOWNLOAD_STATUS_LOCK:
        current = dict(MODEL_DOWNLOAD_STATUS.get(model_key) or {"key": model_key})
        current.update(updates)
        current["key"] = model_key
        current["updated_at"] = now
        MODEL_DOWNLOAD_STATUS[model_key] = current
        return dict(current)


def _model_download_cancel_requested(model_key: str) -> bool:
    with MODEL_DOWNLOAD_STATUS_LOCK:
        current = dict(MODEL_DOWNLOAD_STATUS.get(model_key) or {})
    return bool(current.get("cancel_requested"))


def _mark_model_download_cancelled(model_key: str, target_path: str, message: str = "중지됨") -> dict:
    return _set_model_download_status(
        model_key,
        active=False,
        status="cancelled",
        message=message,
        target_path=target_path,
        error="",
        cancel_requested=False,
    )


def _request_model_download_stop(model_key: str) -> dict:
    model_key = _validate_downloadable_model_key(model_key)
    with MODEL_DOWNLOAD_STATUS_LOCK:
        current = dict(MODEL_DOWNLOAD_STATUS.get(model_key) or {})
        if not current.get("active"):
            return _model_download_snapshot(model_key)
        current.update({
            "active": True,
            "status": "cancelling",
            "message": "중지하는 중입니다.",
            "cancel_requested": True,
            "updated_at": datetime.now().isoformat(),
        })
        MODEL_DOWNLOAD_STATUS[model_key] = current
    return _model_download_snapshot(model_key)


def _download_huggingface_snapshot(repo_id: str, target_dir: str, model_key: str = "stt_faster_whisper") -> None:
    # The HF client can block inside a network read. An owned worker makes Stop prompt.
    command = ([sys.executable, "--download-model"] if getattr(sys, "frozen", False)
               else [sys.executable, "-B", str(Path(__file__).with_name("model_download_worker.py"))])
    if model_key in COHERE_REVISIONS:
        command += ["--revision", COHERE_REVISIONS[model_key]]
        for pattern in get_model_spec(model_key).marker_files:
            command += ["--allow", pattern]
    with tempfile.TemporaryDirectory(prefix="lmo-model-download-") as worker_dir, tempfile.TemporaryFile(mode="w+b") as output:
        error_file = Path(worker_dir) / "error.log"
        process, job = start_owned_process(
            [*command, "--repo", repo_id, "--target", target_dir, "--error-file", str(error_file)],
            stdout=output, stderr=subprocess.STDOUT, **hidden_subprocess_kwargs(),
        )
        try:
            while process.poll() is None:
                if _model_download_cancel_requested(model_key):
                    if job:
                        job.terminate_and_wait()
                    else:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=5)
                    raise InterruptedError("stopped")
                time.sleep(0.1)
            if process.returncode:
                if error_file.is_file():
                    raise RuntimeError(error_file.read_text(encoding="utf-8")[-4000:])
                output.seek(0, os.SEEK_END)
                output.seek(max(0, output.tell() - 4000))
                raise RuntimeError(output.read().decode("utf-8", errors="replace"))
        finally:
            if job:
                job.close()
            if process.poll() is not None:
                _discard_abandoned_model_downloads(model_key, target_dir)


def _discard_abandoned_model_downloads(model_key: str, target_dir: str) -> None:
    from model_download_worker import discard_abandoned_snapshot_transfers

    try:
        spec = get_model_spec(model_key)
        discard_abandoned_snapshot_transfers(target_dir, spec.marker_files)
    except OSError:
        logging.warning("Could not clean up an unfinished model transfer", exc_info=True)


def _support_contact_email(now: datetime | None = None) -> str:
    today = (now or datetime.now()).date()
    if today < SUPPORT_EMAIL_PERSONAL_FROM:
        return SUPPORT_EMAIL_WORK
    return SUPPORT_EMAIL_PERSONAL


def _download_blocked_message(subject: str, recovery_action: str) -> str:
    return "받지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요."


def _model_download_preflight(model_key: str, target_path: str) -> str:
    target = Path(target_path)
    try:
        target.mkdir(parents=True, exist_ok=True)
    except OSError:
        logging.exception("Failed to create model download directory")
        return "모델을 저장할 폴더를 만들지 못했습니다. 저장 위치 권한을 확인해 주세요"

    probe_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".download-check-", dir=target, delete=False) as handle:
            probe_path = Path(handle.name)
            handle.write(b"ok")
    except OSError:
        logging.exception("Failed to write model download probe")
        return "모델 폴더에 파일을 쓸 수 없습니다. 저장 위치 권한을 확인해 주세요"
    finally:
        if probe_path:
            try:
                probe_path.unlink(missing_ok=True)
            except OSError:
                pass

    expected_bytes = MODEL_DOWNLOAD_EXPECTED_BYTES.get(model_key, 0)
    if expected_bytes <= 0:
        return ""

    try:
        required_free_bytes = expected_bytes + MODEL_DOWNLOAD_FREE_SPACE_BUFFER_BYTES
        free_bytes = shutil.disk_usage(str(target)).free
    except OSError:
        return ""

    if free_bytes < required_free_bytes:
        required_gb = required_free_bytes / (1024 ** 3)
        free_gb = free_bytes / (1024 ** 3)
        return f"저장 공간이 부족합니다. 모델을 받으려면 약 {required_gb:.1f}GB가 필요하고, 현재 여유 공간은 약 {free_gb:.1f}GB입니다."
    return ""


def _run_model_download(model_key: str) -> None:
    spec = get_model_spec(model_key)
    target_path = resolve_model_path(BASE_DIR, spec)
    with MODEL_DOWNLOAD_STATUS_LOCK:
        if _model_download_cancel_requested(model_key):
            _mark_model_download_cancelled(model_key, target_path)
            return
        _set_model_download_status(
            model_key,
            active=True,
            status="running",
            message="모델을 받는 중입니다.",
            target_path=target_path,
            initial_bytes=_directory_size_bytes(target_path),
            started_at=datetime.now().isoformat(),
            error="",
            cancel_requested=False,
        )
    try:
        Path(target_path).mkdir(parents=True, exist_ok=True)
        if _model_download_cancel_requested(model_key):
            _mark_model_download_cancelled(model_key, target_path)
            return
        if model_key in COHERE_REVISIONS:
            _download_huggingface_snapshot(str(spec.repo_id), target_path, model_key)
        else:
            _download_huggingface_snapshot(str(spec.repo_id), target_path)
        if _model_download_cancel_requested(model_key):
            _mark_model_download_cancelled(model_key, target_path)
            return
        if not model_exists(BASE_DIR, spec):
            raise RuntimeError("Downloaded files did not include the required model markers.")
        _set_model_download_status(
            model_key,
            active=False,
            status="completed",
            message="받기 완료",
            target_path=target_path,
            error="",
            cancel_requested=False,
        )
    except Exception as exc:
        if _model_download_cancel_requested(model_key):
            _mark_model_download_cancelled(model_key, target_path)
            return
        logging.exception("Failed to download model %s", model_key)
        _set_model_download_status(
            model_key,
            active=False,
            status="failed",
            message=_download_blocked_message(f"{spec.label} 모델을", "모델 파일 준비를"),
            target_path=target_path,
            error=str(exc),
            cancel_requested=False,
        )


def _start_model_download(model_key: str) -> dict:
    model_key = _validate_downloadable_model_key(model_key)
    if model_key in COHERE_REVISIONS:
        _require_cohere_runtime(model_key)
    spec = get_model_spec(model_key)
    target_path = resolve_model_path(BASE_DIR, spec)

    with MODEL_DOWNLOAD_STATUS_LOCK:
        current = dict(MODEL_DOWNLOAD_STATUS.get(model_key) or {})
        if current.get("active"):
            return _model_download_snapshot(model_key)

        _discard_abandoned_model_downloads(model_key, target_path)
        installed = model_exists(BASE_DIR, spec)
        if installed and current.get("status") == "completed" and current.get("download_id"):
            return _model_download_snapshot(model_key)
        preflight_error = "" if installed else _model_download_preflight(model_key, target_path)
        if installed or preflight_error:
            _set_model_download_status(
                model_key, active=False, status="completed" if installed else "failed",
                message="준비됨" if installed else preflight_error,
                target_path=target_path, started_at=datetime.now().isoformat(),
                download_id=uuid4().hex,
                ollama_follow_up_claimed=False,
                error=preflight_error, cancel_requested=False,
            )
            return _model_download_snapshot(model_key)
        MODEL_DOWNLOAD_STATUS[model_key] = {
            "key": model_key,
            "active": True,
            "status": "starting",
            "message": "",
            "target_path": target_path,
            "started_at": datetime.now().isoformat(),
            "download_id": uuid4().hex,
            "updated_at": datetime.now().isoformat(),
            "error": "",
            "cancel_requested": False,
        }

    UPDATE_REQUEST_ACTIVITY.start_background(_run_model_download, model_key)
    return _model_download_snapshot(model_key)


def _ollama_runtime_target_candidates() -> list[Path]:
    return [
        get_portable_ollama_runtime_dir(),
        get_local_ollama_runtime_dir(),
    ]


def _ollama_runtime_default_target() -> Path:
    candidates = _ollama_runtime_target_candidates()
    return candidates[0] if candidates else Path(BASE_DIR) / "runtime" / "ollama"


def _check_ollama_runtime_partial_write_access(part: Path, data_path: Path) -> None:
    for path in (data_path, part.with_suffix(part.suffix + ".json")):
        if path.exists():
            # Opening without truncation detects Windows permissions and sharing locks.
            with path.open("r+b"):
                pass


def _ollama_runtime_download_targets() -> list[tuple[Path, int]]:
    targets = []
    for target in _ollama_runtime_target_candidates():
        part = target / ".download" / "ollama-windows-amd64.zip.part"
        downloaded_bytes = 0
        try:
            # Older builds only renamed the bytes, leaving their identity beside the .part path.
            data_path = part if part.exists() else part.with_suffix("")
            if data_path.is_file():
                _check_first_runtime_install_folder(target)
                _check_ollama_runtime_partial_write_access(part, data_path)
                downloaded_bytes = partial_size(
                    part, OLLAMA_RUNTIME_DOWNLOAD_URL, OLLAMA_RUNTIME_SHA256, OLLAMA_RUNTIME_EXPECTED_BYTES,
                    data_path=data_path,
                )
        except (OSError, RuntimeInstallFolderConflict):
            pass
        targets.append((target, downloaded_bytes))
    return sorted(targets, key=lambda candidate: candidate[1], reverse=True)


def _ollama_runtime_download_progress(
    downloaded_bytes: int,
    expected_bytes: int,
    started_at: str | None,
    active: bool,
    initial_bytes: int = 0,
) -> dict:
    progress_percent = None
    eta_seconds = None
    if expected_bytes > 0:
        progress_percent = round((min(downloaded_bytes, expected_bytes) / expected_bytes) * 100, 1)
        if active and progress_percent >= 100:
            progress_percent = 99.9
        started = _parse_iso_datetime(started_at)
        if active and started and downloaded_bytes > 0:
            elapsed_seconds = max((datetime.now() - started).total_seconds(), 1)
            bytes_per_second = max(0, downloaded_bytes - initial_bytes) / elapsed_seconds
            remaining_bytes = max(expected_bytes - downloaded_bytes, 0)
            if bytes_per_second > 0 and remaining_bytes > 0:
                eta_seconds = int(remaining_bytes / bytes_per_second)
    return {
        "downloaded_bytes": downloaded_bytes,
        "expected_bytes": expected_bytes,
        "progress_percent": progress_percent,
        "eta_seconds": eta_seconds,
    }


def _ollama_runtime_snapshot() -> dict:
    with OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
        status = dict(OLLAMA_RUNTIME_DOWNLOAD_STATUS.get(OLLAMA_RUNTIME_DOWNLOAD_KEY) or {})
    if status:
        status.update(_ollama_runtime_download_progress(
            int(status.get("downloaded_bytes") or 0),
            int(status.get("expected_bytes") or OLLAMA_RUNTIME_EXPECTED_BYTES),
            str(status.get("started_at") or ""),
            bool(status.get("active")),
            int(status.get("initial_bytes") or 0),
        ))
        status["available"] = bool(find_embedded_ollama_executable())
        status["executable_path"] = find_embedded_ollama_executable()
        status.setdefault("update_required", False)
        part = Path(str(status.get("target_path") or _ollama_runtime_default_target())) / ".download" / "ollama-windows-amd64.zip.part"
        status["can_resume"] = (not status["available"] and not status.get("active") and not status.get("update") and
                                (status.get("status") == "cancelled" or bool(partial_size(part, OLLAMA_RUNTIME_DOWNLOAD_URL, OLLAMA_RUNTIME_SHA256, OLLAMA_RUNTIME_EXPECTED_BYTES))))
        return status

    embedded_executable = find_embedded_ollama_executable()
    if embedded_executable:
        return {
            "key": OLLAMA_RUNTIME_DOWNLOAD_KEY,
            "available": True,
            "active": False,
            "status": "completed",
            "message": "요약 프로그램이 준비되어 있습니다.",
            "target_path": str(Path(embedded_executable).parent),
            "executable_path": embedded_executable,
            "download_url": OLLAMA_RUNTIME_DOWNLOAD_URL,
            "started_at": "",
            "updated_at": "",
            "error": "",
            "downloaded_bytes": 0,
            "expected_bytes": OLLAMA_RUNTIME_EXPECTED_BYTES,
            "progress_percent": None,
            "eta_seconds": None,
            "cancel_requested": False,
            "update_required": False,
        }

    targets = _ollama_runtime_download_targets()
    target_path, downloaded_bytes = targets[0] if targets else (_ollama_runtime_default_target(), 0)
    progress_percent = None
    if downloaded_bytes:
        progress_percent = _ollama_runtime_download_progress(
            downloaded_bytes, OLLAMA_RUNTIME_EXPECTED_BYTES, None, False,
        )["progress_percent"]
    return {
        "key": OLLAMA_RUNTIME_DOWNLOAD_KEY,
        "available": False,
        "active": False,
        "status": "idle",
        "message": "",
        "target_path": str(target_path),
        "executable_path": "",
        "download_url": OLLAMA_RUNTIME_DOWNLOAD_URL,
        "started_at": "",
        "updated_at": "",
        "error": "",
        "downloaded_bytes": downloaded_bytes,
        "expected_bytes": OLLAMA_RUNTIME_EXPECTED_BYTES,
        "progress_percent": progress_percent,
        "eta_seconds": None,
        "cancel_requested": False,
        "update_required": False,
        "can_resume": bool(downloaded_bytes),
    }


def _set_ollama_runtime_download_status(**updates) -> dict:
    now = datetime.now().isoformat()
    with OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
        current = dict(OLLAMA_RUNTIME_DOWNLOAD_STATUS.get(OLLAMA_RUNTIME_DOWNLOAD_KEY) or _ollama_runtime_snapshot())
        current.update(updates)
        current["key"] = OLLAMA_RUNTIME_DOWNLOAD_KEY
        current["updated_at"] = now
        current.setdefault("download_url", OLLAMA_RUNTIME_DOWNLOAD_URL)
        current.setdefault("update_required", False)
        OLLAMA_RUNTIME_DOWNLOAD_STATUS[OLLAMA_RUNTIME_DOWNLOAD_KEY] = current
        return dict(current)


def _ollama_runtime_cancel_requested() -> bool:
    with OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
        current = dict(OLLAMA_RUNTIME_DOWNLOAD_STATUS.get(OLLAMA_RUNTIME_DOWNLOAD_KEY) or {})
    return bool(current.get("cancel_requested"))


def _mark_ollama_runtime_cancelled(target_path: str, message: str = "중지됨") -> dict:
    return _set_ollama_runtime_download_status(
        available=bool(find_embedded_ollama_executable()),
        active=False,
        status="cancelled",
        message=message,
        target_path=target_path,
        executable_path=find_embedded_ollama_executable(),
        error="",
        cancel_requested=False,
    )


def _request_ollama_runtime_download_stop() -> dict:
    with OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
        current = dict(OLLAMA_RUNTIME_DOWNLOAD_STATUS.get(OLLAMA_RUNTIME_DOWNLOAD_KEY) or {})
        if not current.get("active"):
            return _ollama_runtime_snapshot()
        current.update({
            "active": True,
            "status": "cancelling",
            "message": "중지하는 중입니다.",
            "cancel_requested": True,
            "updated_at": datetime.now().isoformat(),
        })
        OLLAMA_RUNTIME_DOWNLOAD_STATUS[OLLAMA_RUNTIME_DOWNLOAD_KEY] = current
    return _ollama_runtime_snapshot()


def _ollama_runtime_download_preflight(target_path: Path, *, update: bool = False) -> str:
    try:
        target_path.mkdir(parents=True, exist_ok=True)
    except OSError:
        logging.exception("Failed to create summary runtime download directory")
        return "요약 프로그램 저장 폴더를 만들지 못했습니다. 저장 위치 권한을 확인해 주세요"

    try:
        probe_dirs = [target_path]
        if not update:
            download_dir = target_path / ".download"
            if download_dir.is_dir():
                _check_first_runtime_install_folder(target_path)
                part = download_dir / "ollama-windows-amd64.zip.part"
                _check_ollama_runtime_partial_write_access(part, part)
                probe_dirs.append(download_dir)
        for probe_dir in probe_dirs:
            with tempfile.NamedTemporaryFile(prefix=".download-check-", dir=probe_dir) as handle:
                handle.write(b"ok")
    except OSError:
        logging.exception("Failed to write summary runtime download probe")
        return "요약 프로그램 저장 폴더에 파일을 쓸 수 없습니다. 저장 위치 권한을 확인해 주세요"

    try:
        required_free_bytes = (
            runtime_download_peak_bytes(OLLAMA_RUNTIME_EXPECTED_BYTES)
            + OLLAMA_RUNTIME_FREE_SPACE_BUFFER_BYTES
        )
        if not update:
            part = target_path / ".download" / "ollama-windows-amd64.zip.part"
            required_free_bytes -= partial_size(
                part, OLLAMA_RUNTIME_DOWNLOAD_URL, OLLAMA_RUNTIME_SHA256, OLLAMA_RUNTIME_EXPECTED_BYTES
            )
        free_bytes = shutil.disk_usage(str(target_path)).free
    except OSError:
        return ""

    if free_bytes < required_free_bytes:
        required_gb = required_free_bytes / (1024 ** 3)
        free_gb = free_bytes / (1024 ** 3)
        return f"저장 공간이 부족합니다. 요약 프로그램을 받으려면 약 {required_gb:.1f}GB가 필요하고, 현재 여유 공간은 약 {free_gb:.1f}GB입니다."
    return ""


def _resolve_ollama_runtime_download_target() -> tuple[Path, str]:
    errors: list[str] = []
    targets = _ollama_runtime_download_targets()
    for target_path, _ in targets:
        try:
            # A stopped extraction can occupy the space that preflight needs.
            _prepare_first_runtime_download_cache(target_path)
            error = _ollama_runtime_download_preflight(target_path)
        except RuntimeInstallFolderConflict as exc:
            error = str(exc)
        except OSError:
            error = "이전 다운로드의 임시 파일을 정리하지 못했습니다. 폴더 접근 권한을 확인한 뒤 다시 받아 주세요."
        if not error:
            return target_path, ""
        errors.append(f"{target_path}: {error}")
    fallback = targets[0][0] if targets else _ollama_runtime_default_target()
    detail = " / ".join(errors)
    return fallback, f"요약 프로그램을 저장할 위치를 준비하지 못했습니다. {detail}"


class RuntimeInstallFolderConflict(RuntimeError):
    """The first installer cannot establish ownership of existing files."""

    def __init__(self, target: Path):
        super().__init__(f"기존 파일이 있어 요약 프로그램을 설치하지 못했습니다. 앱을 닫고 “{target}” 폴더를 "
                         "다른 이름으로 보관한 뒤 앱에서 다시 받아 주세요.")


def _check_first_runtime_install_folder(target: Path) -> None:
    try:
        checked_runtime_path(target, _ollama_runtime_target_candidates())
    except RuntimeError as exc:
        raise RuntimeInstallFolderConflict(target) from exc
    if not target.exists():
        return
    download = target / ".download"
    for entry in target.iterdir():
        if entry == target / "README.txt" and entry.is_file():
            continue
        if entry != download or not entry.is_dir():
            raise RuntimeInstallFolderConflict(target)
        archive = "ollama-windows-amd64.zip"
        for cached in download.iterdir():
            if cached == download / "extracted" and cached.is_dir():
                continue
            if (
                cached.name not in (archive, archive + ".part", archive + ".part.json")
                or not cached.is_file()
                or cached.lstat().st_nlink > 1
            ):
                raise RuntimeInstallFolderConflict(target)


def _prepare_first_runtime_download_cache(target: Path) -> None:
    _check_first_runtime_install_folder(target)
    download = target / ".download"
    extract = download / "extracted"
    if extract.exists():
        shutil.rmtree(extract)
    # Older versions renamed the verified part before extraction. Restore its
    # original name so the downloader checks the pinned identity and full hash.
    finished = download / "ollama-windows-amd64.zip"
    part = finished.with_suffix(".zip.part")
    if finished.exists() and not part.exists():
        finished.rename(part)


def _install_extracted_ollama_runtime(extract_dir: Path, target_dir: Path, download_dir: Path) -> str:
    if download_dir != target_dir / ".download" or extract_dir != download_dir / "extracted":
        raise RuntimeError("Unexpected runtime download directory.")
    _check_first_runtime_install_folder(target_dir)
    executable_candidates = [candidate for candidate in extract_dir.rglob("ollama.exe") if candidate.is_file()]
    if len(executable_candidates) != 1:
        raise RuntimeError("Downloaded archive must contain exactly one Ollama executable.")

    source_dir = executable_candidates[0].parent
    readme = target_dir / "README.txt"
    with tempfile.TemporaryDirectory(prefix=".ollama-install-", dir=target_dir.parent) as staging:
        bundle = Path(staging) / "bundle"
        source_dir.rename(bundle)
        if readme.exists():
            shutil.copy2(readme, bundle / readme.name)
        # The first install has no prior executable or server to stop/restart.
        # Stage outside the target so the same-volume rename publishes the EXE
        # and its libraries together and a denied rename can restore .download.
        with managed_ollama_update_lock():
            return replace_runtime_bundle(
                bundle, target_dir, allowed_targets=_ollama_runtime_target_candidates(),
                stop=lambda: None, start_and_verify=lambda: None, restart_original=lambda: None,
                cancelled=_ollama_runtime_cancel_requested,
            )


def _safe_extract_zip(archive: zipfile.ZipFile, extract_dir: Path) -> None:
    extract_root = extract_dir.resolve()
    members = archive.infolist()
    if len(members) > OLLAMA_RUNTIME_MAX_ZIP_MEMBERS:
        raise RuntimeError("Downloaded archive contains too many files.")
    total_uncompressed_bytes = 0
    for member in members:
        if (member.external_attr >> 16) & 0o170000 == 0o120000:
            raise RuntimeError("Downloaded archive contains a symbolic link.")
        total_uncompressed_bytes += max(0, int(member.file_size))
        if total_uncompressed_bytes > OLLAMA_RUNTIME_MAX_EXTRACTED_BYTES:
            raise RuntimeError("Downloaded archive is too large after extraction.")
        target_path = (extract_dir / member.filename).resolve()
        if target_path != extract_root and not str(target_path).lower().startswith(str(extract_root).lower() + os.sep):
            raise RuntimeError("Downloaded archive contains an unsafe path.")
    # The installed-size estimate is based on an earlier build. Once we have
    # the actual ZIP, check its declared expansion on the staging volume.
    if shutil.disk_usage(extract_dir.parent).free < total_uncompressed_bytes + OLLAMA_RUNTIME_FREE_SPACE_BUFFER_BYTES:
        raise OSError(errno.ENOSPC, "요약 프로그램의 압축을 풀 저장 공간이 부족합니다.")
    if archive.testzip():
        raise RuntimeError("Downloaded archive failed integrity validation.")
    archive.extractall(extract_dir)


def _download_ollama_runtime_zip(target_path: Path, zip_part_path: Path) -> None:
    initial_bytes = partial_size(zip_part_path, OLLAMA_RUNTIME_DOWNLOAD_URL, OLLAMA_RUNTIME_SHA256, OLLAMA_RUNTIME_EXPECTED_BYTES)

    def progress(downloaded_bytes, expected_bytes):
        _set_ollama_runtime_download_status(
            active=True,
            status="running",
            message="AI 모델 사용에 필요한 파일을 받는 중입니다.",
            target_path=str(target_path),
            executable_path="",
            error="",
            expected_bytes=expected_bytes,
            downloaded_bytes=downloaded_bytes,
            initial_bytes=initial_bytes if downloaded_bytes >= initial_bytes else 0,
        )

    download_pinned_file(
        zip_part_path, url=OLLAMA_RUNTIME_DOWNLOAD_URL, sha256=OLLAMA_RUNTIME_SHA256,
        expected_bytes=OLLAMA_RUNTIME_EXPECTED_BYTES, cancelled=_ollama_runtime_cancel_requested,
        progress=progress, chunk_bytes=OLLAMA_RUNTIME_DOWNLOAD_CHUNK_BYTES,
    )


def _run_ollama_runtime_download(target_path: Path) -> None:
    download_dir = target_path / ".download"
    zip_part_path = download_dir / "ollama-windows-amd64.zip.part"
    extract_dir = download_dir / "extracted"
    try:
        if _ollama_runtime_cancel_requested():
            _mark_ollama_runtime_cancelled(str(target_path))
            return

        _prepare_first_runtime_download_cache(target_path)
        download_dir.mkdir(parents=True, exist_ok=True)

        _download_ollama_runtime_zip(target_path, zip_part_path)
        if _ollama_runtime_cancel_requested():
            _mark_ollama_runtime_cancelled(str(target_path))
            return

        _set_ollama_runtime_download_status(
            active=True,
            status="extracting",
            message="요약 프로그램 파일을 설치하는 중입니다.",
            target_path=str(target_path),
            error="",
        )
        with zipfile.ZipFile(zip_part_path) as archive:
            _safe_extract_zip(archive, extract_dir)

        if _ollama_runtime_cancel_requested():
            _mark_ollama_runtime_cancelled(str(target_path))
            return

        executable_path = _install_extracted_ollama_runtime(extract_dir, target_path, download_dir)
        _set_ollama_runtime_download_status(
            available=True,
            active=False,
            status="completed",
            message="요약 프로그램 받기가 완료되었습니다. 준비 상태 확인을 눌러 모델 상태를 다시 확인해 주세요.",
            target_path=str(target_path),
            executable_path=executable_path,
            error="",
            cancel_requested=False,
        )
    except InterruptedError:
        _mark_ollama_runtime_cancelled(str(target_path))
    except Exception as exc:
        if _ollama_runtime_cancel_requested() and not isinstance(exc, RuntimeRecoveryError):
            _mark_ollama_runtime_cancelled(str(target_path))
            return
        logging.exception("Failed to download Ollama runtime")
        message = _download_blocked_message("요약 프로그램을", "요약 프로그램 파일 준비를")
        if isinstance(exc, RuntimeInstallFolderConflict):
            message = str(exc)
        elif isinstance(exc, RuntimeRecoveryError):
            message = f"이전 폴더를 자동 복구하지 못했습니다. 앱을 닫고 보관된 폴더 “{exc.backup}”를 확인해 주세요."
        elif isinstance(exc, OSError) and (exc.errno == errno.ENOSPC or getattr(exc, "winerror", None) == 112):
            message = "요약 프로그램을 저장할 공간이 부족합니다. 여유 공간을 확보한 뒤 다시 받아 주세요."
        _set_ollama_runtime_download_status(
            available=bool(find_embedded_ollama_executable()),
            active=False,
            status="failed",
            message=message,
            target_path=str(target_path),
            executable_path=find_embedded_ollama_executable(),
            error=str(exc),
            cancel_requested=False,
        )


def _runtime_update_active() -> bool:
    with OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
        state = OLLAMA_RUNTIME_DOWNLOAD_STATUS.get(OLLAMA_RUNTIME_DOWNLOAD_KEY) or {}
        return bool(state.get("active") and state.get("update"))


def _raise_if_runtime_updating() -> None:
    if _runtime_update_active():
        raise HTTPException(status_code=409, detail="요약 프로그램 업데이트가 끝난 뒤 다시 시도해 주세요.")


def _runtime_update_failure(exc: Exception) -> tuple[str, str]:
    if isinstance(exc, RuntimeOwnershipError):
        return "runtime_in_use", "다른 앱이 요약 프로그램을 사용 중입니다. 해당 앱을 닫은 뒤 다시 업데이트해 주세요."
    if isinstance(exc, PermissionError):
        return "permission_denied", "요약 프로그램 폴더에 접근하지 못했습니다. 실행 중인 앱과 폴더 권한을 확인한 뒤 다시 업데이트해 주세요."
    if isinstance(exc, OSError) and (exc.errno == errno.ENOSPC or getattr(exc, "winerror", None) == 112):
        return "insufficient_space", "요약 프로그램을 저장할 공간이 부족합니다. 여유 공간을 확보한 뒤 다시 업데이트해 주세요."
    if isinstance(exc, zipfile.BadZipFile) or any(text in str(exc).lower() for text in ("checksum", "archive", "unexpected version")):
        return "invalid_download", "받은 요약 프로그램 파일을 확인하지 못했습니다. 다시 업데이트해 주세요."
    if isinstance(exc, urllib.error.HTTPError) and exc.code == 404:
        return "download_unavailable", "요약 프로그램 업데이트 파일을 찾지 못했습니다. 잠시 뒤 다시 시도해 주세요."
    if isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError)):
        return "network_error", "요약 프로그램을 받지 못했습니다. 인터넷 연결을 확인한 뒤 다시 업데이트해 주세요."
    if "automatic recovery failed" in str(exc):
        return "recovery_failed", "업데이트 복구를 완료하지 못했습니다. 앱을 닫고 보존된 이전 프로그램 폴더를 확인해 주세요."
    return "runtime_update_failed", "요약 프로그램 업데이트를 완료하지 못했습니다. 기존 프로그램은 보존했습니다. 다시 시도해 주세요."


def _run_ollama_runtime_update(target_path: Path) -> None:
    work_dir: Path | None = None
    try:
        target_path = checked_runtime_path(target_path, _ollama_runtime_target_candidates())
        work_dir = Path(tempfile.mkdtemp(prefix=f".{target_path.name}-update-", dir=target_path.parent))
        zip_part_path = work_dir / "runtime.zip.part"
        _download_ollama_runtime_zip(target_path, zip_part_path)
        if _ollama_runtime_cancel_requested():
            raise InterruptedError("cancelled")
        _set_ollama_runtime_download_status(status="extracting", message="요약 프로그램 파일을 확인하고 있습니다.")
        extract_dir = work_dir / "extracted"
        with zipfile.ZipFile(zip_part_path) as archive:
            _safe_extract_zip(archive, extract_dir)
        executable_candidates = [item for item in extract_dir.rglob("ollama.exe") if item.is_file()]
        if len(executable_candidates) != 1:
            raise RuntimeError("Downloaded archive must contain exactly one Ollama executable.")
        source = executable_candidates[0].parent
        # Check the staged binary before touching the currently installed bundle.
        version = subprocess.run(
            [str(source / "ollama.exe"), "--version"], capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=30,
            env=ollama_subprocess_env(), **hidden_subprocess_kwargs(),
        )
        expected = OLLAMA_RUNTIME_DEFAULT_VERSION.removeprefix("v")
        if version.returncode != 0 or not re.search(rf"(?<![\d.]){re.escape(expected)}(?![\d.])", version.stdout + version.stderr):
            raise RuntimeError("Downloaded summary program has an unexpected version.")
        if _ollama_runtime_cancel_requested():
            raise InterruptedError("cancelled")
        _set_ollama_runtime_download_status(status="installing", message="요약 프로그램을 업데이트하고 있습니다.")
        with managed_ollama_update_lock():
            executable = replace_runtime_bundle(
                source, target_path, allowed_targets=_ollama_runtime_target_candidates(),
                stop=stop_managed_ollama_for_update,
                start_and_verify=lambda: verify_managed_ollama_version(expected),
                restart_original=lambda: verify_managed_ollama_version(),
                cancelled=_ollama_runtime_cancel_requested,
            )
        _set_ollama_runtime_download_status(
            active=False, status="completed", available=True, executable_path=executable,
            message="요약 프로그램을 업데이트했습니다. 모델 받기를 다시 눌러 주세요.",
            error="", error_code="", update_required=False, cancel_requested=False,
        )
        with OLLAMA_PULL_STATUS_LOCK:
            for state in OLLAMA_PULL_STATUS.values():
                if state.get("error_code") == "runtime_update_required" and not state.get("active"):
                    state.update(status="idle", message="", error="", error_code="")
    except InterruptedError:
        _mark_ollama_runtime_cancelled(str(target_path), "요약 프로그램 업데이트를 중지했습니다.")
    except Exception as exc:
        logging.exception("Failed to update app-managed Ollama runtime")
        code, message = _runtime_update_failure(exc)
        if _ollama_runtime_cancel_requested() and code != "recovery_failed":
            _mark_ollama_runtime_cancelled(str(target_path), "요약 프로그램 업데이트를 중지했습니다.")
            return
        _set_ollama_runtime_download_status(
            active=False, status="failed", available=bool(find_embedded_ollama_executable()),
            executable_path=find_embedded_ollama_executable(), message=message,
            error=str(exc), error_code=code, cancel_requested=False,
        )
    finally:
        if work_dir is not None:
            try:
                shutil.rmtree(work_dir)
            except OSError:
                logging.warning("Could not remove runtime update staging directory %s", work_dir)


def _claim_ollama_speech_follow_up(speech_download_id: str) -> bool:
    with MODEL_DOWNLOAD_STATUS_LOCK:
        speech = next((status for status in MODEL_DOWNLOAD_STATUS.values()
                       if status.get("download_id") == speech_download_id), None)
        if speech is None or speech.get("status") != "completed":
            raise HTTPException(status_code=409, detail="완료된 음성 모델 받기 요청을 확인하지 못했습니다.")
        if speech.get("ollama_follow_up_claimed"):
            return False
        # Consume the automatic request even if the caller never sees the reply or later stops it.
        speech["ollama_follow_up_claimed"] = True
        return True


def _start_ollama_runtime_download(update: bool = False, *, speech_download_id: str | None = None) -> dict:
    # All admissions use the same lock. Generation callers already hold their
    # status lock, so preserve that order here to avoid an inverted acquisition.
    with GENERATION_STATUS_LOCK, OLLAMA_MAINTENANCE_LOCK:
        if speech_download_id is not None:
            if update:
                raise HTTPException(status_code=400, detail="음성 모델 받기 요청으로 요약 프로그램을 업데이트할 수 없습니다.")
            if not _claim_ollama_speech_follow_up(speech_download_id):
                return _ollama_runtime_snapshot()
        if update:
            with OLLAMA_PULL_STATUS_LOCK:
                pulls_active = any(item.get("active") for item in OLLAMA_PULL_STATUS.values())
            if pulls_active or ACTIVE_GENERATIONS or ANALYSIS_JOBS.has_active():
                raise HTTPException(status_code=409, detail="분석·요약·모델 받기가 끝난 뒤 요약 프로그램을 업데이트해 주세요.")
        return _admit_ollama_runtime_download(update)


def _admit_ollama_runtime_download(update: bool = False) -> dict:
    with OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
        current = dict(OLLAMA_RUNTIME_DOWNLOAD_STATUS.get(OLLAMA_RUNTIME_DOWNLOAD_KEY) or {})
        if current.get("active"):
            return _ollama_runtime_snapshot()

    embedded_executable = find_embedded_ollama_executable()
    if embedded_executable and not update:
        _set_ollama_runtime_download_status(
            available=True,
            active=False,
            status="completed",
            message="요약 프로그램이 이미 준비되어 있습니다.",
            target_path=str(Path(embedded_executable).parent),
            executable_path=embedded_executable,
            started_at=datetime.now().isoformat(),
            error="",
            cancel_requested=False,
        )
        return _ollama_runtime_snapshot()

    if update:
        if not embedded_executable:
            _set_ollama_runtime_download_status(
                active=False, status="failed", error_code="system_runtime_update_required",
                message="PC에 설치한 Ollama를 공식 설치 프로그램으로 업데이트한 뒤 모델 받기를 다시 눌러 주세요.",
            )
            return _ollama_runtime_snapshot()
        target_path = Path(embedded_executable).parent
        try:
            target_path = checked_runtime_path(target_path, _ollama_runtime_target_candidates())
            preflight_error = _ollama_runtime_download_preflight(target_path, update=True)
        except (OSError, RuntimeError) as exc:
            _, preflight_error = _runtime_update_failure(exc)
    else:
        target_path, preflight_error = _resolve_ollama_runtime_download_target()
    if preflight_error:
        _set_ollama_runtime_download_status(
            available=bool(embedded_executable),
            active=False,
            status="failed",
            message=preflight_error,
            target_path=str(target_path),
            executable_path="",
            started_at=datetime.now().isoformat(),
            error=preflight_error,
            cancel_requested=False,
        )
        return _ollama_runtime_snapshot()

    with OLLAMA_RUNTIME_DOWNLOAD_STATUS_LOCK:
        current = dict(OLLAMA_RUNTIME_DOWNLOAD_STATUS.get(OLLAMA_RUNTIME_DOWNLOAD_KEY) or {})
        if current.get("active"):
            return _ollama_runtime_snapshot()
        OLLAMA_RUNTIME_DOWNLOAD_STATUS[OLLAMA_RUNTIME_DOWNLOAD_KEY] = {
            "key": OLLAMA_RUNTIME_DOWNLOAD_KEY,
            "available": bool(embedded_executable),
            "update": update,
            "update_required": bool(current.get("update_required")),
            "active": True,
            "status": "starting",
            "message": "요약 프로그램 받기를 시작합니다.",
            "target_path": str(target_path),
            "executable_path": "",
            "download_url": OLLAMA_RUNTIME_DOWNLOAD_URL,
            "started_at": datetime.now().isoformat(),
            "updated_at": datetime.now().isoformat(),
            "error": "",
            "downloaded_bytes": 0,
            "expected_bytes": OLLAMA_RUNTIME_EXPECTED_BYTES,
            "progress_percent": None,
            "eta_seconds": None,
            "cancel_requested": False,
        }

    UPDATE_REQUEST_ACTIVITY.start_background(_run_ollama_runtime_update if update else _run_ollama_runtime_download, target_path)
    return _ollama_runtime_snapshot()


def _ollama_executable_available() -> bool:
    return ollama_executable_available()


def _ollama_pull_snapshot(model_name: str) -> dict:
    with OLLAMA_PULL_STATUS_LOCK:
        status = dict(OLLAMA_PULL_STATUS.get(model_name) or {})
    if status:
        status["can_resume"] = not status.get("active") and (status.get("status") == "cancelled" or
            (status.get("status") == "failed" and float(status.get("progress_percent") or 0) > 0 and
             status.get("error_code") not in {"runtime_update_required", "model_not_found", "ollama_missing"}))
        return status
    return {
        "model": model_name,
        "active": False,
        "status": "idle",
        "message": "",
        "started_at": "",
        "updated_at": "",
        "exit_code": None,
        "progress_percent": None,
        "eta_seconds": None,
    }


def _set_ollama_pull_status(model_name: str, **updates) -> dict:
    now = datetime.now().isoformat()
    with OLLAMA_PULL_STATUS_LOCK:
        current = dict(OLLAMA_PULL_STATUS.get(model_name) or {"model": model_name})
        current.update(updates)
        current["model"] = model_name
        current["updated_at"] = now
        OLLAMA_PULL_STATUS[model_name] = current
        return dict(current)


def _ollama_pull_cancel_requested(model_name: str) -> bool:
    with OLLAMA_PULL_STATUS_LOCK:
        current = dict(OLLAMA_PULL_STATUS.get(model_name) or {})
    return bool(current.get("cancel_requested"))


def _parse_ollama_progress_percent(text: str) -> float | None:
    matches = re.findall(r"(\d+(?:\.\d+)?)\s*%", text or "")
    if not matches:
        return None
    try:
        return max(0.0, min(100.0, float(matches[-1])))
    except ValueError:
        return None


def _estimate_pull_eta_seconds(started_at: str | None, progress_percent: float | None) -> int | None:
    if progress_percent is None or progress_percent <= 0 or progress_percent >= 100:
        return None
    started = _parse_iso_datetime(started_at)
    if not started:
        return None
    elapsed_seconds = max((datetime.now() - started).total_seconds(), 1)
    estimated_total_seconds = elapsed_seconds / (progress_percent / 100)
    remaining_seconds = max(estimated_total_seconds - elapsed_seconds, 0)
    return int(remaining_seconds) if remaining_seconds > 0 else None


def _update_ollama_pull_progress_from_output(model_name: str, text: str) -> None:
    progress_percent = _parse_ollama_progress_percent(text)
    if progress_percent is None:
        return
    with OLLAMA_PULL_STATUS_LOCK:
        current = dict(OLLAMA_PULL_STATUS.get(model_name) or {})
    eta_seconds = _estimate_pull_eta_seconds(str(current.get("started_at") or ""), progress_percent)
    _set_ollama_pull_status(
        model_name,
        progress_percent=round(progress_percent, 1),
        eta_seconds=eta_seconds,
    )


def _read_process_output(pipe, output_queue: "queue.Queue[str]", stopped: threading.Event) -> None:
    try:
        # Popen text mode translates both CR progress updates and CRLF to LF.
        while not stopped.is_set() and (line := pipe.readline(4096)):
            while not stopped.is_set():
                try:
                    output_queue.put(line, timeout=0.2)
                    break
                except queue.Full:
                    continue
    finally:
        try:
            pipe.close()
        except Exception:
            pass


def _request_ollama_pull_stop(model_name: str) -> dict:
    model_name = _validate_ollama_model_name(model_name)
    process = None
    with OLLAMA_PULL_STATUS_LOCK:
        current = dict(OLLAMA_PULL_STATUS.get(model_name) or {})
        if not current.get("active"):
            return _ollama_pull_snapshot(model_name)
        current.update({
            "active": True,
            "status": "cancelling",
            "message": "중지하는 중입니다.",
            "cancel_requested": True,
            "updated_at": datetime.now().isoformat(),
        })
        OLLAMA_PULL_STATUS[model_name] = current
        process = OLLAMA_PULL_PROCESSES.get(model_name)
    if process and process.poll() is None:
        try:
            process.terminate()
        except Exception:
            logging.exception("Failed to terminate Ollama pull process for %s", model_name)
    return _ollama_pull_snapshot(model_name)


def _remember_summary_model(model_name: str, *, managed_by_app: bool = False) -> None:
    with CONFIG_LOCK:
        config = load_config()
        add_summary_user_model(config, model_name, managed_by_app=managed_by_app)
        save_config(config)


def _ollama_pull_failure(output: str) -> tuple[str, str]:
    if re.search(r"requires\s+a\s+newer\s+version\s+of\s+ollama", output, re.IGNORECASE):
        _set_ollama_runtime_download_status(update_required=True)
        return "runtime_update_required", "요약 프로그램을 업데이트한 뒤 모델 받기를 다시 눌러 주세요."
    lower = output.lower()
    if "permission denied" in lower or "access is denied" in lower:
        return "permission_denied", "모델 저장 폴더에 접근하지 못했습니다. 폴더 권한을 확인한 뒤 다시 받아 주세요."
    if "no space left" in lower or "not enough space" in lower:
        return "insufficient_space", "모델을 저장할 공간이 부족합니다. 여유 공간을 확보한 뒤 다시 받아 주세요."
    if any(text in lower for text in ("manifest does not exist", "model not found", "file does not exist", "pull model manifest: 404")):
        return "model_not_found", "이 모델을 찾지 못했습니다. 검색 결과에서 다른 모델을 선택해 주세요."
    if any(text in lower for text in ("timeout", "connection", "no such host", "network", "tls", "eof")):
        return "network_error", "모델을 받지 못했습니다. 인터넷 연결을 확인한 뒤 다시 받아 주세요."
    return "model_download_failed", "모델을 받지 못했습니다. 다시 시도해 주세요."


def _run_ollama_pull(model_name: str) -> None:
    started_at = datetime.now().isoformat()
    with OLLAMA_PULL_STATUS_LOCK:
        current = dict(OLLAMA_PULL_STATUS.get(model_name) or {"model": model_name})
        if current.get("cancel_requested"):
            current.update({
                "model": model_name,
                "active": False,
                "status": "cancelled",
                "message": "중지됨",
                "started_at": current.get("started_at") or started_at,
                "updated_at": started_at,
                "exit_code": None,
                "error": "",
                "cancel_requested": False,
                "eta_seconds": None,
            })
            OLLAMA_PULL_STATUS[model_name] = current
            return
        current.update({
            "model": model_name,
            "active": True,
            "status": "running",
            "message": "받는 중",
            "started_at": current.get("started_at") or started_at,
            "updated_at": started_at,
            "exit_code": None,
            "error": "",
            "error_code": "",
            "cancel_requested": False,
            "progress_percent": None,
            "eta_seconds": None,
        })
        OLLAMA_PULL_STATUS[model_name] = current
    process = None
    stop_reader = threading.Event()
    try:
        ready = ensure_ollama_server_running(timeout_seconds=15)
        if _ollama_pull_cancel_requested(model_name):
            _set_ollama_pull_status(
                model_name,
                active=False,
                status="cancelled",
                message="중지됨",
                updated_at=datetime.now().isoformat(),
                exit_code=None,
                error="",
                cancel_requested=False,
                eta_seconds=None,
            )
            return
        if not ready:
            failure = failure_for_code("server_unreachable")
            _set_ollama_pull_status(
                model_name, active=False, status="failed", error_code=failure.code,
                message=failure.user_message, error=failure.user_message, exit_code=None,
            )
            return
        process = subprocess.Popen(
            [find_ollama_executable(), "pull", model_name],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=ollama_subprocess_env(),
            **hidden_subprocess_kwargs(),
        )
        with OLLAMA_PULL_STATUS_LOCK:
            OLLAMA_PULL_PROCESSES[model_name] = process

        output_queue: "queue.Queue[str]" = queue.Queue(maxsize=32)
        reader_thread = None
        if process.stdout is not None:
            reader_thread = threading.Thread(target=_read_process_output, args=(process.stdout, output_queue, stop_reader), daemon=True)
            reader_thread.start()

        output = ""
        terminate_requested_at: float | None = None
        exit_seen_at: float | None = None
        while True:
            try:
                line = output_queue.get(timeout=0.2)
                output = (output + line)[-4000:]
                _update_ollama_pull_progress_from_output(model_name, line)
                exit_seen_at = None
            except queue.Empty:
                # A subprocess can leave its pipe open in a descendant. Drain
                # pending lines without ever joining a reader blocked on put().
                if process.poll() is not None:
                    if reader_thread is None or not reader_thread.is_alive():
                        if output_queue.empty():
                            break
                    elif exit_seen_at is None:
                        exit_seen_at = time.monotonic()
                    elif time.monotonic() - exit_seen_at >= 1:
                        break

            if _ollama_pull_cancel_requested(model_name) and process.poll() is None:
                if terminate_requested_at is None:
                    terminate_requested_at = time.monotonic()
                    try:
                        process.terminate()
                    except Exception:
                        logging.exception("Failed to terminate Ollama pull process for %s", model_name)
                elif time.monotonic() - terminate_requested_at > 5:
                    try:
                        process.kill()
                    except Exception:
                        logging.exception("Failed to kill Ollama pull process for %s", model_name)

        return_code = process.wait()
        output = output.strip()
        if _ollama_pull_cancel_requested(model_name):
            _set_ollama_pull_status(
                model_name,
                active=False,
                status="cancelled",
                message="중지됨",
                exit_code=return_code,
                error="",
                output=output,
                cancel_requested=False,
            )
        elif return_code == 0:
            _set_ollama_runtime_download_status(update_required=False)
            _set_ollama_pull_status(
                model_name,
                active=False,
                status="completed",
                message="받기 완료",
                exit_code=return_code,
                output=output,
                progress_percent=100,
                eta_seconds=0,
                cancel_requested=False,
            )
        else:
            error_code, message = _ollama_pull_failure(output)
            _set_ollama_pull_status(
                model_name,
                active=False,
                status="failed",
                message=message,
                error_code=error_code,
                exit_code=return_code,
                error=output,
                cancel_requested=False,
            )
    except FileNotFoundError:
        _set_ollama_pull_status(
            model_name,
            active=False,
            status="failed",
            message=(
                "요약 프로그램(Ollama)을 찾지 못했습니다. 요약 프로그램을 설치한 뒤 준비 상태 확인을 눌러 주세요. "
                f"설치 페이지가 열리지 않으면 {_support_contact_email()}으로 문의해 주세요."
            ),
            exit_code=None,
            error="ollama executable not found",
            cancel_requested=False,
        )
    except Exception as exc:
        if _ollama_pull_cancel_requested(model_name):
            _set_ollama_pull_status(
                model_name,
                active=False,
                status="cancelled",
                message="중지됨",
                exit_code=None,
                error="",
                cancel_requested=False,
            )
            return
        logging.exception("Failed to pull Ollama model %s", model_name)
        error_code, message = _ollama_pull_failure(str(exc))
        _set_ollama_pull_status(
            model_name,
            active=False,
            status="failed",
            message=message,
            error_code=error_code,
            exit_code=None,
            error=str(exc),
            cancel_requested=False,
        )
    finally:
        stop_reader.set()
        with OLLAMA_PULL_STATUS_LOCK:
            if OLLAMA_PULL_PROCESSES.get(model_name) is process:
                OLLAMA_PULL_PROCESSES.pop(model_name, None)


def _ollama_model_exists_strict(model_name: str) -> bool:
    try:
        if not ensure_ollama_server_running(timeout_seconds=10):
            raise failure_for_code("server_unreachable")
        completed = subprocess.run(
            [find_ollama_executable(), "list"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=ollama_subprocess_env(),
            timeout=15,
            **hidden_subprocess_kwargs(),
        )
    except Exception as exc:
        logging.exception("Failed to inspect Ollama models")
        raise _generation_http_exception(exc, "model_status")

    output = "\n".join(part.strip() for part in (completed.stdout, completed.stderr) if part and part.strip())
    if completed.returncode != 0:
        raise _generation_http_exception(
            subprocess.CalledProcessError(
                completed.returncode,
                [find_ollama_executable(), "list"],
                output=completed.stdout,
                stderr=completed.stderr,
            ),
            "model_status",
        )

    return any(line.split(maxsplit=1)[0] == model_name for line in completed.stdout.splitlines()[1:] if line.split())


def _remove_ollama_model(model_name: str, replacement_model: str = "") -> dict:
    def _assert_removable(config: dict) -> str:
        configured_model = normalize_summary_model_name(config.get("summary", {}).get("model") or DEFAULT_SUMMARY_MODEL)
        visible_model_names = set(get_summary_option_models(config))
        if model_name not in visible_model_names:
            raise HTTPException(
                status_code=403,
                detail="이 앱의 요약 모델 목록에 있는 모델만 PC에서 삭제할 수 있습니다. 다른 Ollama 모델은 Ollama 앱이나 명령어에서 관리해 주세요.",
            )
        if model_name == configured_model:
            replacement = normalize_summary_model_name(replacement_model)
            if not replacement or replacement == model_name:
                raise HTTPException(status_code=409, detail="사용 중인 모델은 다른 요약 모델로 바꾼 뒤 삭제할 수 있습니다.")
            if replacement not in visible_model_names:
                raise HTTPException(status_code=400, detail="삭제 후 사용할 요약 모델을 찾지 못했습니다.")
            return replacement
        return ""

    with CONFIG_LOCK:
        config = load_config()
        replacement = _assert_removable(config)

        with OLLAMA_PULL_STATUS_LOCK:
            current_pull = dict(OLLAMA_PULL_STATUS.get(model_name) or {})
        if current_pull.get("active"):
            raise HTTPException(status_code=409, detail="받는 중인 모델은 삭제할 수 없습니다. 완료 후 다시 시도해 주세요.")

    if replacement and not _ollama_model_exists_strict(replacement):
        raise HTTPException(status_code=400, detail="삭제 후 사용할 요약 모델이 이 PC에 없습니다. 설치된 모델로 먼저 바꾼 뒤 삭제해 주세요.")

    was_installed = _ollama_model_exists_strict(model_name)
    removed = False
    output = ""
    if was_installed:
        try:
            if not ensure_ollama_server_running(timeout_seconds=10):
                raise _generation_http_exception(failure_for_code("server_unreachable"), "model_status")
            completed = subprocess.run(
                [find_ollama_executable(), "rm", model_name],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=ollama_subprocess_env(),
                timeout=120,
                **hidden_subprocess_kwargs(),
            )
        except FileNotFoundError:
            raise HTTPException(status_code=503, detail="요약 프로그램(Ollama)을 찾지 못했습니다. 요약 프로그램을 설치한 뒤 준비 상태 확인을 눌러 주세요.")
        output = "\n".join(part.strip() for part in (completed.stdout, completed.stderr) if part and part.strip())
        if completed.returncode != 0:
            raise HTTPException(
                status_code=500,
                detail=output[-4000:] or f"{model_name} 모델을 삭제하지 못했습니다.",
            )
        removed = True

    with CONFIG_LOCK:
        config = load_config()
        replacement = _assert_removable(config)
        if replacement:
            config.setdefault("summary", {})["provider"] = "ollama"
            config.setdefault("summary", {})["model"] = replacement
        remove_summary_user_model(config, model_name)
        save_config(config)
    message = f"{model_name} 모델을 삭제했습니다." if removed else f"{model_name} 모델은 설치되어 있지 않습니다."
    if replacement:
        message = f"{message} 요약 모델은 {replacement}로 변경했습니다."
    return {
        "model": model_name,
        "removed": removed,
        "replacement_model": replacement,
        "message": message,
        "output": output[-4000:],
    }


def _forget_summary_model(model_name: str) -> dict:
    with CONFIG_LOCK:
        config = load_config()
        configured_model = normalize_summary_model_name(config.get("summary", {}).get("model") or DEFAULT_SUMMARY_MODEL)
        if model_name == configured_model:
            raise HTTPException(status_code=409, detail="사용 중인 모델은 목록에서 제거할 수 없습니다. 다른 모델을 선택한 뒤 제거해 주세요.")

        before_models = {
            option.get("model")
            for option in config.get("summary", {}).get("user_models", [])
            if isinstance(option, dict)
        }
        remove_summary_user_model(config, model_name)
        save_config(config)
        return {
            "model": model_name,
            "removed": model_name in before_models,
            "message": f"{model_name} 모델을 목록에서 제거했습니다.",
        }


def _start_ollama_pull(model_name: str) -> dict:
    with OLLAMA_MAINTENANCE_LOCK, OLLAMA_PULL_STATUS_LOCK:
        _raise_if_runtime_updating()
        current = dict(OLLAMA_PULL_STATUS.get(model_name) or {})
        if current.get("active"):
            return current
        OLLAMA_PULL_STATUS[model_name] = {
            "model": model_name,
            "active": True,
            "status": "starting",
            "message": "받기 시작",
            "started_at": datetime.now().isoformat(),
            "updated_at": datetime.now().isoformat(),
            "exit_code": None,
            "error": "",
            "error_code": "",
            "cancel_requested": False,
            "progress_percent": None,
            "eta_seconds": None,
        }

    UPDATE_REQUEST_ACTIVITY.start_background(_run_ollama_pull, model_name)
    return _ollama_pull_snapshot(model_name)


@app.get("/api/models/ollama/search")
async def search_ollama_models(q: str = "") -> dict:
    """Search public metadata only; local engines and meeting data are untouched."""
    try:
        return await asyncio.to_thread(search_summary_models, q)
    except CatalogSelectionError:
        raise HTTPException(status_code=400, detail="모델 이름으로 검색해 주세요. 예: gemma4 또는 llama3.2:3b")
    except CatalogUnavailableError:
        raise HTTPException(status_code=503, detail="모델 목록을 가져오지 못했습니다. 인터넷 연결을 확인한 뒤 다시 검색해 주세요.")


@app.post("/api/models/ollama/model")
async def register_ollama_model(payload: dict = Body(...)) -> dict:
    """Add a verified official model to the list; never choose, pull, or start it."""
    model_name = _validate_local_summary_model_name(str((payload or {}).get("model") or ""))
    try:
        await asyncio.to_thread(verify_summary_catalog_model, model_name)
    except CatalogSelectionError:
        raise HTTPException(status_code=400, detail="이 모델은 PC에서 회의 요약에 사용할 수 없습니다. 검색 결과에서 다른 모델을 선택해 주세요.")
    except CatalogUnavailableError:
        raise HTTPException(status_code=503, detail="모델 정보를 확인하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 추가해 주세요.")
    with CONFIG_LOCK:
        config = load_config()
        add_summary_user_model(config, model_name)
        for option in config.get("summary", {}).get("user_models", []):
            if option.get("model") == model_name and option.get("label") == "직접 입력":
                option["label"] = "추가한 모델"
                option["description"] = "Ollama 공식 목록에서 추가한 모델입니다."
        save_config(config)
        summary = copy.deepcopy(config.get("summary", {}))
    return {"model": model_name, "summary": summary}


@app.post("/api/models/ollama/pull")
async def start_ollama_model_pull(payload: dict = Body(...)) -> dict:
    _raise_if_runtime_updating()
    model_name = _validate_local_summary_model_name(str((payload or {}).get("model") or ""))
    if not _ollama_executable_available():
        return _set_ollama_pull_status(
            model_name,
            active=False,
            status="failed",
            message=(
                "요약 프로그램(Ollama)을 찾지 못했습니다. 요약 프로그램을 설치한 뒤 준비 상태 확인을 눌러 주세요. "
                f"설치 페이지가 열리지 않으면 {_support_contact_email()}으로 문의해 주세요."
            ),
            exit_code=None,
            error="ollama executable not found",
        )
    _remember_summary_model(model_name, managed_by_app=True)
    return _start_ollama_pull(model_name)


def _require_desktop_action_token(request: Request) -> None:
    if not DESKTOP_ACTION_TOKEN:
        return
    provided = (request.headers.get(DESKTOP_ACTION_TOKEN_HEADER) or "").strip()
    if not hmac.compare_digest(provided, DESKTOP_ACTION_TOKEN):
        raise HTTPException(status_code=403, detail="desktop action token required")


@app.post("/api/models/ollama/connect")
async def connect_ollama_models(request: Request) -> dict:
    """Explicitly prepare the existing runtime; never pull a model or install software."""
    _require_desktop_action_token(request)
    _raise_if_runtime_updating()
    try:
        ready = await asyncio.to_thread(ensure_ollama_server_running, timeout_seconds=15)
    except Exception:
        logging.exception("Failed to connect to the existing Ollama runtime")
        raise HTTPException(status_code=503, detail="요약 프로그램을 실행하지 못했습니다. 다시 시도해 주세요.")
    if not ready:
        raise HTTPException(status_code=503, detail="요약 프로그램이 아직 응답하지 않습니다. 다시 시도해 주세요.")
    return {"ready": True}


@app.post("/api/models/ollama/runtime/download")
async def start_ollama_runtime_download(request: Request, update: bool = False, speech_download_id: str | None = None) -> dict:
    _require_desktop_action_token(request)
    if speech_download_id is not None:
        return _start_ollama_runtime_download(update=update, speech_download_id=speech_download_id)
    return _start_ollama_runtime_download(update=True) if update else _start_ollama_runtime_download()


@app.post("/api/models/ollama/runtime/stop")
async def stop_ollama_runtime_download(request: Request) -> dict:
    _require_desktop_action_token(request)
    return _request_ollama_runtime_download_stop()


@app.get("/api/models/ollama/runtime-status")
async def get_ollama_runtime_download_status() -> dict:
    return _ollama_runtime_snapshot()


@app.post("/api/models/ollama/pull/stop")
async def stop_ollama_model_pull(payload: dict = Body(...)) -> dict:
    model_name = _validate_ollama_model_name(str((payload or {}).get("model") or ""))
    return _request_ollama_pull_stop(model_name)


@app.get("/api/models/ollama/pull-status")
async def get_ollama_model_pull_status(model: str) -> dict:
    model_name = _validate_ollama_model_name(model)
    return _ollama_pull_snapshot(model_name)


def _speech_weight(key: str) -> Path | None:
    """Only the catalog weight in the standard directory, never aliases or linked paths."""
    spec = get_model_spec(key)
    folder = Path(candidate_paths(BASE_DIR, spec)[0])
    weight = folder / ("model.safetensors" if key in COHERE_REVISIONS else "model.bin")
    try:
        if weight.resolve(strict=True) != weight or not weight.is_file():
            return None
        if Path(resolve_model_path(BASE_DIR, spec)) != folder:
            return None
        return weight
    except (OSError, RuntimeError):
        return None


@app.delete("/api/models/speech")
async def delete_speech_model(request: Request, payload: dict = Body(...)) -> dict:
    _require_desktop_action_token(request)
    key = _validate_downloadable_model_key(str(payload.get("key") or ""))
    keep = _validate_downloadable_model_key(str(payload.get("keep") or ""))
    with MODEL_DOWNLOAD_STATUS_LOCK:
        if key == keep or not model_exists(BASE_DIR, get_model_spec(keep)):
            raise HTTPException(409, "먼저 다른 설치된 모델을 선택해 주세요.")
        if ANALYSIS_JOBS.has_active() or any(MODEL_DOWNLOAD_STATUS.get(k, {}).get("active") for k in (key, keep)):
            raise HTTPException(409, "분석과 모델 받기가 끝난 뒤 다시 시도해 주세요.")
        weight = _speech_weight(key)
        if not weight or not model_exists(BASE_DIR, get_model_spec(key)):
            raise HTTPException(409, "앱의 기본 폴더에 설치된 모델만 삭제할 수 있습니다.")
        try:
            weight.unlink()
        except OSError as exc:
            raise HTTPException(409, "모델 파일을 삭제할 수 없습니다. 사용 중인지 확인해 주세요.") from exc
        MODEL_DOWNLOAD_STATUS.pop(key, None)
    return {"removed": key}


@app.post("/api/models/download")
async def start_model_download(payload: dict = Body(...)) -> dict:
    model_key = _validate_downloadable_model_key(str((payload or {}).get("key") or ""))
    return _start_model_download(model_key)


@app.post("/api/models/download/stop")
async def stop_model_download(payload: dict = Body(...)) -> dict:
    model_key = _validate_downloadable_model_key(str((payload or {}).get("key") or ""))
    return _request_model_download_stop(model_key)


@app.get("/api/models/download-status")
async def get_model_download_status(key: str) -> dict:
    model_key = _validate_downloadable_model_key(key)
    return _model_download_snapshot(model_key)


@app.delete("/api/models/ollama/model")
async def delete_ollama_model(model: str, delete_files: bool = False, replacement_model: str = "") -> dict:
    model_name = _validate_ollama_model_name(model)
    with OLLAMA_MAINTENANCE_LOCK:
        _raise_if_runtime_updating()
        if delete_files:
            replacement = _validate_local_summary_model_name(replacement_model) if replacement_model else ""
            return _remove_ollama_model(model_name, replacement)
        return _forget_summary_model(model_name)


@app.get("/api/outputs/{job_id}/{kind}")
async def download_output(job_id: str, kind: str, request: Request, for_recovery: bool = False) -> Response:
    job_id = _validate_job_id(job_id)
    allowed = {
        "json": (f"{job_id}_result.json", "application/json"),
        "txt": (f"{job_id}_transcript.txt", "text/plain; charset=utf-8"),
        "md": (f"{job_id}_report.md", "text/markdown; charset=utf-8"),
        "docx": (f"{job_id}_report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "hwpx": (f"{job_id}_report.hwpx", "application/hwp+zip"),
    }
    if kind == "audio":
        _require_output_audio_origin(request)
        config = load_config()
        audio_path = _resolve_job_audio_path(config, job_id)
        if not audio_path:
            raise HTTPException(status_code=404, detail="Audio file not found")
        return FileResponse(audio_path, filename=f"{job_id}_audio.wav", media_type="audio/wav")

    if kind not in allowed:
        raise HTTPException(status_code=404, detail="Unknown output type")

    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    filename, media_type = allowed[kind]
    file_path = os.path.abspath(os.path.join(output_dir, filename))
    if kind == "hwpx":
        _refresh_hwpx_output_if_needed(output_dir, job_id, file_path)
    if not file_path.startswith(output_dir + os.sep) or not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="Output file not found")
    if kind == "json" and for_recovery:
        _raise_if_active_analysis_job(job_id)
        result_data = _load_saved_analysis_result(file_path)
        if result_data is None or result_data.get("job_id") not in (job_id, None, ""):
            raise HTTPException(status_code=404, detail="Recoverable analysis result not found")
        return JSONResponse(_analysis_saved_result_for_ui(job_id, result_data, partial=False, include_recovery_metadata=True))

    return FileResponse(file_path, filename=filename, media_type=media_type)


@app.head("/api/outputs/{job_id}/audio")
async def head_output_audio(job_id: str, request: Request) -> Response:
    _require_output_audio_origin(request)
    job_id = _validate_job_id(job_id)
    config = load_config()
    audio_path = _resolve_job_audio_path(config, job_id)
    if not audio_path:
        raise HTTPException(status_code=404, detail="Audio file not found")
    return Response(headers={
        "content-length": str(os.path.getsize(audio_path)),
        "content-type": "audio/wav",
    })


@app.post("/api/outputs/{job_id}/{kind}/save-copy")
async def save_output_copy(job_id: str, kind: str, request: Request) -> dict:
    _require_save_copy_origin(request)
    job_id = _validate_job_id(job_id)
    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    allowed = {
        "txt": (f"{job_id}_transcript.txt", "txt"),
        "md": (f"{job_id}_report.md", "md"),
        "docx": (f"{job_id}_report.docx", "docx"),
        "hwpx": (f"{job_id}_report.hwpx", "hwpx"),
    }

    if kind == "audio":
        source_path = _resolve_job_audio_path(config, job_id)
        extension = "wav"
        if not source_path:
            raise HTTPException(status_code=404, detail="Audio file not found")
    elif kind in allowed:
        filename, extension = allowed[kind]
        source_path = os.path.abspath(os.path.join(output_dir, filename))
        if kind == "hwpx":
            _refresh_hwpx_output_if_needed(output_dir, job_id, source_path)
    else:
        raise HTTPException(status_code=404, detail="Unknown output type")

    if not os.path.exists(source_path):
        raise HTTPException(status_code=404, detail="Output file not found")

    target_path = _unique_download_path(f"{_safe_export_id(job_id)}_{kind}.{extension}")
    _copy_file_atomic(source_path, target_path)

    return {
        "job_id": job_id,
        "kind": kind,
        "saved_path": str(target_path),
        "size_bytes": target_path.stat().st_size,
    }


@app.post("/api/tools/extract-audio/save-copy")
async def extract_audio_copy(request: Request, file: UploadFile = File(...)) -> dict:
    _require_save_copy_origin(request)
    suffix = _validate_audio_extract_filename(file.filename)
    config = load_config()
    temp_root = Path(resolve_config_path(config["paths"]["temp_dir"])) / "audio_extract"
    temp_root.mkdir(parents=True, exist_ok=True)
    work_dir = Path(tempfile.mkdtemp(prefix="extract_", dir=temp_root))
    source_path = work_dir / f"source{suffix}"
    output_path = work_dir / "audio.wav"
    source_stem = Path(file.filename or "audio").stem or "audio"

    try:
        await _save_upload_to_path(file, source_path)
        if not source_path.exists() or source_path.stat().st_size <= 0:
            raise HTTPException(status_code=400, detail="파일을 읽지 못했습니다.")

        from pipeline.audio_preprocess import convert_to_wav

        try:
            await asyncio.to_thread(
                convert_to_wav,
                str(source_path),
                str(output_path),
                _resolve_config_ffmpeg_path(config),
                {"enabled": False},
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=_audio_extract_error_message(exc)) from exc

        if not output_path.exists() or output_path.stat().st_size <= 0:
            raise HTTPException(status_code=400, detail="선택한 파일에서 음성 트랙을 찾지 못했습니다.")

        target_path = _unique_download_path(_safe_export_name(source_stem, "wav"))
        await asyncio.to_thread(_copy_file_atomic, str(output_path), target_path)
        return {
            "kind": "audio",
            "source_filename": file.filename or "",
            "saved_path": str(target_path),
            "size_bytes": target_path.stat().st_size,
        }
    finally:
        try:
            shutil.rmtree(work_dir, ignore_errors=True)
        finally:
            await file.close()


@app.get("/api/outputs/{job_id}/generation-progress/{kind}")
async def get_output_generation_progress(job_id: str, kind: str) -> dict:
    job_id = _validate_job_id(job_id)
    if kind != "diarization":
        raise HTTPException(status_code=404, detail="Unknown generation type")

    generation_key = (job_id, kind)
    with GENERATION_STATUS_LOCK:
        progress = dict(GENERATION_PROGRESS.get(generation_key) or {})
        pending_stop = GENERATION_STOP_REQUESTS.get(generation_key)
        if progress.get("status") == "stopping" and pending_stop:
            progress["action"] = pending_stop["action"]

    if progress:
        return progress

    return {
        "job_id": job_id,
        "kind": kind,
        "progress": 0,
        "message": "",
        "status": "idle",
        "active": False,
        "eta_seconds": None,
    }


@app.post("/api/outputs/{job_id}/generation-stop/{kind}")
async def stop_output_generation(job_id: str, kind: str, payload: dict | None = Body(None)) -> dict:
    job_id = _validate_job_id(job_id)
    if kind != "diarization":
        raise HTTPException(status_code=404, detail="Unknown generation type")

    action = str((payload or {}).get("action") or "cancel")
    if action not in {"cancel", "defer"}:
        raise HTTPException(status_code=400, detail="Unknown stop action")

    generation_key = (job_id, kind)
    final_status = "deferred" if action == "defer" else "cancelled"
    final_message = (
        "참석자 구분을 중지하고 있습니다. 원본 음성이 남아 있으면 이 회의록에서 다시 실행할 수 있습니다."
        if action == "defer"
        else "참석자 구분 실행을 취소하고 있습니다. 나중에 다시 실행할 수 있습니다."
    )
    stop_state_saved = False
    with GENERATION_STATUS_LOCK:
        progress = GENERATION_PROGRESS.get(generation_key) or {}
        attempt_id = progress.get("attempt_id")
        running = generation_key in ACTIVE_GENERATIONS and bool(progress.get("active"))
        if running and (payload or {}).get("attempt_id") not in (None, attempt_id):
            raise HTTPException(status_code=409, detail="diarization_attempt_changed")
        if not running:
            return {
                "job_id": job_id,
                "kind": kind,
                "action": action,
                "status": progress.get("status") if attempt_id and (payload or {}).get("attempt_id") == attempt_id else "idle",
                "message": "진행 중인 참석자 구분이 없습니다.",
                "active": False,
                "running": False,
                "accepted": False,
            }
        pending_stop = GENERATION_STOP_REQUESTS.get(generation_key)
        if pending_stop:
            action = pending_stop["action"]
            final_message = progress["message"]
        else:
            try:
                stop_state_saved = _apply_diarization_stop_to_result(job_id, {}, action)
            except Exception:
                logging.exception("Failed to persist diarization stop state")
                raise HTTPException(status_code=500, detail="diarization_stop_persist_failed")
            GENERATION_STOP_REQUESTS[generation_key] = {
                "action": action,
                "final_status": final_status,
                "requested_at": datetime.now().isoformat(),
            }
            _set_generation_progress(
                generation_key,
                int(progress.get("progress") or 0),
                final_message,
                status="stopping",
                active=True,
            )

    if stop_state_saved:
        try:
            _refresh_transcript_and_summary_exports(job_id, _load_job_result(job_id))
        except Exception:
            logging.exception("Failed to refresh exports after diarization stop")

    return {
        "job_id": job_id,
        "kind": kind,
        "action": action,
        "status": "stopping",
        "message": final_message,
        "active": True,
        "running": running,
        "accepted": True,
        "attempt_id": attempt_id,
    }


def _validate_job_id(job_id: str) -> str:
    if not job_id or os.path.basename(job_id) != job_id or ".." in job_id:
        raise HTTPException(status_code=400, detail="Invalid job id")
    return job_id


def _artifact_belongs_to_job(name: str, job_id: str) -> bool:
    job_ids = {job_id, _safe_export_id(job_id)}
    exact_names = {
        f"{candidate}.wav"
        for candidate in job_ids
    }
    exact_names.update(
        artifact
        for candidate in job_ids
        for artifact in {
            f"{candidate}_original.wav",
            f"{candidate}_upload.wav",
            f"{candidate}_upload.mp3",
            f"{candidate}_upload.m4a",
            f"{candidate}_upload.aac",
            f"{candidate}_upload.flac",
            f"{candidate}_upload.mp4",
            f"{candidate}_upload.mov",
            f"{candidate}_upload.mkv",
            f"{candidate}_upload.avi",
            f"{candidate}_upload.webm",
            f"{candidate}_chunks",
            f"{candidate}_result.json",
            f"{candidate}_partial_result.json",
            f"{candidate}_partial_transcript.txt",
            f"{candidate}_transcript.txt",
            f"{candidate}_report.md",
            f"{candidate}_report.docx",
            f"{candidate}_report.hwpx",
        }
    )
    return (
        name in exact_names
        or any(name.startswith(f"{candidate}_upload.") for candidate in job_ids)
        or any(name.startswith(f"{candidate}_original.") for candidate in job_ids)
        or any(name.startswith(f"{candidate}_export_") for candidate in job_ids)
    )


def _delete_job_artifacts(job_id: str) -> list[str]:
    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    deleted: list[str] = []

    if os.path.isdir(temp_dir):
        for name in os.listdir(temp_dir):
            if not _artifact_belongs_to_job(name, job_id):
                continue
            path = os.path.abspath(os.path.join(temp_dir, name))
            if not path.startswith(temp_dir + os.sep):
                continue
            if os.path.isdir(path):
                shutil.rmtree(path)
            elif os.path.exists(path):
                os.remove(path)
            deleted.append(os.path.basename(path))

    checkpoint_root = os.path.join(temp_dir, "jobs", job_id)
    if os.path.isdir(checkpoint_root):
        shutil.rmtree(checkpoint_root)
        deleted.append(os.path.join("jobs", job_id))

    # Keep the completed-result marker until every other artifact is gone. The
    # cleanup list uses it to find jobs again after a locked file/partial deletion.
    if os.path.isdir(output_dir):
        names = sorted(os.listdir(output_dir), key=lambda name: name == f"{job_id}_result.json")
        for name in names:
            if not _artifact_belongs_to_job(name, job_id):
                continue
            file_path = os.path.abspath(os.path.join(output_dir, name))
            if file_path.startswith(output_dir + os.sep) and os.path.isfile(file_path):
                os.remove(file_path)
                deleted.append(os.path.basename(file_path))

    return deleted


def _delete_resume_artifacts(job_id: str) -> list[str]:
    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    deleted: list[str] = []

    partial_output_names = {
        f"{job_id}_partial_result.json",
        f"{job_id}_partial_transcript.txt",
    }
    if os.path.isdir(output_dir):
        for name in partial_output_names:
            file_path = os.path.abspath(os.path.join(output_dir, name))
            if file_path.startswith(output_dir + os.sep) and os.path.isfile(file_path):
                os.remove(file_path)
                deleted.append(os.path.basename(file_path))

    if os.path.isdir(temp_dir):
        for name in os.listdir(temp_dir):
            if not _artifact_belongs_to_job(name, job_id):
                continue
            path = os.path.abspath(os.path.join(temp_dir, name))
            if not path.startswith(temp_dir + os.sep):
                continue
            if os.path.isdir(path):
                shutil.rmtree(path)
            elif os.path.exists(path):
                os.remove(path)
            deleted.append(os.path.basename(path))

    checkpoint_root = os.path.join(temp_dir, "jobs", job_id)
    if os.path.isdir(checkpoint_root):
        shutil.rmtree(checkpoint_root, ignore_errors=True)
        deleted.append(os.path.join("jobs", job_id))

    return deleted


def _raise_if_active_analysis_job(job_id: str) -> None:
    if ANALYSIS_JOBS.has(job_id):
        raise HTTPException(status_code=409, detail="analysis_job_active")


@app.delete("/api/outputs/{job_id}")
async def delete_outputs(job_id: str) -> dict:
    job_id = _validate_job_id(job_id)
    # A generator keeps a copy of the result and can write it back after inference.
    with GENERATION_STATUS_LOCK:
        _raise_if_active_analysis_job(job_id)
        if any(active_job_id == job_id for active_job_id, _kind in ACTIVE_GENERATIONS):
            raise HTTPException(status_code=409, detail="analysis_job_active")
        try:
            return {"job_id": job_id, "deleted": _delete_job_artifacts(job_id)}
        except OSError as error:
            raise HTTPException(status_code=500, detail="output_delete_failed") from error


def _path_size_bytes(path: str) -> int:
    try:
        if os.path.isfile(path):
            return os.path.getsize(path)
        total = 0
        for root, _dirs, files in os.walk(path):
            for name in files:
                try:
                    total += os.path.getsize(os.path.join(root, name))
                except OSError:
                    pass
        return total
    except OSError:
        return 0


def _stored_analysis_sizes(job_ids: list[str], directories: list[str], temp_dir: str) -> dict[str, int]:
    """Bytes each job's artifacts (the ones `_delete_job_artifacts` removes) take on this PC."""
    # The job folder (kept audio, uploads, chunks, checkpoints) is usually the largest part.
    sizes = {job_id: _path_size_bytes(os.path.join(temp_dir, "jobs", job_id)) for job_id in job_ids}
    owners = {candidate: job_id for job_id in job_ids for candidate in (job_id, _safe_export_id(job_id))}
    for directory in directories:
        try:
            names = os.listdir(directory)
        except OSError:
            continue
        for name in names:
            # Only names that start with a job's id can be its artifacts; the full check runs on those alone.
            for candidate, job_id in owners.items():
                if name.startswith(candidate) and _artifact_belongs_to_job(name, job_id):
                    sizes[job_id] += _path_size_bytes(os.path.join(directory, name))
                    break
    return sizes


# A plain function: FastAPI runs it in a worker thread, so walking large folders never stalls progress streams.
@app.get("/api/stored-analyses")
def list_stored_analyses() -> dict:
    """Completed analyses kept on this PC, so a browser can find the ones none of its records point to."""
    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    completed: dict[str, float] = {}
    try:
        names = os.listdir(output_dir)
    except OSError:
        names = []
    for name in names:
        if not name.endswith("_result.json") or name.endswith("_partial_result.json"):
            continue
        job_id = name[: -len("_result.json")]
        # A running analysis is not a leftover, and a name the delete route would refuse cannot be offered.
        if not job_id or os.path.basename(job_id) != job_id or ".." in job_id or ANALYSIS_JOBS.has(job_id):
            continue
        try:
            completed[job_id] = os.path.getmtime(os.path.join(output_dir, name))
        except OSError:
            continue
    sizes = _stored_analysis_sizes(list(completed), [output_dir, temp_dir], temp_dir)
    analyses = [
        {
            "job_id": job_id,
            "completed_at": datetime.fromtimestamp(modified, timezone.utc).isoformat(),
            "size_bytes": sizes.get(job_id, 0),
        }
        for job_id, modified in sorted(completed.items(), key=lambda item: item[1], reverse=True)
    ]
    return {"analyses": analyses}


@app.delete("/api/analyze/drafts/{job_id}")
async def delete_analysis_draft(job_id: str) -> dict:
    job_id = _validate_job_id(job_id)
    _raise_if_active_analysis_job(job_id)
    return {"job_id": job_id, "deleted": _delete_resume_artifacts(job_id)}


def _get_output_dir() -> str:
    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    os.makedirs(output_dir, exist_ok=True)
    return output_dir


def _get_job_result_path(job_id: str) -> str:
    job_id = _validate_job_id(job_id)
    output_dir = _get_output_dir()
    result_path = os.path.abspath(os.path.join(output_dir, f"{job_id}_result.json"))
    if not result_path.startswith(output_dir + os.sep):
        raise HTTPException(status_code=400, detail="Invalid output path")
    return result_path


def _hwpx_needs_regeneration(file_path: str) -> bool:
    if not os.path.exists(file_path):
        return True

    try:
        with zipfile.ZipFile(file_path) as archive:
            names = set(archive.namelist())
            if not HWPX_REQUIRED_ENTRIES.issubset(names):
                return True

            content_root = ElementTree.fromstring(archive.read("Contents/content.hpf"))
            opf_ns = {"opf": "http://www.idpf.org/2007/opf/"}
            spine_refs = [
                item.attrib.get("idref")
                for item in content_root.findall("./opf:spine/opf:itemref", opf_ns)
            ]
            if spine_refs[:2] != ["header", "section0"]:
                return True

            manifest_root = ElementTree.fromstring(archive.read("META-INF/manifest.xml"))
            manifest_ns = {"manifest": "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"}
            media_types = {
                entry.attrib.get("{urn:oasis:names:tc:opendocument:xmlns:manifest:1.0}full-path"): entry.attrib.get(
                    "{urn:oasis:names:tc:opendocument:xmlns:manifest:1.0}media-type"
                )
                for entry in manifest_root.findall("./manifest:file-entry", manifest_ns)
            }
            if media_types.get("Contents/content.hpf") != "application/hwpml-package+xml":
                return True
            section = ElementTree.fromstring(archive.read("Contents/section0.xml"))
            return section.find(
                "./hp:p/hp:run/hp:secPr/hp:pagePr/hp:margin",
                {"hp": "http://www.hancom.co.kr/hwpml/2011/paragraph"},
            ) is None
    except (ElementTree.ParseError, KeyError, OSError, zipfile.BadZipFile):
        return True


def _refresh_hwpx_output_if_needed(output_dir: str, job_id: str, hwpx_path: str) -> None:
    if not hwpx_path.startswith(output_dir + os.sep) or not _hwpx_needs_regeneration(hwpx_path):
        return

    json_path = os.path.abspath(os.path.join(output_dir, f"{job_id}_result.json"))
    if not json_path.startswith(output_dir + os.sep) or not os.path.exists(json_path):
        return

    from pipeline.export_hwpx import export_hwpx

    existing_hwpx = os.path.exists(hwpx_path)
    temp_path = f"{hwpx_path}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        with open(json_path, "r", encoding="utf-8") as f:
            export_hwpx(_without_legacy_summary_guidance(json.load(f)), temp_path)
        if _hwpx_needs_regeneration(temp_path):
            raise RuntimeError("Regenerated HWPX did not pass package validation")
        os.replace(temp_path, hwpx_path)
    except Exception:
        if existing_hwpx:
            logging.exception("Failed to refresh existing HWPX output; serving existing file")
            return
        raise
    finally:
        if os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                logging.debug("Failed to remove temporary HWPX file: %s", temp_path, exc_info=True)


def _load_job_result(job_id: str) -> dict:
    result_path = _get_job_result_path(job_id)
    if not os.path.exists(result_path):
        raise HTTPException(status_code=404, detail="Output result not found")
    with open(result_path, "r", encoding="utf-8") as f:
        return json.load(f)


def _load_or_rebuild_job_result(
    job_id: str, payload: dict | None = None, *, persist_rebuilt: bool = True,
    organization_kind: str | None = None,
) -> tuple[dict, bool]:
    from pipeline.transcript_display import get_transcript_segments

    try:
        result_data = _load_job_result(job_id)
        existed = True
    except HTTPException as exc:
        if exc.status_code != 404 or not payload:
            raise
        result_data = _meeting_record_to_export_result({**payload, "jobId": job_id})
        # Export fills missing legacy lists for rendering. In a rebuilt
        # generation input, absence must not override newly inferred outcomes.
        for field in ("actions", "decisions"):
            if field not in payload:
                result_data["summary"].pop(field, None)
        if _payload_segments(payload, "editedDisplaySegments", "edited_display_segments"):
            result_data["display_segments"] = result_data.get("segments", [])
        existed = False

    # A bodyless engine call uses the stored result. Even an empty browser
    # snapshot must pass the destructive-change check.
    saved_input = None
    if existed and organization_kind and payload is not None:
        # An older generated result plus different inputs may indicate an
        # outdated tab. Do not persist its metadata over an intervening edit.
        summary = result_data.get("summary") or {}
        if organization_kind in {"summary", "meeting_report"} and (
            ("summary" in payload and "overview" in summary and payload["summary"] != summary["overview"])
            or any(key in payload and "meeting_report" in result_data and payload[key] != result_data["meeting_report"]
                   for key in ("meetingReport", "meeting_report"))
        ):
            saved_input = _snapshot_input_fingerprint(result_data, get_transcript_segments(result_data))
        payload = _protect_saved_organization(result_data, payload, organization_kind)
    result_data = _apply_payload_transcript_override(result_data, payload)
    if saved_input and saved_input != _snapshot_input_fingerprint(result_data, get_transcript_segments(result_data)):
        detail = DETAIL_SUMMARY_INPUT_CHANGED if organization_kind == "summary" else DETAIL_REPORT_INPUT_CHANGED
        raise HTTPException(status_code=409, detail=detail)
    if not get_transcript_segments(result_data):
        raise HTTPException(status_code=404, detail="Output result not found")
    if not existed and persist_rebuilt:
        _save_job_result(job_id, result_data)
    return result_data, existed


def _save_job_result(job_id: str, result_data: dict) -> None:
    atomic_write_json(_get_job_result_path(job_id), result_data)


def _clear_recovery_edit_flags(result_data: dict, *fields: str) -> None:
    edit_meta = result_data.get("transcript_edit_meta")
    if isinstance(edit_meta, dict):
        for field in fields:
            edit_meta[field] = False
            alias = re.sub(r"(?<!^)(?=[A-Z])", "_", field).lower()
            if alias in edit_meta:
                edit_meta[alias] = False


def _configured_summary_model(config: dict) -> str:
    summary_config = config.get("summary", {}) if isinstance(config.get("summary", {}), dict) else {}
    llm_model = normalize_summary_model_name(summary_config.get("model") or DEFAULT_SUMMARY_MODEL)
    if llm_model and llm_model.startswith((".", "..")):
        llm_model = os.path.normpath(os.path.join(BASE_DIR, llm_model))
    return llm_model


def _resolve_summary_model(config: dict, *, start_ollama: bool = True, ollama_models: tuple[str, ...] | None = None) -> str:
    llm_model = _configured_summary_model(config)
    if llm_model and os.path.isfile(llm_model):
        return llm_model
    if is_local_summary_model_path(llm_model):
        return llm_model
    available_models = {
        normalize_summary_model_name(model)
        for model in (list_ollama_models(start_server=start_ollama) if ollama_models is None else ollama_models)
    }
    for candidate in get_summary_candidate_models(config):
        if candidate and candidate in available_models:
            return candidate
    return llm_model


def _resolve_organization_model(config: dict) -> str:
    if not config.get("summary", {}).get("enabled", True):
        raise failure_for_code("generation_disabled")
    return _resolve_summary_model(config)


def _summary_model_readiness_from_status(config: dict, status: dict, ollama_connection: dict) -> dict:
    summary_config = config.get("summary", {}) if isinstance(config.get("summary", {}), dict) else {}
    if not summary_config.get("enabled", True):
        return {
            "ready": False,
            "status": "skipped",
            "message": "요약 기능이 꺼져 있어 대화록만 생성했습니다.",
            "reason": "generation_disabled",
        }

    llm_status = next((model for model in status.get("models", []) if model.get("key") == "llm"), {})
    if llm_status.get("installed"):
        return {"ready": True, "status": "ready", "message": ""}

    configured_model = str(
        llm_status.get("configured_model")
        or summary_config.get("model")
        or DEFAULT_SUMMARY_MODEL
    ).strip()
    local_model = is_local_summary_model_path(configured_model)
    connection_status = str(ollama_connection.get("status") or "")
    if local_model:
        reason = "model_missing"
        message = "회의 요약 모델이 준비되지 않아 대화록만 생성합니다. 설정에서 회의 요약 모델을 준비해 주세요."
    elif connection_status == "managed_starting" or (
        connection_status in {"managed_ready", "system_ready"} and llm_status.get("inventory_checked") is False
    ):
        reason = "runtime_preparing"
        message = failure_for_code(reason).user_message
    elif connection_status in {"managed_ready", "system_ready"}:
        reason = "model_missing"
        message = "회의 요약 모델이 준비되지 않아 대화록만 생성합니다. 설정에서 회의 요약 모델을 준비해 주세요."
    elif connection_status in {"managed_stopped", "system_stopped"}:
        reason = "server_unreachable"
        message = "요약 프로그램이 중지되어 모델 상태를 확인하지 못했습니다. 대화록은 계속 생성할 수 있습니다."
    else:
        reason = "runtime_missing"
        message = "요약 프로그램이 준비되지 않아 대화록만 생성합니다. 설정에서 요약 프로그램을 준비해 주세요."

    return {
        "ready": False,
        "status": "skipped",
        "reason": reason,
        "message": message,
    }


def _summary_model_readiness(
    config: dict, *, start_ollama: bool = True, preparation_timeout_seconds: float = 10,
    cancel_event: threading.Event | None = None,
) -> dict:
    summary_config = config.get("summary", {})
    if not summary_config.get("enabled", True):
        return {
            "ready": False,
            "status": "skipped",
            "message": "요약 기능이 꺼져 있어 대화록만 생성했습니다.",
            "reason": "generation_disabled",
        }

    model_name_or_path = _configured_summary_model(config)
    if not model_name_or_path:
        return {
            "ready": False,
            "status": "skipped",
            "message": "요약 AI 설정이 없어 대화록만 생성했습니다.",
            "reason": "model_missing",
        }

    if os.path.isfile(model_name_or_path):
        return {"ready": True, "status": "ready", "message": "", "model": model_name_or_path, "runtime_prepared": False}

    if is_local_summary_model_path(model_name_or_path):
        return {
            "ready": False,
            "status": "skipped",
            "message": "요약 AI 모델 파일이 없어 대화록만 생성했습니다.",
            "reason": "model_missing",
        }

    # Refused before any start or lookup: generation would refuse these anyway, after the whole analysis.
    if is_cloud_ollama_model(model_name_or_path):
        reason = "summary_model_not_local"
    elif not ollama_host_is_local():
        reason = "summary_runtime_not_local"
    elif not ollama_executable_available():
        reason = "runtime_missing"
    elif not (
        wait_for_ollama_preparation(timeout_seconds=preparation_timeout_seconds, cancel_event=cancel_event)
        if start_ollama else probe_ollama_server(timeout_seconds=2)
    ):
        reason = "runtime_preparing" if is_embedded_ollama_running() else "server_unreachable"
    else:
        if cancel_event is not None and cancel_event.is_set():
            raise AnalysisCancelledError("분석이 취소되었습니다.")
        inventory = read_ollama_model_inventory(server_prepared=True)
        if not inventory.complete:
            reason = "runtime_preparing"
        else:
            model_name_or_path = _resolve_summary_model(config, ollama_models=inventory.models)
            if model_name_or_path in {normalize_summary_model_name(model) for model in inventory.remote_models}:
                reason = "summary_model_not_local"
            elif model_name_or_path in {normalize_summary_model_name(model) for model in inventory.models}:
                return {
                    "ready": True, "status": "ready", "message": "",
                    "model": model_name_or_path, "runtime_prepared": True,
                }
            else:
                reason = "model_missing"
    return {
        "ready": False,
        "status": "skipped",
        "reason": reason,
        "message": (
            f"요약 AI가 준비되지 않아 대화록만 생성했습니다. 요약을 사용하려면 Ollama에 {model_name_or_path} 모델을 준비해 주세요."
            if reason == "model_missing" else failure_for_code(reason).user_message
        ),
    }


def _skipped_summary() -> dict:
    return {
        "title": "회의록",
        "overview": "",
        "topics": [],
        "topic_sections": [],
        "participant_summaries": [],
        "decisions": [],
        "actions": [],
        "needs_check": [],
        "generation_status": {
            "summary": "skipped",
            "topic_sections": "skipped",
            "speaker_context_summaries": "skipped",
            "meeting_report": "skipped",
        },
    }


def _without_legacy_summary_guidance(result_data: dict) -> dict:
    """Hide the synthetic overview/check item written by older engines."""
    summary = result_data.get("summary")
    if not isinstance(summary, dict):
        return result_data
    overview = summary.get("overview")
    if not isinstance(overview, str) or not overview or summary.get("needs_check") != [overview]:
        return result_data
    state = _canonical_generation_status(summary.get("generation_status")).get("summary")
    error = summary.get("generation_error")
    if state == "failed" and isinstance(error, dict) and overview == error.get("message"):
        return {**result_data, "summary": {**summary, "overview": "", "needs_check": []}}
    if state != "skipped":
        return result_data
    skipped_messages = {
        "대화록 생성이 완료되었습니다. 정리는 회의 기록에서 별도로 실행해 주세요.",
        "요약 AI 설정이 없어 대화록만 생성했습니다.",
        "요약 AI 모델 파일이 없어 대화록만 생성했습니다.",
        "요약 기능이 꺼져 있어 대화록만 생성했습니다.",
        *(failure_for_code(code).user_message for code in (
            "summary_model_not_local", "summary_runtime_not_local", "runtime_missing", "runtime_preparing", "server_unreachable",
        )),
    }
    if overview in skipped_messages or (
        overview.startswith("요약 AI가 준비되지 않아 대화록만 생성했습니다. 요약을 사용하려면 Ollama에 ")
        and overview.endswith(" 모델을 준비해 주세요.")
    ):
        return {**result_data, "summary": {**summary, "overview": "", "needs_check": []}}
    return result_data


def _failed_summary(failure) -> dict:
    summary = _skipped_summary()
    summary["generation_status"]["summary"] = "failed"
    summary["generation_status"]["topic_sections"] = "not_started"
    summary["generation_status"]["speaker_context_summaries"] = "not_started"
    summary["generation_status"]["meeting_report"] = "not_started"
    summary["generation_error_detail"] = failure.code
    summary["generation_error"] = failure.as_detail("summary")
    return summary


def _should_generate_summary_during_analysis(config: dict) -> bool:
    summary_config = config.get("summary", {})
    return bool(summary_config.get("generate_during_analysis", False))


def _canonical_generation_status(value) -> dict:
    status = dict(value) if isinstance(value, dict) else {}
    for camel, snake in (
        ("topicSections", "topic_sections"),
        ("speakerContextSummaries", "speaker_context_summaries"),
        ("meetingReport", "meeting_report"),
    ):
        if snake not in status and camel in status:
            status[snake] = status[camel]
        status.pop(camel, None)
    return status


def _ensure_generation_status(summary: dict) -> dict:
    status = summary.get("generation_status")
    canonical = _canonical_generation_status(status)
    if isinstance(status, dict):
        # Callers may still own this dict while another helper checks its state.
        status.clear()
        status.update(canonical)
    else:
        status = canonical
    status.setdefault("summary", "completed" if summary.get("overview") else "not_started")
    status.setdefault("topic_sections", "completed" if summary.get("topic_sections") else "not_started")
    status.setdefault(
        "speaker_context_summaries",
        "completed" if summary.get("speaker_context_summaries") else "not_started",
    )
    summary["generation_status"] = status
    return status


def _summary_status(summary: dict) -> str:
    status = _ensure_generation_status(summary)
    value = status.get("summary")
    return value if isinstance(value, str) else "not_started"


def _generation_http_exception(error: BaseException, generation_kind: str) -> HTTPException:
    if isinstance(error, MediaDurationError):
        return HTTPException(status_code=error.http_status, detail=error.as_detail())
    failure = classify_generation_exception(error)
    return HTTPException(
        status_code=failure.http_status,
        detail=failure.as_detail(generation_kind),
    )


def _summary_failure_from_result(summary: dict):
    error = summary.get("generation_error")
    code = error.get("code") if isinstance(error, dict) else summary.get("generation_error_detail")
    return failure_for_code(str(code or "generation_internal_error"))


def _has_existing_summary_content(summary: dict | None) -> bool:
    if not isinstance(summary, dict):
        return False
    return any(
        bool(summary.get(key))
        for key in (
            "overview", "topics", "decisions", "actions",
            "topic_sections", "speaker_context_summaries", "participant_summaries",
        )
    )


def _had_completed_manual_summary(summary: dict, state: str) -> bool:
    if state != "generating":
        return state == "completed" and _has_existing_summary_content(summary)
    previous = summary.get("summary_completed_before_generation")
    if isinstance(previous, bool):
        return previous and _has_existing_summary_content(summary)
    # Older engines only persisted "generating". A skipped or failed run
    # can leave guidance in overview even though it never produced a summary.
    overview = summary.get("overview")
    error = summary.get("generation_error")
    status = summary.get("generation_status", {})
    if overview and (
        (summary.get("needs_check") == [overview] and status.get("topic_sections") == "skipped")
        or (isinstance(error, dict) and error.get("message") == overview)
        or overview == "음성 인식까지 완료된 임시 저장본입니다."
    ):
        return bool(summary.get("topics") or summary.get("decisions") or summary.get("actions"))
    return _has_existing_summary_content(summary)


def _summary_status_after_failure(had_completed_summary: bool, code: str) -> str:
    if had_completed_summary:
        return "completed"
    return "not_started" if code == "runtime_preparing" else "failed"


def _result_outputs(job_id: str, include_audio: bool | None = None) -> dict:
    outputs = {
        "job_id": job_id,
        "json": f"/api/outputs/{job_id}/json",
        "txt": f"/api/outputs/{job_id}/txt",
        "md": f"/api/outputs/{job_id}/md",
        "docx": f"/api/outputs/{job_id}/docx",
        "hwpx": f"/api/outputs/{job_id}/hwpx",
    }
    if include_audio is None:
        try:
            include_audio = _resolve_job_audio_path(load_config(), job_id) is not None
        except Exception:
            include_audio = False
    if include_audio:
        outputs["audio"] = f"/api/outputs/{job_id}/audio"
    return outputs


def _prune_generation_progress_locked(now: float | None = None) -> None:
    now = now if now is not None else time.time()

    def progress_epoch(progress: dict) -> float:
        value = progress.get("inactive_at_epoch")
        if value is None:
            value = progress.get("updated_at_epoch")
        try:
            return float(value)
        except (TypeError, ValueError):
            return now

    expired_keys = [
        key
        for key, progress in GENERATION_PROGRESS.items()
        if not progress.get("active", False)
        and now - progress_epoch(progress) > GENERATION_PROGRESS_TTL_SECONDS
    ]
    for key in expired_keys:
        GENERATION_PROGRESS.pop(key, None)

    if len(GENERATION_PROGRESS) <= GENERATION_PROGRESS_MAX_ENTRIES:
        return

    inactive_keys = [
        key
        for key, progress in GENERATION_PROGRESS.items()
        if not progress.get("active", False)
    ]
    inactive_keys.sort(key=lambda key: progress_epoch(GENERATION_PROGRESS.get(key, {})))
    overflow = len(GENERATION_PROGRESS) - GENERATION_PROGRESS_MAX_ENTRIES
    for key in inactive_keys[:max(0, overflow)]:
        GENERATION_PROGRESS.pop(key, None)


def _begin_generation(job_id: str, kind: str, *, attempt_id: str | None = None) -> tuple[str, str]:
    with OLLAMA_MAINTENANCE_LOCK:
        _raise_if_runtime_updating()
        return _admit_generation(job_id, kind, attempt_id=attempt_id)


def _admit_generation(job_id: str, kind: str, *, attempt_id: str | None = None) -> tuple[str, str]:
    generation_key = (job_id, kind)
    _prune_generation_progress_locked()
    if generation_key in ACTIVE_GENERATIONS:
        raise HTTPException(status_code=409, detail=f"{kind} generation is already running")
    if kind in {"topic_sections", "speaker_context_summaries"} and any(
        (job_id, related) in ACTIVE_GENERATIONS for related in ("topic_sections", "speaker_context_summaries")
    ):
        raise HTTPException(status_code=409, detail="이 회의록의 정리가 진행 중입니다. 끝난 뒤 다시 시도해 주세요.")
    ACTIVE_GENERATIONS.add(generation_key)
    GENERATION_STOP_REQUESTS.pop(generation_key, None)
    if kind == "diarization":
        GENERATION_PROGRESS[generation_key] = {"attempt_id": attempt_id or str(uuid4())}
        _set_generation_progress(generation_key, 0, "준비 중")
    return generation_key


def _end_generation(generation_key: tuple[str, str] | None) -> None:
    if generation_key:
        ACTIVE_GENERATIONS.discard(generation_key)
        GENERATION_STOP_REQUESTS.pop(generation_key, None)
        progress = GENERATION_PROGRESS.get(generation_key)
        if progress:
            progress["active"] = False
            progress["updated_at"] = datetime.now().isoformat()
            progress["updated_at_epoch"] = time.time()
            progress["inactive_at_epoch"] = progress["updated_at_epoch"]
        _prune_generation_progress_locked()


def _set_generation_progress(
    generation_key: tuple[str, str] | None,
    progress: int,
    message: str,
    *,
    status: str = "processing",
    active: bool = True,
    eta_seconds: int | float | None = None,
    diarization_step_progress: DiarizationStepProgress | None = None,
) -> None:
    if not generation_key:
        return
    now = datetime.now().isoformat()
    now_epoch = time.time()
    current = GENERATION_PROGRESS.get(generation_key) or {}
    normalized_eta = int(eta_seconds) if isinstance(eta_seconds, (int, float)) and eta_seconds >= 0 else None
    GENERATION_PROGRESS[generation_key] = {
        **current,
        "job_id": generation_key[0],
        "kind": generation_key[1],
        "progress": max(0, min(100, int(progress))),
        "message": message,
        "status": status,
        "active": active,
        "eta_seconds": normalized_eta,
        "diarization_step_progress": diarization_step_progress,
        "started_at": current.get("started_at") or now,
        "updated_at": now,
        "updated_at_epoch": now_epoch,
        "inactive_at_epoch": current.get("inactive_at_epoch") if active else now_epoch,
    }


def _record_generation_progress(
    generation_key: tuple[str, str] | None,
    progress: int,
    message: str,
    *,
    status: str = "processing",
    active: bool = True,
    eta_seconds: int | float | None = None,
) -> None:
    with GENERATION_STATUS_LOCK:
        _set_generation_progress(generation_key, progress, message, status=status, active=active, eta_seconds=eta_seconds)


def _stt_eta_metric_key(device: str | None) -> str:
    normalized_device = str(device or "").strip().lower()
    if normalized_device.startswith("cuda"):
        return "cuda"
    if normalized_device in {"auto", "cpu"}:
        return normalized_device
    return normalized_device or "unknown"


def _analysis_eta_metrics_path(config: dict) -> str:
    temp_dir = resolve_config_path(config["paths"]["temp_dir"])
    return os.path.join(temp_dir, "analysis_eta_metrics.json")


def _is_sane_stt_audio_rate(value: object) -> bool:
    try:
        rate = float(value)
    except (TypeError, ValueError):
        return False
    return 0.02 <= rate <= 20.0


def _load_analysis_eta_metrics(config: dict) -> dict:
    try:
        path = _analysis_eta_metrics_path(config)
        if os.path.exists(path):
            data = load_json_checkpoint(path)
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _stt_eta_baseline_rate(config: dict, device: str | None, execution_fingerprint: str | None = None) -> float | None:
    metrics = _load_analysis_eta_metrics(config)
    stt_metrics = metrics.get("stt") if isinstance(metrics.get("stt"), dict) else {}
    metric = None
    if isinstance(stt_metrics, dict) and execution_fingerprint:
        fingerprint_metrics = stt_metrics.get("fingerprints")
        if isinstance(fingerprint_metrics, dict):
            metric = fingerprint_metrics.get(execution_fingerprint)
    if metric is None and isinstance(stt_metrics, dict):
        legacy_device_metrics = stt_metrics.get("devices")
        if isinstance(legacy_device_metrics, dict):
            metric = legacy_device_metrics.get(_stt_eta_metric_key(device))
    if isinstance(metric, dict) and _is_sane_stt_audio_rate(metric.get("audio_seconds_per_real_second")):
        return float(metric["audio_seconds_per_real_second"])
    return None


def _record_stt_eta_baseline(
    config: dict,
    device: str | None,
    measured_audio_seconds: float,
    measured_real_seconds: float,
    execution_fingerprint: str | None = None,
) -> None:
    if measured_audio_seconds <= 0 or measured_real_seconds <= 0:
        return
    rate = measured_audio_seconds / measured_real_seconds
    if not _is_sane_stt_audio_rate(rate):
        return
    try:
        path = _analysis_eta_metrics_path(config)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        metrics = _load_analysis_eta_metrics(config)
        stt_metrics = metrics.get("stt") if isinstance(metrics.get("stt"), dict) else {}
        key = execution_fingerprint or _stt_eta_metric_key(device)
        metric_group_name = "fingerprints" if execution_fingerprint else "devices"
        metric_group = stt_metrics.get(metric_group_name) if isinstance(stt_metrics, dict) else {}
        if not isinstance(metric_group, dict):
            metric_group = {}
        previous = metric_group.get(key)
        previous_rate = previous.get("audio_seconds_per_real_second") if isinstance(previous, dict) else None
        if _is_sane_stt_audio_rate(previous_rate):
            rate = (float(previous_rate) * 0.7) + (rate * 0.3)
        metric_group[key] = {
            "audio_seconds_per_real_second": round(rate, 4),
            "sample_audio_seconds": round(float(measured_audio_seconds), 3),
            "sample_real_seconds": round(float(measured_real_seconds), 3),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        stt_metrics[metric_group_name] = metric_group
        metrics["stt"] = stt_metrics
        atomic_write_json(path, metrics)
    except Exception:
        pass


def _initial_stt_eta_seconds(
    total_audio_seconds: float,
    device: str | None,
    baseline_audio_seconds_per_real_second: float | None = None,
) -> int | None:
    if total_audio_seconds <= 0:
        return None
    normalized_device = str(device or "").strip().lower()
    if _is_sane_stt_audio_rate(baseline_audio_seconds_per_real_second):
        audio_seconds_per_real_second = float(baseline_audio_seconds_per_real_second)
    else:
        audio_seconds_per_real_second = 1.0 if normalized_device.startswith("cuda") else 0.25
    return max(1, int(total_audio_seconds / audio_seconds_per_real_second))


def _initial_diarization_eta_seconds(total_audio_seconds: float) -> int | None:
    if total_audio_seconds <= 0:
        return None
    return max(60, int(total_audio_seconds * 1.5))


def _remaining_diarization_eta_seconds(initial_eta_seconds: int | None, started_at: float) -> int | None:
    if initial_eta_seconds is None:
        return None
    return max(0, math.ceil(initial_eta_seconds - (time.monotonic() - started_at)))


def _generation_stop_request(generation_key: tuple[str, str] | None) -> dict | None:
    if not generation_key:
        return None
    with GENERATION_STATUS_LOCK:
        request = GENERATION_STOP_REQUESTS.get(generation_key)
        return dict(request) if request else None


def _raise_if_generation_stopped(generation_key: tuple[str, str] | None) -> None:
    request = _generation_stop_request(generation_key)
    if not request:
        return
    detail = DETAIL_DIARIZATION_DEFERRED if request.get("action") == "defer" else DETAIL_DIARIZATION_CANCELLED
    raise HTTPException(status_code=409, detail=detail)


def _update_diarization_display_segments(result_data: dict, segments: list) -> None:
    # A later alignment updates the original the browser can revert to. Edits remain effective in exports.
    field = "original_display_segments" if result_data.get("original_display_segments") else "display_segments"
    result_data[field] = segments


def _apply_diarization_stop_to_result(job_id: str, result_data: dict, action: str) -> bool:
    if not os.path.exists(_get_job_result_path(job_id)):
        return False
    latest_result = _load_latest_generation_result(job_id, result_data)
    raw_segments = latest_result.get("raw_stt_segments")
    if isinstance(raw_segments, list) and raw_segments:
        latest_result["segments"] = raw_segments
        latest_result["aligned_segments"] = raw_segments
        _update_diarization_display_segments(latest_result, raw_segments)
    latest_settings = latest_result.setdefault("settings", {})
    is_deferred = action == "defer"
    latest_settings.update({
        "diarization": False,
        "diarization_requested": True,
        "diarization_skipped": False,
        "diarization_deferred": is_deferred,
        "diarization_skip_reason": "",
        "diarization_skip_message": "",
        "diarization_defer_message": (
            "참석자 구분을 멈췄습니다. 원본 음성이 남아 있으면 이 회의록에서 다시 실행할 수 있습니다."
            if is_deferred
            else ""
        ),
        "diarization_generation_status": "deferred" if is_deferred else "cancelled",
    })
    latest_settings.pop("diarization_error_detail", None)
    latest_settings.pop("diarization_error_message", None)
    latest_summary = latest_result.setdefault("summary", {})
    latest_status = _ensure_generation_status(latest_summary)
    latest_status["speaker_context_summaries"] = "not_started"
    latest_summary["generation_status"] = latest_status
    latest_summary["speaker_context_summaries"] = []
    latest_summary["participant_summaries"] = []
    _save_job_result(job_id, latest_result)
    return True


def _refresh_summary_exports(job_id: str, result_data: dict) -> dict:
    from pipeline.export_docx import export_docx
    from pipeline.export_hwpx import export_hwpx
    from pipeline.export_markdown import export_markdown

    output_dir = _get_output_dir()
    md_path = os.path.abspath(os.path.join(output_dir, f"{job_id}_report.md"))
    docx_path = os.path.abspath(os.path.join(output_dir, f"{job_id}_report.docx"))
    hwpx_path = os.path.abspath(os.path.join(output_dir, f"{job_id}_report.hwpx"))
    for path in (md_path, docx_path, hwpx_path):
        if not path.startswith(output_dir + os.sep):
            raise HTTPException(status_code=400, detail="Invalid export path")

    result_data = _without_legacy_summary_guidance(result_data)
    export_markdown(result_data, md_path)
    export_docx(result_data, docx_path)
    export_hwpx(result_data, hwpx_path)
    return _result_outputs(job_id)


def _refresh_transcript_and_summary_exports(job_id: str, result_data: dict) -> dict:
    from pipeline.export_txt import export_txt
    from pipeline.transcript_display import get_transcript_segments

    output_dir = _get_output_dir()
    out_txt_path = os.path.abspath(os.path.join(output_dir, f"{job_id}_transcript.txt"))
    if not out_txt_path.startswith(output_dir + os.sep):
        raise HTTPException(status_code=400, detail="Invalid export path")
    export_txt(get_transcript_segments(result_data), out_txt_path)
    return _refresh_summary_exports(job_id, result_data)


def _participant_summaries_from_speaker_context(items: list[dict]) -> list[dict]:
    return [
        {
            "participant": item.get("display_name") or item.get("speaker") or "참석자",
            "summary": item.get("summary", ""),
            "key_points": item.get("key_points", []),
            "actions": item.get("actions", []),
        }
        for item in items
    ]


def _default_participant_label(value: str) -> str:
    label = str(value or "").strip()
    speaker_match = re.match(r"^SPEAKER[_\s-]?(\d+)$", label, re.IGNORECASE)
    if speaker_match:
        return f"참석자{int(speaker_match.group(1)) + 1:02d}"
    legacy_match = re.match(r"^화자(\d+)$", label)
    if legacy_match:
        digits = legacy_match.group(1)
        value = int(digits)
        participant_number = value + 1 if len(digits) >= 2 else max(1, value)
        return f"참석자{participant_number:02d}"
    return label or "참석자"


def _is_default_speaker_label(value: str) -> bool:
    label = str(value or "").strip()
    return bool(
        re.match(r"^SPEAKER[_\s-]?\d+$", label, re.IGNORECASE)
        or re.match(r"^화자\d+$", label)
        or re.match(r"^참석자\d+$", label)
    )


def _participant_copy_text(value: str) -> str:
    text = str(value or "")
    text = (
        text.replace("발화자 구분", "참석자 구분")
        .replace("화자 분리", "참석자 구분")
        .replace("화자 구분", "참석자 구분")
        .replace("화자별", "참석자별")
        .replace("화자 라벨", "자동 참석자 라벨")
        .replace("발화자", "참석자")
        .replace("발언자", "참석자")
    )
    return re.sub(r"화자\d+", lambda match: _default_participant_label(match.group(0)), text)


def _participant_copy_value(value):
    if isinstance(value, str):
        return _participant_copy_text(value)
    if isinstance(value, list):
        return [_participant_copy_value(item) for item in value]
    if isinstance(value, dict):
        return {key: _participant_copy_value(item) for key, item in value.items()}
    return value


def _speaker_label_for_export(speaker_labels: dict, speaker: str, fallback: str = "") -> str:
    speaker = str(speaker or "").strip()
    fallback = str(fallback or "").strip()
    explicit_label = str(speaker_labels.get(speaker) or speaker_labels.get(fallback) or "").strip()
    if explicit_label:
        return explicit_label
    if speaker and (not fallback or _is_default_speaker_label(fallback)):
        return _default_participant_label(speaker)
    return _default_participant_label(fallback or speaker)


def _speaker_label_replacements(speaker: str, previous_label: str, next_label: str) -> list[tuple[str, str]]:
    next_label = str(next_label or "").strip()
    if not next_label:
        return []

    replacements = []
    seen = set()
    for source in (previous_label, speaker):
        source = str(source or "").strip()
        if not source or source == next_label or source in seen:
            continue
        seen.add(source)
        replacements.append((source, next_label))
    return replacements


def _replace_speaker_label_text(value, replacements: list[tuple[str, str]]):
    if not replacements:
        return value
    if isinstance(value, str):
        next_value = value
        for source, target in sorted(replacements, key=lambda item: len(item[0]), reverse=True):
            next_value = next_value.replace(source, target)
        return next_value
    if isinstance(value, list):
        return [_replace_speaker_label_text(item, replacements) for item in value]
    return value


def _replace_speaker_label_fields(item: dict, replacements: list[tuple[str, str]]) -> dict:
    if not replacements:
        return item
    next_item = dict(item)
    for key in ("role_in_meeting", "summary", "key_points", "actions", "needs_check", "evidence"):
        if key in next_item:
            next_item[key] = _replace_speaker_label_text(next_item[key], replacements)
    return next_item


def _apply_speaker_labels_to_result_segments(
    result_data: dict,
    speaker_labels: dict,
    *,
    speaker_fallback_when_unlabeled: bool = False,
) -> dict:
    for key in ("segments", "display_segments"):
        segments = result_data.get(key)
        if not isinstance(segments, list):
            continue
        for segment in segments:
            if not isinstance(segment, dict):
                continue
            speaker = str(segment.get("speaker") or segment.get("speaker_id") or "").strip()
            if not speaker:
                continue
            fallback = speaker if speaker_fallback_when_unlabeled else str(segment.get("speaker_name") or "").strip()
            display_name = _speaker_label_for_export(speaker_labels, speaker, fallback)
            if display_name:
                segment["speaker_name"] = display_name
    return result_data


def _speaker_context_summaries_for_export(
    items: list[dict],
    speaker_labels: dict,
    *,
    speaker_fallback_when_unlabeled: bool = False,
) -> list[dict]:
    summaries = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        speaker = str(item.get("speaker") or item.get("participant") or "").strip()
        fallback_display_name = str(item.get("display_name") or item.get("displayName") or "").strip()
        if speaker_fallback_when_unlabeled and speaker:
            fallback_display_name = speaker
        display_name = _speaker_label_for_export(
            speaker_labels,
            speaker,
            fallback_display_name,
        )
        next_item = dict(item)
        if display_name:
            next_item["display_name"] = display_name
        replacements = _speaker_label_replacements(speaker, str(item.get("display_name") or item.get("displayName") or ""), display_name)
        next_item = _replace_speaker_label_fields(next_item, replacements)
        summaries.append(next_item)
    return summaries


def _participant_summaries_for_export(
    participant_summaries: list[dict],
    speaker_context_summaries: list[dict],
    speaker_labels: dict,
    *,
    speaker_fallback_when_unlabeled: bool = False,
) -> list[dict]:
    if speaker_context_summaries:
        return _participant_summaries_from_speaker_context(
            _speaker_context_summaries_for_export(
                speaker_context_summaries,
                speaker_labels,
                speaker_fallback_when_unlabeled=speaker_fallback_when_unlabeled,
            )
        )

    summaries = []
    for item in participant_summaries or []:
        if not isinstance(item, dict):
            continue
        speaker = str(item.get("speaker") or "").strip()
        participant = str(item.get("participant") or item.get("speaker") or "").strip()
        next_item = dict(item)
        if participant:
            previous_participant = participant
            fallback_participant = speaker if speaker_fallback_when_unlabeled and speaker else participant
            next_participant = _speaker_label_for_export(
                speaker_labels,
                speaker or participant,
                fallback_participant,
            )
            next_item["participant"] = next_participant
            replacements = _speaker_label_replacements(speaker, previous_participant, next_participant)
            next_item = _replace_speaker_label_fields(next_item, replacements)
        summaries.append(next_item)
    return summaries


def _apply_speaker_labels_to_result_summary(result_data: dict, *, speaker_fallback_when_unlabeled: bool = False) -> dict:
    summary = result_data.get("summary")
    if not isinstance(summary, dict):
        return result_data

    speaker_context_summaries = summary.get("speaker_context_summaries") or []
    participant_summaries = summary.get("participant_summaries") or []
    if not speaker_context_summaries and not participant_summaries:
        return result_data

    speaker_labels = _normalize_speaker_labels(result_data.get("speaker_labels"))
    next_speaker_context_summaries = _speaker_context_summaries_for_export(
        speaker_context_summaries,
        speaker_labels,
        speaker_fallback_when_unlabeled=speaker_fallback_when_unlabeled,
    )
    summary["speaker_context_summaries"] = next_speaker_context_summaries
    summary["participant_summaries"] = _participant_summaries_for_export(
        participant_summaries,
        next_speaker_context_summaries,
        speaker_labels,
        speaker_fallback_when_unlabeled=speaker_fallback_when_unlabeled,
    )
    return result_data


def _has_topic_title(sections: list | None) -> bool:
    return any(isinstance(section, dict) and str(section.get("topic") or "").strip() for section in sections or [])


def _clear_speaker_context_after_topic_change(result_data: dict, summary: dict, status: dict) -> None:
    if not _has_topic_title(summary.get("topic_sections")):
        return
    summary["speaker_context_summaries"] = []
    summary["participant_summaries"] = []
    status["speaker_context_summaries"] = "not_started"
    _clear_recovery_edit_flags(result_data, "speakerContextOutdated")


def _mark_meeting_report_outdated(result_data: dict, status: dict) -> None:
    status["meeting_report"] = "not_started"


def _valid_generated_topic_sections(topic_sections: list[dict]) -> list[dict]:
    sections = [
        section
        for section in topic_sections or []
        if isinstance(section, dict) and section.get("topic")
    ]
    if len(sections) == 1 and str(sections[0].get("topic") or "").strip() in GENERIC_SINGLE_TOPIC_TITLES:
        return []
    return sections


def _set_generation_error(summary: dict, detail: str, generation_kind: str) -> None:
    if generation_kind != "summary" and _has_unresolved_summary_error(summary):
        return
    summary["generation_error_detail"] = detail
    failure = failure_for_code(detail)
    if failure.code == detail:
        summary["generation_error"] = failure.as_detail(generation_kind)
    else:
        summary.pop("generation_error", None)


def _has_unresolved_summary_error(summary: dict) -> bool:
    error = summary.get("generation_error")
    return (
        isinstance(error, dict) and error.get("generation_kind") == "summary"
        and (summary.get("generation_status") or {}).get("summary") in {"failed", "skipped"}
    )


def _clear_generation_error(summary: dict, *, keep_summary_error: bool = False) -> None:
    if keep_summary_error and _has_unresolved_summary_error(summary):
        return
    summary.pop("generation_error_detail", None)
    summary.pop("generation_error", None)


def _mark_generation_failed(job_id: str, result_data: dict, summary_key: str, detail: str) -> dict:
    latest_result = _load_latest_generation_result(job_id, result_data)
    latest_summary = latest_result.setdefault("summary", {})
    latest_status = _ensure_generation_status(latest_summary)
    meeting_report = latest_result.get("meeting_report")
    if not isinstance(meeting_report, dict):
        meeting_report = {}
    existing_content = {
        "summary": _has_existing_summary_content(latest_summary),
        "topic_sections": bool(_valid_generated_topic_sections(latest_summary.get("topic_sections", []))),
        "speaker_context_summaries": bool(
            latest_summary.get("speaker_context_summaries")
            or latest_summary.get("participant_summaries")
        ),
        "meeting_report": bool(
            str(meeting_report.get("content") or "").strip()
            or meeting_report.get("sections")
        ),
    }.get(summary_key, False)
    latest_status[summary_key] = "completed" if existing_content else "failed"
    latest_summary["generation_status"] = latest_status
    _set_generation_error(latest_summary, detail, summary_key)
    _save_job_result(job_id, latest_result)
    return latest_result


def _restore_topic_section_status_after_custom_failure(
    job_id: str,
    result_data: dict,
    fallback_status: str,
    detail: str = "",
) -> dict:
    latest_result = _load_latest_generation_result(job_id, result_data)
    latest_summary = latest_result.setdefault("summary", {})
    latest_status = _ensure_generation_status(latest_summary)
    topic_sections = latest_summary.get("topic_sections") or []
    valid_topic_section_count = len([
        section
        for section in topic_sections
        if isinstance(section, dict) and section.get("topic")
    ])
    if valid_topic_section_count >= 1:
        latest_status["topic_sections"] = "completed"
        _clear_generation_error(latest_summary, keep_summary_error=True)
    else:
        latest_status["topic_sections"] = fallback_status
        if detail and fallback_status == "failed":
            _set_generation_error(latest_summary, detail, "topic_sections")
    latest_summary["generation_status"] = latest_status
    _save_job_result(job_id, latest_result)
    return latest_result


def _mark_diarization_failed(job_id: str, result_data: dict, detail: str, message: str = "") -> None:
    if not os.path.exists(_get_job_result_path(job_id)):
        return
    latest_result = _load_latest_generation_result(job_id, result_data)
    latest_settings = latest_result.setdefault("settings", {})
    latest_settings["diarization_generation_status"] = "failed"
    latest_settings["diarization_error_detail"] = detail
    latest_settings["diarization_error_message"] = message
    failure_states = {
        "diarization_resource_limit": (
            "resource_limit",
            "현재 음성 파일은 너무 길거나 커서 참석자 구분을 실행하지 않았습니다. 대화록은 그대로 사용할 수 있습니다.",
        ),
        "audio_required_for_diarization": (
            "source_not_preserved",
            "참석자 구분에 필요한 원본 음성을 찾지 못했습니다. 음성 파일을 다시 분석해 주세요.",
        ),
        "diarization_model_not_ready": (
            "model_not_ready",
            "참석자 구분 모델이 준비되지 않았습니다. 설정에서 모델 상태를 확인한 뒤 다시 실행해 주세요.",
        ),
        DETAIL_DIARIZATION_RUNTIME_ERROR: (
            "runtime_error",
            "참석자 구분 중 문제가 발생했습니다. 원본 음성과 모델 상태를 확인한 뒤 다시 실행해 주세요.",
        ),
    }
    failure_state = failure_states.get(detail)
    if failure_state:
        skip_reason, user_message = failure_state
        latest_settings.update({
            "diarization_requested": True,
            "diarization_skipped": True,
            "diarization_deferred": False,
            "diarization_skip_reason": skip_reason,
            "diarization_skip_message": user_message,
            "diarization_defer_message": "",
        })
    _save_job_result(job_id, latest_result)


def _should_mark_diarization_failed(exc: HTTPException) -> bool:
    detail = str(exc.detail)
    if exc.status_code == 409 and detail in {
        "diarization_already_completed",
        "diarization generation is already running",
    }:
        return False
    return True


@app.post("/api/outputs/{job_id}/generation-diarization-source")
async def get_output_diarization_source(job_id: str, request: Request, payload: dict | None = Body(None)) -> JSONResponse:
    _require_output_audio_origin(request)
    job_id = _validate_job_id(job_id)
    config = load_config()
    if _resolve_job_audio_path(config, job_id):
        return JSONResponse({"available": True}, headers={"Cache-Control": "no-store"})
    output_dir = resolve_config_path(config["paths"]["output_dir"])
    saved = _load_saved_analysis_result(os.path.join(output_dir, f"{job_id}_result.json"))
    recoverable = await asyncio.to_thread(_resolve_recoverable_source_path, config, job_id, payload, saved)
    has_source_identity = saved is not None or bool(_source_filename_candidates(payload))
    available = bool(recoverable) if recoverable or has_source_identity else None
    return JSONResponse({"available": available}, headers={"Cache-Control": "no-store"})


def _finish_diarization_stop(generation_key, action: str) -> None:
    deferred = action == "defer"
    _set_generation_progress(
        generation_key, GENERATION_PROGRESS.get(generation_key, {}).get("progress", 0),
        "참석자 구분을 멈췄습니다. 원본 음성이 남아 있으면 이 회의록에서 다시 실행할 수 있습니다."
        if deferred else "참석자 구분을 취소했습니다.",
        status="deferred" if deferred else "cancelled", active=False,
    )


def _run_diarization_exclusively(run, check_stop, on_wait):
    """Manual requests and the analysis pipeline share one native model slot."""
    if not DIARIZATION_EXECUTION.acquire(blocking=False):
        on_wait()
        while not DIARIZATION_EXECUTION.acquire(timeout=0.1):
            check_stop()
    try:
        check_stop()
        return run()
    finally:
        DIARIZATION_EXECUTION.release()


async def _await_diarization_worker(run, cancelled: threading.Event):
    # Cancelling the HTTP waiter does not stop a native thread. Keep the job
    # and its temporary audio reserved until that thread has actually exited.
    worker = asyncio.get_running_loop().run_in_executor(None, copy_context().run, run)
    try:
        return await asyncio.shield(worker)
    except asyncio.CancelledError:
        cancelled.set()
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if not worker.cancelled():
            worker.exception()
        raise


@app.post("/api/outputs/{job_id}/generate-diarization")
async def generate_output_diarization(job_id: str, payload: dict | None = Body(None)) -> dict:
    from pipeline.align_speakers import align_segments_with_speakers
    from pipeline.chunk_audio import get_wav_duration_seconds
    from pipeline.diarize import diarize_audio
    from pipeline.transcript_display import build_display_segments

    job_id = _validate_job_id(job_id)
    supplied_attempt = (payload or {}).get("attempt_id")
    try:
        attempt_id = str(UUID(supplied_attempt)) if isinstance(supplied_attempt, str) else None
    except ValueError:
        raise HTTPException(status_code=400, detail="invalid_diarization_attempt_id") from None
    if supplied_attempt is not None and attempt_id is None:
        raise HTTPException(status_code=400, detail="invalid_diarization_attempt_id")
    diarization_started_at = time.monotonic()
    generation_key = None
    config = None
    restored_source_audio = False
    restored_source_audio_deleted = False
    source_audio_path = None
    cancelled = threading.Event()

    def check_stop():
        if cancelled.is_set():
            raise AnalysisCancelledError("참석자 구분이 취소되었습니다.")
        _raise_if_generation_stopped(generation_key)

    def restore_audio():
        nonlocal source_audio_path, restored_source_audio
        check_stop()
        source_audio_path = _restore_recoverable_job_audio(config, job_id, payload, result_data, generation_key)
        restored_source_audio = bool(source_audio_path)

    try:
        with GENERATION_STATUS_LOCK:
            result_data, had_saved_result = _load_or_rebuild_job_result(job_id, payload, persist_rebuilt=False)
            source_segments = (
                result_data.get("raw_stt_segments")
                or result_data.get("aligned_segments")
                or result_data.get("segments")
                or []
            )
            raw_segments = numeric_transcript_segments(source_segments)
            if not raw_segments:
                raise HTTPException(status_code=400, detail="Transcript segments are required")
            result_settings = result_data.setdefault("settings", {})
            if result_settings.get("diarization"):
                raise HTTPException(status_code=409, detail="diarization_already_completed")
            generation_key = _begin_generation(job_id, "diarization", attempt_id=attempt_id)
            result_settings["diarization_generation_status"] = "generating"
            if had_saved_result:
                _save_job_result(job_id, result_data)

        config = load_config()
        _record_generation_progress(generation_key, 8, "참석자 구분 준비 중")
        _raise_if_generation_stopped(generation_key)
        source_audio_path = _resolve_job_audio_path(config, job_id)
        if not source_audio_path:
            _record_generation_progress(generation_key, 12, "원본 파일에서 참석자 구분용 음성 파일을 준비하는 중")
            _raise_if_generation_stopped(generation_key)
            await _await_diarization_worker(restore_audio, cancelled)
            _raise_if_generation_stopped(generation_key)
        if not source_audio_path:
            raise HTTPException(status_code=404, detail="audio_required_for_diarization")

        _record_generation_progress(generation_key, 15, "음성 파일 확인 중")
        _raise_if_generation_stopped(generation_key)
        source_duration_seconds = _require_analysis_wav_duration(source_audio_path)
        diarization_eta_seconds = _initial_diarization_eta_seconds(source_duration_seconds)
        decision = _diarization_resource_decision(
            config,
            source_duration_seconds,
            requested_override=True,
        )
        if decision.get("skipped"):
            raise HTTPException(status_code=409, detail="diarization_resource_limit")

        _record_generation_progress(generation_key, 22, "참석자 구분 모델 확인 중")
        _raise_if_generation_stopped(generation_key)
        diarize_model_path = resolve_diarization_model_path(BASE_DIR, config)
        if not diarize_model_path:
            raise HTTPException(status_code=409, detail="diarization_model_not_ready")

        min_spk = config.get("diarization", {}).get("min_speakers")
        max_spk = config.get("diarization", {}).get("max_speakers")
        model_started_at = time.monotonic()
        reporting_steps = True

        def report_diarization_step(message: str, step_progress: DiarizationStepProgress | None) -> None:
            with GENERATION_STATUS_LOCK:
                if not reporting_steps:
                    return
                check_stop()
                _set_generation_progress(
                    generation_key, 30, message,
                    eta_seconds=_remaining_diarization_eta_seconds(diarization_eta_seconds, model_started_at),
                    diarization_step_progress=step_progress,
                )

        def run_model():
            nonlocal model_started_at
            model_started_at = time.monotonic()
            report_diarization_step("참석자 음성 구간 분석 중", None)
            return diarize_audio(
                source_audio_path, diarize_model_path, min_spk, max_spk,
                progress_callback=report_diarization_step,
            )

        def wait_for_slot():
            _record_generation_progress(generation_key, 22, "다른 회의의 참석자 구분이 끝나면 시작합니다.")

        try:
            speaker_segments = await _await_diarization_worker(
                lambda: _run_diarization_exclusively(run_model, check_stop, wait_for_slot), cancelled,
            )
        finally:
            with GENERATION_STATUS_LOCK:
                reporting_steps = False
        _raise_if_generation_stopped(generation_key)
        _record_generation_progress(generation_key, 78, "참석자 구간을 대화록 시간과 맞추는 중", eta_seconds=5)
        aligned_segments = align_segments_with_speakers(copy.deepcopy(raw_segments), speaker_segments)
        _raise_if_generation_stopped(generation_key)
        _record_generation_progress(generation_key, 86, "참석자 구분을 대화록에 반영 중", eta_seconds=3)
        display_segments = build_display_segments(copy.deepcopy(aligned_segments))
        _raise_if_generation_stopped(generation_key)

        output_dir = _get_output_dir()
        temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
        checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
        ensure_job_checkpoint_dirs(checkpoint_paths)
        segments_fingerprint = _segment_fingerprint(raw_segments)
        config_fingerprint = _analysis_config_fingerprint(config)
        atomic_write_json(checkpoint_paths.diarization_segments_path, {
            "speaker_segments": speaker_segments,
            "config_fingerprint": config_fingerprint,
            "segments_fingerprint": segments_fingerprint,
        })
        atomic_write_json(checkpoint_paths.aligned_segments_path, {
            "segments": aligned_segments,
            "config_fingerprint": config_fingerprint,
            "segments_fingerprint": segments_fingerprint,
        })
        atomic_write_json(checkpoint_paths.display_segments_path, {
            "segments": display_segments,
            "config_fingerprint": config_fingerprint,
            "segments_fingerprint": segments_fingerprint,
        })
        _raise_if_generation_stopped(generation_key)

        with GENERATION_STATUS_LOCK:
            _raise_if_generation_stopped(generation_key)
            latest_result = _load_latest_generation_result(job_id, result_data)
            latest_result["segments"] = aligned_segments
            latest_result["aligned_segments"] = aligned_segments
            _update_diarization_display_segments(latest_result, display_segments)
            latest_result.setdefault("raw_stt_segments", raw_segments)
            latest_result["stage_elapsed_ms"] = {
                **(latest_result.get("stage_elapsed_ms") or {}),
                "diarization": round((time.monotonic() - diarization_started_at) * 1000),
            }
            latest_settings = latest_result.setdefault("settings", {})
            latest_settings.update({
                "diarization": True,
                "diarization_requested": True,
                "diarization_skipped": False,
                "diarization_deferred": False,
                "diarization_skip_reason": "",
                "diarization_skip_message": "",
                "diarization_defer_message": "",
                "diarization_generation_status": "completed",
                "diarization_resource_decision": {**decision, "run": True, "skipped": False},
            })
            latest_settings.pop("diarization_error_detail", None)
            latest_settings.pop("diarization_error_message", None)
            latest_summary = latest_result.setdefault("summary", {})
            latest_status = _ensure_generation_status(latest_summary)
            if latest_status.get("speaker_context_summaries") == "completed":
                latest_status["speaker_context_summaries"] = "not_started"
                latest_summary["speaker_context_summaries"] = []
                latest_summary["participant_summaries"] = []
            latest_summary["generation_status"] = latest_status
            _save_job_result(job_id, latest_result)
            result_data = latest_result

        export_error = None
        try:
            _raise_if_generation_stopped(generation_key)
            _record_generation_progress(generation_key, 94, "내보내기 파일 갱신 중", eta_seconds=2)
            outputs = _refresh_transcript_and_summary_exports(job_id, result_data)
        except HTTPException:
            raise
        except Exception:
            logging.exception("Failed to refresh summary exports after diarization")
            outputs = _result_outputs(job_id)
            export_error = "참석자 구분은 저장했지만 일부 문서 파일을 갱신하지 못했습니다."

        _write_job_state(checkpoint_paths, {
            "diarization_completed": True,
            "diarization_skipped": False,
            "diarization_deferred": False,
            "resume_supported": True,
        })
        _raise_if_generation_stopped(generation_key)
        _record_generation_progress(generation_key, 100, "참석자 구분 완료", status="completed", active=False, eta_seconds=0)
        if (
            restored_source_audio
            and source_audio_path
            and config is not None
            and not config.get("privacy", {}).get("preserve_extracted_audio", False)
        ):
            try:
                restored_source_audio_deleted = _delete_restored_diarization_audio(config, job_id, source_audio_path)
                if restored_source_audio_deleted:
                    outputs.pop("audio", None)
            except Exception:
                logging.exception("Failed to clean up restored diarization audio")
        return {
            "job_id": job_id,
            "segments": segments_for_ui(result_data.get("segments", [])),
            "display_segments": segments_for_ui(display_segments),
            "stage_elapsed_ms": result_data.get("stage_elapsed_ms"),
            "diarization_applied": True,
            "diarization_requested": True,
            "diarization_skipped": False,
            "diarization_deferred": False,
            "generation_status": result_data.get("summary", {}).get("generation_status", {}),
            "speaker_context_summaries": result_data.get("summary", {}).get("speaker_context_summaries", []),
            "participant_summaries": result_data.get("summary", {}).get("participant_summaries", []),
            "outputs": outputs,
            "export_error": export_error,
        }
    except asyncio.CancelledError:
        with GENERATION_STATUS_LOCK:
            if generation_key:
                # The stop endpoint has already persisted an explicit stop.
                stop = _generation_stop_request(generation_key)
                _finish_diarization_stop(generation_key, stop["action"] if stop else "cancel")
                if not stop and had_saved_result:
                    try:
                        latest = _load_job_result(job_id)
                        if latest.get("settings", {}).get("diarization_generation_status") == "generating":
                            latest["settings"]["diarization_generation_status"] = "cancelled"
                            _save_job_result(job_id, latest)
                    except Exception:
                        logging.exception("Failed to record disconnected diarization request")
        raise
    except HTTPException as exc:
        if str(exc.detail) in {DETAIL_DIARIZATION_CANCELLED, DETAIL_DIARIZATION_DEFERRED}:
            action = "defer" if str(exc.detail) == DETAIL_DIARIZATION_DEFERRED else "cancel"
            stop_state_saved = False
            with GENERATION_STATUS_LOCK:
                try:
                    _finish_diarization_stop(generation_key, action)
                    stop_state_saved = _apply_diarization_stop_to_result(
                        job_id,
                        result_data if "result_data" in locals() else {},
                        action,
                    )
                except Exception:
                    logging.exception("Failed to persist diarization stop state")
                    raise HTTPException(status_code=500, detail="diarization_stop_persist_failed")
            if stop_state_saved:
                try:
                    _refresh_transcript_and_summary_exports(job_id, _load_job_result(job_id))
                except Exception:
                    logging.exception("Failed to refresh exports after diarization stop")
            raise
        with GENERATION_STATUS_LOCK:
            try:
                _set_generation_progress(
                    generation_key,
                    GENERATION_PROGRESS.get(generation_key, {}).get("progress", 0),
                    str(exc.detail),
                    status="failed",
                    active=False,
                )
                if _should_mark_diarization_failed(exc):
                    _mark_diarization_failed(
                        job_id,
                        result_data if "result_data" in locals() else {},
                        str(exc.detail),
                        str(exc.detail),
                    )
            except Exception:
                pass
        raise
    except Exception as exc:
        with GENERATION_STATUS_LOCK:
            try:
                _set_generation_progress(
                    generation_key,
                    GENERATION_PROGRESS.get(generation_key, {}).get("progress", 0),
                    "참석자 구분 실행 중 오류가 발생했습니다.",
                    status="failed",
                    active=False,
                )
                _mark_diarization_failed(
                    job_id,
                    result_data if "result_data" in locals() else {},
                    DETAIL_DIARIZATION_RUNTIME_ERROR,
                    "참석자 구분 중 문제가 발생했습니다. 원본 음성과 모델 상태를 확인한 뒤 다시 실행해 주세요.",
                )
            except Exception:
                pass
        logging.exception("Failed to generate diarization")
        raise HTTPException(status_code=500, detail=DETAIL_DIARIZATION_RUNTIME_ERROR)
    finally:
        if (
            restored_source_audio
            and source_audio_path
            and config is not None
            and not restored_source_audio_deleted
            and not config.get("privacy", {}).get("preserve_extracted_audio", False)
        ):
            try:
                _delete_restored_diarization_audio(config, job_id, source_audio_path)
            except Exception:
                logging.exception("Failed to clean up restored diarization audio")
        with GENERATION_STATUS_LOCK:
            _end_generation(generation_key)


@app.post("/api/outputs/{job_id}/generate-summary")
async def generate_output_summary(job_id: str, payload: dict | None = Body(None)) -> dict:
    from pipeline.summarize import summarize_meeting
    from pipeline.transcript_display import get_transcript_segments

    job_id = _validate_job_id(job_id)
    generation_key = None
    try:
        with GENERATION_STATUS_LOCK:
            result_data, had_saved_result = _load_or_rebuild_job_result(
                job_id, payload, persist_rebuilt=False, organization_kind="summary",
            )
            manual_at_start = _summary_edited(result_data)
            if manual_at_start and (payload or {}).get("preserveUserSummary") is not True:
                raise HTTPException(status_code=409, detail=DETAIL_SUMMARY_INPUT_CHANGED)
            segments = get_transcript_segments(result_data)
            if not segments:
                raise HTTPException(status_code=400, detail="Transcript segments are required")
            input_fingerprint = _generation_input_fingerprint(result_data, segments)

            summary = result_data.setdefault("summary", {})
            before_summary = _summary_generation_fingerprint(summary)
            status = _ensure_generation_status(summary)
            if (job_id, "summary") in ACTIVE_GENERATIONS:
                raise HTTPException(status_code=409, detail="Summary is already being generated")
            had_completed_summary = _had_completed_manual_summary(summary, status["summary"])
            generation_key = _begin_generation(job_id, "summary")
            summary["summary_completed_before_generation"] = had_completed_summary
            status["summary"] = "generating"
            if had_saved_result:
                _save_job_result(job_id, result_data)

        generation_error = None
        try:
            config = load_config()
            readiness = await asyncio.to_thread(_summary_model_readiness, config, preparation_timeout_seconds=SUMMARY_PREPARATION_SECONDS)
            if not readiness["ready"]:
                failure = failure_for_code(str(readiness.get("reason") or "model_missing"))
                summary_data = _failed_summary(failure)
            else:
                def generate_prepared_summary():
                    model = readiness.get("model") or _configured_summary_model(config)
                    with prepared_ollama_runtime(model if readiness.get("runtime_prepared") else ""):
                        return summarize_meeting(
                            segments,
                            model,
                            meeting_context={**_meeting_context_from_result_data(result_data),
                                             **saved_title_context(result_data)},
                        )

                summary_data = await asyncio.to_thread(generate_prepared_summary)
        except Exception as exc:
            generation_error = _generation_http_exception(exc, "summary")
            summary_data = {}
            logging.exception("Failed to generate summary")

        with GENERATION_STATUS_LOCK:
            latest_result = _load_latest_generation_result(job_id, result_data)
            latest_summary = latest_result.setdefault("summary", {})
            latest_summary.pop("summary_completed_before_generation", None)
            latest_status = _ensure_generation_status(latest_summary)
            if (manual_at_start != _summary_edited(latest_result)
                    or _generation_input_fingerprint(latest_result, get_transcript_segments(latest_result)) != input_fingerprint
                    or _summary_generation_fingerprint(latest_summary) != before_summary):
                latest_status["summary"] = "completed" if _summary_edited(latest_result) else "not_started"
                if os.path.exists(_get_job_result_path(job_id)):
                    _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail=DETAIL_SUMMARY_INPUT_CHANGED)
            previous_topic_sections = latest_summary.get("topic_sections", [])
            previous_speaker_context = latest_summary.get("speaker_context_summaries", [])
            previous_participant_summaries = latest_summary.get("participant_summaries", [])

            summary_state = (
                _summary_status(summary_data)
                if isinstance(summary_data.get("generation_status"), dict)
                else "completed"
            )
            if summary_state == "failed":
                failure = _summary_failure_from_result(summary_data)
                generation_error = HTTPException(
                    status_code=failure.http_status,
                    detail=failure.as_detail("summary"),
                )
            if generation_error is not None:
                code = generation_error.detail["code"]
                latest_status["summary"] = _summary_status_after_failure(had_completed_summary, code)
                _set_generation_error(latest_summary, code, "summary")
                if os.path.exists(_get_job_result_path(job_id)):
                    _save_job_result(job_id, latest_result)
                raise generation_error
            if manual_at_start and (summary_state != "completed" or not isinstance(summary_data.get("overview"), str)
                                    or not summary_data["overview"].strip()):
                latest_status["summary"] = "completed"
                _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail="summary_model_not_ready")
            if summary_state == "skipped" and had_completed_summary:
                latest_status["summary"] = "completed"
                latest_summary["generation_status"] = latest_status
                _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail="summary_model_not_ready")
            _clear_generation_error(latest_summary)
            # The primary fields always feed reports and recovery. A model response
            # replaces only the AI draft once the user has saved a version.
            manual = _summary_edited(latest_result)
            if summary_state == "completed":
                meta = latest_result.get("transcript_edit_meta")
                if not isinstance(meta, dict):
                    meta = latest_result["transcript_edit_meta"] = {}
                old_ai = meta.get("aiSummary") if manual else {
                    "summary": latest_summary.get("overview"), "actions": latest_summary.get("actions") or [],
                    "decisions": latest_summary.get("decisions") or [], "outdated": bool(meta.get("summaryOutdated")),
                }
                if had_completed_summary and isinstance(old_ai, dict) and old_ai.get("summary"):
                    archived = {**old_ai}
                    if meta.get("aiSavedAt"):
                        archived["savedAt"] = meta["aiSavedAt"]
                    meta["aiHistory"] = [archived, *(meta.get("aiHistory") or [])][:10]
                meta["aiSavedAt"] = datetime.now(timezone.utc).isoformat()
            if manual:
                meta = latest_result["transcript_edit_meta"]
                meta["aiSummary"] = {
                    "summary": summary_data["overview"],
                    "decisions": summary_data.get("decisions") or [],
                    "actions": summary_data.get("actions") or [],
                }
                latest_summary.update({key: value for key, value in summary_data.items()
                                       if key not in {"overview", "decisions", "actions"}})
            else:
                latest_summary.update(summary_data)
            latest_summary["topic_sections"] = []
            latest_summary["speaker_context_summaries"] = []
            latest_summary["participant_summaries"] = []
            latest_status["summary"] = summary_state
            if summary_state == "completed":
                latest_status["topic_sections"] = "not_started"
                latest_status["speaker_context_summaries"] = "not_started"
                if not manual:
                    _clear_recovery_edit_flags(latest_result, "summaryEdited", "summaryOutdated")
                _clear_recovery_edit_flags(latest_result, "topicSectionsOutdated", "speakerContextOutdated")
                _mark_meeting_report_outdated(latest_result, latest_status)
            elif summary_state == "skipped":
                latest_status["topic_sections"] = "skipped"
                latest_status["speaker_context_summaries"] = "skipped"
                _mark_meeting_report_outdated(latest_result, latest_status)
            else:
                latest_status["topic_sections"] = "not_started"
                latest_status["speaker_context_summaries"] = "not_started"
                _mark_meeting_report_outdated(latest_result, latest_status)
            latest_summary["generation_status"] = latest_status
            _save_job_result(job_id, latest_result)
            result_data = latest_result
            summary = {**latest_summary, **summary_data} if manual else latest_summary
            status = latest_status

        export_error = None
        try:
            outputs = _refresh_transcript_and_summary_exports(job_id, result_data)
        except Exception:
            logging.exception("Failed to refresh exports after summary generation")
            outputs = _result_outputs(job_id)
            export_error = "정리는 완료됐지만 다운로드 파일 갱신은 실패했습니다."

        return {
            "job_id": job_id,
            "summary": summary.get("overview", ""),
            "topics": summary.get("topics", []),
            "actions": summary.get("actions", []),
            "decisions": summary.get("decisions", []),
            "needs_check": summary.get("needs_check", []),
            "topic_sections": summary.get("topic_sections", []),
            "speaker_context_summaries": summary.get("speaker_context_summaries", []),
            "participant_summaries": summary.get("participant_summaries", []),
            "generation_status": status,
            "outputs": outputs,
            "export_error": export_error,
            "cleared_topic_sections": bool(previous_topic_sections),
            "ai_history": (latest_result.get("transcript_edit_meta") or {}).get("aiHistory", []),
            "ai_saved_at": (latest_result.get("transcript_edit_meta") or {}).get("aiSavedAt"),
            "cleared_speaker_context_summaries": bool(previous_speaker_context or previous_participant_summaries),
        }
    finally:
        with GENERATION_STATUS_LOCK:
            _end_generation(generation_key)


@app.post("/api/outputs/{job_id}/generate-topic-sections")
async def generate_output_topic_sections(job_id: str, payload: dict | None = Body(None)) -> dict:
    from pipeline.transcript_display import get_transcript_segments

    job_id = _validate_job_id(job_id)
    generation_key = None
    try:
        with GENERATION_STATUS_LOCK:
            result_data, had_saved_result = _load_or_rebuild_job_result(
                job_id, payload, persist_rebuilt=False, organization_kind="topic_sections",
            )
            segments = get_transcript_segments(result_data)
            if not segments:
                raise HTTPException(status_code=400, detail="Transcript segments are required")
            segments_fingerprint = _segment_fingerprint(segments)
            input_fingerprint = _generation_input_fingerprint(result_data, segments)

            summary = result_data.setdefault("summary", {})
            summary_fingerprint = _summary_generation_fingerprint(summary)
            status = _ensure_generation_status(summary)
            if status.get("topic_sections") == "generating":
                raise HTTPException(status_code=409, detail="Topic sections are already being generated")
            generation_key = _begin_generation(job_id, "topic_sections")
            status["topic_sections"] = "generating"
            if had_saved_result:
                _save_job_result(job_id, result_data)

        try:
            config = load_config()
            from pipeline.summarize import generate_topic_sections

            topic_sections = await asyncio.to_thread(
                lambda: generate_topic_sections(
                    segments,
                    _current_summary_context(result_data, summary, status),
                    _resolve_organization_model(config),
                    meeting_context=_meeting_context_from_result_data(result_data),
                )
            )
        except Exception as exc:
            http_error = _generation_http_exception(exc, "topic_sections")
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _mark_generation_failed(job_id, result_data, "topic_sections", http_error.detail["code"])
            logging.exception("Failed to generate topic sections")
            raise http_error

        topic_sections = _valid_generated_topic_sections(topic_sections)
        if not topic_sections:
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _mark_generation_failed(job_id, result_data, "topic_sections", DETAIL_TOPIC_EMPTY_RESULT)
            raise HTTPException(status_code=502, detail=DETAIL_TOPIC_EMPTY_RESULT)

        with GENERATION_STATUS_LOCK:
            latest_result = _load_latest_generation_result(job_id, result_data)
            latest_summary = latest_result.setdefault("summary", {})
            if (
                _segment_fingerprint(get_transcript_segments(latest_result)) != segments_fingerprint
                or _generation_input_fingerprint(latest_result, get_transcript_segments(latest_result)) != input_fingerprint
                or _summary_generation_fingerprint(latest_summary) != summary_fingerprint
            ):
                latest_status = _ensure_generation_status(latest_summary)
                latest_status["topic_sections"] = "not_started"
                if os.path.exists(_get_job_result_path(job_id)):
                    _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail=DETAIL_TOPIC_INPUT_CHANGED)
            latest_status = _ensure_generation_status(latest_summary)
            _clear_speaker_context_after_topic_change(latest_result, latest_summary, latest_status)
            latest_summary["topic_sections"] = topic_sections
            existing_topics = [topic for topic in latest_summary.get("topics", []) if isinstance(topic, str) and topic.strip()]
            generated_topics = [section["topic"] for section in topic_sections if section.get("topic")]
            latest_summary["topics"] = list(dict.fromkeys(existing_topics + generated_topics))
            latest_status["topic_sections"] = "completed"
            _clear_recovery_edit_flags(latest_result, "topicSectionsOutdated")
            _mark_meeting_report_outdated(latest_result, latest_status)
            latest_summary["generation_status"] = latest_status
            _clear_generation_error(latest_summary, keep_summary_error=True)
            _save_job_result(job_id, latest_result)
            result_data = latest_result
            summary = latest_summary
            status = latest_status

        export_error = None
        try:
            outputs = _refresh_transcript_and_summary_exports(job_id, result_data)
        except Exception:
            logging.exception("Failed to refresh exports after topic section generation")
            outputs = _result_outputs(job_id)
            export_error = "정리는 완료됐지만 다운로드 파일 갱신은 실패했습니다."

        return {
            "job_id": job_id,
            "topic_sections": topic_sections,
            "topics": summary.get("topics", []),
            "generation_status": status,
            "speaker_context_summaries": summary.get("speaker_context_summaries", []),
            "participant_summaries": summary.get("participant_summaries", []),
            "outputs": outputs,
            "export_error": export_error,
        }
    finally:
        with GENERATION_STATUS_LOCK:
            _end_generation(generation_key)


@app.post("/api/outputs/{job_id}/generate-topic-section")
async def generate_output_topic_section(job_id: str, payload: dict | None = Body(None)) -> dict:
    from pipeline.transcript_display import get_transcript_segments

    job_id = _validate_job_id(job_id)
    payload = payload or {}
    topic_title = str(
        payload.get("topicTitle")
        or payload.get("topic_title")
        or payload.get("title")
        or ""
    ).strip()
    if not topic_title:
        raise HTTPException(status_code=400, detail="Topic title is required")

    generation_key = None
    try:
        with GENERATION_STATUS_LOCK:
            result_data, had_saved_result = _load_or_rebuild_job_result(
                job_id, payload, persist_rebuilt=False, organization_kind="topic_sections",
            )
            segments = get_transcript_segments(result_data)
            if not segments:
                raise HTTPException(status_code=400, detail="Transcript segments are required")
            segments_fingerprint = _segment_fingerprint(segments)
            input_fingerprint = _generation_input_fingerprint(result_data, segments)

            summary = result_data.setdefault("summary", {})
            summary_fingerprint = _summary_generation_fingerprint(summary)
            status = _ensure_generation_status(summary)
            if status.get("topic_sections") == "generating":
                raise HTTPException(status_code=409, detail="Topic sections are already being generated")
            generation_key = _begin_generation(job_id, "topic_sections")
            status["topic_sections"] = "generating"
            if had_saved_result:
                _save_job_result(job_id, result_data)

        try:
            config = load_config()
            readiness = await asyncio.to_thread(_summary_model_readiness, config)
            if not readiness["ready"]:
                raise HTTPException(status_code=409, detail="summary_model_not_ready")

            from pipeline.summarize import generate_topic_section_for_title

            topic_section = await asyncio.to_thread(
                lambda: generate_topic_section_for_title(
                    segments,
                    _current_summary_context(result_data, summary, status),
                    topic_title,
                    _resolve_summary_model(config),
                    meeting_context=_meeting_context_from_result_data(result_data),
                )
            )
        except HTTPException:
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _restore_topic_section_status_after_custom_failure(job_id, result_data, "not_started")
            raise
        except Exception as exc:
            http_error = _generation_http_exception(exc, "topic_sections")
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _restore_topic_section_status_after_custom_failure(
                        job_id,
                        result_data,
                        "failed",
                        http_error.detail["code"],
                    )
            logging.exception("Failed to generate topic section")
            raise http_error

        if not topic_section:
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _restore_topic_section_status_after_custom_failure(
                        job_id,
                        result_data,
                        "failed",
                        DETAIL_TOPIC_EMPTY_RESULT,
                    )
            raise HTTPException(status_code=502, detail=DETAIL_TOPIC_EMPTY_RESULT)

        with GENERATION_STATUS_LOCK:
            latest_result = _load_latest_generation_result(job_id, result_data)
            latest_summary = latest_result.setdefault("summary", {})
            if (
                _segment_fingerprint(get_transcript_segments(latest_result)) != segments_fingerprint
                or _generation_input_fingerprint(latest_result, get_transcript_segments(latest_result)) != input_fingerprint
                or _summary_generation_fingerprint(latest_summary) != summary_fingerprint
            ):
                latest_status = _ensure_generation_status(latest_summary)
                latest_status["topic_sections"] = "not_started"
                if os.path.exists(_get_job_result_path(job_id)):
                    _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail=DETAIL_TOPIC_INPUT_CHANGED)

            latest_status = _ensure_generation_status(latest_summary)
            existing_sections = [
                section
                for section in latest_summary.get("topic_sections", [])
                if isinstance(section, dict) and section.get("topic")
            ]
            topic_key = topic_title.strip().casefold()
            replaced = False
            next_sections = []
            for section in existing_sections:
                if str(section.get("topic", "")).strip().casefold() == topic_key:
                    next_sections.append(topic_section)
                    replaced = True
                else:
                    next_sections.append(section)
            if not replaced:
                next_sections.append(topic_section)

            _clear_speaker_context_after_topic_change(latest_result, latest_summary, latest_status)
            latest_summary["topic_sections"] = next_sections
            existing_topics = [topic for topic in latest_summary.get("topics", []) if isinstance(topic, str) and topic.strip()]
            latest_summary["topics"] = list(dict.fromkeys(existing_topics + [section["topic"] for section in next_sections if section.get("topic")]))
            latest_status["topic_sections"] = "completed" if len(next_sections) >= 1 else "not_started"
            _mark_meeting_report_outdated(latest_result, latest_status)
            latest_summary["generation_status"] = latest_status
            _clear_generation_error(latest_summary, keep_summary_error=True)
            _save_job_result(job_id, latest_result)
            result_data = latest_result
            summary = latest_summary
            status = latest_status

        export_error = None
        try:
            outputs = _refresh_transcript_and_summary_exports(job_id, result_data)
        except Exception:
            logging.exception("Failed to refresh exports after custom topic section generation")
            outputs = _result_outputs(job_id)
            export_error = "정리는 완료됐지만 다운로드 파일 갱신은 실패했습니다."

        return {
            "job_id": job_id,
            "topic_section": topic_section,
            "topic_sections": summary.get("topic_sections", []),
            "topics": summary.get("topics", []),
            "generation_status": status,
            "speaker_context_summaries": summary.get("speaker_context_summaries", []),
            "participant_summaries": summary.get("participant_summaries", []),
            "outputs": outputs,
            "export_error": export_error,
        }
    finally:
        with GENERATION_STATUS_LOCK:
            _end_generation(generation_key)


@app.post("/api/outputs/{job_id}/generate-speaker-context")
async def generate_output_speaker_context(job_id: str, payload: dict | None = Body(None)) -> dict:
    from pipeline.transcript_display import get_transcript_segments

    job_id = _validate_job_id(job_id)
    generation_key = None
    try:
        with GENERATION_STATUS_LOCK:
            result_data, had_saved_result = _load_or_rebuild_job_result(
                job_id, payload, persist_rebuilt=False, organization_kind="speaker_context_summaries",
            )
            segments = get_transcript_segments(result_data)
            if not segments:
                raise HTTPException(status_code=400, detail="Transcript segments are required")
            segments_fingerprint = _segment_fingerprint(segments)
            input_fingerprint = _generation_input_fingerprint(result_data, segments)

            summary = result_data.setdefault("summary", {})
            summary_fingerprint = _summary_generation_fingerprint(summary)
            status = _ensure_generation_status(summary)
            topic_sections = (
                _valid_generated_topic_sections(summary.get("topic_sections", []))
                if status.get("topic_sections") == "completed"
                and not _organization_result_outdated(result_data, "topicSectionsOutdated", "topic_sections_outdated")
                else []
            )
            if status.get("speaker_context_summaries") == "generating":
                raise HTTPException(status_code=409, detail="Speaker context summaries are already being generated")
            generation_key = _begin_generation(job_id, "speaker_context_summaries")
            status["speaker_context_summaries"] = "generating"
            if had_saved_result:
                _save_job_result(job_id, result_data)

        try:
            config = load_config()
            from pipeline.summarize import generate_speaker_context_summaries

            speaker_context_summaries = await asyncio.to_thread(
                lambda: generate_speaker_context_summaries(
                    segments,
                    _current_summary_context(result_data, summary, status),
                    topic_sections,
                    _resolve_organization_model(config),
                    meeting_context=_meeting_context_from_result_data(result_data),
                )
            )
        except Exception as exc:
            http_error = _generation_http_exception(exc, "speaker_context_summaries")
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _mark_generation_failed(
                        job_id,
                        result_data,
                        "speaker_context_summaries",
                        http_error.detail["code"],
                    )
            logging.exception("Failed to generate speaker context summaries")
            raise http_error

        if not speaker_context_summaries:
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _mark_generation_failed(
                        job_id,
                        result_data,
                        "speaker_context_summaries",
                        DETAIL_SPEAKER_EMPTY_RESULT,
                    )
            raise HTTPException(status_code=502, detail=DETAIL_SPEAKER_EMPTY_RESULT)

        with GENERATION_STATUS_LOCK:
            latest_result = _load_latest_generation_result(job_id, result_data)
            latest_summary = latest_result.setdefault("summary", {})
            if (
                _segment_fingerprint(get_transcript_segments(latest_result)) != segments_fingerprint
                or _generation_input_fingerprint(latest_result, get_transcript_segments(latest_result)) != input_fingerprint
                or _summary_generation_fingerprint(latest_summary) != summary_fingerprint
            ):
                latest_status = _ensure_generation_status(latest_summary)
                latest_status["speaker_context_summaries"] = "not_started"
                if os.path.exists(_get_job_result_path(job_id)):
                    _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail=DETAIL_SPEAKER_INPUT_CHANGED)
            latest_status = _ensure_generation_status(latest_summary)
            latest_summary["speaker_context_summaries"] = speaker_context_summaries
            latest_summary["participant_summaries"] = _participant_summaries_from_speaker_context(speaker_context_summaries)
            latest_status["speaker_context_summaries"] = "completed"
            _clear_recovery_edit_flags(latest_result, "speakerContextOutdated")
            _mark_meeting_report_outdated(latest_result, latest_status)
            latest_summary["generation_status"] = latest_status
            _clear_generation_error(latest_summary, keep_summary_error=True)
            _save_job_result(job_id, latest_result)
            result_data = latest_result
            summary = latest_summary
            status = latest_status

        export_error = None
        try:
            outputs = _refresh_transcript_and_summary_exports(job_id, result_data)
        except Exception:
            logging.exception("Failed to refresh exports after speaker context generation")
            outputs = _result_outputs(job_id)
            export_error = "정리는 완료됐지만 다운로드 파일 갱신은 실패했습니다."

        return {
            "job_id": job_id,
            "speaker_context_summaries": speaker_context_summaries,
            "participant_summaries": summary["participant_summaries"],
            "generation_status": status,
            "outputs": outputs,
            "export_error": export_error,
        }
    finally:
        with GENERATION_STATUS_LOCK:
            _end_generation(generation_key)


@app.post("/api/outputs/{job_id}/generate-report")
async def generate_output_meeting_report(job_id: str, payload: dict | None = Body(None)) -> dict:
    from pipeline.transcript_display import get_transcript_segments

    job_id = _validate_job_id(job_id)
    generation_key = None
    try:
        with GENERATION_STATUS_LOCK:
            staged_base = None
            if payload and os.path.exists(_get_job_result_path(job_id)):
                stored = _load_job_result(job_id)
                if _can_stage_report_record(job_id, stored, payload):
                    staged_base = stored
            if staged_base is not None:
                # The browser can own the current organized record. Stage it
                # in memory until the first report succeeds on an unchanged base.
                result_data = _apply_payload_transcript_override(copy.deepcopy(staged_base), payload)
                had_saved_result = True
            else:
                result_data, had_saved_result = _load_or_rebuild_job_result(
                    job_id, payload, persist_rebuilt=False, organization_kind="meeting_report",
                )
            segments = get_transcript_segments(result_data)
            if not segments:
                raise HTTPException(status_code=400, detail="Transcript segments are required")
            if _organized_record_outdated(result_data.get("transcript_edit_meta")):
                raise HTTPException(status_code=409, detail=DETAIL_REPORT_INPUT_CHANGED)
            input_fingerprint = _report_generation_fingerprint(result_data, segments)

            summary = result_data.setdefault("summary", {})
            status = _ensure_generation_status(summary)
            status.setdefault("meeting_report", "completed" if result_data.get("meeting_report") else "not_started")
            if status.get("summary") != "completed" or not str(summary.get("overview") or "").strip():
                raise HTTPException(status_code=409, detail="Summary must be generated before meeting report")
            if status.get("summary") == "skipped":
                raise HTTPException(status_code=409, detail="summary_model_not_ready")
            if status.get("meeting_report") == "generating":
                raise HTTPException(status_code=409, detail="Meeting report is already being generated")
            generation_key = _begin_generation(job_id, "meeting_report")
            previous_report_status = status["meeting_report"]
            status["meeting_report"] = "generating"
            summary["generation_status"] = status
            if staged_base is not None:
                _ensure_generation_status(staged_base["summary"])["meeting_report"] = "generating"
                _save_job_result(job_id, staged_base)
            elif had_saved_result:
                _save_job_result(job_id, result_data)

        try:
            config = load_config()
            readiness = await asyncio.to_thread(_summary_model_readiness, config)
            if not readiness["ready"]:
                with GENERATION_STATUS_LOCK:
                    if os.path.exists(_get_job_result_path(job_id)):
                        latest_result = _load_latest_generation_result(job_id, result_data)
                        latest_summary = latest_result.setdefault("summary", {})
                        latest_status = _ensure_generation_status(latest_summary)
                        if latest_status.get("meeting_report") == "generating":
                            latest_status["meeting_report"] = previous_report_status
                        latest_summary["generation_status"] = latest_status
                        _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail="summary_model_not_ready")

            from pipeline.summarize import generate_meeting_report

            meeting_report = await asyncio.to_thread(
                lambda: generate_meeting_report(
                    segments,
                    _current_summary_context(result_data, summary, status),
                    summary.get("topic_sections", []),
                    summary.get("speaker_context_summaries", []),
                    result_data.get("report_template", {}),
                    _resolve_summary_model(config),
                    meeting_context=_meeting_context_from_result_data(result_data),
                )
            )
        except HTTPException:
            raise
        except Exception as exc:
            http_error = _generation_http_exception(exc, "meeting_report")
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _mark_generation_failed(job_id, result_data, "meeting_report", http_error.detail["code"])
            logging.exception("Failed to generate meeting report")
            raise http_error

        if not meeting_report or not str(meeting_report.get("content") or "").strip():
            with GENERATION_STATUS_LOCK:
                if os.path.exists(_get_job_result_path(job_id)):
                    _mark_generation_failed(job_id, result_data, "meeting_report", DETAIL_REPORT_EMPTY_RESULT)
            raise HTTPException(status_code=502, detail=DETAIL_REPORT_EMPTY_RESULT)

        with GENERATION_STATUS_LOCK:
            latest_result = _load_latest_generation_result(job_id, result_data)
            if staged_base is not None:
                if latest_result != staged_base:
                    if os.path.exists(_get_job_result_path(job_id)):
                        current = _ensure_generation_status(latest_result.setdefault("summary", {}))
                        if current.get("meeting_report") == "generating":
                            current["meeting_report"] = previous_report_status
                            _save_job_result(job_id, latest_result)
                    raise HTTPException(status_code=409, detail=DETAIL_REPORT_INPUT_CHANGED)
                latest_result = result_data
            latest_segments = get_transcript_segments(latest_result)
            latest_summary = latest_result.setdefault("summary", {})
            if _report_generation_fingerprint(latest_result, latest_segments) != input_fingerprint:
                latest_status = _ensure_generation_status(latest_summary)
                latest_status["meeting_report"] = "not_started"
                latest_summary["generation_status"] = latest_status
                if os.path.exists(_get_job_result_path(job_id)):
                    _save_job_result(job_id, latest_result)
                raise HTTPException(status_code=409, detail=DETAIL_REPORT_INPUT_CHANGED)

            latest_status = _ensure_generation_status(latest_summary)
            report_template_id = latest_result.get("selected_report_template_id", "standard-minutes")
            report_payload = {
                "templateId": report_template_id,
                "generatedAt": datetime.now().isoformat(timespec="seconds"),
                "content": str(meeting_report.get("content") or "").strip(),
                "sections": meeting_report.get("sections") or [],
            }
            report_payload = _meeting_report_with_template_snapshot(
                report_payload,
                latest_result.get("report_template", {}),
                report_template_id,
            )
            latest_result["meeting_report"] = report_payload
            latest_status["meeting_report"] = "completed"
            latest_summary["generation_status"] = latest_status
            _clear_generation_error(latest_summary)
            _save_job_result(job_id, latest_result)
            result_data = latest_result
            status = latest_status

        export_error = None
        try:
            outputs = _refresh_transcript_and_summary_exports(job_id, result_data)
        except Exception:
            logging.exception("Failed to refresh exports after meeting report generation")
            outputs = _result_outputs(job_id)
            export_error = "보고서는 생성됐지만 다운로드 파일 갱신은 실패했습니다."

        return {
            "job_id": job_id,
            "meeting_report": result_data.get("meeting_report", {}),
            "generation_status": status,
            "outputs": outputs,
            "export_error": export_error,
        }
    finally:
        with GENERATION_STATUS_LOCK:
            _end_generation(generation_key)


def _safe_export_name(title: str, extension: str) -> str:
    safe = "".join("-" if ch in '/\\?%*:|"<> ' else ch for ch in title.strip())
    safe = safe.strip(".- ")
    safe = safe[:MAX_EXPORT_STEM_CHARS].rstrip(".- ")
    return f"{safe or 'meeting-minutes'}.{extension}"


def _safe_export_id(value: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", value.strip())
    safe = safe.strip("._-")
    return safe[:80] or "record"


def _unique_download_path(filename: str) -> Path:
    downloads_dir = Path.home() / "Downloads"
    if not downloads_dir.exists():
        downloads_dir = Path.home()
    downloads_dir.mkdir(parents=True, exist_ok=True)

    candidate = downloads_dir / filename
    stem = candidate.stem
    suffix = candidate.suffix
    counter = 1
    while candidate.exists():
        candidate = downloads_dir / f"{stem}_{counter}{suffix}"
        counter += 1
    return candidate


def _allowed_save_copy_origins() -> set[str]:
    configured = os.environ.get("MEETING_AI_SAVE_COPY_ALLOWED_ORIGINS", "")
    origins = {
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
    }
    origins.update(origin.strip() for origin in configured.split(",") if origin.strip())
    return origins


def _require_save_copy_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if not origin or origin not in _allowed_save_copy_origins():
        raise HTTPException(status_code=403, detail="Save-copy is only available from the desktop app")


def _require_output_audio_origin(request: Request) -> None:
    if not api_auth_enforcement_enabled():
        # Preserve the existing development and desktop origin contract.
        _require_save_copy_origin(request)
        return
    # Authentication and export capability remain enforced by the middleware.
    # Legacy save-copy overrides must not widen the authenticated web boundary.
    origin = request.headers.get("origin")
    if not origin or origin not in configured_exact_origins():
        raise HTTPException(status_code=403, detail="Audio origin is not allowed")


def _resolve_config_ffmpeg_path(config: dict) -> str:
    ffmpeg_path = str(config.get("paths", {}).get("ffmpeg") or "ffmpeg")
    if ffmpeg_path.lower() != "ffmpeg" and not os.path.isabs(ffmpeg_path):
        ffmpeg_path = os.path.normpath(os.path.join(BASE_DIR, ffmpeg_path))
    return ffmpeg_path


def _validate_audio_extract_filename(filename: str | None) -> str:
    suffix = Path(filename or "").suffix.lower()
    if not suffix or suffix not in AUDIO_EXTRACT_SOURCE_EXTENSIONS:
        raise HTTPException(status_code=400, detail="지원하지 않는 파일 형식입니다.")
    return suffix


def _audio_extract_error_message(error: Exception) -> str:
    raw_message = str(error)
    normalized = raw_message.lower()
    no_audio_markers = (
        "does not contain any stream",
        "matches no streams",
        "stream map",
        "output file does not contain any stream",
        "audio:0kib",
    )
    if any(marker in normalized for marker in no_audio_markers):
        return "선택한 파일에서 음성 트랙을 찾지 못했습니다."
    if "ffmpeg를 찾을 수 없습니다" in raw_message:
        return "음성 추출 도구를 찾지 못했습니다."
    return "음성 파일로 저장하지 못했습니다."


async def _save_upload_to_path(file: UploadFile, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as buffer:
        while chunk := await file.read(1024 * 1024):
            buffer.write(chunk)


def _path_is_within(path: str, root: str) -> bool:
    try:
        return os.path.commonpath([os.path.abspath(path), os.path.abspath(root)]) == os.path.abspath(root)
    except ValueError:
        return False


def _resolve_job_audio_path(config: dict, job_id: str) -> str | None:
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    jobs_root = os.path.abspath(os.path.join(temp_dir, "jobs"))
    candidates = [
        os.path.abspath(checkpoint_paths.source_wav_path),
        os.path.abspath(os.path.join(checkpoint_paths.root_dir, "source.wav")),
    ]
    for candidate in candidates:
        if _path_is_within(candidate, jobs_root) and os.path.exists(candidate):
            return candidate
    return None


def _require_analysis_wav_duration(path: str) -> float:
    from pipeline.chunk_audio import get_wav_duration_seconds

    try:
        return enforce_media_duration(get_wav_duration_seconds(path))
    except MediaDurationError:
        raise
    except Exception:
        raise MediaDurationError("media_duration_unavailable") from None


def _safe_source_filename(value) -> str:
    if not isinstance(value, str):
        return ""
    normalized = value.strip().replace("\\", "/")
    filename = normalized.rsplit("/", 1)[-1].strip()
    if not filename or filename in {".", ".."}:
        return ""
    return filename


def _source_filename_candidates(*payloads: dict | None) -> list[str]:
    candidates: list[str] = []
    seen: set[str] = set()

    def add(value) -> None:
        filename = _safe_source_filename(value)
        key = filename.casefold()
        if filename and key not in seen:
            candidates.append(filename)
            seen.add(key)

    for payload in payloads:
        if not isinstance(payload, dict):
            continue
        add(payload.get("sourceFile"))
        add(payload.get("source_file"))
        add(payload.get("source_filename"))
        meeting = payload.get("meeting")
        if isinstance(meeting, dict):
            add(meeting.get("sourceFile"))
            add(meeting.get("source_file"))
            add(meeting.get("source_filename"))
    return candidates


def _source_filename_match_keys(filename: str) -> set[str]:
    collapsed = re.sub(r"\s+", " ", filename).strip()
    compact = re.sub(r"[\s_]+", "", filename)
    return {filename.casefold(), collapsed.casefold(), compact.casefold()}


def _is_recoverable_source_filename(filename: str) -> bool:
    return Path(filename).suffix.casefold() in RECOVERABLE_SOURCE_EXTENSIONS


def _known_source_roots() -> list[str]:
    project_root = os.path.abspath(os.path.dirname(BASE_DIR))
    roots = [
        os.path.join(project_root, "releases", "lmo_audio"),
        os.path.join(project_root, "video"),
        os.path.join(project_root, "samples"),
    ]
    unique_roots: list[str] = []
    seen: set[str] = set()
    for root in roots:
        root = os.path.abspath(root)
        key = os.path.normcase(root)
        if key not in seen and os.path.isdir(root):
            unique_roots.append(root)
            seen.add(key)
    return unique_roots


def _resolve_job_upload_source_path(config: dict, job_id: str, source_filenames: list[str]) -> str | None:
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    upload_root = os.path.abspath(checkpoint_paths.upload_dir)
    candidates: list[str] = []

    for filename in source_filenames:
        if not _is_recoverable_source_filename(filename):
            continue
        suffix = Path(filename).suffix
        if suffix:
            candidates.append(os.path.abspath(get_job_upload_path(checkpoint_paths, suffix)))

    seen: set[str] = set()
    for candidate in candidates:
        key = os.path.normcase(candidate)
        if key in seen:
            continue
        seen.add(key)
        if (
            _path_is_within(candidate, upload_root)
            and os.path.isfile(candidate)
            and os.path.getsize(candidate) > 0
        ):
            return candidate
    return None


def _matches_source_fingerprint(path: str, fingerprint: str) -> bool:
    try:
        return hash_file_contents(path) == fingerprint
    except OSError:
        return False


def _known_source_file_candidates(source_filenames: list[str]) -> Iterator[str]:
    match_keys: set[str] = set()
    for filename in source_filenames:
        if _is_recoverable_source_filename(filename):
            match_keys.update(_source_filename_match_keys(filename))
    if not match_keys:
        return

    for root in _known_source_roots():
        try:
            with os.scandir(root) as entries:
                for entry in entries:
                    if not (_source_filename_match_keys(entry.name) & match_keys):
                        continue
                    candidate = os.path.realpath(entry.path)
                    if _path_is_within(candidate, os.path.realpath(root)) and entry.is_file():
                        yield candidate
        except OSError:
            continue


def _recoverable_source_candidates(
    config: dict,
    job_id: str,
    payload: dict | None,
    result_data: dict | None,
) -> Iterator[tuple[str, str | None]]:
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    state = _load_job_state(checkpoint_paths)
    source_filenames = _source_filename_candidates(payload, result_data, state)
    fingerprint = state.get("input_fingerprint")
    if not isinstance(fingerprint, str) or not re.fullmatch(r"[a-f0-9]{64}", fingerprint):
        fingerprint = None

    upload_source_path = _resolve_job_upload_source_path(config, job_id, source_filenames)
    if upload_source_path:
        yield upload_source_path, fingerprint
    if fingerprint is not None:
        for path in _known_source_file_candidates(source_filenames):
            yield path, fingerprint


def _resolve_recoverable_source_path(config, job_id, payload, result_data) -> str | None:
    for path, fingerprint in _recoverable_source_candidates(config, job_id, payload, result_data):
        if fingerprint is None or _matches_source_fingerprint(path, fingerprint):
            return path
    return None


def _restore_recoverable_job_audio(config, job_id, payload, result_data, generation_key) -> str | None:
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    for path, fingerprint in _recoverable_source_candidates(config, job_id, payload, result_data):
        _raise_if_generation_stopped(generation_key)
        if fingerprint is None:
            # A legacy upload is trusted only within this job's own directory.
            return _restore_job_audio_path_for_diarization(config, job_id, path)
        # Verify the bytes that FFmpeg will open, even if the original is replaced during recovery.
        with tempfile.TemporaryDirectory(prefix="diarization-source-", dir=temp_dir) as directory:
            snapshot = os.path.join(directory, os.path.basename(path))
            try:
                source = open(path, "rb")
            except OSError:
                continue
            with source, open(snapshot, "wb") as target:
                shutil.copyfileobj(source, target)
            if _matches_source_fingerprint(snapshot, fingerprint):
                _raise_if_generation_stopped(generation_key)
                return _restore_job_audio_path_for_diarization(config, job_id, snapshot)
    return None


def _restore_job_audio_path_for_diarization(
    config: dict,
    job_id: str,
    source_path: str,
) -> str | None:
    from pipeline.audio_preprocess import convert_to_wav

    source_path = os.path.abspath(source_path)
    if not os.path.isfile(source_path):
        return None
    validate_media_duration(source_path)

    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    state = _load_job_state(checkpoint_paths)
    jobs_root = os.path.abspath(os.path.join(temp_dir, "jobs"))
    source_wav_path = os.path.abspath(checkpoint_paths.source_wav_path)
    if not _path_is_within(source_wav_path, jobs_root):
        return None

    ensure_job_checkpoint_dirs(checkpoint_paths)
    ffmpeg_path = str(config.get("paths", {}).get("ffmpeg") or "ffmpeg")
    if ffmpeg_path.lower() != "ffmpeg" and not os.path.isabs(ffmpeg_path):
        ffmpeg_path = os.path.normpath(os.path.join(BASE_DIR, ffmpeg_path))

    restore_preprocessing = state.get("preprocessing_config")
    if not isinstance(restore_preprocessing, dict):
        restore_preprocessing = config.get("preprocessing", {})

    preprocess_result = convert_to_wav(
        source_path,
        source_wav_path,
        ffmpeg_path,
        preprocessing=restore_preprocessing,
    )
    if not os.path.isfile(source_wav_path) or os.path.getsize(source_wav_path) <= 0:
        return None
    _require_analysis_wav_duration(source_wav_path)

    preprocessing_applied = (
        preprocess_result.get("preprocessing", {})
        if isinstance(preprocess_result, dict)
        else {}
    )
    source_filename = os.path.basename(source_path)
    _write_job_state(checkpoint_paths, {
        "source_file": source_filename,
        "source_filename": source_filename,
        "source_wav_completed": True,
        "source_wav_deleted": False,
        "source_wav_path": source_wav_path,
        "source_wav_size": os.path.getsize(source_wav_path),
        "source_wav_restored": True,
        "source_wav_restored_from": source_filename,
        "preprocessing_config": restore_preprocessing,
        "preprocessing_applied": preprocessing_applied,
        "preserve_source_audio": bool(config.get("privacy", {}).get("preserve_extracted_audio", False)),
        "resume_supported": True,
    })
    return source_wav_path


def _delete_restored_diarization_audio(config: dict, job_id: str, source_audio_path: str) -> bool:
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    jobs_root = os.path.abspath(os.path.join(temp_dir, "jobs"))
    source_audio_path = os.path.abspath(source_audio_path)
    if not _path_is_within(source_audio_path, jobs_root) or not os.path.exists(source_audio_path):
        return False
    os.remove(source_audio_path)
    _write_job_state(checkpoint_paths, {
        "source_wav_completed": False,
        "source_wav_deleted": True,
        "source_wav_deleted_at": datetime.now().isoformat(),
    })
    return True


def _copy_file_atomic(source_path: str, target_path: Path) -> None:
    temp_path = target_path.with_name(f".{target_path.name}.{time.time_ns()}.part")
    try:
        with open(source_path, "rb") as source, open(temp_path, "xb") as target:
            shutil.copyfileobj(source, target, length=1024 * 1024)
        os.replace(temp_path, target_path)
    except Exception:
        try:
            temp_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def _export_record_to_download_path(kind: str, payload: dict, target_path: Path) -> dict:
    temp_path = target_path.with_name(f".{target_path.name}.{time.time_ns()}.part")
    try:
        result_data = _export_record_to_path(kind, payload, str(temp_path))
        os.replace(temp_path, target_path)
        return result_data
    except Exception:
        try:
            temp_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def _normalize_export_scope(value) -> str:
    scope = str(value or "full").strip().lower()
    return scope if scope in {"transcript", "organized", "report", "full"} else "full"


def _export_download_title(payload: dict, base_title: str) -> str:
    custom_filename = str(payload.get("downloadFilename") or payload.get("download_filename") or "").strip()
    if custom_filename:
        return custom_filename

    suffixes = {
        "transcript": "대화록",
        "organized": "기록정리",
        "report": "보고서",
        "full": "전체",
    }
    scope = _normalize_export_scope(payload.get("exportScope") or payload.get("export_scope"))
    suffix = suffixes.get(scope, "전체")
    if suffix and base_title.endswith(f"_{suffix}"):
        return base_title
    return f"{base_title}_{suffix}" if suffix else base_title


def _auto_save_completed_outputs(
    *,
    result_data: dict,
    title: str,
    hwpx_path: str | None,
    audio_path: str | None,
    privacy_config: dict,
) -> tuple[dict[str, str], dict[str, str]]:
    saved: dict[str, str] = {}
    errors: dict[str, str] = {}
    safe_title = title or result_data.get("summary", {}).get("title") or "회의록"

    if privacy_config.get("auto_save_hwpx_copy", False) and (not hwpx_path or not os.path.exists(hwpx_path)):
        errors["hwpx"] = "HWPX 파일이 아직 만들어지지 않았습니다."
    elif privacy_config.get("auto_save_hwpx_copy", False):
        try:
            target_path = _unique_download_path(_safe_export_name(safe_title, "hwpx"))
            _copy_file_atomic(str(hwpx_path), target_path)
            saved["hwpx"] = str(target_path)
        except Exception as exc:
            logging.exception("Failed to auto-save HWPX copy")
            errors["hwpx"] = str(exc) or "HWPX 자동 저장 실패"

    if privacy_config.get("auto_save_audio_copy", False) and (not audio_path or not os.path.exists(audio_path)):
        errors["audio"] = "음성 파일이 아직 만들어지지 않았습니다."
    elif privacy_config.get("auto_save_audio_copy", False):
        try:
            target_path = _unique_download_path(_safe_export_name(f"{safe_title}_음성", "wav"))
            _copy_file_atomic(str(audio_path), target_path)
            saved["audio"] = str(target_path)
        except Exception as exc:
            logging.exception("Failed to auto-save audio copy")
            errors["audio"] = str(exc) or "음성 파일 자동 저장 실패"

    return saved, errors


def _export_record_to_path(kind: str, payload: dict, output_path: str) -> dict:
    result_data = _meeting_record_to_export_result(payload)
    selection = payload.get("selectedReportTemplateId") or payload.get("selected_report_template_id")
    template = result_data["report_template"]
    if not selection and isinstance(template, dict):
        selection = template.get("id")
    report = result_data["meeting_report"]
    saved_template_id = (report.get("templateId") or report.get("template_id")) if isinstance(report, dict) else None
    edit_meta = payload.get("transcriptEditMeta") or payload.get("transcript_edit_meta")
    if payload.get("reportArchived") is True or _organized_record_outdated(edit_meta) or (
        isinstance(selection, str) and selection and saved_template_id and saved_template_id != selection
    ):
        result_data["report_archived"] = True
    if kind == "txt":
        requested_scope = payload.get("exportScope") or payload.get("export_scope")
        if requested_scope and result_data["export_scope"] in {"full", "report"}:
            from pipeline.export_markdown import export_markdown

            export_markdown(result_data, output_path, plain_text=True)
        else:
            # Preserve transcript TXT, including legacy callers without a scope.
            from pipeline.export_txt import export_txt
            from pipeline.transcript_display import get_transcript_segments

            export_txt(get_transcript_segments(result_data), output_path)
    elif kind == "md":
        from pipeline.export_markdown import export_markdown

        export_markdown(result_data, output_path)
    elif kind == "docx":
        from pipeline.export_docx import export_docx

        export_docx(result_data, output_path)
    elif kind == "hwpx":
        from pipeline.export_hwpx import export_hwpx

        export_hwpx(result_data, output_path)
    else:
        raise HTTPException(status_code=404, detail="Unknown export type")
    return result_data


def _time_to_seconds(value) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    if not isinstance(value, str):
        return 0.0

    parts = value.strip().split(":")
    try:
        if len(parts) == 3:
            hours, minutes, seconds = parts
            return int(hours) * 3600 + int(minutes) * 60 + float(seconds)
        if len(parts) == 2:
            minutes, seconds = parts
            return int(minutes) * 60 + float(seconds)
        return float(value)
    except ValueError:
        return 0.0


def _normalize_speaker_labels(value) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    labels = {}
    for key, label in value.items():
        speaker = str(key or "").strip()
        display_name = str(label or "").strip()
        if speaker and display_name:
            labels[speaker] = display_name
    return labels


def _payload_speaker_labels(payload: dict) -> dict[str, str]:
    if "speakerLabels" in payload:
        return _normalize_speaker_labels(payload.get("speakerLabels"))
    if "speaker_labels" in payload:
        return _normalize_speaker_labels(payload.get("speaker_labels"))
    return {}


def _payload_has_key(payload: dict, *keys: str) -> bool:
    return any(key in payload for key in keys)


def _payload_segments(payload: dict, *keys: str) -> list:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, list):
            return value
    return []


def _normalize_payload_segments(
    items: list,
    speaker_labels: dict[str, str],
    *,
    speaker_fallback_when_unlabeled: bool = False,
    original_segments: list[dict] | None = None,
) -> list[dict]:
    segments = []
    for index, segment in enumerate(items or []):
        speaker = (
            segment.get("speaker")
            or segment.get("speaker_id")
            or segment.get("speaker_name")
            or ""
        )
        speaker = str(speaker or "").strip()
        fallback_speaker = (
            speaker
            if speaker_fallback_when_unlabeled and speaker
            else (
                segment.get("displaySpeaker")
                or segment.get("display_speaker")
                or segment.get("speaker_name")
                or speaker
            )
        )
        display_speaker = _speaker_label_for_export(speaker_labels, speaker, str(fallback_speaker or ""))
        normalized = {
            "start": _time_to_seconds(segment.get("start", 0.0)),
            "end": _time_to_seconds(segment.get("end", 0.0)),
            "speaker": speaker,
            "speaker_name": display_speaker or speaker,
            "text": segment.get("text", ""),
            "timing_approximate": bool(segment.get("timingApproximate") or segment.get("timing_approximate")),
            "display_only": bool(segment.get("displayOnly") or segment.get("display_only")),
            **speaker_review_flags(segment),
            **review_fields(segment),
        }
        source_count = segment.get("sourceSegmentCount", segment.get("source_segment_count"))
        if isinstance(source_count, int) and not isinstance(source_count, bool) and source_count > 0:
            normalized["source_segment_count"] = source_count
        if original_segments is not None and len(original_segments) == len(items):
            original = original_segments[index]
            # The same paragraph position and displayed bounds can retain its
            # metadata even when its text/name is edited. Changed boundaries or
            # a different paragraph count use the supplied values instead.
            same_bounds = all(
                segment.get(key) == original.get(key)
                or (
                    isinstance(segment.get(key), str)
                    and segment[key] == seconds_to_timestamp(_time_to_seconds(original.get(key, 0.0)))
                )
                for key in ("start", "end")
            )
            if same_bounds:
                for key in ("start", "end", "source_segment_count"):
                    if key in original:
                        normalized[key] = copy.deepcopy(original[key])
        segments.append(normalized)
    return segments


def _meeting_record_to_export_result(payload: dict) -> dict:
    has_speaker_labels = _payload_has_key(payload, "speakerLabels", "speaker_labels")
    speaker_labels = _payload_speaker_labels(payload)
    segments = _normalize_payload_segments(
        _payload_segments(payload, "segments"),
        speaker_labels,
        speaker_fallback_when_unlabeled=has_speaker_labels,
    )
    edited_payload_segments = _payload_segments(payload, "editedDisplaySegments", "edited_display_segments")
    base_display_segments = _payload_segments(payload, "displaySegments", "display_segments", "sentenceSegments", "sentence_segments")
    if edited_payload_segments:
        display_source_segments = edited_payload_segments
    elif _payload_has_key(payload, "editedDisplaySegments", "edited_display_segments"):
        display_source_segments = base_display_segments
    else:
        display_source_segments = base_display_segments
    display_segments = _normalize_payload_segments(
        display_source_segments,
        speaker_labels,
        speaker_fallback_when_unlabeled=has_speaker_labels,
    )

    title = str(payload.get("title") or "회의록")
    speaker_context_summaries = _speaker_context_summaries_for_export(
        payload.get("speakerContextSummaries") or payload.get("speaker_context_summaries") or [],
        speaker_labels,
        speaker_fallback_when_unlabeled=has_speaker_labels,
    )
    participant_summaries = _participant_summaries_for_export(
        payload.get("participantSummaries") or payload.get("participant_summaries") or [],
        speaker_context_summaries,
        speaker_labels,
        speaker_fallback_when_unlabeled=has_speaker_labels,
    )
    selected_report_template_id = payload.get("selectedReportTemplateId") or payload.get("selected_report_template_id") or "standard-minutes"
    report_template = payload.get("reportTemplate") or payload.get("report_template") or {}
    meeting_report = payload.get("meetingReport") or payload.get("meeting_report") or {}
    report_template_id = str(
        (meeting_report.get("templateId") or meeting_report.get("template_id") or selected_report_template_id)
        if isinstance(meeting_report, dict)
        else selected_report_template_id
    )
    meeting_report = _meeting_report_with_template_snapshot(meeting_report, report_template, report_template_id)
    supplied_times = payload.get("analysisStageElapsedMs", payload.get("stage_elapsed_ms"))
    stage_elapsed_ms = {}
    if isinstance(supplied_times, dict):
        for stage in ("transcript", "diarization"):
            value = supplied_times.get(stage)
            if type(value) in (int, float) and 0 <= value < math.inf:
                stage_elapsed_ms[stage] = value
    return {
        "job_id": payload.get("jobId") or payload.get("id") or datetime.now().strftime("%Y%m%d_%H%M%S"),
        **({"stage_elapsed_ms": stage_elapsed_ms} if stage_elapsed_ms else {}),
        "export_scope": _normalize_export_scope(payload.get("exportScope") or payload.get("export_scope")),
        "source_file": payload.get("sourceFile") or "",
        "created_at": payload.get("date") or datetime.now().isoformat(timespec="seconds"),
        "participants": payload.get("participants") or "",
        "meeting_purpose": payload.get("meetingPurpose") or payload.get("meeting_purpose") or "",
        "selected_report_template_id": selected_report_template_id,
        "report_template": report_template,
        "selected_context_template_id": payload.get("selectedContextTemplateId") or payload.get("selected_context_template_id") or "general",
        "context_template": payload.get("contextTemplate") or payload.get("context_template") or {},
        "selected_term_glossary_ids": payload.get("selectedTermGlossaryIds") or payload.get("selected_term_glossary_ids") or [],
        "term_glossaries": payload.get("termGlossaries") or payload.get("term_glossaries") or [],
        "stt_hotwords": payload.get("sttHotwords") or payload.get("stt_hotwords") or [],
        "meeting_report": meeting_report,
        "segments": segments,
        "display_segments": display_segments,
        "speaker_labels": speaker_labels,
        "settings": {
            "diarization": payload.get("diarizationApplied", payload.get("diarization_applied")) is True,
            "diarization_skipped": bool(payload.get("diarizationSkipped") or payload.get("diarization_skipped")),
            "diarization_skip_message": payload.get("diarizationSkipMessage") or payload.get("diarization_skip_message") or "",
        },
        "summary": {
            "title": title,
            "overview": _summary_field(payload, "summary"),
            "topics": _participant_copy_value(payload.get("topics") or []),
            "topic_sections": _participant_copy_value(payload.get("topicSections") or payload.get("topic_sections") or []),
            "participant_summaries": participant_summaries,
            "speaker_context_summaries": speaker_context_summaries,
            "generation_status": _canonical_generation_status(
                payload.get("generationStatus") if "generationStatus" in payload else payload.get("generation_status"),
            ),
            "actions": _summary_field(payload, "actions"),
            "decisions": _summary_field(payload, "decisions"),
            "needs_check": _participant_copy_value(payload.get("needs_check") or payload.get("needsCheck") or []),
        },
    }


def _apply_payload_metadata_override(result_data: dict, payload: dict | None) -> dict:
    if not payload:
        return result_data

    if "sourceFile" in payload or "source_file" in payload:
        result_data["source_file"] = payload.get("sourceFile") or payload.get("source_file") or ""
    if "date" in payload:
        result_data["created_at"] = payload.get("date") or result_data.get("created_at") or ""
        result_data["meeting_date"] = result_data["created_at"]
    if "participants" in payload:
        result_data["participants"] = payload.get("participants") or ""
    if "meetingPurpose" in payload or "meeting_purpose" in payload:
        result_data["meeting_purpose"] = payload.get("meetingPurpose") or payload.get("meeting_purpose") or ""
    if "selectedReportTemplateId" in payload or "selected_report_template_id" in payload:
        result_data["selected_report_template_id"] = (
            payload.get("selectedReportTemplateId") or payload.get("selected_report_template_id") or "standard-minutes"
        )
    if "reportTemplate" in payload or "report_template" in payload:
        result_data["report_template"] = payload.get("reportTemplate") or payload.get("report_template") or {}
    if "selectedContextTemplateId" in payload or "selected_context_template_id" in payload:
        result_data["selected_context_template_id"] = (
            payload.get("selectedContextTemplateId") or payload.get("selected_context_template_id") or "general"
        )
    if "contextTemplate" in payload or "context_template" in payload:
        result_data["context_template"] = payload.get("contextTemplate") or payload.get("context_template") or {}
    if "selectedTermGlossaryIds" in payload or "selected_term_glossary_ids" in payload:
        result_data["selected_term_glossary_ids"] = payload.get("selectedTermGlossaryIds") or payload.get("selected_term_glossary_ids") or []
    if "termGlossaries" in payload or "term_glossaries" in payload:
        result_data["term_glossaries"] = payload.get("termGlossaries") or payload.get("term_glossaries") or []
    if "meetingReport" in payload or "meeting_report" in payload:
        result_data["meeting_report"] = payload.get("meetingReport") or payload.get("meeting_report") or {}
    if "title" in payload:
        summary = result_data.setdefault("summary", {})
        title = payload.get("title") or result_data.get("meeting_title") or summary.get("title") or "회의록"
        summary["title"] = title
        result_data["meeting_title"] = title
    return result_data


def _can_stage_report_record(job_id: str, stored: dict, payload: dict) -> bool:
    summary = stored.get("summary") or {}
    if _summary_edited(stored):
        # A stale first-report request must not replace a synced manual edit.
        return False
    if ((payload.get("jobId") or payload.get("job_id")) != job_id
            or not summary or stored.get("meeting_report") or payload.get("meetingReport") or payload.get("meeting_report")
            or _organized_record_outdated(stored.get("transcript_edit_meta"))
            or not isinstance(payload.get("summary"), str) or not payload["summary"].strip()):
        return False
    for camel, snake in (
        ("topics", "topics"), ("actions", "actions"), ("decisions", "decisions"),
        ("needsCheck", "needs_check"), ("topicSections", "topic_sections"),
        ("speakerContextSummaries", "speaker_context_summaries"), ("participantSummaries", "participant_summaries"),
    ):
        incoming = payload.get(camel) if camel in payload else payload.get(snake)
        if summary.get(snake) and not (isinstance(incoming, list) and incoming):
            return False
    return True


def _valid_summary_revision(value: object) -> bool:
    return (isinstance(value, dict) and isinstance(value.get("summary"), str) and bool(value["summary"].strip())
            and isinstance(value.get("savedAt", ""), str) and isinstance(value.get("outdated", False), bool)
            and all(isinstance(value.get(k), list) and all(isinstance(item, str) for item in value[k])
                    for k in ("decisions", "actions")))


def _summary_edited(record: dict) -> bool:
    meta = record.get("transcriptEditMeta") or record.get("transcript_edit_meta")
    return isinstance(meta, dict) and meta.get("summaryEdited") is True


def _summary_field(payload: dict, key: str):
    value = payload.get(key)
    if _summary_edited(payload):
        if key == "summary":
            valid = isinstance(value, str) and value.strip()
        else:
            valid = isinstance(value, list) and all(isinstance(item, str) and item.strip() for item in value)
        if not valid:
            raise HTTPException(status_code=422, detail="편집한 요약과 항목을 확인해 주세요.")
        return value
    return _participant_copy_value(value or ("" if key == "summary" else []))


def _protect_saved_organization(result_data: dict, payload: dict, kind: str) -> dict:
    summary = result_data.get("summary") or {}
    if _summary_edited(result_data) or _summary_edited(payload):
        # A stale tab must not regenerate from a different revision of the user's edits.
        if (not _summary_edited(payload) or any(
                _summary_field(payload, key) != summary.get(field)
                for key, field in (("summary", "overview"), ("actions", "actions"), ("decisions", "decisions")))):
            raise HTTPException(status_code=409, detail=DETAIL_SUMMARY_INPUT_CHANGED)
    fields = (
        ("topicSections", "topic_sections"),
        ("speakerContextSummaries", "speaker_context_summaries"),
        ("participantSummaries", "participant_summaries"),
    )
    saved_topics = _has_topic_title(summary.get("topic_sections"))
    saved_speakers = bool(summary.get("speaker_context_summaries") or summary.get("participant_summaries"))
    if kind == "topic_sections" and saved_topics and saved_speakers:
        # Match the browser's confirmation condition, including older records
        # where optional lists are absent rather than explicitly empty.
        has_topic_snapshot = _has_topic_title(_payload_segments(payload, "topicSections", "topic_sections"))
        has_speaker_snapshot = any(_payload_segments(payload, camel, snake) for camel, snake in fields[1:])
        if not has_topic_snapshot or not has_speaker_snapshot:
            raise HTTPException(status_code=409, detail="저장된 정리 결과가 화면과 다릅니다. 회의록을 다시 열고 시도해 주세요.")

    protected_payload = dict(payload)
    edit_meta = payload.get("transcriptEditMeta") or payload.get("transcript_edit_meta")
    if _payload_has_key(payload, "transcriptEditMeta", "transcript_edit_meta") and not isinstance(edit_meta, dict):
        edit_meta = {}
    # An older window cannot mark saved results current. Only successful
    # regeneration clears these flags, including when a prior attempt failed.
    if isinstance(edit_meta, dict):
        stored_meta = result_data.get("transcript_edit_meta") or {}
        if isinstance(stored_meta, dict):
            for key in ("userSavedAt", "userHistory"):
                if key in stored_meta:
                    edit_meta = {**edit_meta, key: stored_meta[key]}
                    protected_payload["transcriptEditMeta"] = edit_meta
        for flag, alias in _ORGANIZATION_FLAGS:
            if _organization_result_outdated(result_data, flag, alias):
                edit_meta = {**edit_meta, flag: True}
                protected_payload["transcriptEditMeta"] = edit_meta
    # Generation requests carry the whole browser snapshot for recovery.
    # Only sync-record may edit existing organization fields from that snapshot.
    if "meeting_report" in result_data:
        protected_payload.pop("meetingReport", None)
        protected_payload.pop("meeting_report", None)
    for camel, snake in (
        ("summary", "overview"), ("topics", "topics"), ("decisions", "decisions"),
        ("actions", "actions"), ("needsCheck", "needs_check"),
    ):
        if snake in summary:
            protected_payload.pop(camel, None)
            protected_payload.pop(snake, None)
    for camel, snake in fields:
        # An explicitly cleared field is just as authoritative as a populated one.
        # A saved speaker result with no topics was organized from the transcript.
        if snake in summary or saved_speakers:
            protected_payload.pop(camel, None)
            protected_payload.pop(snake, None)
    return protected_payload


def _apply_payload_organized_override(result_data: dict, payload: dict | None) -> dict:
    if not payload:
        return result_data

    summary = result_data.setdefault("summary", {})
    if _payload_has_key(payload, "summary"):
        summary["overview"] = _summary_field(payload, "summary")
    if _payload_has_key(payload, "topics"):
        summary["topics"] = _participant_copy_value(payload.get("topics") or [])
    if _payload_has_key(payload, "actions"):
        summary["actions"] = _summary_field(payload, "actions")
    if _payload_has_key(payload, "decisions"):
        summary["decisions"] = _summary_field(payload, "decisions")
    if _payload_has_key(payload, "needsCheck", "needs_check"):
        summary["needs_check"] = _participant_copy_value(payload.get("needsCheck") or payload.get("needs_check") or [])
    if _payload_has_key(payload, "topicSections", "topic_sections"):
        summary["topic_sections"] = _participant_copy_value(payload.get("topicSections") or payload.get("topic_sections") or [])
    if _payload_has_key(payload, "speakerContextSummaries", "speaker_context_summaries"):
        summary["speaker_context_summaries"] = _participant_copy_value(
            payload.get("speakerContextSummaries") or payload.get("speaker_context_summaries") or []
        )
    if _payload_has_key(payload, "participantSummaries", "participant_summaries"):
        summary["participant_summaries"] = _participant_copy_value(
            payload.get("participantSummaries") or payload.get("participant_summaries") or []
        )
    return result_data


def _apply_payload_transcript_override(result_data: dict, payload: dict | None) -> dict:
    if not payload:
        return result_data

    previous_name = (result_data.get("summary") or {}).get("title")
    # The browser syncs its record title, not the AI summary heading.
    keep_heading = (payload.get("title") and payload["title"] == result_data.get("meeting_title")
                    == filename_title(result_data.get("source_file")) and previous_name != payload["title"])
    result_data = _apply_payload_metadata_override(result_data, payload)
    result_data = _apply_payload_organized_override(result_data, payload)
    has_speaker_labels = _payload_has_key(payload, "speakerLabels", "speaker_labels")
    speaker_labels = _payload_speaker_labels(payload)
    edited_payload_segments = _payload_segments(payload, "editedDisplaySegments", "edited_display_segments")
    base_display_segments = _payload_segments(payload, "displaySegments", "display_segments", "sentenceSegments", "sentence_segments")
    if _payload_has_key(payload, "transcriptEditMeta", "transcript_edit_meta"):
        edit_meta = payload.get("transcriptEditMeta") or payload.get("transcript_edit_meta")
        stored_meta = result_data.get("transcript_edit_meta")
        edit_meta = dict(edit_meta) if isinstance(edit_meta, dict) else {}
        if isinstance(stored_meta, dict):
            incoming_ai_history = edit_meta.get("aiHistory")
            for key in ("aiHistory", "aiSavedAt", "userHistory", "userSavedAt"):
                if key in stored_meta and (key.startswith("ai") or key not in edit_meta):
                    edit_meta[key] = stored_meta[key]
            if isinstance(incoming_ai_history, list) and isinstance(stored_meta.get("aiHistory"), list):
                edit_meta["aiHistory"] = [
                    {**item, "outdated": True} if isinstance(item, dict) and any(
                        candidate == {**item, "outdated": True} for candidate in incoming_ai_history[:10]
                    ) else item for item in stored_meta["aiHistory"]
                ]
            for key in ("previousSummary", "aiSummary"):
                if isinstance(stored_meta.get(key), dict):
                    incoming = edit_meta.get(key)
                    edit_meta[key] = stored_meta[key]
                    if (isinstance(incoming, dict) and incoming.get("outdated") is True
                            and all(incoming.get(k) == stored_meta[key].get(k) for k in ("summary", "actions", "decisions"))):
                        edit_meta[key] = {**stored_meta[key], "outdated": True}
        for key in ("aiHistory", "userHistory"):
            history = edit_meta.get(key, [])
            if not isinstance(history, list) or len(history) > 10 or not all(_valid_summary_revision(v) for v in history):
                raise HTTPException(status_code=422, detail="요약 이력의 형식을 확인해 주세요.")
        if "aiSummary" in edit_meta:
            ai = edit_meta["aiSummary"]
            if not _valid_summary_revision(ai):
                raise HTTPException(status_code=422, detail="AI 작성본의 형식을 확인해 주세요.")
        result_data["transcript_edit_meta"] = edit_meta
    if _payload_has_key(payload, "editedDisplaySegments", "edited_display_segments"):
        if edited_payload_segments:
            original = (base_display_segments or result_data.get("original_display_segments")
                        or result_data.get("display_segments") or result_data.get("segments", []))
            result_data["original_display_segments"] = _normalize_payload_segments(
                original, speaker_labels, speaker_fallback_when_unlabeled=has_speaker_labels,
            )
        else:
            result_data.pop("original_display_segments", None)
    has_display_override = _payload_has_key(
        payload,
        "editedDisplaySegments",
        "edited_display_segments",
        "displaySegments",
        "display_segments",
        "sentenceSegments",
        "sentence_segments",
    )
    if edited_payload_segments:
        display_source_segments = edited_payload_segments
    elif _payload_has_key(payload, "editedDisplaySegments", "edited_display_segments"):
        display_source_segments = base_display_segments
    else:
        display_source_segments = base_display_segments
    display_segments = _normalize_payload_segments(
        display_source_segments,
        speaker_labels,
        speaker_fallback_when_unlabeled=has_speaker_labels,
        original_segments=result_data.get("display_segments", []),
    )

    if has_display_override:
        result_data["display_segments"] = display_segments
    if has_speaker_labels:
        result_data["speaker_labels"] = speaker_labels
        result_data = _apply_speaker_labels_to_result_segments(
            result_data,
            speaker_labels,
            speaker_fallback_when_unlabeled=True,
        )
        result_data = _apply_speaker_labels_to_result_summary(
            result_data,
            speaker_fallback_when_unlabeled=True,
        )
    if keep_heading and payload["title"] == filename_title(result_data.get("source_file")):
        from pipeline.transcript_display import get_transcript_segments
        if is_announced_title(previous_name, get_transcript_segments(result_data)):
            result_data["summary"]["title"] = previous_name
        elif identifier_only(payload["title"]):
            result_data["summary"]["title"] = "회의록"
    return result_data


def _stable_json_fingerprint(value) -> str:
    normalized = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha1(normalized.encode("utf-8")).hexdigest()


def _segment_fingerprint(segments: list[dict]) -> str:
    normalized = [
        {
            "start": round(_time_to_seconds(segment.get("start", 0.0)), 3),
            "end": round(_time_to_seconds(segment.get("end", segment.get("start", 0.0))), 3),
            "speaker": str(segment.get("speaker") or ""),
            "speaker_name": str(segment.get("speaker_name") or ""),
            "text": str(segment.get("text") or ""),
            "timing_approximate": bool(segment.get("timing_approximate")),
            "display_only": bool(segment.get("display_only")),
        }
        for segment in segments or []
    ]
    return _stable_json_fingerprint(normalized)


def _summary_generation_fingerprint(summary: dict) -> str:
    normalized = {
        "overview": summary.get("overview", ""),
        "topics": summary.get("topics", []),
        "actions": summary.get("actions"),
        "decisions": summary.get("decisions"),
        "needs_check": summary.get("needs_check", []),
        "topic_sections": summary.get("topic_sections", []),
    }
    return _stable_json_fingerprint(normalized)


def _generation_input_fingerprint(result_data: dict, segments: list[dict]) -> str:
    summary = result_data.get("summary") or {}
    normalized = {
        **saved_title_context(result_data),
        "segments": _segment_fingerprint(segments),
        "title": summary.get("title", ""),
        "participants": result_data.get("participants", ""),
        "created_at": result_data.get("created_at", ""),
        "meeting_purpose": result_data.get("meeting_purpose", ""),
        "selected_context_template_id": result_data.get("selected_context_template_id", "general"),
        "context_template": result_data.get("context_template", {}),
        "selected_term_glossary_ids": result_data.get("selected_term_glossary_ids", []),
        "term_glossaries": result_data.get("term_glossaries", []),
    }
    return _stable_json_fingerprint(normalized)


_ORGANIZATION_FLAGS = (
    ("summaryOutdated", "summary_outdated"),
    ("topicSectionsOutdated", "topic_sections_outdated"),
    ("speakerContextOutdated", "speaker_context_outdated"),
)


def _organized_record_outdated(edit_meta) -> bool:
    return isinstance(edit_meta, dict) and any(
        edit_meta.get(key) is True for pair in _ORGANIZATION_FLAGS for key in pair
    )


def _organization_result_outdated(result_data: dict, *keys: str) -> bool:
    edit_meta = result_data.get("transcript_edit_meta")
    return isinstance(edit_meta, dict) and any(edit_meta.get(key) is True for key in keys)


def _current_summary_context(result_data: dict, summary: dict, status: dict) -> dict:
    if status.get("summary") != "completed" or _organization_result_outdated(result_data, "summaryOutdated", "summary_outdated"):
        return {}
    return {**summary, "summary_edited": True} if _summary_edited(result_data) else summary


def _snapshot_input_fingerprint(result_data: dict, segments: list[dict]) -> str:
    meta = result_data.get("transcript_edit_meta")
    return _stable_json_fingerprint({
        "input": _report_generation_fingerprint(result_data, segments),
        "speaker_labels": result_data.get("speaker_labels") or {},
        "edited": isinstance(meta, dict) and meta.get("edited") is True,
        "source_file": result_data.get("source_file") or "",
    })


def _report_generation_fingerprint(result_data: dict, segments: list[dict]) -> str:
    summary = result_data.get("summary") or {}
    normalized = {
        "input": _generation_input_fingerprint(result_data, segments),
        "organized_record_outdated": _organized_record_outdated(result_data.get("transcript_edit_meta")),
        "selected_report_template_id": result_data.get("selected_report_template_id", "standard-minutes"),
        "report_template": result_data.get("report_template", {}),
        "overview": summary.get("overview", ""),
        "topics": summary.get("topics", []),
        "topic_sections": summary.get("topic_sections", []),
        "speaker_context_summaries": summary.get("speaker_context_summaries", []),
        "participant_summaries": summary.get("participant_summaries", []),
        "actions": summary.get("actions"),
        "decisions": summary.get("decisions"),
        "needs_check": summary.get("needs_check", []),
    }
    return _stable_json_fingerprint(normalized)


def _report_template_snapshot(template: dict | None, template_id: str | None = None) -> dict:
    if not isinstance(template, dict):
        return {}
    snapshot = copy.deepcopy(template)
    snapshot_id = str(snapshot.get("id") or "").strip()
    if template_id and snapshot_id and snapshot_id != template_id:
        return {}
    name = str(snapshot.get("name") or "").strip()
    if not snapshot_id or not name:
        return {}
    return snapshot


def _meeting_report_with_template_snapshot(meeting_report: dict, report_template: dict | None, template_id: str) -> dict:
    report_payload = copy.deepcopy(meeting_report) if isinstance(meeting_report, dict) else {}
    existing_snapshot = _report_template_snapshot(
        report_payload.get("templateSnapshot") or report_payload.get("template_snapshot"),
        template_id,
    )
    snapshot = existing_snapshot or _report_template_snapshot(report_template, template_id)
    if snapshot:
        report_payload["templateSnapshot"] = snapshot
        report_payload["templateName"] = str(snapshot.get("name") or "").strip()
    return report_payload


def _meeting_context_from_result_data(result_data: dict) -> dict:
    summary = result_data.get("summary") or {}
    return {
        "title": summary.get("title", ""),
        "date": result_data.get("created_at", ""),
        "participants": result_data.get("participants", ""),
        "meeting_purpose": result_data.get("meeting_purpose", ""),
        "selected_report_template_id": result_data.get("selected_report_template_id", "standard-minutes"),
        "report_template": result_data.get("report_template", {}),
        "selected_context_template_id": result_data.get("selected_context_template_id", "general"),
        "context_template": result_data.get("context_template", {}),
        "selected_term_glossary_ids": result_data.get("selected_term_glossary_ids", []),
        "term_glossaries": result_data.get("term_glossaries", []),
    }


def _load_latest_generation_result(job_id: str, fallback_result: dict) -> dict:
    try:
        return _load_job_result(job_id)
    except HTTPException:
        return fallback_result


@app.post("/api/outputs/{job_id}/sync-record")
async def sync_output_record(job_id: str, payload: dict = Body(...)) -> dict:
    from pipeline.transcript_display import get_transcript_segments

    job_id = _validate_job_id(job_id)
    with GENERATION_STATUS_LOCK:
        previous = _load_job_result(job_id) if os.path.exists(_get_job_result_path(job_id)) else {}
        if _summary_edited(previous) and not _summary_edited(payload) and "summary" in payload:
            raise HTTPException(status_code=409, detail=DETAIL_SUMMARY_INPUT_CHANGED)
        if _summary_edited(previous) and _summary_edited(payload):
            stored_at = previous["transcript_edit_meta"].get("userSavedAt")
            incoming = payload.get("transcriptEditMeta") or payload.get("transcript_edit_meta")
            history = incoming.get("userHistory") or []
            if stored_at and stored_at not in (incoming.get("userSavedAt"), incoming.get("syncedUserAt")) and not (
                isinstance(history, list) and any(isinstance(v, dict) and v.get("savedAt") == stored_at for v in history)
            ):
                raise HTTPException(status_code=409, detail=DETAIL_SUMMARY_INPUT_CHANGED)
        if _summary_edited(payload) and not _summary_edited(previous):
            original = previous.get("summary") or {}
            if (original.get("generation_status") or {}).get("summary") == "completed" and original.get("overview"):
                original_ai = {
                    "summary": original["overview"], "actions": original.get("actions") or [],
                    "decisions": original.get("decisions") or [],
                    "outdated": _organization_result_outdated(previous, "summaryOutdated", "summary_outdated"),
                }
                payload = {**payload, "transcriptEditMeta": {
                    **(payload.get("transcriptEditMeta") or payload.get("transcript_edit_meta")),
                    "aiSummary": original_ai,
                }}
        result_data, _ = _load_or_rebuild_job_result(job_id, payload)
        result_data = _apply_payload_transcript_override(result_data, payload)
        if _summary_edited(payload):
            summary = result_data["summary"]
            meta = result_data["transcript_edit_meta"]
            if meta.get("userSavedAt"):
                meta["syncedUserAt"] = meta["userSavedAt"]
            status = _ensure_generation_status(summary)
            status["summary"] = "completed"
            if _summary_generation_fingerprint(previous.get("summary") or {}) != _summary_generation_fingerprint(summary):
                _mark_meeting_report_outdated(result_data, status)
        if not get_transcript_segments(result_data):
            raise HTTPException(status_code=400, detail="Transcript segments are required")
        _save_job_result(job_id, result_data)

    export_error = None
    try:
        outputs = _refresh_transcript_and_summary_exports(job_id, result_data)
    except Exception:
        logging.exception("Failed to refresh exports after sync")
        outputs = _result_outputs(job_id)
        export_error = "저장 내용은 동기화됐지만 다운로드 파일 갱신은 실패했습니다."

    return {
        "job_id": job_id,
        "user_saved_at": (result_data.get("transcript_edit_meta") or {}).get("userSavedAt"),
        "outputs": outputs,
        "export_error": export_error,
    }


@app.post("/api/export-record/{kind}")
async def export_record(kind: str, payload: dict = Body(...)) -> FileResponse:
    allowed = {
        "txt": ("txt", "text/plain; charset=utf-8"),
        "md": ("md", "text/markdown; charset=utf-8"),
        "docx": ("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "hwpx": ("hwpx", "application/hwp+zip"),
    }
    if kind not in allowed:
        raise HTTPException(status_code=404, detail="Unknown export type")

    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    os.makedirs(output_dir, exist_ok=True)

    extension, media_type = allowed[kind]
    record_id = _safe_export_id(str(payload.get("jobId") or payload.get("id") or "record"))
    export_id = f"{record_id}_export_{datetime.now().strftime('%Y%m%d_%H%M%S_%f')}"
    output_path = os.path.abspath(os.path.join(output_dir, f"{export_id}_current.{extension}"))
    if not output_path.startswith(output_dir + os.sep):
        raise HTTPException(status_code=400, detail="Invalid export path")

    result_data = _export_record_to_path(kind, payload, output_path)

    filename = _safe_export_name(_export_download_title(payload, result_data["summary"]["title"]), extension)
    return FileResponse(output_path, filename=filename, media_type=media_type)


@app.post("/api/export-record/{kind}/save-copy")
async def save_export_record_copy(kind: str, request: Request, payload: dict = Body(...)) -> dict:
    _require_save_copy_origin(request)
    allowed = {
        "txt": "txt",
        "md": "md",
        "docx": "docx",
        "hwpx": "hwpx",
    }
    if kind not in allowed:
        raise HTTPException(status_code=404, detail="Unknown export type")

    extension = allowed[kind]
    title = str(payload.get("title") or "회의록")
    target_path = _unique_download_path(_safe_export_name(_export_download_title(payload, title), extension))
    result_data = _export_record_to_download_path(kind, payload, target_path)
    return {
        "kind": kind,
        "saved_path": str(target_path),
        "size_bytes": target_path.stat().st_size,
        "title": result_data.get("summary", {}).get("title", title),
    }


def _build_analysis_storage_preflight(file_size_bytes: int | float | None, duration_seconds: float | int | None) -> dict:
    config = load_config()
    temp_dir = os.path.abspath(resolve_config_path(config["paths"]["temp_dir"]))
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    return build_analysis_storage_preflight(temp_dir, file_size_bytes, duration_seconds, output_dir)


@app.post("/api/analyze/preflight")
async def analyze_preflight(payload: dict = Body(...)) -> dict:
    return _build_analysis_storage_preflight(
        payload.get("file_size"),
        payload.get("duration_seconds"),
    )


def _parse_analysis_hotwords(value: object, *, from_form: bool = False) -> list[str]:
    try:
        if from_form and isinstance(value, str):
            # The form is optional for older browsers. A provided JSON value must be a list.
            if len(value) > 8_192:
                raise ValueError("주요 용어가 너무 깁니다. 목록의 길이를 줄여 주세요.")
            value = json.loads(value) if value else []
        elif from_form:  # Direct calls in other analysis entry points use FastAPI's default.
            value = []
        return normalize_stt_hotwords(value)
    except json.JSONDecodeError as exc:
        raise HTTPException(422, detail={
            "code": "invalid_stt_hotwords", "message": "주요 용어 목록을 읽을 수 없습니다.",
        }) from exc
    except ValueError as exc:
        raise HTTPException(422, detail={"code": "invalid_stt_hotwords", "message": str(exc)}) from exc


def _check_analysis_hotword_ownership(config: dict, job_id: str, fingerprint: str) -> None:
    paths = build_job_checkpoint_paths(resolve_config_path(config["paths"]["temp_dir"]), job_id)
    state = _load_job_state(paths)
    if state:
        mismatch = state.get("stt_hotwords_fingerprint", "") != fingerprint
    else:
        output_dir = resolve_config_path(config["paths"]["output_dir"])
        mismatch = (
            os.path.exists(paths.state_path)
            or (os.path.isdir(paths.stt_dir) and bool(os.listdir(paths.stt_dir)))
            or any(os.path.isfile(os.path.join(output_dir, f"{job_id}{suffix}"))
                   for suffix in ("_result.json", "_partial_result.json"))
        )
    if mismatch:
        raise HTTPException(409, detail={
            "code": "stt_hotwords_mismatch",
            "message": "이전 분석과 적용 용어가 다르거나 확인할 수 없습니다. 새 분석으로 시작해 주세요.",
        })


class _AnalysisStreamingResponse(StreamingResponse):
    def __init__(self, content: AsyncIterator[str], job_id: str, cancel_event: threading.Event) -> None:
        super().__init__(content, media_type="text/event-stream", headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        })
        self.job_id = job_id
        self.cancel_event = cancel_event

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            # A disconnect can prevent Starlette from starting the response iterator.
            # Once its worker is scheduled, only that worker may release the entry.
            ANALYSIS_JOBS.release_unstarted(self.job_id, self.cancel_event)


@app.post("/api/analyze")
async def analyze_meeting(
    title: str = Form(...),
    date: str = Form(...),
    participants: str = Form(""),
    file: UploadFile = File(...),
    mode: str = Form("real"),
    job_id: str | None = Form(None),
    file_size: int | None = Form(None),
    file_last_modified: int | None = Form(None),
    resume_requested: bool = Form(False),
    diarization_during_analysis: bool = Form(True),
    meeting_purpose: str = Form(""),
    selected_report_template_id: str = Form("standard-minutes"),
    report_template: str = Form(""),
    selected_context_template_id: str = Form("general"),
    context_template: str = Form(""),
    selected_term_glossary_ids: str = Form(""),
    term_glossaries: str = Form(""),
    stt_hotwords: str = Form(""),
    stt_model: str = Form("faster-whisper-large-v3"),
) -> StreamingResponse:
    if not isinstance(meeting_purpose, str):
        meeting_purpose = ""
    if not isinstance(participants, str):
        participants = ""
    report_template_payload = _parse_json_form_field(report_template, {})
    context_template_payload = _parse_json_form_field(context_template, {})
    selected_term_glossary_ids_payload = _parse_json_form_field(selected_term_glossary_ids, [])
    term_glossaries_payload = _parse_json_form_field(term_glossaries, [])
    hotwords = _parse_analysis_hotwords(stt_hotwords, from_form=True)
    stt_model = _validate_analysis_stt_model(stt_model)
    if stt_model in COHERE_KEYS and hotwords:
        raise HTTPException(422, detail=f"{get_model_spec(COHERE_KEYS[stt_model]).label}는 음성 인식 용어 힌트를 지원하지 않습니다.")
    if mode not in {"mock", "real"}:
        raise HTTPException(status_code=400, detail="mode must be 'mock' or 'real'")

    if mode == "real":
        analysis_job_id = _validate_job_id(job_id) if job_id else datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        hotwords_fingerprint = stt_hotwords_fingerprint(hotwords)
        source = _analysis_source_key(file.filename, file.size if file.size is not None else file_size, file_last_modified)
        try:
            with OLLAMA_MAINTENANCE_LOCK:
                _raise_if_runtime_updating()
                cancel_event = ANALYSIS_JOBS.create(
                    analysis_job_id, admission_pending=True, source=source, hotwords_fingerprint=hotwords_fingerprint,
                )
        except AnalysisSourceActiveError as exc:
            raise HTTPException(409, detail={
                "code": "analysis_source_active",
                "message": "같은 파일의 분석이 이미 진행 중입니다. 완료되거나 취소된 뒤 다시 시도해 주세요.",
            }) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        upload_started = False
        try:
            config = load_config()
            if stt_model in COHERE_KEYS:
                _prepare_nano_analysis_config(config, stt_model, require_installed=True)
            elif not model_exists(BASE_DIR, get_model_spec("stt_faster_whisper")):
                raise HTTPException(409, detail="설정의 모델에서 Whisper를 먼저 받아 주세요.")
            _check_analysis_hotword_ownership(config, analysis_job_id, hotwords_fingerprint)
            if hotwords:
                await _validate_analysis_hotword_budget(hotwords, cancel_event)
            if cancel_event.is_set():
                raise AnalysisCancelledError()
            upload_started = True
            upload_path = await save_analysis_upload(
                file, analysis_job_id, verify_duration=True, verify_cached_audio=resume_requested,
                cancel_event=cancel_event,
            )
            _seed_analysis_job_state(
                job_id=analysis_job_id,
                config=config,
                source_filename=file.filename,
                source_size=file_size,
                source_last_modified=file_last_modified,
                resume_requested=resume_requested,
                hotwords_fingerprint=hotwords_fingerprint,
            )
        except MediaDurationError as exc:
            ANALYSIS_JOBS.remove(analysis_job_id, cancel_event)
            raise HTTPException(status_code=exc.http_status, detail=exc.as_detail()) from exc
        except AnalysisCancelledError:
            # Admission has not taken ownership of the previous upload/checkpoints.
            # Match the existing SSE stop/cancel contract without changing that saved work.
            action = ANALYSIS_JOBS.get_action(analysis_job_id) or "stop"
            ANALYSIS_JOBS.remove(analysis_job_id, cancel_event)

            async def admission_cancelled_events():
                status = "stopped" if action == "stop" else "cancelled"
                yield sse_event({
                    "type": status, "mode": "real", "progress": 0, "status": status,
                    "action": action, "eta_seconds": None, "preserve_existing": True,
                    "message": (
                        "분석을 중지했습니다. 같은 파일을 선택하면 이어서 진행할 수 있습니다."
                        if action == "stop" else "분석을 취소했습니다."
                    ),
                }, event=status)
                yield sse_event("[DONE]", event="done")

            return StreamingResponse(
                admission_cancelled_events(), media_type="text/event-stream",
                headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
            )
        except asyncio.CancelledError:
            # save_analysis_upload releases this registry entry only after its native probe
            # and staged-file cleanup have actually finished.
            if not upload_started:
                ANALYSIS_JOBS.remove(analysis_job_id, cancel_event)
            raise
        except BaseException:
            ANALYSIS_JOBS.remove(analysis_job_id, cancel_event)
            raise
        return _AnalysisStreamingResponse(
            stream_real_analysis(
                title,
                date,
                participants,
                None,
                analysis_job_id,
                meeting_purpose=meeting_purpose,
                selected_report_template_id=selected_report_template_id,
                report_template=report_template_payload,
                selected_context_template_id=selected_context_template_id,
                context_template=context_template_payload,
                selected_term_glossary_ids=selected_term_glossary_ids_payload,
                term_glossaries=term_glossaries_payload,
                stt_hotwords=hotwords,
                stt_model=stt_model,
                diarization_during_analysis=diarization_during_analysis,
                prepared_upload_path=upload_path,
                source_filename=file.filename,
                prepared_cancel_event=cancel_event,
            ),
            analysis_job_id,
            cancel_event,
        )

    async def event_generator() -> AsyncIterator[str]:
        steps = [
            (10, "파일 업로드 수신 완료"),
            (25, "오디오 전처리 준비 중"),
            (45, "음성 인식(STT) mock 처리 중"),
            (65, "참석자 구분 mock 처리 중"),
            (85, "회의 요약 mock 생성 중"),
        ]

        for progress, message in steps:
            await asyncio.sleep(0.35)
            yield sse_event({
                "type": "progress",
                "progress": progress,
                "message": message,
                "status": "processing",
            }, event="progress")

        final_data = {
            "type": "result",
            "mode": "mock",
            "progress": 100,
            "status": "completed",
            "meeting": {
                "title": title,
                "date": date,
                "participants": participants,
                "meeting_purpose": meeting_purpose,
                "selected_report_template_id": selected_report_template_id,
                "report_template": report_template_payload,
                "selected_context_template_id": selected_context_template_id,
                "context_template": context_template_payload,
                "selected_term_glossary_ids": selected_term_glossary_ids_payload,
                "term_glossaries": term_glossaries_payload,
                "source_file": file.filename,
            },
            "selected_report_template_id": selected_report_template_id,
            "report_template": report_template_payload,
            "selected_context_template_id": selected_context_template_id,
            "context_template": context_template_payload,
            "selected_term_glossary_ids": selected_term_glossary_ids_payload,
            "term_glossaries": term_glossaries_payload,
            "summary": (
                f"[Mock 회의록]\n"
                f"- 회의명: {title}\n"
                f"- 일시: {date}\n"
                f"- 참석자: {participants}\n"
                f"- 업로드 파일: {file.filename}\n\n"
                "프론트엔드가 FastAPI 백엔드에 파일과 메타데이터를 전송했고, "
                "백엔드는 SSE 스트리밍으로 진행률과 최종 회의록 결과를 반환했습니다."
            ),
            "topics": ["엔드투엔드 연결", "SSE 진행률 스트리밍", "실제 AI 파이프라인 연동 준비"],
            "decisions": ["SSE 스트리밍 기반 분석 흐름을 유지합니다."],
            "needs_check": [],
            "actions": ["Mock 응답을 실제 STT/요약 파이프라인으로 교체", "회의록 DB 저장 API 추가"],
            "segments": [
                {
                    "start": "00:00:00",
                    "end": "00:00:05",
                    "speaker": "참석자01",
                    "text": "FastAPI 서버가 업로드 요청을 정상적으로 받았습니다.",
                },
                {
                    "start": "00:00:06",
                    "end": "00:00:11",
                    "speaker": "참석자02",
                    "text": "프론트엔드는 SSE 스트림에서 진행률 이벤트를 수신하고 있습니다.",
                },
            ],
        }

        yield sse_event(final_data, event="result")
        yield sse_event("[DONE]", event="done")

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


async def _validate_analysis_hotword_budget(hotwords: list[str], cancel_event=None) -> None:
    model_path = resolve_model_path(BASE_DIR, get_model_spec("stt_faster_whisper"))
    try:
        await asyncio.to_thread(validate_stt_hotword_budget, hotwords, model_path)
    except Exception as exc:
        if cancel_event is not None and cancel_event.is_set():
            raise AnalysisCancelledError() from exc
        message = str(exc) if isinstance(exc, ValueError) else (
            "주요 용어를 확인할 수 없습니다. 음성 인식 모델을 확인해 주세요."
        )
        raise HTTPException(422, detail={
            "code": "invalid_stt_hotwords", "message": message,
        }) from exc


@app.post("/api/analyze/stt-hotwords/check")
async def analyze_stt_hotwords_check(payload: dict = Body(...)) -> dict:
    """Check key terms before a file upload, with the same rules /api/analyze applies on admission."""
    hotwords = _parse_analysis_hotwords(payload.get("stt_hotwords", []))
    if hotwords:
        await _validate_analysis_hotword_budget(hotwords)
    return {"ok": True, "stt_hotwords": hotwords}


def _validate_analysis_stt_model(value: object) -> str:
    if not isinstance(value, str):
        return "faster-whisper-large-v3"
    if value not in {"faster-whisper-large-v3", *COHERE_KEYS}:
        raise HTTPException(422, detail="사용할 수 없는 음성 인식 모델입니다.")
    return value


def _require_cohere_runtime(key: str) -> None:
    if not nano_runtime_available():
        raise HTTPException(409, detail=f"이 분석 엔진에서 {get_model_spec(key).label}를 실행할 수 없습니다. Whisper를 선택해 주세요.")


def _prepare_nano_analysis_config(config: dict, model: str = NANO_STT_MODEL, *, require_installed: bool = False) -> None:
    spec = get_model_spec(COHERE_KEYS[model])
    if require_installed:
        _require_cohere_runtime(spec.key)
        if not model_exists(BASE_DIR, spec):
            raise HTTPException(409, detail=f"설정의 모델에서 {spec.label}를 먼저 받아 주세요.")
    config.setdefault("stt", {})["selected_model"] = model
    # The shipped Whisper CUDA runtime does not imply a CUDA-enabled PyTorch build.
    config["stt"]["device"] = "cpu"
    config["paths"]["stt_model"] = resolve_model_path(BASE_DIR, spec)


@app.post("/api/analyze/resume-candidates")
async def analyze_resume_candidates(payload: dict = Body(...)) -> dict:
    source_filename = str(payload.get("source_filename") or "")
    if not source_filename.strip():
        raise HTTPException(status_code=400, detail="source_filename is required")

    config = load_config()
    stt_model = _validate_analysis_stt_model(payload.get("stt_model"))
    if stt_model in COHERE_KEYS:
        _require_cohere_runtime(COHERE_KEYS[stt_model])
        _prepare_nano_analysis_config(config, stt_model)
    has_hotwords = "stt_hotwords" in payload
    hotwords = _parse_analysis_hotwords(payload.get("stt_hotwords", []))
    candidates = _find_resume_candidates(
        config=config,
        source_filename=source_filename,
        source_size=_normalize_resume_file_size(payload.get("source_size")),
        source_last_modified=_normalize_resume_last_modified(payload.get("source_last_modified")),
        hotwords_fingerprint=stt_hotwords_fingerprint(hotwords),
    )
    if not has_hotwords:
        # Older clients submit without hints. Still report active jobs so they can block a duplicate.
        candidates = [item for item in candidates if item["stt_hotwords_match"] or item["active"]]
    return {
        "candidates": candidates,
        "recommended_job_id": next((item["job_id"] for item in candidates if item["stt_hotwords_match"] and not item["active"]), None),
    }


@app.post("/api/analyze/draft-statuses")
async def analyze_draft_statuses(payload: dict = Body(...)) -> dict:
    job_ids = payload.get("job_ids")
    if not isinstance(job_ids, list):
        raise HTTPException(status_code=400, detail="job_ids must be a list")

    config = load_config()
    temp_dir = resolve_config_path(config["paths"]["temp_dir"])
    drafts: list[dict] = []
    resume_fingerprints = {}
    for model, request_field, response_field in (
        (NANO_STT_MODEL, "check_nano_resume", "nano_resume_compatible"),
        (FULL_STT_MODEL, "check_full_stt_resume", "full_stt_resume_compatible"),
    ):
        if (payload.get(request_field) is True and nano_runtime_available()
                and model_exists(BASE_DIR, get_model_spec(COHERE_KEYS[model]))):
            model_config = copy.deepcopy(config)
            _prepare_nano_analysis_config(model_config, model)
            resume_fingerprints[response_field] = _analysis_config_fingerprint(model_config)

    for raw_job_id in job_ids:
        if not isinstance(raw_job_id, str):
            continue
        try:
            job_id = _validate_job_id(raw_job_id)
        except HTTPException:
            continue
        checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
        state = _load_job_state(checkpoint_paths)
        if not state and not ANALYSIS_JOBS.has(job_id):
            drafts.append({"job_id": job_id, "status": "missing"})
            continue
        status = _build_analysis_draft_status(job_id, state)
        for field, fingerprint in resume_fingerprints.items():
            status[field] = state.get("config_fingerprint") == fingerprint
        drafts.append(status)

    return {"drafts": drafts}


def _analysis_content_for_ui(result_data: dict, *, partial: bool) -> dict:
    """Shared by completion events, recovery and record import."""
    summary = _without_legacy_summary_guidance(result_data).get("summary")
    if not isinstance(summary, dict):
        summary = {}
    overview = summary.get("overview")
    error = summary.get("generation_error")
    issue = error.get("code") if isinstance(error, dict) and error.get("generation_kind") == "summary" else None
    return {
        **({"summary_issue": issue} if not partial and isinstance(issue, str) and failure_for_code(issue).code == issue else {}),
        "summary": overview if not partial and isinstance(overview, str) else "",
        "generation_status": summary.get("generation_status", {}),
        **{key: summary.get(key, []) for key in (
            "topics", "topic_sections", "participant_summaries", "speaker_context_summaries",
            "actions", "decisions", "needs_check",
        )},
    }


def _analysis_saved_result_for_ui(job_id: str, result_data: dict, *, partial: bool, include_recovery_metadata: bool = False) -> dict:
    summary = result_data.get("summary", {})
    settings = result_data.get("settings", {})
    response = {
        "job_id": job_id,
        "source_file": result_data.get("source_file", ""),
        **_analysis_content_for_ui(result_data, partial=partial),
        "segments": segments_for_ui(result_data.get("segments", [])),
        "display_segments": segments_for_ui(result_data.get("display_segments", [])),
        "stage_elapsed_ms": result_data.get("stage_elapsed_ms"),
        "selected_report_template_id": result_data.get("selected_report_template_id", "standard-minutes"),
        "report_template": result_data.get("report_template", {}),
        "selected_context_template_id": result_data.get("selected_context_template_id", "general"),
        "context_template": result_data.get("context_template", {}),
        "selected_term_glossary_ids": result_data.get("selected_term_glossary_ids", []),
        "term_glossaries": result_data.get("term_glossaries", []),
        "stt_hotwords": result_data.get("stt_hotwords", []),
        "diarization_requested": bool(settings.get("diarization_requested")) if isinstance(settings, dict) else False,
        "diarization_applied": bool(settings.get("diarization")) if isinstance(settings, dict) else False,
        "diarization_skipped": bool(settings.get("diarization_skipped")) if isinstance(settings, dict) else False,
        "diarization_skip_message": str(settings.get("diarization_skip_message") or "") if isinstance(settings, dict) else "",
        "diarization_skip_reason": str(settings.get("diarization_skip_reason") or "") if isinstance(settings, dict) else "",
        "diarization_deferred": bool(settings.get("diarization_deferred")) if isinstance(settings, dict) else False,
        "diarization_defer_message": str(settings.get("diarization_defer_message") or "") if isinstance(settings, dict) else "",
        "outputs": {"job_id": job_id} if partial else _result_outputs(job_id),
        "partial": partial,
    }
    if include_recovery_metadata:
        summary_title = summary.get("title") if isinstance(summary, dict) else ""
        response["recovery_metadata"] = {
            "title": result_data.get("meeting_title") or (summary_title if summary_title != "회의록" else ""),
            "date": result_data.get("meeting_date") or result_data.get("created_at"),
            "participants": result_data.get("participants", ""),
            "meeting_purpose": result_data.get("meeting_purpose", ""),
            "meeting_report": result_data.get("meeting_report"),
            "transcript_edit_meta": result_data.get("transcript_edit_meta"),
            "original_display_segments": segments_for_ui(result_data.get("original_display_segments", [])),
        }
        if "speaker_labels" in result_data:
            response["recovery_metadata"]["speaker_labels"] = result_data["speaker_labels"]
    return response


def _load_saved_analysis_result(result_path: str) -> dict | None:
    try:
        result_data = load_json_checkpoint(result_path)
    except CorruptCheckpointError:
        return None
    return result_data if isinstance(result_data, dict) else None


@app.get("/api/analyze/{job_id}/partial-result")
async def get_analysis_partial_result(job_id: str) -> dict:
    job_id = _validate_job_id(job_id)
    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    partial_path = os.path.abspath(os.path.join(output_dir, f"{job_id}_partial_result.json"))
    if not partial_path.startswith(output_dir + os.sep) or not os.path.exists(partial_path):
        raise HTTPException(status_code=404, detail="Partial analysis result not found")
    partial_result = _load_saved_analysis_result(partial_path)
    if partial_result is None:
        raise HTTPException(status_code=404, detail="Partial analysis result not found")
    return _analysis_saved_result_for_ui(job_id, partial_result, partial=True)


@app.get("/api/analyze/{job_id}/recoverable-result")
async def get_analysis_recoverable_result(job_id: str) -> dict:
    job_id = _validate_job_id(job_id)
    config = load_config()
    output_dir = os.path.abspath(resolve_config_path(config["paths"]["output_dir"]))
    for filename, partial in (
        (f"{job_id}_result.json", False),
        (f"{job_id}_partial_result.json", True),
    ):
        result_path = os.path.abspath(os.path.join(output_dir, filename))
        if not result_path.startswith(output_dir + os.sep) or not os.path.exists(result_path):
            continue
        result_data = _load_saved_analysis_result(result_path)
        if result_data is not None and result_data.get("job_id") in (job_id, None, ""):
            return _analysis_saved_result_for_ui(job_id, result_data, partial=partial)
    raise HTTPException(status_code=404, detail="Recoverable analysis result not found")


@app.post("/api/analyze/{job_id}/cancel")
async def cancel_analysis(job_id: str, payload: dict | None = Body(None)) -> dict:
    job_id = _validate_job_id(job_id)
    action = str((payload or {}).get("action") or "stop").strip().lower()
    if action not in {"stop", "cancel"}:
        raise HTTPException(status_code=400, detail="invalid_cancel_action")
    cancel_requested, preserve_existing = ANALYSIS_JOBS.cancel_with_admission(job_id, action)
    return {
        "job_id": job_id,
        "action": action,
        "cancel_requested": cancel_requested,
        "preserve_existing": preserve_existing,
    }


async def save_analysis_upload(
    file: UploadFile, job_id: str, *, verify_duration: bool = False, verify_cached_audio: bool = False,
    cancel_event: threading.Event | None = None,
) -> str:
    config = load_config()
    temp_dir = resolve_config_path(config["paths"]["temp_dir"])
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    ensure_job_checkpoint_dirs(checkpoint_paths)
    suffix = Path(file.filename or "upload").suffix
    upload_path = get_job_upload_path(checkpoint_paths, suffix)
    descriptor, staged_path = tempfile.mkstemp(prefix=".incoming_", suffix=suffix, dir=checkpoint_paths.upload_dir)
    os.close(descriptor)
    probe_future = None

    def raise_if_cancelled():
        if cancel_event is not None and cancel_event.is_set():
            raise AnalysisCancelledError("분석이 취소되었습니다.")

    def remove_staged():
        try:
            os.remove(staged_path)
        except FileNotFoundError:
            pass

    try:
        raise_if_cancelled()
        with open(staged_path, "wb") as buffer:
            while chunk := await file.read(1024 * 1024):
                raise_if_cancelled()
                buffer.write(chunk)
        raise_if_cancelled()
        if verify_duration:
            def inspect_media():
                validate_media_duration(staged_path)
                if verify_cached_audio and os.path.isfile(checkpoint_paths.source_wav_path):
                    if _load_job_state(checkpoint_paths).get("source_wav_completed"):
                        _require_analysis_wav_duration(checkpoint_paths.source_wav_path)

            probe_future = asyncio.get_running_loop().run_in_executor(None, inspect_media)
            try:
                await asyncio.shield(probe_future)
            except Exception:
                # A previously accepted user stop/cancel takes precedence over validation.
                raise_if_cancelled()
                raise
        raise_if_cancelled()
        # Cancellation and this ownership transition share the registry lock. No await
        # separates a successful claim, upload promotion, and the caller's state seed.
        if cancel_event is not None and not ANALYSIS_JOBS.claim_admission(job_id, cancel_event):
            raise AnalysisCancelledError("분석이 취소되었습니다.")
        os.replace(staged_path, upload_path)
    except asyncio.CancelledError:
        if cancel_event is not None:
            cancel_event.set()
        ANALYSIS_JOBS.release_after_cleanup(job_id, cancel_event, remove_staged, probe_future)
        raise
    except BaseException:
        remove_staged()
        raise

    return upload_path


async def stream_real_analysis(
    title: str,
    date: str,
    participants: str,
    file: UploadFile | None,
    requested_job_id: str | None = None,
    *,
    meeting_purpose: str = "",
    selected_report_template_id: str = "standard-minutes",
    report_template: dict | None = None,
    selected_context_template_id: str = "general",
    context_template: dict | None = None,
    selected_term_glossary_ids: list | None = None,
    term_glossaries: list | None = None,
    stt_hotwords: list[str] | None = None,
    stt_model: str = "faster-whisper-large-v3",
    diarization_during_analysis: bool = True,
    prepared_upload_path: str | None = None,
    source_filename: str | None = None,
    prepared_cancel_event=None,
) -> AsyncIterator[str]:
    queue: asyncio.Queue[dict | str] = asyncio.Queue()
    loop = asyncio.get_running_loop()
    job_id = _validate_job_id(requested_job_id) if requested_job_id else datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    temp_dir = resolve_config_path(load_config()["paths"]["temp_dir"])
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    cancel_event = prepared_cancel_event
    if cancel_event is None:
        try:
            with OLLAMA_MAINTENANCE_LOCK:
                _raise_if_runtime_updating()
                cancel_event = ANALYSIS_JOBS.create(job_id)
        except ValueError as exc:
            if prepared_upload_path and os.path.exists(prepared_upload_path):
                os.remove(prepared_upload_path)
            yield sse_event({
                "type": "error",
                "mode": "real",
                "progress": 0,
                "status": "error",
                "message": str(exc),
            }, event="error")
            yield sse_event("[DONE]", event="done")
            return
    last_progress: dict = {
        "type": "progress",
        "mode": "real",
        "progress": 0,
        "message": "분석을 준비하고 있습니다.",
        "status": "processing",
        "eta_seconds": None,
    }
    last_real_progress_at = time.monotonic()
    diarization_deadline_at: float | None = None
    watchdog_error: dict | None = None

    def raise_if_cancelled() -> None:
        if cancel_event.is_set():
            raise AnalysisCancelledError("분석이 취소되었습니다.")

    def report_progress(step: str, progress: int, metadata: dict | None = None) -> None:
        nonlocal last_progress, last_real_progress_at, diarization_deadline_at
        raise_if_cancelled()
        last_real_progress_at = time.monotonic()
        last_progress = {
            "type": "progress",
            "mode": "real",
            "progress": progress,
            "message": step,
            "status": "processing",
            "eta_seconds": None,
            **(metadata or {}),
        }
        if _is_diarization_progress(last_progress):
            if diarization_deadline_at is None:
                diarization_deadline_at = last_real_progress_at + get_analysis_stall_timeout_seconds(last_progress)
        else:
            diarization_deadline_at = None
        loop.call_soon_threadsafe(
            queue.put_nowait,
            last_progress,
        )

    async def save_upload() -> str:
        raise_if_cancelled()
        if prepared_upload_path:
            return prepared_upload_path
        if file is None:
            raise RuntimeError("업로드 파일을 찾을 수 없습니다.")
        return await save_analysis_upload(file, job_id)

    async def prepare_real_config() -> dict:
        raise_if_cancelled()
        config = load_config()
        _apply_analysis_request_diarization_mode(config, diarization_during_analysis)

        report_progress("음성 인식 모델 확인 중", 6)
        if stt_model in COHERE_KEYS:
            _prepare_nano_analysis_config(config, stt_model)
        config.setdefault("stt", {})["selected_model"] = stt_model
        stt_spec = get_model_spec(COHERE_KEYS.get(stt_model, "stt_faster_whisper"))
        if not model_exists(BASE_DIR, stt_spec):
            raise RuntimeError(
                f"선택한 음성 인식 모델이 없습니다: {stt_spec.label}. "
                "실행 파일 옆 models 폴더에 모델 폴더를 넣은 뒤 다시 실행해 주세요."
            )
        config["paths"]["stt_model"] = resolve_model_path(BASE_DIR, stt_spec)
        report_progress("음성 인식 모델 준비 완료", 8)

        config["paths"]["diarization_model"] = resolve_diarization_model_path(BASE_DIR, config) or ""

        return config

    def persist_watchdog_error() -> None:
        if watchdog_error is None:
            return
        _write_job_state(checkpoint_paths, {
            "stage": "failed", "failed": True, "cancelled": False,
            "resume_supported": True, "cleanup_policy": "preserve_checkpoints",
            "last_error": watchdog_error["message"], "last_error_code": "analysis_stage_timeout",
            "timed_out_stage": watchdog_error.get("stage"),
            "last_heartbeat_at": datetime.now().isoformat(),
            "last_progress": dict(watchdog_error),
        })

    def finish_cancelled_worker(message: str) -> dict:
        cancel_action = ANALYSIS_JOBS.get_action(job_id) or "stop"
        if watchdog_error is not None and cancel_action != "cancel":
            persist_watchdog_error()
            return dict(watchdog_error)
        cancelled_status = "stopped" if cancel_action == "stop" else "cancelled"
        cancelled_message = (
            "분석을 중지했습니다. 같은 파일을 선택하면 이어서 진행할 수 있습니다."
            if cancel_action == "stop" else message
        )
        _write_job_state(checkpoint_paths, {
            "stage": cancelled_status, "cancelled": True, "cancel_action": cancel_action,
            "resume_supported": cancel_action == "stop",
            "cleanup_policy": "delete_resume_artifacts" if cancel_action == "cancel" else "preserve_checkpoints",
            "last_heartbeat_at": datetime.now().isoformat(),
            "last_progress": {"message": cancelled_message, "progress": 0, "status": cancelled_status, "eta_seconds": None},
        })
        if cancel_action == "cancel":
            try:
                _delete_resume_artifacts(job_id)
            except Exception:
                logging.exception("Failed to delete cancelled analysis draft artifacts")
        return {
            "type": cancelled_status, "mode": "real", "progress": 0, "status": cancelled_status,
            "action": cancel_action, "message": cancelled_message, "eta_seconds": None,
        }

    async def worker() -> None:
        upload_path = ""
        pipeline_future: asyncio.Future | None = None
        worker_cancelled = False

        def cleanup_owned_worker() -> None:
            try:
                if worker_cancelled:
                    finish_cancelled_worker("분석이 취소되었습니다.")
                if upload_path:
                    config = load_config()
                    if not config["privacy"].get("save_original_audio_copy", False) and os.path.exists(upload_path):
                        os.remove(upload_path)
            except Exception:
                logging.exception("Failed to clean up uploaded analysis file")
        try:
            raise_if_cancelled()
            upload_path = await save_upload()
            last_progress.update({
                "type": "progress",
                "mode": "real",
                "progress": 5,
                "message": "업로드 파일 저장 완료",
                "status": "processing",
            })
            await queue.put(dict(last_progress))

            config = await prepare_real_config()
            config["_meeting_context"] = {
                "title": title,
                "date": date,
                "participants": participants,
                "meeting_purpose": meeting_purpose,
                "selected_report_template_id": selected_report_template_id,
                "report_template": report_template or {},
                "selected_context_template_id": selected_context_template_id,
                "context_template": context_template or {},
                "selected_term_glossary_ids": selected_term_glossary_ids or [],
                "term_glossaries": term_glossaries or [],
                "stt_hotwords": stt_hotwords or [],
                "source_filename": source_filename or (file.filename if file else ""),
            }
            raise_if_cancelled()
            pipeline_future = loop.run_in_executor(
                None, copy_context().run, process_audio_pipeline, upload_path, job_id, config, report_progress, cancel_event,
            )
            # Cancelling the async waiter must not release a still-running native worker's job/upload.
            result = await asyncio.shield(pipeline_future)
            raise_if_cancelled()
            result_data = result["result_data"]
            result_settings = result_data.get("settings", {}) if isinstance(result_data, dict) else {}
            final_data = {
                "type": "result",
                "mode": "real",
                "progress": 100,
                "status": "completed",
                "meeting": {
                    "title": title,
                    "date": date,
                    "participants": participants,
                    "meeting_purpose": meeting_purpose,
                    "selected_report_template_id": selected_report_template_id,
                    "report_template": report_template or {},
                    "selected_context_template_id": selected_context_template_id,
                    "context_template": context_template or {},
                    "selected_term_glossary_ids": selected_term_glossary_ids or [],
                    "term_glossaries": term_glossaries or [],
                    "source_file": source_filename or (file.filename if file else ""),
                    "job_id": result["job_id"],
                },
                "outputs": {
                    "job_id": result["job_id"],
                    "json": f"/api/outputs/{result['job_id']}/json",
                    "txt": f"/api/outputs/{result['job_id']}/txt",
                    "md": f"/api/outputs/{result['job_id']}/md" if result.get("md_file") else None,
                    "docx": f"/api/outputs/{result['job_id']}/docx" if result.get("docx_file") else None,
                    "hwpx": f"/api/outputs/{result['job_id']}/hwpx" if result.get("hwpx_file") else None,
                    "audio": f"/api/outputs/{result['job_id']}/audio" if result.get("audio_file") else None,
                },
                "auto_saved_files": result.get("auto_saved_files", {}),
                "auto_save_errors": result.get("auto_save_errors", {}),
                **_analysis_content_for_ui(result_data, partial=False),
                "selected_report_template_id": result_data.get("selected_report_template_id", selected_report_template_id),
                "report_template": result_data.get("report_template", report_template or {}),
                "selected_context_template_id": result_data.get("selected_context_template_id", selected_context_template_id),
                "context_template": result_data.get("context_template", context_template or {}),
                "selected_term_glossary_ids": result_data.get("selected_term_glossary_ids", selected_term_glossary_ids or []),
                "term_glossaries": result_data.get("term_glossaries", term_glossaries or []),
                "stt_hotwords": result_data.get("stt_hotwords", stt_hotwords or []),
                "segments": segments_for_ui(result_data.get("segments", [])),
                "display_segments": segments_for_ui(result_data.get("display_segments", [])),
                "stage_elapsed_ms": result_data.get("stage_elapsed_ms"),
                "diarization_skipped": bool(result_settings.get("diarization_skipped")),
                "diarization_applied": bool(result_settings.get("diarization")),
                "diarization_requested": bool(result_settings.get("diarization_requested")),
                "diarization_deferred": bool(result_settings.get("diarization_deferred")),
                "diarization_skip_message": str(result_settings.get("diarization_skip_message") or ""),
                "diarization_skip_reason": str(result_settings.get("diarization_skip_reason") or ""),
                "diarization_defer_message": str(result_settings.get("diarization_defer_message") or ""),
            }
            await queue.put(final_data)
            await queue.put("[DONE]")
        except AnalysisCancelledError as exc:
            await queue.put(finish_cancelled_worker(str(exc)))
            await queue.put("[DONE]")
        except asyncio.CancelledError:
            cancel_event.set()
            worker_cancelled = True
            raise
        except Exception as exc:
            if cancel_event.is_set():
                await queue.put(finish_cancelled_worker(str(exc)))
                await queue.put("[DONE]")
                return
            duration_detail = exc.as_detail() if isinstance(exc, MediaDurationError) else {}
            # A cause code (memory, storage, undecodable file) lets the UI offer the matching next step.
            failure_code = duration_detail.get("code") or classify_analysis_failure(exc)
            _write_job_state(checkpoint_paths, {
                "stage": "failed",
                "failed": True,
                "resume_supported": True,
                "last_heartbeat_at": datetime.now().isoformat(),
                "last_error": str(exc),
                # Always written: job state merges, so an older code must not outlive a later unclassified failure.
                "last_error_code": failure_code,
                "last_progress": {
                    "message": str(exc),
                    "progress": 100,
                    "status": "error",
                    "eta_seconds": None,
                },
            })
            await queue.put({
                "type": "error",
                "mode": "real",
                "progress": 100,
                "status": "error",
                "message": str(exc),
                "eta_seconds": None,
                **duration_detail,
                **({"code": failure_code} if failure_code else {}),
            })
            await queue.put("[DONE]")
        finally:
            ANALYSIS_JOBS.release_after_cleanup(job_id, cancel_event, cleanup_owned_worker, pipeline_future)

    task = ANALYSIS_JOBS.start_worker(job_id, cancel_event, worker)
    if task is None:
        yield sse_event("[DONE]", event="done")
        return

    try:
        while True:
            try:
                payload = await asyncio.wait_for(queue.get(), timeout=ANALYSIS_HEARTBEAT_SECONDS)
            except asyncio.TimeoutError:
                if task.done():
                    try:
                        payload = queue.get_nowait()
                    except asyncio.QueueEmpty:
                        yield sse_event("[DONE]", event="done")
                        break
                else:
                    payload = None
            if not task.done() and last_progress.get("stage") not in {"stt_waiting", "diarization_waiting"}:
                expired = (
                    time.monotonic() >= diarization_deadline_at
                    if diarization_deadline_at is not None
                    else payload is None and time.monotonic() - last_real_progress_at >= get_analysis_stall_timeout_seconds(last_progress)
                )
                if expired:
                    cancel_event.set()
                    watchdog_error = {
                        "type": "error", "mode": "real", "progress": last_progress.get("progress", 0),
                        "status": "error", "code": "analysis_stage_timeout", "stage": last_progress.get("stage"),
                        "message": "같은 분석 단계가 너무 오래 진행되지 않았습니다. 분석을 중단하고 다시 시도해 주세요.",
                    }
                    persist_watchdog_error()
                    yield sse_event(watchdog_error, event="error")
                    yield sse_event("[DONE]", event="done")
                    break
            if payload is None:
                _record_analysis_heartbeat(job_id, last_progress)
                yield sse_event(make_analysis_heartbeat(last_progress), event="progress")
                continue
            if payload == "[DONE]":
                yield sse_event("[DONE]", event="done")
                break
            event = payload.get("type") if isinstance(payload, dict) else None
            yield sse_event(payload, event=event)
    finally:
        if not task.done():
            cancel_event.set()


def resolve_config_path(path_value: str) -> str:
    if os.path.isabs(path_value):
        return path_value
    return os.path.normpath(os.path.join(BASE_DIR, path_value))


def seconds_to_timestamp(seconds: float | str) -> str:
    # Recovered transcripts can already contain display timestamps.
    value = timestamp_to_seconds(seconds)
    seconds = max(0, int(value)) if math.isfinite(value) else 0
    h = seconds // 3600
    m = (seconds % 3600) // 60
    s = seconds % 60
    return f"{h:02d}:{m:02d}:{s:02d}"


def timestamp_to_seconds(value) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    if not isinstance(value, str):
        return 0.0
    parts = value.strip().split(":")
    try:
        if len(parts) == 3:
            hours, minutes, seconds = parts
            return int(hours) * 3600 + int(minutes) * 60 + float(seconds)
        if len(parts) == 2:
            minutes, seconds = parts
            return int(minutes) * 60 + float(seconds)
        return float(value)
    except ValueError:
        return 0.0


def numeric_transcript_segments(segments: list[dict]) -> list[dict]:
    numeric_segments: list[dict] = []
    for segment in segments or []:
        if not isinstance(segment, dict):
            continue
        start = timestamp_to_seconds(segment.get("start", 0.0))
        end = timestamp_to_seconds(segment.get("end", start))
        if end < start:
            end = start
        numeric_segments.append({
            **segment,
            "start": start,
            "end": end,
            "speaker": segment.get("speaker") or segment.get("speaker_name") or "참석자",
            "text": segment.get("text", ""),
        })
    return numeric_segments


def segments_for_ui(segments: list[dict]) -> list[dict]:
    return [
        {
            "start": seconds_to_timestamp(segment.get("start", 0.0)),
            "end": seconds_to_timestamp(segment.get("end", 0.0)),
            "speaker": segment.get("speaker") or segment.get("speaker_name") or "참석자",
            "displaySpeaker": segment.get("speaker_name") or segment.get("speaker") or "참석자",
            "text": segment.get("text", ""),
            "timingApproximate": bool(segment.get("timing_approximate", False)),
            "displayOnly": bool(segment.get("display_only", False)),
            **{SPEAKER_REVIEW_FLAG_ALIASES[key]: value for key, value in speaker_review_flags(segment).items()},
            "reviewVersion": 1,
            "reviewIssues": review_fields(segment)["review_issues"],
        }
        for segment in segments or []
    ]


def normalize_stt_config(config: dict) -> dict:
    """Backward-compatible wrapper for older tests and imports."""
    return normalize_app_config(config)


def _config_file(config_path: str, *, writing: bool) -> Path:
    root = Path(BASE_DIR)
    # Only a source checkout has a separate personal file. Installed engines
    # and portable builds already own a writable config.json outside Git.
    if (config_path == "config.json" and not getattr(sys, "frozen", False)
            and root.resolve() == Path(__file__).resolve().parent):
        local = root / "config.local.json"
        if writing or local.exists():
            return local
    return root / config_path


def load_config(config_path: str = "config.json") -> dict:
    with CONFIG_LOCK:
        with _config_file(config_path, writing=False).open(encoding="utf-8-sig") as f:
            return normalize_app_config(json.load(f))


def save_config(config: dict, config_path: str = "config.json") -> None:
    with CONFIG_LOCK:
        atomic_write_json(str(_config_file(config_path, writing=True)), config)

def process_audio_pipeline(
    input_file: str,
    job_id: str = None,
    config: dict = None,
    progress_callback=None,
    cancel_event=None,
    meeting_context: dict | None = None,
) -> dict:
    transcript_started_at = time.monotonic()
    from pipeline.align_speakers import align_segments_with_speakers
    from pipeline.audio_preprocess import convert_to_wav
    from pipeline.chunk_audio import ChunkTimestampError, apply_time_offset, get_wav_duration_seconds, split_wav_by_duration
    from pipeline.diarize import diarize_audio
    from pipeline.export_docx import export_docx
    from pipeline.export_hwpx import export_hwpx
    from pipeline.export_markdown import export_markdown
    from pipeline.export_txt import export_txt, save_result_json
    from pipeline.summarize import summarize_meeting
    from pipeline.transcript_display import build_display_segments, get_transcript_segments
    from pipeline.transcribe import _clear_faster_whisper_model_cache, transcribe_audio

    if config is None:
        config = load_config()
    else:
        config = normalize_app_config(config)
    meeting_context = meeting_context or config.get("_meeting_context") or {}
    stt_hotwords = normalize_stt_hotwords(meeting_context.get("stt_hotwords", []))
    hotwords_fingerprint = stt_hotwords_fingerprint(stt_hotwords)
    hotwords = format_stt_hotwords(stt_hotwords)
    validate_media_duration(input_file)

    def _raise_if_cancelled():
        if cancel_event is not None and cancel_event.is_set():
            raise AnalysisCancelledError("분석이 취소되었습니다.")

    output_dir = resolve_config_path(config["paths"]["output_dir"])
    temp_dir = resolve_config_path(config["paths"]["temp_dir"])
    
    os.makedirs(output_dir, exist_ok=True)
    os.makedirs(temp_dir, exist_ok=True)
    
    if not job_id:
        base_name = os.path.splitext(os.path.basename(input_file))[0]
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        job_id = f"{timestamp}_{base_name}"

    try:
        input_fingerprint = hash_file_contents(input_file)
    except OSError:
        input_fingerprint = hashlib.sha256(input_file.encode("utf-8")).hexdigest()
    config_fingerprint = _analysis_config_fingerprint(config)
    compatible_config_fingerprints = _analysis_compatible_config_fingerprints(config)
    checkpoint_paths = build_job_checkpoint_paths(temp_dir, job_id)
    existing_state = _load_job_state(checkpoint_paths)
    if existing_state and existing_state.get("stt_hotwords_fingerprint", "") != hotwords_fingerprint:
        raise RuntimeError("이전 분석과 적용 용어가 다릅니다. 새 분석으로 시작해 주세요.")
    if (
        existing_state.get("source_wav_completed")
        and os.path.isfile(checkpoint_paths.source_wav_path)
        and existing_state.get("input_fingerprint") == input_fingerprint
        and existing_state.get("config_fingerprint") in compatible_config_fingerprints
    ):
        _require_analysis_wav_duration(checkpoint_paths.source_wav_path)
    resume_requested = bool(existing_state.get("resume_requested"))
    resume_mode = "fresh_start"
    resume_message = ""
    resume_fallback_reason = ""
    reused_chunk_count = 0
    reused_diarization = False
    seeded_source_metadata = {
        "source_file": existing_state.get("source_file") or os.path.basename(input_file),
        "source_filename": existing_state.get("source_filename", ""),
        "source_size": existing_state.get("source_size"),
        "source_last_modified": existing_state.get("source_last_modified"),
    }
    if existing_state and (
        existing_state.get("input_fingerprint") != input_fingerprint
        or existing_state.get("config_fingerprint") not in compatible_config_fingerprints
    ):
        _reset_checkpoint_root_for_new_run(checkpoint_paths, preserve_upload_path=input_file)
        if resume_requested:
            resume_mode = "fallback_fresh_start"
            resume_message = "이전 분석 기록과 일치하지 않아 처음부터 다시 분석합니다."
            resume_fallback_reason = "fingerprint_mismatch"
        existing_state = {}
    ensure_job_checkpoint_dirs(checkpoint_paths)
    owner_run_id = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    created_at = existing_state.get("created_at", datetime.now().isoformat())
    preserved_progress = (
        _preserved_analysis_resume_progress(existing_state, config) if resume_requested else {}
    )
    _write_job_state(checkpoint_paths, {
        "job_id": job_id,
        **seeded_source_metadata,
        "created_at": created_at,
        "pipeline_version": ANALYSIS_PIPELINE_VERSION,
        "checkpoint_version": ANALYSIS_CHECKPOINT_VERSION,
        "config_fingerprint": config_fingerprint,
        "stt_hotwords_fingerprint": hotwords_fingerprint,
        "input_fingerprint": input_fingerprint,
        "owner_run_id": owner_run_id,
        "stage": "preprocessing",
        "chunk_count": 0,
        "completed_chunk_indices": [],
        "stt_completed": False,
        "diarization_completed": False,
        "summary_completed": False,
        "cancelled": False,
        "failed": False,
        "resume_supported": False,
        "cleanup_policy": "preserve_checkpoints",
        "last_heartbeat_at": datetime.now().isoformat(),
        "resume_mode": resume_mode,
        "resume_message": resume_message,
        "resume_fallback_reason": resume_fallback_reason,
        **preserved_progress,
    })
    current_stage = "preprocessing"

    def _set_stage(stage: str, **extra) -> None:
        nonlocal current_stage
        current_stage = stage
        _write_job_state(checkpoint_paths, {
            "stage": stage,
            "last_heartbeat_at": datetime.now().isoformat(),
            **extra,
        })

    def _report_progress(step: str, prog: int, **extra):
        _raise_if_cancelled()
        print(f"[{prog}%] {step}")
        last_progress_payload = {
            "message": step,
            "progress": prog,
            "status": "processing",
            "eta_seconds": None,
            "stage": current_stage,
            **extra,
        }
        state_update = {
            "stage": current_stage,
            "last_heartbeat_at": datetime.now().isoformat(),
            "last_progress": last_progress_payload,
        }
        if extra.get("transcript_ready"):
            state_update["transcript_ready"] = True
        _write_job_state(checkpoint_paths, state_update)
        if progress_callback:
            try:
                progress_callback(step, prog, dict(last_progress_payload))
            except TypeError:
                progress_callback(step, prog)

    if resume_message:
        _report_progress(resume_message, 5)

    temp_wav_path = checkpoint_paths.source_wav_path
    out_json_path = os.path.join(output_dir, f"{job_id}_result.json")
    out_partial_json_path = os.path.join(output_dir, f"{job_id}_partial_result.json")
    out_partial_txt_path = os.path.join(output_dir, f"{job_id}_partial_transcript.txt")
    out_txt_path = os.path.join(output_dir, f"{job_id}_transcript.txt")
    out_md_path = os.path.join(output_dir, f"{job_id}_report.md")
    out_docx_path = os.path.join(output_dir, f"{job_id}_report.docx")
    out_hwpx_path = os.path.join(output_dir, f"{job_id}_report.hwpx")
    privacy_config = config.get("privacy", {})
    preserve_source_audio = bool(privacy_config.get("preserve_extracted_audio", False))

    print(f"--- Local Meeting AI Pipeline ---")
    print(f"Input: {input_file}")
    _raise_if_cancelled()
    
    # 1. Convert to WAV
    _set_stage("preprocessing")
    _report_progress("Converting to WAV...", 10)
    # ffmpeg path is safe to leave as-is if it's "ffmpeg" (system path), otherwise resolve
    ffmpeg_path = config["paths"]["ffmpeg"]
    if not ffmpeg_path.lower() == "ffmpeg" and not os.path.isabs(ffmpeg_path):
        ffmpeg_path = os.path.normpath(os.path.join(BASE_DIR, ffmpeg_path))
    can_reuse_source_wav = (
        bool(existing_state.get("source_wav_completed"))
        and os.path.exists(temp_wav_path)
        and os.path.getsize(temp_wav_path) > 0
        and existing_state.get("input_fingerprint") == input_fingerprint
        and existing_state.get("config_fingerprint") in compatible_config_fingerprints
    )
    if can_reuse_source_wav:
        _report_progress("저장된 음성 파일을 재사용합니다.", 10)
        preprocessing_applied = existing_state.get("preprocessing_applied", {})
    else:
        preprocess_result = convert_to_wav(
            input_file,
            temp_wav_path,
            ffmpeg_path,
            preprocessing=config.get("preprocessing", {}),
        )
        preprocessing_applied = preprocess_result.get("preprocessing", {}) if isinstance(preprocess_result, dict) else {}
    source_wav_duration = _require_analysis_wav_duration(temp_wav_path)
    source_wav_size = os.path.getsize(temp_wav_path) if os.path.exists(temp_wav_path) else 0
    diarization_config = config.get("diarization", {})
    diarization_enabled = bool(diarization_config.get("enabled", False))
    diarization_during_analysis = _should_generate_diarization_during_analysis(config)
    diarization_decision = _diarization_resource_decision(
        config,
        source_wav_duration,
        requested_override=diarization_enabled,
    )
    if diarization_decision.get("run"):
        if diarization_during_analysis and not config["paths"].get("diarization_model"):
            diarization_decision.update(
                run=False,
                skipped=True,
                skip_reason="model_not_ready",
                skip_message="참석자 구분 모델이 없어 대화록만 저장했습니다.",
            )
        elif not diarization_during_analysis:
            if _can_defer_diarization_for_later(config):
                diarization_decision = _defer_diarization_decision(diarization_decision)
            else:
                diarization_decision = _source_not_preserved_diarization_decision(diarization_decision)
    _write_job_state(checkpoint_paths, {
        "source_wav_completed": True,
        "source_wav_path": temp_wav_path,
        "source_wav_size": source_wav_size,
        "source_wav_duration": source_wav_duration,
        "preprocessing_config": copy.deepcopy(config.get("preprocessing", {})),
        "preprocessing_applied": preprocessing_applied,
        "diarization_decision": diarization_decision,
        "resume_supported": True,
        "preserve_source_audio": preserve_source_audio,
    })
    _raise_if_cancelled()
    
    # 2. STT (Transcribe)
    _set_stage("stt_preparing")
    _report_progress("Preparing audio chunks...", 25)
    stt_model_path = config["paths"]["stt_model"]
    use_nano = config["stt"].get("selected_model") in COHERE_KEYS
    if stt_model_path.startswith((".", "..")):
        stt_model_path = resolve_config_path(stt_model_path)

    fallback_stt_model_path = None
    fallback_stt_spec = get_model_spec("stt_faster_whisper")
    if not use_nano and model_exists(BASE_DIR, fallback_stt_spec):
        fallback_stt_model_path = resolve_model_path(BASE_DIR, fallback_stt_spec)
    if (
        fallback_stt_model_path
        and os.path.normcase(os.path.normpath(fallback_stt_model_path))
        == os.path.normcase(os.path.normpath(stt_model_path))
    ):
        fallback_stt_model_path = None

    processing_config = config.get("processing", {})
    enable_chunking = processing_config.get("enable_long_audio_chunking", True)
    long_chunk_seconds = int(processing_config.get("long_audio_chunk_seconds", DEFAULT_LONG_AUDIO_CHUNK_SECONDS))
    if use_nano:
        enable_chunking = True
        long_chunk_seconds = min(long_chunk_seconds, 35)
    chunk_dir = checkpoint_paths.chunks_dir

    def _chunk_path_allowed(path: str) -> bool:
        absolute_path = os.path.abspath(path)
        return (
            _path_is_within(absolute_path, chunk_dir)
            or os.path.normcase(absolute_path) == os.path.normcase(os.path.abspath(temp_wav_path))
        )

    def _chunk_entry(chunk: dict, idx: int) -> dict:
        path = os.path.abspath(str(chunk.get("path") or ""))
        return {
            **chunk,
            "path": path,
            "index": int(chunk.get("index", idx) or idx),
            "offset": float(chunk.get("offset", 0.0) or 0.0),
            "duration": float(chunk.get("duration", 0.0) or 0.0),
            "size_bytes": os.path.getsize(path) if os.path.exists(path) else 0,
        }

    def _chunk_manifest_entries(raw_chunks: list[dict]) -> list[dict]:
        return [_chunk_entry(chunk, idx) for idx, chunk in enumerate(raw_chunks)]

    def _manifest_chunks_are_reusable(manifest: dict) -> bool:
        raw_chunks = manifest.get("chunks")
        if not isinstance(raw_chunks, list):
            return False
        for idx, chunk in enumerate(raw_chunks):
            if not isinstance(chunk, dict):
                return False
            path = os.path.abspath(str(chunk.get("path") or ""))
            if not path or not _chunk_path_allowed(path) or not os.path.exists(path):
                return False
            if int(chunk.get("index", idx) or idx) != idx:
                return False
            expected_size = int(chunk.get("size_bytes") or 0)
            if expected_size and os.path.getsize(path) != expected_size:
                return False
        return True

    chunk_manifest = load_json_checkpoint(checkpoint_paths.chunk_manifest_path)
    can_reuse_chunks = (
        isinstance(chunk_manifest, dict)
        and chunk_manifest.get("input_fingerprint") == input_fingerprint
        and chunk_manifest.get("config_fingerprint") in compatible_config_fingerprints
        and int(chunk_manifest.get("source_wav_size") or 0) == int(source_wav_size or 0)
        and int(chunk_manifest.get("long_chunk_seconds") or 0) == long_chunk_seconds
        and bool(chunk_manifest.get("enable_chunking")) == bool(enable_chunking)
        and _manifest_chunks_are_reusable(chunk_manifest)
    )
    if can_reuse_chunks:
        _report_progress("저장된 음성 구간을 재사용합니다.", 25)
        chunks = _chunk_manifest_entries(chunk_manifest["chunks"])
    else:
        chunks = _chunk_manifest_entries(
            split_wav_by_duration(temp_wav_path, chunk_dir, long_chunk_seconds, ffmpeg_path)
            if enable_chunking
            else [{"path": temp_wav_path, "offset": 0.0, "duration": source_wav_duration, "index": 0}]
        )
        atomic_write_json(checkpoint_paths.chunk_manifest_path, {
            "input_fingerprint": input_fingerprint,
            "config_fingerprint": config_fingerprint,
            "source_wav_path": temp_wav_path,
            "source_wav_duration": source_wav_duration,
            "source_wav_size": source_wav_size,
            "enable_chunking": bool(enable_chunking),
            "long_chunk_seconds": long_chunk_seconds,
            "chunks": chunks,
        })
    _write_job_state(checkpoint_paths, {
        "chunk_count": len(chunks),
        "long_chunk_seconds": long_chunk_seconds,
        "chunks_manifest_completed": True,
        "resume_supported": True,
    })
    _raise_if_cancelled()

    stt_language = config["stt"].get("language", "ko")
    stt_device = config["stt"].get("device", "auto")
    stt_chunk_seconds = int(config["stt"].get("chunk_seconds", DEFAULT_STT_CHUNK_SECONDS))

    def _stt_chunk_checkpoint_metadata(chunk: dict, idx: int, execution_fingerprint: str) -> dict:
        path = os.path.abspath(str(chunk.get("path") or ""))
        return {
            "chunk_index": idx,
            "input_fingerprint": input_fingerprint,
            "config_fingerprint": config_fingerprint,
            "source_wav_size": source_wav_size,
            "source_wav_duration": source_wav_duration,
            "chunk_path": path,
            "chunk_size_bytes": os.path.getsize(path) if os.path.exists(path) else 0,
            "offset": float(chunk.get("offset", 0.0)),
            "duration": float(chunk.get("duration", 0.0) or 0.0),
            "stt_execution_fingerprint": execution_fingerprint,
        }

    def _stt_chunk_checkpoint_matches(checkpoint_payload: dict, chunk: dict, idx: int, execution_fingerprint: str) -> bool:
        if not isinstance(checkpoint_payload.get("segments"), list):
            return False
        expected = _stt_chunk_checkpoint_metadata(chunk, idx, execution_fingerprint)
        return (
            checkpoint_payload.get("chunk_index") == expected["chunk_index"]
            and checkpoint_payload.get("input_fingerprint") == expected["input_fingerprint"]
            and checkpoint_payload.get("config_fingerprint") in compatible_config_fingerprints
            and int(checkpoint_payload.get("source_wav_size") or 0) == int(expected["source_wav_size"] or 0)
            and abs(float(checkpoint_payload.get("source_wav_duration") or 0.0) - float(expected["source_wav_duration"] or 0.0)) < 0.001
            and os.path.normcase(os.path.abspath(str(checkpoint_payload.get("chunk_path") or ""))) == os.path.normcase(expected["chunk_path"])
            and int(checkpoint_payload.get("chunk_size_bytes") or 0) == int(expected["chunk_size_bytes"] or 0)
            and abs(float(checkpoint_payload.get("offset") or 0.0) - float(expected["offset"] or 0.0)) < 0.001
            and abs(float(checkpoint_payload.get("duration") or 0.0) - float(expected["duration"] or 0.0)) < 0.001
            and checkpoint_payload.get("stt_execution_fingerprint") == expected["stt_execution_fingerprint"]
        )

    gpu_recovery_attempted = False

    def _transcribe_speech_chunk(path, model_path, allow_internal_fallback):
        nonlocal gpu_recovery_attempted

        def transcribe():
            return transcribe_audio(
                path, model_path, language=stt_language, device=stt_device,
                chunk_seconds=stt_chunk_seconds,
                fallback_model_path=fallback_stt_model_path if allow_internal_fallback else None,
                **({"hotwords": hotwords} if hotwords else {}),
            )

        try:
            return transcribe()
        except Exception as exc:
            if (gpu_recovery_attempted or stt_device not in {"cuda", "auto"}
                    or "cuda" not in str(exc).lower() or classify_analysis_failure(exc) != INSUFFICIENT_MEMORY):
                raise
            _raise_if_cancelled()
            gpu_recovery_attempted = True
            with GENERATION_STATUS_LOCK:
                if any(kind != "diarization" for _, kind in ACTIVE_GENERATIONS):
                    raise
            if not release_idle_gpu_model(_configured_summary_model(config), cancel_event):
                _raise_if_cancelled()
                raise
        # Leave the exception scope before retrying so the old native frames can be freed.
        _raise_if_cancelled()
        return transcribe()

    def _transcribe_chunks(chunks_to_process, model_path, allow_internal_fallback):
        nonlocal reused_chunk_count
        transcribe_nano = None
        collected_segments = []
        total = len(chunks_to_process)
        source_duration_fallback = max(float(source_wav_duration or 0.0), 0.0)
        average_chunk_duration = source_duration_fallback / total if total > 0 and source_duration_fallback > 0 else 0.0

        def _chunk_effective_duration(idx: int, chunk: dict) -> float:
            duration = max(float(chunk.get("duration") or 0.0), 0.0)
            if duration > 0:
                return duration
            try:
                offset = float(chunk.get("offset") or 0.0)
                if idx + 1 < total:
                    next_offset = float(chunks_to_process[idx + 1].get("offset") or 0.0)
                    if next_offset > offset:
                        return next_offset - offset
                if source_duration_fallback > offset:
                    return source_duration_fallback - offset
            except (TypeError, ValueError):
                pass
            return average_chunk_duration

        effective_chunk_durations = [
            _chunk_effective_duration(idx, chunk)
            for idx, chunk in enumerate(chunks_to_process)
        ]
        total_audio_seconds = sum(effective_chunk_durations) or source_duration_fallback
        completed_audio_seconds = 0.0
        measured_audio_seconds = 0.0
        measured_real_seconds = 0.0
        stt_started_at = time.monotonic()
        execution_fingerprint = _stt_execution_fingerprint(model_path, stt_device, stt_chunk_seconds)
        checkpoint_fingerprint = (
            build_config_fingerprint({"execution": execution_fingerprint, "stt_hotwords": hotwords_fingerprint})
            if hotwords_fingerprint else execution_fingerprint
        )
        stt_baseline_rate = _stt_eta_baseline_rate(config, stt_device, execution_fingerprint)
        _set_stage("transcribing")

        def _stt_progress_extra(idx: int, completed_seconds: float, measured_seconds: float) -> dict:
            elapsed_seconds = max(time.monotonic() - stt_started_at, 0.0)
            remaining_audio_seconds = max(total_audio_seconds - completed_seconds, 0.0)
            eta_seconds = None
            audio_seconds_per_real_second = None
            if measured_seconds > 0 and elapsed_seconds > 0:
                audio_seconds_per_real_second = measured_seconds / elapsed_seconds
                if audio_seconds_per_real_second > 0:
                    eta_rate = audio_seconds_per_real_second
                    if _is_sane_stt_audio_rate(stt_baseline_rate):
                        eta_rate = min(eta_rate, float(stt_baseline_rate))
                    eta_seconds = int(remaining_audio_seconds / eta_rate)
            else:
                eta_seconds = _initial_stt_eta_seconds(remaining_audio_seconds, stt_device, stt_baseline_rate)
            return {
                "stage": "transcribing",
                "chunk_index": idx,
                "completed_chunk_count": idx,
                "total_chunk_count": total,
                "completed_audio_seconds": round(completed_seconds, 3),
                "total_audio_seconds": round(total_audio_seconds, 3),
                "remaining_audio_seconds": round(remaining_audio_seconds, 3),
                "elapsed_seconds": int(elapsed_seconds),
                "audio_seconds_per_real_second": round(audio_seconds_per_real_second, 3) if audio_seconds_per_real_second else None,
                "eta_seconds": eta_seconds,
            }

        def _mark_chunk_completed(idx: int) -> None:
            state = _load_job_state(checkpoint_paths)
            completed_indices = sorted(set(int(item) for item in state.get("completed_chunk_indices", []) + [idx]))
            _write_job_state(checkpoint_paths, {
                "completed_chunk_indices": completed_indices,
                "resume_supported": True,
            })

        for idx, chunk in enumerate(chunks_to_process):
            _raise_if_cancelled()
            progress = 30 + int((idx / max(total, 1)) * 35)
            message = f"Transcribing chunk {idx + 1}/{total}..."
            _report_progress(message, progress, **_stt_progress_extra(idx, completed_audio_seconds, measured_audio_seconds))
            chunk_checkpoint_path = get_stt_chunk_checkpoint_path(checkpoint_paths, idx)
            checkpoint_payload = load_json_checkpoint(chunk_checkpoint_path) if os.path.exists(chunk_checkpoint_path) else None
            if (
                checkpoint_payload
                and _stt_chunk_checkpoint_matches(checkpoint_payload, chunk, idx, checkpoint_fingerprint)
            ):
                adjusted_segments = apply_time_offset(
                    checkpoint_payload["segments"],
                    float(chunk.get("offset", 0.0)),
                    duration_seconds=effective_chunk_durations[idx] or None,
                )
                reused_chunk_count += 1
                _mark_chunk_completed(idx)
                collected_segments.extend(adjusted_segments)
                completed_audio_seconds += effective_chunk_durations[idx]
                continue
            try:
                chunk_started_at = time.monotonic()
                if use_nano and transcribe_nano is None:
                    from pipeline.transcribe_nano import nano_transcriber
                    _clear_faster_whisper_model_cache()
                    transcribe_nano = nano_transcriber(model_path, stt_language)
                chunk_segments = transcribe_nano(chunk["path"]) if transcribe_nano else _transcribe_speech_chunk(
                    chunk["path"], model_path, allow_internal_fallback,
                )
                _raise_if_cancelled()
                adjusted_segments = apply_time_offset(
                    chunk_segments,
                    float(chunk.get("offset", 0.0)),
                    duration_seconds=effective_chunk_durations[idx] or None,
                )
                atomic_write_json(chunk_checkpoint_path, {
                    **_stt_chunk_checkpoint_metadata(chunk, idx, checkpoint_fingerprint),
                    "segments": chunk_segments,
                })
                _mark_chunk_completed(idx)
                collected_segments.extend(adjusted_segments)
                completed_audio_seconds += effective_chunk_durations[idx]
                measured_audio_seconds += effective_chunk_durations[idx]
                measured_real_seconds += max(time.monotonic() - chunk_started_at, 0.0)
            except Exception as chunk_exc:
                print(f"[STT] Exception while transcribing chunk {idx + 1}: {chunk_exc}")
                import traceback
                traceback.print_exc()
                raise
        _record_stt_eta_baseline(config, stt_device, measured_audio_seconds, measured_real_seconds, execution_fingerprint)
        return collected_segments

    def _run_stt_chunks(chunks_to_process, model_path, allow_internal_fallback):
        with STT_EXECUTION.claim(
            cancel_event,
            lambda: _report_progress("다른 회의의 대화록 생성이 끝나면 시작합니다.", 25, stage="stt_waiting"),
        ):
            return _transcribe_chunks(chunks_to_process, model_path, allow_internal_fallback)

    try:
        segments = _run_stt_chunks(chunks, stt_model_path, allow_internal_fallback=True)
    except (AnalysisCancelledError, ChunkTimestampError, SpeechWorkerFinishingError):
        raise
    except Exception:
        if not fallback_stt_model_path:
            raise
        _report_progress("Primary speech recognition failed; using fallback model...", 30)
        if os.path.isdir(checkpoint_paths.stt_dir):
            for child_name in os.listdir(checkpoint_paths.stt_dir):
                child_path = os.path.join(checkpoint_paths.stt_dir, child_name)
                if os.path.isfile(child_path):
                    try:
                        os.remove(child_path)
                    except FileNotFoundError:
                        pass
        _write_job_state(checkpoint_paths, {
            "completed_chunk_indices": [],
            "resume_supported": False,
        })
        reused_chunk_count = 0
        fallback_chunks = (
            split_wav_by_duration(temp_wav_path, chunk_dir, long_chunk_seconds, ffmpeg_path)
            if enable_chunking
            else [{"path": temp_wav_path, "offset": 0.0, "duration": None, "index": 0}]
        )
        segments = _run_stt_chunks(fallback_chunks, fallback_stt_model_path, allow_internal_fallback=False)
    if resume_requested and reused_chunk_count > 0:
        resume_mode = "reused_stt"
        resume_message = "이전 음성 인식 진행분을 재사용했습니다."
    atomic_write_json(checkpoint_paths.stt_merged_path, {
        "segments": segments,
        "input_fingerprint": input_fingerprint,
        "config_fingerprint": config_fingerprint,
    })
    # A resumed run may reuse work from an earlier attempt. Keep a known
    # duration for a fully reused stage and leave a partially reused stage blank.
    transcript_elapsed_ms = None
    if reused_chunk_count == 0:
        transcript_elapsed_ms = round((time.monotonic() - transcript_started_at) * 1000)
    elif reused_chunk_count == len(chunks):
        transcript_elapsed_ms = existing_state.get("transcript_elapsed_ms")
    stage_elapsed_ms = {} if transcript_elapsed_ms is None else {"transcript": transcript_elapsed_ms}
    _write_job_state(checkpoint_paths, {
        "stage": "stt_completed",
        "stt_completed": True,
        "transcript_elapsed_ms": transcript_elapsed_ms,
        "resume_supported": True,
        "completed_chunk_indices": list(range(len(chunks))),
        "resume_mode": resume_mode,
        "resume_message": resume_message,
        "resume_fallback_reason": resume_fallback_reason,
    })
    _report_progress("음성 인식이 완료되었습니다. 후처리를 준비하고 있습니다.", 65)
    raw_stt_segments = copy.deepcopy(segments)
    segments_fingerprint = _segment_fingerprint(segments)
    partial_display_segments = build_display_segments(copy.deepcopy(raw_stt_segments))
    partial_result_data = {
        "job_id": job_id,
        "stage_elapsed_ms": stage_elapsed_ms,
        "source_file": (meeting_context or {}).get("source_filename") or os.path.basename(input_file),
        "created_at": datetime.now().isoformat(),
        "language": config["stt"]["language"],
        "participants": (meeting_context or {}).get("participants", ""),
        "meeting_purpose": (meeting_context or {}).get("meeting_purpose", ""),
        "selected_report_template_id": (meeting_context or {}).get("selected_report_template_id", "standard-minutes"),
        "report_template": (meeting_context or {}).get("report_template", {}),
        "selected_context_template_id": (meeting_context or {}).get("selected_context_template_id", "general"),
        "context_template": (meeting_context or {}).get("context_template", {}),
        "selected_term_glossary_ids": (meeting_context or {}).get("selected_term_glossary_ids", []),
        "term_glossaries": (meeting_context or {}).get("term_glossaries", []),
        "stt_hotwords": stt_hotwords,
        "settings": {
            "stt_model": stt_model_path,
            "diarization_model": config["paths"].get("diarization_model"),
            "llm_model": config["paths"].get("llm_model"),
            "diarization": False,
            "diarization_requested": bool(diarization_decision.get("requested")),
            "diarization_skipped": bool(diarization_decision.get("skipped")),
            "diarization_deferred": bool(diarization_decision.get("deferred")),
            "diarization_skip_reason": diarization_decision.get("skip_reason") or "",
            "diarization_skip_message": diarization_decision.get("skip_message") or "",
            "diarization_defer_message": diarization_decision.get("defer_message") or "",
            "diarization_resource_decision": diarization_decision,
            "summary": False,
            "preprocessing": preprocessing_applied,
            "partial": True,
        },
        "segments": raw_stt_segments,
        "raw_stt_segments": raw_stt_segments,
        "aligned_segments": copy.deepcopy(raw_stt_segments),
        "display_segments": partial_display_segments,
        "summary": {
            "title": (meeting_context or {}).get("title") or "회의록",
            "overview": "",
            "topics": [],
            "topic_sections": [],
            "participant_summaries": [],
            "speaker_context_summaries": [],
            "actions": [],
            "decisions": [],
            "needs_check": [],
            "generation_status": {
                "summary": "not_started",
                "topic_sections": "not_started",
                "speaker_context_summaries": "not_started",
                "meeting_report": "not_started",
            },
        },
    }
    save_result_json(partial_result_data, out_partial_json_path)
    export_txt(get_transcript_segments(partial_result_data), out_partial_txt_path)
    _write_job_state(checkpoint_paths, {
        "partial_result_path": out_partial_json_path,
        "partial_transcript_path": out_partial_txt_path,
        "stt_partial_saved": True,
        "resume_supported": True,
    })
    _report_progress(
        "대화록 저장이 완료되었습니다. 후속 정리를 확인하고 있습니다.",
        66,
        transcript_ready=True,
    )

    if not segments:
        print("[STT] No transcript segments were returned; skipping diarization and summary.")
        summary_data = _skipped_summary()
    else:
        summary_data = {}
    
    # 3. Diarization (Optional)
    if segments and diarization_decision.get("run"):
        try:
            _set_stage("diarization")
            diarization_checkpoint = load_json_checkpoint(checkpoint_paths.diarization_segments_path)
            aligned_checkpoint = load_json_checkpoint(checkpoint_paths.aligned_segments_path)
            display_checkpoint = load_json_checkpoint(checkpoint_paths.display_segments_path)
            can_reuse_diarization = (
                resume_requested
                and bool(existing_state.get("diarization_completed"))
                and existing_state.get("pipeline_version") == ANALYSIS_PIPELINE_VERSION
                and existing_state.get("checkpoint_version") == ANALYSIS_CHECKPOINT_VERSION
                and isinstance(diarization_checkpoint, dict)
                and isinstance(aligned_checkpoint, dict)
                and isinstance(display_checkpoint, dict)
                and diarization_checkpoint.get("input_fingerprint") == input_fingerprint
                and diarization_checkpoint.get("config_fingerprint") in compatible_config_fingerprints
                and diarization_checkpoint.get("segments_fingerprint") == segments_fingerprint
                and aligned_checkpoint.get("input_fingerprint") == input_fingerprint
                and aligned_checkpoint.get("config_fingerprint") in compatible_config_fingerprints
                and aligned_checkpoint.get("segments_fingerprint") == segments_fingerprint
                and display_checkpoint.get("input_fingerprint") == input_fingerprint
                and display_checkpoint.get("config_fingerprint") in compatible_config_fingerprints
                and display_checkpoint.get("segments_fingerprint") == segments_fingerprint
                and isinstance(aligned_checkpoint.get("segments"), list)
                and isinstance(display_checkpoint.get("segments"), list)
            )

            if can_reuse_diarization:
                _report_progress("이전 참석자 구분 결과를 재사용합니다.", 70)
                segments = aligned_checkpoint["segments"]
                reused_diarization = True
                _write_job_state(checkpoint_paths, {
                    "diarization_completed": True,
                    "resume_supported": True,
                })
                aligned_segments = copy.deepcopy(segments)
                display_segments = display_checkpoint["segments"]
                if aligned_checkpoint.get("diarization_elapsed_ms") is not None:
                    stage_elapsed_ms["diarization"] = aligned_checkpoint["diarization_elapsed_ms"]
            else:
                diarization_started_at = time.monotonic()
                diarization_eta_seconds = _initial_diarization_eta_seconds(source_wav_duration)
                _raise_if_cancelled()
                diarize_model_path = config["paths"]["diarization_model"]
                if diarize_model_path and diarize_model_path.startswith((".", "..")):
                    diarize_model_path = os.path.normpath(os.path.join(BASE_DIR, diarize_model_path))
                min_spk = config["diarization"].get("min_speakers")
                max_spk = config["diarization"].get("max_speakers")

                def report_diarization_step(message: str, step_progress: DiarizationStepProgress | None) -> None:
                    _report_progress(
                        message, 70,
                        eta_seconds=_remaining_diarization_eta_seconds(diarization_eta_seconds, diarization_started_at),
                        diarization_step_progress=step_progress,
                    )

                def run_model():
                    nonlocal diarization_started_at
                    diarization_started_at = time.monotonic()
                    _report_progress(
                        "Speaker Diarization & Alignment...", 70,
                        eta_seconds=diarization_eta_seconds, total_audio_seconds=source_wav_duration,
                    )
                    return diarize_audio(
                        temp_wav_path, diarize_model_path, min_spk, max_spk, progress_callback=report_diarization_step,
                    )

                spk_segments = _run_diarization_exclusively(
                    run_model, _raise_if_cancelled,
                    lambda: _report_progress("다른 회의의 참석자 구분이 끝나면 시작합니다.", 70, stage="diarization_waiting"),
                )
                atomic_write_json(checkpoint_paths.diarization_segments_path, {
                    "speaker_segments": spk_segments,
                    "input_fingerprint": input_fingerprint,
                    "config_fingerprint": config_fingerprint,
                    "segments_fingerprint": segments_fingerprint,
                })
                _raise_if_cancelled()
                _report_progress("참석자 구간 확인 완료. 문장 시간과 맞추는 중", 78)
                segments = align_segments_with_speakers(segments, spk_segments)
                _write_job_state(checkpoint_paths, {
                    "diarization_completed": True,
                    "resume_supported": True,
                })
                aligned_segments = copy.deepcopy(segments)
                display_segments = build_display_segments(segments)
                stage_elapsed_ms["diarization"] = round((time.monotonic() - diarization_started_at) * 1000)
        except AnalysisCancelledError:
            raise
        except Exception as exc:
            logging.exception("Failed to run diarization during analysis")
            message = "참석자 구분 중 문제가 있어 회의록만 저장했습니다. 결과 화면에서 다시 실행할 수 있습니다."
            diarization_decision = _failed_diarization_decision(diarization_decision, message)
            _set_stage("diarization_skipped")
            _report_progress(message, 70)
            _write_job_state(checkpoint_paths, {
                "diarization_completed": False,
                "diarization_skipped": True,
                "diarization_error_detail": str(exc),
                "resume_supported": True,
            })
            segments = copy.deepcopy(raw_stt_segments)
            aligned_segments = copy.deepcopy(segments)
            display_segments = build_display_segments(segments)
    else:
        if segments and diarization_decision.get("deferred"):
            _set_stage("diarization_deferred")
            _report_progress(str(diarization_decision.get("defer_message") or "참석자 구분은 별도로 실행할 수 있습니다."), 70)
        elif segments and diarization_decision.get("skipped"):
            _set_stage("diarization_skipped")
            _report_progress(str(diarization_decision.get("skip_message") or "참석자 구분을 건너뜁니다."), 70)
        aligned_segments = copy.deepcopy(segments)
        display_segments = build_display_segments(segments)
    atomic_write_json(checkpoint_paths.aligned_segments_path, {
        "segments": aligned_segments,
        "diarization_elapsed_ms": stage_elapsed_ms.get("diarization"),
        "input_fingerprint": input_fingerprint,
        "config_fingerprint": config_fingerprint,
        "segments_fingerprint": segments_fingerprint,
    })
    atomic_write_json(checkpoint_paths.display_segments_path, {
        "segments": display_segments,
        "input_fingerprint": input_fingerprint,
        "config_fingerprint": config_fingerprint,
        "segments_fingerprint": segments_fingerprint,
    })
    
    # 4. Summary (Optional)
    if segments and config.get("summary", {}).get("enabled", True):
        _set_stage("summary")
        _raise_if_cancelled()
        if not _should_generate_summary_during_analysis(config):
            message = "대화록 생성이 완료되었습니다. 정리는 회의 기록에서 별도로 실행해 주세요."
            _report_progress(message, 85)
            summary_data = _skipped_summary()
        else:
            _report_progress("요약 프로그램을 준비하고 있습니다.", 85, summary_preparing=True)
            readiness = _summary_model_readiness(
                config, preparation_timeout_seconds=SUMMARY_PREPARATION_SECONDS, cancel_event=cancel_event,
            )
            _raise_if_cancelled()
            if not readiness["ready"]:
                _report_progress(readiness["message"], 85)
                summary_data = _skipped_summary()
                _set_generation_error(summary_data, readiness.get("reason") or "model_missing", "summary")
            else:
                _report_progress("Summarizing with Local LLM...", 85)
                llm_model = readiness["model"]
                with prepared_ollama_runtime(llm_model if readiness.get("runtime_prepared") else ""):
                    summary_data = summarize_meeting(
                        segments,
                        model_name_or_path=llm_model,
                        meeting_context=meeting_context or {},
                    )
                if _summary_status(summary_data) == "failed":
                    summary_data = _failed_summary(_summary_failure_from_result(summary_data))
        _raise_if_cancelled()
    if summary_data:
        _ensure_generation_status(summary_data)
    
    # 5. Save Results
    _set_stage("saving_results")
    _report_progress("Saving results...", 95)
    _raise_if_cancelled()
    result_data = {
        "job_id": job_id,
        "stage_elapsed_ms": stage_elapsed_ms,
        "meeting_title": (meeting_context or {}).get("title", ""),
        "meeting_date": (meeting_context or {}).get("date", ""),
        "source_file": (meeting_context or {}).get("source_filename") or os.path.basename(input_file),
        "created_at": datetime.now().isoformat(),
        "language": config["stt"]["language"],
        "participants": (meeting_context or {}).get("participants", ""),
        "meeting_purpose": (meeting_context or {}).get("meeting_purpose", ""),
        "selected_report_template_id": (meeting_context or {}).get("selected_report_template_id", "standard-minutes"),
        "report_template": (meeting_context or {}).get("report_template", {}),
        "selected_context_template_id": (meeting_context or {}).get("selected_context_template_id", "general"),
        "context_template": (meeting_context or {}).get("context_template", {}),
        "selected_term_glossary_ids": (meeting_context or {}).get("selected_term_glossary_ids", []),
        "term_glossaries": (meeting_context or {}).get("term_glossaries", []),
        "stt_hotwords": stt_hotwords,
        "settings": {
            "stt_model": stt_model_path,
            "diarization_model": config["paths"].get("diarization_model"),
            "llm_model": config["paths"].get("llm_model"),
            "diarization": bool(diarization_decision.get("run")),
            "diarization_requested": bool(diarization_decision.get("requested")),
            "diarization_skipped": bool(diarization_decision.get("skipped")),
            "diarization_deferred": bool(diarization_decision.get("deferred")),
            "diarization_skip_reason": diarization_decision.get("skip_reason") or "",
            "diarization_skip_message": diarization_decision.get("skip_message") or "",
            "diarization_defer_message": diarization_decision.get("defer_message") or "",
            "diarization_resource_decision": diarization_decision,
            "summary": config.get("summary", {}).get("enabled", True),
            "preprocessing": preprocessing_applied,
        },
        "segments": segments,
        "raw_stt_segments": raw_stt_segments,
        "aligned_segments": aligned_segments,
        "display_segments": display_segments,
        "summary": summary_data
    }
    
    save_result_json(result_data, out_json_path)
    export_txt(get_transcript_segments(result_data), out_txt_path)
    
    if summary_data:
        export_markdown(result_data, out_md_path)
        export_docx(result_data, out_docx_path)
        export_hwpx(result_data, out_hwpx_path)

    auto_save_privacy_config = dict(privacy_config)
    if not preserve_source_audio:
        auto_save_privacy_config["auto_save_audio_copy"] = False
    auto_saved_files, auto_save_errors = _auto_save_completed_outputs(
        result_data=result_data,
        title=str(meeting_context.get("title") or result_data.get("summary", {}).get("title") or "회의록"),
        hwpx_path=out_hwpx_path if summary_data else None,
        audio_path=temp_wav_path if os.path.exists(temp_wav_path) else None,
        privacy_config=auto_save_privacy_config,
    )
    
    if reused_diarization:
        if reused_chunk_count > 0:
            resume_mode = "reused_stt_and_diarization"
            resume_message = "이전 음성 인식 진행분과 참석자 구분 결과를 재사용했습니다."
        else:
            resume_mode = "reused_diarization"
            resume_message = "이전 참석자 구분 결과를 재사용했습니다."

    # Cleanup temp wav
    _write_job_state(checkpoint_paths, {
        "stage": "completed",
        "summary_completed": _summary_status(summary_data) == "completed" if summary_data else False,
        "summary_skipped": _summary_status(summary_data) == "skipped" if summary_data else False,
        "summary_failed": _summary_status(summary_data) == "failed" if summary_data else False,
        "diarization_completed": bool(diarization_decision.get("run") and segments),
        "diarization_skipped": bool(diarization_decision.get("skipped")),
        "diarization_deferred": bool(diarization_decision.get("deferred")),
        "resume_supported": True,
        "resume_mode": resume_mode,
        "resume_message": resume_message,
        "resume_fallback_reason": resume_fallback_reason,
    })

    if privacy_config.get("auto_delete_temp_audio", True):
        if os.path.isdir(chunk_dir):
            shutil.rmtree(chunk_dir, ignore_errors=True)
        if not preserve_source_audio and os.path.exists(temp_wav_path):
            os.remove(temp_wav_path)
            _write_job_state(checkpoint_paths, {
                "source_wav_completed": False,
                "source_wav_deleted": True,
                "resume_supported": False,
            })
            
    return {
        "success": True,
        "job_id": job_id,
        "json_file": out_json_path,
        "txt_file": out_txt_path,
        "md_file": out_md_path if summary_data else None,
        "docx_file": out_docx_path if summary_data else None,
        "hwpx_file": out_hwpx_path if summary_data else None,
        "audio_file": temp_wav_path if preserve_source_audio and os.path.exists(temp_wav_path) else None,
        "auto_saved_files": auto_saved_files,
        "auto_save_errors": auto_save_errors,
        "result_data": result_data,
        "resume": {
            "requested": resume_requested,
            "mode": resume_mode,
            "message": resume_message,
            "fallback_reason": resume_fallback_reason or None,
            "reused_chunk_count": reused_chunk_count,
        },
    }

def main():
    parser = argparse.ArgumentParser(description="Local Meeting AI - CLI MVP")
    parser.add_argument("--input", help="Input audio/video file path")
    parser.add_argument("--mode", default="standard", help="Processing mode: fast, standard, accurate")
    parser.add_argument("--serve", action="store_true", help="Run the FastAPI server")
    args = parser.parse_args()

    if args.serve or not args.input:
        import uvicorn
        uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
        return

    results = process_audio_pipeline(args.input)
    
    print(f"Done! Results saved in outputs/")
    print(f" - JSON: {results['json_file']}")
    print(f" - TXT: {results['txt_file']}")
    if results['md_file']:
        print(f" - MD: {results['md_file']}")
        print(f" - DOCX: {results['docx_file']}")


if __name__ == "__main__":
    main()
