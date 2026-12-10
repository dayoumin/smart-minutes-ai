import time
from typing import Callable, Dict, List, Optional, TypedDict


class DiarizationStepProgress(TypedDict):
    completed: int
    total: int


DiarizationProgressCallback = Callable[[str, Optional[DiarizationStepProgress]], None]


def _make_progress_hook(report: DiarizationProgressCallback) -> Callable:
    messages = {
        "segmentation": "참석자 음성 구간 찾는 중",
        "embeddings": "참석자별 음성 특징 계산 중",
    }
    last_step = None
    last_percent = None
    last_reported_at = 0.0

    def hook(step, _artifact, *, completed=None, total=None, **_kwargs):
        nonlocal last_step, last_percent, last_reported_at
        if step not in messages:
            return
        if completed is None or total is None or total <= 0:
            # pyannote calls the hook again without counts after extracting embeddings.
            if step == "embeddings":
                report("같은 참석자의 음성 구간 묶는 중", None)
            return
        done = min(int(total), max(0, int(completed)))
        percent = done * 100 // int(total)
        now = time.monotonic()
        if step == last_step and (percent == last_percent or (done < total and now - last_reported_at < 1)):
            return
        last_step, last_percent, last_reported_at = step, percent, now
        report(messages[step], {"completed": done, "total": int(total)})

    return hook


def diarize_audio(
    wav_path: str,
    diarization_model_path: str,
    min_speakers: Optional[int] = None,
    max_speakers: Optional[int] = None,
    *,
    progress_callback: Optional[DiarizationProgressCallback] = None,
) -> List[Dict]:
    import soundfile as sf
    import torch
    from pyannote.audio import Pipeline

    """
    Run pyannote Community-1 speaker diarization from a local model folder.
    The desktop app is offline-first, so remote Hugging Face fallback is not used here.
    """
    print(f"[Diarization] Loading model from {diarization_model_path}")
    try:
        pipeline = Pipeline.from_pretrained(diarization_model_path)
    except Exception as exc:
        raise RuntimeError(
            "참석자 구분 모델을 로컬에서 불러오지 못했습니다.\n"
            f"모델 경로를 확인하세요: {diarization_model_path}\n"
            "포터블/오프라인 앱은 Hugging Face 원격 모델을 자동으로 불러오지 않습니다.\n"
            f"상세 오류: {exc}"
        ) from exc

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    pipeline.to(device)

    print(f"[Diarization] Processing {wav_path} ...")
    kwargs = {}
    if min_speakers is not None:
        kwargs["min_speakers"] = min_speakers
    if max_speakers is not None:
        kwargs["max_speakers"] = max_speakers
    if progress_callback is not None:
        kwargs["hook"] = _make_progress_hook(progress_callback)

    waveform, sample_rate = sf.read(wav_path, dtype="float32", always_2d=True)
    waveform_tensor = torch.from_numpy(waveform.T)
    diarization = pipeline({"waveform": waveform_tensor, "sample_rate": sample_rate}, **kwargs)

    if hasattr(diarization, "exclusive_speaker_diarization"):
        diarization = diarization.exclusive_speaker_diarization

    results = []
    for turn, _, speaker in diarization.itertracks(yield_label=True):
        results.append({
            "start": turn.start,
            "end": turn.end,
            "speaker": speaker,
        })

    return results
