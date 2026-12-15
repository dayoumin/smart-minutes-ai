import { BRAND_NAME, LOCAL_ENGINE_NAME, withJosa } from './brand.ts';

export interface ApiErrorInfo {
    message: string;
    detail?: string;
    code?: string;
    retryable?: boolean;
    userAction?: 'retry' | 'open_settings' | string;
    generationKind?: string;
    /** The engine's own Korean sentence for a structured error. Shown only where a caller opts in (N3-WR-1). */
    engineMessage?: string;
}

const API_ERROR_MESSAGES: Record<string, string> = {
    'Output result not found': '분석 원본을 찾지 못했습니다. 음성 파일을 다시 분석해 주세요.',
    'Transcript segments are required': '대화록이 없어 정리할 수 없습니다. 음성 파일을 다시 분석해 주세요.',
    summary_input_changed: '대화록이 바뀌어 이번 정리는 저장하지 않았습니다. 다시 정리해 주세요.',
    summary_model_not_ready: '요약 AI가 준비되지 않았습니다. 대화록은 사용할 수 있고, 설정에서 요약 모델을 준비한 뒤 다시 실행해 주세요.',
    topic_input_changed: '대화록이나 요약이 바뀌어 주제별 정리를 저장하지 않았습니다. 다시 정리해 주세요.',
    speaker_input_changed: '대화록이나 주제별 정리가 바뀌어 참석자별 정리를 저장하지 않았습니다. 다시 정리해 주세요.',
    report_input_changed: '대화록이나 정리 내용이 바뀌어 이번 보고서는 저장하지 않았습니다. 다시 생성해 주세요.',
    summary_content_empty: '전체 요약에 담을 내용이 나오지 않았습니다. 대화록에 주요 발언이 기록됐는지 확인해 주세요.',
    summary_content_conflict: '전체 요약이 대화록과 맞지 않아 저장하지 않았습니다. 대화록의 일정과 수치를 확인해 주세요.',
    topic_generation_empty: '정리된 주제가 없습니다. 대화록에 논의한 안건이 있는지 확인해 주세요.',
    speaker_context_generation_empty: '정리된 발언이 없습니다. 대화록에서 참석자 구분과 각 사람의 발언을 확인해 주세요.',
    meeting_report_generation_empty: '보고서 내용이 비어 있습니다. 전체 요약과 선택한 보고 양식을 확인해 주세요.',
    '저장된 정리 결과가 화면과 다릅니다. 회의록을 다시 열고 시도해 주세요.': '저장된 결과와 화면이 달라 정리를 중단했습니다. 회의록을 다시 열어 최신 내용을 확인해 주세요.',
    'Summary must be generated before meeting report': '기록 정리를 먼저 완료한 뒤 보고서를 생성해 주세요.',
    audio_required_for_diarization: '참석자 구분에 필요한 원본 음성을 찾지 못했습니다. 음성 파일을 다시 분석해 주세요.',
    diarization_model_not_ready: '참석자 구분 모델이 준비되지 않았습니다. 설정에서 모델 준비 상태를 확인해 주세요.',
    diarization_resource_limit: '음성 파일이 너무 길거나 커서 참석자 구분을 실행하지 않았습니다. 대화록은 그대로 사용할 수 있습니다.',
    diarization_already_completed: '이미 참석자 구분이 완료된 대화록입니다.',
    'diarization generation is already running': '참석자 구분이 이미 진행 중입니다.',
    diarization_runtime_error: '참석자 구분 중 문제가 발생했습니다. 원본 음성과 모델 준비 상태를 확인한 뒤 다시 실행해 주세요.',
    duration_limit_exceeded: '2시간 이하의 음성·영상 파일을 선택해 주세요.',
    media_duration_unavailable: '파일 길이를 확인하지 못했습니다. 재생 가능한 음성·영상 파일을 선택해 주세요.',
    analysis_source_active: '같은 파일의 분석이 이미 진행 중입니다. 완료되거나 취소된 뒤 다시 시도해 주세요.',
    invalid_stt_hotwords: '주요 용어를 적용할 수 없습니다. 용어 수나 길이를 줄이거나 음성 인식 모델을 확인해 주세요.',
    stt_hotwords_mismatch: '이전 분석의 적용 용어와 일치하지 않습니다. 새 분석으로 시작해 주세요.',
    'model must be a valid Ollama model name': '요약 모델 이름 형식을 확인해 주세요. 예: gemma4:e2b',
    runtime_missing: '요약 프로그램을 찾지 못했습니다. 설정에서 요약 프로그램을 준비한 뒤 다시 시도해 주세요.',
    runtime_preparing: '요약 프로그램을 준비하고 있습니다. 잠시 후 다시 시도해 주세요.',
    server_unreachable: '요약 프로그램에 연결하지 못했습니다. 프로그램을 다시 실행한 뒤 다시 시도해 주세요.',
    model_missing: '사용할 요약 모델을 찾지 못했습니다. 설정에서 모델을 준비한 뒤 다시 시도해 주세요.',
    // Ollama could not fit the model in RAM/VRAM: a retry fails the same way, the recommended (smaller) model works.
    model_too_large: '메모리가 부족합니다. 다른 프로그램을 닫거나 더 가벼운 모델을 선택해 주세요.',
    request_timeout: '정리 시간이 초과됐습니다. 기존 결과는 그대로입니다. 잠시 후 다시 실행해 주세요.',
    // Timed out with the model split between GPU and CPU: a retry times out again, a lighter model does not.
    model_too_slow: '그래픽 메모리가 부족해 정리 시간이 초과됐습니다. 더 가벼운 모델을 선택해 주세요.',
    invalid_model_response: '정리 결과 형식을 확인하지 못했습니다. 설정에서 다른 요약 모델을 선택해 보세요.',
    generation_cancelled: '정리를 취소했습니다. 기존 결과는 보존되었습니다.',
    generation_disabled: '정리 기능이 꺼져 있습니다. 설정에서 정리 기능을 켠 뒤 다시 시도해 주세요.',
    generation_internal_error: '정리 중 내부 오류가 발생했습니다. 설정에서 요약 프로그램의 실행 상태를 확인해 주세요.',
    // Meeting text stays on this PC: the engine refuses cloud models and an Ollama address on another computer.
    summary_model_not_local: '클라우드 요약 모델은 회의 내용을 외부 서버로 보내므로 사용할 수 없습니다. 설정에서 이 PC에서 실행하는 요약 모델을 선택해 주세요.',
    summary_runtime_not_local: '요약 프로그램(Ollama)이 이 PC가 아닌 다른 컴퓨터에 연결되도록 설정되어 있어 정리하지 않았습니다. 회의 내용은 보내지 않았습니다. 시스템 환경 변수 OLLAMA_HOST를 지운 뒤 PC를 다시 시작해 주세요.',
};

export const isGenerationBusy = (detail?: string) => !!detail && (
    detail === 'generation_busy' || /^(summary|topic_sections|speaker_context_summaries|meeting_report) generation is already running$/.test(detail)
    || /^(Summary is|Topic sections are|Speaker context summaries are|Meeting report is) already being generated$/.test(detail)
    || detail === '이 회의록의 정리가 진행 중입니다. 끝난 뒤 다시 시도해 주세요.'
);
const mapApiErrorDetail = (detail: string): string | undefined => {
    const exactMessage = Object.hasOwn(API_ERROR_MESSAGES, detail) ? API_ERROR_MESSAGES[detail] : undefined;
    if (exactMessage) return exactMessage;
    if (isGenerationBusy(detail)) {
        return '이 회의록을 이미 정리하고 있습니다. 진행 중인 작업이 끝나면 결과를 확인해 주세요.';
    }
    if (detail.startsWith('요약 프로그램(Ollama)을 찾지 못했습니다.')) {
        return '요약 프로그램을 찾지 못했습니다. 설정에서 요약 프로그램을 준비한 뒤 다시 시도해 주세요.';
    }
    if (detail.startsWith('Ollama 모델 상태를 확인하지 못했습니다')) {
        return '요약 모델 상태를 확인하지 못했습니다. 요약 프로그램을 실행한 뒤 다시 확인해 주세요.';
    }
    if (detail.includes('checksum did not match')) {
        return '받은 요약 프로그램 파일을 확인하지 못했습니다. 네트워크 상태를 확인한 뒤 다시 받아 주세요.';
    }
    return undefined;
};

// Persist only known identifiers. Engine messages can contain private text or paths.
export const generationIssueCode = (code?: string): string | undefined =>
    code && /^[a-z_]+$/.test(code) && Object.hasOwn(API_ERROR_MESSAGES, code) ? code : undefined;

export const generationGuidance = (code: string | undefined, fallback: string): string => {
    const known = generationIssueCode(code);
    return known ? API_ERROR_MESSAGES[known] : fallback;
};

export const isSetupIssue = (code?: string) => !!code && [
    'model_missing', 'runtime_missing', 'server_unreachable', 'summary_model_not_ready', 'runtime_preparing',
].includes(code);

export function generationHint(code: string | undefined, text: string, recovered = false) {
    if (recovered && isSetupIssue(code)) {
        return { text: '요약 모델이 준비됐습니다. 이제 다시 실행할 수 있습니다.', tone: 'neutral' as const };
    }
    const review = !!code && ['summary_content_empty', 'summary_content_conflict', 'topic_generation_empty',
        'speaker_context_generation_empty'].includes(code);
    const settings = isSetupIssue(code) || (!!code && ['invalid_model_response', 'model_too_large', 'model_too_slow',
        'generation_disabled', 'summary_model_not_local', 'generation_internal_error'].includes(code));
    const action = review ? 'transcript' : settings && code !== 'runtime_preparing' ? 'settings'
        : code === 'meeting_report_generation_empty' ? 'summary' : undefined;
    const tone = review || code === 'meeting_report_generation_empty' || code === 'generation_busy'
        ? 'neutral' : code === 'generation_internal_error' ? 'error' : 'warning';
    return { text, tone, action } as const;
}

const HANGUL_PATTERN = /[\uAC00-\uD7A3]/;
const BROWSER_FETCH_FAILURE_PATTERN = /^(typeerror: )?(failed to fetch|networkerror when attempting to fetch resource\.?|load failed|network error)$/i;

/** What went wrong, in terms of what the user can do next. */
export type UserErrorCause = 'memory' | 'gpu' | 'unsupported-file' | 'disk-space' | 'engine-disconnected' | 'timeout' | 'other';

export interface UserFacingError {
    cause: UserErrorCause;
    message: string;
}

/** An error that keeps the engine's stable cause code (structured HTTP detail or the analysis stream's `code`). */
export class EngineError extends Error {
    readonly code?: string;

    constructor(message: string, code?: string) {
        super(message);
        this.name = 'EngineError';
        this.code = code || undefined;
    }
}

const CODE_CAUSES: Record<string, UserErrorCause> = {
    insufficient_memory: 'memory',
    gpu_unavailable: 'gpu',
    insufficient_storage: 'disk-space',
    unsupported_media: 'unsupported-file',
    media_duration_unavailable: 'unsupported-file',
    duration_limit_exceeded: 'unsupported-file',
    analysis_stage_timeout: 'timeout',
    request_timeout: 'timeout',
};

// Raw engine, ffmpeg and runtime wording (and our own Korean sentences) that identify a cause.
const TEXT_CAUSES: Array<[RegExp, UserErrorCause]> = [
    [/out of memory|cannot allocate memory|bad_alloc|not enough memory|메모리가 부족/i, 'memory'],
    [/no space left on device|not enough space on the disk|quota.*exceeded|저장 공간이 부족/i, 'disk-space'],
    // After memory: "CUDA failed with error out of memory" is a memory failure, other CUDA run-time failures are the GPU.
    [/cublas|cudnn|cudart|cuda (driver|runtime|error|failed)|no cuda-capable device/i, 'gpu'],
    // Final ffmpeg errors only: stderr also carries warnings (e.g. codec parameters) for files that decode fine.
    [/invalid data found when processing input|does not contain any stream|moov atom not found/i, 'unsupported-file'],
    [/timed? ?out|timeout/i, 'timeout'],
];

const STATUS_CAUSES: Record<number, UserErrorCause> = {
    408: 'timeout',
    413: 'unsupported-file',
    415: 'unsupported-file',
    504: 'timeout',
    507: 'disk-space',
};

type ActionableCause = Exclude<UserErrorCause, 'engine-disconnected' | 'other'>;

const ANALYSIS_CAUSE_MESSAGES: Record<ActionableCause, string> = {
    memory: '이 PC의 메모리가 부족합니다. 다른 프로그램을 닫은 뒤 다시 시도해 주세요.',
    gpu: 'GPU로 분석하지 못했습니다. 설정에서 분석 장치를 CPU로 바꾸면 분석할 수 있습니다.',
    'disk-space': '저장 공간이 부족합니다. 파일을 정리해 공간을 확보한 뒤 다시 시도해 주세요.',
    'unsupported-file': '이 파일은 읽을 수 없습니다. 재생되는 음성·영상 파일을 선택해 주세요.',
    timeout: '응답이 너무 오래 걸려 멈췄습니다. 잠시 뒤 다시 시도해 주세요.',
};

// Second sentence after "…하지 못했습니다." on screens where the first sentence already says what failed.
const NEXT_STEP_BY_CAUSE: Record<ActionableCause, string> = {
    memory: '메모리가 부족하니 다른 프로그램을 닫은 뒤 다시 시도해 주세요.',
    gpu: `GPU를 사용하지 못했습니다. ${withJosa(BRAND_NAME, '을/를')} 다시 실행한 뒤 다시 시도해 주세요.`,
    'disk-space': '저장 공간을 확보한 뒤 다시 시도해 주세요.',
    'unsupported-file': '재생되는 음성·영상 파일인지 확인해 주세요.',
    timeout: '응답이 늦어 멈췄습니다. 잠시 뒤 다시 시도해 주세요.',
};

interface ErrorClassification {
    cause: UserErrorCause;
    /** Already a user sentence (a mapped engine code or our own Korean message), shown as is. */
    ownMessage?: string;
    status?: number;
}

// Korean text is not always ours: Windows localizes OS errors ([WinError 2] 지정된 파일을 찾을 수 없습니다) and the
// engine passes exception text through. Such text keeps its cause but is never shown as is.
const RAW_TEXT_MARKER_PATTERN = /\[(WinError|Errno) -?\d+\]|Traceback|\b[A-Za-z]+Error:|\bfailed:|\b[A-Za-z]:\x5c|\.py\b/;

const causeFromText = (text: string): UserErrorCause | undefined => (
    TEXT_CAUSES.find(([pattern]) => pattern.test(text))?.[1]
);

const classifyError = (error: unknown, codeOverride?: string): ErrorClassification => {
    let code = codeOverride || (error instanceof EngineError ? error.code : undefined);
    const name = typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string'
        ? (error as { name: string }).name
        : '';
    const rawMessage = typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
            ? (error as { message: string }).message
            : '';
    let text = rawMessage.trim();
    // A raw response body (JSON detail) is never shown; read its code or detail instead.
    if (text.startsWith('{')) {
        const info = parseApiErrorBody(text, '');
        code = code || info.code;
        text = info.message || (info.code ? '' : info.detail ?? '');
    }

    const codeCause = code ? CODE_CAUSES[code] : undefined;
    const mapped = (code ? API_ERROR_MESSAGES[code] : undefined) ?? (text ? mapApiErrorDetail(text) : undefined);
    if (mapped) return { cause: codeCause ?? CODE_CAUSES[text] ?? causeFromText(mapped) ?? 'other', ownMessage: mapped };
    // A known code wins over the engine's own (often English) wording.
    if (codeCause) return { cause: codeCause };
    if (name === 'TimeoutError') return { cause: 'timeout' };
    if (name === 'QuotaExceededError') return { cause: 'disk-space' };
    if (BROWSER_FETCH_FAILURE_PATTERN.test(text)) return { cause: 'engine-disconnected' };
    const status = text.match(/^서버 응답 오류: (\d{3})$/);
    if (status) {
        const statusCode = Number(status[1]);
        return { cause: STATUS_CAUSES[statusCode] ?? 'other', status: statusCode };
    }
    const textCause = causeFromText(text);
    if (HANGUL_PATTERN.test(text) && !RAW_TEXT_MARKER_PATTERN.test(text)) return { cause: textCause ?? 'other', ownMessage: text };
    return { cause: textCause ?? 'other' };
};

/**
 * Turns an analysis failure (engine code, server detail, HTTP status, network error, timeout) into its cause
 * and a sentence the user can act on. The failure screen title already says the analysis did not finish.
 */
export const describeAnalysisError = (
    error: unknown,
    options: { desktopApp?: boolean; code?: string } = {},
): UserFacingError => {
    const { cause, ownMessage, status } = classifyError(error, options.code);
    if (ownMessage) return { cause, message: ownMessage };
    if (cause === 'engine-disconnected') {
        return {
            cause,
            message: options.desktopApp
                ? '분석 기능에 연결하지 못했습니다. 앱을 다시 실행한 뒤 다시 시도해 주세요.'
                : `이 PC의 분석 기능에 연결하지 못했습니다. ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중인지 확인한 뒤 다시 시도해 주세요.`,
        };
    }
    if (cause !== 'other') return { cause, message: ANALYSIS_CAUSE_MESSAGES[cause] };
    if (status) {
        return {
            cause,
            message: status >= 500
                ? '분석 중 문제가 생겼습니다. 잠시 뒤 다시 시도해 주세요.'
                : '분석 요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
        };
    }
    return { cause, message: '분석 중 문제가 생겼습니다. 다시 시도해 주세요.' };
};

/** Turns an analysis failure into a sentence the user can act on (see `describeAnalysisError`). */
export const toUserFacingAnalysisError = (raw: string | undefined, options: { desktopApp?: boolean } = {}): string => (
    describeAnalysisError(raw ?? '', options).message
);

/**
 * The sentence for any other failed action: `failed` says what did not happen ("…하지 못했습니다."), and the
 * cause adds the next step. Raw `Failed to fetch`, English engine text and JSON bodies never reach the UI.
 */
export const toUserFacingError = (
    error: unknown,
    failed: string,
    options: { desktopApp?: boolean } = {},
): string => {
    const { cause, ownMessage } = classifyError(error);
    if (ownMessage) return ownMessage;
    if (cause === 'engine-disconnected') {
        return `${failed} ${options.desktopApp ? '앱을 다시 실행한 뒤 다시 시도해 주세요.' : `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중인지 확인해 주세요.`}`;
    }
    return cause === 'other' ? failed : `${failed} ${NEXT_STEP_BY_CAUSE[cause]}`;
};

export const parseApiErrorBody = (body: string, fallback: string): ApiErrorInfo => {
    const normalizedBody = body.trim();
    if (!normalizedBody) return { message: fallback };

    try {
        const parsed = JSON.parse(normalizedBody) as { detail?: unknown };
        if (parsed.detail && typeof parsed.detail === 'object') {
            const structured = parsed.detail as Record<string, unknown>;
            const code = typeof structured.code === 'string' ? structured.code.trim() : '';
            if (!code) return { message: fallback };
            return {
                message: mapApiErrorDetail(code) ?? fallback,
                detail: code,
                code,
                retryable: typeof structured.retryable === 'boolean' ? structured.retryable : undefined,
                userAction: typeof structured.user_action === 'string' ? structured.user_action : undefined,
                generationKind: typeof structured.generation_kind === 'string' ? structured.generation_kind : undefined,
                engineMessage: typeof structured.message === 'string' && structured.message.trim() ? structured.message.trim() : undefined,
            };
        }
        const detail = typeof parsed.detail === 'string' ? parsed.detail.trim() : '';
        if (!detail) return { message: fallback };
        if (detail === API_ERROR_MESSAGES.summary_input_changed) {
            return { message: detail, detail, code: 'summary_input_changed' };
        }
        return {
            message: mapApiErrorDetail(detail) ?? fallback,
            detail,
        };
    } catch {
        return {
            message: mapApiErrorDetail(normalizedBody) ?? fallback,
            detail: normalizedBody,
        };
    }
};

export const readApiErrorInfo = async (response: Response, fallback: string): Promise<ApiErrorInfo> => {
    const body = await response.text().catch(() => '');
    return parseApiErrorBody(body, fallback);
};

export const readApiErrorMessage = async (response: Response, fallback: string): Promise<string> => (
    (await readApiErrorInfo(response, fallback)).message
);
