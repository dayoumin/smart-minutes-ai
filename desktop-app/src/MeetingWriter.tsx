import {
    AUDIO_RETENTION_COMPLETION_NOTE,
    analysisContentForRecord,
    upsertMeetingRecord,
    deleteMeetingRecordForJob,
    updateMeetingAnalysisStatus,
} from './analysisMeetingPersistence';
import type { AnalyzeResult } from './analysisMeetingPersistence';
import { getDiarizationStepPercent } from './diarizationProgress';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ArrowLeft, CheckCircle2, CircleHelp, FileAudio, FileText, FolderOpen, Loader2, Pause, Play, Plus, RefreshCw, Settings, ShieldCheck, Square, Trash2, UploadCloud, X } from 'lucide-react';
import { ReplaceMeetingFileButton } from './ReplaceMeetingFileButton';
import { WriterSpeechModelPicker } from './WriterSpeechModelPicker';
import { getDefaultSpeechModel, getSpeechChoice, speechChoices, useSpeechModelPreference } from './writerSpeechChoices';
import {
    ANALYSIS_RESUME_DRAFTS_UPDATED_EVENT,
    AnalysisResumeDraft,
    AnalysisResumeDraftFileKey,
    AnalysisResumeDraftStatus,
    AnalysisResumeDraftUnavailableReason,
    getAnalysisResumeDraft,
    getResumeCandidateKey,
    getResumeDraftKey,
    listAnalysisResumeDrafts,
    listSuppressedResumeCandidateKeys,
    markAnalysisResumeDraftUnavailable,
    markAnalysisResumeDraftsForKeyUnavailable,
    queuePendingCancelledAnalysisCleanup,
    queuePendingAnalysisDraftCleanup,
    removeAnalysisResumeDraft,
    removePendingCancelledAnalysisCleanup,
    removePendingAnalysisDraftCleanup,
    suppressResumeCandidateKey,
    sameSttHotwords,
    unsuppressResumeCandidateKey,
    upsertAnalysisResumeDraft,
} from './analysisResumeDrafts';
import type { LeaveGuard } from './appView';
import { Button, TooltipIconButton, Input, ProgressBar, StatusBanner, AppToast, AppToastMessage, AppToastTone, getAppToastHost, useAppDialog } from './components/common';
import { ProcessingInfoButton } from './DesktopInstallDownload';
import type { MeetingRecord } from './meetingRepository';
import { getApiBase, isTauriRuntime, openSavedFileLocation, writeFrontendLog } from './apiBase';
import { BRAND_NAME, LOCAL_ENGINE_NAME, withJosa } from './brand';
import {
    describeAnalysisError,
    EngineError,
    readApiErrorInfo,
    readApiErrorMessage as readResponseError,
    toUserFacingError,
    type UserErrorCause,
} from './apiError';
import { getAnalysisDurationLimitError, MAX_ANALYSIS_DURATION_SECONDS } from './analysisMediaLimit';
import { formatAnalysisDuration, getTranscriptReadyProgressPercent } from './analysisTimeEstimate';
import {
    DEFAULT_CONTEXT_TEMPLATE_ID,
    DEFAULT_REPORT_TEMPLATE_ID,
    getContextTemplateById,
    getReportTemplateById,
    buildMeetingKeyTermsGlossaries,
    getMeetingKeyTerms,
    normalizeMeetingKeyTerms,
} from './meetingKnowledge';
import { claimAnalysisJob, queueAnalysisJobMutation, releaseAnalysisJob } from './analysisJobRuntime';
import {
    isActionableResumeDraft,
    refreshAnalysisResumeSnapshot,
    requestAnalysisRecoverySync,
    useAnalysisResumeSnapshot,
    type AnalysisResumeSyncStatus,
} from './analysisResumeState';
import { localEngineClient } from './localEngineClient';
import { requestFiniteEngineJson } from './localEngineClientCore';
import {
    ANALYSIS_SETTINGS_UPDATED, isModelStatusInspectionFailure, notifyModelAvailabilityUpdated, readModelStatus, requestModelStatus,
    subscribeToModelStatusChanges, type ModelStatus, type ModelsPayload,
} from './localEngineModelStatus';
import { useLocalEngineConnection } from './LocalEngineConnectionContext';
import { canUseLocalEngineCapability, transportFromHealthEvidence } from './localEngineConnection';
import type { LocalEngineProbePayload } from './localEngineConnection';
import { LocalEngineCodeDialog } from './LocalEngineCodeDialog';
import { useLocalEngineConnectionControls } from './useLocalEngineConnectionControls';
import { WriterActionRow } from './WriterActionRow';
import { useWriterSpeechModelDownload } from './useWriterSpeechModelDownload';
import { isSummaryRuntimeMissing, setSummaryRuntimeFollowUpRequest, useSummaryRuntimeFollowUp } from './useSummaryRuntimeFollowUp';
import { selectWriterStatusRow, WRITER_FILE_FIELD_LABEL, type WriterStatusAction } from './writerStatusRow';
import { useUpdateControls } from './UpdateContext';
import { getMeetingStorageNotice, type MeetingStorageSettings } from './meetingStorageNotice';

const ANALYSIS_MODE = import.meta.env.VITE_ANALYSIS_MODE ?? 'real';
const sampleJobId = import.meta.env.VITE_SAMPLE_JOB_ID;
// Match the local WAV's file identity so a paused analysis can resume via file selection.
const sampleModified = Number(import.meta.env.VITE_SAMPLE_LAST_MODIFIED);
const BACKEND_READY_TIMEOUT_MS = 45_000;
const BACKEND_READY_INTERVAL_MS = 1_000;
// After the first 45s the writer keeps checking slowly so the not-connected hint clears once the engine starts.
const READINESS_SLOW_POLL_MS = 10_000;
const DESKTOP_ENGINE_NOT_READY_MESSAGE = '분석 기능이 아직 준비되지 않았습니다. 첫 실행은 몇 분 걸릴 수 있으며, 계속되면 앱을 다시 실행해 주세요.';
// Why the step after a saved transcript did not finish ("메모리가 부족해 참석자 구분을 마치지 못했습니다").
const TRANSCRIPT_KEPT_CAUSE_CLAUSES: Partial<Record<UserErrorCause, string>> = {
    memory: '메모리가 부족해 ',
    'disk-space': '저장 공간이 부족해 ',
    timeout: '응답이 너무 오래 걸려 ',
    'engine-disconnected': '분석 기능 연결이 끊겨 ',
};
// Each request before the analysis stream (settings, readiness, resume check, storage check) gives up after this.
const PREPARATION_REQUEST_TIMEOUT_MS = 15_000;
const LONG_MEDIA_NOTICE_SECONDS = 30 * 60;
const VERY_LONG_MEDIA_NOTICE_SECONDS = 90 * 60;
const PARTICIPANT_SEPARATION_CAUTION_SECONDS = 140 * 60;
const SHOW_AUDIO_EXTRACT_TOOL = false;
const LOCAL_ENGINE_CONNECTION_UI_ENABLED = import.meta.env.VITE_LOCAL_ENGINE_CONNECTION_UI === 'true'
    || (import.meta.env.DEV
        && typeof window !== 'undefined'
        && new URLSearchParams(window.location.search).get('localEngineConnection') === '1');
// The development server shows people the page the website shows. Playwright checks (webdriver) name the mode they
// need, and `?localEngineConnection=0` opens the plain development page.
const DEVELOPMENT_WEB_PREVIEW = import.meta.env.DEV
    && ANALYSIS_MODE === 'real'
    && typeof window !== 'undefined'
    && !window.navigator.webdriver
    && !new URLSearchParams(window.location.search).has('localEngineConnection');
const getNowMs = (): number => Date.now();
// datetime-local expects local wall-clock time; toISOString() would be UTC (9 hours early in KST).
const toLocalDateTimeInputValue = (value: Date = new Date()): string => {
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}`;
};

const getAdjustedEtaSeconds = (
    etaSeconds: number | null,
    receivedAt: number | null,
    nowMs: number,
): number | null => {
    if (typeof etaSeconds !== 'number' || !Number.isFinite(etaSeconds) || etaSeconds < 0) return null;
    if (!receivedAt) return etaSeconds;
    const elapsedSeconds = Math.floor(Math.max(0, nowMs - receivedAt) / 1000);
    return Math.max(0, etaSeconds - elapsedSeconds);
};

const getSelectedFileProcessingGuidance = (
    durationSeconds: number | null,
    includeDiarizationDuringAnalysis: boolean,
): string | null => {
    if (getAnalysisDurationLimitError(durationSeconds)) return null;
    if (!durationSeconds || durationSeconds < LONG_MEDIA_NOTICE_SECONDS) return null;
    if (includeDiarizationDuringAnalysis) {
        if (durationSeconds >= PARTICIPANT_SEPARATION_CAUTION_SECONDS) {
            return '매우 긴 파일입니다. 참석자 구분까지 이어서 실행하면 오래 걸릴 수 있습니다. 대화록을 먼저 보려면 설정에서 참석자 구분을 끄세요.';
        }
        return '긴 파일입니다. 참석자 구분까지 이어서 실행하므로 전체 완료까지 시간이 더 걸릴 수 있습니다.';
    }
    if (durationSeconds >= PARTICIPANT_SEPARATION_CAUTION_SECONDS) {
        return '매우 긴 파일입니다. 대화록을 먼저 저장합니다. 참석자 구분은 PC 상태에 따라 결과 화면에서 실행하지 못할 수 있습니다.';
    }
    if (durationSeconds >= VERY_LONG_MEDIA_NOTICE_SECONDS) {
        return '긴 파일입니다. 대화록을 먼저 저장하고, 참석자 구분과 정리는 결과 화면에서 실행할 수 있습니다.';
    }
    return '긴 파일입니다. 대화록을 먼저 저장한 뒤 참석자 구분과 정리를 결과 화면에서 실행할 수 있습니다.';
};

const getAnalysisProgressGuidance = (
    durationSeconds: number | null,
    isTranscriptReady: boolean,
    includeDiarizationDuringAnalysis: boolean,
): string | null => {
    if (isTranscriptReady) {
        return includeDiarizationDuringAnalysis
            ? '대화록을 저장했습니다.'
            : '대화록을 저장했습니다. 보관된 음성으로 참석자 구분과 정리를 실행할 수 있습니다.';
    }
    if (!durationSeconds || durationSeconds < LONG_MEDIA_NOTICE_SECONDS) return null;
    if (durationSeconds >= VERY_LONG_MEDIA_NOTICE_SECONDS) {
        return includeDiarizationDuringAnalysis
            ? '파일이 길어 시간이 오래 걸릴 수 있습니다. 대화록이 준비된 뒤 참석자 구분까지 이어서 실행합니다.'
            : '파일이 길어 시간이 오래 걸릴 수 있습니다. 대화록 예상은 저장 기준이며, 완료된 진행분은 이어서 사용할 수 있게 남깁니다.';
    }
    return includeDiarizationDuringAnalysis
        ? '대화록이 준비된 뒤 참석자 구분까지 이어서 실행합니다.'
        : '대화록 예상은 저장 기준입니다. 참석자 구분과 정리는 결과 화면에서 실행할 수 있습니다.';
};

interface ResumeCandidate {
    job_id: string;
    stage: string;
    updated_at?: string;
    created_at?: string;
    resume_supported: boolean;
    active: boolean;
    chunk_count: number;
    completed_chunk_count: number;
    stt_hotwords_match?: boolean;
    last_progress?: {
        message?: string;
        progress?: number;
        status?: string;
        eta_seconds?: number | null;
        etaSeconds?: number | null;
    };
}

interface ResumeCandidatesPayload {
    candidates?: ResumeCandidate[];
    recommended_job_id?: string | null;
}

interface AnalysisStoragePreflightPayload {
    ok?: boolean;
    level?: 'ok' | 'warning' | 'error';
    reason?: string;
    message?: string;
    required_bytes?: number;
    available_bytes?: number | null;
    target_dir?: string;
}

type ReadinessState = 'checking' | 'server-waiting' | 'ready' | 'missing-models' | 'error';
type AnalysisPhase = 'idle' | 'checking-server' | 'checking-models' | 'analyzing' | 'error';
type AnalysisStopAction = 'stop' | 'cancel';
type AudioExtractNotice = { tone: 'success' | 'error'; message: string; savedPath?: string | null; elapsedMs?: number };

interface CompletionNotice {
    elapsedMs: number;
    note?: string;
    autoSaveNote?: string;
}

interface AnalysisSettingsResponse {
    diarization?: {
        generate_during_analysis?: boolean;
    };
    privacy?: MeetingStorageSettings;
}

interface ReadinessCheck {
    state: ReadinessState;
    message: string;
    models?: ModelsPayload;
    /** The engine answered /api/health, even if it is not ready yet. */
    reachable?: boolean;
    /** A refused request needs the user's connection flow, not another background request. */
    connectionRequired?: boolean;
}

interface ReadinessOptions {
    soft?: boolean;
    /** A stopped analysis preparation aborts its check; an aborted check changes no readiness state. */
    signal?: AbortSignal;
}

const getFallbackAnalysisMessage = (phase: AnalysisPhase, progressPercent: number): string => {
    if (phase === 'checking-server') return '분석 기능 확인 중';
    if (phase === 'checking-models') return '모델 확인 중';
    if (progressPercent >= 95) return '저장 중';
    if (progressPercent >= 80) return '대화록 저장 중';
    if (progressPercent >= 25) return '음성 인식 중';
    return '분석 시작 중';
};

const parseSseChunk = (chunk: string): string[] => {
    return chunk
        .split('\n\n')
        .map(block =>
            block
                .split('\n')
                .filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).trim())
                .join('\n')
        )
        .filter(Boolean);
};

const formatFileSize = (bytes: number): string => {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024).toFixed(1)} KB`;
};

const AUDIO_FILE_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.wma']);
const VIDEO_FILE_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm']);
const formatNames = (extensions: Set<string>) => Array.from(extensions, ext => ext.slice(1).toUpperCase()).join(', ');
const AUDIO_FORMAT_LABEL = formatNames(AUDIO_FILE_EXTENSIONS);
const VIDEO_FORMAT_LABEL = formatNames(VIDEO_FILE_EXTENSIONS);
const ACCEPTED_MEETING_MEDIA = [
    'audio/*',
    'video/*',
    ...AUDIO_FILE_EXTENSIONS,
    ...VIDEO_FILE_EXTENSIONS,
].join(',');

const getFileExtension = (filename: string): string => {
    const match = filename.toLowerCase().match(/\.[^.]+$/);
    return match ? match[0] : '';
};

const getMeetingTitleFromFilename = (filename: string): string => {
    const extension = getFileExtension(filename);
    const filenameWithoutExtension = extension ? filename.slice(0, -extension.length) : filename;
    return filenameWithoutExtension.trim() || filename.trim();
};

const getFileKind = (selectedFile: File): 'audio' | 'video' | 'unknown' => {
    if (selectedFile.type.startsWith('audio/')) return 'audio';
    if (selectedFile.type.startsWith('video/')) return 'video';
    const extension = getFileExtension(selectedFile.name);
    if (AUDIO_FILE_EXTENSIONS.has(extension)) return 'audio';
    if (VIDEO_FILE_EXTENSIONS.has(extension)) return 'video';
    return 'unknown';
};

/** Waits `ms`, or less when `signal` aborts first (a stopped preparation should not linger). */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise(resolve => {
    if (signal?.aborted) {
        resolve();
        return;
    }
    const timerId = window.setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
        window.clearTimeout(timerId);
        resolve();
    }, { once: true });
});

/** A preparation request that a stop can abort and that fails with a TimeoutError if the engine stops answering. */
const requestWithinPreparationTimeout = (
    path: string,
    init: RequestInit = {},
): Promise<Response> => requestFiniteEngineJson(localEngineClient, path, init, PREPARATION_REQUEST_TIMEOUT_MS);

// One sentence for missing required models. Point at 모델 받기 only when Settings can actually download one of them.
const describeMissingModels = (models: ModelStatus[] = [], diarizationDuringAnalysis = false): string => {
    const missing = models.filter(model => model.required && !model.installed);
    // The diarization model is required only while 참석자 구분까지 이어서 실행 is on; turning it off is the quick way through.
    if (diarizationDuringAnalysis && missing.length > 0 && missing.every(model => model.key === 'diarization')) {
        return '참석자 구분 모델이 없습니다. 설정에서 참석자 구분 실행을 끄면 대화록부터 만들 수 있습니다.';
    }
    const list = missing.map(model => getUserModelLabel(model)).join(', ') || '필수 모델';
    if (missing.some(model => model.downloadable)) {
        return `분석을 시작하려면 ${list} 준비가 필요합니다. 모델 받기를 누르면 설정에서 바로 받을 수 있습니다.`;
    }
    // The web app's engine is the downloaded connection program; only the desktop app is reinstalled under the brand itself.
    const reinstallTarget = isTauriRuntime() ? BRAND_NAME : LOCAL_ENGINE_NAME;
    return `분석을 시작하려면 ${list} 준비가 필요합니다. 이 모델은 설정에서 받을 수 없으니 ${withJosa(reinstallTarget, '을/를')} 다시 설치해 주세요.`;
};

const getUserModelLabel = (model: ModelStatus): string => {
    if (model.key === 'stt_faster_whisper') return '음성 인식 기본 모델';
    if (model.key === 'diarization') return '참석자 구분';
    return model.label;
};

const translateStatusMessage = (message: string): string => {
    const normalized = message.trim();
    const stallSuffix = ' 같은 단계가 오래 걸리고 있습니다. 진행이 바뀌지 않으면 취소 후 다시 시도해 주세요.';
    const isStalled = normalized.endsWith(stallSuffix);
    const baseMessage = isStalled ? normalized.slice(0, -stallSuffix.length) : normalized;
    const chunkMatch = baseMessage.match(/^Transcribing chunk (\d+)\/(\d+)/);
    if (chunkMatch) {
        return `음성 인식 ${chunkMatch[1]}/${chunkMatch[2]} 구간`;
    }

    const statusMap: Record<string, string> = {
        '업로드 파일 저장 완료': '파일 저장 완료',
        '음성 인식 모델 확인 중': '모델 확인 중',
        '음성 인식 모델 준비 완료': '모델 준비 완료',
        'Converting to WAV...': '음성 추출 중',
        'Preparing audio chunks...': '구간 나누는 중',
        '음성 인식이 완료되었습니다. 후처리를 준비하고 있습니다.': '후처리 준비 중',
        'Primary speech recognition failed; using fallback model...': '음성 인식 재시도 중',
        'Speaker Diarization & Alignment...': '참석자 구분 중',
        '화자 구간 분석 완료. 문장 시간과 맞추는 중': '참석자 구간 확인 완료. 문장 시간과 맞추는 중',
        'Summarizing with Local LLM...': '요약 정리 중',
        '대화록 생성이 완료되었습니다. 정리는 회의 기록에서 별도로 실행해 주세요.': '대화록 저장 완료',
        'Saving results...': '저장 중',
    };

    return statusMap[baseMessage] || baseMessage;
};

const formatDuration = (seconds: number): string => {
    const totalSeconds = Math.max(0, Math.round(seconds));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const remainingSeconds = totalSeconds % 60;

    if (hours > 0) return `${hours}시간 ${minutes}분`;
    if (minutes > 0) return `${minutes}분 ${remainingSeconds}초`;
    return `${remainingSeconds}초`;
};

const formatResumeUpdatedAt = (value?: string): string => {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('ko-KR', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    });
};

const getResumeUnavailableReasonLabel = (draft: AnalysisResumeDraft): string => {
    if (draft.status === 'active') return '이미 분석이 진행 중입니다. 진행이 끝나거나 중단된 뒤 이어갈 수 있습니다.';
    if (draft.resumeUnavailableReason === 'no-checkpoint') return '재사용 가능한 체크포인트가 없습니다.';
    if (draft.resumeUnavailableReason === 'file-mismatch') return '선택한 파일이 이 기록의 파일과 다릅니다.';
    if (draft.resumeUnavailableReason === 'completed') return '분석이 완료되어 이어할 필요가 없습니다. 결과는 회의 기록에서 확인하세요.';
    if (draft.resumeUnavailableReason === 'not-candidate') return '현재 재사용 후보로 확인되지 않았습니다.';
    if (draft.resumeEligible === false) return '재사용 가능한 진행분이 없습니다.';
    return '';
};

const getResumeStartErrorMessage = (draft: AnalysisResumeDraft): string => {
    if (draft.status === 'active') {
        return '이 분석은 다른 실행에서 진행 중입니다. 상태를 다시 확인하거나 필요하면 기록을 삭제할 수 있습니다.';
    }
    const reason = getResumeUnavailableReasonLabel(draft);
    return reason
        ? `이전 분석 기록을 이어서 진행할 수 없습니다. ${reason}`
        : '이전 분석 기록을 이어서 진행할 수 없습니다. 새 분석으로 시작할 수 있습니다.';
};

const isMatchingResumeDraftFile = (draft: AnalysisResumeDraft, selectedFile: File | null): boolean => {
    if (!selectedFile) return false;
    return (
        draft.sourceFilename === selectedFile.name
        && draft.sourceSize === selectedFile.size
        && draft.sourceLastModified === selectedFile.lastModified
    );
};

// One line of facts for the resume choice dialog: when it stopped, at which step, and how much is reusable.
const getResumePromptDescription = (candidate: ResumeCandidate): string => {
    const stageLabel = translateStatusMessage(candidate.last_progress?.message || candidate.stage);
    const updatedAt = formatResumeUpdatedAt(candidate.updated_at);
    const chunkLabel = candidate.chunk_count > 0
        ? `음성 인식 ${candidate.completed_chunk_count}/${candidate.chunk_count} 구간 완료`
        : '';
    const facts = [updatedAt, stageLabel, chunkLabel].filter(Boolean).join(' · ');
    return `${facts ? `${facts}. ` : ''}이어서 분석하면 끝난 구간은 다시 인식하지 않습니다.`;
};

const sortResumeCandidates = (
    candidates: ResumeCandidate[] = [],
    recommendedJobId?: string | null,
): ResumeCandidate[] => (
    [...candidates].sort((a, b) => {
        if (a.job_id === recommendedJobId) return -1;
        if (b.job_id === recommendedJobId) return 1;
        return 0;
    })
);

const filterPromptableResumeCandidates = (
    candidates: ResumeCandidate[],
    options: {
        suppressed: boolean;
        selectedJobId?: string | null;
    },
): ResumeCandidate[] => (
    candidates.filter(candidate => !options.suppressed || candidate.job_id === options.selectedJobId)
);

const getCompletionResumeNote = (resume?: AnalyzeResult['resume']): string | undefined => {
    if (!resume?.requested) return undefined;
    if (resume.mode === 'fallback_fresh_start') {
        return '이전 분석 기록과 일치하지 않아 이번 분석은 처음부터 다시 진행했습니다.';
    }
    if (resume.mode === 'reused_stt_and_diarization') {
        const reusedChunkCount = resume.reused_chunk_count || 0;
        return reusedChunkCount > 0
            ? `이전 음성 인식 진행분 ${reusedChunkCount}개 구간과 참석자 구분 결과를 재사용했습니다.`
            : '이전 참석자 구분 결과를 재사용했습니다.';
    }
    if (resume.mode === 'reused_diarization') {
        return '이전 참석자 구분 결과를 재사용했습니다.';
    }
    if (resume.mode === 'reused_stt' && (resume.reused_chunk_count || 0) > 0) {
        return `이전 음성 인식 진행분 ${resume.reused_chunk_count}개 구간을 재사용했습니다.`;
    }
    return undefined;
};

const getAutoSaveCompletionNote = (result: AnalyzeResult): string | undefined => {
    const savedKinds = [
        result.auto_saved_files?.hwpx ? '회의록 HWPX' : '',
        result.auto_saved_files?.audio ? '음성 파일' : '',
    ].filter(Boolean);
    const failedKinds = [
        result.auto_save_errors?.hwpx ? `HWPX(${result.auto_save_errors.hwpx})` : '',
        result.auto_save_errors?.audio ? `음성 파일(${result.auto_save_errors.audio})` : '',
    ].filter(Boolean);

    const notes: string[] = [];
    if (savedKinds.length) {
        notes.push(`${savedKinds.join(', ')}을 다운로드 폴더에 자동 저장했습니다.`);
    }
    if (!result.auto_saved_files?.audio && result.outputs?.audio && !result.auto_save_errors?.audio) {
        notes.push(AUDIO_RETENTION_COMPLETION_NOTE);
    }
    if (failedKinds.length) {
        notes.push(`${failedKinds.join(', ')} 자동 저장은 실패했습니다.`);
    }
    return notes.length ? notes.join(' ') : undefined;
};

const requestAnalysisStoragePreflight = async (
    selectedFile: File,
    durationSeconds: number | null,
    signal?: AbortSignal,
): Promise<AnalysisStoragePreflightPayload> => {
    const response = await requestWithinPreparationTimeout('/api/analyze/preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            file_size: selectedFile.size,
            duration_seconds: durationSeconds,
            source_filename: selectedFile.name,
        }),
        signal,
    });
    if (!response.ok) {
        const detailText = await response.text().catch(() => '');
        let message = detailText;
        if (detailText.startsWith('{')) {
            try {
                const parsedDetail = JSON.parse(detailText) as { detail?: string };
                message = parsedDetail.detail || detailText;
            } catch {
                message = detailText;
            }
        }
        throw new Error(message || '저장 공간을 확인하지 못했습니다.');
    }
    return await response.json() as AnalysisStoragePreflightPayload;
};

const toResumeDraftFileKey = (selectedFile: File): AnalysisResumeDraftFileKey => ({
    sourceFilename: selectedFile.name,
    sourceSize: selectedFile.size,
    sourceLastModified: selectedFile.lastModified,
});

export interface AnalysisMeetingView {
    meeting: MeetingRecord;
    running: boolean;
    /** The failure card with its next step is on screen (not a completed run's notice). */
    failed: boolean;
}

interface MeetingWriterProps {
    onModelStatusRead?: (payload: ModelsPayload) => void;
    onAnalysisViewChange?: (view: AnalysisMeetingView | null) => void;
    analysisStatusTarget?: HTMLElement | null;
    /** The detail screen's toast stack slot, set only while the analysis meeting view is shown. */
    analysisToastTarget?: HTMLElement | null;
    onOpenSettings?: () => void;
    analysisStartBlocked?: boolean;
    analysisStartBlockedReason?: string;
    resumeDraftSelectionRequest?: { jobId: string; requestId: number } | null;
    onRegisterLeaveGuard?: (guard: LeaveGuard | null) => void;
    /** Opens Settings at 문제 해결 (desktop: restart the analysis engine). */
    onOpenTroubleshooting?: () => void;
    /** Opens Settings > 일반 at 분석 장치 (GPU unusable) or 참석자 구분까지 이어서 실행 (its model is missing). */
    onOpenAnalysisSettings?: (section: 'device' | 'diarization' | 'nano-model' | 'speech-model') => void;
    /** Shown under the input form while no analysis, completion or resume selection is on screen. */
    idleCompanion?: React.ReactNode;
}

export const MeetingWriter: React.FC<MeetingWriterProps> = ({ onModelStatusRead, onAnalysisViewChange, analysisStatusTarget, analysisToastTarget, onOpenSettings, analysisStartBlocked = false, analysisStartBlockedReason = '진행 중인 분석이 끝나면 새 회의록을 만들 수 있습니다.', resumeDraftSelectionRequest, onRegisterLeaveGuard, onOpenTroubleshooting, onOpenAnalysisSettings, idleCompanion }) => {
    const appDialog = useAppDialog();
    const { updateInstalling, reportSetup } = useUpdateControls();
    const { snapshot: localEngineConnection, beginTransportCheck, reportTransport, probeLocalEngine } = useLocalEngineConnection();
    const [webConnectionRecoveryStarted, setWebConnectionRecoveryStarted] = useState(false);
    // Ends once a development API answers without a connection, so it needs no setup.
    const [developmentPreview, setDevelopmentPreview] = useState(DEVELOPMENT_WEB_PREVIEW);
    const [webConnectionCheckPending, setWebConnectionCheckPending] = useState(false);
    const [connectionCheckRequired, setConnectionCheckRequired] = useState(false);
    const [title, setTitle] = useState('');
    const [date, setDate] = useState(() => toLocalDateTimeInputValue());
    const [initialDateValue, setInitialDateValue] = useState(date);
    const [meetingPurpose, setMeetingPurpose] = useState('');
    // 참석자 (2026-12-08) and key terms (2026-12-07) are entered in the meeting detail, after the analysis: both
    // are only a reference for 기록 정리. A resumed draft still carries what it was started with.
    const [keyTerms, setKeyTerms] = useState<string[]>([]);
    const analysisSttHotwordsRef = useRef<string[] | undefined>(undefined);
    const submittedKeyTerms = useMemo(() => normalizeMeetingKeyTerms(keyTerms), [keyTerms]);
    const keyTermGlossaries = useMemo(() => buildMeetingKeyTermsGlossaries(submittedKeyTerms), [submittedKeyTerms]);
    const [selectedReportTemplateId, setSelectedReportTemplateId] = useState(DEFAULT_REPORT_TEMPLATE_ID);
    const [file, setFile] = useState<File | null>(null);
    const [isFileDragActive, setIsFileDragActive] = useState(false);
    const [isAnalyzing, setIsAnalyzing] = useState(false);
    const [progress, setProgress] = useState(0);
    const [analysisStartedAt, setAnalysisStartedAt] = useState<number | null>(null);
    const [analysisNow, setAnalysisNow] = useState(() => Date.now());
    const [analysisPhase, setAnalysisPhase] = useState<AnalysisPhase>('idle');
    const analysisPhaseRef = useRef<AnalysisPhase>('idle');
    useEffect(() => {
        analysisPhaseRef.current = analysisPhase;
    }, [analysisPhase]);
    const [isAnalysisStopConfirmOpen, setIsAnalysisStopConfirmOpen] = useState(false);
    const [isRequestingAnalysisStop, setIsRequestingAnalysisStop] = useState(false);
    const [analysisStopRequestedAction, setAnalysisStopRequestedAction] = useState<AnalysisStopAction | null>(null);
    const [statusMessage, setStatusMessage] = useState('');
    const [operationToast, setOperationToast] = useState<AppToastMessage | null>(null);
    const [diarizationDuringAnalysis, setDiarizationDuringAnalysis] = useState(true);
    const [rawStatusMessage, setRawStatusMessage] = useState('');
    const [analysisStage, setAnalysisStage] = useState<string | undefined>();
    const [diarizationStepPercent, setDiarizationStepPercent] = useState<number | null>(null);
    const [transcriptReady, setTranscriptReady] = useState(false);
    const [analysisEtaSeconds, setAnalysisEtaSeconds] = useState<number | null>(null);
    const [analysisEtaReceivedAt, setAnalysisEtaReceivedAt] = useState<number | null>(null);
    const transcriptReadyRef = useRef(false);
    const [storedErrorMessage, setErrorMessage] = useState('');
    // Why the analysis failed and, when the transcript was already saved, which meeting holds it.
    const [analysisFailure, setAnalysisFailure] = useState<{ cause: UserErrorCause; savedMeetingId: string | null; onGpu?: boolean } | null>(null);
    const [stoppedTranscript, setStoppedTranscript] = useState<{ id: string; input: string } | null>(null);
    const [hasAttemptedStart, setHasAttemptedStart] = useState(false);
    const [fileDurationSeconds, setFileDurationSeconds] = useState<number | null>(null);
    const fileDurationLimitError = getAnalysisDurationLimitError(fileDurationSeconds);
    const errorMessage = (!isAnalyzing && fileDurationLimitError) || storedErrorMessage;
    const [storageSettings, setStorageSettings] = useState<MeetingStorageSettings>();
    // Without a real engine (mock analysis) there is nothing to check, so the form starts ready.
    const [readinessState, setReadinessState] = useState<ReadinessState>(ANALYSIS_MODE === 'real' ? 'checking' : 'ready');
    const [readinessMessage, setReadinessMessage] = useState('');
    // The readiness check went 45s without an answer from the engine: 응답하지 않습니다 on the web,
    // 아직 준비되지 않았습니다 in the desktop app (whose first round starts when the app opens).
    const [readinessNoResponse, setReadinessNoResponse] = useState(false);
    // Restarts that 45s count: a readiness loop starting, an answer from the engine, or the user's 다시 확인.
    const [readinessRound, setReadinessRound] = useState(0);
    // The user pressed its 다시 확인, so a refused check reads as a failed connection, not a first visit.
    const [engineRecheckStarted, setEngineRecheckStarted] = useState(false);
    const engineRecheckRef = useRef(0);
    const readinessLoopRef = useRef(0);
    const [isRecheckingEngine, setIsRecheckingEngine] = useState(false);
    // Bumped when an analysis run ends: the background readiness loop stops at `ready`, and a run that found the
    // engine gone leaves `server-waiting`, which disables 분석 시작 until a running check clears it.
    const [readinessLoopKey, setReadinessLoopKey] = useState(0);
    const restartReadinessLoop = () => {
        readinessLoopRef.current += 1;
        setReadinessLoopKey(key => key + 1);
    };
    const [modelsPayload, setModelsPayload] = useState<ModelsPayload | null>(null);
    const [sttModelChoice, setSttModelChoice] = useState<AnalysisResumeDraft['sttModel']>();
    const preferredSpeechModel = useSpeechModelPreference();
    const [completionNotice, setCompletionNotice] = useState<CompletionNotice | null>(null);
    const [analysisViewMeeting, setAnalysisViewMeeting] = useState<MeetingRecord | null>(null);
    const [audioExtractFile, setAudioExtractFile] = useState<File | null>(null);
    const [isExtractingAudio, setIsExtractingAudio] = useState(false);
    const [audioExtractNotice, setAudioExtractNotice] = useState<AudioExtractNotice | null>(null);
    const [audioExtractStartedAt, setAudioExtractStartedAt] = useState<number | null>(null);
    const [audioExtractNow, setAudioExtractNow] = useState(() => Date.now());
    const audioExtractRequestRef = useRef(0);
    const resumeSnapshot = useAnalysisResumeSnapshot();
    const resumeDrafts = resumeSnapshot.drafts;
    const [selectedResumeDraftId, setSelectedResumeDraftId] = useState<string | null>(null);
    const nanoModelStatus = modelsPayload?.models?.find(model => model.key === 'stt_cohere_nano');
    const [deletingResumeDraftIds, setDeletingResumeDraftIds] = useState<Set<string>>(() => new Set());
    const selectedReportTemplate = useMemo(
        () => getReportTemplateById(selectedReportTemplateId),
        [selectedReportTemplateId],
    );
    const localEngineConnectionRequired = (LOCAL_ENGINE_CONNECTION_UI_ENABLED || developmentPreview || webConnectionRecoveryStarted)
        && localEngineConnection.runtime === 'web-local-engine';
    // A background re-check (window focus, a draft update) marks the drafts as syncing for a moment. The status
    // row keeps the last settled answer through it instead of flashing 이어하기 불가; the engine still checks the
    // draft when the analysis starts.
    const [settledResumeSync, setSettledResumeSync] = useState<AnalysisResumeSyncStatus>(
        resumeSnapshot.syncStatus === 'syncing' ? 'idle' : resumeSnapshot.syncStatus,
    );
    if (resumeSnapshot.syncStatus !== 'syncing' && resumeSnapshot.syncStatus !== settledResumeSync) {
        setSettledResumeSync(resumeSnapshot.syncStatus);
    }
    const resumeCheckSnapshot = useMemo(() => (
        resumeSnapshot.syncStatus === 'syncing'
            ? { ...resumeSnapshot, syncStatus: settledResumeSync }
            : resumeSnapshot
    ), [resumeSnapshot, settledResumeSync]);
    const canResumeDraft = React.useCallback(
        (draft: AnalysisResumeDraft) => isActionableResumeDraft(draft, resumeCheckSnapshot),
        [resumeCheckSnapshot],
    );
    // 상태 확인 in the status row spins for the check it asked for, not for the background ones.
    const [analysisStatusRefreshPending, setAnalysisStatusRefreshPending] = useState(false);
    useEffect(() => {
        if (analysisStatusRefreshPending && resumeSnapshot.syncStatus !== 'syncing') setAnalysisStatusRefreshPending(false);
    }, [analysisStatusRefreshPending, resumeSnapshot.syncStatus]);
    const localEngineAnalysisReady = canUseLocalEngineCapability(localEngineConnection, 'analysis')
        && !localEngineConnection.updateRequired;
    const localEngineAuthorizedForReadiness = localEngineConnection.authorization === 'authenticated'
        && localEngineConnection.capabilities.has('analysis')
        && !localEngineConnection.updateRequired
        && !['unreachable', 'incompatible', 'error'].includes(localEngineConnection.transport);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const autoDerivedTitleRef = useRef<string | null>(null);
    const samplePurpose = useRef(false);
    const clearSamplePurpose = useCallback(() => {
        if (!samplePurpose.current) return;
        samplePurpose.current = false;
        setMeetingPurpose('');
    }, []);
    const fileDragDepthRef = useRef(0);
    const fileMetadataRequestRef = useRef(0);
    const fileMetadataCleanupRef = useRef<(() => void) | null>(null);
    const analysisSettingsRequestRef = useRef(0);
    const analysisSettingsLoadedRef = useRef(false);
    const videoFileInputRef = useRef<HTMLInputElement | null>(null);
    const analysisInFlightRef = useRef(false);
    const analysisAbortControllerRef = useRef<AbortController | null>(null);
    const analysisCancelledRef = useRef(false);
    const analysisJobIdRef = useRef<string | null>(null);
    const analysisResumeDraftIdRef = useRef<string | null>(null);
    const analysisStopActionRef = useRef<AnalysisStopAction | null>(null);
    const analysisStopAcceptedActionRef = useRef<AnalysisStopAction | null>(null);
    const analysisPreserveExistingRef = useRef(false);
    const analysisResumeDraftBeforeRequestRef = useRef<AnalysisResumeDraft | undefined>(undefined);
    const analysisStopDecisionPromiseRef = useRef<Promise<AnalysisStopAction | null> | null>(null);
    const analysisFinalMeetingSavePromiseRef = useRef<Promise<string> | null>(null);
    const transcriptMeetingSavePromiseRef = useRef<Promise<void> | null>(null);
    const transcriptSavedMeetingIdRef = useRef<string | null>(null);
    // Set by 중지 before the analysis stream starts; the run then unwinds without leaving a resume record.
    const analysisPreparationStoppedRef = useRef(false);
    const selectedResumeDraftIdRef = useRef<string | null>(null);
    const startFreshFileKeyRef = useRef<string | null>(null);
    const queueMeetingMutation = queueAnalysisJobMutation;
    const invalidateFileMetadata = React.useCallback(() => {
        fileMetadataRequestRef.current += 1;
        fileMetadataCleanupRef.current?.();
        fileMetadataCleanupRef.current = null;
    }, []);
    const clearSelectedFileState = React.useCallback(() => {
        clearSamplePurpose();
        invalidateFileMetadata();
        startFreshFileKeyRef.current = null;
        setFile(null);
        setStoppedTranscript(null);
        setFileDurationSeconds(null);
        if (fileInputRef.current) {
            fileInputRef.current.value = '';
        }
    }, [clearSamplePurpose, invalidateFileMetadata]);

    useEffect(() => () => {
        invalidateFileMetadata();
    }, [invalidateFileMetadata]);

    const updateAnalysisEtaSeconds = React.useCallback((nextEtaSeconds: number | null) => {
        setAnalysisEtaSeconds(currentEtaSeconds => {
            if (nextEtaSeconds === null) {
                setAnalysisEtaReceivedAt(null);
                return null;
            }
            if (currentEtaSeconds !== nextEtaSeconds) {
                setAnalysisEtaReceivedAt(getNowMs());
            }
            return nextEtaSeconds;
        });
    }, []);
    const showOperationToast = React.useCallback((message: string, tone: AppToastTone = 'neutral') => {
        setOperationToast({
            id: Date.now(),
            message,
            tone,
        });
    }, []);

    const loadAnalysisSettings = React.useCallback(async () => {
        const requestId = analysisSettingsRequestRef.current + 1;
        analysisSettingsRequestRef.current = requestId;
        try {
            const response = await localEngineClient.request('/api/settings');
            if (!response.ok) throw new Error(`settings=${response.status}`);
            const data = await response.json() as AnalysisSettingsResponse;
            if (analysisSettingsRequestRef.current !== requestId) return;
            analysisSettingsLoadedRef.current = true;
            setDiarizationDuringAnalysis(data.diarization?.generate_during_analysis ?? true);
            setStorageSettings(data.privacy);
        } catch (error) {
            await writeFrontendLog(`analysis settings load error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
            if (analysisSettingsRequestRef.current !== requestId) return;
            analysisSettingsLoadedRef.current = false;
            setStorageSettings(undefined);
        }
    }, []);

    const hasDraftableInput = useMemo(() => (
        Boolean(title.trim())
        || Boolean(meetingPurpose.trim())
        || selectedReportTemplateId !== DEFAULT_REPORT_TEMPLATE_ID
        || Boolean(file)
        || Boolean(selectedResumeDraftId)
        || date !== initialDateValue
    ), [date, file, initialDateValue, meetingPurpose, selectedReportTemplateId, selectedResumeDraftId, title]);
    const hasWriterCloseRisk = isAnalyzing || isExtractingAudio || hasDraftableInput;

    useEffect(() => {
        window.dispatchEvent(new CustomEvent('backend-task:state', {
            detail: { source: 'writer-update-activity', active: isAnalyzing || isExtractingAudio },
        }));
        return () => {
            window.dispatchEvent(new CustomEvent('backend-task:state', {
                detail: { source: 'writer-update-activity', active: false },
            }));
        };
    }, [isAnalyzing, isExtractingAudio]);

    useEffect(() => {
        window.dispatchEvent(new CustomEvent('close-guard:state', {
            detail: { source: 'meeting-writer', active: hasWriterCloseRisk },
        }));
        return () => {
            window.dispatchEvent(new CustomEvent('close-guard:state', {
                detail: { source: 'meeting-writer', active: false },
            }));
        };
    }, [hasWriterCloseRisk]);

    useEffect(() => {
        // A failed action stays until the user closes it (docs/design.md, 포커스와 표면 규칙); other tones close on their own.
        if (!operationToast || operationToast.tone === 'error') return undefined;
        const timerId = window.setTimeout(() => {
            setOperationToast(current => (current?.id === operationToast.id ? null : current));
        }, 5000);
        return () => window.clearTimeout(timerId);
    }, [operationToast]);

    useEffect(() => {
        void loadAnalysisSettings();
        const handleSettingsUpdated = () => {
            void loadAnalysisSettings();
        };
        window.addEventListener('focus', handleSettingsUpdated);
        window.addEventListener(ANALYSIS_SETTINGS_UPDATED, handleSettingsUpdated);
        return () => {
            window.removeEventListener('focus', handleSettingsUpdated);
            window.removeEventListener(ANALYSIS_SETTINGS_UPDATED, handleSettingsUpdated);
            analysisSettingsRequestRef.current += 1;
        };
    }, [loadAnalysisSettings]);

    const modelStatusConfirmed = readinessState === 'ready' || readinessState === 'missing-models';
    useEffect(() => {
        // The initial settings read can precede engine startup or pairing.
        if (ANALYSIS_MODE === 'real' && modelStatusConfirmed && !analysisSettingsLoadedRef.current) void loadAnalysisSettings();
    }, [loadAnalysisSettings, modelStatusConfirmed]);

    useEffect(() => {
        const active = isAnalyzing;
        const adjustedEtaSeconds = getAdjustedEtaSeconds(analysisEtaSeconds, analysisEtaReceivedAt, analysisNow);
        window.dispatchEvent(new CustomEvent('analysis:status', {
            detail: {
                active,
                progress,
                message: statusMessage,
                rawMessage: rawStatusMessage,
                startedAt: analysisStartedAt,
                transcriptReady,
                etaSeconds: adjustedEtaSeconds,
                completionVisible: Boolean(completionNotice),
            },
        }));
    }, [analysisEtaReceivedAt, analysisEtaSeconds, analysisNow, analysisStartedAt, completionNotice, isAnalyzing, progress, rawStatusMessage, statusMessage, transcriptReady]);

    useEffect(() => {
        if (!isAnalyzing) return;
        setAnalysisNow(Date.now());
        const timer = window.setInterval(() => setAnalysisNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [isAnalyzing]);

    useEffect(() => {
        selectedResumeDraftIdRef.current = selectedResumeDraftId;
    }, [selectedResumeDraftId]);

    useEffect(() => {
        if (!isExtractingAudio) return;
        setAudioExtractNow(Date.now());
        const timer = window.setInterval(() => setAudioExtractNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [isExtractingAudio]);

    const refreshReadiness = useCallback(async (options: ReadinessOptions = {}): Promise<ReadinessCheck> => {
        if (ANALYSIS_MODE !== 'real') {
            setReadinessState('ready');
            setReadinessMessage('');
            return { state: 'ready', message: '' };
        }

        let healthReachable = false;
        const readinessOwner = readinessLoopRef.current;
        const superseded = () => readinessOwner !== readinessLoopRef.current;
        const transportCheckId = localEngineConnectionRequired ? null : beginTransportCheck();
        try {
            const apiBase = await getApiBase();
            await writeFrontendLog(`readiness start soft=${options.soft ? 'true' : 'false'} apiBase=${apiBase}`);
            const healthResponse = await requestWithinPreparationTimeout('/api/health', { signal: options.signal });
            await writeFrontendLog(`readiness health status=${healthResponse.status} ok=${healthResponse.ok}`);
            if (superseded()) return { state: 'checking', message: '' };
            healthReachable = true;
            if (transportCheckId !== null) {
                reportTransport(transportCheckId, transportFromHealthEvidence(true));
            }
            if (healthResponse.status === 401 || healthResponse.status === 403) {
                setConnectionCheckRequired(!isTauriRuntime());
                const message = '연결 상태를 확인해야 분석을 시작할 수 있습니다.';
                setReadinessState('error');
                setReadinessMessage(message);
                return { state: 'error', message, connectionRequired: true };
            }
            if (!healthResponse.ok) throw new Error(`health ${healthResponse.status}`);

            await healthResponse.json().catch(() => null);

            const modelsResponse = await requestModelStatus(PREPARATION_REQUEST_TIMEOUT_MS, { signal: options.signal, readErrorBody: true });
            await writeFrontendLog(`readiness models status=${modelsResponse.status} ok=${modelsResponse.ok}`);
            if (superseded()) return { state: 'checking', message: '' };
            // The engine answered, even if it is not ready yet.
            setReadinessRound(round => round + 1);
            if (modelsResponse.status === 401 || modelsResponse.status === 403) {
                setConnectionCheckRequired(!isTauriRuntime());
                const message = '연결 상태를 확인해야 분석을 시작할 수 있습니다.';
                setReadinessState('error');
                setReadinessMessage(message);
                return { state: 'error', message, connectionRequired: true };
            }
            if (!modelsResponse.ok) {
                const body = await modelsResponse.text().catch(() => '');
                await writeFrontendLog(`readiness models non-ok body=${body.slice(0, 500)}`);
                if (superseded()) return { state: 'checking', message: '' };
                const message = options.soft
                    ? '분석 기능을 준비하고 있습니다. 잠시 기다려 주세요.'
                    : isTauriRuntime()
                        ? '모델 상태를 확인하지 못했습니다. 앱을 종료한 뒤 다시 실행해 주세요.'
                        : `모델 상태를 확인하지 못했습니다. ${withJosa(LOCAL_ENGINE_NAME, '을/를')} 다시 실행한 뒤 다시 확인해 주세요.`;
                setReadinessState(options.soft ? 'server-waiting' : 'error');
                setReadinessMessage(message);
                return { state: options.soft ? 'server-waiting' : 'error', message };
            }

            const payload = await readModelStatus(modelsResponse);
            await writeFrontendLog(`readiness models payload ready=${payload.ready} count=${payload.models?.length ?? 0} errors=${payload.errors?.join(' | ') ?? ''}`);
            if (superseded()) return { state: 'checking', message: '' };
            setConnectionCheckRequired(false);
            setModelsPayload(payload);
            onModelStatusRead?.(payload);

            if (payload.ready) {
                setReadinessState('ready');
                setReadinessMessage('');
                return { state: 'ready', message: '', models: payload };
            }

            // A missing model is fixed first, so it names the banner; otherwise errors[0] is the real cause (e.g. GPU not usable).
            const requiredMissing = payload.models.some(model => model.required && !model.installed);
            const missingMessage = describeMissingModels(payload.models, payload.diarization_generate_during_analysis === true);
            const message = requiredMissing ? missingMessage : payload.errors?.[0] || missingMessage;
            setReadinessState('missing-models');
            setReadinessMessage(message);
            return { state: 'missing-models', message, models: payload };
        } catch (error) {
            // A stop, not an answer from the engine: keep the last known readiness and transport.
            if (superseded() || options.signal?.aborted) return { state: 'server-waiting', message: '', reachable: healthReachable };
            if (transportCheckId !== null) {
                reportTransport(transportCheckId, transportFromHealthEvidence(healthReachable));
            }
            await writeFrontendLog(`readiness error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
            if (superseded()) return { state: 'checking', message: '' };
            const message = !options.soft
                ? describeAnalysisError(error, { desktopApp: isTauriRuntime() }).message
                : '분석 기능을 준비하고 있습니다. 첫 실행은 시간이 걸릴 수 있습니다.';
            setReadinessState('server-waiting');
            setReadinessMessage(message);
            return { state: 'server-waiting', message, reachable: healthReachable };
        }
    }, [beginTransportCheck, localEngineConnectionRequired, onModelStatusRead, reportTransport]);

    useEffect(() => {
        if (ANALYSIS_MODE !== 'real') return;
        if (localEngineConnectionRequired && !localEngineAuthorizedForReadiness) {
            setReadinessState('checking');
            setReadinessMessage('');
            return;
        }
        // An error from before this connection (e.g. a request the engine refused before pairing) is
        // re-checked now; the status row shows the check instead of the stale failure.
        if (localEngineConnectionRequired) setReadinessState(current => (current === 'error' ? 'checking' : current));

        let cancelled = false;
        const syncReadiness = async () => {
            // Only the newest loop keeps polling; focus and settings events start a fresh one.
            const loopId = readinessLoopRef.current + 1;
            readinessLoopRef.current = loopId;
            setReadinessRound(round => round + 1);
            const superseded = () => cancelled || loopId !== readinessLoopRef.current;
            const deadline = Date.now() + BACKEND_READY_TIMEOUT_MS;

            while (!superseded()) {
                const pastDeadline = Date.now() >= deadline;
                // After the grace period keep explicit failures actionable while polling for recovery.
                const check = await refreshReadiness({ soft: !pastDeadline });
                if (superseded()) return;

                if (check.state === 'ready') {
                    // A failure card stays until the user acts on it, and a running analysis keeps its phase.
                    if (!analysisInFlightRef.current && analysisPhaseRef.current !== 'error') {
                        setErrorMessage('');
                        setStatusMessage('');
                        setAnalysisPhase('idle');
                    }
                    return;
                }

                const downloadPending = check.state === 'missing-models' && (check.models?.models || [])
                    .some(model => model.required && !model.installed && model.downloadable);
                if (check.state === 'missing-models') {
                    if (check.models && isModelStatusInspectionFailure(check.models)) {
                        await sleep(pastDeadline ? READINESS_SLOW_POLL_MS : BACKEND_READY_INTERVAL_MS);
                        continue;
                    }
                    if (!downloadPending) return;
                }
                if (check.state === 'missing-models') {
                    do {
                        await sleep(READINESS_SLOW_POLL_MS);
                    } while (!superseded() && document.visibilityState === 'hidden');
                    continue;
                }
                if (pastDeadline) {
                    if (check.state === 'error' && (isTauriRuntime() || check.connectionRequired)) return;
                }
                await sleep(pastDeadline ? READINESS_SLOW_POLL_MS : BACKEND_READY_INTERVAL_MS);
            }
        };

        void syncReadiness();
        window.addEventListener('focus', syncReadiness);
        const unsubscribe = subscribeToModelStatusChanges(syncReadiness);
        return () => {
            cancelled = true;
            readinessLoopRef.current += 1;
            window.removeEventListener('focus', syncReadiness);
            unsubscribe();
        };
    }, [localEngineAuthorizedForReadiness, localEngineConnectionRequired, readinessLoopKey, refreshReadiness]);

    const missingRequiredModels = useMemo(
        () => (modelsPayload?.models || []).filter(model => model.required && !model.installed),
        [modelsPayload],
    );

    const missingFields = useMemo(() => {
        const fields: string[] = [];
        if (!title.trim()) fields.push('회의 제목');
        if (!date) fields.push('일시');
        if (!meetingPurpose.trim()) fields.push('회의 목적');
        if (!file) fields.push('영상·음성 파일');
        return fields;
    }, [date, file, meetingPurpose, title]);
    // The status row lists them in screen order, and 분석 시작 focuses the first empty one.
    const missingRequiredInputs = useMemo(() => {
        const inputs: Array<{ label: string; focusId: string }> = [];
        if (!title.trim()) inputs.push({ label: '회의 제목', focusId: 'meeting-title' });
        if (!date) inputs.push({ label: '일시', focusId: 'meeting-date' });
        if (!meetingPurpose.trim()) inputs.push({ label: '회의 목적', focusId: 'meeting-purpose' });
        if (!file) inputs.push({ label: WRITER_FILE_FIELD_LABEL, focusId: 'meeting-file-drop' });
        return inputs;
    }, [date, file, meetingPurpose, title]);

    useEffect(() => {
        if (!onRegisterLeaveGuard) return;
        onRegisterLeaveGuard(() => {
            if (isAnalyzing) {
                return appDialog.confirm({
                    title: '분석 중에 다른 화면으로 이동할까요?',
                    description: '분석은 계속되지만, 이동하면 진행 상태를 이 화면에서 확인하기 어려울 수 있습니다.',
                    confirmLabel: '이동',
                });
            }
            if (isExtractingAudio) {
                return appDialog.confirm({
                    title: '음성 추출 중에 다른 화면으로 이동할까요?',
                    confirmLabel: '이동',
                });
            }
            if (!hasDraftableInput) return true;
            return appDialog.confirm({
                title: '작성 중인 회의록을 두고 다른 기록으로 이동할까요?',
                confirmLabel: '이동',
                cancelLabel: '계속 작성',
            });
        });
        return () => {
            onRegisterLeaveGuard(null);
        };
    }, [appDialog, hasDraftableInput, isAnalyzing, isExtractingAudio, onRegisterLeaveGuard]);

    const selectedResumeDraft = useMemo(
        () => resumeDrafts.find(draft => draft.jobId === selectedResumeDraftId) ?? null,
        [resumeDrafts, selectedResumeDraftId],
    );
    // Older drafts without meetingPurpose kept the purpose in the participants slot.
    const participants = selectedResumeDraft?.meetingPurpose ? selectedResumeDraft.participants || '' : '';
    // Key terms and participants exist only as a draft's hidden values. When the selection goes away by any path
    // (cleared, refused, or the draft removed in another tab), they must not ride along with a new analysis.
    const hasSelectedResumeDraft = selectedResumeDraft !== null;
    useEffect(() => {
        if (hasSelectedResumeDraft) return;
        setKeyTerms(current => (current.length ? [] : current));
    }, [hasSelectedResumeDraft]);
    const resumeTermsChanged = selectedResumeDraft !== null
        && !sameSttHotwords(submittedKeyTerms, getMeetingKeyTerms(selectedResumeDraft.termGlossaries));
    const whisperStatus = modelsPayload?.models.find(model => model.key === 'stt_faster_whisper');
    const whisperInstalled = Boolean(whisperStatus?.installed);
    const nanoInstalled = Boolean(nanoModelStatus?.installed);
    const fullStatus = modelsPayload?.models.find(model => model.key === 'stt_cohere_full');
    const fullInstalled = Boolean(fullStatus?.installed);
    const selectedSttModel = selectedResumeDraft
        ? selectedResumeDraft.sttModel ?? 'faster-whisper-large-v3'
        : sttModelChoice ?? getDefaultSpeechModel({
            nanoInstalled, whisperInstalled, fullInstalled, nanoDownloadable: nanoModelStatus?.downloadable,
            whisperDownloadable: whisperStatus?.downloadable,
            preferred: preferredSpeechModel,
        });
    const isFull = selectedSttModel === 'cohere-transcribe-2.0';
    const selectedSpeechModelInstalled = isFull ? fullInstalled : selectedSttModel === 'cohere-transcribe-2.0-nano' ? nanoInstalled : whisperInstalled;
    const canStartWithSelectedModel = ANALYSIS_MODE !== 'real' || selectedSpeechModelInstalled;
    const nanoResumeNeedsModel = Boolean(selectedResumeDraft && selectedSttModel !== 'faster-whisper-large-v3'
        && modelsPayload && !isModelStatusInspectionFailure(modelsPayload) && !selectedSpeechModelInstalled);
    const nanoResumeUnavailable = nanoResumeNeedsModel && !(isFull ? fullStatus : nanoModelStatus);
    const writerInputSnapshot = JSON.stringify([title, date, meetingPurpose, selectedReportTemplateId, selectedSttModel]);
    const selectedResumeDraftActive = selectedResumeDraft?.status === 'active';

    const activeResumeDrafts = useMemo(
        () => resumeDrafts.filter(draft => draft.status === 'active'),
        [resumeDrafts],
    );

    const resumeDraftFileMismatch = useMemo(() => {
        if (!selectedResumeDraft || !file) return false;
        return !isMatchingResumeDraftFile(selectedResumeDraft, file);
    }, [file, selectedResumeDraft]);

    const matchingActiveDraft = useMemo(() => {
        if (!file) return null;
        return activeResumeDrafts.find(draft => isMatchingResumeDraftFile(draft, file)) ?? null;
    }, [activeResumeDrafts, file]);

    const resumeSelectionActive = Boolean(selectedResumeDraft);
    const resumeAwaitingFile = Boolean(selectedResumeDraft && !file);
    const selectedResumeDraftUnavailable = Boolean(selectedResumeDraft && !canResumeDraft(selectedResumeDraft));
    const desktopApp = isTauriRuntime();

    const recheckDevelopmentReadiness = async (probe: LocalEngineProbePayload) => {
        // A recovered anonymous dev API may have no pairing helper. It must actually accept
        // the usual health/model requests; probe alone never grants authorization.
        if (!import.meta.env.DEV || LOCAL_ENGINE_CONNECTION_UI_ENABLED || probe.update_required
            || probe.api_contract_version !== 1 || !probe.capabilities.includes('analysis')) return;
        const check = await refreshReadiness();
        if (check.state === 'ready' || check.state === 'missing-models') {
            setWebConnectionRecoveryStarted(false);
            setDevelopmentPreview(false);
        }
    };
    const developmentEngineAnswered = developmentPreview && Boolean(localEngineConnection.engineVersion)
        && localEngineConnection.authorization !== 'authenticated';
    useEffect(() => {
        if (!developmentEngineAnswered) return;
        let cancelled = false;
        // The installed engine refuses this without a connection. Its answer alone decides: the first model
        // status can take a minute, and the usual readiness loop waits for that.
        void requestWithinPreparationTimeout('/api/settings').then(response => {
            if (!cancelled && response.ok) setDevelopmentPreview(false);
        }).catch(() => { /* The connection step keeps showing what the next check finds. */ });
        return () => { cancelled = true; };
    }, [developmentEngineAnswered]);

    // The status row beside 분석 시작 names the first blocked step and its fix. Its connection step (and these
    // controls' state) is the web connection build's; the desktop app and `?localEngineConnection=0` start at readiness.
    const connectionControls = useLocalEngineConnectionControls({
        connectionRequested: webConnectionRecoveryStarted || engineRecheckStarted,
        checkRequested: webConnectionCheckPending,
        onProbeCompleted: webConnectionRecoveryStarted || developmentPreview ? recheckDevelopmentReadiness : undefined,
    });
    // 45s of checking without an answer turns the row into a warning (design.md 동작 줄 v2). With a connection
    // step, only while connected, so a reconnect starts again from the plain check.
    const watchReadinessResponse = (!localEngineConnectionRequired || connectionControls.view.analysisReady)
        && (readinessState === 'checking' || readinessState === 'server-waiting');
    useEffect(() => {
        if (!watchReadinessResponse) {
            setReadinessNoResponse(false);
            return;
        }
        const timer = window.setTimeout(() => setReadinessNoResponse(true), BACKEND_READY_TIMEOUT_MS);
        return () => window.clearTimeout(timer);
    }, [readinessRound, watchReadinessResponse]);
    const writerStatusRef = useRef<HTMLDivElement | null>(null);
    const restoreMovedStatusFocus = useRef(false);
    const attachWriterStatus = useCallback((element: HTMLDivElement | null) => {
        if (!element && writerStatusRef.current?.closest('.writer-action-row')?.contains(document.activeElement)) {
            restoreMovedStatusFocus.current = true;
        }
        writerStatusRef.current = element;
    }, []);
    const diarizationModelMissing = modelsPayload?.models?.some(model => model.key === 'diarization' && model.installed === false);
    const nanoReady = isFull ? modelsPayload?.full_stt_ready === true : selectedSttModel === 'cohere-transcribe-2.0-nano' && modelsPayload?.nano_stt_ready === true;
    const selectedReadinessState = nanoReady && readinessState === 'missing-models' ? 'ready' : readinessState;
    const selectedModelKey = getSpeechChoice(selectedSttModel).engineKey;
    const selectedSpeechStatus = modelsPayload?.models.find(model => model.key === selectedModelKey);
    const writerStatusRow = selectWriterStatusRow({
        connection: localEngineConnectionRequired ? connectionControls.view : null,
        desktopApp,
        canOpenTroubleshooting: Boolean(onOpenTroubleshooting),
        // Only the development UI asks for this; the web connection build's connection step handles a refusal.
        connectionCheckRequired: connectionCheckRequired && !localEngineConnectionRequired,
        readinessState: selectedReadinessState,
        readinessMessage,
        readinessNoResponse,
        speechModelDownloadAvailable: Boolean(selectedSpeechStatus?.downloadable && !selectedSpeechModelInstalled),
        missingModels: selectedSttModel !== 'faster-whisper-large-v3' && selectedSpeechModelInstalled
            ? missingRequiredModels.filter(model => model.key !== 'stt_faster_whisper')
            : missingRequiredModels,
        diarizationDuringAnalysis: modelsPayload?.diarization_generate_during_analysis === true,
        diarizationModelMissing,
        gpuUnavailable: selectedSttModel === 'faster-whisper-large-v3'
            && modelsPayload?.selected_stt_device === 'cuda' && modelsPayload?.stt_device_status?.gpu_usable === false,
        installerAvailable: Boolean(connectionControls.installerUrl),
        canOpenModelSettings: Boolean(onOpenSettings),
        canOpenAnalysisSettings: Boolean(onOpenAnalysisSettings),
        updateInstalling: localEngineConnectionRequired && updateInstalling,
        input: {
            resumeModelLabel: isFull ? 'Transcribe 2' : 'Nano',
            resumeUnavailable: selectedResumeDraftActive ? 'running'
                : selectedResumeDraft && (selectedResumeDraft.status === 'completed' || selectedResumeDraft.resumeUnavailableReason === 'completed')
                    ? 'completed'
                    : nanoResumeNeedsModel
                        ? nanoResumeUnavailable ? 'nano-unsupported' : 'nano-missing'
                        : selectedResumeDraftUnavailable ? 'unavailable' : null,
            sameFileRunning: Boolean(matchingActiveDraft) && !isAnalyzing,
            otherAnalysisRunning: analysisStartBlocked,
            fileTooLong: Boolean(fileDurationLimitError),
            resumeFile: selectedResumeDraft && (resumeAwaitingFile || resumeDraftFileMismatch)
                ? { sourceFilename: selectedResumeDraft.sourceFilename, problem: resumeAwaitingFile ? 'missing' : 'mismatch' }
                : null,
            missingRequired: hasAttemptedStart ? missingRequiredInputs.map(input => input.label) : [],
        },
    });
    const speechModelSetup = writerStatusRow.actions.some(action => action.kind === 'speech-model');
    const previousDefaultKey = !selectedResumeDraft && !sttModelChoice && selectedModelKey === 'stt_faster_whisper'
        && !whisperInstalled && !nanoInstalled && !fullInstalled && nanoModelStatus?.downloadable
        ? 'stt_cohere_nano' : undefined;
    const speechDownload = useWriterSpeechModelDownload(
        speechModelSetup, notifyModelAvailabilityUpdated, selectedModelKey, previousDefaultKey,
    );
    const summaryRuntimeMissing = isSummaryRuntimeMissing(modelsPayload) && !modelsPayload?.ollama_runtime_status?.active;
    useSummaryRuntimeFollowUp(modelsPayload, speechDownload.lastStatus, speechDownload.lastStatusCheckedAt, useCallback(started => {
        setOperationToast({
            id: Date.now(),
            message: started ? '이어서 요약 프로그램을 받습니다. 요약 모델은 설정에서 받으세요.' : '요약 프로그램을 받지 못했습니다. 설정에서 다시 받아 주세요.',
            tone: started ? 'neutral' : 'error',
        });
    }, []));
    const speechInstalled = whisperInstalled || nanoInstalled || fullInstalled;
    const uploadSectionRef = useRef<HTMLElement>(null);
    const lastUploadFocus = useRef<HTMLElement | null>(null);
    // Empty required fields point at the list of what is left (#writer-form-error) only while it is on screen.
    const requiredFieldsDescribed = writerStatusRow.state === 'required-fields';
    // A check the user started replaces the button they pressed; focus moves to the line that reports
    // it instead of falling to the page. Checks started by the page itself (load, reconnect) leave focus alone.
    const statusFocusRequestedRef = useRef(false);
    useEffect(() => {
        if (!writerStatusRow.busy || !statusFocusRequestedRef.current) return;
        statusFocusRequestedRef.current = false;
        const active = document.activeElement;
        if (active && active !== document.body) return;
        writerStatusRef.current?.focus({ preventScroll: true });
    }, [writerStatusRow.busy, writerStatusRow.state]);
    // The same for an input-step fix (다른 파일 선택, 상태 확인): once its step clears, the pressed button goes away
    // with it, and focus moves to the line that now says what is next.
    const inputFixFocusRequestedRef = useRef(false);
    useEffect(() => {
        if (!inputFixFocusRequestedRef.current) return;
        inputFixFocusRequestedRef.current = false;
        const active = document.activeElement;
        if (active && active !== document.body) return;
        writerStatusRef.current?.focus({ preventScroll: true });
    }, [writerStatusRow.state]);

    const startButtonOperationallyDisabled = isAnalyzing
        || isExtractingAudio
        || Boolean(matchingActiveDraft)
        || selectedResumeDraftUnavailable
        || resumeDraftFileMismatch
        || Boolean(fileDurationLimitError)
        || !canStartWithSelectedModel
        || selectedReadinessState !== 'ready'
        || (localEngineConnectionRequired && !localEngineAnalysisReady)
        || writerStatusRow.blocksStart
        || analysisStartBlocked;

    const showStartAction = Boolean(file) && canStartWithSelectedModel && !writerStatusRow.blocksStart;
    useLayoutEffect(() => {
        const focusedStatusFinished = !writerStatusRow.blocksStart && document.activeElement === writerStatusRef.current;
        if (!restoreMovedStatusFocus.current && !focusedStatusFinished) return;
        restoreMovedStatusFocus.current = false;
        if (!focusedStatusFinished && document.activeElement !== document.body) return;
        const next = speechModelSetup ? '[data-speech-model-action]' : writerStatusRow.blocksStart
            ? '#writer-local-engine-requirement' : file ? '.writer-start-button' : '#meeting-file-drop';
        uploadSectionRef.current?.querySelector<HTMLElement>(next)?.focus({ preventScroll: true });
    }, [writerStatusRow.stage, writerStatusRow.blocksStart, speechModelSetup, file]);
    useLayoutEffect(() => {
        const previous = lastUploadFocus.current;
        if (!previous || previous.isConnected || document.activeElement !== document.body) return;
        lastUploadFocus.current = null;
        const nextSelector = previous.hasAttribute('data-remove-file') ? '#meeting-file-drop'
            : speechModelSetup ? '[data-speech-model-action]' : '#meeting-file-drop, .writer-start-button';
        uploadSectionRef.current?.querySelector<HTMLElement>(nextSelector)?.focus({ preventScroll: true });
    }, [speechModelSetup, speechDownload.status?.active, showStartAction, file]);
    const startActionFocusedRef = useRef(false);
    useEffect(() => {
        if (showStartAction || !startActionFocusedRef.current) return;
        startActionFocusedRef.current = false;
        if (!document.activeElement || document.activeElement === document.body) {
            writerStatusRef.current?.focus({ preventScroll: true });
        }
    }, [showStartAction]);

    const handleCheckWebConnection = async () => {
        // Hand ownership to the coordinator before probing; old anonymous checks must not undo pairing.
        readinessLoopRef.current += 1;
        setReadinessState('checking');
        setReadinessMessage('');
        // The development UI's 다시 확인 replaces 응답하지 않습니다 with the check, as the web one does.
        setReadinessNoResponse(false);
        statusFocusRequestedRef.current = true;
        setWebConnectionRecoveryStarted(true);
        setWebConnectionCheckPending(true);
        try {
            const probe = await probeLocalEngine({ userInitiated: true });
            if (probe) await recheckDevelopmentReadiness(probe);
        } catch {
            // The status row explains the coordinator's current state and recovery action.
        } finally {
            setWebConnectionCheckPending(false);
        }
    };

    const waitForBackendReady = async (signal?: AbortSignal): Promise<ReadinessCheck> => {
        const deadline = getNowMs() + BACKEND_READY_TIMEOUT_MS;
        setAnalysisPhase('checking-server');

        while (getNowMs() < deadline && !analysisCancelledRef.current) {
            const check = await refreshReadiness({ signal });
            if (analysisCancelledRef.current) break;
            if (check.state === 'ready') return check;
            if (check.state === 'missing-models' || check.state === 'error') return check;

            const remainingSeconds = Math.max(0, Math.ceil((deadline - getNowMs()) / 1000));
            setStatusMessage(`분석 기능을 준비하고 있습니다. 잠시 기다려 주세요. (${remainingSeconds}초)`);
            await sleep(BACKEND_READY_INTERVAL_MS, signal);
        }

        if (analysisCancelledRef.current) {
            return { state: 'error', message: '분석 요청을 중단했습니다.' };
        }

        const message = isTauriRuntime()
            ? DESKTOP_ENGINE_NOT_READY_MESSAGE
            : `이 PC의 분석 기능에 연결하지 못했습니다. ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중인지 확인한 뒤 다시 시도해 주세요.`;
        setAnalysisPhase('error');
        setAnalysisFailure({ cause: 'engine-disconnected', savedMeetingId: null });
        setErrorMessage(message);
        setStatusMessage('');
        return { state: 'error', message };
    };

    const ensureModelsReady = async (usesCohere: boolean): Promise<ReadinessCheck | null> => {
        if (ANALYSIS_MODE !== 'real') return { state: 'ready', message: '' };

        setAnalysisPhase('checking-models');
        setStatusMessage('분석 환경을 확인하고 있습니다.');
        const check = await waitForBackendReady(analysisAbortControllerRef.current?.signal);
        if (analysisCancelledRef.current) return null;
        if (check.models && !check.models.models.some(model => model.key === selectedModelKey && model.installed)) {
            setStatusMessage('');
            setAnalysisPhase('idle');
            return null;
        }
        if (check.state === 'ready') return check;
        if (usesCohere && check.state === 'missing-models' && (isFull ? check.models?.full_stt_ready : check.models?.nano_stt_ready)) return check;

        if (check.state === 'missing-models') {
            // Keep refreshReadiness' sentence: it already prefers the engine's own reason over the generic one.
            setReadinessState('missing-models');
            setReadinessMessage(check.message);
            setErrorMessage('');
            setAnalysisPhase('idle');
            return null;
        }

        setErrorMessage(check.message);
        setAnalysisPhase('error');
        return null;
    };

    // 다시 확인 from a readiness error: one strict check, without raising status banners.
    const handleRecheckEngine = async () => {
        setIsRecheckingEngine(true);
        try {
            const check = await refreshReadiness();
            if (check.state === 'ready') {
                setErrorMessage('');
                setAnalysisPhase('idle');
            } else if (check.state === 'server-waiting' && !localEngineConnectionRequired) {
                // No answer, and the loop that ended in the error is gone: start it again, so the desktop app's
                // warning (whose only button is 문제 해결) clears by itself once the engine answers. The web
                // connection build's warning has its own 다시 확인 for this.
                restartReadinessLoop();
            }
        } finally {
            setIsRecheckingEngine(false);
        }
    };

    // 다시 확인 from 응답하지 않습니다: the user's own connection check, then a fresh readiness loop. The 45s
    // count restarts at the press, so a check the engine never answers ends in the same warning.
    const handleRecheckUnresponsiveEngine = async () => {
        const recheckId = engineRecheckRef.current + 1;
        engineRecheckRef.current = recheckId;
        setEngineRecheckStarted(true);
        setReadinessNoResponse(false);
        setReadinessRound(round => round + 1);
        try {
            await probeLocalEngine({ userInitiated: true });
        } catch {
            // A refused check hands the row to the connection step, which explains it.
        }
        if (recheckId === engineRecheckRef.current) restartReadinessLoop();
    };

    const saveResumeDraft = (
        status: AnalysisResumeDraftStatus,
        options: {
            jobId?: string | null;
            stage?: string;
            lastMessage?: string;
            lastProgress?: number;
            lastEtaSeconds?: number | null;
            transcriptReady?: boolean;
            errorMessage?: string;
        } = {},
    ): boolean => {
        if (!file) return false;
        const jobId = options.jobId || analysisJobIdRef.current;
        if (!jobId) return false;
        const now = new Date().toISOString();
        const existing = getAnalysisResumeDraft(jobId);
        return upsertAnalysisResumeDraft({
            jobId,
            title: title.trim(),
            date,
            participants: participants.trim(),
            meetingPurpose: meetingPurpose.trim(),
            selectedReportTemplateId: selectedReportTemplate.id,
            reportTemplate: selectedReportTemplate,
            // A resumed job keeps the key terms it started with; the form has no terms to replace them.
            termGlossaries: keyTermGlossaries.length > 0 ? keyTermGlossaries : existing?.termGlossaries ?? [],
            sttHotwords: analysisSttHotwordsRef.current ?? existing?.sttHotwords,
            sttModel: selectedSttModel,
            sourceFilename: file.name,
            sourceSize: file.size,
            sourceLastModified: file.lastModified,
            status,
            createdAt: existing?.createdAt || now,
            updatedAt: now,
            stage: options.stage,
            lastMessage: options.lastMessage,
            lastProgress: options.lastProgress,
            lastEtaSeconds: Object.prototype.hasOwnProperty.call(options, 'lastEtaSeconds')
                ? options.lastEtaSeconds
                : existing?.lastEtaSeconds,
            transcriptReady: Boolean(options.transcriptReady || existing?.transcriptReady),
            errorMessage: options.errorMessage,
            resumeEligible: existing?.resumeEligible,
            resumeUnavailableReason: existing?.resumeUnavailableReason,
            completedChunkCount: existing?.completedChunkCount,
        });
    };

    const restoreUnadmittedAnalysis = (jobId: string) => {
        removePendingCancelledAnalysisCleanup(jobId);
        removePendingAnalysisDraftCleanup(jobId);
        const previousDraft = analysisResumeDraftBeforeRequestRef.current;
        if (previousDraft) upsertAnalysisResumeDraft(previousDraft);
        else removeAnalysisResumeDraft(jobId);
    };

    const clearResumeSelectionOnly = () => {
        setSelectedResumeDraftId(null);
        // The form cannot show a draft's key terms or participants, so they do not outlive its selection.
        setKeyTerms([]);
        setErrorMessage(current => current.includes('이전 분석 기록') || current.includes('이어받기 기록') ? '' : current);
        setStatusMessage(current => (
            current.includes('이전 음성 인식 진행분 재사용')
            || current.includes('같은 파일을 다시 선택')
                ? ''
                : current
        ));
    };

    const clearResumeDraftSelection = () => {
        clearResumeSelectionOnly();
        clearSelectedFileState();
    };

    const handleStartFreshFromResume = () => {
        if (selectedResumeDraft) {
            suppressResumeCandidateKey(getResumeCandidateKey(selectedResumeDraft, selectedResumeDraft.sttModel));
            startFreshFileKeyRef.current = getResumeDraftKey(selectedResumeDraft);
        }
        setSttModelChoice(undefined);
        clearResumeSelectionOnly();
        setStatusMessage('');
        document.getElementById('meeting-title')?.focus();
        showOperationToast('새 분석을 처음부터 시작합니다.');
    };

    const handleResumeDraftPrepare = React.useCallback((draft: AnalysisResumeDraft) => {
        // A draft written by another tab may not be in the cached list yet; without it the selection reads as empty
        // and the hidden-value clearing effect would drop this draft's key terms and participants.
        refreshAnalysisResumeSnapshot();
        clearSelectedFileState();
        autoDerivedTitleRef.current = null;
        setTitle(draft.title);
        setDate(draft.date);
        setMeetingPurpose(draft.meetingPurpose || draft.participants || '');
        setKeyTerms(getMeetingKeyTerms(draft.termGlossaries));
        setSelectedReportTemplateId(draft.selectedReportTemplateId || DEFAULT_REPORT_TEMPLATE_ID);
        setSelectedResumeDraftId(draft.jobId);
        if (canResumeDraft(draft)) {
            unsuppressResumeCandidateKey(getResumeCandidateKey(draft, draft.sttModel));
        }
        setCompletionNotice(null);
        // The status row says this itself (이전 분석을 이어서 진행할 수 없습니다).
        setErrorMessage('');
        setStatusMessage(draft.lastMessage ? translateStatusMessage(draft.lastMessage) : '');
        setRawStatusMessage(draft.lastMessage || '');
        setProgress(typeof draft.lastProgress === 'number' ? draft.lastProgress : 0);
        updateAnalysisEtaSeconds(typeof draft.lastEtaSeconds === 'number' ? draft.lastEtaSeconds : null);
        transcriptReadyRef.current = Boolean(draft.transcriptReady);
        setTranscriptReady(Boolean(draft.transcriptReady));
    }, [canResumeDraft, clearSelectedFileState, updateAnalysisEtaSeconds]);

    const resumeDraftSelectionJobId = resumeDraftSelectionRequest?.jobId;
    const resumeDraftSelectionRequestId = resumeDraftSelectionRequest?.requestId;
    const handledResumeDraftSelectionRef = useRef<string | null>(null);

    useEffect(() => {
        if (!resumeDraftSelectionJobId) return;
        const selectionKey = `${resumeDraftSelectionRequestId ?? 'legacy'}:${resumeDraftSelectionJobId}`;
        if (handledResumeDraftSelectionRef.current === selectionKey) return;
        handledResumeDraftSelectionRef.current = selectionKey;
        const drafts = listAnalysisResumeDrafts();
        const draft = drafts.find(item => item.jobId === resumeDraftSelectionJobId);
        if (!draft) {
            setSelectedResumeDraftId(null);
            setKeyTerms([]);
            setErrorMessage('선택한 이어서 할 분석을 찾지 못했습니다.');
            return;
        }
        handleResumeDraftPrepare(draft);
    }, [handleResumeDraftPrepare, resumeDraftSelectionJobId, resumeDraftSelectionRequestId]);

    const handleDeleteResumeDraft = async (draft: AnalysisResumeDraft) => {
        if (deletingResumeDraftIds.has(draft.jobId)) return;
        const confirmMessage = draft.status === 'active'
            ? { title: '진행 중이던 분석 기록을 삭제할까요?', description: '실제로 분석이 계속 진행 중이면 삭제되지 않습니다.' }
            : { title: '이전 분석 진행 기록을 삭제할까요?', description: '저장된 회의 기록은 삭제하지 않습니다.' };
        const confirmed = await appDialog.confirm({
            title: confirmMessage.title,
            description: confirmMessage.description,
            confirmLabel: '삭제',
            tone: 'danger',
        });
        if (!confirmed) return;
        let deleted = false;
        let deletedLocalOnly = false;
        let deleteNotice = '';
        setDeletingResumeDraftIds(current => new Set(current).add(draft.jobId));
        try {
            if (ANALYSIS_MODE === 'real') {
                let response: Response | null = null;
                try {
                    response = await localEngineClient.request(`/api/analyze/drafts/${encodeURIComponent(draft.jobId)}`, {
                        method: 'DELETE',
                    });
                } catch {
                    if (draft.status === 'active') {
                        throw new Error('분석 상태를 확인하지 못했습니다. 중단된 뒤 다시 삭제해 주세요.');
                    }
                    deletedLocalOnly = true;
                }
                if (response && !response.ok && response.status !== 404) {
                    const detail = await response.json().catch(() => null) as { detail?: string } | null;
                    if (response.status === 409 && detail?.detail === 'analysis_job_active') {
                        if (draft.status === 'active') {
                            throw new Error('아직 진행 중인 분석입니다. 중단된 뒤 다시 삭제해 주세요.');
                        }
                        deletedLocalOnly = true;
                    } else {
                        throw new Error('분석 임시 파일을 정리하지 못했습니다.');
                    }
                }
            }
            if (deletedLocalOnly) {
                queuePendingAnalysisDraftCleanup(draft.jobId);
            } else {
                removePendingAnalysisDraftCleanup(draft.jobId);
            }
            removeAnalysisResumeDraft(draft.jobId);
            deleted = true;
            setErrorMessage('');
            deleteNotice = deletedLocalOnly
                ? '이전 분석 기록을 목록에서 삭제했습니다. 임시 파일은 분석 기능이 준비된 뒤 다시 정리할 수 있습니다.'
                : '이전 분석 기록을 삭제했습니다.';
        } catch (error) {
            setErrorMessage(toUserFacingError(error, '분석 기록을 삭제하지 못했습니다.', { desktopApp: isTauriRuntime() }));
        } finally {
            setDeletingResumeDraftIds(current => {
                const next = new Set(current);
                next.delete(draft.jobId);
                return next;
            });
        }
        if (deleted && selectedResumeDraftIdRef.current === draft.jobId) {
            clearResumeDraftSelection();
        }
        if (deleted) {
            setStatusMessage('');
            showOperationToast(deleteNotice);
        }
    };

    const selectMeetingFile = (selectedFile: File | null) => {
        if (isExtractingAudio) return;
        setErrorMessage('');
        setStatusMessage('');
        setProgress(0);

        const selectedKind = selectedFile ? getFileKind(selectedFile) : 'unknown';
        if (!selectedFile) {
            setCompletionNotice(null);
            clearSelectedFileState();
            if (autoDerivedTitleRef.current && title === autoDerivedTitleRef.current) {
                autoDerivedTitleRef.current = null;
                setTitle('');
            }
            return;
        }
        if (selectedKind === 'unknown') {
            if (fileInputRef.current) {
                fileInputRef.current.value = '';
            }
            setErrorMessage(file
                ? '지원하지 않는 형식이라 기존 파일을 유지했습니다. 지원하는 음성 파일을 선택해 주세요.'
                : '지원하는 음성 파일을 선택해 주세요. 영상 파일도 사용할 수 있습니다.');
            return;
        }
        setCompletionNotice(null);
        invalidateFileMetadata();
        if (startFreshFileKeyRef.current && startFreshFileKeyRef.current !== getResumeDraftKey(toResumeDraftFileKey(selectedFile))) {
            startFreshFileKeyRef.current = null;
        }
        const metadataRequestId = fileMetadataRequestRef.current;
        clearSamplePurpose();
        setStoppedTranscript(null);
        setFile(selectedFile);
        if (desktopApp && diarizationModelMissing) restartReadinessLoop();
        setFileDurationSeconds(null);
        const derivedTitle = getMeetingTitleFromFilename(selectedFile.name);
        if (!title.trim() || title === autoDerivedTitleRef.current) {
            autoDerivedTitleRef.current = derivedTitle;
            setTitle(derivedTitle);
        }

        const media = document.createElement(selectedKind === 'video' ? 'video' : 'audio');
        const objectUrl = URL.createObjectURL(selectedFile);
        media.preload = 'metadata';
        let metadataCleanedUp = false;
        const cleanupMetadata = () => {
            if (metadataCleanedUp) return;
            metadataCleanedUp = true;
            media.onloadedmetadata = null;
            media.onerror = null;
            URL.revokeObjectURL(objectUrl);
            if (fileMetadataCleanupRef.current === cleanupMetadata) {
                fileMetadataCleanupRef.current = null;
            }
        };
        fileMetadataCleanupRef.current = cleanupMetadata;
        media.onloadedmetadata = () => {
            if (fileMetadataRequestRef.current === metadataRequestId && Number.isFinite(media.duration)) {
                setFileDurationSeconds(media.duration);
            }
            cleanupMetadata();
        };
        media.onerror = cleanupMetadata;
        media.src = objectUrl;
    };

    const [sampleLoading, setSampleLoading] = useState(false);
    const sampleRequest = useRef<AbortController | null>(null);
    const showSample = Boolean(sampleJobId && Number.isSafeInteger(sampleModified) && sampleModified > 0
        && !file && !resumeSelectionActive && !isAnalyzing && !isExtractingAudio);
    useLayoutEffect(() => () => sampleRequest.current?.abort(), [showSample, title, meetingPurpose]);

    const loadSample = async () => {
        if (!showSample || sampleRequest.current) return;
        const request = new AbortController();
        sampleRequest.current = request;
        setSampleLoading(true);
        try {
            const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(sampleJobId)}/audio`, {
                signal: request.signal, timeoutMs: 15000, cache: 'no-store',
            });
            if (!response.ok) throw new Error('Sample unavailable');
            const audio = await response.blob();
            if (!audio.size || !audio.type.startsWith('audio/')) throw new Error('Invalid sample');
            if (!request.signal.aborted) {
                selectMeetingFile(new File([audio], '3분 테스트 - AI 기술 대담.wav', {
                    type: audio.type, lastModified: sampleModified,
                }));
                if (!meetingPurpose.trim()) {
                    samplePurpose.current = true;
                    setMeetingPurpose('AI 기술 동향과 DeepSeek V4의 특징을 정리합니다.');
                }
            }
        } catch {
            if (!request.signal.aborted) setErrorMessage('앱 폴더에서 ‘3분 테스트 - AI 기술 대담.wav’를 선택해 주세요.');
        } finally {
            sampleRequest.current = null;
            setSampleLoading(false);
        }
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        selectMeetingFile(e.target.files?.[0] ?? null);
    };

    const handleMeetingFileDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        if (isAnalyzing || isExtractingAudio) return;
        fileDragDepthRef.current += 1;
        setIsFileDragActive(true);
    };

    const handleMeetingFileDragOver = (event: React.DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        if (isAnalyzing || isExtractingAudio) return;
        event.dataTransfer.dropEffect = 'copy';
    };

    const handleMeetingFileDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        if (isAnalyzing || isExtractingAudio) return;
        fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
        if (fileDragDepthRef.current === 0) setIsFileDragActive(false);
    };

    const handleMeetingFileDrop = (event: React.DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        fileDragDepthRef.current = 0;
        setIsFileDragActive(false);
        if (isAnalyzing || isExtractingAudio) return;
        selectMeetingFile(event.dataTransfer.files?.[0] ?? null);
    };

    const clearFile = () => {
        if (isExtractingAudio) return;
        setIsFileDragActive(false);
        clearSelectedFileState();
        setErrorMessage('');
        setStatusMessage('');
        setProgress(0);
        setCompletionNotice(null);
        if (autoDerivedTitleRef.current && title === autoDerivedTitleRef.current) {
            autoDerivedTitleRef.current = null;
            setTitle('');
        }
    };

    const handleAudioExtractFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (isExtractingAudio) return;
        const selectedFile = e.target.files?.[0] ?? null;
        audioExtractRequestRef.current += 1;
        setAudioExtractNotice(null);

        if (!selectedFile) {
            setAudioExtractFile(null);
            return;
        }
        if (getFileKind(selectedFile) !== 'video') {
            setAudioExtractFile(null);
            setAudioExtractNotice({
                tone: 'error',
                message: '영상 파일을 선택해 주세요.',
            });
            return;
        }
        setAudioExtractFile(selectedFile);
        if (videoFileInputRef.current) {
            videoFileInputRef.current.value = '';
        }
    };

    const handleExtractAudioCopy = async () => {
        if (!audioExtractFile || isExtractingAudio || audioExtractNotice?.tone === 'success') return;
        const startedAt = Date.now();
        const requestId = audioExtractRequestRef.current + 1;
        audioExtractRequestRef.current = requestId;
        const sourceFile = audioExtractFile;
        const isCurrentRequest = () => audioExtractRequestRef.current === requestId;

        try {
            setIsExtractingAudio(true);
            setAudioExtractStartedAt(startedAt);
            setAudioExtractNow(startedAt);
            setAudioExtractNotice(null);
            setErrorMessage('');

            const formData = new FormData();
            formData.append('file', sourceFile);
            const response = await localEngineClient.request('/api/tools/extract-audio/save-copy', {
                method: 'POST',
                body: formData,
            });
            if (!isCurrentRequest()) return;
            if (!response.ok) {
                if (response.status === 403) {
                    throw new Error('앱 화면에서만 음성 파일을 저장할 수 있습니다.');
                }
                throw new Error(await readResponseError(response, '음성 파일로 저장하지 못했습니다.'));
            }

            const data = await response.json().catch(() => null) as { saved_path?: string | null } | null;
            if (!isCurrentRequest()) return;
            setAudioExtractNotice({
                tone: 'success',
                message: '다운로드 폴더에 WAV 파일을 저장했습니다.',
                savedPath: data?.saved_path ?? null,
                elapsedMs: Date.now() - startedAt,
            });
        } catch (error) {
            if (!isCurrentRequest()) return;
            setAudioExtractNotice({
                tone: 'error',
                message: error instanceof Error ? error.message : '음성 파일로 저장하지 못했습니다.',
                elapsedMs: Date.now() - startedAt,
            });
        } finally {
            if (isCurrentRequest()) {
                setIsExtractingAudio(false);
                setAudioExtractStartedAt(null);
            }
        }
    };

    const handleOpenExtractedAudioLocation = async () => {
        if (!audioExtractNotice?.savedPath) return;
        try {
            await openSavedFileLocation(audioExtractNotice.savedPath);
        } catch (error) {
            setAudioExtractNotice({
                tone: 'error',
                message: error instanceof Error ? error.message : '저장 폴더를 열지 못했습니다.',
                savedPath: audioExtractNotice.savedPath,
                elapsedMs: audioExtractNotice.elapsedMs,
            });
        }
    };

    const handleSelectVideoForAudioExtract = () => {
        if (!isAnalyzing && !isExtractingAudio) {
            videoFileInputRef.current?.click();
        }
    };

    const handleStartAnalysis = async () => {
        if (analysisStartBlocked) {
            showOperationToast(analysisStartBlockedReason, 'warning');
            return;
        }
        if (analysisInFlightRef.current || isAnalyzing) {
            return;
        }
        if (fileDurationLimitError) {
            setErrorMessage(fileDurationLimitError);
            return;
        }

        if (resumeAwaitingFile && !selectedResumeDraftUnavailable) {
            fileInputRef.current?.click();
            return;
        }

        if (missingFields.length > 0 || !file) {
            setHasAttemptedStart(true);
            setProgress(0);
            setStatusMessage('');
            setCompletionNotice(null);
            // The status row lists what is left; the keyboard starts at the first empty field on screen.
            setErrorMessage('');
            const firstMissing = missingRequiredInputs[0];
            if (firstMissing) document.getElementById(firstMissing.focusId)?.focus();
            return;
        }

        analysisInFlightRef.current = true;
        const initialAnalysisId = crypto.randomUUID();
        setAnalysisViewMeeting({
            id: initialAnalysisId,
            title: title.trim(),
            date: date.replace('T', ' '),
            meetingPurpose: meetingPurpose.trim(),
            participants: participants.trim(),
            sourceFile: file?.name,
            sourceFileMetadata: file ? { kind: getFileKind(file), sizeBytes: file.size, durationSeconds: fileDurationSeconds ?? undefined } : undefined,
            selectedReportTemplateId: selectedReportTemplate.id,
            reportTemplate: selectedReportTemplate,
            summary: '',
            segments: [],
        });
        analysisCancelledRef.current = false;
        analysisPreparationStoppedRef.current = false;
        transcriptMeetingSavePromiseRef.current = null;
        transcriptSavedMeetingIdRef.current = null;
        setStoppedTranscript(null);
        setAnalysisFailure(null);
        analysisAbortControllerRef.current = new AbortController();
        const startedAt = getNowMs();
        setAnalysisStartedAt(startedAt);
        setIsAnalyzing(true);
        setAnalysisPhase('checking-server');
        setProgress(0);
        setRawStatusMessage('');
        setAnalysisStage(undefined);
        setDiarizationStepPercent(null);
        updateAnalysisEtaSeconds(null);
        setIsAnalysisStopConfirmOpen(false);
        setAnalysisStopRequestedAction(null);
        setIsRequestingAnalysisStop(false);
        analysisStopActionRef.current = null;
        analysisStopAcceptedActionRef.current = null;
        analysisPreserveExistingRef.current = false;
        analysisSttHotwordsRef.current = undefined;
        analysisResumeDraftBeforeRequestRef.current = undefined;
        analysisStopDecisionPromiseRef.current = null;
        setStatusMessage('분석 환경을 확인하고 있습니다.');
        setErrorMessage('');
        setCompletionNotice(null);
        setAudioExtractFile(null);
        setAudioExtractNotice(null);
        if (videoFileInputRef.current) {
            videoFileInputRef.current.value = '';
        }

        let admissionRejected = false;
        try {
            const startSettingsRequestId = analysisSettingsRequestRef.current + 1;
            analysisSettingsRequestRef.current = startSettingsRequestId;
            const settingsResponse = await requestWithinPreparationTimeout('/api/settings', {
                signal: analysisAbortControllerRef.current?.signal,
            });
            if (!settingsResponse.ok) throw new Error('분석 설정을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.');
            const latestSettings = await settingsResponse.json() as AnalysisSettingsResponse;
            const latestDiarizationDuringAnalysis = latestSettings.diarization?.generate_during_analysis ?? true;
            if (analysisSettingsRequestRef.current === startSettingsRequestId) {
                analysisSettingsLoadedRef.current = true;
                setDiarizationDuringAnalysis(latestDiarizationDuringAnalysis);
                setStorageSettings(latestSettings.privacy);
            }
            const usesCohere = selectedSttModel !== 'faster-whisper-large-v3';
            const modelsReady = await ensureModelsReady(usesCohere);
            if (!modelsReady) return;
            if (analysisCancelledRef.current) return;
            const supportsHotwords = !usesCohere && modelsReady.models?.stt_hotwords_supported === true;
            // 2026-12-07: key terms are a summary reference only. No measured gain from STT hints (synthetic
            // comparison, docs/audio-performance-improvement-log.md) against slower runs and a token limit, so new
            // analyses send none. A draft started with hints keeps them, so its finished chunks can still resume.
            let hotwords = selectedResumeDraft && !resumeTermsChanged
                ? selectedResumeDraft.sttHotwords ?? []
                : [];
            // Resuming an offered job sends that job's own key terms, so its finished record keeps them.
            let requestTermGlossaries = keyTermGlossaries;
            let startFresh = false;
            // Only a draft started with STT hints still carries them; an engine without hint support cannot resume it.
            if (ANALYSIS_MODE === 'real' && !supportsHotwords && selectedResumeDraft?.sttHotwords?.length) {
                startFresh = true;
                const confirmed = await appDialog.confirm({
                    title: '이 엔진에서는 이전 분석을 이어갈 수 없습니다',
                    description: '이전 분석은 음성 인식에 주요 용어를 넣어 진행했습니다. 이어가려면 이 PC의 분석 엔진을 업데이트해 주세요. 처음부터 새로 분석할 수도 있습니다.',
                    confirmLabel: '새로 분석',
                });
                if (!confirmed || analysisCancelledRef.current) return;
                hotwords = [];
            }
            let analysisJobId: string = initialAnalysisId;
            let resumeRequested = false;
            let resumePayload: ResumeCandidatesPayload | null = null;
            const source = toResumeDraftFileKey(file);
            const currentFileResumeKey = getResumeCandidateKey(source, selectedSttModel);
            const startFreshForFile = startFreshFileKeyRef.current === getResumeDraftKey(source);
            const suppressedResumeKeys = new Set(listSuppressedResumeCandidateKeys());
            if (ANALYSIS_MODE === 'real' && file) {
                try {
                    const resumeResponse = await requestWithinPreparationTimeout('/api/analyze/resume-candidates', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            source_filename: file.name,
                            source_size: file.size,
                            source_last_modified: file.lastModified,
                            ...(usesCohere ? { stt_model: selectedSttModel } : {}),
                            ...(supportsHotwords ? { stt_hotwords: hotwords } : {}),
                        }),
                        signal: analysisAbortControllerRef.current?.signal,
                    });
                    if (resumeResponse.ok) {
                        resumePayload = await resumeResponse.json() as ResumeCandidatesPayload;
                    }
                } catch {
                    resumePayload = null;
                }
                // The resume check swallows its own failures, so a 중지 during it is noticed here.
                if (analysisCancelledRef.current) return;
            }

            const draftHotwordsFor = (candidate: ResumeCandidate) => getAnalysisResumeDraft(candidate.job_id)?.sttHotwords ?? [];
            const canReuseHotwordCandidate = (candidate: ResumeCandidate) => candidate.stt_hotwords_match
                ?? (hotwords.length === 0 && !draftHotwordsFor(candidate).length);
            // A job started with STT hints before 2026-12-07 resumes with its own hints, which this browser kept in the
            // draft; the form no longer has terms to compare, so the empty list above never matches it.
            const canResumeWithDraftHotwords = (candidate: ResumeCandidate) => supportsHotwords
                && hotwords.length === 0 && draftHotwordsFor(candidate).length > 0;

            if (selectedResumeDraft) {
                if (!canResumeDraft(selectedResumeDraft)) {
                    setSelectedResumeDraftId(null);
                    setKeyTerms([]);
                    setAnalysisPhase('error');
                    setErrorMessage(getResumeStartErrorMessage(selectedResumeDraft));
                    setStatusMessage('');
                    setProgress(0);
                    return;
                }
                if (!isMatchingResumeDraftFile(selectedResumeDraft, file)) {
                    setAnalysisPhase('error');
                    setErrorMessage('이전 분석 기록을 이어서 진행할 수 없습니다. 선택한 파일이 이 기록의 파일과 다릅니다.');
                    setStatusMessage('');
                    setProgress(0);
                    return;
                }
                if (ANALYSIS_MODE === 'real' && !resumePayload) {
                    setAnalysisPhase('error');
                    setErrorMessage('이전 분석 기록의 재사용 가능 여부를 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
                    setStatusMessage('');
                    setProgress(0);
                    return;
                }
                const allCandidates = sortResumeCandidates(resumePayload?.candidates, resumePayload?.recommended_job_id);
                const activeCandidate = allCandidates.find(candidate => candidate.active) || null;
                if (activeCandidate) {
                    setAnalysisPhase('error');
                    setErrorMessage('같은 파일의 분석이 이미 진행 중입니다. 완료되거나 취소된 뒤 다시 시도해 주세요.');
                    setStatusMessage('');
                    setProgress(0);
                    return;
                }
                const orderedCandidates = filterPromptableResumeCandidates(allCandidates, {
                    suppressed: suppressedResumeKeys.has(currentFileResumeKey),
                    selectedJobId: selectedResumeDraft.jobId,
                });
                const matchingCandidate = orderedCandidates.find(candidate => candidate.job_id === selectedResumeDraft.jobId) || null;
                if (!matchingCandidate && !startFresh) {
                    const unavailableReason: AnalysisResumeDraftUnavailableReason = selectedResumeDraft.resumeEligible === false || selectedResumeDraft.completedChunkCount === 0
                        ? 'no-checkpoint'
                        : 'not-candidate';
                    const unavailableMessage = unavailableReason === 'no-checkpoint'
                        ? '재사용 가능한 체크포인트를 찾지 못했습니다.'
                        : '현재 재사용 후보로 확인되지 않았습니다.';
                    markAnalysisResumeDraftUnavailable(selectedResumeDraft.jobId, unavailableReason, {
                        errorMessage: unavailableMessage,
                    });
                    setSelectedResumeDraftId(null);
                    setKeyTerms([]);
                    setAnalysisPhase('error');
                    setErrorMessage(`이전 분석 기록을 이어서 진행할 수 없습니다. ${unavailableMessage} 새 분석으로 시작할 수 있습니다.`);
                    setStatusMessage('');
                    setProgress(0);
                    return;
                }
                if (matchingCandidate && !startFresh && canReuseHotwordCandidate(matchingCandidate)
                    && sameSttHotwords(hotwords, selectedResumeDraft.sttHotwords)) {
                    analysisJobId = matchingCandidate.job_id;
                    resumeRequested = true;
                    setStatusMessage('이전 음성 인식 진행분 재사용을 시도합니다.');
                } else if (!startFresh) {
                    const confirmed = await appDialog.confirm({
                        title: '처음부터 다시 분석할까요?',
                        description: '이전 작업은 다른 음성 인식 설정으로 진행해 이어갈 수 없습니다. 이전 작업은 보관하고 처음부터 분석합니다.',
                        confirmLabel: '새로 분석',
                    });
                    if (!confirmed || analysisCancelledRef.current) return;
                }
            } else if (resumePayload) {
                const allCandidates = sortResumeCandidates(resumePayload.candidates, resumePayload.recommended_job_id);
                const activeCandidate = allCandidates.find(candidate => candidate.active) || null;
                if (activeCandidate) {
                    setAnalysisPhase('error');
                    setErrorMessage('같은 파일의 분석이 이미 진행 중입니다. 완료되거나 취소된 뒤 다시 시도해 주세요.');
                    setStatusMessage('');
                    setProgress(0);
                    return;
                }
                const orderedCandidates = filterPromptableResumeCandidates(allCandidates, {
                    suppressed: startFreshForFile || suppressedResumeKeys.has(currentFileResumeKey),
                });
                const availableCandidate = orderedCandidates
                    .find(candidate => canReuseHotwordCandidate(candidate) || canResumeWithDraftHotwords(candidate)) ?? null;
                if (availableCandidate) {
                    const resumeChoice = await appDialog.choose({
                        title: '같은 파일로 이어서 할 분석이 있습니다',
                        description: getResumePromptDescription(availableCandidate),
                        primaryLabel: '이어서 분석',
                        secondaryLabel: '처음부터 분석',
                    });
                    if (analysisCancelledRef.current) return;
                    if (resumeChoice === null) {
                        // Closing the choice starts nothing; `finally` returns to the input.
                        setStatusMessage('');
                        return;
                    }
                    if (resumeChoice === 'primary') {
                        if (!canReuseHotwordCandidate(availableCandidate)) {
                            hotwords = draftHotwordsFor(availableCandidate);
                            requestTermGlossaries = getAnalysisResumeDraft(availableCandidate.job_id)?.termGlossaries ?? requestTermGlossaries;
                        }
                        analysisJobId = availableCandidate.job_id;
                        resumeRequested = true;
                        setStatusMessage('이전 음성 인식 진행분 재사용을 시도합니다.');
                    } else {
                        setStatusMessage('새 분석을 처음부터 시작합니다.');
                    }
                } else if (orderedCandidates.length > 0) {
                    const confirmed = await appDialog.confirm({
                        title: '처음부터 다시 분석할까요?',
                        description: '같은 파일에 다른 음성 인식 설정으로 진행한 작업이 있어 이어갈 수 없습니다. 이전 작업은 보관합니다.',
                        confirmLabel: '새로 분석',
                    });
                    if (!confirmed || analysisCancelledRef.current) return;
                }
            }
            if (ANALYSIS_MODE === 'real' && file) {
                setStatusMessage('저장 공간을 확인하고 있습니다.');
                const storagePreflight = await requestAnalysisStoragePreflight(
                    file,
                    fileDurationSeconds,
                    analysisAbortControllerRef.current?.signal,
                );
                if (storagePreflight.ok === false) {
                    // The engine's own sentence says how much space is needed or which folder is unusable; keep it.
                    throw new Error(storagePreflight.message || '저장 공간이 부족합니다. 임시 파일을 정리한 뒤 다시 시도해 주세요.');
                }
                if (storagePreflight.level === 'warning' && storagePreflight.message) {
                    showOperationToast(storagePreflight.message, 'warning');
                }
                setStatusMessage(resumeRequested ? '이전 음성 인식 진행분 재사용을 시도합니다.' : '');
            }
            if (analysisCancelledRef.current) return;
            if (!claimAnalysisJob(analysisJobId)) {
                throw new Error('분석 기록을 정리하고 있습니다. 잠시 후 다시 시도해 주세요.');
            }
            analysisSttHotwordsRef.current = hotwords;
            analysisJobIdRef.current = analysisJobId;
            setAnalysisViewMeeting(current => current ? { ...current, id: analysisJobId } : current);
            analysisResumeDraftIdRef.current = analysisJobId;
            analysisResumeDraftBeforeRequestRef.current = getAnalysisResumeDraft(analysisJobId);
            const recoverySaved = saveResumeDraft('active', {
                jobId: analysisJobId,
                stage: 'uploaded',
                lastMessage: selectedResumeDraft ? '이전 음성 인식 진행분 재사용을 시도합니다.' : '분석을 시작합니다.',
                lastProgress: 0,
                lastEtaSeconds: null,
            });
            if (!recoverySaved) {
                throw new Error('재시작 복구 정보를 저장할 수 없습니다. 저장 공간과 앱 권한을 확인한 뒤 다시 시도해 주세요.');
            }
            setAnalysisPhase('analyzing');
            transcriptReadyRef.current = false;
            setTranscriptReady(false);
            updateAnalysisEtaSeconds(null);
            setStatusMessage(current => current || '분석을 시작합니다. 음성 추출과 전사를 진행합니다.');

            const formData = new FormData();
            formData.append('title', title.trim());
            formData.append('date', date);
            formData.append('participants', participants.trim());
            formData.append('meeting_purpose', meetingPurpose.trim());
            formData.append('selected_report_template_id', selectedReportTemplate.id);
            formData.append('report_template', JSON.stringify(selectedReportTemplate));
            const defaultContextTemplate = getContextTemplateById(DEFAULT_CONTEXT_TEMPLATE_ID);
            formData.append('selected_context_template_id', DEFAULT_CONTEXT_TEMPLATE_ID);
            formData.append('context_template', JSON.stringify(defaultContextTemplate));
            formData.append('selected_term_glossary_ids', '[]');
            formData.append('term_glossaries', JSON.stringify(requestTermGlossaries));
            if (supportsHotwords) formData.append('stt_hotwords', JSON.stringify(hotwords));
            if (usesCohere) formData.append('stt_model', selectedSttModel);
            formData.append('mode', ANALYSIS_MODE);
            formData.append('job_id', analysisJobId);
            formData.append('file', file as File);
            formData.append('file_size', String((file as File).size));
            formData.append('file_last_modified', String((file as File).lastModified));
            formData.append('resume_requested', resumeRequested ? 'true' : 'false');
            formData.append('diarization_during_analysis', latestDiarizationDuringAnalysis ? 'true' : 'false');
            const response = await localEngineClient.stream('/api/analyze', {
                method: 'POST',
                body: formData,
                headers: { Accept: 'text/event-stream' },
                signal: analysisAbortControllerRef.current.signal,
            });

            if (!response.ok) {
                const errorInfo = await readApiErrorInfo(response, `서버 응답 오류: ${response.status}`);
                // The installed engine reports these admission failures as string details before saving the upload.
                const speechModelRejected = response.status === 409 && (
                    errorInfo.detail === '설정의 모델에서 Whisper를 먼저 받아 주세요.'
                    || errorInfo.detail === '설정의 모델에서 Transcribe 2를 먼저 받아 주세요.'
                    || errorInfo.detail === '이 분석 엔진에서 Transcribe 2를 실행할 수 없습니다. Whisper를 선택해 주세요.'
                    || errorInfo.detail === '설정의 모델에서 Transcribe 2 Nano를 먼저 받아 주세요.'
                    || errorInfo.detail === '이 분석 엔진에서 Transcribe 2 Nano를 실행할 수 없습니다. Whisper를 선택해 주세요.'
                );
                admissionRejected = errorInfo.code === 'duration_limit_exceeded'
                    || errorInfo.code === 'media_duration_unavailable'
                    || errorInfo.code === 'invalid_stt_hotwords'
                    || errorInfo.code === 'analysis_source_active'
                    || errorInfo.code === 'stt_hotwords_mismatch'
                    || speechModelRejected;
                // Keep legacy string details while also accepting structured backend error codes. A key-term rejection
                // keeps the engine's own sentence (how far over the budget). Only a draft resumed with its old STT terms can still meet it.
                const termsSentence = errorInfo.code === 'invalid_stt_hotwords' ? errorInfo.engineMessage : undefined;
                throw new EngineError(termsSentence ?? errorInfo.detail ?? errorInfo.message, errorInfo.code);
            }

            const reader = response.body?.getReader();
            if (!reader) {
                throw new Error('분석 응답 스트림을 읽을 수 없습니다.');
            }

            const decoder = new TextDecoder('utf-8');
            let buffer = '';
            let finalData: AnalyzeResult | null = null;
            let transcriptMeetingSaved = false;

            const persistTranscriptMeeting = async (): Promise<void> => {
                if (transcriptMeetingSaved || ANALYSIS_MODE !== 'real') return;
                if (transcriptMeetingSavePromiseRef.current) {
                    await transcriptMeetingSavePromiseRef.current;
                    return;
                }
                const savePromise = (async () => {
                    const partialResponse = await localEngineClient.request(`/api/analyze/${analysisJobId}/partial-result`);
                    if (!partialResponse.ok) {
                        throw new Error(`대화록 중간 저장본을 불러오지 못했습니다: ${partialResponse.status}`);
                    }
                    const partialData = await partialResponse.json() as AnalyzeResult;
                    if (analysisStopAcceptedActionRef.current === 'cancel') return;
                    const partialRecord: MeetingRecord = {
                    id: analysisJobId,
                    date: date.replace('T', ' '),
                    title: title.trim(),
                    participants: participants.trim(),
                    meetingPurpose: meetingPurpose.trim(),
                    selectedReportTemplateId: partialData.selectedReportTemplateId
                        || partialData.selected_report_template_id
                        || selectedReportTemplate.id,
                    reportTemplate: partialData.reportTemplate
                        || partialData.report_template
                        || selectedReportTemplate,
                    selectedContextTemplateId: partialData.selectedContextTemplateId
                        || partialData.selected_context_template_id
                        || DEFAULT_CONTEXT_TEMPLATE_ID,
                    contextTemplate: partialData.contextTemplate
                        || partialData.context_template
                        || getContextTemplateById(DEFAULT_CONTEXT_TEMPLATE_ID),
                    selectedTermGlossaryIds: partialData.selectedTermGlossaryIds
                        || partialData.selected_term_glossary_ids
                        || [],
                    termGlossaries: partialData.termGlossaries
                        || partialData.term_glossaries
                        || [],
                    sttHotwords: partialData.stt_hotwords,
                    ...analysisContentForRecord({ partial: true }),
                    segments: partialData.segments || [],
                    displaySegments: partialData.displaySegments || partialData.display_segments || [],
                    speakerLabels: {},
                    sourceFile: partialData.source_file || file?.name,
                    analysisStageElapsedMs: partialData.stage_elapsed_ms ?? undefined,
                    sourceFileMetadata: file ? { kind: getFileKind(file), sizeBytes: file.size, durationSeconds: fileDurationSeconds ?? undefined } : undefined,
                    jobId: partialData.job_id || analysisJobId,
                    diarizationRequested: partialData.diarizationRequested ?? partialData.diarization_requested ?? true,
                    diarizationApplied: false,
                    diarizationSkipped: false,
                    analysisStatus: 'diarization_in_progress',
                    };
                    const savedMeetingId = await queueMeetingMutation(
                        analysisJobId,
                        () => upsertMeetingRecord(partialRecord),
                    );
                    if (!analysisCancelledRef.current) setAnalysisViewMeeting({ ...partialRecord, id: savedMeetingId });
                    window.dispatchEvent(new CustomEvent('meetings:updated', {
                        detail: { id: savedMeetingId, openHistory: false },
                    }));
                    transcriptMeetingSaved = true;
                    transcriptSavedMeetingIdRef.current = savedMeetingId;
                })();
                transcriptMeetingSavePromiseRef.current = savePromise;
                try {
                    await savePromise;
                } finally {
                    if (transcriptMeetingSavePromiseRef.current === savePromise) {
                        transcriptMeetingSavePromiseRef.current = null;
                    }
                }
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const boundary = buffer.lastIndexOf('\n\n');
                if (boundary === -1) continue;

                const completeChunk = buffer.slice(0, boundary + 2);
                buffer = buffer.slice(boundary + 2);

                for (const dataStr of parseSseChunk(completeChunk)) {
                    if (dataStr === '[DONE]') continue;

                    let parsed: AnalyzeResult & { message?: string; preserve_existing?: boolean; code?: string };
                    try {
                        parsed = JSON.parse(dataStr) as AnalyzeResult & { message?: string; preserve_existing?: boolean; code?: string };
                    } catch {
                        console.warn('Ignoring malformed SSE event:', dataStr);
                        continue;
                    }
                    if (parsed.preserve_existing === true && (parsed.status === 'stopped' || parsed.status === 'cancelled')) {
                        analysisPreserveExistingRef.current = true;
                    }
                    if (typeof parsed.progress === 'number') {
                        setProgress(Math.min(100, Math.max(0, parsed.progress)));
                    }
                    if (parsed.stage) setAnalysisStage(parsed.stage);
                    else if (parsed.status === 'diarizing') setAnalysisStage('diarization');
                    setDiarizationStepPercent(getDiarizationStepPercent(parsed.diarization_step_progress));
                    const parsedEtaSeconds = typeof parsed.eta_seconds === 'number'
                        ? parsed.eta_seconds
                        : typeof parsed.etaSeconds === 'number'
                            ? parsed.etaSeconds
                            : null;
                    if (!parsed.heartbeat) updateAnalysisEtaSeconds(parsedEtaSeconds);
                    const nextTranscriptReady = transcriptReadyRef.current
                        || Boolean(parsed.transcript_ready || parsed.transcriptReady || parsed.status === 'completed');
                    if (nextTranscriptReady) {
                        transcriptReadyRef.current = true;
                        setTranscriptReady(true);
                    }
                    if (nextTranscriptReady && !transcriptMeetingSaved) {
                        try {
                            await persistTranscriptMeeting();
                        } catch (error) {
                            await writeFrontendLog(`partial meeting save error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
                        }
                    }
                    if (parsed.message && !analysisStopActionRef.current && !analysisPreserveExistingRef.current) {
                        setRawStatusMessage(parsed.message);
                        setStatusMessage(translateStatusMessage(parsed.message));
                        saveResumeDraft('active', {
                            jobId: analysisJobId,
                            stage: parsed.status || 'processing',
                            lastMessage: parsed.message,
                            lastProgress: typeof parsed.progress === 'number' ? parsed.progress : progress,
                            lastEtaSeconds: parsedEtaSeconds,
                            transcriptReady: nextTranscriptReady,
                        });
                    }
                    if (parsed.status === 'error') {
                        // `code` (memory, storage, undecodable file, stage timeout) picks the next step on the failure card.
                        throw new EngineError(parsed.message || '분석 중 오류가 발생했습니다.', parsed.code);
                    }
                    if (parsed.status === 'cancelled' || parsed.status === 'stopped') {
                        if (!analysisStopActionRef.current && (parsed.action === 'cancel' || parsed.action === 'stop')) {
                            analysisStopActionRef.current = parsed.action;
                        }
                        analysisCancelledRef.current = true;
                        throw new DOMException(parsed.message || '분석 요청을 중단했습니다.', 'AbortError');
                    }
                    if (parsed.status === 'completed' || parsed.summary) {
                        finalData = parsed;
                    }
                }
            }

            if (!finalData) {
                throw new Error('최종 분석 결과를 수신하지 못했습니다.');
            }
            const pendingStopDecision = analysisStopDecisionPromiseRef.current;
            if (pendingStopDecision) {
                await pendingStopDecision;
            }
            if (analysisStopAcceptedActionRef.current) {
                analysisCancelledRef.current = true;
                throw new DOMException('분석 요청을 중단했습니다.', 'AbortError');
            }

            const newRecord: MeetingRecord = {
                id: analysisJobId,
                date: date.replace('T', ' '),
                title: title.trim(),
                participants: participants.trim(),
                meetingPurpose: meetingPurpose.trim(),
                selectedReportTemplateId: finalData.selectedReportTemplateId
                    || finalData.selected_report_template_id
                    || finalData.meeting?.selected_report_template_id
                    || selectedReportTemplate.id,
                reportTemplate: finalData.reportTemplate
                    || finalData.report_template
                    || finalData.meeting?.report_template
                    || selectedReportTemplate,
                selectedContextTemplateId: finalData.selectedContextTemplateId
                    || finalData.selected_context_template_id
                    || finalData.meeting?.selected_context_template_id
                    || DEFAULT_CONTEXT_TEMPLATE_ID,
                contextTemplate: finalData.contextTemplate
                    || finalData.context_template
                    || finalData.meeting?.context_template
                    || getContextTemplateById(DEFAULT_CONTEXT_TEMPLATE_ID),
                selectedTermGlossaryIds: finalData.selectedTermGlossaryIds
                    || finalData.selected_term_glossary_ids
                    || finalData.meeting?.selected_term_glossary_ids
                    || [],
                termGlossaries: finalData.termGlossaries
                    || finalData.term_glossaries
                    || finalData.meeting?.term_glossaries
                    || [],
                sttHotwords: finalData.stt_hotwords,
                ...analysisContentForRecord(finalData),
                segments: finalData.segments || [],
                displaySegments: finalData.displaySegments || finalData.display_segments || [],
                speakerLabels: {},
                sourceFile: finalData.meeting?.source_file || file?.name,
                sourceFileMetadata: file ? { kind: getFileKind(file), sizeBytes: file.size, durationSeconds: fileDurationSeconds ?? undefined } : undefined,
                analysisElapsedMs: Math.max(0, getNowMs() - startedAt),
                analysisStageElapsedMs: finalData.stage_elapsed_ms ?? undefined,
                analysisNotes: [getCompletionResumeNote(finalData.resume), getAutoSaveCompletionNote(finalData)].filter((note): note is string => Boolean(note)),
                jobId: finalData.outputs?.job_id || finalData.meeting?.job_id,
                analysisStatus: 'completed',
                diarizationSkipped: finalData.diarizationSkipped ?? finalData.diarization_skipped ?? false,
                diarizationApplied: finalData.diarizationApplied ?? finalData.diarization_applied,
                diarizationRequested: finalData.diarizationRequested ?? finalData.diarization_requested,
                diarizationSkipMessage: finalData.diarizationSkipMessage || finalData.diarization_skip_message || '',
                diarizationSkipReason: finalData.diarizationSkipReason || finalData.diarization_skip_reason || '',
                diarizationDeferred: finalData.diarizationDeferred ?? finalData.diarization_deferred ?? false,
                diarizationDeferMessage: finalData.diarizationDeferMessage || finalData.diarization_defer_message || '',
                outputFiles: finalData.outputs,
            };

            const completedJobId = newRecord.jobId || analysisJobId;
            const finalMeetingSavePromise = queueMeetingMutation(
                completedJobId,
                () => upsertMeetingRecord(newRecord),
            );
            analysisFinalMeetingSavePromiseRef.current = finalMeetingSavePromise;
            let savedMeetingId: string;
            try {
                savedMeetingId = await finalMeetingSavePromise;
            } finally {
                if (analysisFinalMeetingSavePromiseRef.current === finalMeetingSavePromise) {
                    analysisFinalMeetingSavePromiseRef.current = null;
                }
            }
            const pendingStopDecisionAfterSave = analysisStopDecisionPromiseRef.current;
            if (pendingStopDecisionAfterSave) {
                await pendingStopDecisionAfterSave;
            }
            if (analysisStopAcceptedActionRef.current) {
                analysisCancelledRef.current = true;
                throw new DOMException('분석 요청을 중단했습니다.', 'AbortError');
            }
            const completedDraftMessage = '분석이 완료되어 이어할 필요가 없습니다. 결과는 회의 기록에서 확인하세요.';
            if (file) {
                markAnalysisResumeDraftsForKeyUnavailable(
                    toResumeDraftFileKey(file),
                    'completed',
                    {
                        status: 'completed',
                        errorMessage: completedDraftMessage,
                        exceptJobId: completedJobId,
                        sttHotwords: hotwords,
                        sttModel: selectedSttModel,
                    },
                );
            }
            markAnalysisResumeDraftUnavailable(
                completedJobId,
                'completed',
                {
                    status: 'completed',
                    errorMessage: completedDraftMessage,
                },
            );
            window.dispatchEvent(new CustomEvent('meetings:updated', { detail: { id: savedMeetingId, openHistory: false } }));
            const completedElapsedMs = newRecord.analysisElapsedMs ?? 0;
            setAnalysisViewMeeting({ ...newRecord, id: savedMeetingId });
            setProgress(100);
            setRawStatusMessage('');
            updateAnalysisEtaSeconds(null);
            setStatusMessage('회의록을 저장했습니다.');
            setCompletionNotice({
                elapsedMs: completedElapsedMs,
                note: getCompletionResumeNote(finalData.resume),
                autoSaveNote: getAutoSaveCompletionNote(finalData),
            });
            autoDerivedTitleRef.current = null;
            setTitle('');
            setMeetingPurpose('');
            setKeyTerms([]);
            setSelectedReportTemplateId(DEFAULT_REPORT_TEMPLATE_ID);
            const nextInitialDate = toLocalDateTimeInputValue();
            setInitialDateValue(nextInitialDate);
            setDate(nextInitialDate);
            clearResumeDraftSelection();
            clearSelectedFileState();
        } catch (error) {
            // A terminal response can arrive before its cancel ACK. Keep ownership until
            // the ACK identifies whether this attempt ever took over the existing job.
            const pendingStopDecision = analysisStopDecisionPromiseRef.current;
            if (pendingStopDecision) await pendingStopDecision;
            if (analysisCancelledRef.current || (error instanceof DOMException && error.name === 'AbortError')) {
                // Stopped before the stream started: nothing to resume; `finally` returns to the input.
                if (analysisPreparationStoppedRef.current) return;
                const requestedStopAction = analysisStopActionRef.current;
                const existingDraft = analysisResumeDraftIdRef.current
                    ? getAnalysisResumeDraft(analysisResumeDraftIdRef.current)
                    : undefined;
                if (analysisPreserveExistingRef.current) {
                    const unadmittedJobId = analysisResumeDraftIdRef.current;
                    if (unadmittedJobId) restoreUnadmittedAnalysis(unadmittedJobId);
                } else if (requestedStopAction === 'cancel') {
                    const cancelledJobId = analysisResumeDraftIdRef.current;
                    if (file) {
                        suppressResumeCandidateKey(getResumeCandidateKey(toResumeDraftFileKey(file), existingDraft?.sttModel ?? selectedSttModel));
                    }
                    if (cancelledJobId) {
                        removeAnalysisResumeDraft(cancelledJobId);
                        queuePendingAnalysisDraftCleanup(cancelledJobId);
                    }
                } else if (existingDraft?.status !== 'cancelled' && existingDraft?.status !== 'stopped') {
                    saveResumeDraft('stopped', {
                        stage: 'stopped',
                        lastMessage: existingDraft?.lastMessage || rawStatusMessage || statusMessage,
                        lastProgress: typeof existingDraft?.lastProgress === 'number'
                            ? existingDraft.lastProgress
                            : progress,
                        lastEtaSeconds: null,
                    });
                }
                const stoppedJobId = existingDraft?.jobId || analysisResumeDraftIdRef.current;
                const keptTranscriptId = !analysisPreserveExistingRef.current && requestedStopAction === 'stop'
                    ? transcriptSavedMeetingIdRef.current : null;
                setStoppedTranscript(keptTranscriptId ? { id: keptTranscriptId, input: writerInputSnapshot } : null);
                if (!analysisPreserveExistingRef.current && requestedStopAction !== 'cancel' && stoppedJobId && (transcriptReadyRef.current || existingDraft?.transcriptReady)) {
                    try {
                        await queueMeetingMutation(
                            stoppedJobId,
                            () => updateMeetingAnalysisStatus(stoppedJobId, 'diarization_stopped'),
                        );
                    } catch (statusError) {
                        await writeFrontendLog(`stopped meeting status error ${statusError instanceof Error ? `${statusError.name}: ${statusError.message}` : String(statusError)}`);
                    }
                }
                setProgress(0);
                setRawStatusMessage('');
                updateAnalysisEtaSeconds(null);
                setStatusMessage('');
                if (!keptTranscriptId) {
                    showOperationToast(requestedStopAction === 'cancel'
                        ? '분석을 취소했습니다.'
                        : '분석을 중지했습니다. 같은 파일을 선택하면 이어서 진행할 수 있습니다.', 'warning');
                }
                setErrorMessage('');
                return;
            }
            const failure = describeAnalysisError(error, { desktopApp: isTauriRuntime() });
            const message = failure.message;
            // GPU guidance only when this run used the GPU and the engine's own text names it: a host RAM failure
            // (bad_alloc) while 분석 장치 is GPU is not helped by switching to CPU.
            const rawFailureText = error instanceof Error ? error.message : String(error);
            const failedOnGpuRun = selectedSttModel === 'faster-whisper-large-v3' && modelsPayload?.selected_stt_device === 'cuda'
                && (failure.cause === 'gpu' || /cuda|cublas|cudnn|gpu/i.test(rawFailureText));
            await writeFrontendLog(`analysis failed ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
            const failedJobId = analysisResumeDraftIdRef.current;
            if (admissionRejected || analysisPreserveExistingRef.current) {
                // Admission did not change backend progress; keep the matching local recovery state too.
                if (failedJobId) restoreUnadmittedAnalysis(failedJobId);
            } else {
                saveResumeDraft('failed', {
                    stage: 'failed',
                    lastMessage: rawStatusMessage || statusMessage,
                    lastProgress: progress,
                    lastEtaSeconds: null,
                    errorMessage: message,
                });
            }
            const transcriptKept = !admissionRejected && !analysisPreserveExistingRef.current && failedJobId && transcriptReadyRef.current;
            if (transcriptKept) {
                try {
                    await queueMeetingMutation(
                        failedJobId,
                        () => updateMeetingAnalysisStatus(failedJobId, 'diarization_failed'),
                    );
                } catch (statusError) {
                    await writeFrontendLog(`failed meeting status error ${statusError instanceof Error ? `${statusError.name}: ${statusError.message}` : String(statusError)}`);
                }
            }
            // The meeting already holds the transcript: say so first and lead to it (WR-3).
            const savedMeetingId = transcriptKept ? transcriptSavedMeetingIdRef.current : null;
            setAnalysisPhase('error');
            setAnalysisFailure({ cause: failure.cause, savedMeetingId, onGpu: failedOnGpuRun });
            // With the transcript saved, what is left is finished from the meeting itself, so the sentence names that
            // step (with its cause) instead of telling the user to rerun the whole analysis.
            const unfinishedStep = diarizationDuringAnalysis ? '참석자 구분' : '남은 분석';
            const causeClause = TRANSCRIPT_KEPT_CAUSE_CLAUSES[failure.cause] ?? '';
            setErrorMessage(savedMeetingId ? `대화록은 저장했습니다. ${causeClause}${unfinishedStep}을 마치지 못했습니다.` : message);
            setRawStatusMessage('');
            updateAnalysisEtaSeconds(null);
            setStatusMessage('');
            setProgress(0);
        } finally {
            analysisInFlightRef.current = false;
            analysisAbortControllerRef.current = null;
            releaseAnalysisJob(analysisJobIdRef.current);
            analysisJobIdRef.current = null;
            analysisResumeDraftIdRef.current = null;
            analysisStopActionRef.current = null;
            analysisStopAcceptedActionRef.current = null;
            analysisPreserveExistingRef.current = false;
            analysisResumeDraftBeforeRequestRef.current = undefined;
            analysisSttHotwordsRef.current = undefined;
            analysisStopDecisionPromiseRef.current = null;
            analysisFinalMeetingSavePromiseRef.current = null;
            setIsAnalyzing(false);
            setIsAnalysisStopConfirmOpen(false);
            setAnalysisStopRequestedAction(null);
            setIsRequestingAnalysisStop(false);
            setAnalysisStartedAt(null);
            setAnalysisPhase(current => (current === 'error' ? 'error' : 'idle'));
            restartReadinessLoop();
            if (analysisPreparationStoppedRef.current) {
                analysisPreparationStoppedRef.current = false;
                setAnalysisPhase('idle');
                setAnalysisFailure(null);
                setErrorMessage('');
                setStatusMessage('');
                setProgress(0);
                showOperationToast('분석을 중지했습니다.', 'warning');
            }
        }
    };

    // Before the analysis stream starts there is no job to keep or cancel: abort the preparation and let the run unwind.
    const handleStopPreparation = () => {
        if (!isAnalyzing || analysisPreparationStoppedRef.current) return;
        if (analysisJobIdRef.current) {
            setIsAnalysisStopConfirmOpen(true);
            return;
        }
        analysisPreparationStoppedRef.current = true;
        analysisCancelledRef.current = true;
        setIsAnalysisStopConfirmOpen(false);
        setAnalysisStopRequestedAction('stop');
        analysisAbortControllerRef.current?.abort();
    };

    const handleOpenAnalysisStopConfirm = () => {
        if (!isAnalyzing) return;
        setIsAnalysisStopConfirmOpen(true);
        setErrorMessage('');
    };

    const handleStopAnalysis = async (action: AnalysisStopAction) => {
        if (!isAnalyzing || analysisStopRequestedAction) return;

        const jobId = analysisJobIdRef.current;
        setIsRequestingAnalysisStop(true);
        setAnalysisStopRequestedAction(action);
        analysisStopActionRef.current = action;
        const pendingMessage = action === 'stop'
            ? '분석을 중지하고 있습니다. 현재 처리 중인 구간이 끝나면 이어하기 기록으로 남깁니다.'
            : '분석을 취소하고 있습니다. 현재 처리 중인 구간이 끝나면 진행 중 기록을 끝냅니다.';
        setStatusMessage(pendingMessage);

        if (!jobId) {
            // No job yet: the run unwinds itself instead of resetting state under a request that is still in flight.
            handleStopPreparation();
            return;
        }

        if (action === 'cancel' && !queuePendingCancelledAnalysisCleanup(jobId)) {
            setIsRequestingAnalysisStop(false);
            setAnalysisStopRequestedAction(null);
            analysisStopActionRef.current = null;
            setErrorMessage('취소 후 정리 정보를 저장할 수 없습니다. 저장 공간과 앱 권한을 확인한 뒤 다시 시도해 주세요.');
            showOperationToast('취소 정보를 저장하지 못했습니다.', 'error');
            return;
        }
        const stopDecisionPromise = (async (): Promise<AnalysisStopAction | null> => {
            try {
                const response = await localEngineClient.request(`/api/analyze/${encodeURIComponent(jobId)}/cancel`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action }),
                });
                const payload = await response.json().catch(() => null) as { cancel_requested?: boolean; preserve_existing?: boolean } | null;
                if (response.ok && payload?.cancel_requested) {
                    if (payload.preserve_existing === true) analysisPreserveExistingRef.current = true;
                    analysisStopAcceptedActionRef.current = action;
                    return action;
                }
            } catch {
                // Treat an unavailable decision as a rejected stop request.
            }
            return null;
        })();
        analysisStopDecisionPromiseRef.current = stopDecisionPromise;
        const acceptedAction = await stopDecisionPromise;
        if (analysisStopDecisionPromiseRef.current === stopDecisionPromise) {
            analysisStopDecisionPromiseRef.current = null;
        }
        setIsRequestingAnalysisStop(false);
        const cancelAccepted = acceptedAction === action;

        if (!cancelAccepted) {
            if (action === 'cancel') {
                removePendingCancelledAnalysisCleanup(jobId);
                removePendingAnalysisDraftCleanup(jobId);
            }
            setAnalysisStopRequestedAction(null);
            analysisStopActionRef.current = null;
            setIsAnalysisStopConfirmOpen(false);
            setStatusMessage('중지할 분석을 찾지 못했습니다.');
            showOperationToast('중지할 분석을 찾지 못했습니다.', 'neutral');
            return;
        }
        if (analysisPreserveExistingRef.current) {
            restoreUnadmittedAnalysis(jobId);
            setErrorMessage('');
            setIsAnalysisStopConfirmOpen(false);
            return;
        }
        if (action === 'cancel') {
            queuePendingAnalysisDraftCleanup(jobId);
        }

        const pendingTranscriptSave = transcriptMeetingSavePromiseRef.current;
        if (pendingTranscriptSave) {
            try {
                await pendingTranscriptSave;
            } catch (error) {
                await writeFrontendLog(`pending transcript save before ${action} error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
            }
        }
        const pendingFinalMeetingSave = analysisFinalMeetingSavePromiseRef.current;
        if (pendingFinalMeetingSave) {
            try {
                await pendingFinalMeetingSave;
            } catch (error) {
                await writeFrontendLog(`pending final meeting save before ${action} error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
            }
        }

        if (action === 'stop') {
            saveResumeDraft('stopped', {
                jobId,
                stage: 'stopped',
                lastMessage: rawStatusMessage || statusMessage,
                lastProgress: progress,
                lastEtaSeconds: null,
            });
            if (transcriptReadyRef.current) {
                try {
                    await queueMeetingMutation(
                        jobId,
                        () => updateMeetingAnalysisStatus(jobId, 'diarization_stopped'),
                    );
                } catch (error) {
                    await writeFrontendLog(`stopped meeting status error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
                }
            }
        } else {
            if (file) {
                suppressResumeCandidateKey(getResumeCandidateKey(toResumeDraftFileKey(file), getAnalysisResumeDraft(jobId)?.sttModel ?? selectedSttModel));
            }
            removeAnalysisResumeDraft(jobId);
            try {
                await queueMeetingMutation(jobId, () => deleteMeetingRecordForJob(jobId));
                window.dispatchEvent(new CustomEvent('meetings:updated', {
                    detail: { id: jobId, openHistory: false },
                }));
            } catch (error) {
                await writeFrontendLog(`cancelled meeting cleanup error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
            }
        }
        setErrorMessage('');
        setIsAnalysisStopConfirmOpen(false);
        window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent(ANALYSIS_RESUME_DRAFTS_UPDATED_EVENT));
        }, 1_500);
        window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent(ANALYSIS_RESUME_DRAFTS_UPDATED_EVENT));
        }, 5_000);
    };

    // 분석 시작 stays focusable while blocked (aria-disabled); pressing it then moves focus to the status row
    // that says why. Empty required fields alone do not block it.
    const handleStartClick = () => {
        if (startButtonOperationallyDisabled) {
            if (writerStatusRow.blocksStart) writerStatusRef.current?.focus();
            return;
        }
        void handleStartAnalysis();
    };

    const handleStatusRowAction = (action: WriterStatusAction) => {
        switch (action.kind) {
            case 'speech-model':
                // One press receives the speech model and then the summary program. Stopping stops both.
                // The summary model itself is chosen in Settings.
                if (speechDownload.status?.active) {
                    setSummaryRuntimeFollowUpRequest(null);
                    void speechDownload.toggle(true);
                } else {
                    void speechDownload.toggle(false, summaryRuntimeMissing ? status => {
                        if (!setSummaryRuntimeFollowUpRequest(status)) {
                            setOperationToast({ id: Date.now(), message: '요약 프로그램은 설정에서 받아 주세요.', tone: 'neutral' });
                        }
                    } : undefined);
                }
                return;
            case 'models':
                onOpenSettings?.();
                return;
            case 'device':
            case 'diarization':
                onOpenAnalysisSettings?.(action.kind);
                return;
            case 'recheck-readiness':
                void handleRecheckEngine();
                return;
            case 'recheck-engine':
                // The warning gives way to the check, and focus follows to the line that reports it.
                statusFocusRequestedRef.current = true;
                // The development UI has no connection step yet: its check hands the row to that step.
                void (localEngineConnectionRequired ? handleRecheckUnresponsiveEngine() : handleCheckWebConnection());
                return;
            case 'troubleshoot':
                if (localEngineConnectionRequired) setEngineRecheckStarted(true);
                onOpenTroubleshooting?.();
                return;
            case 'choose-file':
                inputFixFocusRequestedRef.current = true;
                fileInputRef.current?.click();
                return;
            case 'refresh-analysis-status':
                inputFixFocusRequestedRef.current = true;
                setAnalysisStatusRefreshPending(true);
                requestAnalysisRecoverySync();
                return;
            case 'download':
            case 'update':
                // WriterActionRow opens the explicit installation/update guide.
                return;
            default:
                // Only these replace the pressed button with a check; the code dialog keeps its own focus.
                statusFocusRequestedRef.current = action.kind === 'probe' || action.kind === 'pair' || action.kind === 'launch';
                void connectionControls.runAction(action.kind);
        }
    };

    const setupProgress = !localEngineConnectionRequired || writerStatusRow.stage === 'connection' ? 'disconnected'
        : writerStatusRow.state === 'models-missing' ? 'models-missing'
            : !speechDownload.pending && !speechDownload.status?.active && (writerStatusRow.stage === 'input' || writerStatusRow.stage === 'ready')
                ? 'ready' : 'preparing';
    useEffect(() => { reportSetup(setupProgress); }, [reportSetup, setupProgress]);
    useEffect(() => () => reportSetup('disconnected'), [reportSetup]);

    const handleReturnToAnalysisInput = () => {
        setAnalysisPhase('idle');
        setAnalysisFailure(null);
        setErrorMessage('');
        setStatusMessage('');
        setRawStatusMessage('');
        setProgress(0);
        updateAnalysisEtaSeconds(null);
        window.requestAnimationFrame(() => {
            document.getElementById('meeting-title')?.focus();
        });
    };

    // The file could not be read: back to the form with the file cleared and the picker open; the rest is kept.
    const handleChooseAnotherFile = () => {
        handleReturnToAnalysisInput();
        clearSelectedFileState();
        window.requestAnimationFrame(() => fileInputRef.current?.click());
    };

    const handleOpenSavedTranscript = (meetingId?: string | null) => {
        if (!meetingId) return;
        const openTranscript = () => window.dispatchEvent(new CustomEvent('meetings:updated', {
            detail: { id: meetingId, openHistory: true, detailTab: 'script', focusHeading: true },
        }));
        if (stoppedTranscript?.id === meetingId && stoppedTranscript.input !== writerInputSnapshot) {
            // Leave newly edited fields in place and let the writer's navigation guard confirm the move.
            openTranscript();
            return;
        }
        // The form's content now lives in that meeting, so clear it as a completed analysis does;
        // otherwise leaving the writer would ask about unsaved input.
        autoDerivedTitleRef.current = null;
        setTitle('');
        setMeetingPurpose('');
        setKeyTerms([]);
        setSelectedReportTemplateId(DEFAULT_REPORT_TEMPLATE_ID);
        const nextInitialDate = toLocalDateTimeInputValue();
        setInitialDateValue(nextInitialDate);
        setDate(nextInitialDate);
        clearResumeDraftSelection();
        clearSelectedFileState();
        setAnalysisPhase('idle');
        setAnalysisFailure(null);
        setErrorMessage('');
        setStatusMessage('');
        // Open after the cleared form is committed, so the writer's leave guard sees no input.
        window.requestAnimationFrame(openTranscript);
    };

    // Engine unreachable (web): check again; once it answers, return to the form where 분석 시작 is ready.
    const handleRecheckAfterFailure = async () => {
        setIsRecheckingEngine(true);
        try {
            const check = await refreshReadiness();
            if (check.state === 'server-waiting') {
                showOperationToast(`아직 ${LOCAL_ENGINE_NAME}에 닿지 않습니다. ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중인지 확인해 주세요.`, 'warning');
                return;
            }
            handleReturnToAnalysisInput();
        } finally {
            setIsRecheckingEngine(false);
        }
    };

    const showProgressBar = isAnalyzing;
    const fileKind = file ? getFileKind(file) : null;
    const hasAudioExtractFile = Boolean(audioExtractFile);
    const audioExtractSaved = audioExtractNotice?.tone === 'success';
    const audioExtractFailed = audioExtractNotice?.tone === 'error';
    const showAnalysisFailure = !isAnalyzing && analysisPhase === 'error' && Boolean(errorMessage);
    const failureCause = analysisFailure?.cause ?? 'other';
    // Out of memory on the GPU, or the GPU failing at run time: retrying on the GPU fails the same way. Once 분석 장치
    // is CPU, 다시 시도 is the next step again.
    const failedOnGpuMemory = failureCause === 'memory' && Boolean(analysisFailure?.onGpu);
    const failedOnGpu = Boolean(analysisFailure?.onGpu) && (failureCause === 'gpu' || failureCause === 'memory')
        && modelsPayload?.selected_stt_device !== 'cpu' && Boolean(onOpenAnalysisSettings);
    const failureAction: 'open-result' | 'troubleshoot' | 'recheck' | 'choose-file' | 'device' | 'retry' = analysisFailure?.savedMeetingId
        ? 'open-result'
        : failedOnGpu
            ? 'device'
        : failureCause === 'engine-disconnected'
            ? (isTauriRuntime() && onOpenTroubleshooting ? 'troubleshoot' : 'recheck')
            : failureCause === 'unsupported-file'
                ? 'choose-file'
                : 'retry';
    const showAnalysisPanel = isAnalyzing || showAnalysisFailure;
    const analysisView = useMemo<AnalysisMeetingView | null>(() => (
        analysisViewMeeting && (showAnalysisPanel || completionNotice)
            ? { meeting: analysisViewMeeting, running: isAnalyzing, failed: showAnalysisFailure }
            : null
    ), [analysisViewMeeting, showAnalysisPanel, showAnalysisFailure, completionNotice, isAnalyzing]);
    useLayoutEffect(() => {
        onAnalysisViewChange?.(analysisView);
    }, [analysisView, onAnalysisViewChange]);
    const renderAnalysisContent = (content: React.ReactNode) => (
        analysisStatusTarget ? createPortal(content, analysisStatusTarget) : content
    );
    // WR-4: each change of the analysis card removes the control that had focus (분석 시작, 중지, 다시 시도).
    // Give focus a destination per state instead of leaving it on body.
    const analysisFocusState = completionNotice ? 'completed'
        : !showAnalysisPanel ? (stoppedTranscript ? 'stopped-transcript' : '')
        : showAnalysisFailure ? `failed:${failureAction}`
        : isAnalysisStopConfirmOpen ? 'stop-choice'
        : analysisStopRequestedAction ? 'stopping'
        : analysisPhase === 'analyzing' ? 'analyzing' : 'preparing';
    const analysisPanelRef = useRef<HTMLDivElement>(null);
    const stoppedTranscriptActionRef = useRef<HTMLButtonElement>(null);
    const analysisFocusStateRef = useRef('');
    const analysisFocusTargetRef = useRef<HTMLElement | null>(null);
    useEffect(() => {
        const previous = analysisFocusStateRef.current;
        // The card is portaled into the meeting detail, whose slot can appear a render later: try again then.
        const portalMoved = analysisFocusTargetRef.current !== (analysisStatusTarget ?? null);
        analysisFocusStateRef.current = analysisFocusState;
        analysisFocusTargetRef.current = analysisStatusTarget ?? null;
        if (!analysisFocusState || (analysisFocusState === previous && !portalMoved)) return undefined;
        const frame = window.requestAnimationFrame(() => {
            // Only replace focus the change took away; never pull it from a field the user moved to.
            const active = document.activeElement;
            const panel = analysisPanelRef.current;
            // A hidden control (the form's 분석 시작 behind the card) loses focus a frame later; count it as lost.
            const focusLost = !active || active === document.body || !active.isConnected
                || active.getClientRects().length === 0 || Boolean(panel?.contains(active));
            if (!focusLost) return;
            let target: HTMLElement | null | undefined;
            if (analysisFocusState === 'completed') {
                // Only the detail this analysis is shown in; a hidden writer must not pull focus to another meeting.
                if (!analysisStatusTarget?.isConnected) return;
                target = analysisStatusTarget.closest('.meeting-detail-shell')?.querySelector<HTMLElement>('.meeting-detail-title');
                if (!target) return;
            } else if (analysisFocusState.startsWith('failed:')) {
                target = panel?.querySelector<HTMLElement>('.writer-analysis-result-actions button:not(:disabled)');
            } else if (analysisFocusState === 'stopped-transcript') {
                target = stoppedTranscriptActionRef.current;
            } else if (analysisFocusState === 'stop-choice') {
                target = panel?.querySelector<HTMLElement>('[data-analysis-stop-continue]');
            } else if (previous === 'stop-choice' && analysisFocusState === 'analyzing') {
                // 계속 closes the choice: return to the control that opened it.
                target = panel?.querySelector<HTMLElement>('.writer-analysis-stop-button');
            }
            // The shared detail hides the card's file row, so the always-visible step line names the progress.
            target ??= panel?.querySelector<HTMLElement>('.writer-analysis-status-message');
            if (target && target !== active) target.focus();
        });
        return () => window.cancelAnimationFrame(frame);
    }, [analysisFocusState, analysisStatusTarget]);
    const progressPercent = Math.min(100, Math.max(0, progress));
    const elapsedMs = analysisStartedAt ? analysisNow - analysisStartedAt : 0;
    const elapsedLabel = formatAnalysisDuration(elapsedMs);
    const audioExtractElapsedMs = isExtractingAudio && audioExtractStartedAt
        ? audioExtractNow - audioExtractStartedAt
        : audioExtractNotice?.elapsedMs ?? 0;
    const audioExtractElapsedLabel = formatAnalysisDuration(audioExtractElapsedMs);
    const audioExtractMessage = isExtractingAudio
        ? '영상에서 음성만 WAV로 저장하고 있습니다.'
        : audioExtractNotice?.message ?? '영상에서 음성만 WAV로 저장합니다.';
    const audioExtractButtonTitle = (isExtractingAudio || audioExtractNotice?.elapsedMs !== undefined)
        ? `${audioExtractMessage} 소요 시간 ${audioExtractElapsedLabel}`
        : audioExtractMessage;
    const audioExtractStatusVisible = !resumeSelectionActive && !isAnalyzing && (hasAudioExtractFile || isExtractingAudio || Boolean(audioExtractNotice));
    const audioExtractStatusTone: 'info' | 'warning' | 'error' | 'success' | 'neutral' = audioExtractFailed
        ? 'error'
        : audioExtractSaved
            ? 'success'
            : isExtractingAudio
                ? 'info'
                : 'neutral';
    const audioExtractStatusHeading = isExtractingAudio
        ? '음성 추출 중'
        : audioExtractSaved
            ? '음성 추출 완료'
            : audioExtractFailed
                ? '음성 추출 실패'
                : '영상 선택됨';
    const audioExtractStatusMessage = isExtractingAudio
        ? `선택한 영상에서 음성만 추출하고 있습니다. 소요 시간 ${audioExtractElapsedLabel}`
        : audioExtractSaved
            ? `${audioExtractMessage} 소요 시간 ${audioExtractElapsedLabel}`
            : audioExtractFailed
                ? audioExtractMessage
                : '저장을 누르면 선택한 영상의 WAV 사본을 다운로드 폴더에 저장합니다.';
    const selectedFileMeta = file
        ? [
            fileKind === 'video' ? '영상' : fileKind === 'audio' ? '음성' : '파일',
            formatFileSize(file.size),
            fileDurationSeconds ? formatDuration(fileDurationSeconds) : null,
        ].filter(Boolean).join(' · ')
        : '음성 파일을 선택해 주세요.';
    const selectedFileGuidance = file
        ? getSelectedFileProcessingGuidance(fileDurationSeconds, diarizationDuringAnalysis)
        : null;
    const filePrivacyMessage = getMeetingStorageNotice(storageSettings);

    const currentStatusMessage = statusMessage || getFallbackAnalysisMessage(analysisPhase, progressPercent);
    const waitingForModel = analysisPhase === 'analyzing'
        && (analysisStage === 'stt_waiting' || analysisStage === 'diarization_waiting');
    const showingDiarizationProgress = analysisPhase === 'analyzing' && (analysisStage
        ? analysisStage === 'diarization'
        : rawStatusMessage.startsWith('Speaker Diarization') || rawStatusMessage.startsWith('참석자 구간 확인'));
    const transcriptProgressPercent = getTranscriptReadyProgressPercent(
        progressPercent,
        rawStatusMessage || currentStatusMessage,
        transcriptReady,
    );
    const analysisProgressGuidance = getAnalysisProgressGuidance(
        fileDurationSeconds,
        transcriptReady,
        diarizationDuringAnalysis && analysisStage !== 'diarization_skipped' && analysisStage !== 'diarization_deferred',
    );
    const writerHeading = completionNotice
        ? '분석 완료'
        : showAnalysisFailure
            ? '분석을 마치지 못했습니다'
                : showAnalysisPanel
                    ? '분석 진행'
                : resumeSelectionActive
                    ? selectedResumeDraftActive ? '분석 상태' : '이어하기'
                    : '새 회의록';

    const showInputForm = !showAnalysisPanel && !completionNotice;
    // Errors under the form. The status row names input problems (required fields, file length, resume), so
    // only the rest (an unsupported file, a failed draft delete) stays here.
    const formBannerMessage = showAnalysisFailure
        || storedErrorMessage === fileDurationLimitError
        ? ''
        : storedErrorMessage;
    const operationToastNode = operationToast && (
        <AppToast
            message={operationToast.message}
            tone={operationToast.tone}
            closeLabel="작업 알림 닫기"
            onClose={() => setOperationToast(null)}
        />
    );

    const showConnection = writerStatusRow.stage === 'connection';
    // Connection and the first model share one card before the file area, so neither step moves the page.
    // With another model installed the card also holds the model picker and stays beside 분석 시작.
    const showSetupCard = showConnection || (speechModelSetup && !speechInstalled);
    const modelDownloading = Boolean(speechDownload.status?.active);
    const writerActions = (
        <WriterActionRow
            row={writerStatusRow}
            statusRef={attachWriterStatus}
            onAction={handleStatusRowAction}
            installerUrl={connectionControls.installerUrl}
            installerBytes={connectionControls.installerBytes}
            updateUrl={connectionControls.updateUrl}
            recheckingReadiness={isRecheckingEngine}
            refreshingAnalysisStatus={analysisStatusRefreshPending}
            speechDownload={speechDownload}
            summaryProgramBytes={summaryRuntimeMissing ? modelsPayload?.ollama_runtime_status?.expected_bytes ?? 0 : undefined}
            speechModelLabel={speechChoices.find(choice => choice.id === selectedSttModel)?.label}
        >
            {(file || selectedResumeDraft) && !nanoResumeUnavailable && (speechInstalled || (selectedResumeDraft && modelsPayload)) && (
                <WriterSpeechModelPicker
                    value={selectedSttModel}
                    whisperInstalled={whisperInstalled}
                    nanoInstalled={nanoInstalled}
                    fullInstalled={fullInstalled}
                    modelStatusConfirmed={Boolean(modelsPayload && (readinessState === 'ready' || readinessState === 'missing-models')
                        && !isModelStatusInspectionFailure(modelsPayload) && writerStatusRow.stage !== 'connection')}
                    disabled={isAnalyzing || Boolean(selectedResumeDraft)}
                    onChange={setSttModelChoice}
                    onOpenModelSettings={isAnalyzing ? undefined : selectedResumeDraft
                        ? selectedSttModel === 'cohere-transcribe-2.0-nano' && onOpenAnalysisSettings
                            ? () => onOpenAnalysisSettings('nano-model') : isFull && onOpenAnalysisSettings ? () => onOpenAnalysisSettings('speech-model') : onOpenSettings
                        : onOpenAnalysisSettings && !nanoInstalled && nanoModelStatus?.downloadable
                            ? () => onOpenAnalysisSettings('nano-model')
                            : onOpenAnalysisSettings && modelsPayload?.models.some(model =>
                                (model.key === 'stt_faster_whisper' || model.key === 'stt_cohere_full') && !model.installed && model.downloadable)
                                ? () => onOpenAnalysisSettings('speech-model') : undefined}
                />
            )}
            {showStartAction && <Button
                variant="run"
                className="writer-start-button"
                onFocus={() => { startActionFocusedRef.current = true; }}
                onBlur={() => { startActionFocusedRef.current = false; }}
                onClick={handleStartClick}
                aria-disabled={startButtonOperationallyDisabled || undefined}
                aria-describedby="writer-local-engine-requirement"
                data-incomplete={missingFields.length > 0 ? 'true' : undefined}
                data-settings-focus-fallback
            >
                {isAnalyzing && <Loader2 size={15} className="animate-spin" aria-hidden="true" />}
                {isAnalyzing ? '분석 중' : resumeSelectionActive ? '이어하기' : '분석 시작'}
            </Button>}
        </WriterActionRow>
    );

    return (
        <div className={`writer-shell ${showInputForm ? 'writer-shell-input' : ''}`} data-settings-focus-scope>
            {/* App hides this writer surface while the analysis meeting view is shown, so its toasts would render
                unseen: during that view they join the detail screen's toasts, otherwise they go straight to the shared stack. */}
            {operationToastNode && createPortal(operationToastNode, analysisToastTarget ?? getAppToastHost())}
            <div className="writer-header">
                <h2 className="page-title" tabIndex={-1}>{writerHeading}</h2>
            </div>

            <div className="writer-panel">
                {showInputForm && (<div className="writer-input-grid">
                <div className="writer-info-column">
                    <section className="writer-section writer-info-section" aria-label="회의 정보">
                    <div className="writer-field-grid">
                        <div className="writer-field writer-field-wide">
                            <label htmlFor="meeting-title">회의 제목<sup className="writer-required-mark" aria-hidden="true">*</sup></label>
                            <textarea
                                id="meeting-title"
                                rows={1}
                                className="input-field writer-title-input"
                                onKeyDown={event => {
                                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
                                }}
                                aria-label="회의 제목"
                                required
                                aria-required="true"
                                aria-invalid={hasAttemptedStart && !title.trim()}
                                aria-describedby={requiredFieldsDescribed && !title.trim() ? 'writer-form-error' : undefined}
                                value={title}
                                onChange={event => {
                                    autoDerivedTitleRef.current = null;
                                    const field = event.currentTarget;
                                    // Preserve the insertion point when pasting lines into an existing title.
                                    if (field.value.includes('\n')) {
                                        const caret = field.selectionStart;
                                        field.value = field.value.replaceAll('\n', ' ');
                                        field.setSelectionRange(caret, caret);
                                    }
                                    setTitle(field.value);
                                }}
                                placeholder="예: 2026년 상반기 기획 회의"
                                disabled={isAnalyzing}
                            />
                        </div>
                        <div className="writer-field">
                            <label htmlFor="meeting-date">일시<sup className="writer-required-mark" aria-hidden="true">*</sup></label>
                            <Input id="meeting-date" aria-label="일시" type="datetime-local" value={date} onChange={e => setDate(e.target.value)} required aria-required="true" aria-invalid={hasAttemptedStart && !date} aria-describedby={requiredFieldsDescribed && !date ? 'writer-form-error' : undefined} disabled={isAnalyzing} />
                        </div>
                        <div className="writer-field">
                            <label htmlFor="meeting-purpose">회의 목적<sup className="writer-required-mark" aria-hidden="true">*</sup></label>
                            <textarea rows={3} className="input-field writer-purpose-input" id="meeting-purpose" aria-label="회의 목적" value={meetingPurpose} onChange={e => {
                                samplePurpose.current = false;
                                setMeetingPurpose(e.target.value);
                            }} placeholder="예: 월간 현황 점검, 후속 조치 중심" required aria-required="true" aria-invalid={hasAttemptedStart && !meetingPurpose.trim()} aria-describedby={requiredFieldsDescribed && !meetingPurpose.trim() ? 'writer-form-error' : undefined} disabled={isAnalyzing} />
                            <p className="m-0 text-xs text-muted-foreground"><span aria-hidden="true">*</span> 필수 입력</p>
                        </div>
                    </div>
                    </section>
                </div>
                <div className="writer-work-column">
                <div className="writer-upload-layout">
                <div className="writer-upload-main">
                <section
                    className="writer-section writer-upload-section"
                    ref={uploadSectionRef}
                    onFocus={event => {
                        const target = event.target;
                        if (target.id === 'meeting-file-drop' || target.hasAttribute('data-speech-model-action')) lastUploadFocus.current = target;
                    }}
                    onBlur={event => {
                        if (event.target !== lastUploadFocus.current) return;
                        if (event.relatedTarget || event.target.isConnected) lastUploadFocus.current = null;
                    }}
                >
                    {/* Resuming: the status row says what to do (choose the same file, or why it cannot continue), so
                        the heading line only carries the two ways out, small enough not to push the form down. */}
                    <div className={`writer-section-heading ${selectedResumeDraft || showSample ? 'writer-section-heading-split' : ''}`}>
                        <div className="writer-file-heading">
                            <h3>{resumeSelectionActive ? '같은 영상·음성 파일 선택' : '영상·음성 파일'}<sup className="writer-required-mark" aria-hidden="true">*</sup></h3>
                            <div className="writer-privacy">
                                <span className="sr-only" id="writer-file-privacy">이 PC에서 분석합니다. 회의 파일은 외부 AI 서버로 보내지 않습니다.</span>
                                <ProcessingInfoButton runtime={localEngineConnection.runtime} storageMessage={filePrivacyMessage} />
                            </div>
                        </div>
                        {showSample && (
                            <Button variant="ghost" className="writer-heading-action" disabled={sampleLoading} onClick={loadSample}>
                                {sampleLoading ? <Loader2 className="animate-spin" size={15} /> : <FileAudio size={15} />}
                                3분 예시 불러오기
                            </Button>
                        )}
                        {selectedResumeDraft && (
                            <div className="writer-resume-actions">
                                {!selectedResumeDraftActive && (
                                    <Button variant="outline" className="writer-heading-action" onClick={handleStartFreshFromResume} disabled={isAnalyzing}>
                                        <Plus size={14} aria-hidden="true" />
                                        새 분석
                                    </Button>
                                )}
                                <Button
                                    variant="outline"
                                    className="writer-heading-action"
                                    onClick={() => void handleDeleteResumeDraft(selectedResumeDraft)}
                                    disabled={isAnalyzing || deletingResumeDraftIds.has(selectedResumeDraft.jobId)}
                                    aria-label={`${selectedResumeDraft.title || selectedResumeDraft.sourceFilename} 분석 기록 삭제`}
                                >
                                    {deletingResumeDraftIds.has(selectedResumeDraft.jobId)
                                        ? <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                                        : <Trash2 size={14} aria-hidden="true" />}
                                    {deletingResumeDraftIds.has(selectedResumeDraft.jobId) ? '삭제 중' : '삭제'}
                                </Button>
                            </div>
                        )}
                    </div>
                    <input
                        type="file"
                        ref={fileInputRef}
                        accept={ACCEPTED_MEETING_MEDIA}
                        onChange={handleFileChange}
                        disabled={isAnalyzing || isExtractingAudio}
                        className="sr-only"
                        id="meeting-file-input"
                        required
                        aria-required="true"
                        aria-hidden="true"
                        tabIndex={-1}
                        hidden
                    />
                    {SHOW_AUDIO_EXTRACT_TOOL && (<input
                        type="file"
                        ref={videoFileInputRef}
                        accept="video/*,.mp4,.mov,.mkv,.avi,.webm"
                        onChange={handleAudioExtractFileChange}
                        disabled={isAnalyzing || isExtractingAudio}
                        className="sr-only"
                        aria-hidden="true"
                        tabIndex={-1}
                        hidden
                    />)}
                    {showSetupCard && <div className={`writer-file-support ${showConnection ? 'writer-connection' : 'writer-setup'}`}>{writerActions}</div>}
                    <div className="writer-file-panel" data-setup-first={(showSetupCard && !modelDownloading) || undefined}>
                    {!file ? (
                        <div
                            id="meeting-file-drop"
                            role="button"
                            tabIndex={isAnalyzing || isExtractingAudio ? -1 : 0}
                            aria-controls="meeting-file-input"
                            aria-invalid={hasAttemptedStart && !file}
                            aria-describedby={`${requiredFieldsDescribed ? 'writer-form-error ' : ''}writer-file-formats writer-file-limit writer-file-privacy`}
                            aria-disabled={isAnalyzing || isExtractingAudio}
                            aria-label="필수: 영상 또는 음성 파일 선택"
                            data-settings-focus-fallback
                            className={`file-drop-zone ${isFileDragActive ? 'file-drop-zone-active' : ''}`}
                            onClick={() => {
                                if (!isAnalyzing && !isExtractingAudio) fileInputRef.current?.click();
                            }}
                            onKeyDown={(event) => {
                                if (isAnalyzing || isExtractingAudio) return;
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault();
                                    fileInputRef.current?.click();
                                }
                            }}
                            onDragEnter={handleMeetingFileDragEnter}
                            onDragOver={handleMeetingFileDragOver}
                            onDragLeave={handleMeetingFileDragLeave}
                            onDrop={handleMeetingFileDrop}
                        >
                            <div className="file-drop-zone-empty">
                                <div className="icon-badge">
                                    <UploadCloud size={22} />
                                </div>
                                <div className="file-drop-copy min-w-0">
                                    <div className="file-drop-title truncate" title={resumeSelectionActive ? selectedResumeDraft?.sourceFilename : undefined}>
                                        {resumeSelectionActive && selectedResumeDraft ? selectedResumeDraft.sourceFilename : '영상 또는 음성 파일을 놓아주세요'}
                                    </div>
                                </div>
                                <span className="file-drop-zone-action" aria-hidden="true">파일 선택</span>
                            </div>
                        </div>
                    ) : (
                        <div className="selected-file-card">
                            <div className="selected-file-main">
                                <div className="icon-badge">
                                    <FileAudio size={20} />
                                </div>
                                <div className="selected-file-copy">
                                    <div className="line-clamp-2 text-sm font-semibold text-foreground [overflow-wrap:anywhere]" title={file.name}>
                                        {file.name}
                                    </div>
                                    <div className="mt-1 truncate text-xs text-muted-foreground" title={resumeDraftFileMismatch ? selectedResumeDraft?.sourceFilename : undefined}>
                                        {resumeDraftFileMismatch && selectedResumeDraft ? `원본: ${selectedResumeDraft.sourceFilename}` : selectedFileMeta}
                                    </div>
                                </div>
                            </div>
                            <div className="selected-file-actions">
                                <ReplaceMeetingFileButton
                                    onReplace={() => fileInputRef.current?.click()}
                                    disabled={isAnalyzing || isExtractingAudio}
                                />
                                {!isAnalyzing && (
                                    <TooltipIconButton
                                        variant="ghost"
                                        icon={<X size={16} />}
                                        data-remove-file
                                        onClick={event => {
                                            lastUploadFocus.current = event.currentTarget;
                                            clearFile();
                                        }}
                                        disabled={isExtractingAudio}
                                        aria-label={`${file.name} 제거`}
                                        tooltip="파일 제거"
                                    />
                                )}
                            </div>
                        </div>
                    )}
                        {!file && <div className="file-drop-format-list">
                            <dl id="writer-file-formats">
                                <dt>음성</dt><dd>{AUDIO_FORMAT_LABEL}</dd>
                                <dt>영상</dt><dd>{VIDEO_FORMAT_LABEL}</dd>
                            </dl>
                            <span className="file-duration-limit" id="writer-file-limit">최대 {MAX_ANALYSIS_DURATION_SECONDS / 3600}시간</span>
                        </div>}
                    </div>
                    <div className="writer-file-support">
                    {!showConnection && file && !selectedResumeDraft && speechInstalled &&
                        <span className="writer-model-heading" aria-hidden="true">음성 인식 모델</span>}
                    {selectedFileGuidance && (
                        <div className="detail-inline-note">
                            {selectedFileGuidance}
                        </div>
                    )}
                    {/* Resume and same-file notes are said in the status row beside 분석 시작. */}
                    {SHOW_AUDIO_EXTRACT_TOOL && !resumeSelectionActive && !isAnalyzing && (
                        <div className="writer-file-tools">
                            <Button
                                variant="outline"
                                className="detail-action-button"
                                onClick={handleSelectVideoForAudioExtract}
                                disabled={isExtractingAudio}
                                title="음성을 추출할 영상 파일을 선택합니다."
                                aria-describedby="audio-extract-help"
                            >
                                <FileAudio size={15} />
                                {hasAudioExtractFile ? audioExtractSaved ? '다른 영상' : '영상 변경' : '음성 추출'}
                            </Button>
                            {hasAudioExtractFile ? (
                                <Button
                                    variant="outline"
                                    className="detail-action-button"
                                    onClick={handleExtractAudioCopy}
                                    disabled={isExtractingAudio || audioExtractSaved}
                                    title={audioExtractButtonTitle}
                                >
                                    {isExtractingAudio ? (
                                        <Loader2 size={15} className="animate-spin" />
                                    ) : audioExtractSaved ? (
                                        <CheckCircle2 size={15} />
                                    ) : (
                                        <FolderOpen size={15} />
                                    )}
                                    {isExtractingAudio ? '저장 중' : audioExtractSaved ? '저장됨' : audioExtractFailed ? '다시 저장' : '저장'}
                                </Button>
                            ) : null}
                            <span
                                id="audio-extract-help"
                                className="sr-only"
                            >
                                영상에서 음성만 WAV 파일로 저장합니다. 회의록 분석은 시작하지 않습니다.
                            </span>
                            <span
                                title="영상에서 음성만 WAV 파일로 저장합니다. 회의록 분석은 시작하지 않습니다."
                                className="inline-flex text-muted-foreground"
                                aria-hidden="true"
                            >
                                <CircleHelp size={14} />
                            </span>
                        </div>
                    )}
                    {!showSetupCard && writerActions}
                    </div>
                    {stoppedTranscript && (
                        <StatusBanner tone="neutral" action={(
                            <Button ref={stoppedTranscriptActionRef} variant="outline" className="status-action-button"
                                onClick={() => handleOpenSavedTranscript(stoppedTranscript.id)}>
                                <FileText size={14} aria-hidden="true" />
                                대화록 보기
                            </Button>
                        )}>
                            분석을 중지했습니다. 지금까지 만든 대화록은 저장했습니다.
                        </StatusBanner>
                    )}
                </section>
                    {localEngineConnectionRequired && connectionControls.codeDialogOpen && (
                        <LocalEngineCodeDialog onClose={connectionControls.closeCodeDialog} />
                    )}
                    </div>
                    </div>
                    {formBannerMessage && <StatusBanner tone="error">{formBannerMessage}</StatusBanner>}
                    {!resumeSelectionActive && !isAnalyzing && idleCompanion}
                </div>
                </div>)}

                {showAnalysisPanel && renderAnalysisContent(
                <div ref={analysisPanelRef} className={`writer-analysis-panel ${showAnalysisFailure ? 'writer-analysis-panel-error' : ''}`}>
                    <div className="writer-analysis-file">
                        <div className="icon-badge">
                            <FileAudio size={20} aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1">
                            <div className="writer-analysis-title">{title || '새 회의록'}</div>
                            <div className="writer-analysis-meta">
                                {selectedFileMeta}
                            </div>
                        </div>
                    </div>
                    {showAnalysisFailure ? (
                        <div className="writer-analysis-result" role="alert">
                            <div className="writer-analysis-status-icon writer-analysis-status-icon-error">
                                <AlertCircle size={18} aria-hidden="true" />
                            </div>
                            <div className="min-w-0 flex-1">
                                <div className="writer-analysis-result-message break-keep break-words">
                                    {failedOnGpuMemory && failureAction !== 'open-result' ? 'GPU 메모리가 부족해 분석을 마치지 못했습니다.' : errorMessage}
                                </div>
                                {failureAction === 'device' && failedOnGpuMemory && (
                                    <p className="mt-1 text-sm text-muted-foreground">분석 장치를 CPU로 바꾸면 GPU 메모리와 상관없이 분석할 수 있습니다. CPU는 더 오래 걸릴 수 있습니다.</p>
                                )}
                                {/* The primary action follows the cause: saved transcript, connection, unreadable file, or a retry. */}
                                <div className="writer-analysis-result-actions">
                                    {failureAction === 'open-result' && (
                                        <Button variant="primary" onClick={() => handleOpenSavedTranscript(analysisFailure?.savedMeetingId)}>
                                            <FileText size={14} aria-hidden="true" />
                                            결과 보기
                                        </Button>
                                    )}
                                    {failureAction === 'device' && (
                                        <Button variant="primary" onClick={() => onOpenAnalysisSettings?.('device')}>
                                            <Settings size={14} aria-hidden="true" />
                                            분석 장치 설정
                                        </Button>
                                    )}
                                    {failureAction === 'troubleshoot' && (
                                        <Button variant="primary" onClick={onOpenTroubleshooting}>
                                            <Settings size={14} aria-hidden="true" />
                                            문제 해결
                                        </Button>
                                    )}
                                    {failureAction === 'recheck' && (
                                        <Button variant="primary" onClick={() => void handleRecheckAfterFailure()} disabled={isRecheckingEngine}>
                                            <RefreshCw size={14} className={isRecheckingEngine ? 'animate-spin' : ''} aria-hidden="true" />
                                            {isRecheckingEngine ? '확인 중' : '다시 확인'}
                                        </Button>
                                    )}
                                    {failureAction === 'choose-file' && (
                                        <Button variant="primary" onClick={handleChooseAnotherFile}>
                                            <UploadCloud size={14} aria-hidden="true" />
                                            다른 파일 선택
                                        </Button>
                                    )}
                                    {/* After a saved transcript the rest is finished from the meeting, so 결과 보기 stands alone. */}
                                    {failureAction !== 'recheck' && failureAction !== 'choose-file' && failureAction !== 'open-result' && (
                                        <Button
                                            variant={failureAction === 'retry' ? 'primary' : 'outline'}
                                            onClick={handleStartAnalysis}
                                            disabled={analysisStartBlocked}
                                            aria-describedby={analysisStartBlocked ? 'writer-analysis-start-blocked' : undefined}
                                        >
                                            <RefreshCw size={14} aria-hidden="true" />
                                            다시 시도
                                        </Button>
                                    )}
                                    {failureAction !== 'open-result' && (
                                        <Button variant="outline" onClick={handleReturnToAnalysisInput}>
                                            <ArrowLeft size={14} aria-hidden="true" />
                                            입력 확인
                                        </Button>
                                    )}
                                </div>
                            </div>
                        </div>
                    ) : (
                    <>
                    <div className="writer-analysis-progress" aria-live="polite">
                        <div className="writer-analysis-status-icon">
                            {progressPercent >= 100
                                ? <CheckCircle2 size={18} aria-hidden="true" />
                                : <Loader2 size={18} className="animate-spin" aria-hidden="true" />}
                        </div>
                        <div className="min-w-0">
                            <div className="writer-analysis-status-row">
                                <div className="writer-analysis-status-message text-sm font-semibold text-foreground" tabIndex={-1}>
                                    {currentStatusMessage}
                                </div>
                            </div>
                        </div>
                        <div className="writer-analysis-timing" aria-hidden="true">
                            <span className="writer-analysis-elapsed">경과 {elapsedLabel}</span>
                            {!showingDiarizationProgress && !waitingForModel && (
                                <span className="writer-analysis-percent">{Math.round(transcriptProgressPercent)}%</span>
                            )}
                            {showingDiarizationProgress && !analysisStopRequestedAction && diarizationStepPercent !== null && (
                                <span className="writer-analysis-percent">단계 {diarizationStepPercent}%</span>
                            )}
                        </div>
                        {waitingForModel ? <div className="writer-analysis-bar" aria-hidden="true" /> : <ProgressBar
                            value={showingDiarizationProgress ? diarizationStepPercent ?? 0 : transcriptProgressPercent}
                            indeterminate={showingDiarizationProgress && (diarizationStepPercent === null || Boolean(analysisStopRequestedAction))}
                            size="sm"
                            tone={errorMessage ? 'error' : 'primary'}
                            className="writer-analysis-bar"
                            label={showingDiarizationProgress ? '참석자 구분 단계 진행률' : '대화록 생성률'}
                        />}
                        <div className="writer-analysis-control">
                            {/* Before the stream starts there is nothing to keep or cancel, so 중지 acts at once. */}
                            {analysisPhase !== 'analyzing' && !analysisStopRequestedAction && (
                                <Button
                                    variant="ghost"
                                    className="writer-analysis-stop-button"
                                    onClick={handleStopPreparation}
                                    aria-label="중지"
                                    title="분석 준비 중지"
                                >
                                    <Square size={14} className="writer-analysis-stop-symbol" fill="currentColor" aria-hidden="true" />
                                </Button>
                            )}
                            {analysisPhase === 'analyzing' && !isAnalysisStopConfirmOpen && !analysisStopRequestedAction && (
                                <Button
                                    variant="ghost"
                                    className="writer-analysis-stop-button"
                                    onClick={handleOpenAnalysisStopConfirm}
                                    disabled={isRequestingAnalysisStop}
                                    aria-label="중지/취소"
                                    title="분석을 중지하거나 취소합니다."
                                >
                                    <Square size={14} className="writer-analysis-stop-symbol" fill="currentColor" aria-hidden="true" />
                                </Button>
                            )}
                            {analysisStopRequestedAction && (
                                <div className="writer-analysis-stop-requested" role="status">
                                    <Loader2 size={16} className="motion-safe:animate-spin" aria-hidden="true" />
                                    <span className="sr-only">{analysisStopRequestedAction === 'stop' ? '중지 중' : '취소 중'}</span>
                                </div>
                            )}
                        </div>
                    </div>
                    {analysisProgressGuidance && (
                        <div className="detail-inline-note mt-3">
                            {analysisProgressGuidance}
                        </div>
                    )}
                    {isAnalysisStopConfirmOpen && (
                        <div className="analysis-stop-panel" role="group" aria-label="분석 중지 또는 취소 방식 선택">
                            <div className="min-w-0 flex-1">
                                <div className="text-sm font-semibold text-foreground">분석을 어떻게 처리할까요?</div>
                                <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
                                    중지하면 같은 파일로 이어서 분석할 수 있습니다. 취소하면 이번 분석의 임시 대화록은 삭제합니다. 완료·중지·실패한 회의록, 본문을 수정·확정한 대화록과 정리 결과는 남깁니다.
                                </div>
                            </div>
                            <div className="analysis-stop-actions">
                                <Button
                                    variant="outline"
                                    onClick={() => handleStopAnalysis('stop')}
                                    disabled={isRequestingAnalysisStop}
                                    aria-label="이어하기 기록을 남기고 분석 중지"
                                    title="이어서 진행할 수 있게 중지"
                                >
                                    {isRequestingAnalysisStop && analysisStopRequestedAction === 'stop' ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
                                    중지
                                </Button>
                                <Button
                                    variant="outline"
                                    onClick={() => handleStopAnalysis('cancel')}
                                    disabled={isRequestingAnalysisStop}
                                    aria-label="진행 중 기록을 끝내고 분석 취소"
                                    title="진행 중 기록을 끝냄"
                                >
                                    {isRequestingAnalysisStop && analysisStopRequestedAction === 'cancel' ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
                                    취소
                                </Button>
                                <Button
                                    variant="primary"
                                    onClick={() => setIsAnalysisStopConfirmOpen(false)}
                                    disabled={isRequestingAnalysisStop}
                                    data-analysis-stop-continue
                                >
                                    <Play size={13} aria-hidden="true" />
                                    계속
                                </Button>
                            </div>
                        </div>
                    )}
                    {/* Last row of the card, always present while it runs, so the promise holds without shifting the card. */}
                    <p className="writer-analysis-local-note">
                        <ShieldCheck size={15} aria-hidden="true" />
                        <span>이 PC에서 분석하고 있습니다. 회의 파일과 대화록은 밖으로 나가지 않습니다.</span>
                    </p>
                    </>
                    )}
                </div>
            )}

                {SHOW_AUDIO_EXTRACT_TOOL && audioExtractStatusVisible && (
                    <StatusBanner
                        tone={audioExtractStatusTone}
                        heading={audioExtractStatusHeading}
                        className="mt-3"
                        action={audioExtractNotice?.savedPath && isTauriRuntime() ? (
                            <Button variant="outline" className="status-action-button" onClick={handleOpenExtractedAudioLocation}>
                                <FolderOpen size={15} />
                                폴더 열기
                            </Button>
                        ) : undefined}
                    >
                        {audioExtractStatusMessage}
                    </StatusBanner>
                )}
            </div>

            {analysisStartBlocked && (showInputForm
                // The status row says this beside 분석 시작; this copy only names the reason for the
                // recovery card's disabled 이어서 분석 (aria-describedby), so it is neither shown nor announced.
                ? <span id="writer-analysis-start-blocked" className="sr-only">{analysisStartBlockedReason}</span>
                : (
                    <p id="writer-analysis-start-blocked" className="writer-analysis-blocked-note" role="status">
                        {analysisStartBlockedReason}
                    </p>
                ))}

            {!showInputForm && formBannerMessage && (
                <StatusBanner tone="error">
                    {formBannerMessage}
                </StatusBanner>
            )}

            {statusMessage && !showAnalysisPanel && !completionNotice && !operationToast && (
                <StatusBanner tone="neutral">
                    {statusMessage}
                </StatusBanner>
            )}


            {showProgressBar && !showAnalysisPanel && (
                <ProgressBar value={transcriptProgressPercent} tone={errorMessage ? 'error' : 'primary'} label="대화록 생성률" />
            )}

        </div>
    );
};
