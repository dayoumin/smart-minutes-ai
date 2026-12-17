"""A4 portrait. HWP reserves the header and footer inside the text insets."""

import re
from typing import Final

WIDTH_MM: Final = 210
HEIGHT_MM: Final = 297
SIDE_MM: Final = 30
TOP_MM: Final = 20
BOTTOM_MM: Final = 15
HEADER_MM: Final = 15
FOOTER_MM: Final = 15
HEADING_BEFORE_PT: Final = 16
HEADING_AFTER_PT: Final = 5
LIST_LEFT_MM: Final = 7
LIST_HANG_MM: Final = 3

# Only join a number and a calendar/clock unit, never a word like 시간 or 일자리.
_DATE_TIME = re.compile(
    r"(?<![\w.])(?:(?P<year>[12][0-9]{3})[ \t]+년|"
    r"(?P<month>0?[1-9]|1[0-2])[ \t]+월|"
    r"(?P<day>0?[1-9]|[12][0-9]|3[01])[ \t]+일|"
    r"(?P<hour>[01]?[0-9]|2[0-4])[ \t]+시)"
    r"(?=(?:부터|까지|으로|로|에|에는|은|는|을|를|의|경|쯤|입니다)?(?:[^\w]|$))"
)
# Standalone 분 can count people. Only join minutes after an explicit clock hour.
_CLOCK_MINUTE = re.compile(
    r"(?<![\w.])((?:[01]?[0-9]|2[0-4])시[ \t]+[0-5]?[0-9])[ \t]+분"
    r"(?=(?:부터|까지|으로|로|에|에는|은|는|을|를|의|경|쯤|입니다)?(?:[^\w]|$))"
)


def display_time(text: object) -> str:
    if not isinstance(text, str):
        return str(text) if text is not None else ""
    text = _DATE_TIME.sub(lambda m: m.group(m.lastgroup) + m[0][-1], text)
    return _CLOCK_MINUTE.sub(r"\g<1>분", text)


def hwp_units(mm: int) -> int:
    return round(mm * 7200 / 25.4)
