import html
from . import export_layout as layout
from .export_layout import hwp_units
import os
from .transcript_review import format_review_notes
import re
import zipfile
from typing import Any

from pipeline.summary_display import get_display_topics
from pipeline.transcript_display import get_transcript_segments
from .export_report import archived_report_notice


XML_NAMESPACES = '''xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app"
        xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"
        xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
        xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core"
        xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head"
        xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf"
        xmlns:dc="http://purl.org/dc/elements/1.1/"
        xmlns:opf="http://www.idpf.org/2007/opf/"
        xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"'''


def _section_settings() -> str:
    return (
        '<hp:secPr textDirection="HORIZONTAL">'
        f'<hp:pagePr landscape="WIDELY" width="{hwp_units(layout.WIDTH_MM)}" '
        f'height="{hwp_units(layout.HEIGHT_MM)}" gutterType="LEFT_ONLY">'
        f'<hp:margin header="{hwp_units(layout.HEADER_MM)}" footer="{hwp_units(layout.FOOTER_MM)}" '
        f'gutter="0" left="{hwp_units(layout.SIDE_MM)}" right="{hwp_units(layout.SIDE_MM)}" '
        f'top="{hwp_units(layout.TOP_MM)}" bottom="{hwp_units(layout.BOTTOM_MM)}"/>'
        '</hp:pagePr></hp:secPr>'
        '<hp:ctrl><hp:colPr type="NEWSPAPER" layout="LEFT" colCount="1" sameSz="1" sameGap="0"/></hp:ctrl>'
    )


def _paragraph_style(index: int, before: int, after: int) -> str:
    left = 2 * hwp_units(layout.LIST_LEFT_MM) if index == 3 else 0
    indent = -2 * hwp_units(layout.LIST_HANG_MM) if index == 3 else 0
    return (
        f'<hh:paraPr id="{index}"><hh:align horizontal="LEFT" vertical="BASELINE"/>'
        f'<hh:breakSetting keepWithNext="{int(index in (1, 2))}"/>'
        f'<hh:margin><hc:intent value="{indent}" unit="HWPUNIT"/><hc:left value="{left}" unit="HWPUNIT"/>'
        f'<hc:right value="0" unit="HWPUNIT"/><hc:prev value="{before}" unit="HWPUNIT"/>'
        f'<hc:next value="{after}" unit="HWPUNIT"/></hh:margin>'
        '<hh:lineSpacing type="PERCENT" value="150" unit="HWPUNIT"/></hh:paraPr>'
    )


class _Heading(str):
    """Mark generated headings without interpreting numbered user text."""


def _paragraph(text: str, *, first: bool = False) -> str:
    escaped = html.escape(text or "")
    settings = _section_settings() if first else ""
    style = 1 if first else 2 if isinstance(text, _Heading) else 0
    para = 3 if not style and text.startswith(("- ", "· ")) else style
    return f'<hp:p paraPrIDRef="{para}"><hp:run charPrIDRef="{style}">{settings}<hp:t xml:space="preserve">{escaped}</hp:t></hp:run></hp:p>'


def _format_time(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        seconds = max(0.0, float(value or 0.0))
    except (TypeError, ValueError):
        return "00:00:00"

    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


def _meeting_report_sections(result: dict, *, include_empty: bool = False) -> list[dict]:
    report = result.get("meeting_report") or {}
    if not isinstance(report, dict):
        report = {}

    sections = []
    for item in report.get("sections") or []:
        if not isinstance(item, dict):
            continue
        raw_title = str(item.get("title") or "").strip()
        content = str(item.get("content") or "").strip()
        if raw_title or content:
            sections.append({"title": raw_title or "보고서", "content": content})

    content = str(report.get("content") or "").strip()
    if not sections and content:
        sections.append({"title": "회의록 보고서", "content": content})
    if not sections and include_empty:
        sections.append({"title": "회의록 보고서", "content": "보고서 내용이 없습니다."})
    return sections


def _meeting_report_text_items(title: str, result: dict, *, include_empty: bool = False) -> list[str]:
    sections = _meeting_report_sections(result, include_empty=include_empty)
    if not sections:
        return []

    lines = [_Heading(title)]
    notice = archived_report_notice(result)
    if notice:
        lines.append(notice)
    template_name = _meeting_report_template_name(result)
    if template_name:
        lines.append(f"보고 양식  {template_name}")
    intro = _meeting_report_intro(result, sections)
    if intro:
        lines.append(_Heading("보고서 개요"))
        lines.extend(_report_text_lines(intro))
    section_prefix = _section_number_prefix(title)
    for index, section in enumerate(sections, start=1):
        lines.append(_Heading(f"{section_prefix}.{index} {section.get('title') or '보고서'}"))
        lines.extend(_report_text_lines(section.get("content") or "내용 없음"))
    return lines


def _normalized_report_text(value: str) -> str:
    return re.sub(r"\s+", "", value or "")


def _meeting_report_intro(result: dict, sections: list[dict]) -> str:
    report = result.get("meeting_report") or {}
    if not isinstance(report, dict):
        return ""

    content = str(report.get("content") or "").strip()
    if not content or not sections:
        return ""

    section_content = "\n".join(str(section.get("content") or "") for section in sections)
    section_with_titles = "\n".join(
        f"{section.get('title') or '보고서'}\n{section.get('content') or ''}"
        for section in sections
    )
    content_key = _normalized_report_text(content)
    if content_key in {
        _normalized_report_text(section_content),
        _normalized_report_text(section_with_titles),
    }:
        return ""
    return content


def _meeting_report_template_name(result: dict) -> str:
    report = result.get("meeting_report") or {}
    if not isinstance(report, dict):
        report = {}
    snapshot = report.get("templateSnapshot") or report.get("template_snapshot") or {}
    if isinstance(snapshot, dict) and str(snapshot.get("name") or "").strip():
        return str(snapshot.get("name") or "").strip()
    if str(report.get("templateName") or report.get("template_name") or "").strip():
        return str(report.get("templateName") or report.get("template_name")).strip()
    report_template = result.get("report_template") or {}
    report_template_id = str(report.get("templateId") or report.get("template_id") or "").strip()
    if isinstance(report_template, dict) and (not report_template_id or str(report_template.get("id") or "").strip() == report_template_id):
        return str(report_template.get("name") or "").strip()
    return ""


def _report_text_lines(text: str) -> list[str]:
    lines: list[str] = []
    for raw_line in layout.display_time(str(text or "")).replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw_line.strip()
        if not line:
            continue
        bullet_match = re.match(r"^[-*•]\s+(.+)$", line)
        if bullet_match:
            lines.append(f"· {bullet_match.group(1).strip()}")
            continue
        numbered_match = re.match(r"^(\d+[.)])\s+(.+)$", line)
        if numbered_match:
            lines.append(f"{numbered_match.group(1)} {numbered_match.group(2).strip()}")
            continue
        lines.append(line)
    return lines or ["내용 없음"]


def _section_number_prefix(title: str) -> str:
    match = re.match(r"^\s*(\d+)", title or "")
    return match.group(1) if match else "1"


def _metadata_lines(result: dict) -> list[str]:
    lines = [
        f"원본 파일　{result.get('source_file', '') or '-'}",
        f"처리 일시　{result.get('created_at', '') or '-'}",
    ]
    if result.get("meeting_purpose"):
        lines.append(f"회의 목적　{result.get('meeting_purpose', '')}")
    return lines


def _report_lines(result: dict) -> list[str]:
    summary = result.get("summary", {}) or {}
    export_scope = result.get("export_scope") or "full"
    title = summary.get("title") or "회의록"
    segments = get_transcript_segments(result)

    lines = [
        title,
        *_metadata_lines(result),
    ]
    if export_scope == "report":
        lines.extend(_meeting_report_text_items("1. 회의록 보고서", result, include_empty=True))
        return lines
    number = 1
    if export_scope != "transcript":
        groups = [
            ("회의 요약", [layout.display_time(summary.get("overview") or "내용 없음")]),
            ("주요 주제", _line_text_items(get_display_topics(summary))),
            ("주제별 내용", _topic_section_text_items(summary.get("topic_sections") or [])),
            ("참석자별 요약 AI 초안", _participant_summary_text_items(summary.get("participant_summaries") or [])),
            ("결정 사항", _line_text_items(summary.get("decisions") or [])),
            ("할 일", _line_text_items(summary.get("actions") or [])),
            ("확인 필요 사항", _line_text_items(summary.get("needs_check") or [])),
        ]
        for label, items in groups:
            if items:
                lines.append(_Heading(f"{number}. {label}"))
                lines.extend(items)
                number += 1
    if export_scope == "full":
        report_lines = _meeting_report_text_items(f"{number}. 회의록 보고서", result)
        if report_lines:
            lines.extend(report_lines)
            number += 1
    if export_scope != "organized":
        lines.append(_Heading(f"{number}. 대화록"))

        if segments:
            for segment in segments:
                start = _format_time(segment.get("start", 0.0))
                end = _format_time(segment.get("end", 0.0))
                speaker = segment.get("speaker_name") or segment.get("speaker") or "Speaker"
                text = segment.get("text", "")
                lines.append(f"[{start}-{end}] {speaker}: {text}")
                lines.extend(format_review_notes(segment))
        else:
            lines.append("대화록 데이터가 없습니다.")

    return lines


def _line_text_items(items: list[str]) -> list[str]:
    return [f"- {layout.display_time(item)}" for item in items]


def _topic_section_text_items(sections: list[dict]) -> list[str]:
    lines = []
    for section in sections:
        lines.append(f"- {layout.display_time(section.get('topic') or '주제')}")
        if section.get("summary"):
            lines.append(f"  {layout.display_time(section['summary'])}")
        for evidence in section.get("evidence", []) or []:
            lines.append(f"  근거: {evidence}")
        for action in section.get("actions", []) or []:
            lines.append(f"  할 일: {layout.display_time(action)}")
    return lines


def _participant_summary_text_items(items: list[dict]) -> list[str]:
    lines = []
    for item in items:
        lines.append(f"- {item.get('participant') or '참석자'}")
        if item.get("summary"):
            lines.append(f"  {layout.display_time(item['summary'])}")
        for point in item.get("key_points", []) or []:
            lines.append(f"  핵심: {layout.display_time(point)}")
        for action in item.get("actions", []) or []:
            lines.append(f"  할 일: {layout.display_time(action)}")
    return lines


def export_hwpx(result: dict, output_path: str) -> str:
    os.makedirs(os.path.dirname(output_path), exist_ok=True)

    lines = _report_lines(result)
    paragraphs = [_paragraph(line, first=index == 0) for index, line in enumerate(lines)]
    title = lines[0] if lines else "회의록"
    escaped_title = html.escape(title, quote=True)
    preview_text = "\n".join(lines).strip() + "\n"

    section_xml = f'''<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
        xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
{''.join(paragraphs)}
</hs:sec>
'''
    version_xml = '''<?xml version="1.0" encoding="UTF-8"?>
<version app="NFIS 스마트 회의시스템" version="1.0"/>
'''
    content_hpf = f'''<?xml version="1.0" encoding="UTF-8"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf/" unique-identifier="uid">
  <opf:metadata>
    <opf:title>{escaped_title}</opf:title>
    <opf:language>ko</opf:language>
    <opf:meta name="creator" content="text">LMO Audio</opf:meta>
  </opf:metadata>
  <opf:manifest>
    <opf:item id="header" href="Contents/header.xml" media-type="application/xml"/>
    <opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/>
    <opf:item id="settings" href="settings.xml" media-type="application/xml"/>
  </opf:manifest>
  <opf:spine>
    <opf:itemref idref="header" linear="yes"/>
    <opf:itemref idref="section0" linear="yes"/>
  </opf:spine>
</opf:package>
'''
    container_xml = '''<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/>
  </rootfiles>
</container>
'''
    header_xml = f'''<?xml version="1.0" encoding="UTF-8"?>
<hh:head {XML_NAMESPACES}
        version="1.31" secCnt="1">
  <hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/>
  <hh:refList>
    <hh:charProperties itemCnt="3">
      <hh:charPr id="0" height="1000" textColor="#000000"><hh:relSz hangul="100" latin="100" hanja="100" japanese="100" other="100" symbol="100" user="100"/></hh:charPr>
      <hh:charPr id="1" height="1800" textColor="#000000"><hh:bold/></hh:charPr>
      <hh:charPr id="2" height="1300" textColor="#000000"><hh:bold/></hh:charPr>
    </hh:charProperties>
    <hh:paraProperties itemCnt="4">
      {_paragraph_style(0, 0, 0)}
      {_paragraph_style(1, 0, 800)}
      {_paragraph_style(2, layout.HEADING_BEFORE_PT * 100, layout.HEADING_AFTER_PT * 100)}
      {_paragraph_style(3, 0, 0)}
    </hh:paraProperties>
  </hh:refList>
  <hh:compatibleDocument targetProgram="HWP201X"/>
  <hh:layoutCompatibility char="0" paragraph="0" section="0" object="0" field="0"/>
</hh:head>
'''
    settings_xml = '''<?xml version="1.0" encoding="UTF-8"?>
<ha:HWPApplicationSetting xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app"
        xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0">
  <ha:CaretPosition listIDRef="0" paraIDRef="0" pos="0"/>
  <config:config-item-set name="PrintInfo">
    <config:config-item name="PrintAutoFootNote" type="boolean">false</config:config-item>
    <config:config-item name="PrintAutoHeadNote" type="boolean">false</config:config-item>
    <config:config-item name="PrintMethod" type="short">0</config:config-item>
    <config:config-item name="ZoomX" type="short">100</config:config-item>
    <config:config-item name="ZoomY" type="short">100</config:config-item>
  </config:config-item-set>
</ha:HWPApplicationSetting>
'''
    manifest_xml = '''<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/hwp+zip"/>
  <manifest:file-entry manifest:full-path="Contents/content.hpf" manifest:media-type="application/hwpml-package+xml"/>
  <manifest:file-entry manifest:full-path="Contents/header.xml" manifest:media-type="application/xml"/>
  <manifest:file-entry manifest:full-path="Contents/section0.xml" manifest:media-type="application/xml"/>
  <manifest:file-entry manifest:full-path="settings.xml" manifest:media-type="application/xml"/>
  <manifest:file-entry manifest:full-path="Preview/PrvText.txt" manifest:media-type="text/plain"/>
</manifest:manifest>
'''

    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("mimetype", "application/hwp+zip", compress_type=zipfile.ZIP_STORED)
        archive.writestr("META-INF/container.xml", container_xml)
        archive.writestr("META-INF/manifest.xml", manifest_xml)
        archive.writestr("version.xml", version_xml)
        archive.writestr("Contents/content.hpf", content_hpf)
        archive.writestr("Contents/header.xml", header_xml)
        archive.writestr("Contents/section0.xml", section_xml)
        archive.writestr("settings.xml", settings_xml)
        archive.writestr("Preview/PrvText.txt", preview_text)

    return output_path
