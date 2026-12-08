def archived_report_notice(result: dict) -> str:
    report = result.get("meeting_report")
    if not isinstance(report, dict):
        return ""
    if not str(report.get("content") or "").strip() and not any(
        isinstance(section, dict) and str(section.get("content") or "").strip()
        for section in report.get("sections") or []
    ):
        return ""

    summary = result.get("summary") or {}
    status = summary.get("generation_status") or {}
    if result.get("export_scope") == "report" and str(summary.get("title") or "").startswith("[보관용] "):
        return ""  # The document title already carries the label for older engines.
    inactive = ("not_started", "generating", "failed", "skipped")
    if result.get("report_archived") is True or status.get("meeting_report") in inactive or status.get("summary") in inactive:
        return "이전 기준으로 생성된 보고서 (보관용)"
    return ""
