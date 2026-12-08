import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, CalendarDays, CheckCircle2, ChevronDown, ChevronRight, CircleHelp, Copy, Edit3, FileAudio, ListChecks, Loader2, MoreVertical, Pause, Play, Plus, Save, Search, Square, Tags, Target, Trash2, Users, X } from 'lucide-react';
import type { LeaveGuard } from './appView';
import { Button, IconButton, Input, StatusBanner, ProgressBar, AppToast, AppToastMessage, AppToastTone, getAppToastHost, useAppDialog } from './components/common';
import { getAllMeetings, getMeetingById, MeetingRecord, MeetingSegment, MeetingSpeakerContextSummary, MeetingTopicSection, modifyMeeting } from './meetingRepository';
import { isTauriRuntime, openSavedFileLocation } from './apiBase';
import { localEngineClient } from './localEngineClient';
import { requestMeetingOutputMutation } from './meetingOutputMutation';
import { useLocalEngineConnection } from './LocalEngineConnectionContext';
import { useMeetingAudioPlayback } from './useMeetingAudioPlayback';
import { readWithDesktopStartupRecovery } from './desktopStartupRead';
import {
    parseApiErrorBody,
    readApiErrorInfo as getGenerationErrorInfo,
    readApiErrorMessage as getGenerationErrorMessage,
    toUserFacingError,
} from './apiError';
import { MeetingDownloadControl } from './MeetingDownloadControl';
import { formatAnalysisDuration } from './analysisTimeEstimate';
import { MeetingScrollToTop } from './MeetingScrollToTop';
import { MeetingParticipants } from './MeetingParticipants';
import { KeyTermsDialog } from './KeyTermsDialog';
import { TranscriptReviewBadges } from './TranscriptReviewBadges';
import { DELETION_PENDING_NEXT_STEP, useDeletionPendingRecordIds } from './useDeletionPendingRecordIds';
import { getTranscriptReviewIssues, isUnassignedSpeaker, normalizeReviewIssues } from './transcriptReview';
import {
    canGenerateSpeakerContext as canGenerateSpeakerContextFromState,
    getDisplayTopics,
    getMeetingReportGenerationStatus,
    getSpeakerGenerationStatus,
    getSummaryGenerationStatus,
    getTopicGenerationStatus,
    normalizeGenerationStatus,
    hasOrganizedMeetingContent,
} from './meetingGeneration';
import { getTopicGenerationUiState, TopicGenerationIntent } from './topicGenerationUi';
import {
    deleteContextTemplate,
    deleteReportTemplate,
    DEFAULT_REPORT_TEMPLATE_ID,
    getContextTemplateById,
    getTermGlossariesByIds,
    keepMeetingKeyTermsGlossary,
    buildMeetingKeyTermsGlossaries,
    getMeetingKeyTerms,
    MEETING_KEY_TERMS_GLOSSARY_ID,
    getReportTemplateById,
    listContextTemplates,
    listReportTemplates,
    MAX_CUSTOM_CONTEXT_TEMPLATES,
    MAX_CUSTOM_REPORT_TEMPLATES,
    ContextTemplate,
    ReportTemplate,
    saveContextTemplate,
    saveReportTemplate,
} from './meetingKnowledge';

export type MeetingDetailTab = 'summary' | 'script' | 'report';

export interface MeetingDetailOpenRequest {
    meetingId: string;
    detailTab: MeetingDetailTab;
    focusHeading?: boolean;
}

interface MeetingHistoryProps {
    analysisMeeting?: MeetingRecord | null;
    analysisRunning?: boolean;
    /** The writer's failure card (with its next step) is shown above this meeting. */
    analysisFailed?: boolean;
    analysisStatusRef?: React.Ref<HTMLDivElement>;
    /** Slot at the end of the toast stack where the hidden writer places its toasts during the analysis view. */
    analysisToastRef?: React.Ref<HTMLDivElement>;
    /** App keeps this surface mounted but hidden on other screens; its toasts live in the shared stack and must hide with it. */
    surfaceHidden?: boolean;
    selectedMeetingId?: string | null;
    detailOpenRequest?: MeetingDetailOpenRequest | null;
    onCreateMeeting?: () => void;
    newMeetingBlocked?: boolean;
    newMeetingBlockedReason?: string;
    onSelectMeetingId?: (id: string | null) => void;
    onRegisterLeaveGuard?: (guard: LeaveGuard | null) => void;
    onOpenSettings?: () => void;
}

type OrganizeTab = 'summary' | 'topics' | 'speakers';
// Keep engine codes available when deciding which generation state to persist.
class GenerationResponseError extends Error {
    readonly code?: string;
    constructor(message: string, code?: string) {
        super(message);
        this.code = code;
    }
}
const readGenerationResponseError = async (response: Response, fallback: string): Promise<GenerationResponseError> => {
    const info = await getGenerationErrorInfo(response, fallback);
    return new GenerationResponseError(info.message, info.code ?? info.detail);
};
const isGenerationPreparation = (error: unknown): boolean => error instanceof GenerationResponseError && error.code === 'runtime_preparing';
const ORGANIZE_PREPARATION_NOTE = '요약 프로그램이 아직 준비되지 않았습니다. 잠시 후 정리를 다시 눌러 주세요.';
const MODEL_STATUS_PENDING_NOTE = '요약 준비 상태를 확인하고 있습니다.';

const REPORT_PREPARATION_NOTE = '요약 프로그램이 아직 준비되지 않았습니다. 잠시 후 생성을 다시 눌러 주세요.';

type GenerationKind = 'diarization' | 'summary' | 'topicSections' | 'speakerContextSummaries' | 'meetingReport';
type DiarizationStopAction = 'cancel' | 'defer';
type TemplateDeleteTarget = {
    kind: 'context';
    id: string;
    name: string;
    template: ContextTemplate;
    meetingId: string;
    transcriptEditMeta: MeetingRecord['transcriptEditMeta'];
} | {
    kind: 'report';
    id: string;
    name: string;
    template: ReportTemplate;
    meetingId: string;
} | null;

const getCurrentTimeMs = (): number => Date.now();
const sourceFileDescription = (meeting: MeetingRecord): string => {
    const extension = meeting.sourceFile?.match(/\.([a-z0-9]+)$/i)?.[1].toUpperCase();
    const metadata = meeting.sourceFileMetadata;
    const parts = [metadata?.kind === 'video' ? '영상' : metadata?.kind === 'audio' ? '음성' : null, extension];
    if (metadata && Number.isFinite(metadata.sizeBytes) && metadata.sizeBytes >= 0) {
        const bytes = metadata.sizeBytes;
        parts.push(bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024).toFixed(1)} KB`);
    }
    if (metadata?.durationSeconds && Number.isFinite(metadata.durationSeconds)) parts.push(formatAnalysisDuration(metadata.durationSeconds * 1000));
    return parts.filter(Boolean).join(' · ') || '파일 정보 없음';
};
// After a refused generation request whose reason we cannot name. A known model or summary-program cause has its
// own sentence and 모델 준비, so this one does not guess at models.
const ORGANIZE_RETRY_STEP = '잠시 뒤 다시 정리해 주세요.';

interface SpeakerContributionStats {
    turnCount: number;
    charCount: number;
    sharePercent: number;
}

interface TopicGenerationRequestIntent {
    meetingId: string;
    intent: TopicGenerationIntent;
}

interface SavedFileToast {
    id: number;
    path: string | null;
}

type TemplateUndoTarget = {
    kind: 'context';
    template: ContextTemplate;
    meetingId: string;
    transcriptEditMeta: MeetingRecord['transcriptEditMeta'];
    recordAfterDeleteUpdatedAt: MeetingRecord['updatedAt'];
} | {
    kind: 'report';
    template: ReportTemplate;
    meetingId: string;
};

type TemplateUndoToast = TemplateUndoTarget & {
    id: number;
    status: 'undo' | 'restoring' | 'failed';
    templateSaved?: boolean;
};

interface ModelsStatusResponse {
    summary_ready?: boolean;
    summary_reason?: string;
    summary_message?: string;
    ollama_connection?: {
        status?: string;
        can_auto_start?: boolean;
        managed_runtime_available?: boolean;
    };
}

interface GenerateSummaryResponse {
    summary?: string;
    topics?: string[];
    actions?: string[];
    decisions?: string[];
    needs_check?: string[];
    needsCheck?: string[];
    topic_sections?: MeetingTopicSection[];
    topicSections?: MeetingTopicSection[];
    speaker_context_summaries?: MeetingSpeakerContextSummary[];
    speakerContextSummaries?: MeetingSpeakerContextSummary[];
    participant_summaries?: MeetingRecord['participantSummaries'];
    participantSummaries?: MeetingRecord['participantSummaries'];
    generation_status?: MeetingRecord['generationStatus'];
    generationStatus?: MeetingRecord['generationStatus'];
    outputs?: MeetingRecord['outputFiles'];
    export_error?: string | null;
}

interface GenerateTopicSectionsResponse {
    topics?: string[];
    topic_section?: MeetingTopicSection;
    topicSection?: MeetingTopicSection;
    topic_sections?: MeetingTopicSection[];
    topicSections?: MeetingTopicSection[];
    speaker_context_summaries?: MeetingSpeakerContextSummary[];
    speakerContextSummaries?: MeetingSpeakerContextSummary[];
    participant_summaries?: MeetingRecord['participantSummaries'];
    participantSummaries?: MeetingRecord['participantSummaries'];
    generation_status?: MeetingRecord['generationStatus'];
    generationStatus?: MeetingRecord['generationStatus'];
    outputs?: MeetingRecord['outputFiles'];
    export_error?: string | null;
}

interface GenerateSpeakerContextResponse {
    speaker_context_summaries?: MeetingSpeakerContextSummary[];
    speakerContextSummaries?: MeetingSpeakerContextSummary[];
    participant_summaries?: MeetingRecord['participantSummaries'];
    participantSummaries?: MeetingRecord['participantSummaries'];
    generation_status?: MeetingRecord['generationStatus'];
    generationStatus?: MeetingRecord['generationStatus'];
    outputs?: MeetingRecord['outputFiles'];
    export_error?: string | null;
}

interface GenerateReportResponse {
    meeting_report?: MeetingRecord['meetingReport'];
    meetingReport?: MeetingRecord['meetingReport'];
    generation_status?: MeetingRecord['generationStatus'];
    generationStatus?: MeetingRecord['generationStatus'];
    outputs?: MeetingRecord['outputFiles'];
    export_error?: string | null;
}

interface GenerateDiarizationResponse {
    segments?: MeetingSegment[];
    display_segments?: MeetingSegment[];
    displaySegments?: MeetingSegment[];
    diarization_applied?: boolean;
    diarizationApplied?: boolean;
    diarization_requested?: boolean;
    diarizationRequested?: boolean;
    diarization_skipped?: boolean;
    diarizationSkipped?: boolean;
    diarization_deferred?: boolean;
    diarizationDeferred?: boolean;
    generation_status?: MeetingRecord['generationStatus'];
    generationStatus?: MeetingRecord['generationStatus'];
    speaker_context_summaries?: MeetingSpeakerContextSummary[];
    speakerContextSummaries?: MeetingSpeakerContextSummary[];
    participant_summaries?: MeetingRecord['participantSummaries'];
    participantSummaries?: MeetingRecord['participantSummaries'];
    outputs?: MeetingRecord['outputFiles'];
    export_error?: string | null;
}

interface GenerationProgressResponse {
    active?: boolean;
    progress?: number;
    message?: string;
    status?: 'idle' | 'processing' | 'completed' | 'failed' | string;
    action?: DiarizationStopAction;
    started_at?: string;
    updated_at?: string;
    eta_seconds?: number | null;
    etaSeconds?: number | null;
}

interface StopDiarizationResponse {
    accepted?: boolean;
    active?: boolean;
    running?: boolean;
    status?: string;
    action?: DiarizationStopAction;
    message?: string;
}

interface SyncOutputRecordResponse {
    outputs?: MeetingRecord['outputFiles'];
    export_error?: string | null;
}

const inputChangedCodes = new Set(['summary_input_changed', 'topic_input_changed', 'speaker_input_changed', 'report_input_changed']);
const isGenerationInputChanged = (error: unknown): boolean => {
    if (error instanceof GenerationResponseError && error.code && inputChangedCodes.has(error.code)) return true;
    // Older engines can return the user-facing message without a code.
    return error instanceof Error && (
        error.message.includes('이번 결과는 저장하지 않았습니다')
        || error.message.includes('이번 정리는 저장하지 않았습니다')
        || error.message.includes('주제별 정리를 저장하지 않았습니다')
        || error.message.includes('참석자별 정리를 저장하지 않았습니다')
        || error.message.includes('이번 보고서는 저장하지 않았습니다')
    );
};

const isGuidanceNeedsCheckItem = (message: string): boolean => (
    message.includes('정리는 회의 기록에서 별도로 실행')
    || message.includes('필요한 정리를 선택해서 실행')
);

const defaultParticipantLabel = (value: string): string => {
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

const toParticipantCopy = (value: string): string => value
    .replaceAll('발화자 구분', '참석자 구분')
    .replaceAll('화자 분리', '참석자 구분')
    .replaceAll('화자 구분', '참석자 구분')
    .replaceAll('화자별', '참석자별')
    .replaceAll('화자 라벨', '자동 참석자 라벨')
    .replaceAll('발화자', '참석자')
    .replaceAll('발언자', '참석자')
    .replace(/화자\d+/g, match => defaultParticipantLabel(match))
    .replaceAll('회의 기록에서', '기록 정리에서');

const getFallbackDiarizationProgressPercent = (elapsedMs: number): number => {
    if (elapsedMs <= 0) return 3;
    const elapsedMinutes = elapsedMs / 60_000;
    const easedProgress = 1 - Math.exp(-elapsedMinutes / 3);
    return Math.min(92, Math.max(3, Math.round(8 + easedProgress * 84)));
};

const getDisplayedDiarizationProgressPercent = (
    reportedProgress: number | null,
    elapsedMs: number,
): number => {
    const fallbackProgress = getFallbackDiarizationProgressPercent(elapsedMs);
    if (typeof reportedProgress !== 'number' || reportedProgress <= 0) {
        return fallbackProgress;
    }
    if (reportedProgress <= 30) {
        return Math.max(reportedProgress, Math.min(68, fallbackProgress));
    }
    return reportedProgress;
};

const formatDiarizationRemainingEstimate = (
    elapsedMs: number,
    progressPercent: number,
    status?: string,
    backendEtaSeconds?: number | null,
    backendUpdatedAtMs?: number | null,
    nowMs: number = getCurrentTimeMs(),
): string => {
    if (status === 'stopping') return '중지 중';
    if (progressPercent >= 99) return '곧 완료';
    if (typeof backendEtaSeconds === 'number' && backendEtaSeconds >= 0) {
        const elapsedSinceBackendUpdateMs = backendUpdatedAtMs
            ? Math.max(0, nowMs - backendUpdatedAtMs)
            : 0;
        const remainingMs = Math.max(0, (backendEtaSeconds * 1000) - elapsedSinceBackendUpdateMs);
        if (remainingMs < 15_000) return progressPercent >= 70 ? '곧 완료' : '계산 중';
        return `약 ${formatAnalysisDuration(remainingMs)}`;
    }
    if (elapsedMs < 5_000 || progressPercent < 10) return '측정 중';

    const estimatedTotalMs = elapsedMs / (Math.max(1, progressPercent) / 100);
    const remainingMs = Math.max(0, estimatedTotalMs - elapsedMs);
    if (remainingMs < 15_000) return progressPercent >= 70 ? '곧 완료' : '계산 중';
    return `약 ${formatAnalysisDuration(remainingMs)}`;
};

const formatDiarizationProgressMessage = (message: string): string => {
    const normalized = toParticipantCopy(message.trim());
    const statusMap: Record<string, string> = {
        '준비 중': '참석자 구분 준비 중',
        diarization_resource_limit: '음성 파일이 너무 길거나 커서 참석자 구분을 실행하지 않았습니다.',
        diarization_model_not_ready: '참석자 구분 모델이 준비되지 않았습니다.',
        audio_required_for_diarization: '참석자 구분에 필요한 원본 음성을 찾지 못했습니다.',
        diarization_runtime_error: '참석자 구분 실행 중 오류가 발생했습니다.',
    };
    return statusMap[normalized] || normalized || '참석자 구분 중';
};

const parseGenerationStartedAt = (value?: string): number | null => {
    if (!value) return null;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
};

const speakerToneCount = 6;

interface GenerationRequestError extends Error {
    detail?: string;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const highlightSearchText = (text: string, query: string): React.ReactNode => {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) return text;

    const queryPattern = new RegExp(`(${escapeRegExp(trimmedQuery)})`, 'gi');
    const lowerQuery = trimmedQuery.toLowerCase();
    return text.split(queryPattern).map((part, index) => (
        part.toLowerCase() === lowerQuery
            ? <mark key={`${part}-${index}`} className="search-highlight">{part}</mark>
            : part
    ));
};

interface InlineStateNoteProps {
    children: React.ReactNode;
    className?: string;
}

const InlineStateNote = ({ children, className = '' }: InlineStateNoteProps) => (
    <div className={`detail-inline-note ${className}`}>{children}</div>
);

interface DetailHelpButtonProps {
    title: string;
    ariaLabel: string;
}

const DetailHelpButton = ({ title, ariaLabel }: DetailHelpButtonProps) => (
    <span
        className="detail-help-button"
        title={title}
        aria-label={`${ariaLabel}: ${title}`}
        role="img"
    >
        <CircleHelp size={16} />
    </span>
);

interface DetailTabButtonProps {
    active: boolean;
    disabled?: boolean;
    id?: string;
    panelId?: string;
    title?: string;
    onClick: () => void;
    onKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
    children: React.ReactNode;
}

const DetailTabButton = ({ active, disabled = false, id, panelId, title, onClick, onKeyDown, children }: DetailTabButtonProps) => (
    <button
        id={id}
        type="button"
        role="tab"
        aria-selected={active}
        aria-controls={panelId}
        aria-disabled={disabled || undefined}
        tabIndex={active && !disabled ? 0 : -1}
        className={`tab-button ${active ? 'tab-button-active' : ''}`}
        disabled={disabled}
        onClick={onClick}
        onKeyDown={onKeyDown}
        title={title}
    >
        {children}
    </button>
);

interface KeyboardTabTarget<T extends string> {
    value: T;
    id: string;
    disabled?: boolean;
    select: () => void;
}

const MODAL_FOCUSABLE_SELECTOR = [
    'a[href]',
    'button:not([disabled])',
    'textarea:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
].join(',');

const getFocusableModalElements = (container: HTMLElement | null): HTMLElement[] => {
    if (!container) return [];
    return Array.from(container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR))
        .filter(element => !element.getAttribute('aria-hidden') && element.tabIndex >= 0);
};

const getMenuItems = (container: HTMLElement | null): HTMLElement[] => {
    if (!container) return [];
    return Array.from(container.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .filter(element => !element.hasAttribute('disabled') && element.getAttribute('aria-disabled') !== 'true');
};

const handleKeyboardTabNavigation = <T extends string>(
    event: React.KeyboardEvent<HTMLButtonElement>,
    tabs: KeyboardTabTarget<T>[],
    activeValue: T,
) => {
    const key = event.key;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
    const enabledTabs = tabs.filter(tab => !tab.disabled);
    if (!enabledTabs.length) return;

    event.preventDefault();
    const currentIndex = Math.max(0, enabledTabs.findIndex(tab => tab.value === activeValue));
    const nextIndex = key === 'Home'
        ? 0
        : key === 'End'
            ? enabledTabs.length - 1
            : key === 'ArrowLeft'
                ? (currentIndex - 1 + enabledTabs.length) % enabledTabs.length
                : (currentIndex + 1) % enabledTabs.length;
    const nextTab = enabledTabs[nextIndex];
    nextTab.select();
    window.setTimeout(() => document.getElementById(nextTab.id)?.focus(), 0);
};

interface OrganizeRunButtonProps {
    ariaLabel: string;
    title: string;
    disabled: boolean;
    icon: React.ReactNode;
    label: string;
    className?: string;
    variant?: 'primary' | 'outline';
    onClick: () => void | Promise<void>;
}

const OrganizeRunButton = ({
    ariaLabel,
    title,
    disabled,
    icon,
    label,
    className = '',
    variant = 'primary',
    onClick,
}: OrganizeRunButtonProps) => (
    <Button
        variant={variant}
        // Fixed minimum width: 정리 → 정리 중 → 다시 정리 must not push the controls beside it.
        className={`detail-action-button min-w-[6.5rem] ${variant === 'primary' ? 'detail-action-button-primary' : ''} ${className}`}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => { void onClick(); }}
        title={title}
    >
        {icon}
        {label}
    </Button>
);

/** Where a failed action is reported: beside the work that failed, never as a banner that pushes the page. */
type DetailErrorPlace = 'meeting' | 'script' | 'summary' | 'report';

interface DetailError {
    place: DetailErrorPlace;
    message: string;
    /** warning: a retryable preparation wait, or saved work with an incomplete follow-up. */
    reason?: 'runtime_preparing';
    tone: 'error' | 'warning';
}

interface DetailStatus {
    tone: 'neutral' | 'warning' | 'error';
    text: string;
    /** Start time of the work in progress; the elapsed time is shown but not announced. */
    startedAt?: number | null;
}

/** Counts up on its own, so a running generation does not re-render the whole meeting detail every second. */
const ElapsedSince = ({ startedAt }: { startedAt: number }) => {
    const [now, setNow] = useState(getCurrentTimeMs);
    useEffect(() => {
        const timerId = window.setInterval(() => setNow(getCurrentTimeMs()), 1000);
        return () => window.clearInterval(timerId);
    }, []);
    return <span aria-hidden="true">{` · ${formatAnalysisDuration(Math.max(0, now - startedAt))}`}</span>;
};

/** One status line in a tab. With `reserve`, it keeps its height while empty so starting or finishing work never moves the body. */
const DetailStatusLine = ({ status, action, reserve = true }: { status: DetailStatus | null; action?: React.ReactNode; reserve?: boolean }) => {
    if (!status && !reserve) return null;
    // A reserved line is mounted before its text arrives, so a polite live region is announced. A line that appears
    // with its text needs a role that is announced on insertion.
    const insertedRole = status?.tone === 'error' ? 'alert' : 'status';
    return (
        <div
            className={`detail-report-status detail-report-status-${status?.tone ?? 'neutral'}`}
            role={reserve ? undefined : insertedRole}
            aria-live={reserve ? 'polite' : undefined}
        >
            {status && (
                <>
                    <span>{status.text}</span>
                    {status.startedAt ? <ElapsedSince startedAt={status.startedAt} /> : null}
                    {action}
                </>
            )}
        </div>
    );
};

interface SpeakerLabelPanelProps {
    panelRef: React.RefObject<HTMLDivElement | null>;
    speakers: string[];
    drafts: Record<string, string>;
    hasChanges: boolean;
    getTone: (speaker: string, index: number) => string;
    getName: (speaker: string) => string;
    onChange: (speaker: string, value: string) => void;
    onSave: () => void | Promise<void>;
    onClear: (speaker: string) => void;
}

const SpeakerLabelPanel = ({
    panelRef,
    speakers,
    drafts,
    hasChanges,
    getTone,
    getName,
    onChange,
    onSave,
    onClear,
}: SpeakerLabelPanelProps) => (
    <div ref={panelRef} className="speaker-label-panel">
        {hasChanges && (
            <div className="speaker-label-panel-header">
                <span className="font-medium text-foreground">저장되지 않은 변경</span>
            </div>
        )}
        {speakers.map((speaker, index) => {
            const speakerDraft = drafts[speaker] ?? '';
            const hasSpeakerLabelInput = Boolean(speakerDraft.trim());
            const speakerName = getName(speaker);
            return (
                <label key={speaker} className="speaker-label-field">
                    <span className="speaker-label-field-title">
                        <span className={`speaker-dot ${getTone(speaker, index)}`} />
                        {speakerName}
                    </span>
                    <div className="relative">
                        <Input
                            value={speakerDraft}
                            aria-label={`${speakerName} 이름`}
                            className={hasSpeakerLabelInput ? 'speaker-label-input' : ''}
                            onChange={event => onChange(speaker, event.target.value)}
                            onKeyDown={event => {
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    void onSave();
                                }
                            }}
                        />
                        {hasSpeakerLabelInput && (
                            <div className="absolute inset-y-1 right-1 flex items-center gap-1">
                                <button
                                    type="button"
                                    className="speaker-label-input-action"
                                    title="참석자 이름 저장"
                                    aria-label={`${speakerName} 참석자 이름 저장`}
                                    onClick={() => { void onSave(); }}
                                    disabled={!hasChanges}
                                >
                                    ↵
                                </button>
                                <button
                                    type="button"
                                    className="speaker-label-input-action"
                                    title="입력 지우기"
                                    aria-label={`${speakerName} 이름 입력 지우기`}
                                    onClick={() => onClear(speaker)}
                                >
                                    <X size={14} />
                                </button>
                            </div>
                        )}
                    </div>
                </label>
            );
        })}
    </div>
);

const getSpeakerTone = (speaker: string, index: number): string => {
    const match = speaker.match(/(\d+)/);
    const speakerIndex = match
        ? Number.parseInt(match[1], 10)
        : speaker.trim()
            ? Array.from(speaker).reduce((sum, char) => sum + char.charCodeAt(0), 0)
            : index;
    return `speaker-tone-${speakerIndex % speakerToneCount}`;
};

const getSegmentSpeakerTone = (segment: MeetingSegment, index: number): string => (
    getSpeakerTone(segment.displaySpeaker || segment.speaker || '', index)
);

const mergeSegmentReviewFlags = (target: MeetingSegment, source: MeetingSegment): void => {
    if (target.reviewVersion === 1 && source.reviewVersion === 1) {
        target.reviewIssues = normalizeReviewIssues([...(target.reviewIssues ?? []), ...(source.reviewIssues ?? [])]);
    } else {
        delete target.reviewVersion;
        delete target.reviewIssues;
    }
    target.speakerNeedsReview = Boolean(target.speakerNeedsReview || source.speakerNeedsReview || source.speaker_needs_review);
    target.speaker_needs_review = Boolean(target.speaker_needs_review || source.speaker_needs_review || source.speakerNeedsReview);
    target.speakerSplitCoverageGap = Boolean(target.speakerSplitCoverageGap || source.speakerSplitCoverageGap || source.speaker_split_coverage_gap);
    target.speaker_split_coverage_gap = Boolean(target.speaker_split_coverage_gap || source.speaker_split_coverage_gap || source.speakerSplitCoverageGap);
    target.speakerSplitCoverageOverlap = Boolean(target.speakerSplitCoverageOverlap || source.speakerSplitCoverageOverlap || source.speaker_split_coverage_overlap);
    target.speaker_split_coverage_overlap = Boolean(target.speaker_split_coverage_overlap || source.speaker_split_coverage_overlap || source.speakerSplitCoverageOverlap);
    target.shortSpeakerOverlap = Boolean(target.shortSpeakerOverlap || source.shortSpeakerOverlap || source.short_speaker_overlap);
    target.short_speaker_overlap = Boolean(target.short_speaker_overlap || source.short_speaker_overlap || source.shortSpeakerOverlap);
    target.mixedSpeakerSplit = Boolean(target.mixedSpeakerSplit || source.mixedSpeakerSplit || source.mixed_speaker_split);
    target.mixed_speaker_split = Boolean(target.mixed_speaker_split || source.mixed_speaker_split || source.mixedSpeakerSplit);
};

const looksLikeKoreanMisrecognition = (text: string): boolean => {
    const compact = text.replace(/\s/g, '');
    if (compact.length < 20) return false;

    const hangulCount = (compact.match(/[\uac00-\ud7a3]/g) || []).length;
    const latinCount = (compact.match(/[A-Za-z]/g) || []).length;
    return latinCount > hangulCount * 2 && latinCount > 24;
};

const timestampToSeconds = (timestamp: string): number | null => {
    const parts = timestamp.split(':').map(part => Number.parseInt(part, 10));
    if (parts.some(Number.isNaN)) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return null;
};

const looksSentenceComplete = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (/[.!?。！？…]$/.test(trimmed)) return true;
    return /(다|요|죠|니다|습니다|습니까|까요|거든요|겁니다|됩니다|합니다|했습니다|해요|예요|이에요|네요|군요|잖아요)$/.test(trimmed);
};

const looksIncompleteSentenceEnd = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return true;
    if (looksSentenceComplete(trimmed)) return false;
    return /(은|는|이|가|을|를|에|에서|에게|께|으로|로|와|과|하고|랑|이나|거나|까지|부터|보다|처럼|만|도|의|좀|그런|어떤|왜냐면|때문에|위해서|하면서|하면|보니까|하는지를|하는지|가지고|들고)$/.test(trimmed);
};

const mergeDisplaySegments = (segments: MeetingSegment[]): MeetingSegment[] => {
    const targetMinimumSeconds = 25;
    const softMaximumSeconds = 60;
    const hardMaximumLength = 700;
    const merged: MeetingSegment[] = [];

    for (const segment of segments) {
        const previous = merged[merged.length - 1];
        const previousStart = previous ? timestampToSeconds(previous.start) : null;
        const previousEnd = previous ? timestampToSeconds(previous.end) : null;
        const currentStart = timestampToSeconds(segment.start);
        const currentEnd = timestampToSeconds(segment.end);
        const gapSeconds = previousEnd !== null && currentStart !== null ? currentStart - previousEnd : Number.POSITIVE_INFINITY;
        const combinedDurationSeconds = previousStart !== null && currentEnd !== null ? currentEnd - previousStart : Number.POSITIVE_INFINITY;
        const combinedText = previous ? `${previous.text} ${segment.text}`.trim() : segment.text;
        const previousDurationSeconds = previousStart !== null && previousEnd !== null ? previousEnd - previousStart : Number.POSITIVE_INFINITY;
        const previousNeedsContinuation = previous ? !looksSentenceComplete(previous.text) || looksIncompleteSentenceEnd(previous.text) : false;
        const currentIsShortTail = segment.text.trim().length <= 35;
        const previousParagraphIsShort = previousDurationSeconds < targetMinimumSeconds;
        const canMerge = Boolean(previous)
            && previous.speaker === segment.speaker
            && Boolean(previous.timingApproximate) === Boolean(segment.timingApproximate)
            && gapSeconds >= -3
            && gapSeconds <= 3
            && (previousNeedsContinuation || previousParagraphIsShort || currentIsShortTail)
            && combinedDurationSeconds <= softMaximumSeconds
            && combinedText.length <= hardMaximumLength;

        if (previous && canMerge) {
            previous.end = segment.end;
            previous.text = combinedText;
            mergeSegmentReviewFlags(previous, segment);
            continue;
        }

        merged.push({ ...segment });
    }

    return merged;
};

const normalizeTranscriptDrafts = (segments: MeetingSegment[]): MeetingSegment[] => (
    segments
        .map(segment => ({
            ...segment,
            text: segment.text.trim(),
        }))
        .filter(segment => Boolean(segment.text))
);

const formatEditableTranscript = (segments: MeetingSegment[]): string => (
    normalizeTranscriptDrafts(segments)
        .map(segment => {
            const speaker = String(segment.displaySpeaker || segment.speaker || '참석자').trim() || '참석자';
            return `${speaker}: ${segment.text}`;
        })
        .join('\n')
);

const copyTextToClipboard = async (text: string): Promise<void> => {
    if (navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return;
        } catch {
            // Fall back below for desktop runtimes that block Clipboard API access.
        }
    }

    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.setAttribute('readonly', '');
    textArea.style.position = 'fixed';
    textArea.style.left = '-9999px';
    textArea.style.top = '0';
    document.body.appendChild(textArea);
    textArea.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(textArea);
    if (!copied) throw new Error('Clipboard copy failed');
};

const resolveBaseDisplaySegments = (meeting: MeetingRecord | null): MeetingSegment[] => (
    meeting?.displaySegments?.length
        ? meeting.displaySegments
        : mergeDisplaySegments(meeting?.segments ?? [])
);

const resolveEffectiveTranscriptSegments = (meeting: MeetingRecord | null): MeetingSegment[] => (
    meeting?.editedDisplaySegments?.length
        ? meeting.editedDisplaySegments
        : resolveBaseDisplaySegments(meeting)
);

const transcriptSegmentsEqual = (left: MeetingSegment[], right: MeetingSegment[]): boolean => JSON.stringify(
    left.map(segment => ({
        start: segment.start,
        end: segment.end,
        speaker: segment.speaker,
        text: segment.text,
        timingApproximate: Boolean(segment.timingApproximate),
    })),
) === JSON.stringify(
    right.map(segment => ({
        start: segment.start,
        end: segment.end,
        speaker: segment.speaker,
        text: segment.text,
        timingApproximate: Boolean(segment.timingApproximate),
    })),
);

const buildTranscriptEditMeta = (meeting: MeetingRecord): NonNullable<MeetingRecord['transcriptEditMeta']> => ({
    edited: true,
    editedAt: new Date().toISOString(),
    summaryOutdated: Boolean(meeting.summary?.trim()),
    topicSectionsOutdated: Boolean(meeting.topicSections?.length),
    speakerContextOutdated: Boolean((meeting.speakerContextSummaries?.length ?? 0) || (meeting.participantSummaries?.length ?? 0)),
});

const buildTranscriptOutdatedMeta = (
    meeting: MeetingRecord,
    edited: boolean,
): NonNullable<MeetingRecord['transcriptEditMeta']> => ({
    edited,
    editedAt: new Date().toISOString(),
    summaryOutdated: Boolean(meeting.summary?.trim()),
    topicSectionsOutdated: Boolean(meeting.topicSections?.length),
    speakerContextOutdated: Boolean((meeting.speakerContextSummaries?.length ?? 0) || (meeting.participantSummaries?.length ?? 0)),
});

const markContextOutputsOutdated = (meeting: MeetingRecord): NonNullable<MeetingRecord['transcriptEditMeta']> => ({
    ...(meeting.transcriptEditMeta ?? {}),
    summaryOutdated: Boolean(meeting.summary?.trim()),
    topicSectionsOutdated: Boolean(meeting.topicSections?.length),
    speakerContextOutdated: Boolean(meeting.speakerContextSummaries?.length || meeting.participantSummaries?.length),
});

const buildTranscriptFingerprint = (segments: MeetingSegment[]): string => JSON.stringify(
    normalizeTranscriptDrafts(segments).map(segment => ({
        start: segment.start,
        end: segment.end,
        speaker: segment.speaker,
        text: segment.text,
        timingApproximate: Boolean(segment.timingApproximate),
    })),
);

// Older records kept the meeting purpose in participants; only a record with its own purpose has names there.
// The edit form shows that legacy text as the purpose, so saving moves it to meetingPurpose instead of losing it.
const editableParticipants = (meeting: MeetingRecord): string => (meeting.meetingPurpose ? (meeting.participants || '').trim() : '');
const editableMeetingPurpose = (meeting: MeetingRecord): string => (meeting.meetingPurpose || meeting.participants || '').trim();

const buildGenerationInputFingerprint = (meeting: MeetingRecord): string => JSON.stringify({
    transcript: buildTranscriptFingerprint(resolveEffectiveTranscriptSegments(meeting)),
    title: meeting.title || '',
    date: meeting.date || '',
    meetingPurpose: meeting.meetingPurpose || '',
    participants: meeting.participants || '',
    selectedContextTemplateId: meeting.selectedContextTemplateId || '',
    contextTemplate: meeting.contextTemplate || {},
    selectedMinutesTemplateId: meeting.selectedMinutesTemplateId || '',
    minutesTemplate: meeting.minutesTemplate || {},
    selectedTermGlossaryIds: meeting.selectedTermGlossaryIds || [],
    termGlossaries: meeting.termGlossaries || [],
    sttHotwords: meeting.sttHotwords,
});

const buildReportGenerationInputFingerprint = (meeting: MeetingRecord): string => JSON.stringify({
    base: buildGenerationInputFingerprint(meeting),
    selectedReportTemplateId: meeting.selectedReportTemplateId || '',
    reportTemplate: meeting.reportTemplate || {},
    summary: meeting.summary || '',
    topics: meeting.topics || [],
    topicSections: meeting.topicSections || [],
    speakerContextSummaries: meeting.speakerContextSummaries || [],
    participantSummaries: meeting.participantSummaries || [],
    actions: meeting.actions || [],
    decisions: meeting.decisions || [],
    needsCheck: meeting.needsCheck || [],
});

const hasMeetingReportContent = (meetingReport: MeetingRecord['meetingReport'] | null | undefined): boolean => (
    Boolean(meetingReport?.content?.trim() || meetingReport?.sections?.length)
);

const meetingReportIsCurrentForTemplate = (meeting: MeetingRecord, templateId: string): boolean => (
    hasMeetingReportContent(meeting.meetingReport)
    && meeting.meetingReport?.templateId === templateId
    && Boolean(meeting.summary?.trim())
    && !meeting.transcriptEditMeta?.summaryOutdated
    && !meeting.transcriptEditMeta?.topicSectionsOutdated
    && !meeting.transcriptEditMeta?.speakerContextOutdated
);

const reportTemplateFingerprint = (template?: unknown): string => {
    const item = template && typeof template === 'object' ? template as Partial<ReportTemplate> : {};
    return JSON.stringify({
        id: item.id || '',
        name: item.name || '',
        purpose: item.purpose || '',
        instructions: item.instructions || '',
        sections: item.sections || [],
        requiredSections: item.requiredSections || [],
        optionalSections: item.optionalSections || [],
        tone: item.tone || '',
        detailLevel: item.detailLevel || '',
    });
};

const contextTemplateFingerprint = (template?: unknown): string => {
    const item = template && typeof template === 'object' ? template as Partial<ContextTemplate> : {};
    return JSON.stringify({
        id: item.id || '',
        name: item.name || '',
        purpose: item.purpose || '',
        prompt: item.prompt || '',
        termGlossaryIds: item.termGlossaryIds || [],
        focus: item.focus || [],
    });
};

const coerceContextTemplateSnapshot = (
    template: MeetingRecord['contextTemplate'] | undefined,
    templateId?: string,
): ContextTemplate | null => {
    if (!template || (templateId && template.id !== templateId) || !template.id || !template.name) return null;
    const rawTemplate = template as Partial<ContextTemplate>;
    return {
        id: template.id,
        name: template.name,
        purpose: template.purpose || rawTemplate.prompt || '',
        prompt: rawTemplate.prompt,
        termGlossaryIds: Array.isArray(rawTemplate.termGlossaryIds) ? rawTemplate.termGlossaryIds : [],
        focus: Array.isArray(rawTemplate.focus) ? rawTemplate.focus : [],
        updatedAt: rawTemplate.updatedAt,
        builtIn: rawTemplate.builtIn,
    };
};

const coerceReportTemplateSnapshot = (template: MeetingRecord['reportTemplate'] | undefined, templateId?: string): ReportTemplate | null => {
    if (!template || (templateId && template.id !== templateId) || !template.id || !template.name) return null;
    const sections = Array.isArray(template.sections) ? template.sections : [];
    const rawTemplate = template as Partial<ReportTemplate>;
    const tone = rawTemplate.tone === 'minutes' || rawTemplate.tone === 'review' || rawTemplate.tone === 'report'
        ? rawTemplate.tone
        : 'report';
    const detailLevel = rawTemplate.detailLevel === 'concise' || rawTemplate.detailLevel === 'standard' || rawTemplate.detailLevel === 'detailed'
        ? rawTemplate.detailLevel
        : 'standard';
    return {
        id: template.id,
        name: template.name,
        purpose: template.purpose || '',
        instructions: rawTemplate.instructions,
        sections,
        requiredSections: Array.isArray(rawTemplate.requiredSections) ? rawTemplate.requiredSections : sections.slice(0, Math.min(2, sections.length)),
        optionalSections: Array.isArray(rawTemplate.optionalSections) ? rawTemplate.optionalSections : sections.slice(Math.min(2, sections.length)),
        tone,
        detailLevel,
        updatedAt: rawTemplate.updatedAt,
        builtIn: rawTemplate.builtIn,
    };
};

const getMeetingReportTemplateName = (meeting: MeetingRecord | null | undefined): string => {
    const report = meeting?.meetingReport;
    const snapshotName = report?.templateSnapshot?.name?.trim();
    if (snapshotName) return snapshotName;
    const storedName = report?.templateName?.trim();
    if (storedName) return storedName;
    if (!report?.templateId || report.templateId === meeting?.reportTemplate?.id) {
        return meeting?.reportTemplate?.name?.trim() ?? '';
    }
    return report.templateId;
};

const MEETING_DATE_TIME_FORMAT = new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});
const MEETING_DATE_FORMAT = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });

/** Shows a stored meeting date ("YYYY-MM-DD HH:mm", datetime-local or ISO) as e.g. 2026년 10월 17일 (토) 오후 4:58. */
const formatMeetingDateTime = (value?: string): string => {
    const raw = (value || '').trim();
    const dateOnly = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
        return MEETING_DATE_FORMAT.format(new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])));
    }
    const parsed = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T'));
    return raw && !Number.isNaN(parsed.getTime()) ? MEETING_DATE_TIME_FORMAT.format(parsed) : raw;
};

export const MeetingHistory: React.FC<MeetingHistoryProps> = ({
    analysisMeeting,
    analysisRunning = false,
    analysisFailed = false,
    analysisStatusRef,
    analysisToastRef,
    surfaceHidden = false,
    selectedMeetingId,
    detailOpenRequest,
    onCreateMeeting,
    newMeetingBlocked = false,
    newMeetingBlockedReason = '진행 중인 분석이 끝나면 새 회의록을 만들 수 있습니다.',
    onSelectMeetingId,
    onRegisterLeaveGuard,
    onOpenSettings,
}) => {
    const localEngineAuthorization = useLocalEngineConnection().snapshot.authorization;
    const detailSurfaceRef = useRef<HTMLDivElement>(null);
    const reviewAudioRef = useRef<HTMLAudioElement>(null);
    const reviewAudioEndRef = useRef<number | null>(null);
    const reviewAudioRequestRef = useRef(0);
    const [records, setRecords] = useState<MeetingRecord[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [detailError, setDetailError] = useState<DetailError | null>(null);
    const [loadErrorMessage, setLoadErrorMessage] = useState('');
    const [noticeMessage, setNoticeMessage] = useState('');
    const [noticeToast, setNoticeToast] = useState<AppToastMessage | null>(null);
    const [savedFileToast, setSavedFileToast] = useState<SavedFileToast | null>(null);
    const [operationToast, setOperationToast] = useState<AppToastMessage | null>(null);
    const [templateUndoToasts, setTemplateUndoToasts] = useState<TemplateUndoToast[]>([]);
    const nextTemplateUndoId = useRef(0);
    const temporaryTemplateUndo = templateUndoToasts.find(toast => toast.status === 'undo');
    const [storedSelectedMeeting, setSelectedMeeting] = useState<MeetingRecord | null>(null);
    const selectedMeeting = analysisMeeting && (analysisRunning || storedSelectedMeeting?.id !== analysisMeeting.id)
        ? analysisMeeting
        : storedSelectedMeeting;
    const analysisLocked = Boolean(analysisMeeting && (analysisRunning || analysisMeeting.analysisStatus !== 'completed'));
    // A record whose deletion is saved can still be read, but edits would be deleted with it or refused by the engine.
    const deletionPendingIds = useDeletionPendingRecordIds();
    const deletionPending = Boolean(selectedMeeting && deletionPendingIds.has(selectedMeeting.id));
    const detailLocked = analysisLocked || deletionPending;
    React.useLayoutEffect(() => {
        if (analysisMeeting) setSelectedMeeting(analysisMeeting);
    }, [analysisMeeting]);
    const [detailTab, setDetailTab] = useState<MeetingDetailTab>('script');
    const [organizeTab, setOrganizeTab] = useState<OrganizeTab>('summary');
    const [isEditing, setIsEditing] = useState(false);
    const [editTitle, setEditTitle] = useState('');
    const [editDate, setEditDate] = useState('');
    const [editMeetingPurpose, setEditMeetingPurpose] = useState('');
    // 참석자 is entered here since 2026-12-08 (a summary reference, not needed to analyze).
    const [editParticipants, setEditParticipants] = useState('');
    const [speakerLabelDrafts, setSpeakerLabelDrafts] = useState<Record<string, string>>({});
    const [isTranscriptEditing, setIsTranscriptEditing] = useState(false);
    const [transcriptSegmentDrafts, setTranscriptSegmentDrafts] = useState<MeetingSegment[]>([]);
    const [searchQuery, setSearchQuery] = useState('');
    const [isDownloading, setIsDownloading] = useState(false);
    const {
        sourceUrl: audioSourceUrl, availability: audioAvailability, error: audioPlaybackError,
        retry: retryAudioPlayback, markMissing: markAudioMissing, reportPlaybackError,
    } = useMeetingAudioPlayback(
        selectedMeeting?.id,
        selectedMeeting?.outputFiles?.json && !selectedMeeting.outputFiles.audio ? undefined : selectedMeeting?.jobId,
        selectedMeeting?.outputFiles?.audio,
    );
    React.useLayoutEffect(() => {
        reviewAudioRequestRef.current += 1;
        reviewAudioEndRef.current = null;
    }, [selectedMeeting?.id, audioSourceUrl]);
    const [generatingKind, setGeneratingKind] = useState<GenerationKind | null>(null);
    const [generationStartedAt, setGenerationStartedAt] = useState<{ meetingId: string; kind: GenerationKind; at: number } | null>(null);
    const [topicGenerationIntent, setTopicGenerationIntent] = useState<TopicGenerationRequestIntent | null>(null);
    const [diarizationStartedAt, setDiarizationStartedAt] = useState<number | null>(null);
    const [diarizationNow, setDiarizationNow] = useState(getCurrentTimeMs);
    const [diarizationProgress, setDiarizationProgress] = useState<GenerationProgressResponse | null>(null);
    const [diarizationProgressJobId, setDiarizationProgressJobId] = useState<string | null>(null);
    const [isDiarizationStopConfirmOpen, setIsDiarizationStopConfirmOpen] = useState(false);
    const diarizationProgressRegionRef = useRef<HTMLDivElement>(null);
    const diarizationFocusIntentRef = useRef<'stop' | 'choice' | null>(null);
    const diarizationPanelVisibleRef = useRef(false);
    const diarizationPanelFocusedRef = useRef(false);
    const meetingDetailTitleRef = useRef<HTMLHeadingElement>(null);
    const [isStoppingDiarization, setIsStoppingDiarization] = useState(false);
    const [stoppingDiarizationAction, setStoppingDiarizationAction] = useState<DiarizationStopAction | null>(null);
    const [customTopicTitle, setCustomTopicTitle] = useState('');
    const [selectedTopicKey, setSelectedTopicKey] = useState<string | null>(null);
    const [selectedSpeakerSummaryKey, setSelectedSpeakerSummaryKey] = useState<string>('all');
    const [collapsedSpeakerSummaryKeys, setCollapsedSpeakerSummaryKeys] = useState<Record<string, boolean>>({});
    const [summaryModelReady, setSummaryModelReady] = useState<boolean | null>(null);
    const [initialModelStatusPending, setInitialModelStatusPending] = useState(true);
    const [summaryModelMessage, setSummaryModelMessage] = useState('');
    const [summaryRuntimeCanAutoStart, setSummaryRuntimeCanAutoStart] = useState(false);
    const [isSpeakerLabelPanelOpen, setIsSpeakerLabelPanelOpen] = useState(false);
    const [contextTemplates, setContextTemplates] = useState(() => listContextTemplates());
    const [isContextTemplateModalOpen, setIsContextTemplateModalOpen] = useState(false);
    const [isContextTemplateMenuOpen, setIsContextTemplateMenuOpen] = useState(false);
    // The meeting the key-terms dialog was opened for; it closes if another meeting is shown.
    const [keyTermsDialogMeetingId, setKeyTermsDialogMeetingId] = useState<string | null>(null);
    const [contextTemplateDraftId, setContextTemplateDraftId] = useState<string | null>(null);
    const [contextTemplateTitle, setContextTemplateTitle] = useState('');
    const [contextTemplatePrompt, setContextTemplatePrompt] = useState('');
    const [contextTemplateError, setContextTemplateError] = useState('');
    const [reportTemplates, setReportTemplates] = useState(() => listReportTemplates());
    const [isReportTemplateModalOpen, setIsReportTemplateModalOpen] = useState(false);
    const [isReportTemplateMenuOpen, setIsReportTemplateMenuOpen] = useState(false);
    const [reportTemplateDraftId, setReportTemplateDraftId] = useState<string | null>(null);
    const [reportTemplateTitle, setReportTemplateTitle] = useState('');
    const [reportTemplatePurpose, setReportTemplatePurpose] = useState('');
    const [reportTemplateSections, setReportTemplateSections] = useState('');
    const [reportTemplateError, setReportTemplateError] = useState('');
    const [pendingTemplateDelete, setPendingTemplateDelete] = useState<TemplateDeleteTarget>(null);
    const [templateDeleteError, setTemplateDeleteError] = useState('');
    const [isDeletingTemplate, setIsDeletingTemplate] = useState(false);
    const reportOutputTemplate = useMemo(
        () => coerceReportTemplateSnapshot(selectedMeeting?.reportTemplate, selectedMeeting?.selectedReportTemplateId)
            ?? reportTemplates.find(template => template.id === selectedMeeting?.selectedReportTemplateId)
            ?? getReportTemplateById(selectedMeeting?.selectedReportTemplateId),
        [reportTemplates, selectedMeeting?.reportTemplate, selectedMeeting?.selectedReportTemplateId],
    );
    const canEditActiveReportTemplate = Boolean(reportOutputTemplate && !reportOutputTemplate.builtIn);
    const customReportTemplateCount = reportTemplates.filter(template => !template.builtIn).length;
    const canCreateReportTemplate = customReportTemplateCount < MAX_CUSTOM_REPORT_TEMPLATES;
    const activeContextTemplate = useMemo(() => (
        coerceContextTemplateSnapshot(selectedMeeting?.contextTemplate, selectedMeeting?.selectedContextTemplateId)
        ?? contextTemplates.find(template => template.id === selectedMeeting?.selectedContextTemplateId)
        ?? getContextTemplateById(selectedMeeting?.selectedContextTemplateId)
    ), [contextTemplates, selectedMeeting?.contextTemplate, selectedMeeting?.selectedContextTemplateId]);
    const canEditActiveContextTemplate = Boolean(activeContextTemplate && !activeContextTemplate.builtIn);
    const customContextTemplateCount = contextTemplates.filter(template => !template.builtIn).length;
    const canCreateContextTemplate = customContextTemplateCount < MAX_CUSTOM_CONTEXT_TEMPLATES;
    const shouldShowContextPreview = activeContextTemplate.id !== 'general';
    const currentSelectedMeetingIdRef = useRef<string | null>(null);
    const selectedMeetingRef = useRef<MeetingRecord | null>(null);
    const recordsRef = useRef<MeetingRecord[]>([]);
    const loadRecordsRequestIdRef = useRef(0);
    // Set when a requested meeting was missing; the follow-up reload that restores the open meeting keeps that notice.
    const missingMeetingNoticeRef = useRef(false);
    const meetingUpdateQueuesRef = useRef<Record<string, Promise<MeetingRecord>>>({});
    const hydratedMeetingIdRef = useRef<string | null>(null);
    const appDialog = useAppDialog();
    const diarizationProgressJobIdRef = useRef<string | null>(null);
    const diarizationAbortControllerRef = useRef<AbortController | null>(null);
    const diarizationStopActionRef = useRef<DiarizationStopAction | null>(null);
    const diarizationFailureToastKeyRef = useRef<string | null>(null);
    const topicSectionRefs = useRef<Record<string, HTMLElement | null>>({});
    const topicSectionsSectionRef = useRef<HTMLDivElement | null>(null);
    const speakerSummarySectionRef = useRef<HTMLDivElement | null>(null);
    const speakerLabelsPanelRef = useRef<HTMLDivElement | null>(null);
    const contextTemplateModalRef = useRef<HTMLElement | null>(null);
    const reportTemplateModalRef = useRef<HTMLElement | null>(null);
    const deleteTemplateModalRef = useRef<HTMLElement | null>(null);
    const contextTemplateMenuRef = useRef<HTMLDivElement | null>(null);
    const reportTemplateMenuRef = useRef<HTMLDivElement | null>(null);
    const modalReturnFocusIdRef = useRef<string | null>(null);

    const normalizeTopicKey = React.useCallback((value: string) => value.trim().toLocaleLowerCase(), []);

    const showSavedFileToast = React.useCallback((path: string | null) => {
        setSavedFileToast({
            id: getCurrentTimeMs(),
            path,
        });
    }, []);

    // echo: the failure also stays on a tab line or under 처리 상태, so the toast only points at it once.
    const showOperationToast = React.useCallback((message: string, tone: AppToastTone = 'neutral', options: { echo?: boolean } = {}) => {
        setOperationToast({
            id: getCurrentTimeMs(),
            message,
            tone,
            echo: options.echo,
        });
    }, []);

    const showTemplateUndoToast = React.useCallback((target: TemplateUndoTarget) => {
        const toast: TemplateUndoToast = { ...target, id: ++nextTemplateUndoId.current, status: 'undo' };
        setTemplateUndoToasts(current => [
            ...current.filter(item => item.status !== 'undo'
                && !(item.kind === target.kind && item.template.id === target.template.id)),
            toast,
        ]);
    }, []);

    const detailTabRef = useRef<MeetingDetailTab>('script');
    useEffect(() => {
        detailTabRef.current = detailTab;
    }, [detailTab]);
    const showDetailError = React.useCallback((place: DetailErrorPlace, message: string, tone: DetailError['tone'] = 'error', reason?: DetailError['reason']) => {
        setDetailError(message ? { place, message, tone, reason } : null);
        // A long generation can finish while another tab is open; its line is out of sight, so say it once in a toast.
        if (message && place !== 'meeting' && detailTabRef.current !== place) {
            showOperationToast(message, tone === 'error' ? 'error' : 'warning', { echo: true });
        }
    }, [showOperationToast]);
    const clearDetailError = React.useCallback(() => setDetailError(null), []);
    // "…하지 못했습니다." plus the cause's next step; raw fetch errors, English and JSON never reach the screen.
    const describeFailure = (error: unknown, failed: string): string => (
        toUserFacingError(error, failed, { desktopApp: isTauriRuntime() })
    );
    const startGenerationClock = (meetingId: string, kind: GenerationKind) => {
        setGenerationStartedAt({ meetingId, kind, at: getCurrentTimeMs() });
    };

    const showNoticeToast = React.useCallback((message: string) => {
        setNoticeToast({
            id: getCurrentTimeMs(),
            message,
            tone: 'success',
        });
    }, []);

    useEffect(() => {
        if (!noticeMessage) return;
        showNoticeToast(noticeMessage);
        setNoticeMessage('');
    }, [noticeMessage, showNoticeToast]);

    const handleOpenSavedFileLocation = async () => {
        if (!savedFileToast?.path) return;
        try {
            await openSavedFileLocation(savedFileToast.path);
            setSavedFileToast(null);
        } catch (error) {
            // The 저장됨 notice is a toast, so its follow-up failure is one too.
            showOperationToast(describeFailure(error, '저장 폴더를 열지 못했습니다.'), 'error');
        }
    };

    useEffect(() => {
        if (!savedFileToast) return undefined;
        const timeoutId = window.setTimeout(() => setSavedFileToast(null), 3500);
        return () => window.clearTimeout(timeoutId);
    }, [savedFileToast]);

    const loadRecords = React.useCallback(async () => {
        const requestedMeetingId = selectedMeetingId;
        const requestId = ++loadRecordsRequestIdRef.current;
        if (surfaceHidden && !requestedMeetingId && !analysisMeeting) return;
        const currentMeetingBeforeLoad = selectedMeetingRef.current;
        const requestedMeetingIsCached = Boolean(
            analysisMeeting?.id === requestedMeetingId
            || requestedMeetingId && recordsRef.current.some(record => record.id === requestedMeetingId),
        );
        const changesSelectedMeeting = Boolean(
            requestedMeetingId && requestedMeetingId !== currentMeetingBeforeLoad?.id,
        );
        const shouldShowBlockingLoadingState = !analysisMeeting && (recordsRef.current.length === 0 && currentMeetingBeforeLoad === null
            || Boolean(changesSelectedMeeting && !requestedMeetingIsCached));
        try {
            setIsLoading(shouldShowBlockingLoadingState);
            if (shouldShowBlockingLoadingState || changesSelectedMeeting) {
                missingMeetingNoticeRef.current = false;
                setLoadErrorMessage('');
            }
            if (changesSelectedMeeting) clearDetailError();
            const requestedMeeting = requestedMeetingId ? await getMeetingById(requestedMeetingId) : undefined;
            const data = requestedMeetingId ? (requestedMeeting ? [requestedMeeting] : []) : await getAllMeetings();
            if (requestId !== loadRecordsRequestIdRef.current) return;
            const sorted = data.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
            const currentMeeting = selectedMeetingRef.current;
            const nextMeeting = requestedMeetingId
                ? sorted.find(record => record.id === requestedMeetingId)
                    ?? (analysisMeeting?.id === requestedMeetingId ? analysisMeeting : null)
                    ?? (currentMeeting?.id === requestedMeetingId ? currentMeeting : null)
                : currentMeeting && sorted.some(record => record.id === currentMeeting.id)
                    ? sorted.find(record => record.id === currentMeeting.id) ?? currentMeeting
                    : sorted[0] ?? null;
            if (requestedMeetingId && !nextMeeting) {
                missingMeetingNoticeRef.current = true;
                setLoadErrorMessage('선택한 회의록을 찾지 못했습니다. 회의 기록을 새로고침한 뒤 다시 시도해 주세요.');
                setRecords(sorted);
                if (currentMeetingBeforeLoad) onSelectMeetingId?.(currentMeetingBeforeLoad.id);
                return;
            }
            setRecords(sorted);
            setSelectedMeeting(nextMeeting);
            if (!missingMeetingNoticeRef.current || changesSelectedMeeting) {
                missingMeetingNoticeRef.current = false;
                setLoadErrorMessage('');
            }
        } catch {
            if (requestId !== loadRecordsRequestIdRef.current) return;
            missingMeetingNoticeRef.current = false;
            setLoadErrorMessage('회의 기록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
            if (currentMeetingBeforeLoad) {
                onSelectMeetingId?.(currentMeetingBeforeLoad.id);
            } else if (shouldShowBlockingLoadingState) {
                setSelectedMeeting(null);
            }
        } finally {
            if (requestId === loadRecordsRequestIdRef.current && shouldShowBlockingLoadingState) setIsLoading(false);
        }
    }, [analysisMeeting, clearDetailError, onSelectMeetingId, selectedMeetingId, surfaceHidden]);

    useEffect(() => {
        void loadRecords();
        window.addEventListener('meetings:updated', loadRecords);
        return () => window.removeEventListener('meetings:updated', loadRecords);
    }, [loadRecords]);

    useEffect(() => {
        if (!selectedMeetingId) return;
        const nextMeeting = records.find(record => record.id === selectedMeetingId);
        if (!nextMeeting) return;
        setSelectedMeeting(nextMeeting);
    }, [records, selectedMeetingId]);

    useEffect(() => {
        currentSelectedMeetingIdRef.current = selectedMeeting?.id ?? null;
        setDetailTab('script');
        setIsEditing(false);
        setIsTranscriptEditing(false);
        setTranscriptSegmentDrafts([]);
        setNoticeMessage('');
        setSearchQuery('');
        setSelectedTopicKey(null);
        setSelectedSpeakerSummaryKey('all');
        setCollapsedSpeakerSummaryKeys({});
        setIsSpeakerLabelPanelOpen(false);
        setIsDiarizationStopConfirmOpen(false);
    }, [selectedMeeting?.id]);

    // An editor opened before the deletion was saved would keep taking input while its 저장 sits in a locked bar,
    // and the draft would be deleted with the record anyway: close it (N3-SB-1).
    useEffect(() => {
        if (!deletionPending) return;
        setIsEditing(false);
        setIsTranscriptEditing(false);
        setTranscriptSegmentDrafts([]);
        setIsSpeakerLabelPanelOpen(false);
    }, [deletionPending]);

    useEffect(() => {
        const request = detailOpenRequest;
        if (!request || surfaceHidden || request.meetingId !== selectedMeeting?.id) return;
        setDetailTab(request.detailTab);
        if (request.focusHeading) meetingDetailTitleRef.current?.focus();
    }, [detailOpenRequest, selectedMeeting?.id, surfaceHidden]);

    useEffect(() => {
        let currentRequest: AbortController | null = null;
        const loadSummaryModelStatus = async () => {
            currentRequest?.abort();
            const controller = new AbortController();
            currentRequest = controller;
            try {
                const payload = await readWithDesktopStartupRecovery(async signal => {
                    const response = await localEngineClient.request('/api/models/status', { signal, timeoutMs: 10000, bufferJson: true });
                    if (!response.ok) throw new Error(`models=${response.status}`);
                    return await response.json() as ModelsStatusResponse;
                }, {
                    desktop: isTauriRuntime(), signal: controller.signal,
                    retryResult: payload => !payload.summary_ready
                        && !(payload.ollama_connection?.can_auto_start && payload.ollama_connection.managed_runtime_available)
                        && ['runtime_preparing', 'server_unreachable'].includes(payload.summary_reason || ''),
                });
                if (controller.signal.aborted) return;
                setSummaryModelReady(Boolean(payload.summary_ready));
                if (payload.summary_ready) {
                    setDetailError(current => current?.reason === 'runtime_preparing' ? null : current);
                }
                setSummaryModelMessage(payload.summary_message || '');
                const ollamaConnection = payload.ollama_connection;
                setSummaryRuntimeCanAutoStart(Boolean(
                    !payload.summary_ready
                    && (payload.summary_reason === 'runtime_preparing' || (
                        (ollamaConnection?.status === 'managed_stopped' || ollamaConnection?.status === 'managed_starting')
                        && ollamaConnection.can_auto_start
                        && ollamaConnection.managed_runtime_available
                    ))
                ));
            } catch {
                if (controller.signal.aborted) return;
                setSummaryModelReady(null);
                setSummaryModelMessage('');
                setSummaryRuntimeCanAutoStart(false);
            } finally {
                if (!controller.signal.aborted) setInitialModelStatusPending(false);
            }
        };
        const syncSummaryModelStatus = () => {
            void loadSummaryModelStatus();
        };

        syncSummaryModelStatus();
        window.addEventListener('focus', syncSummaryModelStatus);
        window.addEventListener('analysis:settings-updated', syncSummaryModelStatus);
        return () => {
            currentRequest?.abort();
            window.removeEventListener('focus', syncSummaryModelStatus);
            window.removeEventListener('analysis:settings-updated', syncSummaryModelStatus);
        };
    }, [localEngineAuthorization, selectedMeeting?.jobId, analysisRunning]);

    useEffect(() => {
        selectedMeetingRef.current = selectedMeeting;
    }, [selectedMeeting]);

    useEffect(() => {
        diarizationProgressJobIdRef.current = diarizationProgressJobId;
    }, [diarizationProgressJobId]);

    useEffect(() => {
        if (generatingKind !== 'diarization' && !diarizationProgress?.active) return undefined;
        setDiarizationNow(getCurrentTimeMs());
        const timerId = window.setInterval(() => setDiarizationNow(getCurrentTimeMs()), 1000);
        return () => window.clearInterval(timerId);
    }, [diarizationProgress?.active, generatingKind]);

    useEffect(() => {
        if (!selectedMeeting?.jobId || selectedMeeting.diarizationApplied) return undefined;

        let cancelled = false;
        const jobId = selectedMeeting.jobId;
        const loadDiarizationProgress = async () => {
            try {
                const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}/generation-progress/diarization`);
                if (!response.ok) return;
                const payload = await response.json() as GenerationProgressResponse;
                if (cancelled) return;
                setDiarizationProgressJobId(jobId);
                setDiarizationProgress(payload);
                if (payload.active) {
                    setDiarizationStartedAt(parseGenerationStartedAt(payload.started_at) ?? getCurrentTimeMs());
                    return;
                }
                const terminalProgressStatuses = new Set(['completed', 'failed', 'deferred', 'cancelled', 'stopped']);
                if (!payload.status || !terminalProgressStatuses.has(payload.status)) return;
                const latestMeeting = await getMeetingById(selectedMeeting.id);
                if (cancelled || latestMeeting?.analysisStatus !== 'diarization_in_progress') return;
                const nextAnalysisStatus: MeetingRecord['analysisStatus'] = payload.status === 'failed'
                    ? 'diarization_failed'
                    : payload.status === 'completed'
                        ? 'completed'
                        : 'diarization_stopped';
                // Change only the status inside the transaction so results saved after the read survive.
                const reconciledMeeting = await modifyMeeting(selectedMeeting.id, latest => (
                    latest.analysisStatus === 'diarization_in_progress'
                        ? { ...latest, analysisStatus: nextAnalysisStatus }
                        : latest
                ));
                if (cancelled) return;
                selectedMeetingRef.current = reconciledMeeting;
                setSelectedMeeting(current => current?.id === reconciledMeeting.id ? reconciledMeeting : current);
                setRecords(current => {
                    const nextRecords = current.map(record => record.id === reconciledMeeting.id ? reconciledMeeting : record);
                    recordsRef.current = nextRecords;
                    return nextRecords;
                });
            } catch {
                // Older backends will simply keep the local elapsed-time fallback visible.
            }
        };

        void loadDiarizationProgress();
        return () => {
            cancelled = true;
        };
    }, [selectedMeeting?.diarizationApplied, selectedMeeting?.id, selectedMeeting?.jobId]);

    useEffect(() => {
        const jobId = diarizationProgressJobId;
        const shouldPoll = Boolean(jobId && (generatingKind === 'diarization' || diarizationProgress?.active));
        if (!jobId || !shouldPoll) return undefined;

        let cancelled = false;
        let inFlight = false;
        const loadDiarizationProgress = async () => {
            if (inFlight) return;
            inFlight = true;
            try {
                const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}/generation-progress/diarization`);
                if (!response.ok) return;
                const payload = await response.json() as GenerationProgressResponse;
                if (cancelled) return;
                const startedAt = parseGenerationStartedAt(payload.started_at);
                if (startedAt) {
                    setDiarizationStartedAt(current => current ?? startedAt);
                }
                setDiarizationProgress(current => {
                    const currentProgress = typeof current?.progress === 'number' ? current.progress : 0;
                    const nextProgress = typeof payload.progress === 'number' ? payload.progress : currentProgress;
                    if (payload.active && nextProgress < currentProgress) {
                        return current;
                    }
                    return {
                        ...payload,
                        progress: nextProgress,
                        action: payload.action ?? current?.action,
                    };
                });
                if (payload.status === 'failed') {
                    const failureKey = `${jobId}:${payload.updated_at ?? payload.message ?? 'failed'}`;
                    if (diarizationFailureToastKeyRef.current !== failureKey) {
                        diarizationFailureToastKeyRef.current = failureKey;
                        // Short toast for someone scrolled away; the cause stays beside 처리 상태.
                        showOperationToast('참석자 구분을 마치지 못했습니다.', 'error', { echo: true });
                        if (selectedMeetingRef.current?.jobId === jobId) {
                            showDetailError('meeting', toUserFacingError(
                                payload.message,
                                '참석자 구분을 마치지 못했습니다.',
                                { desktopApp: isTauriRuntime() },
                            ));
                        }
                    }
                }
            } catch {
                // Older backends will simply keep the local elapsed-time fallback visible.
            } finally {
                inFlight = false;
            }
        };

        void loadDiarizationProgress();
        const timerId = window.setInterval(() => {
            void loadDiarizationProgress();
        }, 1500);
        return () => {
            cancelled = true;
            window.clearInterval(timerId);
        };
    }, [diarizationProgress?.active, diarizationProgressJobId, generatingKind, showDetailError, showOperationToast]);

    useEffect(() => {
        if (!noticeToast) return undefined;
        const timerId = window.setTimeout(() => {
            setNoticeToast(current => (current?.id === noticeToast.id ? null : current));
        }, 3500);
        return () => window.clearTimeout(timerId);
    }, [noticeToast]);

    useEffect(() => {
        // A failure the toast alone reports stays until closed (docs/design.md, 포커스와 표면 규칙). An echo of a
        // failure that stays on its own line is said once (상세의 오류는 일어난 자리에 둔다), like every other tone.
        if (!operationToast || (operationToast.tone === 'error' && !operationToast.echo)) return undefined;
        const timerId = window.setTimeout(() => {
            setOperationToast(current => (current?.id === operationToast.id ? null : current));
        }, 5000);
        return () => window.clearTimeout(timerId);
    }, [operationToast]);

    useEffect(() => {
        if (!temporaryTemplateUndo) return undefined;
        const timerId = window.setTimeout(() => {
            setTemplateUndoToasts(current => current.filter(
                toast => toast.id !== temporaryTemplateUndo.id || toast.status !== 'undo',
            ));
        }, 8000);
        return () => window.clearTimeout(timerId);
    }, [temporaryTemplateUndo]);


    useEffect(() => {
        recordsRef.current = records;
    }, [records]);

    const updateSelectedMeeting = async (
        patch: Partial<MeetingRecord> | ((latestMeeting: MeetingRecord) => Partial<MeetingRecord>),
        targetId = selectedMeeting?.id ?? null,
    ) => {
        if (!targetId) return;
        const previousTask = meetingUpdateQueuesRef.current[targetId] ?? Promise.resolve();
        const nextTask = previousTask
            .catch(() => undefined)
            .then(async () => {
                const nextMeeting = await modifyMeeting(targetId, latestMeeting => ({
                    ...latestMeeting,
                    ...(typeof patch === 'function' ? patch(latestMeeting) : patch),
                }));

                if (currentSelectedMeetingIdRef.current === nextMeeting.id) {
                    selectedMeetingRef.current = nextMeeting;
                }

                setSelectedMeeting(prev => {
                    if (!prev || prev.id !== nextMeeting.id) return prev;
                    return nextMeeting;
                });
                setRecords(prev => {
                    const exists = prev.some(record => record.id === nextMeeting.id);
                    const nextRecords = exists
                        ? prev.map(record => (record.id === nextMeeting.id ? nextMeeting : record))
                        : [...prev, nextMeeting];
                    recordsRef.current = nextRecords;
                    return nextRecords;
                });
                window.dispatchEvent(new Event('meetings:updated'));
                return nextMeeting;
            });

        const queuedTask = nextTask.finally(() => {
            if (meetingUpdateQueuesRef.current[targetId] === queuedTask) {
                delete meetingUpdateQueuesRef.current[targetId];
            }
        });

        meetingUpdateQueuesRef.current[targetId] = queuedTask;
        return queuedTask;
    };

    const handleSelectContextTemplate = async (templateId: string, meetingId = selectedMeeting?.id) => {
        setIsContextTemplateMenuOpen(false);
        setContextTemplateError('');
        const template = contextTemplates.find(item => item.id === templateId) ?? getContextTemplateById(templateId);
        const selectedTermGlossaryIds = template.termGlossaryIds ?? [];
        return updateSelectedMeeting(currentMeeting => {
            const contextChanged = (currentMeeting.selectedContextTemplateId ?? 'general') !== template.id
                || contextTemplateFingerprint(currentMeeting.contextTemplate) !== contextTemplateFingerprint(template);
            return {
                selectedContextTemplateId: template.id,
                contextTemplate: template,
                selectedTermGlossaryIds,
                termGlossaries: [
                    ...getTermGlossariesByIds(selectedTermGlossaryIds),
                    ...keepMeetingKeyTermsGlossary(currentMeeting.termGlossaries),
                ],
                transcriptEditMeta: contextChanged ? markContextOutputsOutdated(currentMeeting) : currentMeeting.transcriptEditMeta,
            };
        }, meetingId);
    };

    // Key terms only guide 기록 정리 (2026-12-07), so a change marks the existing results as made before it.
    const handleSaveKeyTerms = async (meetingId: string, terms: string[]) => {
        const unchanged = (glossaries?: MeetingRecord['termGlossaries']) => (
            JSON.stringify(getMeetingKeyTerms(glossaries)) === JSON.stringify(terms)
        );
        // An unchanged list writes nothing, so the meeting keeps its place in lists ordered by update time.
        if (selectedMeetingRef.current?.id === meetingId && unchanged(selectedMeetingRef.current.termGlossaries)) {
            setKeyTermsDialogMeetingId(null);
            return;
        }
        await updateSelectedMeeting(currentMeeting => {
            if (getMeetingKeyTerms(currentMeeting.termGlossaries).join('\u0000') === terms.join('\u0000')) return {};
            return {
                termGlossaries: [
                    ...(currentMeeting.termGlossaries ?? []).filter(glossary => glossary.id !== MEETING_KEY_TERMS_GLOSSARY_ID),
                    ...buildMeetingKeyTermsGlossaries(terms),
                ],
                transcriptEditMeta: {
                    ...(currentMeeting.transcriptEditMeta ?? {}),
                    summaryOutdated: Boolean(currentMeeting.summary?.trim()),
                    topicSectionsOutdated: Boolean(currentMeeting.topicSections?.length),
                    speakerContextOutdated: Boolean(
                        currentMeeting.speakerContextSummaries?.length
                        || currentMeeting.participantSummaries?.length,
                    ),
                },
            };
        }, meetingId);
        setKeyTermsDialogMeetingId(null);
    };

    const handleOpenNewContextTemplate = () => {
        setIsContextTemplateMenuOpen(false);
        if (!canCreateContextTemplate) {
            const message = `정리 맥락은 최대 ${MAX_CUSTOM_CONTEXT_TEMPLATES}개까지 저장할 수 있습니다. 필요 없는 맥락을 삭제한 뒤 추가해 주세요.`;
            setContextTemplateError(message);
            showOperationToast(message, 'warning');
            return;
        }
        setContextTemplateError('');
        setContextTemplateDraftId(null);
        setContextTemplateTitle('');
        setContextTemplatePrompt('');
        modalReturnFocusIdRef.current = 'context-template-menu-button';
        setIsContextTemplateModalOpen(true);
    };

    const handleOpenEditContextTemplate = () => {
        setIsContextTemplateMenuOpen(false);
        if (!activeContextTemplate || activeContextTemplate.builtIn) return;
        setContextTemplateError('');
        setContextTemplateDraftId(activeContextTemplate.id);
        setContextTemplateTitle(activeContextTemplate.name);
        setContextTemplatePrompt(activeContextTemplate.prompt || activeContextTemplate.purpose || '');
        modalReturnFocusIdRef.current = 'context-template-menu-button';
        setIsContextTemplateModalOpen(true);
    };

    const handleCloseContextTemplateModal = () => {
        setIsContextTemplateModalOpen(false);
        setContextTemplateDraftId(null);
        setContextTemplateTitle('');
        setContextTemplatePrompt('');
        setContextTemplateError('');
    };

    const handleSaveContextTemplate = async () => {
        const name = contextTemplateTitle.trim();
        const prompt = contextTemplatePrompt.trim();
        if (!name || !prompt) return;
        if (!contextTemplateDraftId && !canCreateContextTemplate) {
            setContextTemplateError(`정리 맥락은 최대 ${MAX_CUSTOM_CONTEXT_TEMPLATES}개까지 저장할 수 있습니다.`);
            return;
        }

        let template: ReturnType<typeof saveContextTemplate>;
        try {
            template = saveContextTemplate({
                id: contextTemplateDraftId ?? `custom-context-${getCurrentTimeMs()}`,
                name,
                purpose: prompt,
                prompt,
                termGlossaryIds: [],
                focus: ['사용자 기준'],
                updatedAt: new Date().toISOString(),
            });
        } catch {
            setContextTemplateError(`정리 맥락은 최대 ${MAX_CUSTOM_CONTEXT_TEMPLATES}개까지 저장할 수 있습니다.`);
            return;
        }
        const nextTemplates = listContextTemplates();
        setContextTemplates(nextTemplates);
        handleCloseContextTemplateModal();
        await handleSelectContextTemplate(template.id);
    };

    const handleDeleteContextTemplate = () => {
        setIsContextTemplateMenuOpen(false);
        if (!activeContextTemplate || activeContextTemplate.builtIn || !selectedMeeting) return;
        modalReturnFocusIdRef.current = 'context-template-menu-button';
        setTemplateDeleteError('');
        setPendingTemplateDelete({
            kind: 'context',
            id: activeContextTemplate.id,
            name: activeContextTemplate.name,
            template: activeContextTemplate,
            meetingId: selectedMeeting.id,
            transcriptEditMeta: selectedMeeting.transcriptEditMeta,
        });
    };

    const handleSelectReportTemplate = async (templateId: string, templateOverride?: ReportTemplate) => {
        setIsReportTemplateMenuOpen(false);
        setReportTemplateError('');
        const template = templateOverride ?? reportTemplates.find(item => item.id === templateId) ?? getReportTemplateById(templateId);
        await updateSelectedMeeting(currentMeeting => {
            const reportTemplateChanged = (currentMeeting.selectedReportTemplateId ?? DEFAULT_REPORT_TEMPLATE_ID) !== template.id
                || reportTemplateFingerprint(currentMeeting.reportTemplate) !== reportTemplateFingerprint(template);
            return {
                selectedReportTemplateId: template.id,
                reportTemplate: template,
                meetingReport: currentMeeting.meetingReport,
                generationStatus: reportTemplateChanged
                    ? normalizeGenerationStatus(currentMeeting.generationStatus, { meetingReport: 'not_started' })
                    : currentMeeting.generationStatus,
            };
        });
    };

    const handleOpenNewReportTemplate = () => {
        setIsReportTemplateMenuOpen(false);
        if (!canCreateReportTemplate) {
            const message = `보고서 양식은 최대 ${MAX_CUSTOM_REPORT_TEMPLATES}개까지 저장할 수 있습니다. 필요 없는 양식을 삭제한 뒤 추가해 주세요.`;
            setReportTemplateError(message);
            showOperationToast(message, 'warning');
            return;
        }
        setReportTemplateError('');
        setReportTemplateDraftId(null);
        setReportTemplateTitle('');
        setReportTemplatePurpose('');
        setReportTemplateSections('보고 개요\n주요 논의\n결정사항\n후속 조치');
        modalReturnFocusIdRef.current = 'report-template-menu-button';
        setIsReportTemplateModalOpen(true);
    };

    const handleOpenEditReportTemplate = () => {
        setIsReportTemplateMenuOpen(false);
        if (!reportOutputTemplate || reportOutputTemplate.builtIn) return;
        setReportTemplateError('');
        setReportTemplateDraftId(reportOutputTemplate.id);
        setReportTemplateTitle(reportOutputTemplate.name);
        setReportTemplatePurpose(reportOutputTemplate.instructions || reportOutputTemplate.purpose || '');
        setReportTemplateSections(reportOutputTemplate.sections.join('\n'));
        modalReturnFocusIdRef.current = 'report-template-menu-button';
        setIsReportTemplateModalOpen(true);
    };

    const handleCloseReportTemplateModal = () => {
        setIsReportTemplateModalOpen(false);
        setReportTemplateDraftId(null);
        setReportTemplateTitle('');
        setReportTemplatePurpose('');
        setReportTemplateSections('');
        setReportTemplateError('');
    };

    const handleSaveReportTemplate = async () => {
        const name = reportTemplateTitle.trim();
        const purpose = reportTemplatePurpose.trim();
        const sections = reportTemplateSections
            .split(/\r?\n|,/)
            .map(section => section.trim())
            .filter(Boolean);
        if (!name || !purpose || sections.length < 1) return;
        if (!reportTemplateDraftId && !canCreateReportTemplate) {
            setReportTemplateError(`보고서 양식은 최대 ${MAX_CUSTOM_REPORT_TEMPLATES}개까지 저장할 수 있습니다.`);
            return;
        }

        let template: ReturnType<typeof saveReportTemplate>;
        try {
            template = saveReportTemplate({
                id: reportTemplateDraftId ?? `custom-report-${getCurrentTimeMs()}`,
                name,
                purpose,
                instructions: purpose,
                sections,
                requiredSections: sections.slice(0, Math.min(2, sections.length)),
                optionalSections: sections.slice(Math.min(2, sections.length)),
                tone: 'report',
                detailLevel: 'standard',
                updatedAt: new Date().toISOString(),
            });
        } catch {
            setReportTemplateError(`보고서 양식은 최대 ${MAX_CUSTOM_REPORT_TEMPLATES}개까지 저장할 수 있습니다.`);
            return;
        }
        const nextTemplates = listReportTemplates();
        setReportTemplates(nextTemplates);
        handleCloseReportTemplateModal();
        await handleSelectReportTemplate(template.id, template);
    };

    const handleDeleteReportTemplate = () => {
        setIsReportTemplateMenuOpen(false);
        if (!reportOutputTemplate || reportOutputTemplate.builtIn || !selectedMeeting) return;
        modalReturnFocusIdRef.current = 'report-template-menu-button';
        setTemplateDeleteError('');
        setPendingTemplateDelete({
            kind: 'report',
            id: reportOutputTemplate.id,
            name: reportOutputTemplate.name,
            template: reportOutputTemplate,
            meetingId: selectedMeeting.id,
        });
    };

    const handleCloseTemplateDeleteModal = () => {
        if (isDeletingTemplate) return;
        setPendingTemplateDelete(null);
        setTemplateDeleteError('');
    };

    const handleRestoreDeletedTemplate = async (target: TemplateUndoToast) => {
        setTemplateUndoToasts(current => current.map(
            toast => toast.id === target.id ? { ...toast, status: 'restoring' } : toast,
        ));
        clearDetailError();
        // Once the library write succeeds, retries only reattach a template that still exists.
        let templateSaved = target.templateSaved ?? false;

        try {
            if (target.kind === 'context') {
                if (!templateSaved && !listContextTemplates().some(template => template.id === target.template.id)) {
                    saveContextTemplate(target.template);
                }
                templateSaved = true;
                setContextTemplates(listContextTemplates());
                await updateSelectedMeeting(currentMeeting => {
                    const restoredTemplate = listContextTemplates().find(template => template.id === target.template.id);
                    if (!restoredTemplate) throw new Error('복원할 정리 맥락을 찾을 수 없습니다.');
                    const templateFingerprint = contextTemplateFingerprint(restoredTemplate);
                    const canRestoreOutputStatus = templateFingerprint === contextTemplateFingerprint(target.template)
                        && currentMeeting.updatedAt === target.recordAfterDeleteUpdatedAt;
                    const needsOutputRefresh = currentMeeting.selectedContextTemplateId !== restoredTemplate.id
                        || contextTemplateFingerprint(currentMeeting.contextTemplate) !== templateFingerprint;
                    const selectedTermGlossaryIds = restoredTemplate.termGlossaryIds ?? [];
                    return {
                        selectedContextTemplateId: restoredTemplate.id,
                        contextTemplate: restoredTemplate,
                        selectedTermGlossaryIds,
                        termGlossaries: [
                            ...getTermGlossariesByIds(selectedTermGlossaryIds),
                            ...keepMeetingKeyTermsGlossary(currentMeeting.termGlossaries),
                        ],
                        transcriptEditMeta: canRestoreOutputStatus
                            ? target.transcriptEditMeta
                            : (needsOutputRefresh ? markContextOutputsOutdated(currentMeeting) : currentMeeting.transcriptEditMeta),
                    };
                }, target.meetingId);
            } else {
                if (!templateSaved && !listReportTemplates().some(template => template.id === target.template.id)) {
                    saveReportTemplate(target.template);
                }
                templateSaved = true;
                setReportTemplates(listReportTemplates());
                await updateSelectedMeeting(currentMeeting => {
                    const restoredTemplate = listReportTemplates().find(template => template.id === target.template.id);
                    if (!restoredTemplate) throw new Error('복원할 보고 양식을 찾을 수 없습니다.');
                    const templateFingerprint = reportTemplateFingerprint(restoredTemplate);
                    const alreadySelected = currentMeeting.selectedReportTemplateId === restoredTemplate.id
                        && reportTemplateFingerprint(currentMeeting.reportTemplate) === templateFingerprint;
                    const reportIsCurrentAgain = templateFingerprint === reportTemplateFingerprint(target.template)
                        && meetingReportIsCurrentForTemplate(currentMeeting, restoredTemplate.id);
                    return {
                        selectedReportTemplateId: restoredTemplate.id,
                        reportTemplate: restoredTemplate,
                        meetingReport: currentMeeting.meetingReport,
                        generationStatus: alreadySelected
                            ? currentMeeting.generationStatus
                            : normalizeGenerationStatus(currentMeeting.generationStatus, {
                                meetingReport: reportIsCurrentAgain ? 'completed' : 'not_started',
                            }),
                    };
                }, target.meetingId);
            }
            setTemplateUndoToasts(current => current.filter(toast => toast.id !== target.id));
            showOperationToast(target.kind === 'context' ? '정리 맥락을 복원했습니다.' : '보고 양식을 복원했습니다.', 'success');
        } catch {
            setTemplateUndoToasts(current => current.map(
                toast => toast.id === target.id ? { ...toast, status: 'failed', templateSaved } : toast,
            ));
        }
    };

    const handleConfirmTemplateDelete = async () => {
        if (!pendingTemplateDelete || isDeletingTemplate) return;

        setIsDeletingTemplate(true);
        setTemplateDeleteError('');
        try {
            if (pendingTemplateDelete.kind === 'context') {
                const recordAfterDelete = await handleSelectContextTemplate('general', pendingTemplateDelete.meetingId);
                if (!recordAfterDelete) throw new Error('수정할 회의록을 찾을 수 없습니다.');
                deleteContextTemplate(pendingTemplateDelete.id);
                setContextTemplates(listContextTemplates());
                showTemplateUndoToast({
                    kind: 'context',
                    template: pendingTemplateDelete.template,
                    meetingId: pendingTemplateDelete.meetingId,
                    transcriptEditMeta: pendingTemplateDelete.transcriptEditMeta,
                    recordAfterDeleteUpdatedAt: recordAfterDelete.updatedAt,
                });
            } else {
                const defaultTemplate = getReportTemplateById(DEFAULT_REPORT_TEMPLATE_ID);
                await updateSelectedMeeting(currentMeeting => ({
                    selectedReportTemplateId: defaultTemplate.id,
                    reportTemplate: defaultTemplate,
                    meetingReport: currentMeeting.meetingReport,
                    generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { meetingReport: 'not_started' }),
                }), pendingTemplateDelete.meetingId);
                deleteReportTemplate(pendingTemplateDelete.id);
                setReportTemplates(listReportTemplates());
                showTemplateUndoToast({
                    kind: 'report',
                    template: pendingTemplateDelete.template,
                    meetingId: pendingTemplateDelete.meetingId,
                });
            }
            setPendingTemplateDelete(null);
        } catch {
            setTemplateDeleteError('삭제하지 못했습니다. 잠시 후 다시 시도해 주세요.');
        } finally {
            setIsDeletingTemplate(false);
        }
    };

    useEffect(() => {
        const activeModal = isContextTemplateModalOpen
            ? { type: 'context', element: contextTemplateModalRef.current }
            : isReportTemplateModalOpen
                ? { type: 'report', element: reportTemplateModalRef.current }
                : pendingTemplateDelete
                    ? { type: 'delete', element: deleteTemplateModalRef.current }
                    : null;
        if (!activeModal?.element) return;

        const focusTimer = window.setTimeout(() => {
            const [firstFocusable] = getFocusableModalElements(activeModal.element);
            (firstFocusable ?? activeModal.element)?.focus();
        }, 0);

        const closeActiveModal = () => {
            if (activeModal.type === 'context') {
                setIsContextTemplateModalOpen(false);
                setContextTemplateDraftId(null);
                setContextTemplateTitle('');
                setContextTemplatePrompt('');
                setContextTemplateError('');
                return;
            }
            if (activeModal.type === 'report') {
                setIsReportTemplateModalOpen(false);
                setReportTemplateDraftId(null);
                setReportTemplateTitle('');
                setReportTemplatePurpose('');
                setReportTemplateSections('');
                setReportTemplateError('');
                return;
            }
            if (isDeletingTemplate) return;
            setPendingTemplateDelete(null);
            setTemplateDeleteError('');
        };

        const handleModalKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeActiveModal();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusableElements = getFocusableModalElements(activeModal.element);
            if (!focusableElements.length) {
                event.preventDefault();
                activeModal.element?.focus();
                return;
            }
            const firstElement = focusableElements[0];
            const lastElement = focusableElements[focusableElements.length - 1];
            if (event.shiftKey && document.activeElement === firstElement) {
                event.preventDefault();
                lastElement.focus();
                return;
            }
            if (!event.shiftKey && document.activeElement === lastElement) {
                event.preventDefault();
                firstElement.focus();
            }
        };

        document.addEventListener('keydown', handleModalKeyDown, true);
        return () => {
            window.clearTimeout(focusTimer);
            document.removeEventListener('keydown', handleModalKeyDown, true);
            window.setTimeout(() => {
                const returnFocusId = modalReturnFocusIdRef.current;
                if (returnFocusId) document.getElementById(returnFocusId)?.focus();
                modalReturnFocusIdRef.current = null;
            }, 0);
        };
    }, [isContextTemplateModalOpen, isReportTemplateModalOpen, isDeletingTemplate, pendingTemplateDelete]);

    useEffect(() => {
        if (!isContextTemplateMenuOpen && !isReportTemplateMenuOpen) return;

        const activeMenuRef = isContextTemplateMenuOpen ? contextTemplateMenuRef : reportTemplateMenuRef;
        const returnFocusId = isContextTemplateMenuOpen ? 'context-template-menu-button' : 'report-template-menu-button';
        const focusTimer = window.setTimeout(() => {
            getMenuItems(activeMenuRef.current)?.[0]?.focus();
        }, 0);

        const handlePointerDown = (event: MouseEvent) => {
            const target = event.target as Node | null;
            if (!target) return;
            if (isContextTemplateMenuOpen && contextTemplateMenuRef.current?.contains(target)) return;
            if (isReportTemplateMenuOpen && reportTemplateMenuRef.current?.contains(target)) return;
            setIsContextTemplateMenuOpen(false);
            setIsReportTemplateMenuOpen(false);
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Tab') {
                setIsContextTemplateMenuOpen(false);
                setIsReportTemplateMenuOpen(false);
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                setIsContextTemplateMenuOpen(false);
                setIsReportTemplateMenuOpen(false);
                window.setTimeout(() => {
                    document.getElementById(returnFocusId)?.focus();
                }, 0);
                return;
            }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            const menuItems = getMenuItems(activeMenuRef.current);
            if (!menuItems.length) return;
            event.preventDefault();
            const currentIndex = menuItems.findIndex(item => item === document.activeElement);
            const nextIndex = event.key === 'Home'
                ? 0
                : event.key === 'End'
                    ? menuItems.length - 1
                    : event.key === 'ArrowUp'
                        ? (currentIndex <= 0 ? menuItems.length - 1 : currentIndex - 1)
                        : (currentIndex < 0 || currentIndex >= menuItems.length - 1 ? 0 : currentIndex + 1);
            menuItems[nextIndex]?.focus();
        };

        document.addEventListener('mousedown', handlePointerDown, true);
        document.addEventListener('keydown', handleKeyDown, true);
        return () => {
            window.clearTimeout(focusTimer);
            document.removeEventListener('mousedown', handlePointerDown, true);
            document.removeEventListener('keydown', handleKeyDown, true);
        };
    }, [isContextTemplateMenuOpen, isReportTemplateMenuOpen]);

    const syncMeetingOutputRecord = async (meetingId: string, jobId?: string | null): Promise<SyncOutputRecordResponse | null> => {
        if (!jobId) return null;
        const response = await requestMeetingOutputMutation(meetingId, jobId, 'sync-record');
        if (!response.ok) {
            throw new Error(await getGenerationErrorMessage(response, '저장한 내용을 분석 원본과 동기화하지 못했습니다.'));
        }
        return await response.json() as SyncOutputRecordResponse;
    };

    const syncMeetingOutputRecordSafely = async (meetingId: string, jobId?: string | null): Promise<string | null> => {
        try {
            const syncResponse = await syncMeetingOutputRecord(meetingId, jobId);
            if (syncResponse?.outputs) {
                await updateSelectedMeeting({ outputFiles: syncResponse.outputs }, meetingId);
            }
            return syncResponse?.export_error ?? null;
        } catch (error) {
            const failed = '저장 내용은 반영됐지만 분석 원본과 동기화하지 못했습니다.';
            const message = describeFailure(error, failed);
            // The edit itself is saved; an engine sentence (e.g. a missing analysis source) alone would read like data loss.
            return message.startsWith(failed) ? message : failed;
        }
    };

    const handleSaveAudioCopy = async () => {
        if (!selectedMeeting?.jobId || isDownloading) return;

        try {
            setIsDownloading(true);
            clearDetailError();
            setNoticeMessage('');
            const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(selectedMeeting.jobId)}/audio/save-copy`, {
                method: 'POST',
            });
            if (!response.ok) {
                const detail = await response.text().catch(() => '');
                if (response.status === 403) {
                    throw new Error('앱 화면에서만 음성 파일을 저장할 수 있습니다. 새 창이나 외부 페이지에서 실행 중이면 앱 화면으로 돌아와 다시 시도해 주세요.');
                }
                if (response.status === 404) {
                    throw new Error('저장된 음성 파일을 찾지 못했습니다.');
                }
                throw new Error(parseApiErrorBody(detail, '음성 파일을 저장하지 못했습니다.').message);
            }
            const data = await response.json().catch(() => null) as { saved_path?: string | null } | null;
            showSavedFileToast(data?.saved_path ?? null);
        } catch (error) {
            showDetailError('meeting', describeFailure(error, '음성 파일을 저장하지 못했습니다.'));
        } finally {
            setIsDownloading(false);
        }
    };

    const setLocalGenerationStatus = (meetingId: string, kind: GenerationKind, state: 'generating' | 'completed' | 'failed') => {
        setSelectedMeeting(prev => {
            if (!prev || prev.id !== meetingId) return prev;
            return {
                ...prev,
                generationStatus: normalizeGenerationStatus(prev.generationStatus, { [kind]: state }),
            };
        });
    };

    const handleSaveEdit = async () => {
        if (!selectedMeeting) return;
        const targetMeetingId = selectedMeeting.id;
        const targetJobId = selectedMeeting.jobId;
        const title = editTitle.trim();
        const date = editDate.trim();
        const meetingPurpose = editMeetingPurpose.trim();
        const participants = editParticipants.trim();
        const inputMetadataChanged = title !== (selectedMeeting.title || '').trim()
            || date !== (selectedMeeting.date || '').trim()
            || meetingPurpose !== editableMeetingPurpose(selectedMeeting)
            || participants !== editableParticipants(selectedMeeting);
        if (!title || !date) {
            showDetailError('meeting', '회의 제목과 일시는 비워둘 수 없습니다.');
            return;
        }

        try {
            clearDetailError();
            setNoticeMessage('');
            await updateSelectedMeeting(currentMeeting => ({
                title,
                date,
                meetingPurpose,
                // The form showed a legacy purpose in the purpose field, so participants are exactly what was typed.
                participants,
                transcriptEditMeta: inputMetadataChanged
                    ? buildTranscriptOutdatedMeta(currentMeeting, Boolean(currentMeeting.transcriptEditMeta?.edited || currentMeeting.editedDisplaySegments?.length))
                    : currentMeeting.transcriptEditMeta,
            }));
            setIsEditing(false);
            // Show the success toast only after the sync: a sync warning already says the edit was saved (N3-DT-5).
            const syncMessage = await syncMeetingOutputRecordSafely(targetMeetingId, targetJobId);
            if (syncMessage && currentSelectedMeetingIdRef.current === targetMeetingId) {
                showDetailError('meeting', syncMessage, 'warning');
            } else {
                setNoticeMessage('회의 정보를 저장했습니다.');
            }
        } catch (error) {
            setNoticeMessage('');
            showDetailError('meeting', describeFailure(error, '회의 정보를 저장하지 못했습니다.'));
        }
    };

    const handleSaveSpeakerLabels = async () => {
        if (!selectedMeeting || !hasSpeakerLabelChanges) return;
        const targetMeetingId = selectedMeeting.id;
        const targetJobId = selectedMeeting.jobId;
        const cleanedLabels = Object.fromEntries(
            Object.entries(speakerLabelDrafts)
                .map(([speaker, label]) => [speaker, label.trim()])
                .filter(([, label]) => Boolean(label)),
        );
        try {
            clearDetailError();
            setNoticeMessage('');
            await updateSelectedMeeting({ speakerLabels: cleanedLabels });
            const syncMessage = await syncMeetingOutputRecordSafely(targetMeetingId, targetJobId);
            if (syncMessage && currentSelectedMeetingIdRef.current === targetMeetingId) {
                showDetailError('script', syncMessage, 'warning');
            }
        } catch (error) {
            setNoticeMessage('');
            showDetailError('script', describeFailure(error, '참석자 이름을 저장하지 못했습니다.'));
        }
    };

    const handleClearSpeakerLabel = (speaker: string) => {
        setSpeakerLabelDrafts(prev => ({
            ...prev,
            [speaker]: '',
        }));
    };

    const handleCancelSpeakerLabelEdit = () => {
        setSpeakerLabelDrafts(selectedMeeting?.speakerLabels ?? {});
        setIsSpeakerLabelPanelOpen(false);
        window.requestAnimationFrame(() => document.getElementById('speaker-label-trigger')?.focus());
    };

    const handleGenerateDiarization = async () => {
        if (generatingKind !== null) return;
        if (!ensureNoUnsavedDraftChanges('참석자 구분 실행', 'meeting')) return;
        if (!canGenerateDiarization || !selectedMeeting?.jobId) {
            setNoticeMessage('');
            showDetailError('meeting', hasTranscriptData ? '분석 원본이 있어야 참석자 구분을 실행할 수 있습니다.' : '대화록이 있어야 참석자 구분을 실행할 수 있습니다.');
            return;
        }

        const targetMeeting = selectedMeeting;
        const targetJobId = selectedMeeting.jobId;
        const abortController = new AbortController();
        try {
            clearDetailError();
            setNoticeMessage('');
            setOperationToast(null);
            setIsDiarizationStopConfirmOpen(false);
            diarizationStopActionRef.current = null;
            diarizationFailureToastKeyRef.current = null;
            diarizationAbortControllerRef.current = abortController;
            const startedAt = getCurrentTimeMs();
            setDiarizationStartedAt(startedAt);
            setDiarizationNow(startedAt);
            diarizationProgressJobIdRef.current = targetJobId;
            setDiarizationProgressJobId(targetJobId);
            setDiarizationProgress({
                active: true,
                progress: 0,
                message: '참석자 구분 준비 중',
                status: 'processing',
            });
            diarizationFocusIntentRef.current = 'stop';
            setGeneratingKind('diarization');
            const response = await requestMeetingOutputMutation(
                targetMeeting.id, targetJobId, 'generate-diarization', targetMeeting, abortController.signal,
            );
            if (!response.ok) {
                const errorInfo = await getGenerationErrorInfo(response, '참석자 구분을 실행하지 못했습니다.');
                const requestError = new Error(errorInfo.message) as GenerationRequestError;
                requestError.detail = errorInfo.detail;
                throw requestError;
            }

            const data = await response.json() as GenerateDiarizationResponse;
            if (diarizationProgressJobIdRef.current === targetJobId) {
                setDiarizationNow(getCurrentTimeMs());
                setDiarizationProgress({
                    active: false,
                    progress: 100,
                    message: '참석자 구분 완료',
                    status: 'completed',
                });
            }
            await updateSelectedMeeting(currentMeeting => ({
                segments: data.segments ?? currentMeeting.segments,
                displaySegments: data.displaySegments ?? data.display_segments ?? currentMeeting.displaySegments,
                diarizationApplied: data.diarizationApplied ?? data.diarization_applied ?? true,
                diarizationRequested: data.diarizationRequested ?? data.diarization_requested ?? true,
                diarizationSkipped: data.diarizationSkipped ?? data.diarization_skipped ?? false,
                diarizationDeferred: data.diarizationDeferred ?? data.diarization_deferred ?? false,
                diarizationSkipMessage: '',
                diarizationSkipReason: '',
                diarizationDeferMessage: '',
                analysisStatus: 'completed',
                speakerContextSummaries: data.speakerContextSummaries ?? data.speaker_context_summaries ?? currentMeeting.speakerContextSummaries,
                participantSummaries: data.participantSummaries ?? data.participant_summaries ?? currentMeeting.participantSummaries,
                generationStatus: data.generationStatus ?? data.generation_status ?? currentMeeting.generationStatus,
                transcriptEditMeta: {
                    ...(currentMeeting.transcriptEditMeta ?? {}),
                    speakerContextOutdated: Boolean(currentMeeting.speakerContextSummaries?.length || currentMeeting.participantSummaries?.length),
                },
                outputFiles: data.outputs ?? currentMeeting.outputFiles,
            }), targetMeeting.id);
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setDetailTab('script');
                setNoticeMessage(data.export_error || '참석자 구분을 완료했습니다.');
            }
        } catch (error) {
            const isAbortError = error instanceof DOMException
                ? error.name === 'AbortError'
                : error instanceof Error && error.name === 'AbortError';
            if (isAbortError && diarizationStopActionRef.current) {
                return;
            }
                const message = describeFailure(error, '참석자 구분을 실행하지 못했습니다.');
                const detail = error instanceof Error ? (error as GenerationRequestError).detail : undefined;
            if (diarizationProgressJobIdRef.current === targetJobId) {
                setDiarizationNow(getCurrentTimeMs());
                if (detail === 'audio_required_for_diarization') {
                    if (currentSelectedMeetingIdRef.current === targetMeeting.id) markAudioMissing();
                }
                setDiarizationProgress(current => ({
                    ...(current ?? {}),
                    active: false,
                    message,
                    status: 'failed',
                }));
                // The reason is saved under 처리 상태 or shown on the line below it.
                showOperationToast('참석자 구분을 마치지 못했습니다.', 'error', { echo: true });
            }
            const skipReasonByDetail: Record<string, string> = {
                audio_required_for_diarization: 'source_not_preserved',
                diarization_resource_limit: 'resource_limit',
                diarization_model_not_ready: 'model_not_ready',
                diarization_runtime_error: 'runtime_error',
            };
            const skipReason = detail ? skipReasonByDetail[detail] : undefined;
            if (skipReason) {
                await updateSelectedMeeting(() => ({
                    diarizationApplied: false,
                    diarizationRequested: true,
                    diarizationSkipped: true,
                    diarizationDeferred: false,
                    diarizationSkipReason: skipReason,
                    diarizationSkipMessage: message,
                    diarizationDeferMessage: '',
                }), targetMeeting.id);
            }
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setNoticeMessage('');
                // A known reason is saved as the meeting's 참석자 구분 note under 처리 상태; do not say it twice.
                if (skipReason) clearDetailError();
                else showDetailError('meeting', message);
            }
        } finally {
            if (diarizationAbortControllerRef.current === abortController) {
                diarizationAbortControllerRef.current = null;
            }
            diarizationStopActionRef.current = null;
            setGeneratingKind(null);
        }
    };

    const handleOpenDiarizationStopConfirm = () => {
        diarizationFocusIntentRef.current = 'choice';
        setIsDiarizationStopConfirmOpen(true);
        setNoticeMessage('');
        clearDetailError();
    };

    const handleStopDiarization = async (action: DiarizationStopAction) => {
        const targetMeeting = selectedMeetingRef.current;
        const targetJobId = diarizationProgressJobIdRef.current ?? targetMeeting?.jobId;
        if (!targetMeeting || !targetJobId) return;

        const finalMessage = action === 'defer'
            ? '참석자 구분을 중지하고 있습니다. 원본 음성이 남아 있으면 이 회의록에서 다시 실행할 수 있습니다.'
            : '참석자 구분 실행을 취소하고 있습니다. 나중에 다시 실행할 수 있습니다.';

        try {
            setIsStoppingDiarization(true);
            setStoppingDiarizationAction(action);
            clearDetailError();
            diarizationStopActionRef.current = action;
            const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(targetJobId)}/generation-stop/diarization`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action }),
            });
            if (!response.ok) throw new Error(await getGenerationErrorMessage(response, '참석자 구분을 중지하지 못했습니다.'));
            const data = await response.json() as StopDiarizationResponse;

            if (data.accepted === false) {
                setIsDiarizationStopConfirmOpen(false);
                setDiarizationNow(getCurrentTimeMs());
                setDiarizationProgress(current => ({
                    ...(current ?? {}),
                    active: false,
                    progress: current?.progress ?? 0,
                    message: data.message || '진행 중인 참석자 구분이 없습니다.',
                    status: data.status || 'idle',
                }));
                await updateSelectedMeeting({ analysisStatus: 'diarization_stopped' }, targetMeeting.id);
                if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                    setNoticeMessage(data.message || '진행 중인 참석자 구분이 없습니다.');
                }
                return;
            }

            diarizationAbortControllerRef.current?.abort();
            setIsDiarizationStopConfirmOpen(false);
            setDiarizationNow(getCurrentTimeMs());
            setDiarizationProgress(current => ({
                ...(current ?? {}),
                active: data.active ?? true,
                progress: current?.progress ?? 0,
                action: data.action ?? action,
                message: data.message || finalMessage,
                status: data.status || 'stopping',
            }));
            await updateSelectedMeeting(currentMeeting => ({
                diarizationApplied: false,
                diarizationRequested: true,
                diarizationSkipped: false,
                diarizationDeferred: action === 'defer',
                diarizationSkipMessage: '',
                diarizationSkipReason: '',
                diarizationDeferMessage: action === 'defer' ? '원본 음성이 남아 있으면 참석자 구분은 나중에 이 회의록에서 다시 실행할 수 있습니다.' : '',
                speakerContextSummaries: [],
                participantSummaries: [],
                generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { speakerContextSummaries: 'not_started' }),
            }), targetMeeting.id);
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                showOperationToast(data.message || finalMessage, 'warning');
            }
        } catch (error) {
            diarizationStopActionRef.current = null;
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setNoticeMessage('');
                showDetailError('meeting', describeFailure(error, '참석자 구분을 중지하지 못했습니다.'));
            }
        } finally {
            setIsStoppingDiarization(false);
            setStoppingDiarizationAction(null);
            setGeneratingKind(current => current === 'diarization' ? null : current);
        }
    };

    const handleGenerateSummary = async () => {
        if (generatingKind !== null || summaryGenerationStatus === 'generating') return;
        if (!ensureNoUnsavedDraftChanges('정리 실행', 'summary')) return;
        if (!canRunSummaryGeneration || !selectedMeeting?.jobId) {
            setNoticeMessage('');
            showDetailError('summary', summaryModelUnavailable ? organizeModelGuidanceMessage : hasTranscriptData ? '분석 원본이 있어야 전체 요약을 정리할 수 있습니다.' : '대화록이 있어야 전체 요약을 정리할 수 있습니다.');
            return;
        }
        if (summaryRegenerationWillResetDerived) {
            const confirmMeetingId = selectedMeeting.id;
            const confirmed = await appDialog.confirm({
                title: '전체 요약을 다시 정리할까요?',
                description: '지금 있는 주제별·참석자별 정리는 지워지고, 보고서는 이전 기준으로 표시됩니다.',
                confirmLabel: '다시 정리',
                tone: 'danger',
            });
            // The meeting or generation state may have changed while the dialog was open.
            if (!confirmed || currentSelectedMeetingIdRef.current !== confirmMeetingId) return;
        }

        const targetMeeting = selectedMeeting;
        const targetJobId = selectedMeeting.jobId;
        const inputFingerprint = buildGenerationInputFingerprint(targetMeeting);
        const hadCompletedSummaryBeforeRequest = summaryGenerationStatus === 'completed'
            && Boolean(targetMeeting.summary?.trim());
        const summaryFailedMessage = hadCompletedSummaryBeforeRequest
            ? '전체 요약을 다시 만들지 못했습니다.'
            : '전체 요약을 만들지 못했습니다.';
        try {
            clearDetailError();
            setNoticeMessage('');
            setGeneratingKind('summary');
            startGenerationClock(targetMeeting.id, 'summary');
            setLocalGenerationStatus(targetMeeting.id, 'summary', 'generating');
            const response = await requestMeetingOutputMutation(targetMeeting.id, targetJobId, 'generate-summary', targetMeeting);
            if (!response.ok) throw await readGenerationResponseError(response, `${summaryFailedMessage} ${ORGANIZE_RETRY_STEP}`);

            const data = await response.json() as GenerateSummaryResponse;
            let inputChangedBeforeSave = false;
            await updateSelectedMeeting(currentMeeting => {
                const inputChangedSinceRequest = buildGenerationInputFingerprint(currentMeeting) !== inputFingerprint;
                if (inputChangedSinceRequest) {
                    inputChangedBeforeSave = true;
                    return {
                        generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { summary: 'not_started' }),
                        transcriptEditMeta: buildTranscriptOutdatedMeta(currentMeeting, Boolean(currentMeeting.transcriptEditMeta?.edited || currentMeeting.editedDisplaySegments?.length)),
                    };
                }
                return {
                    summary: data.summary ?? currentMeeting.summary,
                    topics: data.topics ?? [],
                    actions: data.actions ?? [],
                    decisions: data.decisions ?? [],
                    needsCheck: data.needsCheck ?? data.needs_check ?? [],
                    topicSections: data.topicSections ?? data.topic_sections ?? [],
                    speakerContextSummaries: data.speakerContextSummaries ?? data.speaker_context_summaries ?? [],
                    participantSummaries: data.participantSummaries ?? data.participant_summaries ?? [],
                    generationStatus: data.generationStatus ?? data.generation_status ?? { summary: 'completed' },
                    transcriptEditMeta: {
                        ...(currentMeeting.transcriptEditMeta ?? {}),
                        summaryOutdated: false,
                        topicSectionsOutdated: false,
                        speakerContextOutdated: false,
                    },
                    outputFiles: data.outputs ?? currentMeeting.outputFiles,
                };
            }, targetMeeting.id);
            if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
            if (inputChangedBeforeSave) {
                setNoticeMessage('');
                showDetailError('summary', '회의 정보나 대화록이 바뀌어 이번 전체 요약은 저장하지 않았습니다. 다시 정리해 주세요.');
                return;
            }
            if (searchQuery.trim()) {
                setSearchQuery('');
            }
            setOrganizeTab('summary');
            window.requestAnimationFrame(() => {
                if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
                document.querySelector('[data-summary-section="overview"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
            const nextSummaryStatus = data.generationStatus?.summary ?? data.generation_status?.summary;
            const nextNoticeMessage = nextSummaryStatus === 'skipped'
                ? '요약 AI가 준비되지 않아 대화록만 유지했습니다.'
                : summaryRegenerationWillResetDerived
                    ? '전체 요약을 정리했습니다. 아래 정리도 다시 해 주세요.'
                    : '전체 요약을 정리했습니다.';
            setNoticeMessage(nextNoticeMessage);
            if (data.export_error && currentSelectedMeetingIdRef.current === targetMeeting.id) {
                showDetailError('summary', data.export_error, 'warning');
            }
        } catch (error) {
            const preparationPending = isGenerationPreparation(error);
            const nextState = isGenerationInputChanged(error)
                ? 'not_started'
                : hadCompletedSummaryBeforeRequest ? 'completed' : preparationPending ? 'not_started' : 'failed';
            await updateSelectedMeeting(currentMeeting => ({
                generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { summary: nextState }),
            }), targetMeeting.id);
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setNoticeMessage('');
                showDetailError(
                    'summary',
                    preparationPending ? ORGANIZE_PREPARATION_NOTE : describeFailure(error, summaryFailedMessage),
                    preparationPending ? 'warning' : 'error',
                    preparationPending ? 'runtime_preparing' : undefined,
                );
            }
        } finally {
            setGeneratingKind(null);
        }
    };

    const originalDisplaySegments = useMemo(
        () => resolveBaseDisplaySegments(selectedMeeting),
        [selectedMeeting],
    );
    const effectiveStoredDisplaySegments = useMemo(
        () => resolveEffectiveTranscriptSegments(selectedMeeting),
        [selectedMeeting],
    );
    const transcriptEditMeta = selectedMeeting?.transcriptEditMeta ?? {};
    const topicSectionsOutdated = Boolean(transcriptEditMeta.topicSectionsOutdated);
    const speakerContextOutdated = Boolean(transcriptEditMeta.speakerContextOutdated);
    const summaryOutdated = Boolean(transcriptEditMeta.summaryOutdated);
    const summaryGenerationStatus = getSummaryGenerationStatus(selectedMeeting?.generationStatus, selectedMeeting?.summary);
    const topicGenerationStatus = getTopicGenerationStatus(selectedMeeting?.generationStatus, selectedMeeting?.topicSections);
    const meetingReportGenerationStatus = getMeetingReportGenerationStatus(
        selectedMeeting?.generationStatus,
        selectedMeeting?.meetingReport,
    );
    const hasTranscriptData = Boolean(
        (selectedMeeting?.editedDisplaySegments?.length ?? 0)
        || (selectedMeeting?.displaySegments?.length ?? 0)
        || (selectedMeeting?.segments?.length ?? 0),
    );
    const transcriptSpeakerCount = new Set(
        effectiveStoredDisplaySegments
            .map(segment => String(segment.speaker || segment.displaySpeaker || '').trim())
            .filter(Boolean),
    ).size;
    const transcriptLooksSingleSpeaker = hasTranscriptData && transcriptSpeakerCount === 1;
    const summarySkippedForDeferredAnalysis = summaryGenerationStatus === 'skipped'
        && Boolean(selectedMeeting?.summary?.includes('정리는 회의 기록에서 별도로 실행'));
    const diarizationProgressMatchesSelected = Boolean(
        selectedMeeting?.jobId
        && diarizationProgressJobId === selectedMeeting.jobId,
    );
    const diarizationIsRunning = Boolean(
        selectedMeeting?.analysisStatus === 'diarization_in_progress'
        || (
            diarizationProgressMatchesSelected
            && (generatingKind === 'diarization' || diarizationProgress?.active)
        ),
    );
    const diarizationStopRequested = Boolean(diarizationIsRunning && diarizationProgress?.status === 'stopping');
    const diarizationStopAction = stoppingDiarizationAction ?? diarizationProgress?.action;
    const diarizationStopLabel = diarizationStopAction === 'cancel' ? '취소 중' : '중지 중';
    const diarizationApplied = selectedMeeting?.diarizationApplied;
    const diarizationRetryable = Boolean(
        selectedMeeting?.diarizationSkipped
        && (
            selectedMeeting?.diarizationSkipReason === 'runtime_error'
            || selectedMeeting?.diarizationSkipReason === 'model_not_ready'
        )
        && audioAvailability === 'available',
    );
    const diarizationNeedsSourceAudio = Boolean(
        selectedMeeting?.jobId
        && hasTranscriptData
        && !diarizationApplied
        && !selectedMeeting?.diarizationSkipped
        && audioAvailability === 'missing',
    );
    const diarizationStatus = (() => {
        if (!hasTranscriptData) return { label: '대기', tone: 'neutral' };
        if (diarizationStopRequested) return { label: diarizationStopLabel, tone: 'warning' };
        if (diarizationIsRunning) return { label: '진행 중', tone: 'info' };
        if (diarizationRetryable && selectedMeeting?.diarizationSkipReason === 'model_not_ready') return { label: '모델 준비 필요', tone: 'warning' };
        if (diarizationRetryable) return { label: '재실행 필요', tone: 'warning' };
        if (selectedMeeting?.analysisStatus === 'diarization_failed') return { label: '실패', tone: 'warning' };
        if (selectedMeeting?.analysisStatus === 'diarization_stopped') return { label: '중지됨', tone: 'warning' };
        if (selectedMeeting?.diarizationSkipped) return { label: '제외됨', tone: 'warning' };
        if (diarizationApplied === true) return { label: '완료', tone: 'success' };
        if (diarizationNeedsSourceAudio && transcriptLooksSingleSpeaker) return { label: '표식 1명', tone: 'neutral' };
        if (diarizationNeedsSourceAudio) return { label: '재실행 불가', tone: 'neutral' };
        if (audioAvailability === 'checking') return { label: '확인 중', tone: 'info' };
        if (selectedMeeting?.jobId) return { label: '대기', tone: 'neutral' };
        return { label: '대기', tone: 'neutral' };
    })();
    const diarizationStatusTitle = (() => {
        if (selectedMeeting?.analysisStatus === 'diarization_failed') {
            return '참석자 구분 중 오류가 발생했습니다. 대화록은 저장되어 있습니다.';
        }
        if (selectedMeeting?.diarizationSkipped) {
            return toParticipantCopy(selectedMeeting.diarizationSkipMessage || '참석자 구분은 제외하고 대화록을 먼저 저장했습니다.');
        }
        if (diarizationNeedsSourceAudio && transcriptLooksSingleSpeaker) {
            return '대화록의 참석자 표식이 1명입니다. 추가 구분이 필요하면 원본 음성을 보관한 상태로 다시 분석해 주세요.';
        }
        if (diarizationNeedsSourceAudio) {
            return '저장된 음성 파일이 없어 참석자 구분을 다시 실행할 수 없습니다.';
        }
        if (selectedMeeting?.diarizationDeferred && !selectedMeeting.diarizationApplied) {
            return toParticipantCopy(selectedMeeting.diarizationDeferMessage || '대화록은 저장되었습니다. 필요할 때 참석자 구분을 실행하세요.');
        }
        return undefined;
    })();
    const canGenerateSummary = Boolean(selectedMeeting?.jobId && hasTranscriptData);
    const canGenerateDiarization = !detailLocked && Boolean(
        selectedMeeting?.jobId
        && hasTranscriptData
        && !selectedMeeting?.diarizationApplied
        && (!selectedMeeting?.diarizationSkipped || diarizationRetryable)
        && selectedMeeting?.analysisStatus !== 'diarization_in_progress'
        && audioAvailability === 'available'
    );
    const canGenerateTopicSections = Boolean(selectedMeeting?.jobId && hasTranscriptData && summaryGenerationStatus !== 'skipped');
    const speakerGenerationStatus = getSpeakerGenerationStatus(
        selectedMeeting?.generationStatus,
        selectedMeeting?.speakerContextSummaries,
    );
    const baseCanCreateSpeakerContext = canGenerateSpeakerContextFromState(
        selectedMeeting?.generationStatus,
        selectedMeeting?.topicSections,
    );
    const canCreateSpeakerContext = baseCanCreateSpeakerContext && !topicSectionsOutdated;
    const summaryModelUnavailable = !initialModelStatusPending && !summaryRuntimeCanAutoStart && (
        summaryModelReady === false
        || (summaryModelReady !== true && summaryGenerationStatus === 'skipped')
    );
    const canOpenOrganizeTab = hasTranscriptData;
    const organizeTabDisabledMessage = !hasTranscriptData
        ? '대화록이 있어야 기록 정리를 사용할 수 있습니다.'
        : '';
    const organizeModelGuidanceMessage = summaryModelMessage || '요약 모델이 준비되면 전체 요약과 주제별 정리를 실행할 수 있습니다.';
    // A failure on a missing model or summary program says "설정에서 … 준비"; its status line gets the way there.
    // The 기록 정리 tab already shows 모델 준비 on its own banner while the summary model is unavailable.
    const detailErrorNeedsModelSetup = (place: DetailErrorPlace): boolean => Boolean(
        onOpenSettings && detailError?.place === place
        && detailError.message.includes('설정에서') && /모델|요약 프로그램/.test(detailError.message)
        && !(place === 'summary' && summaryModelUnavailable),
    );
    const placedDetailError = (place: DetailErrorPlace): DetailStatus | null => (
        detailError?.place === place ? { tone: detailError.tone, text: detailError.message } : null
    );
    const renderModelSetupAction = (place: DetailErrorPlace) => (detailErrorNeedsModelSetup(place) ? (
        <Button variant="ghost" className="ml-2 h-6 px-2 text-xs" onClick={onOpenSettings}>
            모델 준비
        </Button>
    ) : undefined);
    const canRunSummaryGeneration = canGenerateSummary && !initialModelStatusPending && !summaryModelUnavailable;
    const canRunTopicGeneration = canGenerateTopicSections && !initialModelStatusPending && !summaryModelUnavailable && !summaryOutdated;
    const canRunSpeakerContextGeneration = canRunTopicGeneration && canCreateSpeakerContext;
    const summaryRegenerationWillResetDerived = Boolean(
        selectedMeeting?.topicSections?.length
        || selectedMeeting?.speakerContextSummaries?.length
        || selectedMeeting?.participantSummaries?.length
        || selectedMeeting?.meetingReport?.content?.trim(),
    );

    useEffect(() => {
        if (detailTab === 'script' || canOpenOrganizeTab) return;
        setDetailTab('script');
    }, [canOpenOrganizeTab, detailTab]);

    const handleGenerateTopicSections = async () => {
        if (generatingKind !== null || topicGenerationStatus === 'generating') return;
        if (!ensureNoUnsavedDraftChanges('정리 실행', 'summary')) return;
        if (!canRunTopicGeneration || !selectedMeeting?.jobId) {
            setNoticeMessage('');
            showDetailError('summary', summaryModelUnavailable ? organizeModelGuidanceMessage : hasTranscriptData ? '분석 원본이 있어야 주제별 정리를 할 수 있습니다.' : '대화록이 있어야 주제별 정리를 할 수 있습니다.');
            return;
        }

        const targetMeeting = selectedMeeting;
        const targetJobId = selectedMeeting.jobId;
        const inputFingerprint = buildGenerationInputFingerprint(targetMeeting);
        const hadCompletedTopicSectionsBeforeRequest = topicGenerationStatus === 'completed'
            && Boolean(targetMeeting.topicSections?.some(section => section.topic?.trim()));
        try {
            clearDetailError();
            setNoticeMessage('');
            setTopicGenerationIntent({ meetingId: targetMeeting.id, intent: 'all' });
            setGeneratingKind('topicSections');
            startGenerationClock(targetMeeting.id, 'topicSections');
            setLocalGenerationStatus(targetMeeting.id, 'topicSections', 'generating');
            const response = await requestMeetingOutputMutation(targetMeeting.id, targetJobId, 'generate-topic-sections', targetMeeting);
            if (!response.ok) throw await readGenerationResponseError(response, `주제별 정리를 만들지 못했습니다. ${ORGANIZE_RETRY_STEP}`);

            const data = await response.json() as GenerateTopicSectionsResponse;
            let inputChangedBeforeSave = false;
            await updateSelectedMeeting(currentMeeting => {
                const inputChangedSinceRequest = buildGenerationInputFingerprint(currentMeeting) !== inputFingerprint;
                if (inputChangedSinceRequest) {
                    inputChangedBeforeSave = true;
                    return {
                        generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { topicSections: 'not_started' }),
                        transcriptEditMeta: buildTranscriptOutdatedMeta(currentMeeting, Boolean(currentMeeting.transcriptEditMeta?.edited || currentMeeting.editedDisplaySegments?.length)),
                    };
                }
                return {
                    topics: data.topics ?? currentMeeting.topics ?? [],
                    topicSections: data.topicSections ?? data.topic_sections ?? [],
                    speakerContextSummaries: data.speakerContextSummaries ?? data.speaker_context_summaries ?? [],
                    participantSummaries: data.participantSummaries ?? data.participant_summaries ?? [],
                    generationStatus: data.generationStatus ?? data.generation_status ?? { topicSections: 'completed' },
                    transcriptEditMeta: {
                        ...(currentMeeting.transcriptEditMeta ?? {}),
                        topicSectionsOutdated: false,
                        speakerContextOutdated: false,
                    },
                    outputFiles: data.outputs ?? currentMeeting.outputFiles,
                };
            }, targetMeeting.id);
            if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
            if (inputChangedBeforeSave) {
                setNoticeMessage('');
                showDetailError('summary', '회의 정보나 대화록이 바뀌어 이번 주제별 정리는 저장하지 않았습니다. 다시 정리해 주세요.');
                return;
            }
            if (searchQuery.trim()) {
                setSearchQuery('');
            }
            const firstTopic = (data.topicSections ?? data.topic_sections ?? [])[0]?.topic;
            if (firstTopic) {
                setSelectedTopicKey(normalizeTopicKey(firstTopic));
            }
            setOrganizeTab('topics');
            window.requestAnimationFrame(() => {
                if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
                topicSectionsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
            setNoticeMessage('주제별 정리를 완료했습니다.');
            if (data.export_error && currentSelectedMeetingIdRef.current === targetMeeting.id) {
                showDetailError('summary', data.export_error, 'warning');
            }
        } catch (error) {
            const preparationPending = isGenerationPreparation(error);
            const nextState = isGenerationInputChanged(error)
                ? 'not_started'
                : hadCompletedTopicSectionsBeforeRequest ? 'completed' : preparationPending ? 'not_started' : 'failed';
            await updateSelectedMeeting(currentMeeting => ({
                generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { topicSections: nextState }),
            }), targetMeeting.id);
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setNoticeMessage('');
                showDetailError(
                    'summary',
                    preparationPending ? ORGANIZE_PREPARATION_NOTE : describeFailure(error, '주제별 정리를 만들지 못했습니다.'),
                    preparationPending ? 'warning' : 'error',
                    preparationPending ? 'runtime_preparing' : undefined,
                );
            }
        } finally {
            setTopicGenerationIntent(null);
            setGeneratingKind(null);
        }
    };

    const handleGenerateCustomTopicSection = async () => {
        const topicTitle = customTopicTitle.trim();
        if (generatingKind !== null || topicGenerationStatus === 'generating') return;
        if (!ensureNoUnsavedDraftChanges('정리 실행', 'summary')) return;
        if (!topicTitle) {
            setNoticeMessage('');
            showDetailError('summary', '추가로 정리할 주제 제목을 입력해 주세요.');
            return;
        }
        if (!canRunTopicGeneration || !selectedMeeting?.jobId) {
            setNoticeMessage('');
            showDetailError('summary', summaryModelUnavailable ? organizeModelGuidanceMessage : hasTranscriptData ? '분석 원본이 있어야 주제별 정리를 할 수 있습니다.' : '대화록이 있어야 주제별 정리를 할 수 있습니다.');
            return;
        }

        const targetMeeting = selectedMeeting;
        const targetJobId = selectedMeeting.jobId;
        const inputFingerprint = buildGenerationInputFingerprint(targetMeeting);
        const hadCompletedTopicSectionsBeforeRequest = getTopicGenerationStatus(targetMeeting.generationStatus, targetMeeting.topicSections) === 'completed'
            && (targetMeeting.topicSections?.filter(section => section.topic?.trim()).length ?? 0) >= 1;
        try {
            clearDetailError();
            setNoticeMessage('');
            setTopicGenerationIntent({ meetingId: targetMeeting.id, intent: 'custom' });
            setGeneratingKind('topicSections');
            startGenerationClock(targetMeeting.id, 'topicSections');
            setLocalGenerationStatus(targetMeeting.id, 'topicSections', 'generating');
            const response = await requestMeetingOutputMutation(targetMeeting.id, targetJobId, 'generate-topic-section', {
                ...targetMeeting,
                topicTitle,
            });
            if (!response.ok) throw await readGenerationResponseError(response, `추가 주제 정리를 만들지 못했습니다. ${ORGANIZE_RETRY_STEP}`);

            const data = await response.json() as GenerateTopicSectionsResponse;
            let inputChangedBeforeSave = false;
            await updateSelectedMeeting(currentMeeting => {
                const inputChangedSinceRequest = buildGenerationInputFingerprint(currentMeeting) !== inputFingerprint;
                if (inputChangedSinceRequest) {
                    inputChangedBeforeSave = true;
                    return {
                        generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { topicSections: 'not_started' }),
                        transcriptEditMeta: buildTranscriptOutdatedMeta(currentMeeting, Boolean(currentMeeting.transcriptEditMeta?.edited || currentMeeting.editedDisplaySegments?.length)),
                    };
                }
                return {
                    topics: data.topics ?? currentMeeting.topics ?? [],
                    topicSections: data.topicSections ?? data.topic_sections ?? currentMeeting.topicSections ?? [],
                    speakerContextSummaries: data.speakerContextSummaries ?? data.speaker_context_summaries ?? [],
                    participantSummaries: data.participantSummaries ?? data.participant_summaries ?? [],
                    generationStatus: data.generationStatus ?? data.generation_status ?? { topicSections: 'completed' },
                    transcriptEditMeta: {
                        ...(currentMeeting.transcriptEditMeta ?? {}),
                        topicSectionsOutdated: false,
                        speakerContextOutdated: false,
                    },
                    outputFiles: data.outputs ?? currentMeeting.outputFiles,
                };
            }, targetMeeting.id);
            if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
            if (inputChangedBeforeSave) {
                setNoticeMessage('');
                showDetailError('summary', '회의 정보나 대화록이 바뀌어 이번 추가 주제 정리는 저장하지 않았습니다. 다시 정리해 주세요.');
                return;
            }
            if (searchQuery.trim()) {
                setSearchQuery('');
            }
            setCustomTopicTitle('');
            setSelectedTopicKey(normalizeTopicKey(topicTitle));
            setOrganizeTab('topics');
            setNoticeMessage(`"${topicTitle}" 주제를 추가로 정리했습니다.`);
            if (data.export_error && currentSelectedMeetingIdRef.current === targetMeeting.id) {
                showDetailError('summary', data.export_error, 'warning');
            }
        } catch (error) {
            const preparationPending = isGenerationPreparation(error);
            const nextState = isGenerationInputChanged(error) ? 'not_started' : preparationPending ? 'not_started' : 'failed';
            await updateSelectedMeeting(currentMeeting => ({
                generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, {
                    topicSections: hadCompletedTopicSectionsBeforeRequest ? 'completed' : nextState,
                }),
            }), targetMeeting.id);
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setNoticeMessage('');
                showDetailError(
                    'summary',
                    preparationPending ? ORGANIZE_PREPARATION_NOTE : describeFailure(error, '추가 주제 정리를 만들지 못했습니다.'),
                    preparationPending ? 'warning' : 'error',
                    preparationPending ? 'runtime_preparing' : undefined,
                );
            }
        } finally {
            setTopicGenerationIntent(null);
            setGeneratingKind(null);
        }
    };

    const handleGenerateSpeakerContext = async () => {
        if (generatingKind !== null || speakerGenerationStatus === 'generating') return;
        if (!ensureNoUnsavedDraftChanges('정리 실행', 'summary')) return;
        if (!canRunTopicGeneration || !selectedMeeting?.jobId) {
            setNoticeMessage('');
            showDetailError('summary', summaryModelUnavailable ? organizeModelGuidanceMessage : hasTranscriptData ? '분석 원본이 있어야 참석자별 정리를 할 수 있습니다.' : '대화록이 있어야 참석자별 정리를 할 수 있습니다.');
            return;
        }
        if (!canCreateSpeakerContext) {
            setNoticeMessage('');
            showDetailError('summary', '참석자별 정리 전에 주제별 정리를 먼저 해 주세요.');
            return;
        }

        const targetMeeting = selectedMeeting;
        const targetJobId = selectedMeeting.jobId;
        const inputFingerprint = buildGenerationInputFingerprint(targetMeeting);
        const hadCompletedSpeakerContextBeforeRequest = speakerGenerationStatus === 'completed'
            && Boolean(targetMeeting.speakerContextSummaries?.length || targetMeeting.participantSummaries?.length);
        try {
            clearDetailError();
            setNoticeMessage('');
            setGeneratingKind('speakerContextSummaries');
            startGenerationClock(targetMeeting.id, 'speakerContextSummaries');
            setLocalGenerationStatus(targetMeeting.id, 'speakerContextSummaries', 'generating');
            const response = await requestMeetingOutputMutation(targetMeeting.id, targetJobId, 'generate-speaker-context', targetMeeting);
            if (!response.ok) throw await readGenerationResponseError(response, `참석자별 정리를 만들지 못했습니다. ${ORGANIZE_RETRY_STEP}`);

            const data = await response.json() as GenerateSpeakerContextResponse;
            let inputChangedBeforeSave = false;
            await updateSelectedMeeting(currentMeeting => {
                const inputChangedSinceRequest = buildGenerationInputFingerprint(currentMeeting) !== inputFingerprint;
                if (inputChangedSinceRequest) {
                    inputChangedBeforeSave = true;
                    return {
                        generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { speakerContextSummaries: 'not_started' }),
                        transcriptEditMeta: buildTranscriptOutdatedMeta(currentMeeting, Boolean(currentMeeting.transcriptEditMeta?.edited || currentMeeting.editedDisplaySegments?.length)),
                    };
                }
                return {
                    speakerContextSummaries: data.speakerContextSummaries ?? data.speaker_context_summaries ?? [],
                    participantSummaries: data.participantSummaries ?? data.participant_summaries ?? currentMeeting.participantSummaries ?? [],
                    generationStatus: data.generationStatus ?? data.generation_status ?? { speakerContextSummaries: 'completed' },
                    transcriptEditMeta: {
                        ...(currentMeeting.transcriptEditMeta ?? {}),
                        speakerContextOutdated: false,
                    },
                    outputFiles: data.outputs ?? currentMeeting.outputFiles,
                };
            }, targetMeeting.id);
            if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
            if (inputChangedBeforeSave) {
                setNoticeMessage('');
                showDetailError('summary', '회의 정보나 대화록이 바뀌어 이번 참석자별 정리는 저장하지 않았습니다. 다시 정리해 주세요.');
                return;
            }
            if (searchQuery.trim()) {
                setSearchQuery('');
            }
            setOrganizeTab('speakers');
            window.requestAnimationFrame(() => {
                if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
                speakerSummarySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
            setNoticeMessage('참석자별 정리를 완료했습니다.');
            if (data.export_error && currentSelectedMeetingIdRef.current === targetMeeting.id) {
                showDetailError('summary', data.export_error, 'warning');
            }
        } catch (error) {
            const preparationPending = isGenerationPreparation(error);
            const nextState = isGenerationInputChanged(error)
                ? 'not_started'
                : hadCompletedSpeakerContextBeforeRequest ? 'completed' : preparationPending ? 'not_started' : 'failed';
            await updateSelectedMeeting(currentMeeting => ({
                generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { speakerContextSummaries: nextState }),
            }), targetMeeting.id);
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setNoticeMessage('');
                showDetailError(
                    'summary',
                    preparationPending ? ORGANIZE_PREPARATION_NOTE : describeFailure(error, '참석자별 정리를 만들지 못했습니다.'),
                    preparationPending ? 'warning' : 'error',
                    preparationPending ? 'runtime_preparing' : undefined,
                );
            }
        } finally {
            setGeneratingKind(null);
        }
    };

    const handleGenerateMeetingReport = async () => {
        if (generatingKind !== null || meetingReportGenerationStatus === 'generating') return;
        if (!ensureNoUnsavedDraftChanges('보고서 생성', 'report')) return;
        if (!canRunMeetingReportGeneration || !selectedMeeting?.jobId) {
            setNoticeMessage('');
            const reportGenerationBlockedMessage = summaryModelUnavailable
                ? organizeModelGuidanceMessage
                : !selectedMeeting?.jobId
                    ? '이 회의록은 분석 결과와 연결되어 있지 않아 보고서를 생성할 수 없습니다.'
                    : summaryGenerationStatus !== 'completed' || !selectedMeeting?.summary?.trim() || summarySkippedForDeferredAnalysis
                        ? '기록 정리 탭의 전체 요약을 먼저 완료한 뒤 보고서를 생성할 수 있습니다.'
                        : summaryOutdated
                            ? '전체 요약을 다시 정리한 뒤 보고서를 생성할 수 있습니다.'
                            : topicSectionsOutdated
                                ? '주제별 정리를 다시 한 뒤 보고서를 생성할 수 있습니다.'
                                : speakerContextOutdated
                                    ? '참석자별 정리를 다시 한 뒤 보고서를 생성할 수 있습니다.'
                                    : '보고서를 생성할 수 없습니다. 기록 정리 상태를 확인해 주세요.';
            showDetailError('report', reportGenerationBlockedMessage);
            return;
        }

        const targetMeeting = selectedMeeting;
        const targetJobId = selectedMeeting.jobId;
        const inputFingerprint = buildReportGenerationInputFingerprint(targetMeeting);
        const hadCompletedMeetingReportBeforeRequest = meetingReportGenerationStatus === 'completed'
            && Boolean(targetMeeting.meetingReport?.content?.trim() || targetMeeting.meetingReport?.sections?.length);
        try {
            clearDetailError();
            setNoticeMessage('');
            setGeneratingKind('meetingReport');
            startGenerationClock(targetMeeting.id, 'meetingReport');
            setLocalGenerationStatus(targetMeeting.id, 'meetingReport', 'generating');
            const response = await requestMeetingOutputMutation(targetMeeting.id, targetJobId, 'generate-report', targetMeeting);
            if (!response.ok) throw await readGenerationResponseError(response, '보고서를 만들지 못했습니다. 잠시 뒤 다시 생성해 주세요.');

            const data = await response.json() as GenerateReportResponse;
            let inputChangedBeforeSave = false;
            await updateSelectedMeeting(currentMeeting => {
                const inputChangedSinceRequest = buildReportGenerationInputFingerprint(currentMeeting) !== inputFingerprint;
                if (inputChangedSinceRequest) {
                    inputChangedBeforeSave = true;
                    return {
                        generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { meetingReport: 'not_started' }),
                    };
                }
                return {
                    meetingReport: data.meetingReport ?? data.meeting_report,
                    generationStatus: data.generationStatus ?? data.generation_status ?? { meetingReport: 'completed' },
                    outputFiles: data.outputs ?? currentMeeting.outputFiles,
                };
            }, targetMeeting.id);
            if (currentSelectedMeetingIdRef.current !== targetMeeting.id) return;
            if (inputChangedBeforeSave) {
                setNoticeMessage('');
                showDetailError('report', '회의 정보나 정리 내용이 바뀌어 이번 보고서는 저장하지 않았습니다. 다시 생성해 주세요.');
                return;
            }
            if (searchQuery.trim()) {
                setSearchQuery('');
            }
            setDetailTab('report');
            setNoticeMessage('회의록 보고서를 생성했습니다.');
            if (data.export_error && currentSelectedMeetingIdRef.current === targetMeeting.id) {
                showDetailError('report', data.export_error, 'warning');
            }
        } catch (error) {
            const preparationPending = isGenerationPreparation(error);
            const nextState = isGenerationInputChanged(error)
                ? 'not_started'
                : hadCompletedMeetingReportBeforeRequest ? 'completed' : preparationPending ? 'not_started' : 'failed';
            await updateSelectedMeeting(currentMeeting => ({
                generationStatus: normalizeGenerationStatus(currentMeeting.generationStatus, { meetingReport: nextState }),
            }), targetMeeting.id);
            if (currentSelectedMeetingIdRef.current === targetMeeting.id) {
                setNoticeMessage('');
                showDetailError(
                    'report',
                    preparationPending ? REPORT_PREPARATION_NOTE : describeFailure(error, '보고서를 만들지 못했습니다.'),
                    preparationPending ? 'warning' : 'error',
                    preparationPending ? 'runtime_preparing' : undefined,
                );
            }
        } finally {
            setGeneratingKind(null);
        }
    };

    const contentQuery = useMemo(() => searchQuery.trim().toLowerCase(), [searchQuery]);
    const renderSearchText = React.useCallback((text: string | null | undefined) => (
        highlightSearchText(String(text ?? ''), searchQuery)
    ), [searchQuery]);
    const hasGeneratedSummary = summaryGenerationStatus === 'completed'
        && Boolean(selectedMeeting?.summary?.trim())
        && !summarySkippedForDeferredAnalysis;
    const hasOrganizedContent = hasOrganizedMeetingContent(selectedMeeting, summarySkippedForDeferredAnalysis);
    // The natural moment to mention the summary model: a transcript is ready and nothing could be organized yet.
    // It goes away once the model is ready or the meeting has organized content.
    // A skipped summary stores its reason as the summary text, which is not organized content.
    const hasOrganizedResult = hasOrganizedMeetingContent(selectedMeeting,
        summarySkippedForDeferredAnalysis || summaryGenerationStatus === 'skipped');
    // Only when the engine itself reported no usable model: a page that cannot reach it does not blame the model.
    // The 기록 정리 tab has its own 모델 필요 banner, so the hint steps aside there.
    const showSummaryModelHint = Boolean(onOpenSettings) && hasTranscriptData && summaryModelUnavailable
        && summaryModelReady === false && summaryGenerationStatus !== 'generating' && !hasOrganizedResult
        && detailTab !== 'summary';
    const hasGeneratedMeetingReport = Boolean(
        selectedMeeting?.meetingReport?.content?.trim()
        || selectedMeeting?.meetingReport?.sections?.length,
    );
    const meetingReportTemplateName = getMeetingReportTemplateName(selectedMeeting);
    const reportMatchesCurrentTemplate = !selectedMeeting?.meetingReport?.templateId
        || selectedMeeting.meetingReport.templateId === reportOutputTemplate.id;
    const reportHasCurrentOrganizedRecord = hasGeneratedSummary
        && !summaryOutdated
        && !topicSectionsOutdated
        && !speakerContextOutdated;
    const meetingReportIsGenerating = meetingReportGenerationStatus === 'generating';
    const meetingReportGenerationFailed = meetingReportGenerationStatus === 'failed';
    const meetingReportIsStoredButNotCurrent = hasGeneratedMeetingReport
        && (
            meetingReportGenerationStatus !== 'completed'
            || !reportHasCurrentOrganizedRecord
            || !reportMatchesCurrentTemplate
        );
    const organizeOutputIsGenerating = summaryGenerationStatus === 'generating'
        || topicGenerationStatus === 'generating'
        || speakerGenerationStatus === 'generating';
    const selectedMeetingKeyTerms = getMeetingKeyTerms(selectedMeeting?.termGlossaries);
    const canOpenReportTab = hasTranscriptData;
    const canRunMeetingReportGeneration = reportHasCurrentOrganizedRecord
        && !initialModelStatusPending
        && !summaryModelUnavailable
        && Boolean(selectedMeeting?.jobId);
    const reportTabDisabledMessage = canOpenReportTab ? '회의록 보고서' : '대화록이 있어야 보고서를 사용할 수 있습니다.';
    const appliedContextLabel = activeContextTemplate.id !== 'general' && hasGeneratedSummary && !summaryOutdated
        ? activeContextTemplate.name
        : '';
    const detailKeyboardTabs: KeyboardTabTarget<MeetingDetailTab>[] = [
        { value: 'script', id: 'meeting-detail-tab-script', select: () => setDetailTab('script') },
        { value: 'summary', id: 'meeting-detail-tab-summary', disabled: !canOpenOrganizeTab, select: () => setDetailTab('summary') },
        { value: 'report', id: 'meeting-detail-tab-report', disabled: !canOpenReportTab, select: () => setDetailTab('report') },
    ];
    const organizeKeyboardTabs: KeyboardTabTarget<OrganizeTab>[] = [
        { value: 'summary', id: 'organize-mode-tab-summary', select: () => setOrganizeTab('summary') },
        { value: 'topics', id: 'organize-mode-tab-topics', select: () => setOrganizeTab('topics') },
        { value: 'speakers', id: 'organize-mode-tab-speakers', select: () => setOrganizeTab('speakers') },
    ];
    const handleDetailTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
        handleKeyboardTabNavigation(event, detailKeyboardTabs, detailTab);
    };
    const handleOrganizeTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
        handleKeyboardTabNavigation(event, organizeKeyboardTabs, organizeTab);
    };

    useEffect(() => {
        if (detailTab !== 'report' || canOpenReportTab) return;
        setDetailTab(canOpenOrganizeTab ? 'summary' : 'script');
    }, [canOpenOrganizeTab, canOpenReportTab, detailTab]);

    const summaryMatches = hasGeneratedSummary
        && (!contentQuery || Boolean(selectedMeeting?.summary.toLowerCase().includes(contentQuery)));
    const allTopics = useMemo(
        () => getDisplayTopics(selectedMeeting?.topics, selectedMeeting?.topicSections),
        [selectedMeeting],
    );
    const visibleTopics = useMemo(
        () => allTopics.filter(topic => !contentQuery || topic.toLowerCase().includes(contentQuery)),
        [allTopics, contentQuery],
    );
    const topicSectionKeySet = useMemo(
        () => new Set((selectedMeeting?.topicSections ?? []).map(section => normalizeTopicKey(section.topic ?? '')).filter(Boolean)),
        [normalizeTopicKey, selectedMeeting?.topicSections],
    );
    const visibleTopicSections = useMemo(
        () => selectedMeeting?.topicSections?.filter(section => !contentQuery || [
            section.topic,
            section.summary,
            ...(section.evidence ?? []),
        ].join(' ').toLowerCase().includes(contentQuery)) ?? [],
        [contentQuery, selectedMeeting],
    );
    const visibleTopicSectionTopics = useMemo(
        () => visibleTopicSections
            .map(section => section.topic ?? '')
            .filter(topic => Boolean(normalizeTopicKey(topic))),
        [normalizeTopicKey, visibleTopicSections],
    );
    const displayedTopicSections = useMemo(
        () => selectedTopicKey
            ? visibleTopicSections.filter(section => normalizeTopicKey(section.topic ?? '') === selectedTopicKey)
            : visibleTopicSections,
        [normalizeTopicKey, selectedTopicKey, visibleTopicSections],
    );
    const speakersInTranscript = useMemo(() => {
        const speakerSet = new Set<string>();
        [...(selectedMeeting?.segments ?? []), ...(selectedMeeting?.displaySegments ?? []), ...(selectedMeeting?.editedDisplaySegments ?? [])].forEach(segment => {
            if (segment.speaker) speakerSet.add(segment.speaker);
        });
        return Array.from(speakerSet).sort((a, b) => a.localeCompare(b, 'ko'));
    }, [selectedMeeting]);
    const defaultSpeakerNameMap = useMemo(
        () => Object.fromEntries(speakersInTranscript.map((speaker, index) => [speaker, `참석자${String(index + 1).padStart(2, '0')}`])),
        [speakersInTranscript],
    );
    const defaultSpeakerName = React.useCallback((speaker: string, fallback?: string) => {
        const speakerNumber = String(speaker || '').match(/^SPEAKER[_\s-]?(\d+)$/i);
        if (speakerNumber) return defaultParticipantLabel(speaker);
        const koreanSpeakerNumber = String(speaker || fallback || '').match(/^화자(\d+)$/);
        if (koreanSpeakerNumber) return defaultParticipantLabel(String(speaker || fallback || ''));
        const normalizedFallback = String(fallback || '').trim();
        const fallbackNumber = normalizedFallback.match(/^SPEAKER[_\s-]?(\d+)$/i);
        if (fallbackNumber) return defaultParticipantLabel(normalizedFallback);
        const fallbackKoreanNumber = normalizedFallback.match(/^화자(\d+)$/);
        if (fallbackKoreanNumber) return defaultParticipantLabel(normalizedFallback);
        if (speaker && defaultSpeakerNameMap[speaker]) return defaultSpeakerNameMap[speaker];
        return normalizedFallback || speaker || '참석자';
    }, [defaultSpeakerNameMap]);
    const resolveSpeakerName = React.useCallback((speaker: string, fallback?: string) => {
        return selectedMeeting?.speakerLabels?.[speaker] || defaultSpeakerName(speaker, fallback);
    }, [defaultSpeakerName, selectedMeeting?.speakerLabels]);
    const replaceSpeakerLabelsInText = React.useCallback((text: string) => {
        const labels = selectedMeeting?.speakerLabels;
        if (!labels) return text;

        return Object.entries(labels)
            .filter(([, label]) => Boolean(label?.trim()))
            .sort(([left], [right]) => right.length - left.length)
            .reduce((currentText, [speaker, label]) => currentText.replaceAll(speaker, label.trim()), text);
    }, [selectedMeeting?.speakerLabels]);
    const actionSpeakerPrefixes = useMemo(() => {
        const labels = selectedMeeting?.speakerLabels ?? {};
        return Array.from(
            new Set([
                ...Object.keys(labels),
                ...Object.values(labels)
                    .map(label => label.trim())
                    .filter(Boolean),
            ]),
        ).sort((left, right) => right.length - left.length);
    }, [selectedMeeting?.speakerLabels]);
    const normalizeActionText = React.useCallback((text: string) => {
        const replaced = replaceSpeakerLabelsInText(text).trim();
        const matchingPrefix = actionSpeakerPrefixes.find(prefix => (
            new RegExp(`^${escapeRegExp(prefix)}\\s*:`).test(replaced)
        ));
        if (matchingPrefix) {
            return replaced.replace(new RegExp(`^${escapeRegExp(matchingPrefix)}\\s*:\\s*`), '').trim();
        }
        return replaced.replace(/^화자\d+\s*:\s*/, '').trim();
    }, [actionSpeakerPrefixes, replaceSpeakerLabelsInText]);
    const speakerContributionLookup = useMemo(() => {
        const statsBySpeaker = new Map<string, Omit<SpeakerContributionStats, 'sharePercent'>>();
        const aliasToSpeakers = new Map<string, Set<string>>();
        let totalChars = 0;

        const addAlias = (alias: string | undefined, speakerKey: string) => {
            const normalizedAlias = String(alias || '').trim();
            if (!normalizedAlias) return;

            const speakers = aliasToSpeakers.get(normalizedAlias) ?? new Set<string>();
            speakers.add(speakerKey);
            aliasToSpeakers.set(normalizedAlias, speakers);
        };

        for (const segment of effectiveStoredDisplaySegments) {
            const text = String(segment.text || '').trim();
            if (!text) continue;

            const charCount = text.length;
            const speaker = String(segment.speaker || '').trim();
            const displaySpeaker = String(segment.displaySpeaker || '').trim();
            const defaultName = defaultSpeakerName(speaker, displaySpeaker);
            const resolvedSpeaker = resolveSpeakerName(speaker, displaySpeaker);
            const speakerKey = speaker || displaySpeaker || resolvedSpeaker;
            if (!speakerKey) continue;
            const aliases = new Set<string | undefined>([
                speaker,
                displaySpeaker,
                defaultName,
                resolvedSpeaker,
                selectedMeeting?.speakerLabels?.[speaker],
                selectedMeeting?.speakerLabels?.[displaySpeaker],
            ]);

            totalChars += charCount;
            const current = statsBySpeaker.get(speakerKey) ?? { turnCount: 0, charCount: 0 };
            statsBySpeaker.set(speakerKey, {
                turnCount: current.turnCount + 1,
                charCount: current.charCount + charCount,
            });
            aliases.forEach(alias => addAlias(alias, speakerKey));
        }

        const statsWithShare = new Map<string, SpeakerContributionStats>();
        statsBySpeaker.forEach((stats, speakerKey) => {
            statsWithShare.set(speakerKey, {
                ...stats,
                sharePercent: totalChars > 0 ? Math.round((stats.charCount / totalChars) * 100) : 0,
            });
        });
        const uniqueAliasToSpeaker = new Map<string, string>();
        aliasToSpeakers.forEach((speakers, alias) => {
            if (speakers.size === 1) {
                const [speakerKey] = Array.from(speakers);
                uniqueAliasToSpeaker.set(alias, speakerKey);
            }
        });

        return { statsBySpeaker: statsWithShare, uniqueAliasToSpeaker };
    }, [defaultSpeakerName, effectiveStoredDisplaySegments, resolveSpeakerName, selectedMeeting?.speakerLabels]);
    const findSpeakerContribution = React.useCallback((aliases: Array<string | undefined>) => {
        for (const alias of aliases) {
            const normalizedAlias = String(alias || '').trim();
            if (!normalizedAlias) continue;
            const directStats = speakerContributionLookup.statsBySpeaker.get(normalizedAlias);
            if (directStats) return directStats;
            const speakerKey = speakerContributionLookup.uniqueAliasToSpeaker.get(normalizedAlias);
            const stats = speakerKey ? speakerContributionLookup.statsBySpeaker.get(speakerKey) : undefined;
            if (stats) return stats;
        }
        return undefined;
    }, [speakerContributionLookup]);
    const formatSpeakerContribution = React.useCallback((stats?: SpeakerContributionStats) => {
        if (!stats || stats.turnCount <= 0) return '';
        const shareLabel = stats.sharePercent <= 0 && stats.charCount > 0 ? '<1%' : `${stats.sharePercent}%`;
        return `발언 ${stats.turnCount}회 · 텍스트 비중 ${shareLabel}`;
    }, []);
    const speakerSummariesForDisplay = useMemo(() => {
        if (selectedMeeting?.speakerContextSummaries?.length) {
            return selectedMeeting.speakerContextSummaries.map((item, index) => {
                const resolvedName = resolveSpeakerName(item.speaker, item.display_name);
                const contribution = findSpeakerContribution([
                    item.speaker,
                    item.display_name,
                    resolvedName,
                    selectedMeeting.speakerLabels?.[item.speaker],
                    item.display_name ? selectedMeeting.speakerLabels?.[item.display_name] : undefined,
                ]);
                return {
                    key: `${item.speaker}-${item.display_name ?? ''}`,
                    name: toParticipantCopy(resolvedName),
                    role: toParticipantCopy(item.role_in_meeting ?? ''),
                    summary: toParticipantCopy(item.summary),
                    keyPoints: (item.key_points ?? []).map(toParticipantCopy),
                    actions: (item.actions ?? []).map(toParticipantCopy),
                    needsCheck: (item.needs_check ?? []).map(toParticipantCopy),
                    sourceSpeaker: item.speaker,
                    contribution,
                    contributionLabel: formatSpeakerContribution(contribution),
                    originalIndex: index,
                };
            }).sort((left, right) => (
                (right.contribution?.charCount ?? 0) - (left.contribution?.charCount ?? 0)
                || left.originalIndex - right.originalIndex
            ));
        }

        return selectedMeeting?.participantSummaries?.map((item, index) => {
            const contribution = findSpeakerContribution([item.participant]);
            const participantName = defaultSpeakerName(item.participant);
            return {
                key: `${item.participant}`,
                name: toParticipantCopy(participantName),
                role: '',
                summary: toParticipantCopy(item.summary),
                keyPoints: (item.key_points ?? []).map(toParticipantCopy),
                actions: (item.actions ?? []).map(toParticipantCopy),
                needsCheck: [],
                sourceSpeaker: item.participant,
                contribution,
                contributionLabel: formatSpeakerContribution(contribution),
                originalIndex: index,
            };
        }).sort((left, right) => (
            (right.contribution?.charCount ?? 0) - (left.contribution?.charCount ?? 0)
            || left.originalIndex - right.originalIndex
        )) ?? [];
    }, [defaultSpeakerName, findSpeakerContribution, formatSpeakerContribution, resolveSpeakerName, selectedMeeting]);
    const filteredSpeakerSummaries = useMemo(
        () => speakerSummariesForDisplay.filter(item => !contentQuery || [
            item.name,
            item.role,
            item.contributionLabel,
            item.summary,
            ...item.keyPoints,
            ...item.needsCheck,
        ].join(' ').toLowerCase().includes(contentQuery)),
        [contentQuery, speakerSummariesForDisplay],
    );
    const speakerSummaryNameCounts = useMemo(() => {
        const counts = new Map<string, number>();
        filteredSpeakerSummaries.forEach(item => {
            counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
        });
        return counts;
    }, [filteredSpeakerSummaries]);
    const getSpeakerSummaryChipLabel = React.useCallback((item: typeof filteredSpeakerSummaries[number]) => (
        (speakerSummaryNameCounts.get(item.name) ?? 0) > 1 && item.sourceSpeaker && item.sourceSpeaker !== item.name
            ? `${item.name} (${item.sourceSpeaker})`
            : item.name
    ), [speakerSummaryNameCounts]);
    const displayActions = useMemo(
        () => selectedMeeting?.actions?.map(action => normalizeActionText(action)) ?? [],
        [normalizeActionText, selectedMeeting?.actions],
    );
    const visibleDecisions = useMemo(
        () => selectedMeeting?.decisions?.filter(item => !contentQuery || item.toLowerCase().includes(contentQuery)) ?? [],
        [contentQuery, selectedMeeting?.decisions],
    );
    const visibleActions = useMemo(
        () => displayActions.filter(action => !contentQuery || action.toLowerCase().includes(contentQuery)),
        [contentQuery, displayActions],
    );
    const visibleSpeakerSummaries = useMemo(
        () => filteredSpeakerSummaries.filter(item => selectedSpeakerSummaryKey === 'all' || item.key === selectedSpeakerSummaryKey),
        [filteredSpeakerSummaries, selectedSpeakerSummaryKey],
    );
    const displaySegments = useMemo(() => {
        return effectiveStoredDisplaySegments.map(segment => ({
            ...segment,
            displaySpeaker: resolveSpeakerName(segment.speaker, segment.displaySpeaker),
        }));
    }, [effectiveStoredDisplaySegments, resolveSpeakerName]);
    // Use entered names until speaker separation can supply the transcript's actual participants.
    const participantNames = useMemo(() => {
        if (selectedMeeting?.diarizationApplied !== true && speakersInTranscript.length < 2) {
            return selectedMeeting?.meetingPurpose ? (selectedMeeting.participants || '').split(/[,\n]/).map(name => name.trim()).filter(Boolean) : [];
        }
        return Array.from(new Set(displaySegments.map(segment => (segment.displaySpeaker || '').trim()).filter(Boolean)));
    }, [displaySegments, selectedMeeting, speakersInTranscript.length]);
    // A full result output list (with `json`) names `audio` only when the engine kept it, so such a
    // record never reserves the row. Partial or older records may have audio: they keep the row's
    // place through the check, showing 음성 없음 rather than collapsing and shifting the tabs up.
    const audioRowMayHaveAudio = !selectedMeeting?.outputFiles?.json || Boolean(selectedMeeting.outputFiles.audio);
    const showAudioRow = Boolean(selectedMeeting);
    const visibleSegments = useMemo(
        () => displaySegments.filter(segment => !contentQuery || [
            segment.speaker,
            segment.displaySpeaker ?? '',
            segment.text,
            segment.start,
            segment.end,
        ].join(' ').toLowerCase().includes(contentQuery)) ?? [],
        [contentQuery, displaySegments],
    );
    const hasCompletedEmptyTopicSections = topicGenerationStatus === 'completed' && !visibleTopicSections.length && Boolean(selectedMeeting?.topicSections);
    const hasCompletedEmptySpeakerContext = speakerGenerationStatus === 'completed' && !visibleSpeakerSummaries.length && Boolean(selectedMeeting?.speakerContextSummaries);
    const hasResultHighlights = Boolean(visibleTopics.length || visibleDecisions.length || visibleActions.length);
    const visibleNeedsCheck = useMemo(
        () => (selectedMeeting?.needsCheck ?? []).filter(item => (
            !isGuidanceNeedsCheckItem(item)
            && (!contentQuery || item.toLowerCase().includes(contentQuery))
        )),
        [contentQuery, selectedMeeting?.needsCheck],
    );
    const hasNeedsCheckContent = Boolean(visibleNeedsCheck.length);
    const isFiltering = Boolean(contentQuery);
    const cleanedSpeakerLabels = useMemo(
        () => Object.fromEntries(
            Object.entries(selectedMeeting?.speakerLabels ?? {})
                .map(([speaker, label]) => [speaker, label.trim()])
                .filter(([, label]) => Boolean(label)),
        ),
        [selectedMeeting?.speakerLabels],
    );
    const cleanedSpeakerLabelDrafts = useMemo(
        () => Object.fromEntries(
            Object.entries(speakerLabelDrafts)
                .map(([speaker, label]) => [speaker, label.trim()])
                .filter(([, label]) => Boolean(label)),
        ),
        [speakerLabelDrafts],
    );
    const hasSpeakerLabelChanges = JSON.stringify(cleanedSpeakerLabels) !== JSON.stringify(cleanedSpeakerLabelDrafts);
    const normalizedTranscriptDrafts = useMemo(
        () => normalizeTranscriptDrafts(transcriptSegmentDrafts),
        [transcriptSegmentDrafts],
    );
    const normalizedVisibleSegments = useMemo(
        () => normalizeTranscriptDrafts(displaySegments),
        [displaySegments],
    );
    const hasTranscriptDraftChanges = isTranscriptEditing
        && !transcriptSegmentsEqual(normalizedTranscriptDrafts, normalizedVisibleSegments);
    const hasMeetingInfoChanges = isEditing && (
        editTitle.trim() !== (selectedMeeting?.title ?? '').trim()
        || editDate.trim() !== (selectedMeeting?.date ?? '').trim()
        || (selectedMeeting ? editMeetingPurpose.trim() !== editableMeetingPurpose(selectedMeeting) : false)
        || (selectedMeeting ? editParticipants.trim() !== editableParticipants(selectedMeeting) : false)
    );
    const hasUnsavedDraftChanges = hasMeetingInfoChanges || hasSpeakerLabelChanges || hasTranscriptDraftChanges;

    useEffect(() => {
        if (!selectedMeeting) return;
        const meetingChanged = hydratedMeetingIdRef.current !== selectedMeeting.id;
        if (meetingChanged || !isEditing) {
            setEditTitle(selectedMeeting.title);
            setEditDate(selectedMeeting.date);
            setEditMeetingPurpose(editableMeetingPurpose(selectedMeeting));
            setEditParticipants(editableParticipants(selectedMeeting));
        }
        if (meetingChanged || !hasSpeakerLabelChanges) {
            setSpeakerLabelDrafts(selectedMeeting.speakerLabels ?? {});
        }
        hydratedMeetingIdRef.current = selectedMeeting.id;
    }, [hasSpeakerLabelChanges, isEditing, selectedMeeting]);

    const confirmDiscardUnsavedChanges = React.useCallback(async (nextMeetingId: string | null) => {
        const currentMeetingId = currentSelectedMeetingIdRef.current;
        if (!currentMeetingId || currentMeetingId === nextMeetingId || !hasUnsavedDraftChanges) return true;

        const shouldDiscard = await appDialog.confirm({
            title: '저장하지 않은 변경을 버리고 이동할까요?',
            description: '이동하면 지금 편집한 내용이 사라집니다.',
            confirmLabel: '버리고 이동',
            cancelLabel: '계속 편집',
            tone: 'danger',
        });
        if (!shouldDiscard) {
            onSelectMeetingId?.(currentMeetingId);
        }
        return shouldDiscard;
    }, [appDialog, hasUnsavedDraftChanges, onSelectMeetingId]);

    useEffect(() => {
        if (!onRegisterLeaveGuard) return;
        onRegisterLeaveGuard(() => confirmDiscardUnsavedChanges(null));
        return () => onRegisterLeaveGuard(null);
    }, [confirmDiscardUnsavedChanges, onRegisterLeaveGuard]);

    useEffect(() => {
        window.dispatchEvent(new CustomEvent('close-guard:state', {
            detail: { source: 'meeting-history', active: hasUnsavedDraftChanges },
        }));
        return () => {
            window.dispatchEvent(new CustomEvent('close-guard:state', {
                detail: { source: 'meeting-history', active: false },
            }));
        };
    }, [hasUnsavedDraftChanges]);

    useEffect(() => {
        const active = Boolean(generatingKind || diarizationProgress?.active);
        window.dispatchEvent(new CustomEvent('backend-task:state', {
            detail: { source: 'meeting-history-generation', active },
        }));
        return () => {
            window.dispatchEvent(new CustomEvent('backend-task:state', {
                detail: { source: 'meeting-history-generation', active: false },
            }));
        };
    }, [diarizationProgress?.active, generatingKind]);

    useEffect(() => {
        if (isTauriRuntime()) return;
        if (!hasUnsavedDraftChanges) return;

        const handleBeforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = '';
        };

        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => window.removeEventListener('beforeunload', handleBeforeUnload);
    }, [hasUnsavedDraftChanges]);

    const ensureNoUnsavedDraftChanges = (actionLabel: string, place: DetailErrorPlace): boolean => {
        if (!hasUnsavedDraftChanges) return true;
        setNoticeMessage('');
        showDetailError(place, `저장되지 않은 변경이 있습니다. ${actionLabel} 전에 변경 내용을 저장하거나 취소해 주세요.`);
        return false;
    };

    const handleStartTranscriptEdit = () => {
        clearDetailError();
        setNoticeMessage('');
        setSearchQuery('');
        setTranscriptSegmentDrafts(displaySegments.map(segment => ({ ...segment })));
        setIsTranscriptEditing(true);
        window.requestAnimationFrame(() => {
            detailSurfaceRef.current?.querySelector<HTMLTextAreaElement>('.script-edit-textarea')?.focus();
        });
    };

    const handleTranscriptDraftChange = (index: number, text: string) => {
        setTranscriptSegmentDrafts(current => current.map((segment, currentIndex) => (
            currentIndex === index ? { ...segment, text } : segment
        )));
    };

    const handleCancelTranscriptEdit = () => {
        setTranscriptSegmentDrafts([]);
        setIsTranscriptEditing(false);
        setNoticeMessage('');
        window.requestAnimationFrame(() => document.getElementById('transcript-edit-trigger')?.focus());
    };

    const handleCopyEditableTranscript = async () => {
        const transcriptText = formatEditableTranscript(displaySegments);
        if (!transcriptText) {
            setNoticeMessage('');
            showDetailError('script', '복사할 대화록이 없습니다.');
            return;
        }

        try {
            clearDetailError();
            setNoticeMessage('');
            await copyTextToClipboard(transcriptText);
            setNoticeMessage('편집용 대화록을 복사했습니다.');
        } catch {
            setNoticeMessage('');
            showDetailError('script', '대화록을 복사하지 못했습니다. 다시 시도해 주세요.');
        }
    };

    const handleRevertTranscript = async () => {
        if (!selectedMeeting?.editedDisplaySegments?.length) return;
        const targetMeetingId = selectedMeeting.id;
        const targetJobId = selectedMeeting.jobId;
        const confirmed = await appDialog.confirm({
            title: '원본 대화록으로 되돌릴까요?',
            description: '직접 고친 대화록 내용이 지워지며, 되돌린 뒤에는 다시 살릴 수 없습니다.',
            confirmLabel: '원본으로 되돌리기',
            tone: 'danger',
        });
        if (!confirmed || currentSelectedMeetingIdRef.current !== targetMeetingId) return;
        try {
            clearDetailError();
            setNoticeMessage('');
            await updateSelectedMeeting(currentMeeting => ({
                editedDisplaySegments: [],
                transcriptEditMeta: buildTranscriptOutdatedMeta(currentMeeting, false),
            }));
            setTranscriptSegmentDrafts([]);
            setIsTranscriptEditing(false);
            // Show the success toast only after the sync: a sync warning already says the edit was saved (N3-DT-5).
            const syncMessage = await syncMeetingOutputRecordSafely(targetMeetingId, targetJobId);
            if (syncMessage && currentSelectedMeetingIdRef.current === targetMeetingId) {
                showDetailError('script', `${syncMessage} 기존 정리 내용은 다시 확인이 필요합니다.`, 'warning');
            } else {
                setNoticeMessage('원본 대화록으로 되돌렸습니다. 기존 정리 내용은 다시 확인이 필요합니다.');
            }
        } catch (error) {
            setNoticeMessage('');
            showDetailError('script', describeFailure(error, '원본 대화록으로 되돌리지 못했습니다.'));
        }
    };

    const handleSaveTranscriptEdit = async () => {
        if (!selectedMeeting) return;
        const targetMeetingId = selectedMeeting.id;
        const targetJobId = selectedMeeting.jobId;
        const normalizedDrafts = normalizeTranscriptDrafts(transcriptSegmentDrafts);
        if (!normalizedDrafts.length) {
            showDetailError('script', '대화록 수정본은 비워둘 수 없습니다.');
            return;
        }

        const normalizedOriginal = normalizeTranscriptDrafts(originalDisplaySegments);
        const hasChanges = !transcriptSegmentsEqual(normalizedDrafts, normalizedOriginal);
        try {
            clearDetailError();
            setNoticeMessage('');
            await updateSelectedMeeting(currentMeeting => (
                hasChanges
                    ? {
                        editedDisplaySegments: normalizedDrafts,
                        transcriptEditMeta: buildTranscriptEditMeta(currentMeeting),
                    }
                    : {
                        editedDisplaySegments: [],
                        transcriptEditMeta: buildTranscriptOutdatedMeta(currentMeeting, false),
                    }
            ));
            setTranscriptSegmentDrafts([]);
            setIsTranscriptEditing(false);
            window.requestAnimationFrame(() => {
                if (currentSelectedMeetingIdRef.current === targetMeetingId) document.getElementById('transcript-edit-trigger')?.focus();
            });
            // Show the success toast only after the sync: a sync warning already says the edit was saved (N3-DT-5).
            const syncMessage = await syncMeetingOutputRecordSafely(targetMeetingId, targetJobId);
            if (syncMessage && currentSelectedMeetingIdRef.current === targetMeetingId) {
                showDetailError('script', syncMessage, 'warning');
            } else {
                setNoticeMessage(hasChanges ? '대화록 수정본을 저장했습니다.' : '수정 내용이 없어 원본 대화록으로 유지했습니다.');
            }
        } catch (error) {
            setNoticeMessage('');
            showDetailError('script', describeFailure(error, '대화록 수정본을 저장하지 못했습니다.'));
        }
    };

    useEffect(() => {
        if (!selectedTopicKey) return;
        if (topicSectionKeySet.has(selectedTopicKey)) return;
        setSelectedTopicKey(null);
    }, [selectedTopicKey, topicSectionKeySet]);

    useEffect(() => {
        if (selectedSpeakerSummaryKey === 'all') return;
        if (filteredSpeakerSummaries.some(item => item.key === selectedSpeakerSummaryKey)) return;
        setSelectedSpeakerSummaryKey('all');
    }, [filteredSpeakerSummaries, selectedSpeakerSummaryKey]);

    useEffect(() => {
        topicSectionRefs.current = {};
    }, [selectedMeeting?.id, visibleTopicSections]);

    const openSpeakerLabelEditor = () => {
        setDetailTab('script');
        setIsSpeakerLabelPanelOpen(true);
        window.requestAnimationFrame(() => {
            speakerLabelsPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            const input = speakerLabelsPanelRef.current?.querySelector('input');
            if (input instanceof HTMLInputElement) {
                input.focus();
            }
        });
    };

    const handleOpenTopicSection = (topic: string) => {
        const nextKey = normalizeTopicKey(topic);
        if (!topicSectionKeySet.has(nextKey)) return;
        setOrganizeTab('topics');
        setSelectedTopicKey(nextKey);
        window.requestAnimationFrame(() => {
            const section = topicSectionRefs.current[nextKey];
            section?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            // The clicked chip unmounts with the summary panel, so move focus to the opened topic.
            const focusTarget = (section?.isConnected ? section.querySelector<HTMLElement>('.topic-section-heading') : null)
                ?? document.getElementById('organize-mode-tab-topics');
            focusTarget?.focus({ preventScroll: true });
        });
    };

    const handleSelectTopic = (topic: string) => {
        const nextKey = normalizeTopicKey(topic);
        if (!topicSectionKeySet.has(nextKey)) return;
        const willSelect = selectedTopicKey !== nextKey;
        setSelectedTopicKey(current => current === nextKey ? null : nextKey);
        if (willSelect) {
            window.requestAnimationFrame(() => {
                topicSectionRefs.current[nextKey]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        }
    };

    const getActionLabel = (status: string): string => (status === 'generating' ? '정리 중' : '정리');
    const summaryActionButtonLabel = summaryGenerationStatus === 'generating'
        ? '정리 중'
        : hasGeneratedSummary
            ? '다시 정리'
            : '정리';
    const summaryActionButtonTitle = summaryGenerationStatus === 'completed' && !summaryOutdated
        ? '현재 정리 맥락으로 전체 요약을 다시 정리'
        : '현재 정리 맥락으로 전체 요약 정리';
    const shouldShowSpeakerAction = speakerGenerationStatus !== 'completed' || speakerContextOutdated || topicSectionsOutdated;
    const hasTopicSectionResults = Boolean(
        selectedMeeting?.topicSections?.some(section => section.topic?.trim() || section.summary?.trim()),
    );
    const canShowCompletedCustomTopicInput = topicGenerationStatus === 'completed' && !topicSectionsOutdated && hasTopicSectionResults;
    const topicActionBlockedMessage = !initialModelStatusPending && !summaryModelUnavailable && !canRunTopicGeneration
        ? summaryOutdated
            ? '전체 요약을 다시 정리한 뒤 주제별 정리를 실행할 수 있습니다.'
            : '전체 요약을 먼저 정리한 뒤 주제별 정리를 실행할 수 있습니다.'
        : '';
    const speakerActionBlockedMessage = !initialModelStatusPending && !summaryModelUnavailable && shouldShowSpeakerAction && !canRunSpeakerContextGeneration
        ? summaryOutdated
            ? '전체 요약을 다시 정리한 뒤 주제별 정리와 참석자별 정리를 실행할 수 있습니다.'
            : topicSectionsOutdated
                ? '주제별 정리를 다시 한 뒤 참석자별 정리를 실행할 수 있습니다.'
                : '주제별 정리를 먼저 하면 참석자별 정리를 실행할 수 있습니다.'
        : '';
    const reportActionBlockedMessage = summaryModelUnavailable
        ? summaryModelMessage || '요약 모델이 준비되면 보고서를 만들 수 있습니다.'
        : !selectedMeeting?.jobId
            ? '이 회의록은 분석 결과와 연결되어 있지 않아 보고서를 생성할 수 없습니다.'
            : !hasGeneratedSummary
                ? '기록 정리 탭의 전체 요약을 먼저 완료한 뒤 보고서를 생성할 수 있습니다.'
                : summaryOutdated
                    ? '전체 요약을 다시 정리한 뒤 보고서를 생성할 수 있습니다.'
                    : topicSectionsOutdated
                        ? '주제별 정리를 다시 한 뒤 보고서를 생성할 수 있습니다.'
                        : speakerContextOutdated
                            ? '참석자별 정리를 다시 한 뒤 보고서를 생성할 수 있습니다.'
                            : '';
    const canShowAnyMeetingReport = hasGeneratedMeetingReport && Boolean(selectedMeeting?.meetingReport);
    const isCurrentTopicGenerationRequest = Boolean(
        topicGenerationIntent?.meetingId
        && selectedMeeting?.id
        && topicGenerationIntent.meetingId === selectedMeeting.id,
    );
    const selectedTopicGenerationIntent = isCurrentTopicGenerationRequest ? topicGenerationIntent?.intent ?? null : null;
    const selectedGeneratingKind = isCurrentTopicGenerationRequest ? generatingKind : null;
    const isOtherMeetingGenerating = generatingKind !== null && !isCurrentTopicGenerationRequest;
    const {
        isTopicGenerationRunning,
        isMainTopicGenerationRunning,
        isCustomTopicGenerationRunning,
    } = getTopicGenerationUiState({
        generatingKind: selectedGeneratingKind,
        topicGenerationStatus,
        topicGenerationIntent: selectedTopicGenerationIntent,
    });
    const shouldShowCustomTopicInput = canShowCompletedCustomTopicInput || isCustomTopicGenerationRunning;
    const customTopicButtonLabel = isCustomTopicGenerationRunning ? '정리 중' : '추가 정리';
    const customTopicButtonTitle = isCustomTopicGenerationRunning
        ? '추가 주제를 정리 중입니다.'
        : isTopicGenerationRunning || isOtherMeetingGenerating
            ? '다른 정리가 진행 중입니다.'
            : summaryModelUnavailable
                ? organizeModelGuidanceMessage
                : canRunTopicGeneration
                    ? '입력한 주제로 추가 정리'
                    : '전체 요약을 먼저 정리해 주세요.';
    const customTopicButtonAriaLabel = isCustomTopicGenerationRunning ? '추가 주제 정리 중' : '주제 추가 정리';
    const topicActionButtonLabel = isMainTopicGenerationRunning
        ? '정리 중'
        : topicGenerationStatus === 'completed' && !topicSectionsOutdated
            ? '다시 정리'
            : getActionLabel(topicGenerationStatus);
    const topicActionButtonTitle = isMainTopicGenerationRunning
        ? '주제별 정리 중입니다.'
        : isTopicGenerationRunning || isOtherMeetingGenerating
            ? '다른 정리가 진행 중입니다.'
            : summaryModelUnavailable
                ? organizeModelGuidanceMessage
                : canRunTopicGeneration
                    ? (topicGenerationStatus === 'completed' && !topicSectionsOutdated ? '주제별 다시 정리' : '주제별 정리')
                    : summaryOutdated
                        ? '전체 요약을 다시 정리해 주세요.'
                        : '전체 요약을 먼저 정리해 주세요.';
    const topicActionButtonAriaLabel = isMainTopicGenerationRunning ? '주제별 정리 중' : '주제별 정리';
    const speakerActionButtonLabel = speakerGenerationStatus === 'generating'
        ? '정리 중'
        : speakerGenerationStatus === 'completed' && !speakerContextOutdated && !topicSectionsOutdated
            ? '다시 정리'
            : getActionLabel(speakerGenerationStatus);
    const speakerActionButtonTitle = summaryModelUnavailable
        ? organizeModelGuidanceMessage
        : summaryOutdated
            ? '전체 요약을 다시 정리해 주세요.'
            : canCreateSpeakerContext
                ? (speakerGenerationStatus === 'completed' && !speakerContextOutdated && !topicSectionsOutdated ? '참석자별 다시 정리' : '참석자별 정리')
                : '주제별 정리를 먼저 만들어 주세요.';
    const reportActionButtonLabel = meetingReportGenerationStatus === 'generating'
        ? '생성 중'
        : hasGeneratedMeetingReport || meetingReportGenerationFailed
            ? '다시 생성'
            : '생성';
    const reportActionButtonTitle = summaryModelUnavailable
        ? organizeModelGuidanceMessage
        : canRunMeetingReportGeneration
            ? (hasGeneratedMeetingReport || meetingReportGenerationFailed ? '회의록 보고서 다시 생성' : '회의록 보고서 생성')
            : reportActionBlockedMessage || '기록 정리를 먼저 완료해 주세요.';

    const generationClockFor = (kind: GenerationKind): number | null => (
        generationStartedAt?.meetingId === selectedMeeting?.id && generationStartedAt?.kind === kind
            ? generationStartedAt.at
            : null
    );

    // Highest-priority report state for the single status line above the report body.
    const reportStatus: DetailStatus | null = meetingReportIsGenerating
        ? {
            tone: 'neutral',
            text: hasGeneratedMeetingReport
                ? '보고서를 생성 중입니다. 완료 전까지 기존 내용을 유지합니다.'
                : '회의록 보고서를 생성 중입니다.',
            startedAt: generationClockFor('meetingReport'),
        }
        : placedDetailError('report')
            ?? (reportActionBlockedMessage
                ? { tone: 'warning', text: reportActionBlockedMessage }
                : meetingReportGenerationFailed
                    ? { tone: 'error', text: '보고서를 만들지 못했습니다. 잠시 뒤 다시 생성해 주세요.' }
                    : !hasGeneratedMeetingReport
                        ? { tone: 'neutral', text: '보고서 생성을 누르면 현재 기록 정리와 선택한 보고 양식으로 회의록 보고서를 만듭니다.' }
                        : null);

    // The 기록 정리 tab's one reserved line: work in progress (with elapsed time) first, then the last failure.
    const organizeGeneratingKind: GenerationKind | null = summaryGenerationStatus === 'generating'
        ? 'summary'
        : topicGenerationStatus === 'generating'
            ? 'topicSections'
            : speakerGenerationStatus === 'generating'
                ? 'speakerContextSummaries'
                : null;
    const organizeStatus: DetailStatus | null = organizeGeneratingKind
        ? {
            tone: 'neutral',
            text: organizeGeneratingKind === 'summary'
                ? '전체 요약을 정리하는 중입니다.'
                : organizeGeneratingKind === 'topicSections'
                    ? (isCustomTopicGenerationRunning ? '추가 주제를 정리하는 중입니다.' : '주제별 정리를 하는 중입니다.')
                    : '참석자별 정리를 하는 중입니다.',
            startedAt: generationClockFor(organizeGeneratingKind),
        }
        : placedDetailError('summary')
            // After the moment has passed (another action, another meeting), a failed run still says so.
            ?? (summaryGenerationStatus === 'failed'
                ? { tone: 'error', text: '전체 요약을 만들지 못했습니다. 잠시 뒤 다시 정리해 주세요.' }
                : topicGenerationStatus === 'failed'
                    ? { tone: 'error', text: '주제별 정리를 만들지 못했습니다. 잠시 뒤 다시 정리해 주세요.' }
                    : speakerGenerationStatus === 'failed'
                        ? { tone: 'error', text: '참석자별 정리를 만들지 못했습니다. 잠시 뒤 다시 정리해 주세요.' }
                        : null);

    const renderRunIcon = (
        kind: GenerationKind,
        status: string,
        isRunning = generatingKind === kind || status === 'generating',
    ) => (
        isRunning
            ? <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            : <Play size={14} aria-hidden="true" />
    );

    const showDiarizationProgress = !analysisLocked && diarizationIsRunning;
    useEffect(() => {
        const region = diarizationProgressRegionRef.current;
        const intent = diarizationFocusIntentRef.current;
        if (showDiarizationProgress && region && intent) {
            const target = region.querySelector<HTMLButtonElement>(intent === 'choice'
                ? '.diarization-stop-panel button'
                : 'button[aria-label="참석자 구분 중지/취소"]');
            if (target) {
                target.focus();
                diarizationFocusIntentRef.current = null;
            }
        }
        if (!showDiarizationProgress && diarizationPanelVisibleRef.current) {
            const title = meetingDetailTitleRef.current;
            if (diarizationPanelFocusedRef.current && document.activeElement === document.body && title?.getClientRects().length) title.focus();
            diarizationPanelFocusedRef.current = false;
            diarizationFocusIntentRef.current = null;
        }
        diarizationPanelVisibleRef.current = showDiarizationProgress;
    }, [showDiarizationProgress, isDiarizationStopConfirmOpen]);
    const diarizationElapsedMs = showDiarizationProgress && diarizationStartedAt
        ? Math.max(0, diarizationNow - diarizationStartedAt)
        : 0;
    const reportedDiarizationProgress = typeof diarizationProgress?.progress === 'number'
        ? diarizationProgress.progress
        : null;
    const diarizationProgressPercent = showDiarizationProgress
        ? Math.min(100, Math.max(
            0,
            getDisplayedDiarizationProgressPercent(reportedDiarizationProgress, diarizationElapsedMs),
        ))
        : 0;
    const diarizationProgressIsEstimated = showDiarizationProgress
        && (typeof reportedDiarizationProgress !== 'number' || reportedDiarizationProgress <= 30);
    const diarizationProgressMessage = formatDiarizationProgressMessage(
        diarizationProgress?.message || (diarizationStopRequested ? '참석자 구분 중지 중' : '참석자 구분 중'),
    );
    const backendDiarizationEtaSeconds = typeof diarizationProgress?.eta_seconds === 'number'
        ? diarizationProgress.eta_seconds
        : typeof diarizationProgress?.etaSeconds === 'number'
            ? diarizationProgress.etaSeconds
            : null;
    const backendDiarizationUpdatedAtMs = parseGenerationStartedAt(diarizationProgress?.updated_at);
    const diarizationRemainingEstimate = formatDiarizationRemainingEstimate(
        diarizationElapsedMs,
        diarizationProgressPercent,
        diarizationProgress?.status,
        backendDiarizationEtaSeconds,
        backendDiarizationUpdatedAtMs,
        diarizationNow,
    );
    const effectiveDiarizationRemainingEstimate = diarizationStopRequested
        ? diarizationStopLabel
        : diarizationRemainingEstimate;
    const diarizationProgressPanel = showDiarizationProgress ? (
        <div
            className="writer-analysis-panel"
            ref={diarizationProgressRegionRef}
            onFocusCapture={() => { diarizationPanelFocusedRef.current = true; }}
            onBlurCapture={event => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) diarizationPanelFocusedRef.current = false;
            }}
        >
            <div className="writer-analysis-progress" aria-live="polite">
                <div className="writer-analysis-status-icon">
                    <Loader2 size={18} className="animate-spin" aria-hidden="true" />
                </div>
                <div className="min-w-0 text-sm font-semibold text-foreground" role="status">
                    {diarizationProgressMessage}
                </div>
                <div className="writer-analysis-timing" aria-hidden="true">
                    <span>경과 {formatAnalysisDuration(diarizationElapsedMs)}</span>
                    <span>{diarizationProgressIsEstimated ? '추정 ' : ''}{Math.round(diarizationProgressPercent)}%</span>
                    <span>{diarizationProgressIsEstimated ? '추정 남은 시간' : '예상 남은 시간'} {effectiveDiarizationRemainingEstimate}</span>
                </div>
                <ProgressBar
                    value={diarizationProgressPercent}
                    size="sm"
                    tone={diarizationProgress?.status === 'failed' ? 'error' : 'primary'}
                    className="writer-analysis-bar"
                    label={diarizationProgressIsEstimated ? '참석자 구분 추정 진행률' : '참석자 구분 진행률'}
                />
                <div className="writer-analysis-control">
                    {!isDiarizationStopConfirmOpen && !diarizationStopRequested && (
                        <Button
                            variant="ghost"
                            className="writer-analysis-stop-button"
                            onClick={handleOpenDiarizationStopConfirm}
                            disabled={isStoppingDiarization}
                            aria-label="참석자 구분 중지/취소"
                            title="참석자 구분을 중지하거나 취소합니다."
                        >
                            <Square size={14} className="writer-analysis-stop-symbol" fill="currentColor" aria-hidden="true" />
                        </Button>
                    )}
                    {diarizationStopRequested && (
                        <span className="writer-analysis-stop-requested" role="status" aria-label={`참석자 구분 ${diarizationStopLabel}`} title={diarizationStopLabel}>
                            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                        </span>
                    )}
                </div>
            </div>
            {isDiarizationStopConfirmOpen && (
                <div className="diarization-stop-panel" role="group" aria-label="참석자 구분 중지 또는 취소 방식 선택">
                    <div className="min-w-0 flex-1">
                        <div className="text-sm font-semibold text-foreground">참석자 구분을 어떻게 처리할까요?</div>
                        <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
                            중지하면 원본 음성이 남아 있을 때 다시 실행할 수 있고, 취소하면 이번 실행만 멈춥니다.
                        </div>
                    </div>
                    <div className="diarization-stop-actions">
                        <Button
                            variant="outline"
                            onClick={() => handleStopDiarization('defer')}
                            disabled={isStoppingDiarization}
                            title="원본 음성이 남아 있으면 다시 실행할 수 있게 중지"
                        >
                            {isStoppingDiarization && stoppingDiarizationAction === 'defer' ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
                            중지
                        </Button>
                        <Button
                            variant="outline"
                            onClick={() => handleStopDiarization('cancel')}
                            disabled={isStoppingDiarization}
                            title="이번 참석자 구분 실행만 취소"
                        >
                            {isStoppingDiarization && stoppingDiarizationAction === 'cancel' ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
                            취소
                        </Button>
                        <Button
                            variant="primary"
                            onClick={() => { diarizationFocusIntentRef.current = 'stop'; setIsDiarizationStopConfirmOpen(false); }}
                            disabled={isStoppingDiarization}
                        >
                            계속
                        </Button>
                    </div>
                </div>
            )}
        </div>
    ) : null;

    const meetingDetailSkeleton = (
        <div className="meeting-detail-shell" aria-busy="true" aria-live="polite">
            <article className="app-panel meeting-detail-frame">
                <div className="app-panel-header meeting-detail-overview">
                    <div className="meeting-detail-heading">
                        <div className="meeting-skeleton-line meeting-skeleton-title" />
                        <div className="grid gap-1" aria-hidden="true">
                            {[0, 1, 2, 3, 4].map(row => <div key={row} className="meeting-skeleton-line meeting-skeleton-meta" />)}
                        </div>
                    </div>
                </div>
                <div className="detail-main-nav">
                    <div className="tab-list meeting-skeleton-tabs" aria-hidden="true">
                        <div className="meeting-skeleton-pill" />
                        <div className="meeting-skeleton-pill" />
                        <div className="meeting-skeleton-pill" />
                    </div>
                    <div className="meeting-skeleton-search" />
                </div>
                <div className="meeting-detail-body">
                    <section className="detail-work-surface">
                        <div className="detail-command-bar">
                            <div className="meeting-skeleton-line meeting-skeleton-heading" />
                            <div className="meeting-skeleton-actions">
                                <div className="meeting-skeleton-pill" />
                                <div className="meeting-skeleton-pill" />
                            </div>
                        </div>
                        <div className="meeting-skeleton-list" aria-hidden="true">
                            <div className="meeting-skeleton-row" />
                            <div className="meeting-skeleton-row" />
                            <div className="meeting-skeleton-row meeting-skeleton-row-short" />
                        </div>
                    </section>
                </div>
            </article>
            <span className="sr-only">회의 기록을 불러오는 중입니다.</span>
        </div>
    );

    if (isLoading && !analysisMeeting) {
        return meetingDetailSkeleton;
    }

    if (!selectedMeeting) {
        const hasLoadError = Boolean(loadErrorMessage);
        return (
            <div className="meeting-detail-shell">
                <div className="app-panel meeting-empty-panel">
                    <h2>{hasLoadError ? '회의 기록을 불러오지 못했습니다' : '선택된 회의록이 없습니다'}</h2>
                    <p>{hasLoadError ? loadErrorMessage : '왼쪽 회의 기록에서 회의록을 선택하거나 새 회의록을 작성하세요.'}</p>
                    {hasLoadError ? (
                        <Button onClick={() => void loadRecords()}>
                            다시 시도
                        </Button>
                    ) : onCreateMeeting ? (
                        <>
                            <Button
                                onClick={onCreateMeeting}
                                disabled={newMeetingBlocked}
                                aria-describedby={newMeetingBlocked ? 'meeting-history-create-blocked' : undefined}
                            >
                                새 회의록 작성
                            </Button>
                            {newMeetingBlocked && (
                                <p id="meeting-history-create-blocked" className="status-note status-neutral">
                                    {newMeetingBlockedReason}
                                </p>
                            )}
                        </>
                    ) : null}
                </div>
            </div>
        );
    }

    return (
        <>
        <div className="meeting-detail-shell" ref={detailSurfaceRef}>
            {/* Only a failed load uses the shell banner; every other failure stays beside its own work. */}
            {loadErrorMessage && (
                <StatusBanner tone="error" className="mb-4">
                    {loadErrorMessage}
                </StatusBanner>
            )}
            {deletionPending && (
                <StatusBanner tone="warning" heading="삭제 대기" className="mb-4">
                    삭제를 요청한 회의록이라 고칠 수 없습니다. 삭제를 마치지 못했으며, {DELETION_PENDING_NEXT_STEP}
                </StatusBanner>
            )}
            {/* A portal, so it does not depend on the toast stack being shown. */}
            {keyTermsDialogMeetingId && keyTermsDialogMeetingId === selectedMeeting?.id && (
                <KeyTermsDialog
                    initialTerms={selectedMeetingKeyTerms}
                    onClose={() => setKeyTermsDialogMeetingId(null)}
                    onSave={terms => handleSaveKeyTerms(keyTermsDialogMeetingId, terms)}
                />
            )}
            {/* Portaled into the one shared stack so a sidebar or cleanup toast lines up with these instead of covering them. */}
            {(noticeToast || operationToast || templateUndoToasts.length > 0 || analysisToastRef) && createPortal(
                <div className={`meeting-history-toast-stack ${surfaceHidden ? 'hidden' : ''}`}>
                    {noticeToast && (
                        <AppToast
                            message={noticeToast.message}
                            tone={noticeToast.tone}
                            closeLabel="성공 알림 닫기"
                            onClose={() => setNoticeToast(null)}
                        />
                    )}
                    {operationToast && (
                        <AppToast
                            message={operationToast.message}
                            tone={operationToast.tone}
                            announce={operationToast.echo ? 'status' : undefined}
                            closeLabel="작업 알림 닫기"
                            onClose={() => setOperationToast(null)}
                        />
                    )}
                    {templateUndoToasts.map(toast => {
                        const failed = toast.status === 'failed';
                        const restoring = toast.status === 'restoring';
                        const templateName = toast.template.name;
                        let message = toast.kind === 'context' ? '정리 맥락을 삭제했습니다.' : '보고 양식을 삭제했습니다.';
                        if (restoring) message = `“${templateName}” 복원 중입니다.`;
                        if (failed) message = `“${templateName}” 복원에 실패했습니다.`;
                        let actionLabel = '되돌리기';
                        if (restoring) actionLabel = '복원 중';
                        if (failed) actionLabel = '다시 시도';
                        return (
                            <AppToast
                                key={toast.id}
                                message={message}
                                tone={failed ? 'error' : 'neutral'}
                                actionLabel={actionLabel}
                                actionDisabled={restoring}
                                closeLabel={failed ? '복원 알림 닫기' : '삭제 알림 닫기'}
                                onAction={() => void handleRestoreDeletedTemplate(toast)}
                                onClose={restoring ? undefined : () => setTemplateUndoToasts(current => current.filter(item => item.id !== toast.id))}
                            />
                        );
                    })}
                    {/* The writer's own toasts join this stack instead of covering it from a second fixed layer. */}
                    {analysisToastRef && <div ref={analysisToastRef} className="contents" />}
                </div>,
                getAppToastHost(),
            )}

            <article className="app-panel meeting-detail-frame">
                <div className="app-panel-header meeting-detail-overview">
                    <div className="meeting-detail-title-row">
                        {isEditing ? (
                            <label className="grid min-w-0 flex-1 gap-1 text-sm font-semibold text-foreground">
                                회의 제목
                                <Input value={editTitle} onChange={event => setEditTitle(event.target.value)} aria-label="회의 제목" placeholder="회의 제목" />
                            </label>
                        ) : (
                            <h2 ref={meetingDetailTitleRef} className="meeting-detail-title min-w-0 flex-1" tabIndex={-1}>{selectedMeeting.title}</h2>
                        )}
                        <div className="meeting-detail-actions" inert={detailLocked || undefined}>
                            {isEditing ? (
                                <>
                                    <Button onClick={handleSaveEdit}>
                                        <Save size={16} />
                                        저장
                                    </Button>
                                    <IconButton
                                        aria-label="수정 취소"
                                        title="수정 취소"
                                        icon={<X size={18} />}
                                        onClick={() => setIsEditing(false)}
                                    />
                                </>
                            ) : (
                                <>
                                    {selectedMeeting.jobId && audioSourceUrl && (
                                        <IconButton
                                            aria-label="음성 파일을 다운로드 폴더에 저장"
                                            title="음성 파일을 다운로드 폴더에 저장"
                                            icon={<FileAudio size={18} />}
                                            onClick={handleSaveAudioCopy}
                                            disabled={isDownloading}
                                        />
                                    )}
                                    <IconButton
                                        aria-label="회의 정보 수정"
                                        title="회의 정보 수정"
                                        icon={<Edit3 size={18} />}
                                        onClick={() => setIsEditing(true)}
                                        disabled={isDownloading}
                                    />
                                    {savedFileToast && (
                                        <div className="save-toast" role="status" aria-live="polite">
                                            <span className="font-semibold text-foreground">저장됨</span>
                                            {savedFileToast.path && isTauriRuntime() && (
                                                <button
                                                    type="button"
                                                    className="save-toast-action"
                                                    onClick={handleOpenSavedFileLocation}
                                                >
                                                    폴더 열기
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                className="save-toast-close"
                                                aria-label="저장 알림 닫기"
                                                onClick={() => setSavedFileToast(null)}
                                            >
                                                <X size={14} />
                                            </button>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>
                </div>

                <div className="meeting-detail-columns">
                    <aside className="meeting-detail-info" aria-label="회의 정보">
                        {isEditing ? (
                            <div className="grid gap-3">
                                <div className="grid gap-3 sm:grid-cols-2">
                                    <label className="grid gap-1 text-sm font-semibold text-foreground">
                                        회의 일시
                                        <Input value={editDate} onChange={event => setEditDate(event.target.value)} aria-label="회의 일시" placeholder="회의 일시" />
                                    </label>
                                    <label className="grid gap-1 text-sm font-semibold text-foreground">
                                        회의 목적
                                        <Input value={editMeetingPurpose} onChange={event => setEditMeetingPurpose(event.target.value)} aria-label="회의 목적" placeholder="예: 월간 현황 점검, 후속 조치 중심" />
                                    </label>
                                </div>
                                <label className="grid gap-1 text-sm font-semibold text-foreground">
                                    참석자 <span className="text-xs font-normal text-muted-foreground">(선택, 정리할 때 참고)</span>
                                    <Input value={editParticipants} onChange={event => setEditParticipants(event.target.value)} aria-label="참석자" placeholder="예: 김수산, 이자원, 박해양" maxLength={300} />
                                </label>
                            </div>
                        ) : (
                            <>
                                <dl className="meeting-meta-list">
                                    <div className="meeting-meta-item">
                                        <dt className="meeting-meta-label"><CalendarDays size={15} aria-hidden="true" /><span>일시</span></dt>
                                        <dd className="meeting-meta-value">{formatMeetingDateTime(selectedMeeting.date)}</dd>
                                    </div>
                                    {selectedMeeting.meetingPurpose && (
                                        <div className="meeting-meta-item meeting-meta-item-purpose">
                                            <dt className="meeting-meta-label"><Target size={15} aria-hidden="true" /><span>회의 목적</span></dt>
                                            <dd className="meeting-meta-value" title={selectedMeeting.meetingPurpose}>
                                                {selectedMeeting.meetingPurpose}
                                            </dd>
                                        </div>
                                    )}
                                    {selectedMeeting && (
                                        <div className="meeting-meta-item meeting-meta-item-participants">
                                            <dt className="meeting-meta-label"><Users size={15} aria-hidden="true" /><span>참석자</span></dt>
                                            <dd className="meeting-meta-value">
                                                <MeetingParticipants key={selectedMeeting.id} names={participantNames} placeholder={selectedMeeting.participants || (analysisRunning ? '분석 후 확인할 수 있습니다.' : '참석자 정보 없음')} />
                                            </dd>
                                        </div>
                                    )}
                                    {Boolean(selectedMeeting.sttHotwords?.length) && (
                                        <div className="meeting-meta-item meeting-meta-item-purpose meeting-meta-item-terms">
                                            <dt className="meeting-meta-label"><Tags size={15} aria-hidden="true" /><span>전사 용어</span></dt>
                                            <dd className="meeting-meta-value">
                                                <details>
                                                    <summary>{selectedMeeting.sttHotwords?.length}개</summary>
                                                    <p className="break-words">{selectedMeeting.sttHotwords?.join(' · ')}</p>
                                                </details>
                                            </dd>
                                        </div>
                                    )}
                                    {showAudioRow && (
                                        <div className="meeting-meta-item meeting-meta-item-audio">
                                            <dt className="meeting-meta-label"><AudioLines size={15} aria-hidden="true" /><span>음성</span></dt>
                                            <dd className="meeting-meta-value meeting-audio-slot">
                                                {audioSourceUrl ? (
                                                    <audio
                                                        key={`${selectedMeeting.id}:${audioSourceUrl}`}
                                                        ref={reviewAudioRef}
                                                        className="meeting-audio-player"
                                                        aria-label="추출 음성"
                                                        controls
                                                        crossOrigin="anonymous"
                                                        preload="metadata"
                                                        src={audioSourceUrl}
                                                        onError={reportPlaybackError}
                                                        onTimeUpdate={event => {
                                                            if (event.currentTarget === reviewAudioRef.current && reviewAudioEndRef.current !== null && event.currentTarget.currentTime >= reviewAudioEndRef.current) {
                                                                event.currentTarget.pause();
                                                                reviewAudioEndRef.current = null;
                                                            }
                                                        }}
                                                    />
                                                ) : audioPlaybackError ? (
                                                    <span className="meeting-audio-error" role="status">
                                                        {audioPlaybackError}
                                                        <Button variant="ghost" onClick={retryAudioPlayback}>다시 확인</Button>
                                                    </span>
                                                ) : (
                                                    <span className="text-sm text-muted-foreground">
                                                        {analysisRunning ? '분석 후 재생할 수 있습니다.' : !audioRowMayHaveAudio || audioAvailability === 'missing' ? '음성 없음' : '확인 중'}
                                                    </span>
                                                )}
                                            </dd>
                                        </div>
                                    )}
                                    {selectedMeeting.sourceFile && (
                                        <div className="meeting-meta-item meeting-meta-item-source">
                                            <dt className="meeting-meta-label"><FileAudio size={15} aria-hidden="true" /><span>원본 파일</span></dt>
                                            <dd
                                                className="meeting-meta-value meeting-meta-value-source"
                                                title={selectedMeeting.sourceFile}
                                            >
                                                {sourceFileDescription(selectedMeeting)}
                                            </dd>
                                        </div>
                                    )}
                                    <div className="meeting-meta-item meeting-meta-item-status">
                                        <dt className="meeting-meta-label"><ListChecks size={15} aria-hidden="true" /><span>처리 상태</span></dt>
                                        <dd className="meeting-meta-value">
                                            <div className="meeting-analysis-status" aria-label="분석 상태">
                                            <div className="meeting-analysis-content" ref={analysisStatusRef}>
                                            {!analysisLocked && (showDiarizationProgress ? diarizationProgressPanel : (
                                            <>
                                            <div className="meeting-status-grid">
                                                <div className="meeting-status-item meeting-analysis-summary" role="status">
                                                    <span className="meeting-status-title">분석</span>
                                                    <span className="meeting-status-actions">
                                                        {selectedMeeting.analysisStatus === 'completed' ? (
                                                            <span className="status-done" role="img" aria-label="완료" title="완료">
                                                                <CheckCircle2 size={17} aria-hidden="true" />
                                                            </span>
                                                        ) : (
                                                            <span className="status-pill status-neutral">{hasTranscriptData ? '대화록 준비' : '대화록 없음'}</span>
                                                        )}
                                                    </span>
                                                </div>
                                                <div className="meeting-status-item">
                                                    <span className="meeting-status-title">대화록</span>
                                                    <span className="meeting-status-actions">
                                                        {hasTranscriptData ? (
                                                            <span className="status-done" role="img" aria-label="완료" title="완료">
                                                                <CheckCircle2 size={17} aria-hidden="true" />
                                                            </span>
                                                        ) : analysisRunning ? (
                                                            <span className="status-pill status-info">생성 중</span>
                                                        ) : (
                                                            <span className="status-pill status-neutral">대기</span>
                                                        )}
                                                    </span>
                                                </div>
                                                <div className="meeting-status-item" title={diarizationStatusTitle}>
                                                    <span className="meeting-status-title">참석자 구분</span>
                                                    <span className="meeting-status-actions">
                                                        {diarizationStatus.tone === 'success' ? (
                                                            <span className="status-done" role="img" aria-label={diarizationStatus.label}>
                                                                <CheckCircle2 size={17} aria-hidden="true" />
                                                            </span>
                                                        ) : (
                                                            <span className={`status-pill status-${diarizationStatus.tone}`}>
                                                                {diarizationStatus.label}
                                                            </span>
                                                        )}
                                                        {!analysisLocked && (canGenerateDiarization || diarizationIsRunning) && (
                                                            <Button
                                                                variant="outline"
                                                                className="meeting-status-run-button"
                                                                aria-label={diarizationStopRequested ? `참석자 구분 ${diarizationStopLabel}` : diarizationIsRunning ? '참석자 구분 중지/취소' : '참석자 구분 실행'}
                                                                title={diarizationStopRequested ? `참석자 구분 ${diarizationStopLabel}` : diarizationIsRunning ? '참석자 구분 중지/취소' : '참석자 구분 실행'}
                                                                disabled={diarizationIsRunning ? (isStoppingDiarization || diarizationStopRequested) : generatingKind !== null}
                                                                onClick={diarizationIsRunning ? handleOpenDiarizationStopConfirm : handleGenerateDiarization}
                                                            >
                                                                {diarizationStopRequested ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : diarizationIsRunning ? <Square size={13} aria-hidden="true" /> : renderRunIcon('diarization', 'not_started')}
                                                                {diarizationStopRequested ? diarizationStopLabel : diarizationIsRunning ? '중지/취소' : '실행'}
                                                            </Button>
                                                        )}
                                                    </span>
                                                </div>
                                            </div>
                                            {selectedMeeting.analysisElapsedMs != null && Number.isFinite(selectedMeeting.analysisElapsedMs) && <div className="meeting-analysis-duration">소요 {formatAnalysisDuration(selectedMeeting.analysisElapsedMs)}</div>}
                                            </>
                                            ))}
                                            </div>
                                            {/* The analysis failure card above already says why 참석자 구분 stopped; the generic failure line would repeat it until 결과 보기 releases this slot. */}
                                            {!analysisRunning && !showDiarizationProgress && diarizationStatusTitle && !(analysisLocked && selectedMeeting.analysisStatus === 'diarization_failed') && (
                                                <div className="status-note meeting-diarization-guidance" role="status">
                                                    {diarizationStatusTitle}
                                                    {selectedMeeting.diarizationSkipReason === 'model_not_ready' && onOpenSettings && <Button variant="ghost" className="ml-2 h-6 px-2 text-xs" onClick={onOpenSettings}>모델 준비</Button>}
                                                </div>
                                            )}
                                            {/* Its own row after the 참석자 구분 note, so neither is read as the other's explanation. */}
                                            {!analysisLocked && !analysisRunning && !showDiarizationProgress && showSummaryModelHint && (
                                                <div className="meeting-status-grid meeting-summary-status-grid">
                                                    <div className="meeting-status-item meeting-summary-model-hint" title="요약하려면 요약 모델을 준비해 주세요.">
                                                        <span className="meeting-status-title">요약</span>
                                                        <span className="meeting-status-actions">
                                                            <span className="status-pill status-warning">모델 필요</span>
                                                            <Button
                                                                variant="outline"
                                                                className="meeting-status-run-button"
                                                                aria-label="요약 모델 준비"
                                                                onClick={onOpenSettings}
                                                            >
                                                                모델 준비
                                                            </Button>
                                                        </span>
                                                    </div>
                                                </div>
                                            )}
                                            {!analysisLocked && !showDiarizationProgress && selectedMeeting.analysisNotes?.map((note, index) => <div key={`${index}-${note}`} className="meeting-analysis-note">{note}</div>)}
                                            </div>
                                        </dd>
                                    </div>
                                </dl>
                            </>
                        )}
                        {/* Failures of the header's own actions (회의 정보, 음성 저장, 참석자 구분) stay in the header. */}
                        <DetailStatusLine status={placedDetailError('meeting')} action={renderModelSetupAction('meeting')} reserve={false} />
                    </aside>

                    <div className="meeting-detail-main">
                        <div className="detail-main-nav">
                            <div className="tab-list" role="tablist" aria-label="회의록 상세">
                                <DetailTabButton
                                    id="meeting-detail-tab-script"
                                    panelId="meeting-detail-panel-script"
                                    active={detailTab === 'script'}
                                    onClick={() => setDetailTab('script')}
                                    onKeyDown={handleDetailTabKeyDown}
                                >
                                    대화록
                                </DetailTabButton>
                                <DetailTabButton
                                    id="meeting-detail-tab-summary"
                                    panelId="meeting-detail-panel-summary"
                                    active={detailTab === 'summary'}
                                    disabled={!canOpenOrganizeTab}
                                    onClick={() => setDetailTab('summary')}
                                    onKeyDown={handleDetailTabKeyDown}
                                    title={canOpenOrganizeTab ? '기록 정리' : organizeTabDisabledMessage}
                                >
                                    기록 정리
                                </DetailTabButton>
                                <DetailTabButton
                                    id="meeting-detail-tab-report"
                                    panelId="meeting-detail-panel-report"
                                    active={detailTab === 'report'}
                                    disabled={!canOpenReportTab}
                                    onClick={() => setDetailTab('report')}
                                    onKeyDown={handleDetailTabKeyDown}
                                    title={reportTabDisabledMessage}
                                >
                                    보고서
                                </DetailTabButton>
                            </div>
                            <label className="detail-search-field">
                                <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                                <Input
                                    value={searchQuery}
                                    onChange={event => setSearchQuery(event.target.value)}
                                    onKeyDown={event => {
                                        if (event.key === 'Escape' && searchQuery) {
                                            event.preventDefault();
                                            setSearchQuery('');
                                        }
                                    }}
                                    placeholder="현재 회의에서 검색"
                                    className="pl-9 pr-10"
                                    aria-label="현재 회의에서 검색"
                                />
                                {searchQuery && (
                                    <button
                                        type="button"
                                        className="detail-search-clear"
                                        aria-label="검색어 지우기"
                                        title="검색어 지우기"
                                        onClick={() => setSearchQuery('')}
                                    >
                                        <X size={15} aria-hidden="true" />
                                    </button>
                                )}
                            </label>
                        </div>

                        <div className="meeting-detail-body space-y-6">
                            {detailTab === 'summary' && (
                                <section
                                    id="meeting-detail-panel-summary"
                                    role="tabpanel"
                                    aria-labelledby="meeting-detail-tab-summary"
                                    className="space-y-6"
                                >
                                    {/* Only when the user must act. A runtime that starts itself on 정리 needs no standing notice. */}
                                    {summaryModelUnavailable && (
                                        <StatusBanner
                                            tone="warning"
                                            heading="모델 필요"
                                            className="mb-4"
                                            action={onOpenSettings ? (
                                                <Button variant="outline" onClick={onOpenSettings}>
                                                    모델 준비
                                                </Button>
                                            ) : undefined}
                                        >
                                            {organizeModelGuidanceMessage}
                                        </StatusBanner>
                                    )}
                                    <section className="detail-work-surface">
                                        <div className="detail-command-bar detail-command-bar-organize" inert={detailLocked || undefined}>
                                            <div className="detail-command-primary">
                                                <div className="detail-mode-switch" role="tablist" aria-label="정리 종류">
                                                    <DetailTabButton
                                                        id="organize-mode-tab-summary"
                                                        panelId="organize-mode-panel-summary"
                                                        active={organizeTab === 'summary'}
                                                        onClick={() => setOrganizeTab('summary')}
                                                        onKeyDown={handleOrganizeTabKeyDown}
                                                    >
                                                        전체 요약
                                                    </DetailTabButton>
                                                    <DetailTabButton
                                                        id="organize-mode-tab-topics"
                                                        panelId="organize-mode-panel-topics"
                                                        active={organizeTab === 'topics'}
                                                        onClick={() => setOrganizeTab('topics')}
                                                        onKeyDown={handleOrganizeTabKeyDown}
                                                    >
                                                        주제별 정리
                                                    </DetailTabButton>
                                                    <DetailTabButton
                                                        id="organize-mode-tab-speakers"
                                                        panelId="organize-mode-panel-speakers"
                                                        active={organizeTab === 'speakers'}
                                                        onClick={() => setOrganizeTab('speakers')}
                                                        onKeyDown={handleOrganizeTabKeyDown}
                                                    >
                                                        참석자별 정리
                                                    </DetailTabButton>
                                                </div>
                                                {organizeTab === 'speakers' && (
                                                    <div className="detail-command-inline-tools">
                                                        <DetailHelpButton
                                                            title="AI가 참석자별로 정리한 초안입니다. 텍스트 비중은 대화록 글자 수 기준입니다."
                                                            ariaLabel="참석자별 정리 도움말"
                                                        />
                                                        {(!!visibleSpeakerSummaries.length || hasCompletedEmptySpeakerContext) && (
                                                            <IconButton
                                                                variant="outline"
                                                                icon={<Edit3 size={16} />}
                                                                className="h-8 w-8"
                                                                onClick={openSpeakerLabelEditor}
                                                                aria-label="이름 변경"
                                                                title="이름 변경"
                                                            />
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                            <div className="detail-command-actions detail-command-controls detail-organize-controls">
                                                <div className="detail-criteria-controls detail-organize-criteria">
                                                    <label className="detail-inline-select">
                                                        <span>정리 기준</span>
                                                        <select
                                                            value={activeContextTemplate.id}
                                                            onChange={event => void handleSelectContextTemplate(event.target.value)}
                                                            disabled={generatingKind !== null || organizeOutputIsGenerating}
                                                            aria-label="이번 정리 기준 선택"
                                                        >
                                                            <option value="general">기본 정리</option>
                                                            {contextTemplates.filter(template => template.id !== 'general').map(template => (
                                                                <option key={template.id} value={template.id}>
                                                                    {template.name}
                                                                </option>
                                                            ))}
                                                        </select>
                                                    </label>
                                                    <div className="detail-context-menu-wrap" ref={contextTemplateMenuRef}>
                                                        <IconButton
                                                            id="context-template-menu-button"
                                                            variant="outline"
                                                            className="detail-context-menu-button"
                                                            icon={<MoreVertical size={16} />}
                                                            onClick={() => setIsContextTemplateMenuOpen(value => !value)}
                                                            aria-label="정리 기준 관리"
                                                            title="정리 기준 관리"
                                                            aria-haspopup="menu"
                                                            aria-expanded={isContextTemplateMenuOpen}
                                                            aria-controls="context-template-menu"
                                                            disabled={generatingKind !== null || organizeOutputIsGenerating}
                                                        />
                                                        {isContextTemplateMenuOpen && (
                                                            <div
                                                                id="context-template-menu"
                                                                className="detail-context-menu"
                                                                role="menu"
                                                                aria-labelledby="context-template-menu-button"
                                                            >
                                                                <button type="button" role="menuitem" tabIndex={-1} onClick={handleOpenNewContextTemplate}>
                                                                    <Plus size={14} />
                                                                    추가
                                                                </button>
                                                                <button type="button" role="menuitem" tabIndex={-1} onClick={handleOpenEditContextTemplate} disabled={!canEditActiveContextTemplate}>
                                                                    <Edit3 size={14} />
                                                                    변경
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    role="menuitem"
                                                                    tabIndex={-1}
                                                                    className="detail-context-menu-danger"
                                                                    onClick={handleDeleteContextTemplate}
                                                                    disabled={!canEditActiveContextTemplate}
                                                                >
                                                                    <Trash2 size={14} />
                                                                    삭제
                                                                </button>
                                                                {!canCreateContextTemplate && (
                                                                    <div className="detail-context-menu-note">
                                                                        최대 {MAX_CUSTOM_CONTEXT_TEMPLATES}개까지 저장할 수 있습니다.
                                                                    </div>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                    <Button
                                                        variant="outline"
                                                        className="detail-key-terms-button"
                                                        onClick={() => setKeyTermsDialogMeetingId(selectedMeeting.id)}
                                                        disabled={generatingKind !== null || organizeOutputIsGenerating
                                                            || meetingReportGenerationStatus === 'generating'}
                                                        aria-haspopup="dialog"
                                                    >
                                                        <Tags size={15} aria-hidden="true" />
                                                        {selectedMeetingKeyTerms.length > 0 ? `주요 용어 ${selectedMeetingKeyTerms.length}개` : '주요 용어'}
                                                    </Button>
                                                </div>
                                                <div className="detail-output-actions detail-organize-output-actions">
                                                    {organizeTab === 'summary' && (
                                                        <OrganizeRunButton
                                                            className="detail-context-button"
                                                            ariaLabel="전체 요약 정리"
                                                            disabled={!canRunSummaryGeneration || generatingKind !== null || summaryGenerationStatus === 'generating'}
                                                            onClick={handleGenerateSummary}
                                                            title={initialModelStatusPending ? MODEL_STATUS_PENDING_NOTE : summaryModelUnavailable ? organizeModelGuidanceMessage : summaryActionButtonTitle}
                                                            icon={renderRunIcon('summary', summaryGenerationStatus)}
                                                            label={summaryActionButtonLabel}
                                                        />
                                                    )}
                                                    {organizeTab === 'topics' && (
                                                        <OrganizeRunButton
                                                            className="detail-context-button"
                                                            ariaLabel={topicActionButtonAriaLabel}
                                                            disabled={!canRunTopicGeneration || generatingKind !== null || topicGenerationStatus === 'generating'}
                                                            onClick={handleGenerateTopicSections}
                                                            title={initialModelStatusPending ? MODEL_STATUS_PENDING_NOTE : topicActionButtonTitle}
                                                            icon={renderRunIcon('topicSections', topicGenerationStatus, isMainTopicGenerationRunning)}
                                                            label={topicActionButtonLabel}
                                                        />
                                                    )}
                                                    {organizeTab === 'speakers' && (
                                                        <OrganizeRunButton
                                                            className="detail-context-button"
                                                            ariaLabel="참석자별 정리"
                                                            disabled={!canRunSpeakerContextGeneration || generatingKind !== null || speakerGenerationStatus === 'generating'}
                                                            onClick={handleGenerateSpeakerContext}
                                                            title={initialModelStatusPending ? MODEL_STATUS_PENDING_NOTE : speakerActionButtonTitle}
                                                            icon={renderRunIcon('speakerContextSummaries', speakerGenerationStatus)}
                                                            label={speakerActionButtonLabel}
                                                        />
                                                    )}
                                                    <MeetingDownloadControl
                                                        meeting={selectedMeeting}
                                                        scope="organized"
                                                        presentation="button"
                                                        label="파일 저장"
                                                        className="detail-context-button"
                                                        onNotice={setNoticeMessage}
                                                        onError={message => showDetailError('summary', message, 'warning')}
                                                        onSaved={showSavedFileToast}
                                                        onDownloadingChange={setIsDownloading}
                                                        beforeDownload={() => ensureNoUnsavedDraftChanges('파일 저장', 'summary')}
                                                        disabled={isDownloading || organizeOutputIsGenerating || !hasOrganizedContent}
                                                    />
                                                </div>
                                            </div>
                                        </div>
                                        {contextTemplateError && (
                                            <div className="detail-context-inline-error" role="status">
                                                {contextTemplateError}
                                            </div>
                                        )}
                                        {/* Same reserved line as the report tab: starting, finishing or failing never moves the body. */}
                                        <DetailStatusLine status={organizeStatus} action={organizeGeneratingKind ? undefined : renderModelSetupAction('summary')} />
                                        <div className="detail-summary-review-note" aria-label="AI 요약 확인 안내">
                                            <p>AI가 정리한 내용에는 누락이나 잘못된 해석이 있을 수 있습니다. 중요한 내용은 대화록과 대조해 주세요.</p>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setDetailTab('script');
                                                    requestAnimationFrame(() => document.getElementById('meeting-detail-tab-script')?.focus());
                                                }}
                                            >
                                                대화록 확인
                                            </button>
                                        </div>
                                        {shouldShowContextPreview && (
                                            <div className="detail-context-preview" aria-label="선택한 정리 기준 설명">
                                                <div className="min-w-0">
                                                    <div className="detail-context-title">이번 정리 기준: {activeContextTemplate.name}</div>
                                                    <p>{activeContextTemplate.prompt || activeContextTemplate.purpose}</p>
                                                </div>
                                                {!!activeContextTemplate.focus.length && (
                                                    <div className="detail-context-tags" aria-label="정리 초점">
                                                        {activeContextTemplate.focus.map(item => (
                                                            <span key={item}>{item}</span>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                        {appliedContextLabel && (
                                            <div className="detail-applied-context" aria-label="현재 결과에 적용된 정리 기준">
                                                현재 결과 기준: {appliedContextLabel}
                                            </div>
                                        )}

                                        {organizeTab === 'summary' && (
                                            <div
                                                id="organize-mode-panel-summary"
                                                role="tabpanel"
                                                aria-labelledby="organize-mode-tab-summary"
                                                className="space-y-5"
                                                data-summary-section="overview"
                                            >
                                                {summaryOutdated && hasGeneratedSummary && (
                                                    <InlineStateNote>
                                                        회의 정보, 대화록 또는 정리 맥락이 바뀌어 현재 전체 요약은 이전 기준일 수 있습니다.
                                                    </InlineStateNote>
                                                )}
                                                {hasGeneratedSummary ? (
                                                    summaryMatches ? (
                                                        <div className="detail-callout">{renderSearchText(toParticipantCopy(selectedMeeting.summary))}</div>
                                                    ) : (
                                                        <InlineStateNote>검색과 일치하는 전체 요약이 없습니다.</InlineStateNote>
                                                    )
                                                ) : summaryModelUnavailable ? null : (
                                                    // Same one-line note while 정리 runs, so the body keeps its height; the status line says what is happening.
                                                    <InlineStateNote>
                                                        {summaryGenerationStatus === 'generating' || organizeStatus ? '전체 요약이 아직 없습니다.' : '전체 요약이 없습니다. 정리를 실행해 주세요.'}
                                                    </InlineStateNote>
                                                )}
                                                {hasResultHighlights && (
                                                    <div className="grid gap-6">
                                                        {!!visibleTopics.length && (
                                                            <div className="summary-topic-row">
                                                                <h3 className="detail-section-heading">주요 주제</h3>
                                                                <ul className="summary-topic-list">
                                                                    {visibleTopics.map((topic, index) => (
                                                                        <li key={`${topic}-${index}`}>
                                                                            {topicSectionKeySet.has(normalizeTopicKey(topic)) ? (
                                                                                <button
                                                                                    type="button"
                                                                                    className="topic-chip"
                                                                                    title={toParticipantCopy(topic)}
                                                                                    onClick={() => handleOpenTopicSection(topic)}
                                                                                >
                                                                                    {renderSearchText(toParticipantCopy(topic))}
                                                                                </button>
                                                                            ) : (
                                                                                <span className="topic-chip topic-chip-static" title={toParticipantCopy(topic)}>{renderSearchText(toParticipantCopy(topic))}</span>
                                                                            )}
                                                                        </li>
                                                                    ))}
                                                                </ul>
                                                            </div>
                                                        )}
                                                        {!!visibleDecisions.length && (
                                                            <div className="detail-subtle-card">
                                                                <h3 className="mb-2 detail-section-heading">결정사항</h3>
                                                                <ul className="detail-list">
                                                                    {visibleDecisions.map((item, index) => <li key={`${item}-${index}`}>{renderSearchText(toParticipantCopy(item))}</li>)}
                                                                </ul>
                                                            </div>
                                                        )}
                                                        {!!visibleActions.length && (
                                                            <div className="detail-subtle-card">
                                                                <h3 className="mb-2 detail-section-heading">할 일</h3>
                                                                <ul className="detail-list">
                                                                    {visibleActions.map((action, index) => <li key={`${action}-${index}`}>{renderSearchText(toParticipantCopy(action))}</li>)}
                                                                </ul>
                                                            </div>
                                                        )}
                                                    </div>
                                                )}
                                                {hasNeedsCheckContent && (
                                                    <div className="detail-subtle-card detail-needs-check">
                                                        <h3 className="mb-2 detail-section-heading">추가 확인</h3>
                                                        <ul className="detail-list">
                                                            {visibleNeedsCheck.map((item, index) => <li key={`${item}-${index}`}>{renderSearchText(toParticipantCopy(item))}</li>)}
                                                        </ul>
                                                    </div>
                                                )}
                                            </div>
                                        )}

                                        {organizeTab === 'topics' && (
                                            <div
                                                id="organize-mode-panel-topics"
                                                role="tabpanel"
                                                aria-labelledby="organize-mode-tab-topics"
                                                className="space-y-3"
                                                ref={topicSectionsSectionRef}
                                            >
                                                {topicActionBlockedMessage && (
                                                    <InlineStateNote>
                                                        {topicActionBlockedMessage}
                                                    </InlineStateNote>
                                                )}
                                                {topicSectionsOutdated && (
                                                    <InlineStateNote>
                                                        회의 정보, 대화록 또는 정리 맥락이 바뀌어 현재 주제별 정리는 이전 기준일 수 있습니다.
                                                    </InlineStateNote>
                                                )}
                                                {visibleTopicSections.length ? (
                                                    <>
                                                        {!!visibleTopicSectionTopics.length && (
                                                            <div className="flex flex-wrap gap-2">
                                                                <button
                                                                    type="button"
                                                                    className={`topic-chip ${selectedTopicKey === null ? 'topic-chip-active' : ''}`}
                                                                    onClick={() => setSelectedTopicKey(null)}
                                                                    title="전체 주제 보기"
                                                                    aria-pressed={selectedTopicKey === null}
                                                                >
                                                                    {renderSearchText('전체')}
                                                                </button>
                                                                {visibleTopicSectionTopics.map(topic => (
                                                                    <button
                                                                        key={topic}
                                                                        type="button"
                                                                        className={`topic-chip ${selectedTopicKey === normalizeTopicKey(topic) ? 'topic-chip-active' : ''}`}
                                                                        onClick={() => handleSelectTopic(topic)}
                                                                        title="해당 주제 위치로 이동"
                                                                        aria-pressed={selectedTopicKey === normalizeTopicKey(topic)}
                                                                    >
                                                                        {renderSearchText(topic)}
                                                                    </button>
                                                                ))}
                                                            </div>
                                                        )}
                                                        <div className="grid gap-3">
                                                            {displayedTopicSections.map((section, index) => (
                                                                <article
                                                                    key={`${section.topic}-${index}`}
                                                                    ref={node => {
                                                                        const key = normalizeTopicKey(section.topic ?? '');
                                                                        if (!key) return;
                                                                        // Keep the first section per key, but replace nodes detached by a tab switch.
                                                                        if (node && !topicSectionRefs.current[key]?.isConnected) {
                                                                            topicSectionRefs.current[key] = node;
                                                                        }
                                                                    }}
                                                                    className={`detail-subtle-card ${selectedTopicKey === normalizeTopicKey(section.topic ?? '') ? 'topic-chip-active' : ''}`}
                                                                >
                                                                    <h4 className="topic-section-heading detail-section-heading" tabIndex={-1}>{renderSearchText(toParticipantCopy(section.topic))}</h4>
                                                                    <p className="mt-2 detail-result-copy">{renderSearchText(toParticipantCopy(section.summary))}</p>
                                                                    {!!section.evidence?.length && (
                                                                        <ul className="detail-list mt-3">
                                                                            {section.evidence.map((item, itemIndex) => <li key={`${item}-${itemIndex}`}>{renderSearchText(toParticipantCopy(item))}</li>)}
                                                                        </ul>
                                                                    )}
                                                                </article>
                                                            ))}
                                                        </div>
                                                    </>
                                                ) : !topicActionBlockedMessage ? (
                                                    <InlineStateNote>
                                                        {isFiltering
                                                            ? '검색과 일치하는 주제별 정리가 없습니다.'
                                                            : hasCompletedEmptyTopicSections
                                                                ? '주제별 정리 내용이 없습니다. 대화록을 확인해 주세요.'
                                                                : organizeStatus ? '주제별 정리 내용이 아직 없습니다.' : '주제별 정리 내용이 없습니다. 정리를 실행해 주세요.'}
                                                    </InlineStateNote>
                                                ) : null}
                                                {shouldShowCustomTopicInput && (
                                                    <div className="detail-control-card">
                                                        <Input
                                                            value={customTopicTitle}
                                                            onChange={event => setCustomTopicTitle(event.target.value)}
                                                            onKeyDown={event => {
                                                                if (event.key === 'Enter') {
                                                                    event.preventDefault();
                                                                    void handleGenerateCustomTopicSection();
                                                                }
                                                            }}
                                                            placeholder="추가로 정리할 주제 제목"
                                                            aria-label="추가로 정리할 주제 제목"
                                                            disabled={generatingKind !== null}
                                                        />
                                                        <OrganizeRunButton
                                                            className="h-10 sm:w-24"
                                                            variant="outline"
                                                            ariaLabel={customTopicButtonAriaLabel}
                                                            disabled={!customTopicTitle.trim() || !canRunTopicGeneration || generatingKind !== null || topicGenerationStatus === 'generating'}
                                                            onClick={handleGenerateCustomTopicSection}
                                                            title={customTopicButtonTitle}
                                                            icon={renderRunIcon('topicSections', topicGenerationStatus, isCustomTopicGenerationRunning)}
                                                            label={customTopicButtonLabel}
                                                        />
                                                    </div>
                                                )}
                                            </div>
                                        )}

                                        {organizeTab === 'speakers' && (
                                            <div
                                                id="organize-mode-panel-speakers"
                                                role="tabpanel"
                                                aria-labelledby="organize-mode-tab-speakers"
                                                className="space-y-3"
                                                ref={speakerSummarySectionRef}
                                            >
                                                <InlineStateNote>
                                                    AI가 참석자별로 정리한 초안입니다. 이름은 필요하면 수정해 주세요.
                                                </InlineStateNote>
                                                {speakerContextOutdated && (
                                                    <InlineStateNote>
                                                        회의 정보, 대화록 또는 정리 맥락이 바뀌어 현재 참석자별 정리는 이전 기준일 수 있습니다.
                                                    </InlineStateNote>
                                                )}
                                                {speakerActionBlockedMessage && (
                                                    <InlineStateNote>
                                                        {speakerActionBlockedMessage}
                                                    </InlineStateNote>
                                                )}
                                                {filteredSpeakerSummaries.length ? (
                                                    <>
                                                        {filteredSpeakerSummaries.length > 1 && (
                                                            <div className="flex flex-wrap gap-2">
                                                                <button
                                                                    type="button"
                                                                    className={`topic-chip ${selectedSpeakerSummaryKey === 'all' ? 'topic-chip-active' : ''}`}
                                                                    onClick={() => setSelectedSpeakerSummaryKey('all')}
                                                                    aria-pressed={selectedSpeakerSummaryKey === 'all'}
                                                                >
                                                                    {renderSearchText('전체')}
                                                                </button>
                                                                {filteredSpeakerSummaries.map(item => {
                                                                    const chipLabel = getSpeakerSummaryChipLabel(item);
                                                                    return (
                                                                    <button
                                                                        key={item.key}
                                                                        type="button"
                                                                        className={`topic-chip ${selectedSpeakerSummaryKey === item.key ? 'topic-chip-active' : ''}`}
                                                                        onClick={() => setSelectedSpeakerSummaryKey(item.key)}
                                                                        aria-pressed={selectedSpeakerSummaryKey === item.key}
                                                                        aria-label={chipLabel}
                                                                    >
                                                                        {renderSearchText(chipLabel)}
                                                                    </button>
                                                                );
                                                                })}
                                                            </div>
                                                        )}
                                                        <div className="grid gap-3">
                                                            {visibleSpeakerSummaries.map(item => (
                                                                <article key={item.key} className="detail-subtle-card">
                                                                    <button
                                                                        type="button"
                                                                        className="speaker-summary-toggle"
                                                                        onClick={() => setCollapsedSpeakerSummaryKeys(current => ({
                                                                            ...current,
                                                                            [item.key]: !current[item.key],
                                                                        }))}
                                                                        aria-expanded={!collapsedSpeakerSummaryKeys[item.key]}
                                                                    >
                                                                        <div className="min-w-0">
                                                                            <div className="flex flex-wrap items-center gap-2">
                                                                                <h4 className="detail-section-heading">{renderSearchText(item.name)}</h4>
                                                                                {item.role && (
                                                                                    <span className="speaker-summary-role">
                                                                                        {renderSearchText(item.role)}
                                                                                    </span>
                                                                                )}
                                                                            </div>
                                                                            {item.contributionLabel && (
                                                                                <div
                                                                                    className="speaker-summary-contribution"
                                                                                    title="대화록 글자 수 기준입니다. 발언 시간이나 중요도 비율은 아닙니다."
                                                                                >
                                                                                    {renderSearchText(item.contributionLabel)}
                                                                                </div>
                                                                            )}
                                                                        </div>
                                                                        <span className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true">
                                                                            {collapsedSpeakerSummaryKeys[item.key] ? <ChevronRight size={18} /> : <ChevronDown size={18} />}
                                                                        </span>
                                                                    </button>
                                                                    {!collapsedSpeakerSummaryKeys[item.key] && (
                                                                        <>
                                                                            <p className="mt-2 detail-result-copy">{renderSearchText(item.summary)}</p>
                                                                            {!!item.keyPoints.length && (
                                                                                <div className="mt-3">
                                                                                    <div className="mb-2 detail-section-heading">핵심 발언</div>
                                                                                    <ul className="detail-list">
                                                                                        {item.keyPoints.map((point, pointIndex) => <li key={`${point}-${pointIndex}`}>{renderSearchText(point)}</li>)}
                                                                                    </ul>
                                                                                </div>
                                                                            )}
                                                                        </>
                                                                    )}
                                                                </article>
                                                            ))}
                                                        </div>
                                                    </>
                                                ) : !speakerActionBlockedMessage ? (
                                                    <InlineStateNote>
                                                        {isFiltering
                                                            ? '검색과 일치하는 참석자별 정리가 없습니다.'
                                                            : hasCompletedEmptySpeakerContext
                                                                ? '참석자별 정리 내용이 없습니다. 참석자 구분을 확인해 주세요.'
                                                                : organizeStatus ? '참석자별 정리 내용이 아직 없습니다.' : '참석자별 정리 내용이 없습니다. 정리를 실행해 주세요.'}
                                                    </InlineStateNote>
                                                ) : null}
                                            </div>
                                        )}
                                    </section>

                                </section>
                            )}

                            {detailTab === 'report' && (
                                <section
                                    id="meeting-detail-panel-report"
                                    role="tabpanel"
                                    aria-labelledby="meeting-detail-tab-report"
                                    className="detail-work-surface"
                                >
                                    <div className="detail-command-bar detail-command-bar-report" inert={detailLocked || undefined}>
                                        <div className="detail-command-actions detail-command-controls">
                                            <div className="detail-criteria-controls">
                                                <label className="detail-inline-select">
                                                    <span>보고 양식</span>
                                                    <select
                                                        value={reportOutputTemplate.id}
                                                        onChange={event => void handleSelectReportTemplate(event.target.value)}
                                                        disabled={generatingKind !== null || meetingReportIsGenerating}
                                                        aria-label="보고 양식 선택"
                                                    >
                                                        {reportTemplates.map(template => (
                                                            <option key={template.id} value={template.id}>
                                                                {template.name}
                                                            </option>
                                                        ))}
                                                    </select>
                                                </label>
                                                <div className="detail-context-menu-wrap" ref={reportTemplateMenuRef}>
                                                    <IconButton
                                                        id="report-template-menu-button"
                                                        variant="outline"
                                                        className="detail-context-menu-button"
                                                        icon={<MoreVertical size={16} />}
                                                        onClick={() => setIsReportTemplateMenuOpen(value => !value)}
                                                        aria-label="보고 양식 메뉴"
                                                        title="보고 양식 메뉴"
                                                        aria-haspopup="menu"
                                                        aria-expanded={isReportTemplateMenuOpen}
                                                        aria-controls="report-template-menu"
                                                        disabled={generatingKind !== null || meetingReportIsGenerating}
                                                    />
                                                    {isReportTemplateMenuOpen && (
                                                        <div
                                                            id="report-template-menu"
                                                            className="detail-context-menu"
                                                            role="menu"
                                                            aria-labelledby="report-template-menu-button"
                                                        >
                                                            <button type="button" role="menuitem" tabIndex={-1} onClick={handleOpenNewReportTemplate}>
                                                                <Plus size={14} />
                                                                추가
                                                            </button>
                                                            <button type="button" role="menuitem" tabIndex={-1} onClick={handleOpenEditReportTemplate} disabled={!canEditActiveReportTemplate}>
                                                                <Edit3 size={14} />
                                                                변경
                                                            </button>
                                                            <button
                                                                type="button"
                                                                role="menuitem"
                                                                tabIndex={-1}
                                                                className="detail-context-menu-danger"
                                                                onClick={handleDeleteReportTemplate}
                                                                disabled={!canEditActiveReportTemplate}
                                                            >
                                                                <Trash2 size={14} />
                                                                삭제
                                                            </button>
                                                            {!canCreateReportTemplate && (
                                                                <div className="detail-context-menu-note">
                                                                    최대 {MAX_CUSTOM_REPORT_TEMPLATES}개까지 저장할 수 있습니다.
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                            <div className="detail-output-actions">
                                                <OrganizeRunButton
                                                    ariaLabel="회의록 보고서 생성"
                                                    disabled={!canRunMeetingReportGeneration || generatingKind !== null || meetingReportGenerationStatus === 'generating'}
                                                    onClick={handleGenerateMeetingReport}
                                                    title={initialModelStatusPending ? MODEL_STATUS_PENDING_NOTE : reportActionButtonTitle}
                                                    icon={renderRunIcon('meetingReport', meetingReportGenerationStatus)}
                                                    label={reportActionButtonLabel}
                                                />
                                                <MeetingDownloadControl
                                                    meeting={selectedMeeting}
                                                    scope="report"
                                                    reportArchived={meetingReportIsStoredButNotCurrent}
                                                    presentation="button"
                                                    label="파일 저장"
                                                    className="detail-context-button"
                                                    onNotice={setNoticeMessage}
                                                    onError={message => showDetailError('report', message, 'warning')}
                                                    onSaved={showSavedFileToast}
                                                    onDownloadingChange={setIsDownloading}
                                                    beforeDownload={() => ensureNoUnsavedDraftChanges('파일 저장', 'report')}
                                                    disabled={isDownloading || !hasGeneratedMeetingReport || meetingReportIsGenerating}
                                                />
                                            </div>
                                        </div>
                                    </div>
                                    {reportTemplateError && (
                                        <div className="detail-context-inline-error" role="status">
                                            {reportTemplateError}
                                        </div>
                                    )}
                                    {/* One reserved status line: starting or finishing a report never pushes the body. */}
                                    <DetailStatusLine status={reportStatus} action={meetingReportIsGenerating ? undefined : renderModelSetupAction('report')} />
                                    {canShowAnyMeetingReport && selectedMeeting?.meetingReport ? (
                                        <div className="detail-report-result">
                                            {meetingReportTemplateName && (
                                                <div className="detail-report-meta">생성 양식: {meetingReportTemplateName}</div>
                                            )}
                                            {meetingReportIsStoredButNotCurrent && !meetingReportIsGenerating && (
                                                <div className="detail-report-archived">
                                                    현재 보고서는 이전 기록 정리 또는 보고 양식 기준으로 생성되었습니다. 아래 기존 보고서는 보관용으로 표시됩니다.
                                                </div>
                                            )}
                                            {(selectedMeeting.meetingReport.sections?.length ?? 0) > 0 ? (
                                                selectedMeeting.meetingReport.sections?.map(section => (
                                                    <section key={section.title} className="detail-report-result-section">
                                                        <h3 className="detail-section-heading">{section.title}</h3>
                                                        <p>{renderSearchText(section.content)}</p>
                                                    </section>
                                                ))
                                            ) : (
                                                <p className="detail-report-content">{renderSearchText(selectedMeeting.meetingReport.content)}</p>
                                            )}
                                        </div>
                                    ) : (
                                        <div className="detail-report-outline">
                                            <div>
                                                <div className="detail-report-title">{reportOutputTemplate.name}</div>
                                                <p>{reportOutputTemplate.purpose}</p>
                                            </div>
                                            <div className="detail-report-sections" aria-label="보고서 구성">
                                                {reportOutputTemplate.sections.map(section => (
                                                    <span key={section}>{section}</span>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </section>
                            )}

                            {detailTab === 'script' && (
                                <section
                                    id="meeting-detail-panel-script"
                                    role="tabpanel"
                                    aria-labelledby="meeting-detail-tab-script"
                                    className="detail-work-surface"
                                >
                                    <div className="mb-4 flex flex-col gap-3">
                                        <div className="detail-command-bar detail-command-bar-script" inert={detailLocked || undefined}>
                                            <div className="detail-command-primary">
                                                {!!speakersInTranscript.length && !isTranscriptEditing && (
                                                    isSpeakerLabelPanelOpen || hasSpeakerLabelChanges ? (
                                                        <>
                                                            <Button variant="outline" onClick={handleSaveSpeakerLabels} disabled={!hasSpeakerLabelChanges}>
                                                                <Save size={15} />
                                                                참석자 이름 저장
                                                            </Button>
                                                            <Button variant="ghost" onClick={handleCancelSpeakerLabelEdit}>
                                                                취소
                                                            </Button>
                                                        </>
                                                    ) : (
                                                        <Button id="speaker-label-trigger" variant="ghost" onClick={openSpeakerLabelEditor}>
                                                            <Edit3 size={15} />
                                                            참석자 이름 변경
                                                        </Button>
                                                    )
                                                )}
                                            </div>
                                            <div className="detail-command-actions">
                                                {!!selectedMeeting.editedDisplaySegments?.length && !isTranscriptEditing && !isSpeakerLabelPanelOpen && !hasSpeakerLabelChanges && (
                                                    <Button variant="outline" onClick={handleRevertTranscript}>
                                                        원본 복원
                                                    </Button>
                                                )}
                                                {isTranscriptEditing ? (
                                                    <>
                                                        <Button onClick={handleSaveTranscriptEdit}>
                                                            <Save size={15} />
                                                            저장
                                                        </Button>
                                                        <Button variant="outline" onClick={handleCancelTranscriptEdit}>
                                                            취소
                                                        </Button>
                                                    </>
                                                ) : !isSpeakerLabelPanelOpen && !hasSpeakerLabelChanges && (
                                                    <>
                                                        <Button variant="outline" onClick={() => void handleCopyEditableTranscript()} disabled={!displaySegments.length}>
                                                            <Copy size={15} />
                                                            복사
                                                        </Button>
                                                        <MeetingDownloadControl
                                                            meeting={selectedMeeting}
                                                            scope="transcript"
                                                            presentation="button"
                                                            label="대화록"
                                                            className="detail-secondary-action"
                                                            onNotice={setNoticeMessage}
                                                            onError={message => showDetailError('script', message, 'warning')}
                                                            onSaved={showSavedFileToast}
                                                            onDownloadingChange={setIsDownloading}
                                                            beforeDownload={() => ensureNoUnsavedDraftChanges('파일 저장', 'script')}
                                                            disabled={isDownloading || !displaySegments.length}
                                                        />
                                                        <Button id="transcript-edit-trigger" onClick={handleStartTranscriptEdit} disabled={!displaySegments.length}>
                                                            <Edit3 size={15} />
                                                            편집
                                                        </Button>
                                                    </>
                                                )}
                                            </div>
                                        </div>
                                        {/* Appears only after an action in this tab; the tabs and command bar above stay put. */}
                                        <DetailStatusLine status={placedDetailError('script')} reserve={false} />
                                        {!!selectedMeeting.editedDisplaySegments?.length && !isTranscriptEditing && (
                                            <InlineStateNote>
                                                현재 화면은 수정본 대화록입니다. 원본은 별도로 보존됩니다.
                                            </InlineStateNote>
                                        )}
                                        {!!speakersInTranscript.length && (isSpeakerLabelPanelOpen || hasSpeakerLabelChanges) && (
                                            <SpeakerLabelPanel
                                                panelRef={speakerLabelsPanelRef}
                                                speakers={speakersInTranscript}
                                                drafts={speakerLabelDrafts}
                                                hasChanges={hasSpeakerLabelChanges}
                                                getTone={getSpeakerTone}
                                                getName={defaultSpeakerName}
                                                onChange={(speaker, value) => setSpeakerLabelDrafts(prev => ({
                                                    ...prev,
                                                    [speaker]: value,
                                                }))}
                                                onSave={handleSaveSpeakerLabels}
                                                onClear={handleClearSpeakerLabel}
                                            />
                                        )}
                                    </div>
                                    {(isTranscriptEditing ? transcriptSegmentDrafts.length : visibleSegments.length) ? (
                                        <div className="script-list">
                                            {(isTranscriptEditing ? transcriptSegmentDrafts : visibleSegments).map((segment, index) => {
                                                const warning = looksLikeKoreanMisrecognition(segment.text);
                                                const reviewIssues = getTranscriptReviewIssues(segment, selectedMeeting.segments ?? []);
                                                const speakerTone = getSegmentSpeakerTone(segment, index);
                                                return (
                                                    <article key={`${segment.start}-${index}`} className={`speaker-turn script-row ${speakerTone} ${warning ? 'speaker-turn-warning' : ''}`}>
                                                        <div className="script-time-range" title={`${segment.start} - ${segment.end}`}>
                                                            {segment.start}<span className="sr-only"> - {segment.end}</span>
                                                        </div>
                                                        <div className="speaker-meta script-meta">
                                                            <div className="speaker-label">
                                                                <span className="speaker-dot" />
                                                                <span>{renderSearchText(isUnassignedSpeaker(segment.speaker) ? '참석자 미확인' : segment.displaySpeaker || segment.speaker || '참석자')}</span>
                                                            </div>
                                                            <div className="script-badge-row">
                                                                {/* The red edge alone is a colour-only signal; name what to check. It opens to its reason like the review marks beside it, so keyboard and touch reach it too. */}
                                                                {warning && (
                                                                    <details className="script-review-details">
                                                                        <summary className="script-badge">인식 확인 필요</summary>
                                                                        <p className="script-review-note">영문으로 인식된 부분이 많습니다. 실제 발언과 같은지 확인해 주세요.</p>
                                                                    </details>
                                                                )}
                                                                <TranscriptReviewBadges key={`${selectedMeeting.id}:${segment.start}:${index}`} issues={reviewIssues} audioAvailable={Boolean(audioSourceUrl)} onListen={(start, end) => {
                                                                    const audio = reviewAudioRef.current;
                                                                    if (!audio) return;
                                                                    const request = ++reviewAudioRequestRef.current;
                                                                    const meetingId = selectedMeeting.id;
                                                                    reviewAudioEndRef.current = end;
                                                                    void (async () => {
                                                                        try {
                                                                            audio.currentTime = start;
                                                                            await audio.play();
                                                                        } catch {
                                                                            if (reviewAudioRequestRef.current !== request || reviewAudioRef.current !== audio || currentSelectedMeetingIdRef.current !== meetingId) return;
                                                                            reviewAudioEndRef.current = null;
                                                                            showDetailError('script', '해당 구간을 재생하지 못했습니다. 음성 재생기를 확인해 주세요.');
                                                                        }
                                                                    })();
                                                                }} />
                                                            </div>
                                                        </div>
                                                        {isTranscriptEditing ? (
                                                            <textarea
                                                                value={segment.text}
                                                                onChange={event => handleTranscriptDraftChange(index, event.target.value)}
                                                                className="script-edit-textarea"
                                                                aria-label={`${segment.displaySpeaker || segment.speaker || '참석자'} 대화록 수정`}
                                                            />
                                                        ) : (
                                                            <p className="speaker-text script-text">{renderSearchText(segment.text)}</p>
                                                        )}
                                                    </article>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <InlineStateNote>
                                            {/* While a stopped or failed analysis still owns 처리 상태, its card names the cause and the next step; do not send the user elsewhere. */}
                                            {isFiltering ? '검색과 일치하는 대화록이 없습니다. 검색어를 바꾸거나 지워 주세요.' : analysisRunning ? '대화록을 만들고 있습니다.' : (analysisLocked || (analysisFailed && analysisMeeting?.id === selectedMeeting.id)) ? '분석을 마치지 못해 대화록이 없습니다. 처리 상태의 안내를 확인해 주세요.' : '대화록 내용이 없습니다. 새 회의록에서 음성 파일을 다시 분석해 주세요.'}
                                        </InlineStateNote>
                                    )}
                                </section>
                            )}
                        </div>
                    </div>
                </div>
            </article>
            {isContextTemplateModalOpen && (
                <div className="context-template-modal-backdrop" role="presentation">
                    <section
                        ref={contextTemplateModalRef}
                        className="context-template-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="context-template-modal-title"
                        tabIndex={-1}
                    >
                        <div className="context-template-modal-header">
                            <div>
                                <h3 id="context-template-modal-title">
                                    {contextTemplateDraftId ? '정리 맥락 수정' : '정리 맥락 추가'}
                                </h3>
                                <p>자주 쓰는 회의 맥락과 정리 프롬프트를 저장해 다음 회의록에서 재사용합니다.</p>
                                <p className="context-template-count">
                                    사용자 맥락 {customContextTemplateCount}/{MAX_CUSTOM_CONTEXT_TEMPLATES}
                                </p>
                            </div>
                            <IconButton
                                variant="outline"
                                icon={<X size={18} />}
                                onClick={handleCloseContextTemplateModal}
                                aria-label="정리 맥락 창 닫기"
                                title="닫기"
                            />
                        </div>
                        <div className="context-template-form">
                            <label>
                                <span>제목</span>
                                <Input
                                    value={contextTemplateTitle}
                                    onChange={event => setContextTemplateTitle(event.target.value)}
                                    placeholder="예: LMO 심사 회의, 월간 사업 점검"
                                    autoFocus
                                />
                            </label>
                            <label>
                                <span>정리 프롬프트</span>
                                <textarea
                                    value={contextTemplatePrompt}
                                    onChange={event => setContextTemplatePrompt(event.target.value)}
                                    className="context-template-textarea"
                                    placeholder="예: 심사 안건, 위해성 평가 쟁점, 보완 요청, 결정사항을 중심으로 정리한다."
                                />
                            </label>
                            {contextTemplateError && (
                                <div className="context-template-error" role="alert">
                                    {contextTemplateError}
                                </div>
                            )}
                        </div>
                        <div className="context-template-modal-actions">
                            <Button variant="outline" onClick={handleCloseContextTemplateModal}>
                                취소
                            </Button>
                            <Button
                                onClick={() => void handleSaveContextTemplate()}
                                disabled={!contextTemplateTitle.trim() || !contextTemplatePrompt.trim() || (!contextTemplateDraftId && !canCreateContextTemplate)}
                            >
                                저장
                            </Button>
                        </div>
                    </section>
                </div>
            )}
            {isReportTemplateModalOpen && (
                <div className="context-template-modal-backdrop" role="presentation">
                    <section
                        ref={reportTemplateModalRef}
                        className="context-template-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="report-template-modal-title"
                        tabIndex={-1}
                    >
                        <div className="context-template-modal-header">
                            <div>
                                <h3 id="report-template-modal-title">
                                    {reportTemplateDraftId ? '보고 양식 수정' : '보고 양식 추가'}
                                </h3>
                                <p>회의록 보고서를 만들 때 적용할 보고 형식과 섹션 순서를 저장합니다.</p>
                                <p className="context-template-count">
                                    사용자 양식 {customReportTemplateCount}/{MAX_CUSTOM_REPORT_TEMPLATES}
                                </p>
                            </div>
                            <IconButton
                                variant="outline"
                                icon={<X size={18} />}
                                onClick={handleCloseReportTemplateModal}
                                aria-label="보고 양식 창 닫기"
                                title="닫기"
                            />
                        </div>
                        <div className="context-template-form">
                            <label>
                                <span>제목</span>
                                <Input
                                    value={reportTemplateTitle}
                                    onChange={event => setReportTemplateTitle(event.target.value)}
                                    placeholder="예: 심사위원회 보고 양식"
                                    autoFocus
                                />
                            </label>
                            <label>
                                <span>보고 지시문</span>
                                <textarea
                                    value={reportTemplatePurpose}
                                    onChange={event => setReportTemplatePurpose(event.target.value)}
                                    className="context-template-textarea"
                                    placeholder="예: 회의 목적, 주요 논의, 결정사항, 후속 조치를 보고 문체로 간결하게 정리한다."
                                />
                            </label>
                            <label>
                                <span>섹션 순서</span>
                                <textarea
                                    value={reportTemplateSections}
                                    onChange={event => setReportTemplateSections(event.target.value)}
                                    className="context-template-textarea context-template-textarea-compact"
                                    placeholder={'보고 개요\n주요 논의\n결정사항\n후속 조치'}
                                />
                            </label>
                            {reportTemplateError && (
                                <div className="context-template-error" role="alert">
                                    {reportTemplateError}
                                </div>
                            )}
                        </div>
                        <div className="context-template-modal-actions">
                            <Button variant="outline" onClick={handleCloseReportTemplateModal}>
                                취소
                            </Button>
                            <Button
                                onClick={() => void handleSaveReportTemplate()}
                                disabled={!reportTemplateTitle.trim() || !reportTemplatePurpose.trim() || !reportTemplateSections.trim() || (!reportTemplateDraftId && !canCreateReportTemplate)}
                            >
                                저장
                            </Button>
                        </div>
                    </section>
                </div>
            )}
            {pendingTemplateDelete && (
                <div className="context-template-modal-backdrop" role="presentation">
                    <section
                        ref={deleteTemplateModalRef}
                        className="context-template-modal context-template-confirm-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="template-delete-modal-title"
                        tabIndex={-1}
                    >
                        <div className="context-template-modal-header">
                            <div>
                                <h3 id="template-delete-modal-title">
                                    {pendingTemplateDelete.kind === 'context' ? '정리 맥락 삭제' : '보고 양식 삭제'}
                                </h3>
                                <p>
                                    삭제하면 저장된 사용자 목록에서 사라지고 현재 회의는 기본값으로 돌아갑니다. 삭제 직후 알림에서 되돌릴 수 있습니다.
                                </p>
                            </div>
                            <IconButton
                                variant="outline"
                                icon={<X size={18} />}
                                onClick={handleCloseTemplateDeleteModal}
                                aria-label="삭제 확인 창 닫기"
                                title="닫기"
                                disabled={isDeletingTemplate}
                            />
                        </div>
                        <div className="context-template-delete-summary">
                            <span>{pendingTemplateDelete.kind === 'context' ? '정리 맥락' : '보고 양식'}</span>
                            <strong>{pendingTemplateDelete.name}</strong>
                        </div>
                        {templateDeleteError && (
                            <div className="context-template-error" role="alert">
                                {templateDeleteError}
                            </div>
                        )}
                        <div className="context-template-modal-actions">
                            <Button variant="outline" onClick={handleCloseTemplateDeleteModal} disabled={isDeletingTemplate}>
                                취소
                            </Button>
                            <Button
                                className="context-template-delete-button"
                                onClick={() => void handleConfirmTemplateDelete()}
                                disabled={isDeletingTemplate}
                            >
                                {isDeletingTemplate ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                                삭제
                            </Button>
                        </div>
                    </section>
                </div>
            )}
        </div>
        <MeetingScrollToTop surfaceRef={detailSurfaceRef} viewKey={`${selectedMeeting.id}/${detailTab}`} />
        </>
    );
};
