"""Argument contract shared by the installed engine and the Windows Shell check."""
from collections.abc import Sequence


WEB_START_OPTION = "--web-start"
WEB_START_URI = "lmo-meeting://start"


def is_web_start_request(arguments: Sequence[str]) -> bool:
    # Windows may canonicalize an authority-only URL to a single trailing slash.
    return (
        len(arguments) == 2
        and arguments[0] == WEB_START_OPTION
        and arguments[1] in (WEB_START_URI, WEB_START_URI + "/")
    )
