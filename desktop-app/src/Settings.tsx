import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MeetingBackupControls } from './MeetingBackupControls';
import { MeetingCleanupPanel } from './MeetingCleanupPanel';
import { Plus, Check, ChevronDown, ChevronLeft, ChevronRight, Download, ExternalLink, Loader2, Mail, Minus, Play, RefreshCw, Save, Trash2, X } from 'lucide-react';
import { AppToast, Button, DownloadStopIcon, ProgressBar, StatusBanner, TooltipIconButton } from './components/common';
import {
    DEFAULT_DOWNLOAD_FORMAT,
    DownloadFormat,
    getDownloadFormatPreference,
    setDownloadFormatPreference,
} from './downloadPreferences';
import { getApiBase, getDesktopActionHeaders, isTauriRuntime, openExternalUrl, restartDesktopBackend } from './apiBase';
import { localEngineClient, toLocalEngineApiPath } from './localEngineClient';
import { requestFiniteEngineJson } from './localEngineClientCore';
import { readApiErrorMessage } from './apiError';
import { LocalEngineConnectionHelp } from './LocalEngineConnectionHelp';
import { LocalEngineRemovalGuide } from './LocalEngineRemovalGuide';
import { canRunWindowsPrograms } from './devicePlatform';
import { OllamaModelSearch } from './OllamaModelSearch';
import { SettingsHint } from './SettingsHint';
import { LOCAL_ENGINE_NAME, withJosa } from './brand';
import { beginSettingsUpdateActivity } from './updateActivity';
import { getModelDownloadStatus, isLocalSummaryModel, isOllamaSummaryModel, requestModelDownload, type ModelDownloadStatus } from './modelDownload';
import {
    notifyAnalysisSettingsUpdated, notifyModelAvailabilityUpdated, readModelStatus, requestModelStatus,
    type ModelStatus, type ModelsPayload, type OllamaRuntimeDownloadStatus, type SummaryModelOption,
} from './localEngineModelStatus';
import { getDefaultSpeechModel, saveSpeechModelPreference, speechChoices, findSpeechChoice, useSpeechModelPreference } from './writerSpeechChoices';

const SETTINGS_FETCH_TIMEOUT_MS = 20_000;
// A stopped engine is retried quietly, backing off so an idle Settings dialog does not keep the network busy.
const SETTINGS_RETRY_BASE_MS = 5000;
const SETTINGS_RETRY_MAX_MS = 30_000;
const SETTINGS_NOTICE_AUTO_DISMISS_MS = 7000;
// A newly opened dialog must not read ahead of a model choice or a close-time flush.
const pendingSettingsSaves = new Map<string, Promise<void>>();
// A dialog reopened before the engine accepts a pull must not restore an idle snapshot.
const pendingPullStarts = new Map<string, Promise<Response>>();
const pendingSpeechStarts = new Map<string, Promise<Response>>();
const pullStartKey = (base: string, model: string) => JSON.stringify([base, model]);
const queueSettingsSave = (base: string) => {
    const previousSave = pendingSettingsSaves.get(base);
    let resolve!: () => void;
    const queuedSave = new Promise<void>(done => { resolve = done; });
    pendingSettingsSaves.set(base, queuedSave);
    const finishQueuedSave = () => {
        if (pendingSettingsSaves.get(base) === queuedSave) pendingSettingsSaves.delete(base);
        resolve();
    };
    return { previousSave, queuedSave, finishQueuedSave };
};
const waitForSettingsSaves = async (base: string): Promise<void> => {
    while (pendingSettingsSaves.has(base)) {
        await pendingSettingsSaves.get(base);
    }
};
const OLLAMA_INSTALL_URL = 'https://ollama.com/download/windows';
const SUPPORT_EMAIL_WORK = 'ecomarine@korea.kr';
const SUPPORT_EMAIL_PERSONAL = 'ecomarin@naver.com';
const SUPPORT_EMAIL_PERSONAL_FROM = new Date(2027, 3, 1);

const getSupportContactEmail = (now = new Date()): string => (
    now < SUPPORT_EMAIL_PERSONAL_FROM ? SUPPORT_EMAIL_WORK : SUPPORT_EMAIL_PERSONAL
);

const DEFAULT_SUMMARY_MODEL_OPTIONS: SummaryModelOption[] = [
    {
        model: 'gemma4:e2b',
        label: '2B',
        description: '용량과 속도를 우선할 때 사용합니다.',
        url: 'https://ollama.com/library/gemma4%3Ae2b',
        command: 'ollama run gemma4:e2b',
        source: 'recommended',
    },
    {
        model: 'gemma4:e4b',
        label: '4B',
        description: 'PC 여유가 있으면 더 큰 모델을 사용할 수 있습니다.',
        url: 'https://ollama.com/library/gemma4%3Ae4b',
        command: 'ollama run gemma4:e4b',
        source: 'recommended',
    },
];

const SUMMARY_MODEL_ALIASES: Record<string, string> = {
    'gemma4:2b': 'gemma4:e2b',
    'gemma4:4b': 'gemma4:e4b',
};

const normalizeSummaryModelName = (model?: string): string => {
    const trimmed = (model || '').trim();
    return SUMMARY_MODEL_ALIASES[trimmed] || trimmed;
};

interface SettingsPayload {
    processing?: {
        long_audio_chunk_seconds?: number;
        enable_long_audio_chunking?: boolean;
    };
    summary?: {
        provider?: string;
        model?: string;
        model_options?: SummaryModelOption[];
        user_models?: SummaryModelOption[];
    };
    diarization?: {
        enabled?: boolean;
        generate_during_analysis?: boolean;
        auto_skip_long_audio?: boolean;
        max_duration_seconds?: number;
        max_waveform_mb?: number;
    };
    stt?: {
        language?: string;
        device?: 'auto' | 'cpu' | 'cuda';
        selected_model?: 'faster-whisper-large-v3';
    };
    paths?: {
        output_dir?: string;
        temp_dir?: string;
    };
    preprocessing?: {
        enabled?: boolean;
        normalize_audio?: boolean;
        noise_gate?: boolean;
        trim_silence?: boolean;
        denoise?: boolean;
        normalization_mode?: 'auto' | 'loudnorm' | 'dynaudnorm' | 'speechnorm';
    };
    privacy?: {
        preserve_extracted_audio?: boolean;
        auto_save_hwpx_copy?: boolean;
        auto_save_audio_copy?: boolean;
    };
}

const readGeneralSettings = (settings: SettingsPayload) => ({
    diarizationDuringAnalysis: settings.diarization?.generate_during_analysis ?? false,
    sttDevice: settings.stt?.device === 'cuda' ? 'cuda' as const : 'cpu' as const,
    normalizeAudio: settings.preprocessing?.enabled !== false && Boolean(settings.preprocessing?.normalize_audio),
    preserveExtractedAudio: settings.privacy?.preserve_extracted_audio ?? true,
    autoSaveHwpxCopy: settings.privacy?.auto_save_hwpx_copy ?? false,
    autoSaveAudioCopy: settings.privacy?.preserve_extracted_audio !== false && Boolean(settings.privacy?.auto_save_audio_copy),
});
type GeneralSettings = ReturnType<typeof readGeneralSettings>;
const blocksNormalization = (settings?: SettingsPayload | null) => settings?.preprocessing?.enabled === false
    && (settings.preprocessing.noise_gate || settings.preprocessing.trim_silence || settings.preprocessing.denoise);
const normalizationBlockedMessage = '다른 음성 보정 설정이 있어 켜지 못했습니다. 문의해 주세요.';
const generalSettingNames = {
    diarizationDuringAnalysis: '참석자 구분', sttDevice: '분석 장치', normalizeAudio: '음량 자동 보정',
    preserveExtractedAudio: '재생용 음성 보관', autoSaveHwpxCopy: '회의록 HWPX 자동 저장', autoSaveAudioCopy: '음성 파일 자동 저장',
} satisfies Record<keyof GeneralSettings, string>;
const changedGeneralSettings = (saved: GeneralSettings, wanted: Partial<GeneralSettings>): Partial<GeneralSettings> =>
    Object.fromEntries((Object.keys(wanted) as (keyof GeneralSettings)[])
        .filter(key => wanted[key] !== saved[key]).map(key => [key, wanted[key]]));
const generalSettingsPatch = (changes: Partial<GeneralSettings>): SettingsPayload => {
    const patch: SettingsPayload = {};
    if (changes.normalizeAudio !== undefined) {
        patch.preprocessing = { normalize_audio: changes.normalizeAudio, ...(changes.normalizeAudio && { enabled: true }) };
    }
    if (changes.sttDevice !== undefined) patch.stt = { device: changes.sttDevice };
    if (changes.diarizationDuringAnalysis !== undefined) patch.diarization = { generate_during_analysis: changes.diarizationDuringAnalysis };
    const privacy: SettingsPayload['privacy'] = {};
    if (changes.preserveExtractedAudio !== undefined) privacy.preserve_extracted_audio = changes.preserveExtractedAudio;
    if (changes.autoSaveHwpxCopy !== undefined) privacy.auto_save_hwpx_copy = changes.autoSaveHwpxCopy;
    if (changes.autoSaveAudioCopy !== undefined) privacy.auto_save_audio_copy = changes.autoSaveAudioCopy;
    if (Object.keys(privacy).length) patch.privacy = privacy;
    return patch;
};
// Session-only recovery, scoped to the same engine as the pending write queue.
const failedGeneralChanges = new Map<string, Partial<GeneralSettings>>();

interface OllamaPullStatus {
    model: string;
    active: boolean;
    status: 'idle' | 'starting' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
    message: string;
    started_at?: string;
    updated_at?: string;
    exit_code?: number | null;
    error?: string;
    error_code?: string;
    progress_percent?: number | null;
    eta_seconds?: number | null;
    cancel_requested?: boolean;
    can_resume?: boolean;
}

const isOllamaMissingPullStatus = (status?: { error?: string; model?: string }): boolean => (
    Boolean(status?.model) && status?.error === 'ollama executable not found'
);

interface SettingsProps {
    onClose: () => void;
    initialSummaryOptions?: SummaryModelOption[];
    onModelStatusRead?: (payload: ModelsPayload | null) => void;
    onEngineRestarted?: () => void;
    analysisActive?: boolean;
    initialTab?: SettingsTab;
    /** Scroll a section into view on open (the writer's 문제 해결 button). */
    initialSection?: SettingsSection;
    webVersion?: string;
}

export type SettingsTab = 'general' | 'models';
/** Where a writer shortcut lands inside 일반: 문제 해결 (재시작), 분석 장치, or 참석자 구분. */
export type SettingsSection = 'troubleshooting' | 'device' | 'diarization' | 'speech-model' | 'nano-model' | 'summary-model' | 'summary-model-download';

function modelDownloadIcon(busy: boolean, active: boolean, resumable: boolean | undefined, cue: object | undefined) {
    if (active) return <DownloadStopIcon busy={busy} cue={cue ?? null} />;
    const Icon = busy ? Loader2 : resumable ? Play : Download;
    return <Icon size={16} aria-hidden="true" className={busy ? 'animate-spin' : undefined} />;
}

const getUserModelLabel = (model: ModelStatus): string => {
    if (model.key === 'stt_faster_whisper') return '음성 인식 모델';
    if (model.key === 'diarization') return '참석자 구분 모델';
    if (model.key === 'llm') return '회의 요약';
    return findSpeechChoice(model.key)?.fullName ?? model.label;
};

const formatModelDownloadBytes = (bytes?: number): string => {
    if (!Number.isFinite(bytes) || !bytes || bytes <= 0) return '';
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
    return `${Math.max(1, Math.round(bytes / 1024 / 1024))}MB`;
};

const formatModelDownloadEta = (seconds?: number | null): string => {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) return '1분 미만 남음';
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `약 ${minutes}분 남음`;
    const hours = Math.floor(minutes / 60);
    const restMinutes = minutes % 60;
    return restMinutes ? `약 ${hours}시간 ${restMinutes}분 남음` : `약 ${hours}시간 남음`;
};

const getModelDownloadProgressText = (status: ModelDownloadStatus): string => {
    if (status.status === 'cancelling') return '';
    const downloaded = formatModelDownloadBytes(status.downloaded_bytes);
    const expected = formatModelDownloadBytes(status.expected_bytes);
    const percent = typeof status.progress_percent === 'number' && Number.isFinite(status.progress_percent)
        ? `${Math.max(0, Math.min(100, Number(status.progress_percent))).toFixed(1)}%`
        : '';
    const eta = status.active ? formatModelDownloadEta(status.eta_seconds) : '';
    const parts = [
        percent && `${percent} 진행`,
        downloaded && expected ? `${downloaded} / ${expected}` : downloaded,
        eta,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : '계산 중';
};

const getModelDownloadProgressPercent = (status: ModelDownloadStatus): number => {
    if (typeof status.progress_percent !== 'number' || !Number.isFinite(status.progress_percent)) return 0;
    return Math.max(0, Math.min(100, Number(status.progress_percent)));
};

const getModelDownloadStatusMessage = (status?: ModelDownloadStatus): string => {
    if (status?.status === 'cancelling') return '중지하는 중입니다.';
    if (status?.active) return '받는 중입니다.';
    if (status?.status === 'cancelled') return '중지됨';
    if (status?.status === 'failed') return getDownloadFailureMessage(status.message);
    return '';
};

// Older engines may return multi-paragraph technical advice. Keep the cause
// and next action here; diagnostic details remain in the engine's log.
const getDownloadFailureMessage = (detail = ''): string => {
    if (/저장 공간|저장할 공간|여유 공간|no space/i.test(detail)) return '저장 공간이 부족합니다. 공간을 비우고 다시 시도해 주세요.';
    if (/권한|접근하지|파일을 쓸|폴더를 만들/i.test(detail)) return '파일을 저장하지 못했습니다. 저장 폴더를 확인해 주세요.';
    if (/모델을 찾지|model not found/i.test(detail)) return '모델을 찾지 못했습니다. 다른 모델을 선택해 주세요.';
    if (/업데이트/.test(detail)) return 'AI 모델 사용에 필요한 업데이트가 있습니다.';
    return '받지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.';
};

const getOllamaRuntimeProgressPercent = (status?: OllamaRuntimeDownloadStatus | null): number => {
    if ((!status?.active && !status?.can_resume) || typeof status.progress_percent !== 'number' || !Number.isFinite(status.progress_percent)) return 0;
    return Math.max(0, Math.min(100, Number(status.progress_percent)));
};

const getOllamaPullProgressPercent = (status?: OllamaPullStatus): number => {
    if ((!status?.active && !status?.can_resume) || typeof status.progress_percent !== 'number' || !Number.isFinite(status.progress_percent)) return 0;
    return Math.max(0, Math.min(100, Number(status.progress_percent)));
};

const getCompactProgressText = (status: OllamaPullStatus | ModelDownloadStatus): string => {
    if (status.status === 'cancelling') return '';
    const percent = typeof status.progress_percent === 'number' && Number.isFinite(status.progress_percent)
        ? `${Math.max(0, Math.min(100, Number(status.progress_percent))).toFixed(1)}% 진행`
        : '';
    const eta = status.active ? formatModelDownloadEta(status.eta_seconds) : '';
    if (status.status === 'cancelled') return percent ? `중지됨 · ${percent}` : '중지됨';
    const parts = [percent, eta].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : '계산 중';
};

// The banner adds the automatic-recheck sentence and the runtime's next step once (SB-2).
const getModelStatusFailureMessage = (error: unknown): string => {
    const isTimeout = error instanceof Error && error.name === 'AbortError';
    return isTimeout
        ? '모델 상태 확인이 지연되고 있습니다.'
        : '모델 상태를 확인하지 못했습니다.';
};

// 재시작 exists only in the desktop app (설정 > 일반 > 문제 해결); the web app's engine is the separate LOCAL_ENGINE_NAME program.
const getEngineRecoveryStep = (): string => (
    isTauriRuntime() ? '계속 실패하면 재시작을 눌러 주세요.' : `계속 실패하면 ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중인지 확인해 주세요.`
);

const isModelStatusCheckFailure = (message: string): boolean => (
    message.includes('모델 상태') || message.includes('확인하지 못했습니다') || message.includes('지연')
);

// A timed-out read is still a failure to the user; "불러오는 중" inside an error popup read as endless loading.
const getSettingsFailureMessage = (): string => (
    `설정을 불러오지 못했습니다. 잠시 후 자동으로 다시 확인합니다. ${isTauriRuntime()
        ? getEngineRecoveryStep() : '연결 프로그램이 실행 중인지 확인해 주세요.'}`
);

const fetchWithTimeout = (url: string, init: RequestInit = {}): Promise<Response> => (
    requestFiniteEngineJson(localEngineClient, toLocalEngineApiPath(url), init, SETTINGS_FETCH_TIMEOUT_MS)
);

export const Settings: React.FC<SettingsProps> = ({
    onClose, onModelStatusRead, onEngineRestarted = notifyModelAvailabilityUpdated,
    analysisActive = false, initialTab = 'general', initialSection, initialSummaryOptions,
    webVersion = import.meta.env.VITE_WEB_BUILD?.trim(),
}) => {
    const summaryDownloadRequested = useRef(initialSection === 'summary-model-download');
    const [settings, setSettings] = useState<SettingsPayload | null>(null);
    // Status side requests wait until the engine has answered once; a stopped engine only gets the settings retry.
    const engineAnswered = Boolean(settings);
    const [models, setModels] = useState<ModelsPayload | null>(null);
    const [speechModelPickerOpen, setSpeechModelPickerOpen] = useState<boolean | null>(null);
    const speechModelPickerRef = useRef<HTMLButtonElement>(null);
    const preferredSpeechModel = useSpeechModelPreference();
    // A failed refresh is not evidence that missing program files have been repaired.
    const [modelRepairKeys, setModelRepairKeys] = useState<string[]>([]);
    const requiresModelRepair = modelRepairKeys.some(key => key !== 'diarization' || settings?.diarization?.generate_during_analysis !== false);
    const [apiBase, setApiBase] = useState('');
    const [isLoading, setIsLoading] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [isRestartingBackend, setIsRestartingBackend] = useState(false);
    const [message, setMessage] = useState('');
    const [errorMessage, setErrorMessage] = useState('');
    const [ollamaInstallPrompted, setOllamaInstallPrompted] = useState(false);
    const [ollamaInstallNoticeMessage, setOllamaInstallNoticeMessage] = useState('');
    const [supportContactVisible, setSupportContactVisible] = useState(false);
    const [recovering, setRecovering] = useState(false);
    const [backupBusy, setBackupBusy] = useState(false);
    const closeRecovery = useCallback(() => setRecovering(false), []);
    const [modelStatusErrorMessage, setModelStatusErrorMessage] = useState('');
    // A repeated failure sets the same text, so this round keeps the automatic model-status retry scheduled.
    const [modelStatusRetryRound, setModelStatusRetryRound] = useState(0);
    const [diarizationDuringAnalysis, setDiarizationDuringAnalysis] = useState(false);
    const [sttDevice, setSttDevice] = useState<'cpu' | 'cuda'>('cpu');
    const [normalizeAudio, setNormalizeAudio] = useState(true);
    const normalizationTouchedRef = useRef(false);
    const [normalizationOffNotice, setNormalizationOffNotice] = useState(false);
    const normalizationSwitchRef = useRef<HTMLInputElement>(null);
    const normalizationNoticeRef = useRef<HTMLDivElement>(null);
    const [normalizationNoticePosition, setNormalizationNoticePosition] = useState<{ left: number; top: number } | null>(null);
    const normalizationNoticeGenerationRef = useRef(0);
    const normalizationNoticeShownRef = useRef(0);
    const [downloadFormat, setDownloadFormat] = useState<DownloadFormat>(DEFAULT_DOWNLOAD_FORMAT);
    const [preserveExtractedAudio, setPreserveExtractedAudio] = useState(true);
    const [autoSaveHwpxCopy, setAutoSaveHwpxCopy] = useState(false);
    const [autoSaveAudioCopy, setAutoSaveAudioCopy] = useState(false);
    const [modelRevealRequest, setModelRevealRequest] = useState(initialTab === 'models' ? 1 : 0);
    const [summaryModelInput, setSummaryModelInput] = useState('');
    const [customSummaryModelInput, setCustomSummaryModelInput] = useState('');
    const [modelSearchPhase, setModelSearchPhase] = useState<'idle' | 'searching' | 'finished'>('idle');
    const customSummarySearching = modelSearchPhase === 'searching';
    const [searchView, setSearchView] = useState(false);
    const [searchResults, setSearchResults] = useState<SummaryModelOption[]>([]);
    const [searchNotice, setSearchNotice] = useState('');
    const [addModelError, setAddModelError] = useState('');
    const popupSearchRef = useRef<HTMLInputElement | null>(null);
    const [searchPage, setSearchPage] = useState(0);
    const [addingModel, setAddingModel] = useState('');
    const [summaryOpen, setSummaryOpen] = useState(initialSection === 'summary-model' || initialSection === 'summary-model-download');
    const summaryTrigger = useRef<HTMLButtonElement>(null);
    const summaryRuntimeStop = useRef<HTMLButtonElement>(null);
    const summaryRuntimeFocusSource = useRef<HTMLButtonElement | null>(null);
    const summaryPicker = useRef<HTMLElement>(null);
    const lastAddedModelRef = useRef('');
    const searchWasVisibleRef = useRef(false);
    const [searchReturnTarget, setSearchReturnTarget] = useState<string | null>(null);
    const [menuPosition, setMenuPosition] = useState({ left: 0, top: 0 });
    const customSearchRequestRef = useRef(0);
    const [ollamaPulls, setOllamaPulls] = useState<Record<string, OllamaPullStatus>>({});
    const [startingPulls, setStartingPulls] = useState<string[]>([]);
    const [ollamaRuntimeDownload, setOllamaRuntimeDownload] = useState<OllamaRuntimeDownloadStatus | null>(null);
    const [modelDownloads, setModelDownloads] = useState<Record<string, ModelDownloadStatus>>({});
    const [deletingOllamaModels, setDeletingOllamaModels] = useState<Record<string, boolean>>({});
    const settingsWorkActive = isSaving || isRestartingBackend
        || Object.values(deletingOllamaModels).some(Boolean)
        || Object.values(modelDownloads).some(status => status.active)
        || Boolean(ollamaRuntimeDownload?.active)
        || Object.values(ollamaPulls).some(status => status.active);
    useEffect(() => {
        window.dispatchEvent(new CustomEvent('backend-task:state', {
            detail: { source: 'settings-status', active: settingsWorkActive },
        }));
    }, [settingsWorkActive]);
    useEffect(() => () => {
        window.dispatchEvent(new CustomEvent('backend-task:state', {
            detail: { source: 'settings-status', active: false },
        }));
    }, []);
    const [isCheckingModels, setIsCheckingModels] = useState(false);
    const [isConnectingSummary, setIsConnectingSummary] = useState(false);
    const [summaryConnectionError, setSummaryConnectionError] = useState('');
    const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
    const [openSummaryModelMenu, setOpenSummaryModelMenu] = useState('');
    const [modelDeleteConfirmation, setModelDeleteConfirmation] = useState<{ model: string; deleteFiles: boolean } | null>(null);
    const modelDeleteConfirmationRef = useRef<{ model: string; deleteFiles: boolean } | null>(null);
    const modelDeleteCancelRef = useRef<HTMLButtonElement | null>(null);
    const [modelDeleteReturnModel, setModelDeleteReturnModel] = useState('');
    const mountedRef = useRef(true);
    const modelStatusRequestIdRef = useRef(0);
    const pullRequestIdsRef = useRef<Record<string, number>>({});
    const ollamaRuntimeRequestIdRef = useRef(0);
    const ollamaRuntimePollingRequestIdRef = useRef<number | null>(null);
    const modelDownloadRequestIdsRef = useRef<Record<string, number>>({});
    const [downloadStopCues, setDownloadStopCues] = useState<Record<string, object>>({});
    const pendingActions = useRef(new Map<string, symbol>());
    const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(new Set());
    const releaseModelAction = useCallback((key: string) => {
        if (pendingActions.current.delete(key)) setBusyActions(new Set(pendingActions.current.keys()));
    }, []);
    const runModelAction = useCallback(async (key: string, action: (isPending: () => boolean) => Promise<void>) => {
        if (pendingActions.current.has(key)) return;
        const token = Symbol();
        pendingActions.current.set(key, token);
        setBusyActions(new Set(pendingActions.current.keys()));
        // A poll may finish the action before the POST returns, even without a new request.
        const isPending = () => pendingActions.current.get(key) === token;
        try {
            await action(isPending);
        } finally {
            if (isPending()) releaseModelAction(key);
        }
    }, [releaseModelAction]);
    const restoredOllamaPullsRef = useRef<Record<string, number>>({});
    const savedGeneralRef = useRef<GeneralSettings | null>(null);
    // Values whose save failed are not retried on their own; the banner offers 다시 저장, and changing a value saves again.
    const failedGeneralKeyRef = useRef('');
    const [failedChanges, setFailedChanges] = useState<Partial<GeneralSettings> | null>(null);
    const currentGeneralKeyRef = useRef('');
    const generalSaveQueueRef = useRef<Promise<void> | null>(null);
    const pendingGeneralKeyRef = useRef('');
    const dialogRef = useRef<HTMLDivElement | null>(null);
    const closeButtonRef = useRef<HTMLButtonElement | null>(null);
    const summaryModelMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
    const summaryModelMenuFocusEdgeRef = useRef<'first' | 'last'>('first');
    const summaryModelSearchRef = useRef<HTMLInputElement | null>(null);
    const previouslyFocusedElementRef = useRef<HTMLElement | null>(
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
    );


    const initialSectionHandledRef = useRef(false);
    const previousInitialSection = useRef(initialSection);
    useEffect(() => {
        if (previousInitialSection.current === initialSection) return;
        previousInitialSection.current = initialSection;
        initialSectionHandledRef.current = false;
        summaryDownloadRequested.current = initialSection === 'summary-model-download';
    }, [initialSection]);
    const [highlightedSetting, setHighlightedSetting] = useState<string | null>(null);
    const highlightFrameRef = useRef(0);
    const highlightSetting = useCallback((id: string) => {
        setHighlightedSetting(null);
        window.cancelAnimationFrame(highlightFrameRef.current);
        highlightFrameRef.current = window.requestAnimationFrame(() => setHighlightedSetting(id));
    }, []);
    useEffect(() => () => window.cancelAnimationFrame(highlightFrameRef.current), []);
    useEffect(() => {
        if (!highlightedSetting) return;
        const timeout = window.setTimeout(() => setHighlightedSetting(null), 1800);
        return () => window.clearTimeout(timeout);
    }, [highlightedSetting]);
    const openModelSettings = () => {
        setSummaryOpen(false);
        setSpeechModelPickerOpen(true);
        setModelRevealRequest(value => value + 1);
    };
    useEffect(() => {
        if (!modelRevealRequest) return;
        let focusFrame = 0;
        const frame = window.requestAnimationFrame(() => {
            focusFrame = window.requestAnimationFrame(() => {
                const target = document.getElementById('settings-analysis-models');
                if (!target) return;
                target.scrollIntoView({ block: 'nearest' });
                target.focus({ preventScroll: true });
                highlightSetting(target.id);

            });
        });
        return () => {
            window.cancelAnimationFrame(frame);
            window.cancelAnimationFrame(focusFrame);
        };
    }, [modelRevealRequest, highlightSetting]);
    const restartButtonRef = useRef<HTMLButtonElement | null>(null);
    const connectionHelpRef = useRef<HTMLDivElement | null>(null);
    const supportReturnFocusRef = useRef<HTMLElement | null>(null);
    const supportCloseRef = useRef<HTMLButtonElement | null>(null);
    const deviceSelectRef = useRef<HTMLSelectElement | null>(null);
    const diarizationToggleRef = useRef<HTMLInputElement | null>(null);
    const restartFocusPendingRef = useRef(false);
    const closeSupportContact = useCallback(() => {
        setSupportContactVisible(false);
        const opener = supportReturnFocusRef.current;
        const target = opener?.isConnected && opener.getClientRects().length > 0 && !opener.matches(':disabled')
            ? opener : connectionHelpRef.current || dialogRef.current;
        target?.focus({ preventScroll: true });
        supportReturnFocusRef.current = null;
    }, []);
    useEffect(() => {
        if (!supportContactVisible) return;
        supportCloseRef.current?.focus({ preventScroll: true });
    }, [supportContactVisible]);
    const focusAnalysisSetting = (target: 'device' | 'diarization') => {
        const control = target === 'device' ? deviceSelectRef.current : diarizationToggleRef.current;
        control?.scrollIntoView({ block: 'center' });
        control?.focus({ preventScroll: true });
        highlightSetting(target === 'device' ? 'settings-analysis-device' : 'settings-analysis-diarization');
    };
    useEffect(() => {
        // Scroll once when entered from a shortcut.
        if (!initialSection || initialSectionHandledRef.current) return undefined;
        // Analysis controls only exist once settings have loaded; 재시작 is there from the start.
        if (initialSection !== 'troubleshooting' && (!settings || isRestartingBackend)) return undefined;
        if (initialSection === 'nano-model' && !models && !modelStatusErrorMessage) return undefined;
        let focusFrame = 0;
        const frame = window.requestAnimationFrame(() => {
            // Mark done only once it runs: StrictMode's mount-unmount-mount cancels the first frame.
            const opensSummaryModels = initialSection === 'summary-model' || initialSection === 'summary-model-download';
            if (opensSummaryModels) setSummaryOpen(true);
            const opensSpeechModels = initialSection === 'speech-model' || initialSection === 'nano-model';
            const sectionId = initialSection === 'device'
                ? 'settings-analysis-device'
                : initialSection === 'diarization' ? 'settings-analysis-diarization'
                    : opensSpeechModels ? 'settings-analysis-models'
                        : opensSummaryModels ? 'settings-summary-models' : 'settings-troubleshooting';
            const section = document.getElementById(sectionId);
            section?.scrollIntoView({ block: 'center' });
            // The dialog focuses its close button on the first frame; the user came for this control, so move there next.
            focusFrame = window.requestAnimationFrame(() => {
                const target = initialSection === 'device'
                    ? deviceSelectRef.current
                    : initialSection === 'diarization' ? diarizationToggleRef.current
                        : initialSection === 'nano-model'
                            ? section?.querySelector<HTMLButtonElement>('[data-model-download-action="stt_cohere_nano"]:not(:disabled)') ?? section
                        : opensSpeechModels || opensSummaryModels ? section
                            : isTauriRuntime() ? restartButtonRef.current : connectionHelpRef.current;
                if (target && !target.matches(':disabled')) {
                    target.focus({ preventScroll: true });
                    highlightSetting(sectionId);
                    initialSectionHandledRef.current = true;
                }
            });
        });
        return () => {
            window.cancelAnimationFrame(frame);
            window.cancelAnimationFrame(focusFrame);
        };
    }, [highlightSetting, initialSection, isRestartingBackend, models, modelStatusErrorMessage, settings]);

    useEffect(() => {
        const previouslyFocusedElement = previouslyFocusedElementRef.current;
        const returnFocusScope = previouslyFocusedElement?.closest<HTMLElement>('[data-settings-focus-scope]');
        const focusFrame = window.requestAnimationFrame(() => {
            if (!dialogRef.current?.contains(document.activeElement)) closeButtonRef.current?.focus();
        });
        return () => {
            window.cancelAnimationFrame(focusFrame);
            const canRestoreFocus = (element: HTMLElement) => (
                element.isConnected
                && !element.matches(':disabled, [aria-disabled="true"]')
                && element.getClientRects().length > 0
                && window.getComputedStyle(element).visibility === 'visible'
            );
            if (previouslyFocusedElement && canRestoreFocus(previouslyFocusedElement)) {
                previouslyFocusedElement.focus();
                return;
            }
            // Model readiness can remove the opener. Stay within its original
            // work surface so a hidden writer never receives another screen's focus.
            const fallback = returnFocusScope?.querySelectorAll<HTMLElement>('[data-settings-focus-fallback]');
            Array.from(fallback ?? []).find(canRestoreFocus)?.focus();
        };
    }, []);

    const analysisModels = useMemo(
        () => speechChoices.flatMap(choice => models?.models?.find(model => model.key === choice.engineKey) ?? []),
        [models],
    );
    const summaryModelStatus = useMemo(
        () => (models?.models || []).find(model => model.key === 'llm') || null,
        [models],
    );
    const summaryModelOptions = useMemo(() => {
        const configuredModel = normalizeSummaryModelName(settings?.summary?.model || summaryModelStatus?.configured_model);
        const baseOptions: SummaryModelOption[] = [
            ...DEFAULT_SUMMARY_MODEL_OPTIONS,
            ...(settings?.summary?.model_options || []),
            ...(settings?.summary?.user_models || []),
            // Only preview names until this opening's settings arrive. Never reuse readiness or selection.
            ...(summaryModelStatus?.install_options ?? (!settings ? initialSummaryOptions : undefined) ?? []),
        ];
        const configuredOption: SummaryModelOption[] = configuredModel && !baseOptions.some(option => option.model === configuredModel)
            ? [{
                model: configuredModel,
                label: isLocalSummaryModel(configuredModel) ? '현재 로컬 모델' : '현재 설정',
                description: isLocalSummaryModel(configuredModel)
                    ? '기존 설정에 저장된 로컬 요약 모델 파일입니다.'
                    : '현재 설정에 저장된 요약 모델입니다.',
                source: 'configured' as const,
            }]
            : [];
        const options = [...baseOptions, ...configuredOption];
        const seen = new Set<string>();
        const filtered = options.filter(option => {
            const model = normalizeSummaryModelName(option.model);
            if (!model || seen.has(model)) return false;
            seen.add(model);
            return true;
        });
        // Selection and readiness only change row controls, never catalog order.
        return filtered;
    }, [settings, summaryModelStatus, initialSummaryOptions]);

    const inventoryConfirmed = Boolean(summaryModelStatus && summaryModelStatus.inventory_checked !== false
        && (summaryModelStatus.inventory_checked === true || summaryModelStatus.installed || summaryModelStatus.installed_models?.length));
    useEffect(() => {
        if (!summaryOpen || searchView || modelDeleteConfirmation) return;
        const dismiss = (event: PointerEvent) => {
            if (event.target instanceof Node && !summaryPicker.current?.contains(event.target)) {
                setSummaryOpen(false);
                setOpenSummaryModelMenu('');
            }
        };
        document.addEventListener('pointerdown', dismiss);
        return () => document.removeEventListener('pointerdown', dismiss);
    }, [summaryOpen, searchView, modelDeleteConfirmation]);

    useEffect(() => {
        const wasVisible = searchWasVisibleRef.current;
        searchWasVisibleRef.current = searchView;
        if (searchView === wasVisible) return;
        if (searchView) {
            setSearchReturnTarget(null);
            const frame = window.requestAnimationFrame(() => popupSearchRef.current?.focus());
            return () => window.cancelAnimationFrame(frame);
        }
        setSearchReturnTarget(lastAddedModelRef.current);
        lastAddedModelRef.current = '';
    }, [searchView]);

    useEffect(() => {
        if (searchView || searchReturnTarget === null) return;
        const index = summaryModelOptions.findIndex(option => normalizeSummaryModelName(option.model) === searchReturnTarget);
        if (searchReturnTarget && index < 0) return;
        const frame = window.requestAnimationFrame(() => {
            const active = document.activeElement;
            if (active === document.body || active === dialogRef.current) {
                const row = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('[data-model-name]') ?? [])
                    .find(element => element.dataset.modelName === searchReturnTarget);
                const target = row?.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled])') ?? row ?? summaryModelSearchRef.current;
                target?.focus();
            }
            setSearchReturnTarget(null);
        });
        return () => window.cancelAnimationFrame(frame);
    }, [searchReturnTarget, searchView, summaryModelOptions]);

    const applyGeneralSettingsToForm = useCallback((values: GeneralSettings) => {
        setDiarizationDuringAnalysis(values.diarizationDuringAnalysis);
        setSttDevice(values.sttDevice);
        setNormalizeAudio(values.normalizeAudio);
        setPreserveExtractedAudio(values.preserveExtractedAudio);
        setAutoSaveHwpxCopy(values.autoSaveHwpxCopy);
        setAutoSaveAudioCopy(values.autoSaveAudioCopy);
    }, []);

    // Engine-backed values only: the download format is a browser preference saved on change.
    const generalSettingsKey = useCallback((values: GeneralSettings | null) => JSON.stringify(values), []);

    useEffect(() => {
        if (!preserveExtractedAudio && autoSaveAudioCopy) {
            setAutoSaveAudioCopy(false);
        }
    }, [autoSaveAudioCopy, preserveExtractedAudio]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            modelDeleteConfirmationRef.current = null;
            modelStatusRequestIdRef.current += 1;
            ollamaRuntimeRequestIdRef.current += 1;
            ollamaRuntimePollingRequestIdRef.current = null;
            pullRequestIdsRef.current = {};
        };
    }, []);

    const loadModelsStatus = useCallback(async (options: { surfaceErrors?: boolean; showChecking?: boolean } = {}): Promise<ModelsPayload | null> => {
        const requestId = modelStatusRequestIdRef.current + 1;
        const runtimeRequestId = ollamaRuntimeRequestIdRef.current;
        modelStatusRequestIdRef.current = requestId;
        const showChecking = options.showChecking === true;
        if (showChecking) setIsCheckingModels(true);
        try {
            const modelsResponse = await requestModelStatus(SETTINGS_FETCH_TIMEOUT_MS, { readErrorBody: true });
            if (!modelsResponse.ok) {
                throw new Error(`models=${modelsResponse.status}`);
            }
            const nextModels = await readModelStatus(modelsResponse);
            if (!mountedRef.current || modelStatusRequestIdRef.current !== requestId) {
                return null;
            }
            // A stop or resume can supersede the runtime snapshot while the inventory is in flight.
            if (runtimeRequestId !== ollamaRuntimeRequestIdRef.current) delete nextModels.ollama_runtime_status;
            setModels(nextModels);
            setModelRepairKeys(nextModels.models.filter(model => model.required && !model.installed && !model.downloadable).map(model => model.key));
            if (nextModels.ollama_runtime_status) {
                setOllamaRuntimeDownload(nextModels.ollama_runtime_status);
                if (nextModels.ollama_runtime_status.active && !nextModels.ollama_runtime_status.update_required) setSummaryOpen(false);
            }
            const payloadError = nextModels.errors?.find(Boolean) || '';
            setModelStatusErrorMessage(payloadError);
            setModelStatusRetryRound(0);
            setErrorMessage(previous => (
                previous.includes('분석 기능에 연결')
                || previous.includes('모델 상태')
                || previous.includes('분석 기능 응답')
                    ? ''
                    : previous
            ));
            onModelStatusRead?.(nextModels);
            return nextModels;
        } catch (error) {
            if (!mountedRef.current || modelStatusRequestIdRef.current !== requestId) {
                return null;
            }
            if (options.surfaceErrors !== false) {
                setModels(null);
            }
            setModelStatusErrorMessage(getModelStatusFailureMessage(error));
            setModelStatusRetryRound(round => round + 1);
            onModelStatusRead?.(null);
            return null;
        } finally {
            if (showChecking && mountedRef.current) {
                setIsCheckingModels(false);
            }
        }
    }, [onModelStatusRead]);

    const handleConnectSummaryModels = async () => {
        if (!apiBase || isConnectingSummary) return;
        const finishUpdateActivity = beginSettingsUpdateActivity();
        setIsConnectingSummary(true);
        setSummaryConnectionError('');
        try {
            const response = await fetchWithTimeout(`${apiBase}/api/models/ollama/connect`, { method: 'POST' });
            if (!response.ok) {
                if (response.status === 404) {
                    setSummaryConnectionError('연결 프로그램을 업데이트한 뒤 다시 확인해 주세요.');
                    return;
                }
                throw new Error('summary connection failed');
            }
            await loadModelsStatus({ surfaceErrors: false });
        } catch {
            if (mountedRef.current) setSummaryConnectionError('Ollama에 연결하지 못했습니다. 다시 시도해 주세요.');
        } finally {
            if (mountedRef.current) setIsConnectingSummary(false);
            finishUpdateActivity();
        }
    };

    useEffect(() => {
        if (!apiBase || !engineAnswered) return;
        let refreshing = false;
        const refreshOnReturn = () => {
            if (document.visibilityState === 'hidden' || refreshing) return;
            refreshing = true;
            void loadModelsStatus({ surfaceErrors: false }).finally(() => { refreshing = false; });
        };
        window.addEventListener('focus', refreshOnReturn);
        document.addEventListener('visibilitychange', refreshOnReturn);
        return () => {
            window.removeEventListener('focus', refreshOnReturn);
            document.removeEventListener('visibilitychange', refreshOnReturn);
        };
    }, [apiBase, engineAnswered, loadModelsStatus]);

    const handleRefreshModelsStatus = useCallback(async () => {
        setErrorMessage('');
        setMessage('');
        try {
            const base = apiBase || await getApiBase();
            setApiBase(base);
            await loadModelsStatus({ surfaceErrors: false, showChecking: true });
        } catch {
            setModelStatusErrorMessage('모델 상태를 확인하지 못했습니다.');
        }
    }, [apiBase, loadModelsStatus]);

    const updateModelDownloadStatus = useCallback((status: ModelDownloadStatus) => {
        if (!status.active) releaseModelAction(`speech:stop:${status.key}`);
        if (findSpeechChoice(status.key) && status.status === 'completed') {
            const focused = document.activeElement;
            if (focused instanceof HTMLButtonElement && focused.dataset.modelDownloadAction === status.key) {
                focused.closest<HTMLElement>('#settings-analysis-models')?.focus({ preventScroll: true });
            }
        }
        setModelDownloads(previous => ({ ...previous, [status.key]: status }));
    }, [releaseModelAction]);

    const isCurrentModelDownloadRequest = useCallback((modelKey: string, requestId: number) => (
        mountedRef.current && modelDownloadRequestIdsRef.current[modelKey] === requestId
    ), []);

    const pollModelDownloadStatus = useCallback(async (base: string, modelKey: string, requestId: number) => {
        const retryNotice = '받기 상태를 다시 확인하고 있습니다.';
        let statusFailures = 0;
        for (let attempt = 0; attempt < 7200; attempt += 1) {
            await new Promise(resolve => window.setTimeout(resolve, 2000));
            if (!isCurrentModelDownloadRequest(modelKey, requestId)) return;
            let status: ModelDownloadStatus;
            try {
                const response = await getModelDownloadStatus(modelKey);
                if (!response.ok) throw new Error('모델 받기 상태 조회 실패');
                status = await response.json() as ModelDownloadStatus;
            } catch {
                if (!isCurrentModelDownloadRequest(modelKey, requestId)) return;
                statusFailures += 1;
                if (statusFailures === 3) setErrorMessage(current => current || retryNotice);
                continue;
            }
            if (!isCurrentModelDownloadRequest(modelKey, requestId)) return;
            if (statusFailures >= 3) setErrorMessage(current => current === retryNotice ? '' : current);
            statusFailures = 0;
            updateModelDownloadStatus(status);
            if (!status.active) {
                if (status.status === 'completed') {
                    await loadModelsStatus({ surfaceErrors: false });
                    if (!isCurrentModelDownloadRequest(modelKey, requestId)) return;
                    setMessage('');
                } else if (status.status === 'failed') {
                    setMessage('');
                    setErrorMessage('');
                } else if (status.status === 'cancelled') {
                    setMessage('');
                    setErrorMessage('');
                }
                return;
            }
        }
        throw new Error('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
    }, [isCurrentModelDownloadRequest, loadModelsStatus, updateModelDownloadStatus]);

    const handleDownloadModel = useCallback(async (model: ModelStatus) => {
        if (!model.downloadable) {
            setErrorMessage('이 모델은 앱에서 직접 받을 수 없습니다.');
            return;
        }

        const finishUpdateActivity = beginSettingsUpdateActivity();
        setErrorMessage('');
        setMessage('');
        setOllamaInstallPrompted(false);
        setOllamaInstallNoticeMessage('');
        const requestId = (modelDownloadRequestIdsRef.current[model.key] || 0) + 1;
        modelDownloadRequestIdsRef.current[model.key] = requestId;
        try {
            const base = apiBase || await getApiBase();
            if (!isCurrentModelDownloadRequest(model.key, requestId)) return;
            setApiBase(base);
            const key = pullStartKey(base, model.key);
            if (pendingSpeechStarts.has(key)) return;
            const start = requestModelDownload(model.key);
            pendingSpeechStarts.set(key, start);
            const response = await start.finally(() => pendingSpeechStarts.delete(key));
            if (!isCurrentModelDownloadRequest(model.key, requestId)) return;
            if (!response.ok) {
                throw new Error(await readApiErrorMessage(response, '음성 인식 모델 받기를 시작하지 못했습니다. 다시 시도해 주세요.'));
            }
            const status = await response.json() as ModelDownloadStatus;
            if (!isCurrentModelDownloadRequest(model.key, requestId)) return;
            if (status.active) setDownloadStopCues(current => ({ ...current, [`speech:${model.key}`]: {} }));
            updateModelDownloadStatus(status);
            if (status.active) {
                setMessage('');
                void pollModelDownloadStatus(base, model.key, requestId).catch(() => {
                    if (!isCurrentModelDownloadRequest(model.key, requestId)) return;
                    setMessage('');
                    setErrorMessage('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
                });
            } else if (status.status === 'completed') {
                await loadModelsStatus({ surfaceErrors: false });
                if (!isCurrentModelDownloadRequest(model.key, requestId)) return;
                setMessage('');
            } else {
                setMessage('');
                setErrorMessage('');
            }
        } catch (error) {
            if (!isCurrentModelDownloadRequest(model.key, requestId)) return;
            setMessage('');
            setErrorMessage(getDownloadFailureMessage(error instanceof Error ? error.message : ''));
        } finally {
            finishUpdateActivity();
        }
    }, [apiBase, isCurrentModelDownloadRequest, loadModelsStatus, pollModelDownloadStatus, updateModelDownloadStatus]);

    const handleStopModelDownload = useCallback(async (modelKey: string, isPending: () => boolean) => {
        const requestId = modelDownloadRequestIdsRef.current[modelKey] || 1;
        modelDownloadRequestIdsRef.current[modelKey] = requestId;
        setErrorMessage('');
        setMessage('');
        try {
            const base = apiBase || await getApiBase();
            setApiBase(base);
            if (!isPending() || !isCurrentModelDownloadRequest(modelKey, requestId)) return;
            const response = await requestModelDownload(modelKey, true);
            if (!response.ok) {
                throw new Error(await readApiErrorMessage(response, '음성 인식 모델 받기를 중지하지 못했습니다. 다시 시도해 주세요.'));
            }
            const status = await response.json() as ModelDownloadStatus;
            if (!isPending() || !isCurrentModelDownloadRequest(modelKey, requestId)) return;
            const nextId = requestId + 1;
            modelDownloadRequestIdsRef.current[modelKey] = nextId;
            updateModelDownloadStatus(status);
            if (status.active) {
                void pollModelDownloadStatus(base, modelKey, nextId).catch(() => {
                    if (!isCurrentModelDownloadRequest(modelKey, nextId)) return;
                    setErrorMessage('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
                });
            }
        } catch {
            if (!isPending() || !isCurrentModelDownloadRequest(modelKey, requestId)) return;
            setErrorMessage('중지하지 못했습니다. 다시 눌러 주세요.');
        }
    }, [apiBase, isCurrentModelDownloadRequest, pollModelDownloadStatus, updateModelDownloadStatus]);

    const updateOllamaRuntimeDownloadStatus = useCallback((status: OllamaRuntimeDownloadStatus) => {
        setOllamaRuntimeDownload(status);
        if (status.active && !status.update_required) setSummaryOpen(false);
        if (status.status === 'completed' && status.update_required === false) {
            setOllamaPulls(previous => Object.fromEntries(Object.entries(previous)
                .filter(([, pull]) => pull.error_code !== 'runtime_update_required')));
        }
    }, []);

    const isCurrentOllamaRuntimeRequest = useCallback((requestId: number) => (
        mountedRef.current && ollamaRuntimeRequestIdRef.current === requestId
    ), []);

    const pollOllamaRuntimeDownloadStatus = useCallback(async (base: string, requestId: number) => {
        for (let attempt = 0; attempt < 7200; attempt += 1) {
            await new Promise(resolve => window.setTimeout(resolve, 2000));
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            const response = await fetchWithTimeout(`${base}/api/models/ollama/runtime-status`);
            if (!response.ok) throw new Error('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
            const status = await response.json() as OllamaRuntimeDownloadStatus;
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            updateOllamaRuntimeDownloadStatus(status);
            if (!status.active) {
                if (status.status === 'completed') {
                    await loadModelsStatus({ surfaceErrors: false });
                    if (!isCurrentOllamaRuntimeRequest(requestId)) return;
                    setMessage('');
                    setErrorMessage('');
                } else if (status.status === 'failed') {
                    setMessage('');
                    setErrorMessage('');
                } else if (status.status === 'cancelled') {
                    setMessage('');
                    setErrorMessage('');
                }
                return;
            }
        }
        throw new Error('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
    }, [isCurrentOllamaRuntimeRequest, loadModelsStatus, updateOllamaRuntimeDownloadStatus]);

    const beginOllamaRuntimePolling = useCallback((base: string, requestId: number) => {
        if (ollamaRuntimePollingRequestIdRef.current === requestId) return;
        ollamaRuntimePollingRequestIdRef.current = requestId;
        void pollOllamaRuntimeDownloadStatus(base, requestId).catch(() => {
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            setMessage('');
            setErrorMessage('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
        }).finally(() => {
            if (ollamaRuntimePollingRequestIdRef.current === requestId) {
                ollamaRuntimePollingRequestIdRef.current = null;
            }
        });
    }, [isCurrentOllamaRuntimeRequest, pollOllamaRuntimeDownloadStatus]);

    const handleDownloadOllamaRuntime = useCallback(async (update = false) => {
        const finishUpdateActivity = beginSettingsUpdateActivity();
        setErrorMessage('');
        setMessage('');
        setOllamaInstallPrompted(false);
        setOllamaInstallNoticeMessage('');
        const requestId = ollamaRuntimeRequestIdRef.current + 1;
        ollamaRuntimeRequestIdRef.current = requestId;
        try {
            const base = apiBase || await getApiBase();
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            setApiBase(base);
            const desktopActionHeaders = await getDesktopActionHeaders();
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            const response = await fetchWithTimeout(`${base}/api/models/ollama/runtime/download${update ? '?update=true' : ''}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...desktopActionHeaders },
            });
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            if (!response.ok) {
                if (!isCurrentOllamaRuntimeRequest(requestId)) return;
                throw new Error(await readApiErrorMessage(response, 'Ollama 다운로드를 시작하지 못했습니다. 네트워크 상태를 확인한 뒤 다시 시도해 주세요.'));
            }
            const status = await response.json() as OllamaRuntimeDownloadStatus;
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            if (status.active) setDownloadStopCues(current => ({ ...current, runtime: {} }));
            updateOllamaRuntimeDownloadStatus(status);
            if (status.active) {
                beginOllamaRuntimePolling(base, requestId);
            } else if (status.status === 'completed') {
                await loadModelsStatus({ surfaceErrors: false });
                if (!isCurrentOllamaRuntimeRequest(requestId)) return;
                setMessage('');
                setErrorMessage('');
            } else if (status.status === 'failed') {
                setErrorMessage('');
            }
        } catch (error) {
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            setMessage('');
            setErrorMessage(getDownloadFailureMessage(error instanceof Error ? error.message : ''));
        } finally {
            finishUpdateActivity();
        }
    }, [apiBase, beginOllamaRuntimePolling, isCurrentOllamaRuntimeRequest, loadModelsStatus, updateOllamaRuntimeDownloadStatus]);

    const handleStopOllamaRuntimeDownload = useCallback(async () => {
        const requestId = ollamaRuntimeRequestIdRef.current + 1;
        ollamaRuntimeRequestIdRef.current = requestId;
        setErrorMessage('');
        setMessage('');
        try {
            const base = apiBase || await getApiBase();
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            setApiBase(base);
            const desktopActionHeaders = await getDesktopActionHeaders();
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            const response = await fetchWithTimeout(`${base}/api/models/ollama/runtime/stop`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...desktopActionHeaders },
            });
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            if (!response.ok) {
                if (!isCurrentOllamaRuntimeRequest(requestId)) return;
                throw new Error(await readApiErrorMessage(response, 'Ollama 다운로드를 중지하지 못했습니다. 다시 시도해 주세요.'));
            }
            const status = await response.json() as OllamaRuntimeDownloadStatus;
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            updateOllamaRuntimeDownloadStatus(status);
            if (status.active) {
                beginOllamaRuntimePolling(base, requestId);
            }
        } catch {
            if (!isCurrentOllamaRuntimeRequest(requestId)) return;
            setErrorMessage('중지하지 못했습니다. 다시 눌러 주세요.');
        }
    }, [apiBase, beginOllamaRuntimePolling, isCurrentOllamaRuntimeRequest, updateOllamaRuntimeDownloadStatus]);

    const updateOllamaPullStatus = useCallback((status: OllamaPullStatus) => {
        if (!status.active) releaseModelAction(`summary:stop:${status.model}`);
        const focused = document.activeElement;
        if (status.status === 'completed' && focused instanceof HTMLButtonElement && focused.dataset.summaryDownloadAction === status.model) {
            focused.closest<HTMLElement>('[data-model-name]')?.focus({ preventScroll: true });
        }
        setOllamaPulls(previous => ({ ...previous, [status.model]: status }));
    }, [releaseModelAction]);

    const isCurrentPullRequest = useCallback((modelName: string, requestId: number) => (
        mountedRef.current && pullRequestIdsRef.current[modelName] === requestId
    ), []);

    const pollOllamaPullStatus = useCallback(async (base: string, modelName: string, requestId: number) => {
        for (let attempt = 0; attempt < 7200; attempt += 1) {
            await new Promise(resolve => window.setTimeout(resolve, 2000));
            if (!isCurrentPullRequest(modelName, requestId)) return;
            const response = await fetchWithTimeout(`${base}/api/models/ollama/pull-status?model=${encodeURIComponent(modelName)}`);
            if (!response.ok) throw new Error('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
            const status = await response.json() as OllamaPullStatus;
            if (!isCurrentPullRequest(modelName, requestId)) return;
            updateOllamaPullStatus(status);
            if (!status.active) {
                if (status.status === 'completed') {
                    await loadModelsStatus({ surfaceErrors: false });
                    if (!isCurrentPullRequest(modelName, requestId)) return;
                    setMessage('');
                } else if (status.status === 'failed') {
                    setMessage('');
                    setErrorMessage('');
                } else if (status.status === 'cancelled') {
                    setMessage('');
                    setErrorMessage('');
                }
                return;
            }
        }
        throw new Error('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
    }, [isCurrentPullRequest, loadModelsStatus, updateOllamaPullStatus]);

    const handleDownloadOllamaModel = useCallback(async (
        modelName?: string,
    ) => {
        const targetModel = normalizeSummaryModelName(modelName || summaryModelInput);
        const setDownloadErrorMessage = setErrorMessage;
        if (!targetModel) {
            setDownloadErrorMessage('받을 모델명을 입력해 주세요.');
            return;
        }

        if (startingPulls.includes(targetModel)) return;
        setStartingPulls(current => [...current, targetModel]);
        const finishUpdateActivity = beginSettingsUpdateActivity();
        setErrorMessage('');
        setMessage('');
        setOllamaInstallPrompted(false);
        setOllamaInstallNoticeMessage('');
        const requestId = (pullRequestIdsRef.current[targetModel] || 0) + 1;
        pullRequestIdsRef.current[targetModel] = requestId;
        try {
            const base = apiBase || await getApiBase();
            if (!isCurrentPullRequest(targetModel, requestId)) return;
            setApiBase(base);
            const key = pullStartKey(base, targetModel);
            if (pendingPullStarts.has(key)) return;
            const start = fetchWithTimeout(`${base}/api/models/ollama/pull`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: targetModel }),
            });
            pendingPullStarts.set(key, start);
            const response = await start.finally(() => pendingPullStarts.delete(key));
            if (!isCurrentPullRequest(targetModel, requestId)) return;
            if (!response.ok) {
                throw new Error(await readApiErrorMessage(response, '요약 모델 받기를 시작하지 못했습니다. 모델 이름과 Ollama 상태를 확인해 주세요.'));
            }
            const status = await response.json() as OllamaPullStatus;
            if (!isCurrentPullRequest(targetModel, requestId)) return;
            if (status.active) setDownloadStopCues(current => ({ ...current, [`summary:${targetModel}`]: {} }));
            updateOllamaPullStatus(status);
            if (!status.active && status.status === 'failed' && isOllamaMissingPullStatus(status)) {
                setMessage('');
                setOllamaInstallNoticeMessage('요약 프로그램을 먼저 받아 주세요.');
                setOllamaInstallPrompted(true);
                setErrorMessage('');
                return;
            }
            if (status.active) {
                setMessage('');
                void pollOllamaPullStatus(base, targetModel, requestId).catch(() => {
                    if (!isCurrentPullRequest(targetModel, requestId)) return;
                    setDownloadErrorMessage('받기 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
                });
            } else if (status.status === 'completed') {
                await loadModelsStatus({ surfaceErrors: false });
                if (!isCurrentPullRequest(targetModel, requestId)) return;
                setMessage('');
            } else {
                setMessage('');
                setDownloadErrorMessage('');
            }
        } catch (error) {
            if (!isCurrentPullRequest(targetModel, requestId)) return;
            setMessage('');
            setDownloadErrorMessage(getDownloadFailureMessage(error instanceof Error ? error.message : ''));
        } finally {
            setStartingPulls(current => current.filter(model => model !== targetModel));
            finishUpdateActivity();
        }
    }, [apiBase, isCurrentPullRequest, loadModelsStatus, pollOllamaPullStatus, startingPulls, summaryModelInput, updateOllamaPullStatus]);

    const handleStopOllamaModelDownload = useCallback(async (modelName: string, isPending: () => boolean) => {
        const targetModel = normalizeSummaryModelName(modelName);
        if (!targetModel) return;
        const requestId = pullRequestIdsRef.current[targetModel] || 1;
        pullRequestIdsRef.current[targetModel] = requestId;
        setErrorMessage('');
        setMessage('');
        try {
            const base = apiBase || await getApiBase();
            setApiBase(base);
            if (!isPending() || !isCurrentPullRequest(targetModel, requestId)) return;
            const response = await fetchWithTimeout(`${base}/api/models/ollama/pull/stop`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: targetModel }),
            });
            if (!response.ok) {
                throw new Error(await readApiErrorMessage(response, '요약 모델 받기를 중지하지 못했습니다. 다시 시도해 주세요.'));
            }
            const status = await response.json() as OllamaPullStatus;
            if (!isPending() || !isCurrentPullRequest(targetModel, requestId)) return;
            const nextId = requestId + 1;
            pullRequestIdsRef.current[targetModel] = nextId;
            updateOllamaPullStatus(status);
            if (status.active) {
                void pollOllamaPullStatus(base, targetModel, nextId).catch(error => {
                    if (!isCurrentPullRequest(targetModel, nextId)) return;
                    setErrorMessage(error instanceof Error ? error.message : '모델 받기 상태를 확인하지 못했습니다.');
                });
            }
        } catch {
            if (!isPending() || !isCurrentPullRequest(targetModel, requestId)) return;
            setErrorMessage('중지하지 못했습니다. 다시 눌러 주세요.');
        }
    }, [apiBase, isCurrentPullRequest, pollOllamaPullStatus, updateOllamaPullStatus]);

    const handleDeleteOllamaModel = useCallback(async (modelName: string, deleteFiles = false, replacementModel = '') => {
        const targetModel = normalizeSummaryModelName(modelName);
        if (!targetModel) return;
        const replacement = normalizeSummaryModelName(replacementModel);

        setErrorMessage('');
        setMessage('');
        setOllamaInstallPrompted(false);
        setOllamaInstallNoticeMessage('');
        const finishUpdateActivity = beginSettingsUpdateActivity();
        setDeletingOllamaModels(previous => ({ ...previous, [targetModel]: true }));
        try {
            const base = apiBase || await getApiBase();
            setApiBase(base);
            const params = new URLSearchParams({ model: targetModel });
            if (deleteFiles) params.set('delete_files', 'true');
            if (replacement) params.set('replacement_model', replacement);
            const response = await fetchWithTimeout(`${base}/api/models/ollama/model?${params.toString()}`, {
                method: 'DELETE',
            });
            if (!response.ok) {
                throw new Error(await readApiErrorMessage(response, '요약 모델을 삭제하지 못했습니다. 사용 중인지 확인한 뒤 다시 시도해 주세요.'));
            }
            const payload = await response.json() as { message?: string; replacement_model?: string };
            if (payload.replacement_model) notifyAnalysisSettingsUpdated();
            let nextSettings: SettingsPayload | null = null;
            try {
                const settingsResponse = await fetchWithTimeout(`${base}/api/settings`);
                if (settingsResponse.ok) nextSettings = await settingsResponse.json() as SettingsPayload;
            } catch {
                // DELETE already succeeded; a failed optional refresh must not leave
                // the removed model on screen or report the deletion as failed.
            }
            if (!mountedRef.current) return;
            // A delete owns only this model's membership. Old GET responses must not
            // replace a newer choice, registration, or another completed deletion.
            const remainingTarget = nextSettings?.summary?.user_models?.find(option => normalizeSummaryModelName(option.model) === targetModel);
            setSettings(current => {
                if (!current) return current;
                const userModels = (current.summary?.user_models || []).filter(option => normalizeSummaryModelName(option.model) !== targetModel);
                if (remainingTarget) userModels.push(remainingTarget);
                const useReplacement = Boolean(payload.replacement_model) && normalizeSummaryModelName(current.summary?.model) === targetModel;
                return { ...current, summary: { ...current.summary, user_models: userModels,
                    ...(useReplacement ? { provider: 'ollama', model: payload.replacement_model } : {}) } };
            });
            if (payload.replacement_model) setSummaryModelInput(current => normalizeSummaryModelName(current) === targetModel ? normalizeSummaryModelName(payload.replacement_model) : current);
            await loadModelsStatus({ surfaceErrors: false });
            setMessage(payload.message || (deleteFiles ? `${targetModel} 모델을 삭제했습니다.` : `${targetModel} 모델을 목록에서 제거했습니다.`));
        } catch (error) {
            setErrorMessage(error instanceof Error ? error.message : '모델 목록 변경 중 오류가 발생했습니다.');
        } finally {
            finishUpdateActivity();
            setDeletingOllamaModels(previous => ({ ...previous, [targetModel]: false }));
            window.requestAnimationFrame(() => {
                // A confirmed removal can unmount the focused row. Keep focus in
                // Settings without taking it from another control used meanwhile.
                if (mountedRef.current && document.activeElement === document.body && dialogRef.current?.isConnected) {
                    (summaryModelSearchRef.current ?? closeButtonRef.current)?.focus({ preventScroll: true });
                }
            });
        }
    }, [apiBase, loadModelsStatus]);

    const openModelDeleteConfirmation = (modelName: string, deleteFiles: boolean) => {
        if (backupBusy) return;
        const model = normalizeSummaryModelName(modelName);
        if (!model || modelDeleteConfirmationRef.current) return;
        const confirmation = { model, deleteFiles };
        modelDeleteConfirmationRef.current = confirmation;
        setOpenSummaryModelMenu('');
        setMessage('');
        setModelDeleteConfirmation(confirmation);
    };

    const finishModelDeleteConfirmation = useCallback((confirmed: boolean) => {
        const confirmation = modelDeleteConfirmationRef.current;
        if (!confirmation) return;
        // Consume the request synchronously. Only this explicit confirmation path
        // may call DELETE; cancellation and unmount never create a request.
        modelDeleteConfirmationRef.current = null;
        setModelDeleteConfirmation(null);
        setModelDeleteReturnModel(confirmation.model);
        if (confirmed) void handleDeleteOllamaModel(confirmation.model, confirmation.deleteFiles);
    }, [handleDeleteOllamaModel]);

    useEffect(() => {
        if (modelDeleteConfirmation) modelDeleteCancelRef.current?.focus({ preventScroll: true });
    }, [modelDeleteConfirmation]);

    useEffect(() => {
        if (modelDeleteConfirmation || !modelDeleteReturnModel) return;
        const frame = window.requestAnimationFrame(() => {
            const active = document.activeElement;
            if (active === document.body || active === dialogRef.current || active === closeButtonRef.current) {
                const row = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('[data-model-name]') ?? [])
                    .find(element => element.dataset.modelName === modelDeleteReturnModel);
                const target = row?.querySelector<HTMLElement>('button[aria-haspopup="menu"]:not(:disabled)')
                    ?? row ?? summaryModelSearchRef.current ?? closeButtonRef.current;
                target?.focus();
            }
            setModelDeleteReturnModel('');
        });
        return () => window.cancelAnimationFrame(frame);
    }, [modelDeleteConfirmation, modelDeleteReturnModel]);

    // A restart can start a new load while an earlier one is still waiting; only the newest may update the form.
    const settingsLoadSeqRef = useRef(0);
    // Failed automatic retries so far; each one waits longer before the next.
    const [settingsRetryRound, setSettingsRetryRound] = useState(0);
    // The warning popup the user closed; rows keep their one-line failure state and retries continue.
    const [dismissedWarning, setDismissedWarning] = useState('');
    // A quiet load is an automatic retry: the rows keep their failure state instead of flipping back to 불러오는 중.
    const loadSettings = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}): Promise<boolean> => {
        const loadSeq = settingsLoadSeqRef.current + 1;
        settingsLoadSeqRef.current = loadSeq;
        const superseded = () => !mountedRef.current || loadSeq !== settingsLoadSeqRef.current;
        if (!quiet) setIsLoading(true);
        setMessage('');
        setOllamaInstallPrompted(false);
        setOllamaInstallNoticeMessage('');
        try {
            const base = await getApiBase();
            if (superseded()) return false;
            await waitForSettingsSaves(base);
            if (superseded()) return false;
            setApiBase(base);
            const settingsResponse = await fetchWithTimeout(`${base}/api/settings`);

            if (!settingsResponse.ok) {
                throw new Error(`settings=${settingsResponse.status}`);
            }

            const nextSettings = await settingsResponse.json() as SettingsPayload;
            if (superseded()) return false;
            setSettings(nextSettings);
            setSettingsRetryRound(0);
            setErrorMessage(previous => previous.includes('설정을 불러오') ? '' : previous);
            const saved = readGeneralSettings(nextSettings);
            const changes = changedGeneralSettings(saved, failedGeneralChanges.get(base) ?? {});
            if (changes.normalizeAudio && blocksNormalization(nextSettings)) {
                delete changes.normalizeAudio;
                setErrorMessage(normalizationBlockedMessage);
            }
            const values = { ...saved, ...changes };
            if (!values.preserveExtractedAudio) values.autoSaveAudioCopy = false;
            const pending = changedGeneralSettings(saved, values);
            const needsRetry = Object.keys(pending).length > 0;
            if (needsRetry) failedGeneralChanges.set(base, pending);
            else failedGeneralChanges.delete(base);
            failedGeneralKeyRef.current = needsRetry ? generalSettingsKey(values) : '';
            normalizationTouchedRef.current = pending.normalizeAudio !== undefined;
            setFailedChanges(needsRetry ? pending : null);
            savedGeneralRef.current = saved;
            applyGeneralSettingsToForm(values);
            setSummaryModelInput(normalizeSummaryModelName(nextSettings.summary?.model));
            const nextModels = await loadModelsStatus();
            return Boolean(nextModels);
        } catch {
            if (superseded()) return false;
            setSettings(null);
            setModels(null);
            setModelStatusErrorMessage('');
            setErrorMessage(getSettingsFailureMessage());
            setSettingsRetryRound(round => round + 1);
            return false;
        } finally {
            if (!superseded()) setIsLoading(false);
        }
    }, [applyGeneralSettingsToForm, generalSettingsKey, loadModelsStatus]);

    useEffect(() => {
        setDownloadFormat(getDownloadFormatPreference());
        void loadSettings();
    }, [loadSettings]);

    useEffect(() => {
        if (settings || isLoading || isRestartingBackend || settingsRetryRound === 0 || !errorMessage.includes('잠시 후 자동으로 다시 확인합니다')) return;
        const delay = Math.min(SETTINGS_RETRY_MAX_MS, SETTINGS_RETRY_BASE_MS * 2 ** (settingsRetryRound - 1));
        const retry = () => { void loadSettings({ quiet: true }); };
        // A hidden window waits for the user to come back instead of polling a stopped engine.
        const retryWhenVisible = () => {
            if (document.visibilityState === 'hidden') return;
            document.removeEventListener('visibilitychange', retryWhenVisible);
            retry();
        };
        const timeoutId = window.setTimeout(() => {
            if (document.visibilityState === 'hidden') document.addEventListener('visibilitychange', retryWhenVisible);
            else retry();
        }, delay);
        return () => {
            window.clearTimeout(timeoutId);
            document.removeEventListener('visibilitychange', retryWhenVisible);
        };
    }, [errorMessage, isLoading, isRestartingBackend, loadSettings, settings, settingsRetryRound]);

    useEffect(() => {
        if (!apiBase || analysisModels.length === 0) return;
        analysisModels.forEach(model => {
            if (!model.downloadable || model.installed || modelDownloads[model.key]?.active) return;
            const observedRequestId = modelDownloadRequestIdsRef.current[model.key];
            const start = pendingSpeechStarts.get(pullStartKey(apiBase, model.key));
            const restore = async () => {
                if (start) {
                    await start.catch(() => undefined);
                    if (!mountedRef.current) return;
                }
                const response = await getModelDownloadStatus(model.key);
                if (!response.ok) return;
                const status = await response.json() as ModelDownloadStatus;
                if (!mountedRef.current || modelDownloadRequestIdsRef.current[model.key] !== observedRequestId) return;
                if (!status.active) {
                    if (status.status === 'failed' || status.status === 'cancelled') {
                        setModelDownloads(previous => (previous[model.key] ? previous : { ...previous, [model.key]: status }));
                    }
                    return;
                }
                const requestId = (modelDownloadRequestIdsRef.current[model.key] || 0) + 1;
                modelDownloadRequestIdsRef.current[model.key] = requestId;
                updateModelDownloadStatus(status);
                setMessage('');
                void pollModelDownloadStatus(apiBase, model.key, requestId).catch(error => {
                    if (!isCurrentModelDownloadRequest(model.key, requestId)) return;
                    setMessage('');
                    setErrorMessage(error instanceof Error ? error.message : '모델 받기 상태를 확인하지 못했습니다.');
                });
            };
            void (start ? runModelAction(`speech:start:${model.key}`, restore) : restore()).catch(() => {
                // Status refresh is best-effort; the normal model status refresh still runs.
            });
        });
    }, [
        analysisModels,
        apiBase,
        isCurrentModelDownloadRequest,
        modelDownloads,
        pollModelDownloadStatus,
        runModelAction,
        updateModelDownloadStatus,
    ]);

    useEffect(() => {
        if (!apiBase || !engineAnswered) return;
        const observedRequest = ollamaRuntimeRequestIdRef.current;
        let disposed = false;
        void (async () => {
            const response = await fetchWithTimeout(`${apiBase}/api/models/ollama/runtime-status`);
            if (!response.ok) return;
            const status = await response.json() as OllamaRuntimeDownloadStatus;
            if (disposed || !isCurrentOllamaRuntimeRequest(observedRequest)) return;
            updateOllamaRuntimeDownloadStatus(status);
            if (!status.active) return;
            const requestId = ollamaRuntimeRequestIdRef.current + 1;
            ollamaRuntimeRequestIdRef.current = requestId;
            setMessage('');
            beginOllamaRuntimePolling(apiBase, requestId);
        })().catch(() => {
            // Status refresh is best-effort; the normal model status refresh still runs.
        });
        return () => { disposed = true; };
    }, [
        apiBase,
        beginOllamaRuntimePolling,
        engineAnswered,
        isCurrentOllamaRuntimeRequest,
        ollamaRuntimeDownload?.active,
        updateOllamaRuntimeDownloadStatus,
    ]);

    useEffect(() => {
        // Before the engine answers, a failed check would still mark the model as restored and never be retried.
        if (!apiBase || !engineAnswered) return;
        const candidateModels = Array.from(new Set([
            normalizeSummaryModelName(settings?.summary?.model),
            ...summaryModelOptions.map(option => normalizeSummaryModelName(option.model)),
        ].filter(Boolean)));
        candidateModels.forEach(modelName => {
            if (!isOllamaSummaryModel(modelName) || ollamaPulls[modelName]?.active || restoredOllamaPullsRef.current[modelName]) return;
            restoredOllamaPullsRef.current[modelName] = Date.now();
            const observedRequestId = pullRequestIdsRef.current[modelName];
            const start = pendingPullStarts.get(pullStartKey(apiBase, modelName));
            void (async () => {
                if (start) {
                    setStartingPulls(current => current.includes(modelName) ? current : [...current, modelName]);
                    // A lost response can still mean the engine started the job.
                    await start.catch(() => undefined);
                    if (!mountedRef.current) return;
                }
                const response = await fetchWithTimeout(`${apiBase}/api/models/ollama/pull-status?model=${encodeURIComponent(modelName)}`);
                if (!response.ok) return;
                const status = await response.json() as OllamaPullStatus;
                if (!mountedRef.current || pullRequestIdsRef.current[modelName] !== observedRequestId) return;
                if (!status.active) {
                    // Same for a summary model. Old runtime failures (needs an update, Ollama missing) stay out: the runtime status
                    // reports those itself and they may be fixed by now.
                    if ((status.status === 'cancelled' && status.can_resume)
                        || (status.status === 'failed' && status.error_code !== 'runtime_update_required' && !isOllamaMissingPullStatus(status))) {
                        setOllamaPulls(previous => (previous[modelName] ? previous : { ...previous, [modelName]: status }));
                    }
                    return;
                }
                const requestId = (pullRequestIdsRef.current[modelName] || 0) + 1;
                pullRequestIdsRef.current[modelName] = requestId;
                updateOllamaPullStatus(status);
                setMessage('');
                void pollOllamaPullStatus(apiBase, modelName, requestId).catch(error => {
                    if (!isCurrentPullRequest(modelName, requestId)) return;
                    setMessage('');
                    setErrorMessage(error instanceof Error ? error.message : '모델 받기 상태를 확인하지 못했습니다.');
                });
            })().catch(() => {
                // Status refresh is best-effort; the normal model status refresh still runs.
            }).finally(() => {
                if (start && mountedRef.current) setStartingPulls(current => current.filter(model => model !== modelName));
            });
        });
    }, [
        apiBase,
        engineAnswered,
        isCurrentPullRequest,
        ollamaPulls,
        pollOllamaPullStatus,
        settings?.summary?.model,
        summaryModelOptions,
        updateOllamaPullStatus,
    ]);

    useEffect(() => {
        if (isRestartingBackend || !modelStatusErrorMessage || !apiBase || !isModelStatusCheckFailure(modelStatusErrorMessage)) return;
        const delay = Math.min(SETTINGS_RETRY_MAX_MS, SETTINGS_RETRY_BASE_MS * 2 ** Math.max(0, modelStatusRetryRound - 1));
        const timeoutId = window.setTimeout(() => {
            void loadModelsStatus({ surfaceErrors: false });
        }, delay);
        return () => window.clearTimeout(timeoutId);
    }, [apiBase, isRestartingBackend, loadModelsStatus, modelStatusErrorMessage, modelStatusRetryRound]);

    useEffect(() => {
        if (!message) return;
        const timeoutId = window.setTimeout(() => {
            if (mountedRef.current) setMessage('');
        }, SETTINGS_NOTICE_AUTO_DISMISS_MS);
        return () => window.clearTimeout(timeoutId);
    }, [message]);

    useEffect(() => {
        if (!ollamaInstallPrompted) return;
        const timeoutId = window.setTimeout(() => {
            if (!mountedRef.current) return;
            setOllamaInstallPrompted(false);
            setOllamaInstallNoticeMessage('');
        }, SETTINGS_NOTICE_AUTO_DISMISS_MS);
        return () => window.clearTimeout(timeoutId);
    }, [ollamaInstallPrompted]);

    useEffect(() => {
        if (!normalizationOffNotice) return;
        const timeout = window.setTimeout(() => {
            const returnFocus = normalizationNoticeRef.current?.contains(document.activeElement);
            setNormalizationOffNotice(false);
            if (returnFocus) normalizationSwitchRef.current?.focus({ preventScroll: true });
        }, SETTINGS_NOTICE_AUTO_DISMISS_MS);
        return () => window.clearTimeout(timeout);
    }, [normalizationOffNotice]);

    useLayoutEffect(() => {
        if (!normalizationOffNotice) return;
        const trigger = normalizationSwitchRef.current;
        const notice = normalizationNoticeRef.current;
        const dialog = dialogRef.current;
        const content = trigger?.closest('.settings-content');
        if (!trigger || !notice || !dialog || !content) {
            setNormalizationOffNotice(false);
            return;
        }
        const target = trigger.getBoundingClientRect();
        const viewport = content.getBoundingClientRect();
        if (target.top < viewport.top || target.bottom > viewport.bottom) {
            setNormalizationOffNotice(false);
            return;
        }
        const origin = dialog.getBoundingClientRect();
        const originLeft = origin.left + dialog.clientLeft;
        const originTop = origin.top + dialog.clientTop;
        const width = notice.offsetWidth;
        const height = notice.offsetHeight;
        const minTop = viewport.top - originTop + 8;
        const maxTop = viewport.bottom - originTop - height - 8;
        const above = target.top - originTop - height - 8;
        const below = target.bottom - originTop + 8;
        setNormalizationNoticePosition({
            left: Math.max(12, Math.min(target.right - originLeft - width, dialog.clientWidth - width - 12)),
            top: Math.max(minTop, Math.min(below <= maxTop ? below : above, maxTop)),
        });
        const dismiss = () => setNormalizationOffNotice(false);
        const outside = (event: Event) => {
            if (event.target instanceof Node && event.target !== trigger && !notice.contains(event.target)) dismiss();
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            dismiss();
            trigger.focus({ preventScroll: true });
        };
        window.addEventListener('scroll', dismiss, true);
        window.addEventListener('resize', dismiss);
        window.addEventListener('pointerdown', outside, true);
        window.addEventListener('focusin', outside, true);
        window.addEventListener('keydown', escape, true);
        return () => {
            window.removeEventListener('scroll', dismiss, true);
            window.removeEventListener('resize', dismiss);
            window.removeEventListener('pointerdown', outside, true);
            window.removeEventListener('focusin', outside, true);
            window.removeEventListener('keydown', escape, true);
        };
    }, [normalizationOffNotice, errorMessage, modelDownloads, models, isRestartingBackend]);

    useEffect(() => {
        if (!openSummaryModelMenu) return;
        const focusFrame = window.requestAnimationFrame(() => {
            const menuId = summaryModelMenuTriggerRef.current?.getAttribute('aria-controls');
            const menu = menuId ? document.getElementById(menuId) : null;
            if (!menu) return;
            const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
            const item = summaryModelMenuFocusEdgeRef.current === 'last' ? items.at(-1) : items[0];
            (item ?? menu).focus();
        });
        const closeMenu = () => { setOpenSummaryModelMenu(''); summaryModelMenuTriggerRef.current?.focus({ preventScroll: true }); };
        window.addEventListener('scroll', closeMenu, true);
        window.addEventListener('resize', closeMenu);
        const handlePointerDown = (event: MouseEvent) => {
            const target = event.target as Element | null;
            if (!target?.closest('[data-summary-model-menu-root]')) {
                setOpenSummaryModelMenu('');
            }
        };
        window.addEventListener('mousedown', handlePointerDown);
        return () => {
            window.cancelAnimationFrame(focusFrame);
            window.removeEventListener('mousedown', handlePointerDown);
            window.removeEventListener('scroll', closeMenu, true);
            window.removeEventListener('resize', closeMenu);
        };
    }, [openSummaryModelMenu]);

    const handleSummaryModelMenuToggle = (event: React.MouseEvent<HTMLButtonElement>, menuKey: string) => {
        summaryModelMenuTriggerRef.current = event.currentTarget;
        const bounds = event.currentTarget.getBoundingClientRect();
        setMenuPosition({ left: Math.max(8, Math.min(bounds.right - 208, window.innerWidth - 216)), top: bounds.bottom + 92 > window.innerHeight - 8 ? Math.max(8, bounds.top - 92) : bounds.bottom + 4 });
        summaryModelMenuFocusEdgeRef.current = 'first';
        setOpenSummaryModelMenu(previous => previous === menuKey ? '' : menuKey);
    };

    const handleSummaryModelMenuTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, menuKey: string) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        summaryModelMenuTriggerRef.current = event.currentTarget;
        const bounds = event.currentTarget.getBoundingClientRect();
        setMenuPosition({ left: Math.max(8, Math.min(bounds.right - 208, window.innerWidth - 216)), top: bounds.bottom + 92 > window.innerHeight - 8 ? Math.max(8, bounds.top - 92) : bounds.bottom + 4 });
        summaryModelMenuFocusEdgeRef.current = event.key === 'ArrowUp' ? 'last' : 'first';
        setOpenSummaryModelMenu(menuKey);
    };

    const handleSummaryModelMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        const menu = event.currentTarget;
        const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            const currentIndex = items.findIndex(item => item === document.activeElement);
            const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                : event.key === 'ArrowUp' ? (currentIndex <= 0 ? items.length - 1 : currentIndex - 1)
                    : (currentIndex + 1) % items.length;
            items[index]?.focus();
        } else if (event.key === 'Escape' || event.key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            const trigger = summaryModelMenuTriggerRef.current;
            const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(
                'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ) ?? []).filter(element => !menu.contains(element) && element.tabIndex >= 0
                && element.getAttribute('aria-hidden') !== 'true' && element.getClientRects().length > 0);
            const triggerIndex = controls.findIndex(element => element === trigger);
            const nextControl = event.key === 'Tab' && !event.shiftKey
                ? controls[triggerIndex + 1] ?? controls[0] : trigger;
            setOpenSummaryModelMenu('');
            nextControl?.focus();
        }
    };

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (recovering) return;
            if (event.key === 'Tab') {
                const dialog = dialogRef.current;
                if (!dialog) return;
                const scope = dialog.querySelector('.settings-search-results') ?? dialog;
                const focusableElements = Array.from(scope.querySelectorAll<HTMLElement>(
                    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
                )).filter(element => (
                    element.getAttribute('aria-hidden') !== 'true'
                    && element.tabIndex >= 0
                    && element.getClientRects().length > 0
                ));
                if (focusableElements.length === 0) {
                    event.preventDefault();
                    dialog.focus();
                    return;
                }
                const firstElement = focusableElements[0];
                const lastElement = focusableElements[focusableElements.length - 1];
                const activeElement = document.activeElement;
                if (event.shiftKey && (activeElement === firstElement || !dialog.contains(activeElement))) {
                    event.preventDefault();
                    lastElement.focus();
                } else if (!event.shiftKey && (activeElement === lastElement || !dialog.contains(activeElement))) {
                    event.preventDefault();
                    firstElement.focus();
                }
                return;
            }

            if (event.key !== 'Escape' || event.defaultPrevented) return;
            if (modelDeleteConfirmationRef.current) {
                event.preventDefault();
                finishModelDeleteConfirmation(false);
                return;
            }
            if (supportContactVisible) {
                closeSupportContact();
                return;
            }
            if (openSummaryModelMenu) {
                setOpenSummaryModelMenu('');
                summaryModelMenuTriggerRef.current?.focus();
                return;
            }
            if (searchView) {
                customSearchRequestRef.current += 1;
                setModelSearchPhase('idle');
                setSearchView(false);
                return;
            }
            if (summaryOpen) {
                setSummaryOpen(false);
                summaryTrigger.current?.focus();
                return;
            }
            if (!backupBusy) onClose();
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [backupBusy, recovering, closeSupportContact, finishModelDeleteConfirmation, onClose, openSummaryModelMenu, searchView, summaryOpen, supportContactVisible]);

    useEffect(() => {
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => { document.body.style.overflow = previousOverflow; };
    }, []);

    const saveGeneralSettings = useCallback(async () => {
        if (!settings) {
            setErrorMessage('설정을 아직 불러오지 못했습니다. 잠시 후 다시 저장해 주세요.');
            return;
        }

        const requestValues = {
            diarizationDuringAnalysis,
            sttDevice,
            normalizeAudio,
            preserveExtractedAudio,
            autoSaveHwpxCopy,
            autoSaveAudioCopy: preserveExtractedAudio ? autoSaveAudioCopy : false,
        };
        const requestKey = generalSettingsKey(requestValues);
        const noticeGeneration = normalizationNoticeGenerationRef.current;
        const { previousSave, queuedSave, finishQueuedSave } = queueSettingsSave(apiBase);
        generalSaveQueueRef.current = queuedSave;
        pendingGeneralKeyRef.current = requestKey;
        // A close-time flush must follow the earlier write, including when the
        // user returned to the previously saved value while that write was pending.
        await previousSave;
        const changes = changedGeneralSettings(savedGeneralRef.current ?? readGeneralSettings(settings), requestValues);
        // An earlier write may have reached the engine even if its reply failed.
        // A queued edit owns the final value of those fields as well.
        const fieldsToWrite = Object.keys({ ...failedGeneralChanges.get(apiBase), ...changes }) as (keyof GeneralSettings)[];
        const requestedChanges: Partial<GeneralSettings> = Object.fromEntries(fieldsToWrite.map(key => [key, requestValues[key]]));
        if (!normalizationTouchedRef.current) delete requestedChanges.normalizeAudio;

        const finishUpdateActivity = beginSettingsUpdateActivity();
        setIsSaving(true);
        setSaveState('saving');
        setErrorMessage('');
        setMessage('');
        setOllamaInstallPrompted(false);
        setOllamaInstallNoticeMessage('');
        try {
            const base = apiBase || await getApiBase();
            const response = await fetchWithTimeout(`${base}/api/settings`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(generalSettingsPatch(requestedChanges)),
            });

            if (!response.ok) {
                throw new Error(await readApiErrorMessage(response, '설정을 저장하지 못했습니다. 다시 시도해 주세요.'));
            }

            const nextSettings = await response.json() as SettingsPayload;
            setSettings(current => current ? { ...nextSettings, summary: current.summary } : nextSettings);
            if (mountedRef.current && !requestValues.normalizeAudio
                && (nextSettings.preprocessing?.enabled === false || !nextSettings.preprocessing?.normalize_audio)
                && noticeGeneration > normalizationNoticeShownRef.current
                && noticeGeneration === normalizationNoticeGenerationRef.current
                && currentGeneralKeyRef.current === requestKey) {
                normalizationNoticeShownRef.current = noticeGeneration;
                setNormalizationOffNotice(true);
            }
            notifyAnalysisSettingsUpdated();
            await loadModelsStatus({ surfaceErrors: false });
            if (currentGeneralKeyRef.current === requestKey) {
                applyGeneralSettingsToForm(readGeneralSettings(nextSettings));
            }
            savedGeneralRef.current = readGeneralSettings(nextSettings);
            failedGeneralKeyRef.current = '';
            failedGeneralChanges.delete(apiBase);
            setFailedChanges(null);
            setSaveState('saved');
        } catch {
            failedGeneralKeyRef.current = requestKey;
            failedGeneralChanges.set(apiBase, requestedChanges);
            setFailedChanges(requestedChanges);
            setSaveState('idle');
        } finally {
            finishUpdateActivity();
            if (generalSaveQueueRef.current === queuedSave) {
                generalSaveQueueRef.current = null;
                pendingGeneralKeyRef.current = '';
                setIsSaving(false);
            }
            finishQueuedSave();
        }
    }, [
        apiBase,
        applyGeneralSettingsToForm,
        autoSaveAudioCopy,
        autoSaveHwpxCopy,
        diarizationDuringAnalysis,
        generalSettingsKey,
        loadModelsStatus,
        preserveExtractedAudio,
        settings,
        sttDevice,
        normalizeAudio,
    ]);

    const handleSaveSummaryModel = useCallback(async (modelOverride?: string) => {
        const focusOrigin = document.activeElement;
        if (!settings) {
            setErrorMessage('설정을 아직 불러오지 못했습니다. 잠시 후 다시 저장해 주세요.');
            return;
        }

        const finishUpdateActivity = beginSettingsUpdateActivity();
        setIsSaving(true);
        setSaveState('saving');
        setErrorMessage('');
        setMessage('');
        setOllamaInstallPrompted(false);
        setOllamaInstallNoticeMessage('');
        try {
            const summaryModel = normalizeSummaryModelName(modelOverride ?? summaryModelInput);
            if (!summaryModel) {
                throw new Error('요약 모델명을 입력하거나 권장 모델을 선택해 주세요.');
            }
            const base = apiBase || await getApiBase();
            const { previousSave, finishQueuedSave } = queueSettingsSave(base);
            let response: Response;
            try {
                await previousSave;
                response = await fetchWithTimeout(`${base}/api/settings`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ summary: { provider: 'ollama', model: summaryModel } }),
                });
            } finally {
                // A reopen needs the committed choice, but should not wait for the slower inventory check.
                finishQueuedSave();
            }

            if (!response.ok) {
                throw new Error(await readApiErrorMessage(response, '사용할 요약 모델을 저장하지 못했습니다. 다시 시도해 주세요.'));
            }

            const nextSettings = await response.json() as SettingsPayload;
            // Selecting a model owns the choice, not a catalog registration that completed meanwhile.
            setSettings(current => current ? { ...current, summary: { ...current.summary,
                provider: nextSettings.summary?.provider, model: nextSettings.summary?.model } } : current);
            setSummaryModelInput(normalizeSummaryModelName(nextSettings.summary?.model));
            notifyAnalysisSettingsUpdated();
            if (!mountedRef.current) return;
            const active = document.activeElement;
            if (!dialogRef.current?.querySelector('.settings-search-results')
                && (active === document.body || active === focusOrigin || active === dialogRef.current)) {
                if (summaryTrigger.current?.getAttribute('aria-expanded') === 'true') {
                    setSummaryOpen(false);
                    summaryTrigger.current.focus({ preventScroll: true });
                }
            }
            setSaveState('saved');
            await loadModelsStatus({ surfaceErrors: false });
        } catch (error) {
            setSummaryModelInput(normalizeSummaryModelName(settings.summary?.model));
            setErrorMessage(error instanceof Error ? error.message : '요약 모델 저장 중 오류가 발생했습니다.');
            setSaveState('idle');
        } finally {
            finishUpdateActivity();
            setIsSaving(false);
        }
    }, [apiBase, loadModelsStatus, settings, summaryModelInput]);

    useEffect(() => {
        const nextKey = generalSettingsKey({
            diarizationDuringAnalysis,
            sttDevice,
            normalizeAudio,
            preserveExtractedAudio,
            autoSaveHwpxCopy,
            autoSaveAudioCopy: preserveExtractedAudio ? autoSaveAudioCopy : false,
        });
        currentGeneralKeyRef.current = nextKey;
        if (!settings || isLoading || isSaving || isRestartingBackend) return;
        if (nextKey === failedGeneralKeyRef.current) return;
        // Returning to the last confirmed values still needs a write if the failed reply hid a committed edit.
        if (!failedGeneralKeyRef.current && nextKey === generalSettingsKey(savedGeneralRef.current)) return;
        const timeoutId = window.setTimeout(() => {
            void saveGeneralSettings();
        }, 600);
        return () => window.clearTimeout(timeoutId);
    }, [
        autoSaveAudioCopy,
        autoSaveHwpxCopy,
        diarizationDuringAnalysis,
        generalSettingsKey,
        isLoading,
        isRestartingBackend,
        isSaving,
        preserveExtractedAudio,
        saveGeneralSettings,
        settings,
        sttDevice,
        normalizeAudio,
    ]);

    // Closing within the save delay (or while an earlier save is in flight) must not drop the change:
    // send the latest values on unmount. Only after settings loaded, so StrictMode's trial unmount stays quiet.
    const saveGeneralSettingsRef = useRef(saveGeneralSettings);
    useEffect(() => {
        saveGeneralSettingsRef.current = saveGeneralSettings;
    }, [saveGeneralSettings]);
    const generalSettingsLoadedRef = useRef(false);
    useEffect(() => {
        generalSettingsLoadedRef.current = Boolean(settings);
    }, [settings]);
    useEffect(() => () => {
        if (generalSettingsLoadedRef.current && currentGeneralKeyRef.current !== failedGeneralKeyRef.current && (pendingGeneralKeyRef.current
            ? currentGeneralKeyRef.current !== pendingGeneralKeyRef.current
            : failedGeneralKeyRef.current || currentGeneralKeyRef.current !== generalSettingsKey(savedGeneralRef.current))) {
            void saveGeneralSettingsRef.current();
        }
    }, [generalSettingsKey]);

    const handleDownloadFormatChange = (nextFormat: DownloadFormat) => {
        setDownloadFormat(nextFormat);
        try {
            setDownloadFormatPreference(nextFormat);
        } catch {
            setErrorMessage('다운로드 형식을 저장하지 못했습니다. 브라우저 저장 공간을 확인해 주세요.');
            return;
        }
        // Keep an engine save's 저장 중 visible until it finishes.
        if (!isSaving) setSaveState('saved');
    };

    const handleRestartBackend = async () => {
        if (analysisActive) {
            setErrorMessage('진행 중인 분석이 끝난 뒤 재시작할 수 있습니다.');
            return;
        }

        restartFocusPendingRef.current = document.activeElement === restartButtonRef.current;
        const finishUpdateActivity = beginSettingsUpdateActivity();
        setIsRestartingBackend(true);
        try {
            // Lock the controls while flushing edits so a restart cannot overwrite a newer change.
            if (settings && (failedGeneralKeyRef.current || currentGeneralKeyRef.current !== generalSettingsKey(savedGeneralRef.current))) {
                await saveGeneralSettings();
            }
            settingsLoadSeqRef.current += 1;
            modelStatusRequestIdRef.current += 1;
            setModelStatusErrorMessage('');
            setErrorMessage('');
            setMessage('');
            setOllamaInstallPrompted(false);
            setOllamaInstallNoticeMessage('');
            const base = await restartDesktopBackend();
            setApiBase(base);
            onEngineRestarted();
            const ready = await loadSettings();
            setMessage(
                ready
                    ? '분석 기능을 다시 시작했습니다.'
                    : '재시작했습니다. 모델 상태는 잠시 후 자동으로 다시 확인합니다.',
            );
        } catch {
            // The restart invalidated the load in flight, so read settings again: a slow engine may be up by now,
            // and if it is not, the settings failure message keeps the automatic retry going.
            onModelStatusRead?.(null);
            const recovered = await loadSettings();
            if (recovered) {
                if (!onModelStatusRead) onEngineRestarted();
                setMessage('재시작은 확인하지 못했지만 분석 기능에 다시 연결했습니다.');
            }
        } finally {
            finishUpdateActivity();
            setIsRestartingBackend(false);
        }
    };

    // Not gated on isLoading: when the engine does not answer, each load waits up to 20s before the 5s retry,
    // and 재시작 is exactly what the user needs then.
    const canRestartBackend = isTauriRuntime() && !analysisActive && !isSaving && !isRestartingBackend;
    useEffect(() => {
        // The restart's own background-task signal can keep 재시작 disabled a render after the restart ends,
        // and focus() on a disabled button is ignored, so return focus once the button is usable again.
        if (!restartFocusPendingRef.current || isRestartingBackend) return undefined;
        if (!canRestartBackend) {
            // Something else (such as an analysis that started meanwhile) keeps it disabled: give up rather than
            // move focus minutes later.
            const timeoutId = window.setTimeout(() => { restartFocusPendingRef.current = false; }, 2000);
            return () => window.clearTimeout(timeoutId);
        }
        restartFocusPendingRef.current = false;
        const active = document.activeElement;
        if (!active || active === document.body) restartButtonRef.current?.focus();
        return undefined;
    }, [canRestartBackend, isRestartingBackend]);
    const gpuUsable = Boolean(models?.stt_device_status?.gpu_usable);
    const installedSummaryModels = new Set(
        (summaryModelStatus?.installed_models?.length
            ? summaryModelStatus.installed_models
            : summaryModelStatus?.installed_model
                ? [summaryModelStatus.installed_model]
                : summaryModelStatus?.installed && summaryModelStatus.configured_model
                    ? [summaryModelStatus.configured_model]
                    : []
        ).map(normalizeSummaryModelName),
    );
    const ollamaRuntimeStatus = ollamaRuntimeDownload || models?.ollama_runtime_status || null;
    const ollamaConnection = models?.ollama_connection || null;
    const ollamaRuntimeAvailable = Boolean(ollamaRuntimeStatus?.available);
    const ollamaRuntimeActive = Boolean(ollamaRuntimeStatus?.active);
    const ollamaRuntimeNeedsUpdate = Boolean(ollamaRuntimeStatus?.update_required
        || Object.values(ollamaPulls).some(pull => pull.status === 'failed' && pull.error_code === 'runtime_update_required'));
    const ollamaRuntimeStopping = ollamaRuntimeStatus?.status === 'cancelling';
    const ollamaRuntimeProgressPercent = getOllamaRuntimeProgressPercent(ollamaRuntimeStatus);
    const ollamaExecutableAvailable = Boolean(
        ollamaConnection?.executable_available
        ?? summaryModelStatus?.ollama_available
        ?? ollamaRuntimeAvailable,
    );
    const ollamaUsingManagedRuntime = Boolean(ollamaConnection?.source === 'managed' || ollamaRuntimeAvailable);
    const ollamaServerReady = Boolean(
        ollamaConnection ? ollamaConnection.server_ready : installedSummaryModels.size > 0,
    );
    const ollamaCanAutoStart = Boolean(ollamaConnection?.can_auto_start || ollamaRuntimeAvailable);
    const ollamaSystemStopped = ollamaConnection?.status === 'system_stopped';
    const ollamaRuntimePreparing = ollamaConnection?.status === 'managed_starting' || models?.summary_reason === 'runtime_preparing';
    // Without a status payload nothing is known yet: never conclude a model or the summary program is missing.
    const summaryModelInventoryUnknown = !inventoryConfirmed || ollamaRuntimePreparing;
    const ollamaMissing = Boolean(models) && (ollamaConnection?.status === 'missing' || (!ollamaExecutableAvailable && !ollamaRuntimeAvailable));
    const ollamaModelActionsReady = !ollamaRuntimeActive && (!ollamaRuntimeNeedsUpdate || !ollamaUsingManagedRuntime) && Boolean(ollamaServerReady || ollamaCanAutoStart);
    const showOllamaRuntimeAction = !ollamaRuntimeNeedsUpdate && Boolean(ollamaRuntimeActive || (!ollamaUsingManagedRuntime && ollamaMissing));
    const summaryRuntimeDownloading = showOllamaRuntimeAction && ollamaRuntimeActive;
    const summaryRuntimeFailed = showOllamaRuntimeAction && !ollamaRuntimeActive && ollamaRuntimeStatus?.status === 'failed';
    const summaryRuntimeProgressKnown = Number.isFinite(ollamaRuntimeStatus?.progress_percent);
    const summaryRuntimeExtracting = ollamaRuntimeStatus?.status === 'extracting';
    useLayoutEffect(() => {
        const source = summaryRuntimeFocusSource.current;
        if (!source || source.isConnected) return;
        summaryRuntimeFocusSource.current = null;
        if (document.activeElement !== document.body) return;
        const destination = summaryRuntimeDownloading ? summaryRuntimeStop : summaryTrigger;
        destination.current?.focus({ preventScroll: true });
    }, [summaryRuntimeDownloading]);
    const configuredSummaryModel = normalizeSummaryModelName(settings?.summary?.model);
    const summaryDownloadModel = configuredSummaryModel || normalizeSummaryModelName(summaryModelStatus?.configured_model);
    const canStartRequestedSummaryDownload = isOllamaSummaryModel(summaryDownloadModel) && ollamaModelActionsReady
        && !summaryModelInventoryUnknown && !installedSummaryModels.has(summaryDownloadModel) && !ollamaPulls[summaryDownloadModel]?.active;
    useEffect(() => {
        if (!summaryDownloadRequested.current || !settings || !models || !apiBase) return;
        summaryDownloadRequested.current = false;
        if (canStartRequestedSummaryDownload) void handleDownloadOllamaModel(summaryDownloadModel);
    }, [apiBase, canStartRequestedSummaryDownload, handleDownloadOllamaModel, initialSection, models, settings, summaryDownloadModel]);
    const isSummaryOptionInstalled = (modelName?: string) => Boolean(modelName && installedSummaryModels.has(modelName));
    const showCpuChoiceHelp = sttDevice === 'cuda' && models?.stt_device_status?.gpu_usable === false;
    const modelStatusCanAutoRetry = Boolean(modelStatusErrorMessage && isModelStatusCheckFailure(modelStatusErrorMessage));
    const summaryModelOllamaHelp = ollamaRuntimePreparing ? 'AI 모델 사용을 준비하고 있습니다.'
        : summaryRuntimeFailed ? getDownloadFailureMessage(ollamaRuntimeStatus?.message)
        : ollamaMissing ? ''
        : inventoryConfirmed ? '' : summaryConnectionError || (!models ? ''
            : ollamaSystemStopped ? '작업 표시줄 오른쪽의 숨겨진 아이콘에서 Ollama를 확인하세요. 아이콘이 없으면 시작 메뉴에서 Ollama를 실행한 뒤 ‘다시 확인’을 누르세요.'
                    : ollamaCanAutoStart && !ollamaServerReady ? ''
                        : summaryModelInventoryUnknown && !ollamaMissing ? '받은 모델 목록을 확인하지 못했습니다.' : '');
    const showSummaryConnectionNotice = Boolean(models && summaryModelInventoryUnknown && !ollamaMissing && !ollamaRuntimeActive);
    const showSummaryConnectAction = showSummaryConnectionNotice && !ollamaRuntimePreparing;
    const summaryConnectActionLabel = !summaryConnectionError && ollamaCanAutoStart && !ollamaServerReady && !ollamaSystemStopped
        ? 'Ollama 실행' : '연결 다시 확인';
    useEffect(() => {
        // Preparation is already in progress: read its status without starting or downloading anything.
        if (!apiBase || !models || !ollamaRuntimePreparing || isRestartingBackend || isModelStatusCheckFailure(modelStatusErrorMessage)) return;
        const timeout = window.setTimeout(() => {
            void loadModelsStatus({ surfaceErrors: false });
        }, 5000);
        return () => window.clearTimeout(timeout);
    }, [apiBase, isRestartingBackend, loadModelsStatus, modelStatusErrorMessage, models, ollamaRuntimePreparing]);
    const ollamaInstallNotice = ollamaInstallPrompted ? ollamaInstallNoticeMessage : '';
    const errorHeading = ollamaMissing && errorMessage.includes('Ollama') ? 'Ollama 설치 필요' : '설정 확인 실패';
    const connectionRecoveryActive = !isTauriRuntime() && initialSection === 'troubleshooting';
    const connectionRecoveryOnly = connectionRecoveryActive && !settings && !models;
    const settingsReadError = !settings && errorMessage.includes('설정을 불러오') ? errorMessage : '';
    const showInlineSettingsRetry = Boolean(settingsReadError && !isTauriRuntime() && !connectionRecoveryActive);
    const settingsRetryFailed = settingsRetryRound > 1;
    // Explain a connection failure once. Unavailable controls keep their place.
    const showGlobalErrorMessage = Boolean(errorMessage && !ollamaInstallNotice && !settingsReadError);
    const modelStatusWarning = modelStatusCanAutoRetry && !isLoading
        ? `${modelStatusErrorMessage} 자동으로 다시 확인합니다. ${getEngineRecoveryStep()}` : '';
    const speechInventoryUnconfirmed = modelStatusCanAutoRetry || isCheckingModels;
    const installedSpeechChoices = speechChoices.filter(choice => analysisModels.some(model => model.installed && model.key === choice.engineKey));
    const installedSpeechModels: string[] = installedSpeechChoices.map(choice => choice.id);
    const defaultSpeechModel = getDefaultSpeechModel({
        nanoInstalled: installedSpeechModels.includes('cohere-transcribe-2.0-nano'),
        whisperInstalled: installedSpeechModels.includes('faster-whisper-large-v3'),
        fullInstalled: installedSpeechModels.includes('cohere-transcribe-2.0'),
        preferred: preferredSpeechModel,
    });
    const defaultSpeechChoice = installedSpeechChoices.find(choice => choice.id === defaultSpeechModel);
    const readySpeechModel = !speechInventoryUnconfirmed && defaultSpeechChoice
        ? analysisModels.find(model => model.installed && model.key === defaultSpeechChoice.engineKey)
        : undefined;
    const [removeKey, setRemoveKey] = useState('');
    const removeSpeechTrigger = useRef<HTMLButtonElement | null>(null);
    const removeSpeechCancel = useRef<HTMLButtonElement>(null);
    useLayoutEffect(() => {
        if (removeKey) removeSpeechCancel.current?.focus();
    }, [removeKey]);
    const cancelSpeechRemoval = () => {
        setRemoveKey('');
        removeSpeechTrigger.current?.focus();
    };
    const [removing, setRemoving] = useState(false);
    const showSpeechModelPicker = !summaryOpen && (speechModelPickerOpen ?? (
        initialSection === 'speech-model' || initialSection === 'nano-model' || installedSpeechChoices.length === 0
        || analysisModels.some(({ key, installed }) => {
            const download = modelDownloads[key];
            return download?.active || (!installed && (download?.status === 'failed' || download?.status === 'cancelled'));
        })
    ));
    useEffect(() => {
        if (!showSpeechModelPicker) return;
        const dismiss = (event: Event) => {
            if (event.target instanceof Node && !speechModelPickerRef.current?.parentElement?.contains(event.target)) {
                setSpeechModelPickerOpen(false);
                setRemoveKey('');
            }
        };
        document.addEventListener('pointerdown', dismiss);
        return () => {
            document.removeEventListener('pointerdown', dismiss);
        };
    }, [showSpeechModelPicker]);
    const removeSpeechModel = async (key: string) => {
        if (removing || key !== removeKey || !defaultSpeechChoice || key === defaultSpeechChoice.engineKey) return;
        speechModelPickerRef.current?.focus();
        const finish = beginSettingsUpdateActivity();
        setRemoving(true);
        try {
            const response = await fetchWithTimeout(`${apiBase || await getApiBase()}/api/models/speech`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json', ...await getDesktopActionHeaders() },
                body: JSON.stringify({ key, keep: defaultSpeechChoice.engineKey }),
            });
            if (!response.ok) throw new Error(await readApiErrorMessage(response, '모델을 삭제하지 못했습니다.'));
            await loadModelsStatus();
            notifyModelAvailabilityUpdated();
        } catch (error) {
            setErrorMessage(error instanceof Error ? error.message : '모델을 삭제하지 못했습니다.');
        } finally {
            setRemoveKey('');
            setRemoving(false);
            finish();
        }
    };
    const closeSpeechModelPicker = () => {
        setSpeechModelPickerOpen(false);
        setRemoveKey('');
        speechModelPickerRef.current?.focus();
    };
    const selectDefaultSpeechModel = (value: string) => {
        const selected = installedSpeechChoices.find(choice => choice.id === value);
        if (!selected || removing) return;
        try {
            saveSpeechModelPreference(selected.id);
            closeSpeechModelPicker();
        } catch {
            setErrorMessage('음성 인식 모델 선택을 저장하지 못했습니다. 다시 시도해 주세요.');
        }
    };
    // The troubleshooting page already explains these failures inline.
    const warningText = connectionRecoveryActive || showInlineSettingsRetry ? '' : settingsReadError || modelStatusWarning;
    const showWarningPopup = Boolean(warningText && warningText !== dismissedWarning && !ollamaInstallNotice);
    useEffect(() => {
        // A warning that cleared and comes back later is new to the user.
        if (!warningText) setDismissedWarning('');
    }, [warningText]);
    const missingAnalysisModels = models?.models.filter(model => model.required && !model.installed
        && !(model.key === 'diarization' && settings?.diarization?.generate_during_analysis === false)) || [];
    const hasDownloadableAnalysisModel = missingAnalysisModels.some(model => model.downloadable);
    const canSkipMissingDiarization = missingAnalysisModels.length > 0 && missingAnalysisModels.every(model => model.key === 'diarization')
        && settings?.diarization?.generate_during_analysis === true;
    const remainingPreparationIssue = hasDownloadableAnalysisModel
        ? { title: '분석 모델을 준비해 주세요', description: '필요한 모델을 받으면 분석할 수 있습니다.', actionLabel: '모델 설정 열기', onAction: openModelSettings }
        : canSkipMissingDiarization
            ? { title: '참석자 구분 설정을 변경해 주세요', description: '이어서 실행을 끄면 대화록부터 만들 수 있습니다.', actionLabel: '참석자 구분 설정', onAction: () => focusAnalysisSetting('diarization') }
            : requiresModelRepair ? undefined
                : models?.selected_stt_device === 'cuda' && models.stt_device_status?.gpu_usable === false
                    ? { title: '분석 장치를 변경해 주세요', description: '이 PC에서는 CPU로 분석할 수 있습니다.', actionLabel: '분석 장치 설정', onAction: () => focusAnalysisSetting('device') }
                    : models && !models.ready
                        ? { title: '분석 준비를 확인해 주세요', description: '연결은 확인됐지만 분석에 필요한 준비가 남아 있습니다.', actionLabel: '모델 설정 열기', onAction: openModelSettings }
                        : undefined;
    // Engine-backed switches show no guessed default before the engine answers, and cannot be changed then.
    // Settings arrive before the slower model status, so only the settings payload gates them.
    // A restart reloads them, so changes made meanwhile would be overwritten.
    const generalSettingsReady = Boolean(settings) && !isRestartingBackend;
    // Only the first read shows 불러오는 중; after a failure, retries keep the failure line so rows do not flicker.
    const engineSettingsPending = isRestartingBackend || (isLoading && !settingsReadError);
    const checkingSummaryModels = (!models && engineSettingsPending) || isCheckingModels;
    const unavailableSetting = <span role="img" aria-label="불러오지 못함" className="inline-flex shrink-0 text-muted-foreground"><Minus size={16} aria-hidden="true" /></span>;
    const renderEngineSetting = (control: React.ReactNode) => (generalSettingsReady ? control : engineSettingsPending ? (
        <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">불러오는 중</span>
    ) : unavailableSetting);
    const renderAnalysisModelAction = (model: ModelStatus) => {
        const status = modelDownloads[model.key];
        const active = Boolean(status?.active);
        const actionKey = `speech:${active ? 'stop' : 'start'}:${model.key}`;
        const stopping = status?.status === 'cancelling' || (active && busyActions.has(actionKey));
        const starting = !active && busyActions.has(actionKey);
        const downloadLabel = status?.can_resume ? '이어받기'
            : status?.status === 'cancelled' || status?.status === 'failed' ? '다시 받기' : '받기';
        if (model.downloadable || active) return (
            <TooltipIconButton variant="ghost" className="settings-model-icon" data-model-download-action={model.key}
                aria-label={`${getUserModelLabel(model)} ${active ? '중지' : downloadLabel}`}
                tooltip={starting ? '받기 준비 중' : stopping ? '중지 중' : active ? '받기 중지' : downloadLabel}
                icon={modelDownloadIcon(starting || stopping, active, status?.can_resume, downloadStopCues[`speech:${model.key}`])}
                aria-busy={starting || stopping || undefined} aria-disabled={starting || stopping || undefined}
                onClick={() => {
                    if (starting || stopping) return;
                    void runModelAction(actionKey, isPending => active ? handleStopModelDownload(model.key, isPending) : handleDownloadModel(model));
                }} />
        );
        const url = model.install_url || model.license_url;
        return url ? <Button variant="ghost" className="h-8 shrink-0 gap-1 px-2 text-xs"
            aria-label={`${getUserModelLabel(model)} 준비 안내 열기`}
            onClick={() => { void openExternalUrl(url).catch(() => setErrorMessage('모델 페이지를 열지 못했습니다. 잠시 후 다시 시도해 주세요.')); }}>
            <ExternalLink size={14} aria-hidden="true" />안내
        </Button> : null;
    };
    const renderAnalysisModelProgress = (model: ModelStatus, status: ModelDownloadStatus) => {
        const percent = getModelDownloadProgressPercent(status);
        const detail = getModelDownloadProgressText(status) || getModelDownloadStatusMessage(status);
        return (
            <div className="settings-model-progress" title={detail}>
                <ProgressBar value={percent} size="sm" tone="info" indeterminate={!Number.isFinite(status.progress_percent)} label={`${getUserModelLabel(model)} 받기 진행률`} />
                <span aria-hidden="true">{getCompactProgressText(status) || '중지 중'}</span>
                <span className="sr-only">{status.status === 'cancelled' ? '중지됨 · ' : ''}{detail}</span>
            </div>
        );
    };
    const renderDismissButton = (label: string, onClick: () => void) => (
        <button
            type="button"
            className="icon-button btn-ghost h-6 w-6 text-current opacity-70 transition-opacity hover:opacity-100"
            aria-label={label}
            onClick={onClick}
        >
            <X size={14} aria-hidden="true" />
        </button>
    );
    const returnFromSearch = () => {
        customSearchRequestRef.current += 1;
        setModelSearchPhase('idle');
        setSearchView(false);
    };
    const searchSummaryModels = async () => {
        const query = customSummaryModelInput.trim();
        if (!query) return;
        const requestId = ++customSearchRequestRef.current;
        setSearchView(true);
        setModelSearchPhase('searching');
        setSearchResults([]);
        setSearchPage(0);
        setSearchNotice('');
        setAddModelError('');
        setOpenSummaryModelMenu('');
        const showSearchFailure = (message = '모델 검색을 불러오지 못했습니다.') => {
            if (mountedRef.current && customSearchRequestRef.current === requestId) setSearchNotice(message);
        };
        try {
            const base = apiBase || await getApiBase();
            const response = await fetchWithTimeout(`${base}/api/models/ollama/search?q=${encodeURIComponent(query)}`);
            if (!response.ok) {
                showSearchFailure(response.status === 404 ? `모델 검색을 사용하려면 ${LOCAL_ENGINE_NAME} 프로그램을 업데이트해 주세요.` : undefined);
                return;
            }
            const result = await response.json() as { models: SummaryModelOption[]; has_more?: boolean };
            if (!Array.isArray(result.models)) {
                showSearchFailure();
                return;
            }
            if (!mountedRef.current || customSearchRequestRef.current !== requestId) return;
            setSearchResults(result.models);
        } catch {
            showSearchFailure();
        } finally {
            if (mountedRef.current && customSearchRequestRef.current === requestId) setModelSearchPhase('finished');
        }
    };
    const addSummaryModel = async (model: string) => {
        if (addingModel) return;
        setAddingModel(model);
        setAddModelError('');
        try {
            const base = apiBase || await getApiBase();
            const response = await fetchWithTimeout(`${base}/api/models/ollama/model`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }),
            });
            if (response.status === 404) throw new Error(`모델을 추가하려면 ${LOCAL_ENGINE_NAME} 프로그램을 업데이트해 주세요.`);
            if (!response.ok) throw new Error(await readApiErrorMessage(response, '목록에 추가하지 못했습니다. 다시 시도해 주세요.'));
            const result = await response.json() as { summary: SettingsPayload['summary'] };
            if (!result.summary) throw new Error('추가 결과를 확인하지 못했습니다. 다시 시도해 주세요.');
            if (!mountedRef.current) return;
            // Registration owns this entry only, so a delayed response cannot restore
            // another model deleted while verification was still running.
            const registered = result.summary.user_models?.find(option => normalizeSummaryModelName(option.model) === normalizeSummaryModelName(model));
            if (!registered) throw new Error('추가한 모델을 확인하지 못했습니다. 다시 시도해 주세요.');
            lastAddedModelRef.current = model;
            setSettings(current => current ? { ...current, summary: { ...current.summary,
                user_models: [...(current.summary?.user_models || []).filter(option => normalizeSummaryModelName(option.model) !== normalizeSummaryModelName(model)), registered] } } : current);
        } catch (error) {
            if (mountedRef.current) setAddModelError(error instanceof Error ? error.message : '모델 추가에 실패했습니다.');
        } finally {
            if (mountedRef.current) setAddingModel('');
        }
    };
    const renderModelSearch = (inputRef: typeof summaryModelSearchRef) => <OllamaModelSearch value={customSummaryModelInput} inputRef={inputRef}
        searching={customSummarySearching} onSearch={() => void searchSummaryModels()}
        onChange={value => {
            customSearchRequestRef.current += 1;
            setCustomSummaryModelInput(value);
            setModelSearchPhase(current => current === 'searching' ? 'idle' : current);
        }} />;
    return (
        <div className="settings-backdrop fixed inset-0 z-50 flex justify-center overflow-hidden bg-[var(--bg-overlay)]">
            {recovering && <MeetingCleanupPanel onClose={closeRecovery} />}
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="settings-dialog-title"
                inert={recovering}
                aria-hidden={recovering}
                aria-describedby={modelDeleteConfirmation ? 'settings-model-delete-description' : undefined}
                className={`settings-dialog relative flex w-full flex-col overflow-hidden border border-border bg-background${connectionRecoveryOnly ? ' settings-connection-only' : ''}`}
                ref={dialogRef}
                tabIndex={-1}
            >
                <div inert={searchView} className="settings-dialog-header flex items-center justify-between gap-2 px-6 py-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3">
                        <h2 id="settings-dialog-title" className="sr-only">설정</h2>
                        {webVersion && !isTauriRuntime() && <p className="text-xs text-muted-foreground tabular-nums">웹 버전 {webVersion}</p>}
                        <span className="settings-save-state min-w-10" role="status" aria-live="polite">
                            {saveState === 'saving' ? '저장 중' : ''}
                        </span>
                    </div>
                    <div className="relative flex shrink-0 items-center gap-2">
                        <div className="relative">
                            <TooltipIconButton
                                onClick={event => {
                                    if (supportContactVisible) closeSupportContact();
                                    else {
                                        supportReturnFocusRef.current = event.currentTarget;
                                        setSupportContactVisible(true);
                                    }
                                }}
                                className="h-8 w-8"
                                aria-label="문의 연락처 보기"
                                aria-expanded={supportContactVisible}
                                tooltip="문의"
                                icon={<Mail size={16} aria-hidden="true" />}
                            />
                            {supportContactVisible && (
                                <div
                                    role="status"
                                    className="floating-panel absolute right-0 top-[calc(100%+0.5rem)] z-30 w-60 px-3 py-2 text-xs"
                                >
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="text-muted-foreground">문의사항은 아래 이메일로 연락주세요.</p>
                                            <div className="mt-2 flex items-center gap-2 font-semibold text-foreground">
                                                <Mail size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                                                <a className="truncate underline" href={`mailto:${getSupportContactEmail()}`}>{getSupportContactEmail()}</a>
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            className="icon-button btn-ghost h-5 w-5 shrink-0"
                                            aria-label="문의 연락처 닫기"
                                            ref={supportCloseRef}
                                            onClick={closeSupportContact}
                                        >
                                            <X size={12} aria-hidden="true" />
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                        <TooltipIconButton
                            onClick={() => {
                                if (modelDeleteConfirmationRef.current) finishModelDeleteConfirmation(false);
                                onClose();
                            }}
                            className="h-8 w-8"
                            aria-label="설정 닫기"
                            disabled={backupBusy}
                            tooltip="설정 닫기"
                            allowEscapeThrough
                            ref={closeButtonRef}
                            icon={<X size={16} aria-hidden="true" />}
                        />
                    </div>
                </div>

                {showWarningPopup && (
                    <div className="settings-toast-slot">
                        {showWarningPopup && <AppToast
                            message={warningText}
                            tone="warning"
                            actionLabel="다시 확인"
                            actionIcon={<RefreshCw size={14} aria-hidden="true" />}
                            onAction={() => {
                                if (settingsReadError) void loadSettings();
                                else void handleRefreshModelsStatus();
                            }}
                            closeLabel="연결 경고 닫기"
                            onClose={() => setDismissedWarning(warningText)}
                        />}
                    </div>
                )}
                {normalizationOffNotice && (
                    <div ref={normalizationNoticeRef} className="settings-normalization-notice"
                        style={normalizationNoticePosition || { visibility: 'hidden' }}>
                        <AppToast
                            message="음량을 보정하지 않고 분석합니다."
                            closeLabel="음량 보정 안내 닫기"
                            onClose={() => {
                                setNormalizationOffNotice(false);
                                normalizationSwitchRef.current?.focus({ preventScroll: true });
                            }}
                        />
                    </div>
                )}

                {message && (
                    <div className="absolute right-5 top-20 z-20 w-[calc(100%-2.5rem)] max-w-md">
                        <StatusBanner
                            tone="neutral"
                            action={renderDismissButton('설정 안내 닫기', () => setMessage(''))}
                        >
                            {message}
                        </StatusBanner>
                    </div>
                )}

                {searchView && <div className="settings-search-overlay" onClick={event => {
                    if (event.target === event.currentTarget) returnFromSearch();
                }}>
                    <div className="settings-search-popup custom-scrollbar">
                    <section className="settings-page settings-search-results" aria-label="요약 모델 검색 결과">
                        <div className="flex items-center gap-3">
                            <h3 className="text-sm font-semibold">요약 모델 검색</h3>
                            <SettingsHint label="검색 결과" text="Ollama 검색 결과에서 모델을 목록에 추가한 뒤 ‘AI 모델 받기’를 누르세요." />
                            <div className="ml-auto">
                                <TooltipIconButton tooltipSide="left" variant="ghost" aria-label="검색 결과 닫기" tooltip="닫기" allowEscapeThrough onClick={returnFromSearch} icon={<X size={16} />} />
                            </div>
                        </div>
                        {renderModelSearch(popupSearchRef)}
                        {addModelError && <StatusBanner tone="error">{addModelError}</StatusBanner>}
                        <div className="settings-catalog-list" aria-busy={customSummarySearching}>
                            {customSummarySearching ? <p role="status" className="settings-model-note"><Loader2 size={16} className="animate-spin" />검색 중</p>
                                : searchResults.length ? searchResults.slice(searchPage * 4, searchPage * 4 + 4).map(result => {
                                    const name = result.model || '';
                                    const added = settings && summaryModelOptions.some(item => normalizeSummaryModelName(item.model) === normalizeSummaryModelName(name));
                                    return <div key={name} className="settings-catalog-row">
                                        <div className="min-w-0">
                                            <div className="settings-catalog-title"><h4 className="truncate text-sm font-medium" title={name}>{name}</h4></div>
                                            {result.description && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{result.description}</p>}
                                        </div>
                                        {!settings ? <span className="settings-checking shrink-0">
                                            {engineSettingsPending ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />목록 확인 중</> : '설정 확인 필요'}
                                        </span> : added ? <TooltipIconButton allowEscapeThrough tooltipSide="left" aria-label={`${name} 목록에서 보기`} disabled={Boolean(addingModel)} onClick={() => {
                                            lastAddedModelRef.current = normalizeSummaryModelName(name);
                                            returnFromSearch();
                                        }} tooltip="목록에서 보기" icon={<Check size={16} />} /> : <TooltipIconButton allowEscapeThrough tooltipSide="left" aria-label={`${name} 목록에 추가`} disabled={Boolean(addingModel)} onClick={() => void addSummaryModel(name)} tooltip="목록에 추가" icon={addingModel === name ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />} />}
                                    </div>;
                                }) : modelSearchPhase === 'finished' && <p role="status" className="settings-model-note">{searchNotice || '검색 결과가 없습니다.'}</p>}
                        </div>
                        {searchResults.length > 4 && <div className="settings-model-pagination">
                            <TooltipIconButton allowEscapeThrough className="h-6 w-6" aria-label="이전 검색 결과" tooltip="이전 검색 결과" disabled={searchPage === 0} onClick={() => setSearchPage(page => page - 1)} icon={<ChevronLeft size={14} aria-hidden="true" />} />
                            <span>{searchPage + 1}/{Math.ceil(searchResults.length / 4)}</span>
                            <TooltipIconButton allowEscapeThrough className="h-6 w-6" aria-label="다음 검색 결과" tooltip="다음 검색 결과" disabled={(searchPage + 1) * 4 >= searchResults.length} onClick={() => setSearchPage(page => page + 1)} icon={<ChevronRight size={14} aria-hidden="true" />} />
                        </div>}
                    </section>
                    </div>
                </div>}
                <div inert={searchView} aria-hidden={searchView} className="settings-content custom-scrollbar">
                    {modelDeleteConfirmation ? <section className="settings-page" aria-labelledby="settings-model-delete-title">
                        <h3 id="settings-model-delete-title" className="text-sm font-semibold text-foreground">
                            {modelDeleteConfirmation.deleteFiles ? 'PC에서 모델 삭제' : '모델 목록에서 제거'}
                        </h3>
                        <div id="settings-model-delete-description" className="space-y-3 text-sm text-foreground">
                            <p className="break-all font-semibold">{modelDeleteConfirmation.model}</p>
                            <p>{modelDeleteConfirmation.deleteFiles
                                ? '이 PC에 받은 모델 파일을 삭제합니다. 다른 앱에서도 같은 모델을 사용한다면 다시 받아야 합니다.'
                                : '이 앱의 추가한 모델 목록에서만 제거합니다. PC에 받은 모델 파일은 유지합니다.'}</p>
                        </div>
                        <div className="flex justify-end gap-2">
                            <Button ref={modelDeleteCancelRef} variant="outline" className="h-8 px-3 text-xs"
                                aria-describedby="settings-model-delete-description" onClick={() => finishModelDeleteConfirmation(false)}><X size={14} aria-hidden="true" />취소</Button>
                            <Button variant="outline" className="h-8 px-3 text-xs"
                                style={{ color: 'var(--status-error-fg)' }}
                                aria-label={`${modelDeleteConfirmation.model} ${modelDeleteConfirmation.deleteFiles ? 'PC에서 삭제 확인' : '목록에서 제거 확인'}`}
                                onClick={() => finishModelDeleteConfirmation(true)}>
                                <Trash2 size={14} aria-hidden="true" />{modelDeleteConfirmation.deleteFiles ? 'PC에서 삭제' : '목록에서 제거'}
                            </Button>
                        </div>
                    </section> : <>

                    {failedChanges && settings && (
                        <div className="settings-page sticky top-0 z-10 mb-4">
                            <StatusBanner tone="error" heading="변경 사항을 저장하지 못했습니다"
                                action={<Button variant="ghost" className="h-7 gap-1 px-2 text-xs" disabled={isSaving || isRestartingBackend} onClick={() => void saveGeneralSettings()}><Save size={14} aria-hidden="true" />다시 저장</Button>}>
                                {Object.keys(failedChanges).map(key => generalSettingNames[key as keyof GeneralSettings]).join(', ')}
                            </StatusBanner>
                        </div>
                    )}
                    {showGlobalErrorMessage && (
                        <div className="settings-page sticky top-0 z-10 mb-4">
                            <StatusBanner
                                tone="error"
                                heading={errorHeading}
                                action={<>
                                    {renderDismissButton('설정 오류 알림 닫기', () => {
                                        setErrorMessage('');
                                    })}
                                </>}
                            >
                                {errorMessage}
                            </StatusBanner>
                        </div>
                    )}
                    <section id="settings-general-panel" aria-label="설정 항목" className="settings-page">
                        {connectionRecoveryActive && <div className="settings-page-heading">
                            <h3>연결 문제 해결</h3>
                        </div>}

                        {!isTauriRuntime() && initialSection === 'troubleshooting' && <div className="settings-group" id="settings-troubleshooting" ref={connectionHelpRef} tabIndex={-1} data-settings-highlighted={highlightedSetting === 'settings-troubleshooting'}>
                            <LocalEngineConnectionHelp
                                onReturnToWriter={backupBusy ? undefined : onClose}
                                preparationReady={models?.ready === true}
                                remainingIssue={remainingPreparationIssue}
                                requiresReinstall={requiresModelRepair && !hasDownloadableAnalysisModel && !canSkipMissingDiarization}
                                loadError={settingsReadError || (modelStatusCanAutoRetry ? modelStatusErrorMessage : '')}
                                onRetrySettings={() => { void loadSettings(); }}
                                checkingSettings={isLoading}
                            />
                        </div>}
                        {!connectionRecoveryOnly && <>
                        {showInlineSettingsRetry && (
                            <div className="settings-read-retry space-y-2 text-sm">
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                                    <p role="status" className="text-muted-foreground">
                                        {isLoading || !settingsRetryFailed ? '설정을 다시 확인하는 중입니다.' : '일부 설정을 불러오지 못했습니다.'}
                                    </p>
                                    {settingsRetryFailed && <Button type="button" variant="outline" disabled={isLoading}
                                        onClick={() => { void loadSettings(); }}><RefreshCw size={14} aria-hidden="true" />다시 확인</Button>}
                                </div>
                                {settingsRetryFailed && <details className="text-muted-foreground">
                                    <summary className="w-fit cursor-pointer">해결 방법</summary>
                                    <p className="mt-1">연결 프로그램이 실행 중인지 확인한 뒤 ‘다시 확인’을 눌러 주세요.</p>
                                </details>}
                            </div>
                        )}
                        <section className="settings-group" aria-labelledby="settings-analysis-title">
                            <div className="settings-group-heading settings-analysis-heading">
                                <h4 id="settings-analysis-title">분석</h4>
                                {!ollamaRuntimeNeedsUpdate && showSummaryConnectionNotice && <div className="settings-summary-connection">
                                    <span role="status" className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                                        {isConnectingSummary || ollamaRuntimePreparing
                                            ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                                            : <span aria-hidden="true" className={ollamaServerReady ? 'size-2 rounded-full bg-primary' : 'size-2 rounded-full bg-amber-500'} />}
                                        {isConnectingSummary ? 'Ollama 연결 중' : ollamaRuntimePreparing ? 'Ollama 준비 중'
                                            : ollamaServerReady ? '모델 확인 필요' : 'Ollama 연결 안 됨'}
                                    </span>
                                    {!ollamaRuntimePreparing && !summaryConnectionError &&
                                        <SettingsHint keepInDialog label="Ollama 연결" text={summaryModelOllamaHelp || '실행을 누르면 내장 Ollama를 시작합니다.'} />}
                                    {showSummaryConnectAction && <Button variant="outline" className="h-7 shrink-0 px-2 text-xs"
                                            aria-label={summaryConnectActionLabel} disabled={isConnectingSummary}
                                            onClick={() => void handleConnectSummaryModels()}>
                                            {isConnectingSummary ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                                                : summaryConnectActionLabel === 'Ollama 실행' ? <Play size={14} aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
                                            {isConnectingSummary ? '연결 중' : summaryConnectActionLabel === 'Ollama 실행' ? '실행' : '다시 확인'}
                                        </Button>}
                                    {summaryModelOllamaHelp && (ollamaRuntimePreparing || summaryConnectionError) &&
                                        <p role="status" className="text-xs text-muted-foreground">{summaryModelOllamaHelp}</p>}
                                </div>}
                                {summaryRuntimeFailed && <p role="status" className="my-0 text-xs text-muted-foreground">{summaryModelOllamaHelp}</p>}
                            </div>
                            <div className="settings-list settings-analysis-list">
                                <div className="settings-analysis-controls">
                                <label id="settings-analysis-device" className="settings-row" data-settings-highlighted={highlightedSetting === 'settings-analysis-device'}>
                                    <span className="settings-row-copy">
                                        <span className="settings-row-title" id="settings-analysis-device-label">분석 장치</span>
                                        {showCpuChoiceHelp && <span id="settings-analysis-device-help" className="text-xs text-muted-foreground">
                                            GPU 가속을 사용할 수 없습니다. CPU를 선택해 주세요.
                                        </span>}
                                    </span>
                                    {renderEngineSetting(
                                        <select
                                            ref={deviceSelectRef}
                                            value={sttDevice}
                                            aria-labelledby="settings-analysis-device-label"
                                            aria-describedby={showCpuChoiceHelp ? 'settings-analysis-device-help' : undefined}
                                            onChange={event => setSttDevice(event.target.value as typeof sttDevice)}
                                            className="select-field settings-row-select"
                                        >
                                            <option value="cpu">CPU</option>
                                            <option value="cuda" disabled={!gpuUsable}>GPU</option>
                                        </select>
                                    )}
                                </label>
                                <label className="settings-row">
                                    <span className="settings-row-copy">
                                        <span className="settings-row-title">음량 자동 보정</span>
                                    </span>
                                    {renderEngineSetting(<input ref={normalizationSwitchRef} aria-label="음량 자동 보정" type="checkbox" className="settings-switch"
                                        checked={normalizeAudio} onChange={event => {
                                            if (event.target.checked && blocksNormalization(settings)) {
                                                setErrorMessage(normalizationBlockedMessage);
                                                return;
                                            }
                                            normalizationTouchedRef.current = true;
                                            normalizationNoticeGenerationRef.current += 1;
                                            setNormalizationOffNotice(false);
                                            setNormalizeAudio(event.target.checked);
                                        }} />)}
                                </label>
                                <label
                                    id="settings-analysis-diarization"
                                    data-settings-highlighted={highlightedSetting === 'settings-analysis-diarization'}
                                    className="settings-row"
                                >
                                    <span className="settings-row-copy">
                                        <span className="settings-row-title settings-title-with-hint">참석자 구분<SettingsHint label="참석자 구분" text="목소리를 구별해 발언자별로 대화록을 표시합니다." /></span>
                                    </span>
                                    {renderEngineSetting(
                                        <input aria-label="참석자 구분"
                                            type="checkbox"
                                            ref={diarizationToggleRef}
                                            className="settings-switch"
                                            checked={diarizationDuringAnalysis}
                                            onChange={event => setDiarizationDuringAnalysis(event.target.checked)}
                                        />
                                    )}
                                </label>
                                </div>
                                <div className="settings-model-column">
                                <div className="settings-inline-models settings-analysis-model-cell" id="settings-analysis-models" tabIndex={-1} data-settings-highlighted={highlightedSetting === 'settings-analysis-models'}
                                    onBlur={event => {
                                        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
                                            setSpeechModelPickerOpen(false);
                                            setRemoveKey('');
                                        }
                                    }}
                                    onKeyDown={event => {
                                        if (event.key === 'Escape' && showSpeechModelPicker && speechModelPickerRef.current) {
                                            event.stopPropagation();
                                            if (removeKey && !removing) cancelSpeechRemoval();
                                            else closeSpeechModelPicker();
                                        }
                                    }}>
                                    <div className="settings-analysis-model-status">
                                        <div id="settings-analysis-models-title" className="settings-row-title">음성 인식 모델</div>
                                        {(engineSettingsPending && !models) || isCheckingModels ? (
                                            <span role="status" className="settings-analysis-readiness text-muted-foreground">
                                                <Loader2 size={14} className="animate-spin" aria-hidden="true" />확인 중
                                            </span>
                                        ) : modelStatusWarning || (!models && settingsReadError) ? (
                                            modelStatusWarning && !connectionRecoveryActive
                                                ? <TooltipIconButton aria-label="음성 인식 모델 다시 확인" tooltip="음성 인식 모델 다시 확인"
                                                    className="h-8 w-8" icon={<RefreshCw size={16} aria-hidden="true" />}
                                                    onClick={() => void handleRefreshModelsStatus()} />
                                                : unavailableSetting
                                        ) : null}
                                    </div>
                                    {/* Shown disabled until the list is known, so that the summary model below does not move when it arrives
                                        or while a failed check is tried again. */}
                                    {(!models || analysisModels.length > 0) && (
                                        <button type="button" ref={speechModelPickerRef} disabled={!models} className="select-field settings-speech-model-picker"
                                            aria-label="음성 인식 모델 선택" aria-describedby={readySpeechModel ? 'settings-speech-model-name settings-speech-model-ready' : 'settings-speech-model-name'}
                                            aria-expanded={Boolean(models) && showSpeechModelPicker} aria-controls="settings-speech-model-options"
                                            onClick={() => showSpeechModelPicker ? closeSpeechModelPicker() : setSpeechModelPickerOpen(true)}>
                                            <span id="settings-speech-model-value" className="settings-speech-model-value">
                                                {readySpeechModel && <span id="settings-speech-model-ready" role="status" aria-label={`${getUserModelLabel(readySpeechModel)} 있음`} className="settings-analysis-readiness text-[var(--status-success-fg)]">
                                                    <Check size={16} aria-hidden="true" />
                                                </span>}
                                                <span id="settings-speech-model-name" className="truncate">{defaultSpeechChoice?.fullName ?? (models ? '설치된 모델 없음' : checkingSummaryModels ? '' : '모델 선택')}</span>
                                            </span>
                                            <ChevronDown size={16} aria-hidden="true" className={models && showSpeechModelPicker ? 'rotate-180' : ''} />
                                        </button>
                                    )}
                                    {modelStatusErrorMessage && !modelStatusCanAutoRetry && !isLoading && (
                                        <StatusBanner
                                            tone="info"
                                            className="mt-3 py-2 text-xs shadow-none"
                                            action={(
                                                <TooltipIconButton
                                                    aria-label="음성 인식 모델 다시 확인" tooltip="음성 인식 모델 다시 확인"
                                                    className="h-8 w-8 shrink-0" icon={<RefreshCw size={16} aria-hidden="true" />}
                                                    onClick={() => void handleRefreshModelsStatus()}
                                                    disabled={isCheckingModels}
                                                />
                                            )}
                                        >
                                            {modelStatusErrorMessage}
                                            {' '}
                                            필요한 설정을 조정한 뒤 다시 확인해 주세요.
                                        </StatusBanner>
                                    )}

                                    {!models && checkingSummaryModels ? null : analysisModels.length > 0 ? (
                                        <fieldset id="settings-speech-model-options" className="settings-speech-model-options" hidden={!showSpeechModelPicker}>
                                        {showSpeechModelPicker && <>
                                        <legend className="sr-only">새 분석에 사용할 음성 인식 모델</legend>
                                        <ul className="settings-analysis-downloads" aria-labelledby="settings-analysis-models-title">
                                            {analysisModels.map(model => {
                                                const modelDownloadStatus = modelDownloads[model.key];
                                                const modelDownloadActive = Boolean(modelDownloadStatus?.active);
                                                const showProgress = modelDownloadActive || (!model.installed && modelDownloadStatus?.status === 'cancelled');
                                                if (speechInventoryUnconfirmed && !modelDownloadActive) return null;
                                                const choice = findSpeechChoice(model.key);
                                                const name = choice?.fullName ?? getUserModelLabel(model);
                                                const noteId = `settings-speech-model-note-${model.key}`;
                                                const summary = <span className="settings-speech-model-summary">
                                                    <span>{name}</span>
                                                    {choice && <span id={noteId} className="settings-speech-model-note">{choice.description}</span>}
                                                </span>;
                                                const manualNote = model.manual_note || '관리자가 준비한 모델 파일을 실행 폴더의 models 폴더에 넣어 주세요.';
                                                const downloadNote = getModelDownloadStatusMessage(modelDownloadStatus) || (!model.downloadable ? manualNote : '');
                                                return (
                                                    <li key={model.key}>
                                                        <div className="settings-analysis-model-detail" data-downloading={modelDownloadActive}>
                                                            <div className="settings-analysis-model-name">
                                                                {choice && model.installed && !modelDownloadActive ? (
                                                                    <button type="button" className="settings-speech-model-option" disabled={removing}
                                                                        aria-label={name} aria-describedby={noteId}
                                                                        aria-pressed={defaultSpeechChoice?.id === choice.id} onClick={() => selectDefaultSpeechModel(choice.id)}>
                                                                        <Check size={16} aria-hidden="true" className={defaultSpeechChoice?.id === choice.id ? 'text-primary' : 'invisible'} />
                                                                        {summary}
                                                                    </button>
                                                                ) : <div className="text-sm text-foreground">{summary}</div>}
                                                            </div>
                                                            {modelDownloadActive && modelDownloadStatus && renderAnalysisModelProgress(model, modelDownloadStatus)}
                                                            {model.installed && !modelDownloadActive
                                                                ? model.removable && choice && defaultSpeechChoice && choice.id !== defaultSpeechChoice.id && (
                                                                    <TooltipIconButton variant="ghost" className="settings-model-icon settings-model-delete shrink-0"
                                                                        aria-label={name + ' 삭제'} tooltip="모델 삭제" allowEscapeThrough disabled={removing}
                                                                        icon={<Trash2 size={16} aria-hidden="true" />}
                                                                        onClick={event => {
                                                                            removeSpeechTrigger.current = event.currentTarget;
                                                                            if (removeKey === model.key) removeSpeechCancel.current?.focus();
                                                                            else setRemoveKey(model.key);
                                                                        }} />
                                                                )
                                                                : renderAnalysisModelAction(model)}
                                                        </div>
                                                        {showProgress && !modelDownloadActive && modelDownloadStatus && renderAnalysisModelProgress(model, modelDownloadStatus)}
                                                        {removeKey === model.key && model.installed && model.removable && choice && defaultSpeechChoice && choice.id !== defaultSpeechChoice.id && (
                                                            <div className="p-2 text-xs" role="group" aria-label={name + ' 삭제 확인'}>
                                                                <p id="speech-model-delete-description">{name} 모델 파일을 이 PC에서 삭제할까요? 회의록은 유지되며 다시 사용하려면 모델을 받아야 합니다.</p>
                                                                <div className="mt-2 flex justify-end gap-2">
                                                                    <Button ref={removeSpeechCancel} variant="outline" aria-describedby="speech-model-delete-description"
                                                                        disabled={removing} onClick={cancelSpeechRemoval}><X size={14} aria-hidden="true" />취소</Button>
                                                                    <Button variant="ghost" style={{ color: 'var(--status-error-fg)' }}
                                                                        disabled={removing} onClick={() => void removeSpeechModel(model.key)}><Trash2 size={14} aria-hidden="true" />삭제</Button>
                                                                </div>
                                                            </div>
                                                        )}
                                                        {!model.installed && !showProgress && downloadNote && (
                                                            <span className="mt-1 block text-xs text-muted-foreground">
                                                                {downloadNote}
                                                            </span>
                                                        )}
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                        </>}
                                        </fieldset>
                                    ) : modelStatusWarning || settingsReadError ? null : (
                                        <div className="settings-model-note mt-3">
                                            {modelStatusErrorMessage || errorMessage
                                                ? '음성 인식 모델 상태 확인이 지연되고 있습니다. 모델을 다시 받을 필요는 없으며, 잠시 후 다시 확인해 주세요.'
                                                : '음성 인식 모델 상태를 아직 확인하지 못했습니다.'}
                                        </div>
                                    )}
                                </div>
                                <section ref={summaryPicker} className="settings-summary-picker" id="settings-summary-models"
                                    onBlur={event => {
                                        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)
                                            && !searchView && !modelDeleteConfirmationRef.current && !event.currentTarget.closest('[inert]')) {
                                            setSummaryOpen(false);
                                        }
                                    }} aria-labelledby="settings-summary-title" tabIndex={-1} data-settings-highlighted={highlightedSetting === 'settings-summary-models'}>
                                    <div className="settings-analysis-model-status">
                                        <h4 className="settings-row-title" id="settings-summary-title">요약 모델</h4>
                                        {initialSection === 'summary-model' && !checkingSummaryModels && canStartRequestedSummaryDownload && (
                                            <span role="status" className="text-xs text-muted-foreground">모델 옆의 받기 버튼을 눌러 주세요.</span>
                                        )}
                                        {checkingSummaryModels && !showSummaryConnectionNotice && <span role="status" aria-label="요약 모델 확인 중" className="settings-checking">
                                            <Loader2 size={14} className="animate-spin" aria-hidden="true" />확인 중
                                        </span>}
                                    </div>
                                    {summaryRuntimeDownloading ? <div className="select-field settings-speech-model-picker settings-summary-runtime-progress">
                                        <span className="text-xs text-muted-foreground whitespace-nowrap">요약 프로그램</span>
                                        <ProgressBar value={ollamaRuntimeProgressPercent} size="sm" indeterminate={summaryRuntimeExtracting || !summaryRuntimeProgressKnown}
                                            label={summaryRuntimeExtracting ? '요약 프로그램 설치 진행률' : '요약 프로그램 받기 진행률'} />
                                        <span className="text-xs tabular-nums text-primary">
                                            {summaryRuntimeExtracting ? '설치 중' : summaryRuntimeProgressKnown ? `${Math.floor(ollamaRuntimeProgressPercent)}%` : '계산 중'}
                                        </span>
                                        <Button ref={summaryRuntimeStop} variant="ghost" className="h-7 gap-1 px-1.5 text-xs"
                                            aria-label="요약 프로그램 받기 중지" aria-disabled={ollamaRuntimeStopping || undefined}
                                            onFocus={event => { summaryRuntimeFocusSource.current = event.currentTarget; }}
                                            onClick={event => {
                                                if (ollamaRuntimeStopping) return;
                                                summaryRuntimeFocusSource.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
                                                void handleStopOllamaRuntimeDownload();
                                            }}>
                                            <DownloadStopIcon size={13} busy={ollamaRuntimeStopping} cue={downloadStopCues.runtime ?? null} />
                                            {ollamaRuntimeStopping ? '중지 중' : '중지'}
                                        </Button>
                                    </div> : <div className="settings-summary-choice-row">
                                    <button type="button" ref={summaryTrigger} className="select-field settings-speech-model-picker"
                                        aria-label="요약 모델 선택" aria-expanded={summaryOpen} aria-controls="settings-summary-options"
                                        onFocus={event => { summaryRuntimeFocusSource.current = event.currentTarget; }}
                                        aria-describedby="settings-summary-value" onClick={() => {
                                            setSpeechModelPickerOpen(false);
                                            setSummaryOpen(!summaryOpen);
                                        }}>
                                        <span id="settings-summary-value" className="truncate">{configuredSummaryModel || (checkingSummaryModels ? '' : '모델 선택')}</span>
                                        <ChevronDown size={16} aria-hidden="true" className={summaryOpen ? 'rotate-180' : ''} />
                                    </button>
                                    {!showSummaryConnectionNotice && showOllamaRuntimeAction && <Button
                                        className="h-8 shrink-0 px-2 text-xs"
                                        aria-label={ollamaRuntimeStatus?.can_resume ? '요약 프로그램 이어받기' : summaryRuntimeFailed ? '요약 프로그램 다시 받기' : '요약 프로그램 받기'}
                                        onClick={event => {
                                            summaryRuntimeFocusSource.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
                                            setSummaryOpen(false);
                                            void handleDownloadOllamaRuntime();
                                        }}
                                    >
                                        {ollamaRuntimeStatus?.can_resume ? <Play size={14} aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}
                                        {ollamaRuntimeStatus?.can_resume ? '이어받기' : summaryRuntimeFailed ? '다시 받기' : '프로그램 받기'}
                                    </Button>}
                                    </div>}
                                    <div hidden={!summaryOpen || summaryRuntimeDownloading} id="settings-summary-options" className="settings-summary-panel">
                                        <div id="settings-model-search">{renderModelSearch(summaryModelSearchRef)}</div>
                                        <div id="settings-additional-models">
                                            <div className="settings-model-list settings-summary-model-list" role="radiogroup" aria-label="요약 모델 선택" aria-busy={checkingSummaryModels}>
                                                {summaryModelOptions.map((option, index) => {
                                                    const optionModel = normalizeSummaryModelName(option.model);
                                                    const pullStatus = ollamaPulls[optionModel];
                                                    const pullActive = Boolean(pullStatus?.active);
                                                    const pullStarting = startingPulls.includes(optionModel);
                                                    const stopKey = `summary:stop:${optionModel}`;
                                                    const pullStopping = pullStatus?.status === 'cancelling' || (pullActive && busyActions.has(stopKey));
                                                    const installed = isSummaryOptionInstalled(optionModel);
                                                    const selected = optionModel === configuredSummaryModel;
                                                    const deleting = Boolean(deletingOllamaModels[optionModel]);
                                                    const canPull = isOllamaSummaryModel(optionModel) && ollamaModelActionsReady;
                                                    const canRemove = option.source === 'user' && !selected;
                                                    const canDeleteFiles = installed && canPull && !summaryModelInventoryUnknown;
                                                    const deleteDisabled = backupBusy || !models || checkingSummaryModels || ollamaRuntimeActive || selected || pullStarting || pullActive || deleting || isSaving || (!canRemove && !canDeleteFiles);
                                                    const deleteReason = selected ? '사용 중인 모델입니다. 다른 모델을 선택한 뒤 삭제할 수 있습니다.'
                                                        : pullActive ? '받기를 중지한 뒤 삭제할 수 있습니다.' : deleteDisabled ? '현재 삭제할 수 없는 모델입니다.' : '삭제 옵션';
                                                    const menuId = `summary-model-menu-${index}`;
                                                    const choiceId = !pullActive && (summaryModelInventoryUnknown || installed) ? `summary-choice-${index}` : undefined;
                                                    return <div key={optionModel} className="settings-model-row" tabIndex={-1} data-model-name={optionModel} data-model-selected={selected}>
                                                        <div className="settings-model-controls" data-downloading={pullActive}>
                                                            <div className="settings-model-label"><label htmlFor={choiceId} className="settings-model-name" title={optionModel}>{optionModel}</label></div>
                                                            {pullActive && <div className="settings-model-progress" aria-live="polite">
                                                                <ProgressBar value={getOllamaPullProgressPercent(pullStatus)} size="sm" tone="info" label={`${optionModel} 모델 받기 진행률`} />
                                                                <span>{getCompactProgressText(pullStatus)}</span>
                                                            </div>}
                                                            <div className="settings-model-actions">
                                                                {choiceId ? <label className="settings-model-choice" title={summaryModelInventoryUnknown ? (selected ? '선택한 요약 모델 · 준비 확인 필요' : '준비 상태를 확인한 뒤 선택할 수 있습니다.') : selected ? '현재 사용 중인 요약 모델' : '요약 모델로 선택'}>
                                                                            <input id={choiceId} type="radio" name="settings-summary-model" aria-label={`${optionModel} 요약 모델로 선택`} checked={selected}
                                                                                aria-description={summaryModelInventoryUnknown ? '저장된 선택을 표시합니다. 준비 상태는 아직 확인하지 못했습니다.' : undefined}
                                                                                disabled={checkingSummaryModels || ollamaRuntimeActive || summaryModelInventoryUnknown || isSaving || deleting} onClick={() => { if (selected) { setSummaryOpen(false); summaryTrigger.current?.focus(); } }}
                                                                                onChange={() => { if (!selected) void handleSaveSummaryModel(optionModel); }} />
                                                                        </label>
                                                                            : <TooltipIconButton variant="ghost" className="settings-model-icon" data-summary-download-action={optionModel}
                                                                                aria-label={`${optionModel} ${pullActive ? '중지' : pullStatus?.can_resume ? '이어받기' : 'AI 모델 받기'}`}
                                                                                tooltip={pullStarting ? '받기 준비 중' : pullActive ? (pullStopping ? '중지 중' : '받기 중지') : pullStatus?.can_resume ? '이어받기' : 'AI 모델 받기'}
                                                                                icon={modelDownloadIcon(pullStarting || pullStopping, pullActive, pullStatus?.can_resume, downloadStopCues[`summary:${optionModel}`])}
                                                                                disabled={!pullActive && (checkingSummaryModels || !canPull || deleting)}
                                                                                aria-busy={pullStarting || pullStopping || undefined}
                                                                                aria-disabled={pullStarting || pullStopping || undefined}
                                                                                onClick={() => {
                                                                                    if (pullStarting || pullStopping) return;
                                                                                    if (pullActive) void runModelAction(stopKey, isPending => handleStopOllamaModelDownload(optionModel, isPending));
                                                                                    else void handleDownloadOllamaModel(optionModel);
                                                                                }} />}
                                                                {!selected && (canRemove || canDeleteFiles) && <div data-summary-model-menu-root>
                                                                    <TooltipIconButton variant="ghost" className="settings-model-icon settings-model-delete" aria-label={`${optionModel} 삭제 옵션`} aria-haspopup="menu"
                                                                        aria-expanded={openSummaryModelMenu === optionModel} aria-controls={menuId} disabled={deleteDisabled}
                                                                        tooltip={deleteReason} allowEscapeThrough icon={<Trash2 size={16} aria-hidden="true" />}
                                                                        onClick={event => handleSummaryModelMenuToggle(event, optionModel)} onKeyDown={event => handleSummaryModelMenuTriggerKeyDown(event, optionModel)} />
                                                                    {openSummaryModelMenu === optionModel && <div id={menuId} role="menu" aria-label={`${optionModel} 삭제 옵션`} tabIndex={-1}
                                                                        onKeyDown={handleSummaryModelMenuKeyDown} className="menu-panel settings-model-delete-menu" style={menuPosition}>
                                                                        <button type="button" role="menuitem" tabIndex={-1} className="menu-item" aria-label={`${optionModel} 목록에서 제거`} disabled={!canRemove || deleting}
                                                                            onClick={() => openModelDeleteConfirmation(optionModel, false)}>목록에서 제거<span className="text-xs text-muted-foreground">PC 파일 유지</span></button>
                                                                        <button type="button" role="menuitem" tabIndex={-1} className="menu-item menu-item-danger" aria-label={`${optionModel} PC에서 삭제`} disabled={!canDeleteFiles || deleting}
                                                                            onClick={() => openModelDeleteConfirmation(optionModel, true)}><Trash2 size={14} aria-hidden="true" />PC에서 삭제</button>
                                                                    </div>}
                                                                </div>}
                                                            </div>
                                                        </div>
                                                        <div className="settings-model-progress" aria-live="polite">
                                                            {!installed && pullStatus?.status === 'cancelled' && pullStatus.can_resume && <><ProgressBar value={getOllamaPullProgressPercent(pullStatus)} size="sm" tone="info" label={`${optionModel} 모델 받기 진행률`} /><span>{getCompactProgressText(pullStatus)}</span></>}
                                                            {!pullActive && !installed && pullStatus?.error_code !== 'runtime_update_required' && pullStatus?.status === 'failed' && <span>{getDownloadFailureMessage(pullStatus.message)}</span>}
                                                        </div>
                                                    </div>;
                                                })}
                                            </div>
                                        </div>
                                    </div>
                                </section>
                                </div>
                                <div className="settings-ollama">
                                    {!showSummaryConnectionNotice && !summaryRuntimeFailed && summaryModelOllamaHelp && <p className="mt-2 text-xs text-muted-foreground">
                                        {summaryModelOllamaHelp}
                                    </p>}
                                    {ollamaInstallNotice && (
                                        <StatusBanner
                                            tone="info"
                                            className="mt-3 py-2 text-xs shadow-none"
                                            action={renderDismissButton('Ollama 설치 안내 닫기', () => {
                                                setOllamaInstallPrompted(false);
                                                setOllamaInstallNoticeMessage('');
                                            })}
                                        >
                                            {ollamaInstallNotice}
                                        </StatusBanner>
                                    )}
                                    <div className="settings-model-footer">
                                        {ollamaRuntimeNeedsUpdate && <div className="w-full">
                                            <div className="settings-summary-recovery" data-downloading={ollamaRuntimeActive}>
                                                <p role="status" className="text-xs text-muted-foreground">
                                                    {ollamaRuntimeActive ? ollamaRuntimeStatus?.message || 'Ollama를 업데이트하고 있습니다.'
                                                        : ollamaRuntimeStatus?.status === 'failed' ? ollamaRuntimeStatus.message
                                                            : ollamaUsingManagedRuntime ? '이 모델을 받으려면 Ollama를 업데이트해 주세요.'
                                                                : 'Ollama를 업데이트한 뒤 모델 받기를 다시 눌러 주세요.'}
                                                </p>
                                                {ollamaRuntimeActive && <ProgressBar value={ollamaRuntimeProgressPercent} size="sm" label="Ollama 업데이트 진행률" />}
                                                <Button variant={ollamaRuntimeActive ? 'ghost' : 'outline'} className="h-8 shrink-0 whitespace-nowrap px-3 text-xs"
                                                    aria-label={ollamaRuntimeActive ? 'Ollama 업데이트 중지' : 'Ollama 업데이트'}
                                                    title={!ollamaUsingManagedRuntime ? 'Ollama 공식 업데이트 설치 화면을 엽니다.' : undefined}
                                                    disabled={ollamaRuntimeStopping || ollamaRuntimeStatus?.status === 'installing'}
                                                    onClick={() => {
                                                        if (ollamaRuntimeActive) void handleStopOllamaRuntimeDownload();
                                                        else if (ollamaUsingManagedRuntime) void handleDownloadOllamaRuntime(true);
                                                        else void openExternalUrl(OLLAMA_INSTALL_URL).catch(() => setErrorMessage('Ollama 업데이트 화면을 열지 못했습니다. 공식 사이트에서 설치 파일을 받아 주세요.'));
                                                    }}>
                                                    {ollamaRuntimeActive ? <><DownloadStopIcon size={13} busy={ollamaRuntimeStopping || ollamaRuntimeStatus?.status === 'installing'} cue={downloadStopCues.runtime ?? null} />{ollamaRuntimeStatus?.status === 'installing' ? '적용 중' : ollamaRuntimeStopping ? '중지 중' : '중지'}</> : <><RefreshCw size={13} aria-hidden="true" />Ollama 업데이트</>}
                                                </Button>
                                            </div>
                                        </div>}
                                    </div>
                                </div>
                            </div>
                        </section>
                        <section className="settings-group settings-storage gap-0" aria-labelledby="settings-storage-title">
                            <div className="settings-group-heading flex-wrap justify-between">
                                <h4 id="settings-storage-title">저장</h4>
                            </div>
                            <div className="settings-list">
                                <div className="settings-paired-row">
                                    <label className="settings-row">
                                        <span className="settings-row-copy">
                                            <span className="settings-row-title settings-title-with-hint">다운로드 형식</span>
                                        </span>
                                        <select aria-label="다운로드 형식"
                                            value={downloadFormat}
                                            onChange={event => handleDownloadFormatChange(event.target.value as DownloadFormat)}
                                            className="select-field settings-row-select"
                                        >
                                            <option value="hwpx">HWPX</option>
                                            <option value="docx">DOCX</option>
                                            <option value="txt">TXT</option>
                                            <option value="md">MD</option>
                                        </select>
                                    </label>
                                    <label className="settings-row">
                                        <span className="settings-row-copy">
                                            <span className="settings-row-title settings-title-with-hint">회의록 HWPX 자동 저장<SettingsHint label="회의록 HWPX 자동 저장" text="분석이 끝나면 회의록을 다운로드 폴더에 HWPX로 저장합니다." /></span>
                                        </span>
                                        {renderEngineSetting(
                                            <input aria-label="회의록 HWPX 자동 저장"
                                                type="checkbox"
                                                className="settings-switch"
                                                checked={autoSaveHwpxCopy}
                                                onChange={event => setAutoSaveHwpxCopy(event.target.checked)}
                                            />
                                        )}
                                    </label>
                                </div>
                                <div className="settings-paired-row">
                                    <label className="settings-row">
                                        <span className="settings-row-copy">
                                            <span className="settings-row-title settings-title-with-hint">재생용 음성 보관<SettingsHint label="재생용 음성 보관" text="음성을 보관하면 회의록에서 다시 듣거나 나중에 참석자를 구분할 수 있습니다." /></span>
                                        </span>
                                        {renderEngineSetting(
                                            <input aria-label="재생용 음성 보관"
                                                type="checkbox"
                                                className="settings-switch"
                                                checked={preserveExtractedAudio}
                                                onChange={event => setPreserveExtractedAudio(event.target.checked)}
                                            />
                                        )}
                                    </label>
                                    <label className="settings-row">
                                        <span className="settings-row-copy">
                                            <span className="settings-row-title settings-title-with-hint">음성 파일 자동 저장<SettingsHint label="음성 파일 자동 저장" text={preserveExtractedAudio ? '다운로드 폴더에 음성 사본을 WAV로 저장합니다.' : '재생용 음성 보관을 켜면 사용할 수 있습니다.'} /></span>
                                        </span>
                                        {renderEngineSetting(
                                            <input aria-label="음성 파일 자동 저장"
                                                type="checkbox"
                                                className="settings-switch"
                                                checked={preserveExtractedAudio && autoSaveAudioCopy}
                                                onChange={event => setAutoSaveAudioCopy(event.target.checked)}
                                                disabled={!preserveExtractedAudio}
                                            />
                                        )}
                                    </label>
                                </div>
                            </div>
                            <MeetingBackupControls onRecover={() => setRecovering(true)} recovering={recovering} onBusyChange={setBackupBusy} />
                        </section>
                        {!isTauriRuntime() && canRunWindowsPrograms() && <LocalEngineRemovalGuide />}
                        </>}
                        {isTauriRuntime() && (initialSection === 'troubleshooting' || isRestartingBackend || requiresModelRepair
                            || Boolean(modelStatusErrorMessage || settingsReadError) || (!isLoading && !settings)) && (
                            <div className="settings-group" id="settings-troubleshooting" data-settings-highlighted={highlightedSetting === 'settings-troubleshooting'}>
                                <h4>문제 해결</h4>
                                <div className="settings-list">
                                    {requiresModelRepair && <div className="settings-row">
                                        <span className="settings-row-copy">
                                            <span className="settings-row-title">필수 모델 파일 복구</span>
                                            <span className="settings-row-description">앱 설치 파일로 다시 설치해 주세요. 재시작만으로는 없는 파일이 설치되지 않습니다.</span>
                                        </span>
                                    </div>}
                                    <div className="settings-row">
                                        <span className="settings-row-copy">
                                            <span className="settings-row-title">분석 기능 재시작</span>
                                            <span id="settings-restart-description" className="settings-row-description">
                                                모델 상태가 계속 갱신되지 않을 때만 사용합니다.
                                                {analysisActive ? ' 진행 중인 분석이 끝난 뒤 다시 시작할 수 있습니다.' : ''}
                                            </span>
                                        </span>
                                        <Button
                                            ref={restartButtonRef}
                                            variant="outline"
                                            className="shrink-0"
                                            aria-describedby="settings-restart-description"
                                            onClick={() => void handleRestartBackend()}
                                            disabled={!canRestartBackend}
                                            title={analysisActive ? '진행 중인 분석이 끝난 뒤 다시 시작할 수 있습니다.' : '분석 기능을 다시 시작합니다.'}
                                        >
                                            <RefreshCw size={16} className={isRestartingBackend ? 'animate-spin' : ''} />
                                            {isRestartingBackend ? '재시작 중' : '재시작'}
                                        </Button>
                                    </div>
                                </div>
                            </div>
                        )}
                    </section>

                    </>}
                </div>
            </div>
        </div>
    );
};
