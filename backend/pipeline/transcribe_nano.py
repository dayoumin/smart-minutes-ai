"""Local Transcribe 2 Nano inference for bounded chunks of 16 kHz audio."""

import math


def nano_transcriber(model_path: str, language: str):
    import soundfile
    import torch
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

    processor = AutoProcessor.from_pretrained(model_path, local_files_only=True)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        model_path, dtype=torch.float32, local_files_only=True,
    ).eval()
    language = None if language in {"auto", ""} else language

    def transcribe(wav_path: str) -> list[dict]:
        audio, rate = soundfile.read(wav_path, dtype="float32")
        if rate != 16_000 or audio.ndim != 1:
            raise ValueError("Nano requires a 16 kHz mono WAV")
        inputs = processor.apply_transcription_request(audio, language=language).to(model.device, dtype=model.dtype)
        with torch.inference_mode():
            outputs = model.generate(**inputs, return_alignment_logits=True)
            transcripts = processor.decode(outputs.sequences, skip_special_tokens=True)
            if not any(text.strip() for text in transcripts):
                return []
            aligned = processor.align_word_timestamps(
                transcripts, outputs.alignment_logits, inputs["attention_mask"],
                language=language, audio_chunk_index=inputs["audio_chunk_index"],
            )
        segments = nano_segments(aligned[0]["chunks"], len(audio) / rate)
        if not segments:
            raise RuntimeError("Nano에서 대화록의 발화 시각을 확인하지 못했습니다.")
        return segments

    return transcribe


def nano_segments(chunks: list[dict], duration: float) -> list[dict]:
    segments = []
    words = []

    def finish_segment():
        segments.append({"start": words[0]["start"], "end": words[-1]["end"],
                         "text": " ".join(word["word"] for word in words)})
        words.clear()

    for chunk in chunks:
        text = chunk["text"].strip()
        start, end = chunk["timestamp"]
        if not text or start is None or end is None or not (math.isfinite(start) and math.isfinite(end)):
            continue
        start = max(0.0, start)
        end = min(duration, end)
        if end <= start:
            continue
        if words and (start - words[-1]["end"] > 0.6 or end - words[0]["start"] > 12):
            finish_segment()
        words.append({"start": start, "end": end, "word": text})
        if text.endswith((".", "?", "!", "。", "？", "！")):
            finish_segment()
    if words:
        finish_segment()
    return segments
