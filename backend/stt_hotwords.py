import functools
import hashlib
import json
import re
import unicodedata
from pathlib import Path

# Mirrors normalizeMeetingKeyTerms in desktop-app/src/meetingKnowledge.ts: JavaScript's \s set,
# then removal of invisible control/format characters (pasted U+200B etc.), then one space.
_JS_WHITESPACE = re.compile("[\t\n\v\f\r    -     　﻿]+")
_REPEATED_SPACES = re.compile(" {2,}")


def _normalize_term(item: str) -> str:
    term = _JS_WHITESPACE.sub(" ", item)
    term = "".join(ch for ch in term if unicodedata.category(ch) not in ("Cc", "Cf"))
    return _REPEATED_SPACES.sub(" ", term).strip(" ")


def normalize_stt_hotwords(value: object) -> list[str]:
    if not isinstance(value, list) or len(value) > 30:
        raise ValueError("주요 용어는 최대 30개까지 적용할 수 있습니다.")
    terms: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise ValueError("주요 용어는 글자로 입력해 주세요.")
        term = _normalize_term(item)
        if len(term) > 40:
            raise ValueError("주요 용어는 한 항목에 40자까지 입력할 수 있습니다.")
        if term and not term.isprintable():
            raise ValueError("주요 용어에 입력할 수 없는 문자가 있습니다. 해당 용어를 다시 입력해 주세요.")
        if term and term not in terms:
            terms.append(term)
    return terms


def stt_hotwords_fingerprint(terms: list[str]) -> str:
    if not terms:
        return ""
    payload = json.dumps(["whisper-hotwords-v1", terms], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def format_stt_hotwords(terms: list[str]) -> str:
    return ", ".join(terms)


# faster-whisper v1.2.1 truncates the hotword prompt at half the 448-token decoder context minus one.
STT_HOTWORD_TOKEN_LIMIT = 223


@functools.lru_cache(maxsize=4)
def _load_tokenizer(tokenizer_file: str):
    from tokenizers import Tokenizer

    return Tokenizer.from_file(tokenizer_file)


def count_stt_hotword_tokens(terms: list[str], model_path: str) -> int:
    tokenizer_file = Path(model_path) / "tokenizer.json"
    if not tokenizer_file.is_file():
        raise ValueError("주요 용어를 적용하려면 음성 인식 모델을 준비해 주세요.")
    tokenizer = _load_tokenizer(str(tokenizer_file))
    return len(tokenizer.encode(" " + format_stt_hotwords(terms), add_special_tokens=False).ids)


def validate_stt_hotword_budget(terms: list[str], model_path: str) -> None:
    # Reject before saving any analysis progress: a longer prompt would be cut off silently.
    tokens = count_stt_hotword_tokens(terms, model_path)
    if tokens > STT_HOTWORD_TOKEN_LIMIT:
        # Say how far over the list is: short Korean terms already pass the limit before the 30-item cap.
        ratio = max(101, (tokens * 100 + STT_HOTWORD_TOKEN_LIMIT - 1) // STT_HOTWORD_TOKEN_LIMIT)
        raise ValueError(
            f"주요 용어가 너무 깁니다. 지금 목록은 음성 인식에 넣을 수 있는 양의 {ratio}%입니다. "
            "용어 수나 길이를 줄여 주세요."
        )
