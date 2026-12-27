import json
import os
import urllib.request
from dataclasses import dataclass, field
from typing import Dict, Optional

from config_normalization import (
    DEFAULT_SUMMARY_MODEL,
    NANO_STT_MODEL, FULL_STT_MODEL,
    get_summary_candidate_models,
    get_summary_model_options,
    get_summary_option_models,
    is_local_summary_model_path,
    normalize_summary_model_name,
)
from ollama_utils import (
    ensure_ollama_server_running,
    get_ollama_base_url,
    is_cloud_ollama_model,
    ollama_executable_available,
    probe_ollama_server,
)
from pipeline.transcribe_nano import nano_runtime_available


def normalize_windows_path(path: str) -> str:
    if path.startswith("\\\\?\\UNC\\"):
        return "\\\\" + path[8:]
    if path.startswith("\\\\?\\"):
        return path[4:]
    return path


@dataclass(frozen=True)
class ModelSpec:
    key: str
    label: str
    repo_id: Optional[str]
    local_dir: str
    aliases: tuple[str, ...] = field(default_factory=tuple)
    marker_files: tuple[str, ...] = field(default_factory=tuple)
    required: bool = True
    gated: bool = False
    license_name: str = ""
    license_url: str = ""
    requires_token: bool = False
    manual_note: str = ""
    install_url: str = ""
    install_command: str = ""
    install_options: tuple[dict[str, str], ...] = field(default_factory=tuple)


NANO_STT_KEY = "stt_cohere_nano"
NANO_STT_REVISION = "5c711e69110b7a9759876fe2e1ad4d831ab7bdc8"

FULL_STT_KEY = "stt_cohere_full"
COHERE_KEYS = {NANO_STT_MODEL: NANO_STT_KEY, FULL_STT_MODEL: FULL_STT_KEY}
COHERE_REVISIONS = {NANO_STT_KEY: NANO_STT_REVISION, FULL_STT_KEY: "e7a14c47621a0b2f905fe22e42f601ac0e218201"}

MODEL_MARKER_MIN_BYTES = {
    FULL_STT_KEY: {"model.safetensors": 4_294_823_566},
    NANO_STT_KEY: {"model.safetensors": 900_000_000},
    "stt_faster_whisper": {
        "model.bin": 1_000_000_000,
        "tokenizer.json": 100_000,
        "config.json": 100,
    },
}


MODEL_SPECS = [
    ModelSpec(
        key="stt_faster_whisper",
        label="Faster Whisper Large v3",
        repo_id="Systran/faster-whisper-large-v3",
        local_dir="../models/faster-whisper-large-v3",
        aliases=("./models/stt/faster-whisper-large-v3",),
        marker_files=("model.bin", "tokenizer.json", "config.json"),
        required=True,
        license_url="https://huggingface.co/Systran/faster-whisper-large-v3",
        install_url="https://huggingface.co/Systran/faster-whisper-large-v3",
        manual_note=(
            "모델 페이지는 참고용입니다. 관리자가 준비한 faster-whisper-large-v3 전체 묶음을 "
            "models\\faster-whisper-large-v3 폴더에 넣어 주세요."
        ),
    ),
    *[ModelSpec(
        key=key,
        label="Transcribe 2 Nano" if key == NANO_STT_KEY else "Transcribe 2",
        repo_id=f"CohereLabs/{model}",
        local_dir=f"../models/{model}",
        marker_files=("model.safetensors", "config.json", "processor_config.json", "generation_config.json",
                      "chat_template.jinja", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json",
                      "alignment_tokenizer/tokenizer.json", "alignment_tokenizer/tokenizer_config.json"),
        required=False,
        license_name="Apache 2.0",
        license_url=f"https://huggingface.co/CohereLabs/{model}",
    ) for model, key in COHERE_KEYS.items()],
    ModelSpec(
        key="diarization",
        label="참석자 구분 모델",
        repo_id="pyannote/speaker-diarization-community-1",
        local_dir="../models/speaker-diarization-community-1",
        aliases=("../models", "./models/diarization/speaker-diarization-community-1"),
        marker_files=(
            "config.yaml",
            "embedding/pytorch_model.bin",
            "segmentation/pytorch_model.bin",
            "plda/plda.npz",
            "plda/xvec_transform.npz",
        ),
        gated=True,
        license_url="https://huggingface.co/pyannote/speaker-diarization-community-1",
        install_url="https://huggingface.co/pyannote/speaker-diarization-community-1",
        requires_token=True,
        manual_note=(
            "모델 페이지는 참고용입니다. 배포본에 포함되어 있으면 별도 작업이 필요 없고, "
            "없으면 speaker-diarization-community-1 전체 묶음을 models\\speaker-diarization-community-1 폴더에 넣어 주세요."
        ),
    ),
]


def resolve_backend_path(base_dir: str, path_value: str) -> str:
    if os.path.isabs(path_value):
        return normalize_windows_path(os.path.normpath(path_value))
    return normalize_windows_path(os.path.normpath(os.path.join(base_dir, path_value)))


def candidate_paths(base_dir: str, spec: ModelSpec) -> list[str]:
    if spec.local_dir.startswith("ollama:"):
        return [spec.local_dir]
    return [resolve_backend_path(base_dir, path) for path in (spec.local_dir, *spec.aliases)]


def directory_has_model_payload(path: str) -> bool:
    model_extensions = {
        ".bin",
        ".gguf",
        ".model",
        ".npz",
        ".onnx",
        ".pt",
        ".pth",
        ".safetensors",
    }
    ignored_dirs = {".cache", ".eval_results", ".git", "assets", "demo"}
    ignored_files = {"README.md", ".gitattributes"}

    for root, dirs, files in os.walk(path):
        dirs[:] = [directory for directory in dirs if directory not in ignored_dirs]
        for filename in files:
            if filename in ignored_files:
                continue
            if os.path.splitext(filename)[1].lower() in model_extensions:
                return True
    return False


def path_has_model_payload(path: str, spec: Optional[ModelSpec] = None) -> bool:
    if os.path.isfile(path):
        return (spec is None or spec.key not in COHERE_REVISIONS) and os.path.getsize(path) > 0
    if os.path.isdir(path):
        if spec and spec.marker_files:
            marker_min_bytes = MODEL_MARKER_MIN_BYTES.get(spec.key, {})
            for marker in spec.marker_files:
                marker_path = os.path.join(path, *marker.split("/"))
                if not os.path.isfile(marker_path):
                    return False
                min_bytes = marker_min_bytes.get(marker.replace("\\", "/"), 1)
                if os.path.getsize(marker_path) < min_bytes:
                    return False
            return True
        return directory_has_model_payload(path)
    return False


def resolve_model_path(base_dir: str, spec: ModelSpec) -> str:
    if spec.local_dir.startswith("ollama:"):
        return spec.local_dir

    paths = candidate_paths(base_dir, spec)
    for path in paths:
        if path_has_model_payload(path, spec):
            return path
    return paths[0]


def model_exists(base_dir: str, spec: ModelSpec) -> bool:
    if spec.local_dir.startswith("ollama:"):
        return ollama_model_exists(spec.local_dir.removeprefix("ollama:"))
    return any(path_has_model_payload(path, spec) for path in candidate_paths(base_dir, spec))


def resolve_diarization_model_path(base_dir: str, config: Optional[dict] = None) -> Optional[str]:
    spec = get_model_spec("diarization")
    paths = candidate_paths(base_dir, spec)
    configured = (config or {}).get("paths", {}).get("diarization_model")
    if isinstance(configured, str) and configured.strip():
        path = resolve_backend_path(base_dir, configured)
        paths.append(os.path.dirname(path) if os.path.basename(path).lower() == "config.yaml" else path)
    bundled = os.environ.get("LMO_BUNDLED_DIARIZATION_MODEL_DIR")
    if bundled and os.path.isabs(bundled):
        paths.append(bundled)
    return next((path for path in paths if os.path.isdir(path) and path_has_model_payload(path, spec)), None)


def ollama_model_exists(model_name: str, *, start_server: bool = True) -> bool:
    return model_name in list_ollama_models(start_server=start_server)


@dataclass(frozen=True)
class OllamaModelInventory:
    complete: bool
    models: tuple[str, ...] = ()
    # Listed models that run on another computer: cloud tags, or a local-looking alias Ollama reports as remote.
    remote_models: tuple[str, ...] = ()


def read_ollama_model_inventory(*, start_server: bool = True, server_prepared: bool = False) -> OllamaModelInventory:
    """Read one inventory; an unavailable or malformed reply is not an empty store."""
    try:
        if server_prepared:
            pass
        elif start_server:
            if not ensure_ollama_server_running(timeout_seconds=10):
                return OllamaModelInventory(False)
        elif not probe_ollama_server(timeout_seconds=2):
            return OllamaModelInventory(False)
        # Starting the CLI can exceed the lookup timeout on a busy Windows PC,
        # even while the same runtime's HTTP API is already responsive.
        with urllib.request.urlopen(f"{get_ollama_base_url()}/api/tags", timeout=5) as response:
            payload = json.load(response)
        rows = payload.get("models") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            return OllamaModelInventory(False)
    except Exception:
        return OllamaModelInventory(False)

    models: list[str] = []
    remote_models: list[str] = []
    complete = True
    for row in rows:
        if not isinstance(row, dict):
            complete = False
            continue
        name = row.get("name")
        if not isinstance(name, str) or not name.strip():
            complete = False
            continue
        if name.strip() not in models:
            models.append(name.strip())
            # `ollama cp gpt-oss:120b-cloud notes` keeps a local-looking name; Ollama still lists it with remote_host.
            if row.get("remote_host") or row.get("remote_model") or is_cloud_ollama_model(name):
                remote_models.append(name.strip())
    return OllamaModelInventory(complete, tuple(models), tuple(remote_models))


def list_ollama_models(*, start_server: bool = True) -> list[str]:
    # Preserve the existing best-effort list API for callers that only need names.
    return list(read_ollama_model_inventory(start_server=start_server).models)


def _summary_model_status(base_dir: str, config: Optional[dict], *, start_ollama: bool = True) -> dict:
    config = config or {"summary": {"model": DEFAULT_SUMMARY_MODEL}}
    summary = config.get("summary", {}) if isinstance(config.get("summary", {}), dict) else {}
    configured_model = normalize_summary_model_name(summary.get("model") or DEFAULT_SUMMARY_MODEL)
    options = get_summary_model_options(config)
    option_models = get_summary_option_models(config)
    uses_configured_option = configured_model in option_models
    visible_options = list(options) if uses_configured_option else []
    candidate_models = get_summary_candidate_models(config)
    ollama_available = ollama_executable_available()
    inventory = read_ollama_model_inventory(start_server=start_ollama)
    ollama_models = []
    remote_models = {normalize_summary_model_name(model) for model in inventory.remote_models}
    for model in inventory.models:
        normalized_model = normalize_summary_model_name(model)
        # A model that runs on another computer is never offered or picked as an installed summary model.
        if is_cloud_ollama_model(normalized_model) or normalized_model in remote_models:
            continue
        if normalized_model and normalized_model not in ollama_models:
            ollama_models.append(normalized_model)
    ollama_model_set = set(ollama_models)
    visible_model_names: list[str] = []
    for model in [configured_model, *get_summary_option_models(config)]:
        if model and model not in visible_model_names:
            visible_model_names.append(model)
    status_model_names = list(visible_model_names)
    for model in ollama_models:
        if model and model not in status_model_names:
            status_model_names.append(model)

    installed_model = ""
    installed_path = ""
    installed_models: list[str] = []
    for model in status_model_names:
        local_model = is_local_summary_model_path(model)
        candidate_path = resolve_backend_path(base_dir, model) if local_model and not os.path.isabs(model) else model
        if (local_model and os.path.isfile(candidate_path)) or (not local_model and model in ollama_model_set):
            installed_models.append(model)

    for model in candidate_models:
        local_model = is_local_summary_model_path(model)
        candidate_path = resolve_backend_path(base_dir, model) if local_model and not os.path.isabs(model) else model
        if local_model and os.path.isfile(candidate_path):
            installed_model = model
            installed_path = candidate_path
            break
        if not local_model and model in ollama_model_set:
            installed_model = model
            installed_path = f"ollama:{model}"
            break

    primary_option = next((option for option in visible_options if option.get("model") == configured_model), None)
    first_actionable_option = next((option for option in visible_options if option.get("url") or option.get("command")), {})
    install_url = (primary_option or first_actionable_option).get("url", "")
    install_command = (primary_option or first_actionable_option).get("command", "")
    if not install_command and configured_model and not is_local_summary_model_path(configured_model):
        install_command = f"ollama run {configured_model}"

    return {
        "key": "llm",
        "label": configured_model or "Ollama summary model",
        "repo_id": None,
        "path": installed_path or (
            f"ollama:{configured_model}"
            if configured_model and not is_local_summary_model_path(configured_model)
            else configured_model
        ),
        "installed": bool(installed_model),
        "installed_model": installed_model,
        "installed_models": installed_models,
        "ollama_available": ollama_available,
        "inventory_checked": inventory.complete,
        "configured_model": configured_model,
        "required": False,
        "gated": False,
        "requires_token": False,
        "token_available": False,
        "license_name": "",
        "license_url": install_url,
        "manual_note": f"Ollama 설치 후 {configured_model} 모델을 준비하면 전체 요약과 주제별 정리를 사용할 수 있습니다.",
        "install_url": install_url,
        "install_command": install_command,
        "install_options": visible_options,
        "downloadable": False,
    }


def get_model_status(base_dir: str, config: Optional[dict] = None, *, start_ollama: bool = True) -> Dict:
    models = []
    for spec in MODEL_SPECS:
        if spec.key in COHERE_REVISIONS and not nano_runtime_available():
            continue
        if spec.key == "diarization":
            diarization_path = resolve_diarization_model_path(base_dir, config)
            installed = diarization_path is not None
            path = diarization_path or resolve_backend_path(base_dir, spec.local_dir)
        else:
            installed = model_exists(base_dir, spec)
            path = resolve_model_path(base_dir, spec)
        models.append({
            "key": spec.key,
            "label": spec.label,
            "repo_id": spec.repo_id,
            "path": path,
            "installed": installed,
            "required": spec.required,
            "gated": spec.gated,
            "requires_token": spec.requires_token,
            "token_available": False,
            "license_name": spec.license_name,
            "license_url": spec.license_url,
            "manual_note": spec.manual_note,
            "install_url": spec.install_url,
            "install_command": spec.install_command,
            "install_options": list(spec.install_options),
            "downloadable": spec.key in {"stt_faster_whisper", *COHERE_REVISIONS},
        })
    models.append(_summary_model_status(base_dir, config, start_ollama=start_ollama))

    required_models = [model for model in models if model["required"]]
    return {
        "ready": all(model["installed"] for model in required_models),
        "models": models,
    }


def get_model_spec(key: str) -> ModelSpec:
    for spec in MODEL_SPECS:
        if spec.key == key:
            return spec
    raise KeyError(f"Unknown model key: {key}")
