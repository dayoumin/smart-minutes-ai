import React, { useEffect, useRef, useState } from 'react';
import { Check, Download, Loader2, Save, X } from 'lucide-react';
import { Button, Input, TooltipIconButton } from './components/common';
import { MeetingRecord, MeetingSegment } from './meetingRepository';
import { getDisplayTopics } from './meetingGeneration';
import {
    DownloadFormat,
    DOWNLOAD_FORMAT_CHANGE_EVENT,
    getDownloadFormatPreference,
} from './downloadPreferences';
import { localEngineClient, toLocalEngineApiPath } from './localEngineClient';
import { isTauriRuntime } from './apiBase';
import { toUserFacingError } from './apiError';
import { downloadBlob } from './downloadBlob';
import { formatReviewTime, getTranscriptReviewIssues, reviewReasonLabels } from './transcriptReview';

const extensionByKind: Record<DownloadFormat, string> = {
    hwpx: 'hwpx',
    md: 'md',
    txt: 'txt',
    docx: 'docx',
};
const downloadFormatLabels: Record<DownloadFormat, string> = {
    hwpx: 'HWPX',
    md: 'MD',
    txt: 'TXT',
    docx: 'DOCX',
};

interface MeetingDownloadControlProps {
    meeting: MeetingRecord;
    scope?: 'transcript' | 'organized' | 'report' | 'full';
    presentation?: 'icon' | 'button' | 'icon-with-filename';
    label?: string;
    className?: string;
    onNotice?: (message: string) => void;
    onError?: (message: string) => void;
    onSaved?: (savedPath: string | null) => void;
    onDownloadingChange?: (isDownloading: boolean) => void;
    reportArchived?: boolean;
    beforeDownload?: () => boolean;
    disabled?: boolean;
}

interface SaveCopyResponse {
    saved_path?: string | null;
}

type DownloadScope = NonNullable<MeetingDownloadControlProps['scope']>;

const MAX_DOWNLOAD_STEM_CHARS = 96;

const scopeLabels: Record<DownloadScope, string> = {
    transcript: '대화록',
    organized: '기록 정리',
    report: '보고서',
    full: '전체 회의록',
};

const scopeFileSuffixes: Record<DownloadScope, string> = {
    transcript: '대화록',
    organized: '기록정리',
    report: '보고서',
    full: '전체',
};

const resolveDownloadKind = (preferredKind: DownloadFormat, scope: DownloadScope): DownloadFormat => {
    if (scope === 'transcript') return 'txt';
    if ((scope === 'organized' || scope === 'report') && preferredKind === 'txt') return 'md';
    return preferredKind;
};

const scopedMeetingTitle = (meeting: MeetingRecord, scope: DownloadScope): string => (
    scope === 'full' ? meeting.title : `${meeting.title}_${scopeFileSuffixes[scope]}`
);

const safeFileName = (title: string): string => {
    const safe = title.replace(/[/\\?%*:|"<>]/g, '-').trim().replace(/^[.\-\s]+|[.\-\s]+$/g, '');
    return safe.slice(0, MAX_DOWNLOAD_STEM_CHARS).replace(/[.\-\s]+$/g, '') || 'meeting-minutes';
};

const participantLabel = (value?: string): string => {
    const label = String(value || '').trim();
    const speakerNumber = label.match(/^SPEAKER[_\s-]?(\d+)$/i);
    if (speakerNumber) return `참석자${String(Number(speakerNumber[1]) + 1).padStart(2, '0')}`;
    const legacyKoreanNumber = label.match(/^화자(\d+)$/);
    if (legacyKoreanNumber) {
        const [, digits] = legacyKoreanNumber;
        const parsed = Number(digits);
        const participantNumber = digits.length >= 2 ? parsed + 1 : Math.max(1, parsed);
        return `참석자${String(participantNumber).padStart(2, '0')}`;
    }
    return label || '참석자';
};

const formatSegmentLine = (segment: MeetingSegment): string => {
    const notes = getTranscriptReviewIssues(segment, []).map(issue => `확인 ${formatReviewTime(issue.start)}–${formatReviewTime(issue.end)} · ${reviewReasonLabels[issue.reason]}`);
    return [`${segment.start}-${segment.end} ${participantLabel(segment.displaySpeaker || segment.speaker)}: ${segment.text}`, ...notes].join('\n');
};

const exportParticipantLabel = (meeting: MeetingRecord, speaker: string, fallback?: string): string => (
    meeting.speakerLabels?.[speaker]?.trim()
    || participantLabel(meeting.speakerLabels && speaker ? speaker : fallback || speaker)
);

const transcriptSegmentsForExport = (meeting: MeetingRecord): MeetingSegment[] => (
    meeting.editedDisplaySegments?.length
        ? meeting.editedDisplaySegments
        : meeting.displaySegments?.length
            ? meeting.displaySegments
            : meeting.segments ?? []
).map(segment => ({
    ...segment,
    reviewVersion: 1,
    reviewIssues: getTranscriptReviewIssues(segment, meeting.segments ?? []),
}));

const buildTranscriptText = (meeting: MeetingRecord): string => {
    const lines = [
        meeting.title,
        `일시: ${meeting.date}`,
        `회의 목적: ${meeting.meetingPurpose || '-'}`,
        meeting.sourceFile ? `원본 파일: ${meeting.sourceFile}` : '',
        '',
        '[대화록]',
        ...(transcriptSegmentsForExport(meeting).length
            ? transcriptSegmentsForExport(meeting).map(segment => ({
                ...segment,
                displaySpeaker: exportParticipantLabel(meeting, segment.speaker, segment.displaySpeaker),
            })).map(formatSegmentLine)
            : ['대화록이 없습니다. 다시 분석해 주세요.']),
    ];
    return lines.filter(Boolean).join('\n');
};

const buildOrganizedText = (meeting: MeetingRecord): string => {
    const lines = [
        meeting.title,
        `일시: ${meeting.date}`,
        `회의 목적: ${meeting.meetingPurpose || '-'}`,
        meeting.sourceFile ? `원본 파일: ${meeting.sourceFile}` : '',
        '',
        '[전체 요약]',
        meeting.summary || '정리 내용이 없습니다.',
        '',
    ];

    const displayTopics = getDisplayTopics(meeting.topics, meeting.topicSections);
    if (displayTopics.length) {
        lines.push('[주요 주제]', ...displayTopics.map(topic => `- ${topic}`), '');
    }
    if (meeting.topicSections?.length) {
        lines.push('[주제별 정리]');
        meeting.topicSections.forEach(section => {
            lines.push(`- ${section.topic || '주제'}: ${section.summary || ''}`);
            (section.evidence ?? []).forEach(item => lines.push(`  - 근거: ${item}`));
            (section.actions ?? []).forEach(item => lines.push(`  - 할 일: ${item}`));
        });
        lines.push('');
    }
    const speakerSummaries = meeting.speakerContextSummaries?.length
        ? meeting.speakerContextSummaries.map(item => ({
            name: exportParticipantLabel(meeting, item.speaker, item.display_name),
            summary: item.summary,
            points: item.key_points ?? [],
            actions: item.actions ?? [],
        }))
        : (meeting.participantSummaries ?? []).map(item => ({
            name: exportParticipantLabel(meeting, item.participant, item.participant),
            summary: item.summary,
            points: item.key_points ?? [],
            actions: item.actions ?? [],
        }));
    if (speakerSummaries.length) {
        lines.push('[참석자별 정리]');
        speakerSummaries.forEach(item => {
            lines.push(`- ${item.name}: ${item.summary || ''}`);
            item.points.forEach(point => lines.push(`  - 핵심: ${point}`));
            item.actions.forEach(action => lines.push(`  - 할 일: ${action}`));
        });
        lines.push('');
    }
    if (meeting.decisions?.length) {
        lines.push('[결정사항]', ...meeting.decisions.map(item => `- ${item}`), '');
    }
    if (meeting.actions?.length) {
        lines.push('[할 일]', ...meeting.actions.map(item => `- ${item}`), '');
    }
    if (meeting.needsCheck?.length) {
        lines.push('[확인 필요]', ...meeting.needsCheck.map(item => `- ${item}`), '');
    }

    return lines.filter(Boolean).join('\n');
};

const resolveReportTemplateName = (meeting: MeetingRecord): string => {
    const report = meeting.meetingReport;
    const snapshotName = report?.templateSnapshot?.name?.trim();
    if (snapshotName) return snapshotName;
    const storedName = report?.templateName?.trim();
    if (storedName) return storedName;
    if (!report?.templateId || report.templateId === meeting.reportTemplate?.id) {
        return meeting.reportTemplate?.name?.trim() ?? '';
    }
    return '';
};

const buildReportText = (meeting: MeetingRecord, reportArchived: boolean): string => {
    const report = meeting.meetingReport;
    const sections = report?.sections ?? [];
    const reportTemplateName = resolveReportTemplateName(meeting);
    const lines = [
        meeting.title,
        `일시: ${meeting.date}`,
        `회의 목적: ${meeting.meetingPurpose || '-'}`,
        reportTemplateName ? `보고 양식: ${reportTemplateName}` : '',
        '',
        '[회의록 보고서]',
        reportArchived ? '이전 기준으로 생성된 보고서 (보관용)' : '',
    ];

    if (sections.length) {
        const overview = report?.content?.trim() ?? '';
        const overviewKey = overview.replace(/\s+/g, '');
        const sectionBodyKey = sections.map(section => section.content || '').join('').replace(/\s+/g, '');
        const sectionTitleAndBodyKey = sections.map(section => `${section.title || '보고서'}${section.content || ''}`).join('').replace(/\s+/g, '');
        if (overviewKey && overviewKey !== sectionBodyKey && overviewKey !== sectionTitleAndBodyKey) {
            lines.push('[보고서 개요]', overview);
        }
        sections.forEach(section => {
            lines.push('', `[${section.title || '보고서'}]`, section.content || '');
        });
    } else {
        lines.push(report?.content || '보고서 내용이 없습니다.');
    }

    return lines.filter(Boolean).join('\n');
};

const buildFullText = (meeting: MeetingRecord, reportArchived: boolean): string => [
    buildOrganizedText(meeting),
    meeting.meetingReport?.content || meeting.meetingReport?.sections?.length ? buildReportText(meeting, reportArchived) : '',
    '',
    buildTranscriptText(meeting),
].filter(Boolean).join('\n');

const buildFallbackText = (meeting: MeetingRecord, scope: DownloadScope, reportArchived = false): string => {
    if (scope === 'transcript') return buildTranscriptText(meeting);
    if (scope === 'organized') return buildOrganizedText(meeting);
    if (scope === 'report') return buildReportText(meeting, reportArchived);
    return buildFullText(meeting, reportArchived);
};

const buildExportPayload = (meeting: MeetingRecord, scope: DownloadScope, downloadFilename: string, reportArchived = false) => ({
    ...meeting,
    // Older installed engines still include the document title in their exports.
    title: `${reportArchived && scope === 'report' ? '[보관용] ' : ''}${scopedMeetingTitle(meeting, scope)}`,
    exportScope: scope,
    reportArchived,
    downloadFilename: safeFileName(downloadFilename),
    displaySegments: transcriptSegmentsForExport(meeting),
});

const filenameFromDisposition = (disposition: string | null, fallback: string): string => {
    if (!disposition) return fallback;

    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) return decodeURIComponent(utf8Match[1]);

    const plainMatch = disposition.match(/filename="?([^"]+)"?/i);
    return plainMatch?.[1] ?? fallback;
};

export const MeetingDownloadControl: React.FC<MeetingDownloadControlProps> = ({
    meeting,
    scope = 'full',
    presentation = 'icon',
    label,
    className = '',
    onNotice,
    onError,
    onSaved,
    onDownloadingChange,
    reportArchived = false,
    beforeDownload,
    disabled = false,
}) => {
    const version = scope === 'organized' && meeting.transcriptEditMeta?.aiSummary
        ? (meeting.transcriptEditMeta.summaryEdited ? '사용자작성본_' : 'AI작성본_') : '';
    const defaultDownloadFilename = safeFileName(version + scopedMeetingTitle(meeting, scope));
    const [downloadState, setDownloadState] = useState<'idle' | 'downloading' | 'saved'>('idle');
    const [preferredDownloadKind, setPreferredDownloadKind] = useState<DownloadFormat>(() => getDownloadFormatPreference());
    const [isFileNameEditorOpen, setIsFileNameEditorOpen] = useState(false);
    const [downloadFilename, setDownloadFilename] = useState(() => defaultDownloadFilename);
    const isMountedRef = useRef(true);
    const savedTimerRef = useRef<number | null>(null);
    const pendingDownloadFocusRestoreRef = useRef(false);
    const controlRef = useRef<HTMLDivElement | null>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const fileNameEditorId = `meeting-download-filename-editor-${React.useId()}`;
    const fileNameInputId = `${fileNameEditorId}-input`;
    const isDownloading = downloadState === 'downloading';
    const downloadKind = resolveDownloadKind(preferredDownloadKind, scope);
    const scopeLabel = scopeLabels[scope];
    const buttonLabel = label ?? (scope === 'full' ? '전체 저장' : `${scopeLabel} 저장`);

    useEffect(() => {
        setDownloadFilename(defaultDownloadFilename);
        setIsFileNameEditorOpen(false);
    }, [defaultDownloadFilename, meeting.id]);

    useEffect(() => {
        if (!isFileNameEditorOpen) return;

        const focusFrame = window.requestAnimationFrame(() => {
            const input = popoverRef.current?.querySelector<HTMLInputElement>('input');
            input?.focus();
            input?.select();
        });
        const handlePointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && !controlRef.current?.contains(event.target)) {
                setIsFileNameEditorOpen(false);
            }
        };
        document.addEventListener('pointerdown', handlePointerDown);
        return () => {
            window.cancelAnimationFrame(focusFrame);
            document.removeEventListener('pointerdown', handlePointerDown);
        };
    }, [isFileNameEditorOpen]);

    const restoreTriggerFocus = () => {
        window.requestAnimationFrame(() => {
            if (triggerRef.current?.isConnected) triggerRef.current.focus();
        });
    };

    const closeFileNameEditor = (restoreFocus: boolean) => {
        setIsFileNameEditorOpen(false);
        if (restoreFocus) restoreTriggerFocus();
    };
    useEffect(() => {
        if (downloadState === 'downloading' || !pendingDownloadFocusRestoreRef.current) return;

        pendingDownloadFocusRestoreRef.current = false;
        const focusFrame = window.requestAnimationFrame(() => {
            if (triggerRef.current?.isConnected) triggerRef.current.focus();
        });
        return () => {
            window.cancelAnimationFrame(focusFrame);
        };
    }, [downloadState]);

    const updateDownloading = (nextDownloading: boolean) => {
        if (nextDownloading && savedTimerRef.current) {
            window.clearTimeout(savedTimerRef.current);
            savedTimerRef.current = null;
        }
        if (isMountedRef.current) {
            setDownloadState(nextDownloading ? 'downloading' : 'idle');
        }
        onDownloadingChange?.(nextDownloading);
    };

    const finishDownloading = () => {
        onDownloadingChange?.(false);
        if (isMountedRef.current) {
            setDownloadState(current => current === 'downloading' ? 'idle' : current);
        }
    };

    const markSaved = (savedPath: string | null = null) => {
        onSaved?.(savedPath);
        if (isMountedRef.current) {
            setDownloadState('saved');
            if (savedTimerRef.current) {
                window.clearTimeout(savedTimerRef.current);
            }
            savedTimerRef.current = window.setTimeout(() => {
                savedTimerRef.current = null;
                if (isMountedRef.current) setDownloadState('idle');
            }, 1600);
        }
    };

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            if (savedTimerRef.current) {
                window.clearTimeout(savedTimerRef.current);
            }
            onDownloadingChange?.(false);
        };
    }, [onDownloadingChange]);

    useEffect(() => {
        const syncDownloadPreference = () => setPreferredDownloadKind(getDownloadFormatPreference());
        window.addEventListener(DOWNLOAD_FORMAT_CHANGE_EVENT, syncDownloadPreference);
        window.addEventListener('focus', syncDownloadPreference);
        return () => {
            window.removeEventListener(DOWNLOAD_FORMAT_CHANGE_EVENT, syncDownloadPreference);
            window.removeEventListener('focus', syncDownloadPreference);
        };
    }, []);

    const downloadLocalText = () => {
        downloadBlob(
            buildFallbackText(meeting, scope, reportArchived),
            `${safeFileName(downloadFilename)}.txt`,
            'text/plain;charset=utf-8;',
        );
        markSaved(null);
    };

    const canUseStoredOutputFallback = scope === 'transcript' || (scope === 'full' && !reportArchived);

    const tryDownloadFromUrl = async (url: string, fallbackName: string): Promise<boolean> => {
        try {
            const response = await localEngineClient.download(toLocalEngineApiPath(url));
            if (!response.ok) return false;

            const blob = await response.blob();
            const filename = filenameFromDisposition(response.headers.get('content-disposition'), fallbackName);
            downloadBlob(blob, filename);
            markSaved(null);
            return true;
        } catch {
            return false;
        }
    };

    const trySaveCopyToDownloads = async (): Promise<boolean> => {
        try {
            const response = await localEngineClient.request(`/api/export-record/${downloadKind}/save-copy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(buildExportPayload(meeting, scope, downloadFilename, reportArchived)),
            });
            if (!response.ok) return false;
            const data = await response.json().catch(() => null) as SaveCopyResponse | null;
            markSaved(data?.saved_path ?? null);
            return true;
        } catch {
            return false;
        }
    };

    const handleDownload = async () => {
        if (isDownloading || disabled) return;
        if (beforeDownload && !beforeDownload()) return;

        const shouldRestoreTriggerFocus = isFileNameEditorOpen;
        pendingDownloadFocusRestoreRef.current = shouldRestoreTriggerFocus;
        setIsFileNameEditorOpen(false);

        updateDownloading(true);
        onNotice?.('');
        onError?.('');
        const fallbackName = `${safeFileName(downloadFilename)}.${extensionByKind[downloadKind]}`;

        try {
            if (await trySaveCopyToDownloads()) {
                return;
            }

            const response = await localEngineClient.request(`/api/export-record/${downloadKind}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(buildExportPayload(meeting, scope, downloadFilename, reportArchived)),
            });

            if (response.ok) {
                const blob = await response.blob();
                const filename = filenameFromDisposition(response.headers.get('content-disposition'), fallbackName);
                downloadBlob(blob, filename);
                markSaved(null);
                return;
            }

            // The response body is engine detail (often JSON); the sentence below already says what happened.
            void response.body?.cancel().catch(() => {});
            const outputUrl = meeting.outputFiles?.[downloadKind]
                || (meeting.jobId ? `/api/outputs/${encodeURIComponent(meeting.jobId)}/${downloadKind}` : null);
            if (canUseStoredOutputFallback && outputUrl && await tryDownloadFromUrl(outputUrl, fallbackName)) {
                onError?.(`${downloadKind.toUpperCase()} 파일을 현재 화면 기준으로 새로 만들지 못해 저장된 파일로 다운로드했습니다.`);
                return;
            }

            downloadLocalText();
            onError?.(`${downloadKind.toUpperCase()} 파일을 만들지 못해 TXT로 다운로드했습니다.`);
        } catch (error) {
            const outputUrl = meeting.outputFiles?.[downloadKind]
                || (meeting.jobId ? `/api/outputs/${encodeURIComponent(meeting.jobId)}/${downloadKind}` : null);
            const errorOptions = { desktopApp: isTauriRuntime() };
            if (canUseStoredOutputFallback && outputUrl && await tryDownloadFromUrl(outputUrl, fallbackName)) {
                onError?.(toUserFacingError(error, `${downloadKind.toUpperCase()} 파일을 새로 만들지 못해 저장된 파일로 다운로드했습니다.`, errorOptions));
                return;
            }

            downloadLocalText();
            onError?.(toUserFacingError(error, `${downloadKind.toUpperCase()} 파일을 만들지 못해 TXT로 다운로드했습니다.`, errorOptions));
        } finally {
            finishDownloading();
        }
    };

    const icon = isDownloading
        ? <Loader2 size={18} className="animate-spin" aria-hidden="true" />
        : downloadState === 'saved'
            ? <Check size={18} aria-hidden="true" />
            : <Download size={18} aria-hidden="true" />;
    const formatLabel = downloadFormatLabels[downloadKind];
    const visibleLabel = isDownloading ? '저장 중' : downloadState === 'saved' ? '저장됨' : buttonLabel;
    const fullScopeLabel = scope === 'organized' ? '기록 정리 전체' : scopeLabel;
    const title = isDownloading
        ? `${scopeLabel} 저장 중`
        : downloadState === 'saved'
            ? `${scopeLabel} 저장됨`
            : scope === 'transcript' && presentation === 'icon-with-filename'
                ? `${scopeLabel} ${formatLabel} 저장`
                : `${fullScopeLabel} ${formatLabel} 파일을 다운로드 폴더에 저장`;
    const fileLabel = visibleLabel.startsWith(scopeLabel) ? formatLabel : `${fullScopeLabel} ${formatLabel}`;
    const accessibleName = title.includes(visibleLabel) ? title : `${visibleLabel} · ${fileLabel}`;

    const filenameTriggerProps = {
        ref: triggerRef,
        onClick: () => {
            if (isFileNameEditorOpen) closeFileNameEditor(false);
            else setIsFileNameEditorOpen(true);
        },
        disabled: isDownloading || disabled,
        'aria-label': accessibleName,
        'aria-expanded': isFileNameEditorOpen,
        'aria-haspopup': 'dialog' as const,
        'aria-controls': isFileNameEditorOpen ? fileNameEditorId : undefined,
    };

    return presentation !== 'icon' ? (
        <div ref={controlRef} className="detail-download-control">
            {presentation === 'icon-with-filename' ? (
                <TooltipIconButton {...filenameTriggerProps} icon={icon} tooltip={accessibleName}
                    className="detail-download-button" />
            ) : <button
                {...filenameTriggerProps}
                type="button"
                className={'btn btn-outline detail-download-button ' + className}
                title={title}
            >
                {icon}
                {visibleLabel}
            </button>}
            {isFileNameEditorOpen && (
                <div
                    ref={popoverRef}
                    id={fileNameEditorId}
                    className="detail-download-popover"
                    role="dialog"
                    aria-label={scopeLabel + ' 파일 이름 지정'}
                    onKeyDown={event => {
                        if (event.key === 'Escape') {
                            event.preventDefault();
                            event.stopPropagation();
                            closeFileNameEditor(true);
                        } else if (
                            event.key === 'Enter'
                            && !event.nativeEvent.isComposing
                            && event.nativeEvent.keyCode !== 229
                            && event.target instanceof HTMLInputElement
                            && downloadFilename.trim()
                        ) {
                            event.preventDefault();
                            void handleDownload();
                        }
                    }}
                >
                    <label className="detail-download-filename-label" htmlFor={fileNameInputId}>파일 이름</label>
                    <div className="detail-download-filename-row">
                        <Input
                            id={fileNameInputId}
                            value={downloadFilename}
                            onChange={event => setDownloadFilename(event.target.value)}
                            aria-label="파일 이름"
                        />
                        <span className="detail-download-extension">.{extensionByKind[downloadKind]}</span>
                    </div>
                    <div className="detail-download-popover-actions">
                        <Button variant="outline" onClick={() => closeFileNameEditor(true)}><X size={16} aria-hidden="true" />취소</Button>
                        <Button onClick={() => { void handleDownload(); }} disabled={!downloadFilename.trim()}><Save size={16} aria-hidden="true" />파일 저장</Button>
                    </div>
                </div>
            )}
        </div>
    ) : (
        <div className="flex overflow-hidden rounded-md border border-input bg-background shadow-sm transition-shadow focus-within:ring-2 focus-within:ring-primary/30">
            <button
                type="button"
                className={`inline-flex h-10 w-10 items-center justify-center text-foreground transition-colors hover:bg-muted/50 hover:text-primary disabled:cursor-wait disabled:opacity-60 ${className}`}
                onClick={handleDownload}
                disabled={isDownloading || disabled}
                title={title}
                aria-label={title}
            >
                {icon}
            </button>
        </div>
    );
};
