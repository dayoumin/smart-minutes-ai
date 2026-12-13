import re
from dataclasses import dataclass
from datetime import date


_DATED_TIME = re.compile(
    r"(?<!\d)(?:(?P<year>\d{4})\s*(?:년|[./-])\s*)?"
    r"(?P<month>\d{1,2})\s*(?:월|[./-])\s*(?P<day>\d{1,2})(?!\d)\s*일?\s*"
    r"(?:\([월화수목금토일](?:요일)?\)|[월화수목금토일]요일)?\s*(?:에|의|인|T)?\s*"
    r"(?:(?P<period>오전|오후|아침|새벽|낮|저녁|밤|[ap]\.?m\.?)\s*)?(?P<hour>\d{1,2})"
    r"(?::(?P<colon_minute>\d{2})(?!\d)|\s*시(?:\s*(?:(?P<minute>\d{1,2})\s*분|(?P<half>반)))?)"
    r"(?:\s*(?P<suffix>[ap]\.?m\.?)(?![A-Za-z0-9]))?",
    re.IGNORECASE,
)
_CONFIRMED_AFTER_TIME = re.compile(
    r"\s*(?:으로|로)\s*확정(?:하겠습니다|합니다|했습니다|됐습니다|되었습니다|됩니다)(?=[^\S\r\n]*(?:[.!。]|\r?\n|$))"
)
_SENTENCE_END = re.compile(r"\n|(?<=[.!?。])\s+")
_REOPENED_SCHEDULE = re.compile(r"(?:회의|회기|(?:그|해당|기존)\s*일정).{0,35}(?:취소|변경|연기|보류|미정|확정하지)")
_CONDITIONAL = re.compile(r"만약|조건부|(?:되면|라면|경우에|가능하면|가능할\s*경우|충족\s*시)")
_DENIES_CONFIRMATION = re.compile(r"\s*(?:으로|로|은|는|이|가)?\s*(?:아직\s*)?(?:확정(?:하지|되지)\s*않|미정입|미확정입|취소됐|취소되었)")
_CLAIMS_CONFIRMATION = re.compile(r"\s*(?:으로|로)\s*확정(?:했|합니|됐|되었|됩니|$|[.!。\s])")
_NEXT_MEETING = re.compile(r"(?:다음|차기)\s*.{0,18}(?:회의|회기|대면\s*검토)")
_DAY = re.compile(r"(?<!\d)(?:\d{4}\s*(?:년|[./-])\s*)?([01]?\d)\s*(?:월|[./-])\s*([0-3]?\d)(?!\d)")
_MORNING = {"오전", "아침", "새벽", "am"}


@dataclass(frozen=True)
class _DatedTime:
    month: int
    day: int
    minute_of_day: int
    year: int | None

    @property
    def calendar_day(self) -> tuple[int, int]:
        return self.month, self.day

    def matches(self, other: "_DatedTime") -> bool:
        return (
            self.calendar_day == other.calendar_day
            and self.minute_of_day == other.minute_of_day
            and (self.year is None or other.year is None or self.year == other.year)
        )


def _dated_times(text: str):
    for match in _DATED_TIME.finditer(text):
        hour = int(match["hour"])
        minute = 30 if match["half"] else int(match["minute"] or match["colon_minute"] or 0)
        period = (match["period"] or match["suffix"] or "").lower().replace(".", "")
        if period:
            if not 1 <= hour <= 12:
                continue
            is_midnight = period in {"밤", "저녁"} and hour == 12
            hour = hour % 12 + (0 if period in _MORNING or is_midnight else 12)
        elif not (match["colon_minute"] or hour == 0 or hour > 12):
            continue
        if hour >= 24 or minute >= 60:
            continue
        year = int(match["year"]) if match["year"] else None
        month, day = int(match["month"]), int(match["day"])
        try:
            date(year if year is not None else 2000, month, day)
        except ValueError:
            continue
        yield match, _DatedTime(month, day, hour * 60 + minute, year)


def _confirmation(text, match) -> bool:
    before = _sentence_prefix(text, match.start())
    return not _CONDITIONAL.search(before) and bool(_CONFIRMED_AFTER_TIME.match(text, match.end()))


def _sentence_prefix(text: str, start: int) -> str:
    return _SENTENCE_END.split(text[max(0, start - 160):start])[-1]


class ScheduleEvidence:
    """Check explicit date/time pairs without interpreting relative dates or implied times."""

    def __init__(self, transcript: str, meeting_date: str = ""):
        next_meeting = [s for s in _SENTENCE_END.split(transcript) if _NEXT_MEETING.search(s)]
        self.weekday_only = (any(re.search(r"[월화수목금토일]요일", s) for s in next_meeting)
                             and not any(_DAY.search(s) for s in next_meeting))
        self.days = {(int(m[1]), int(m[2])) for m in _DAY.finditer(transcript)}
        self.has_weekdays = bool(re.search(r"[월화수목금토일]요일", transcript))
        mentions = list(_dated_times(transcript))
        self.times = {time for _, time in mentions}
        self.allowed_times = self.times | {time for _, time in _dated_times(meeting_date)}
        self.source_days = {time.calendar_day for time in self.times}
        self.confirmed = None
        self.confirmation_span = None
        self.prompt = ""
        self.confirmation_prompt = ""
        if not mentions:
            return
        self.prompt = (
            "일정의 날짜·오전/오후·시·분은 대화록의 표현 그대로 옮기세요. "
            "확정된 일정은 결정사항에 포함하고 확인 필요로 돌리지 마세요. "
            "거절·취소·변경된 후보 시각은 확정 일정으로 쓰지 마세요. "
            "다른 요약과 대화록의 시각이 다르면 대화록을 따르세요.\n"
        )
        confirmations = [(match, time) for match, time in mentions if _confirmation(transcript, match)]
        # Proposals do not cancel a later explicit confirmation. Several different
        # confirmations or an explicit reopening leave the required decision unclear.
        if len({time for _, time in confirmations}) == 1:
            match, time = confirmations[-1]
            if not _REOPENED_SCHEDULE.search(transcript, match.end()):
                self.confirmed = time
                confirmation_end = _CONFIRMED_AFTER_TIME.match(transcript, match.end()).end()
                self.confirmation_span = (match.start() - len(_sentence_prefix(transcript, match.start())), confirmation_end)
                self.confirmation_prompt = f"결정사항에 반드시 포함할 확정 시각: {match.group().strip()}\n"

    def has_confirmation(self, source: str) -> bool:
        return self.confirmed is not None and any(
            time.matches(self.confirmed) and _confirmation(source, match) for match, time in _dated_times(source)
        )

    def contradicts(self, *texts: str) -> bool:
        if self.has_weekdays:
            for text in texts:
                for sentence in _SENTENCE_END.split(text):
                    for match in _DAY.finditer(sentence):
                        if self.weekday_only and _NEXT_MEETING.search(sentence):
                            return True
                        if (int(match[1]), int(match[2])) not in self.days and re.search(
                            r"[월화수목금토일]요일|까지|마감|기한", sentence
                        ):
                            return True
        if not self.times:
            return False
        for text in texts:
            for match, time in _dated_times(text):
                before = _sentence_prefix(text, match.start())
                same_schedule = self.confirmed is not None and bool(_NEXT_MEETING.search(before))
                requires_source = same_schedule or time.calendar_day in self.source_days
                if requires_source and not any(time.matches(known) for known in self.allowed_times):
                    return True
                if self.confirmed is None:
                    continue
                if time.matches(self.confirmed) and _DENIES_CONFIRMATION.match(text, match.end()):
                    return True
                if same_schedule and not time.matches(self.confirmed) and _CLAIMS_CONFIRMATION.match(text, match.end()):
                    return True
        return False

    def omits_confirmation(self, *texts: str) -> bool:
        return self.confirmed is not None and not any(
            time.matches(self.confirmed) for text in texts for _, time in _dated_times(text)
        )
