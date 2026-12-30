import { ANALYSIS_DURATION_LIMIT_MESSAGE, ANALYSIS_DURATION_LIMIT_TITLE } from './analysisMediaLimit.ts';
import { BRAND_NAME, LOCAL_ENGINE_NAME, withJosa } from './brand.ts';
import type {
    LocalEngineConnectionAction,
    LocalEngineConnectionViewModel,
} from './localEngineConnectionView';

// The new-meeting action row: one status line beside 분석 시작 that names the first blocked step
// (connection → readiness → analysis-start conditions → required fields), plus the buttons that fix
// that step. Only the web connection build has the connection step; the desktop app names its engine
// 분석 기능 and offers 문제 해결 where the web shows `?`.

export type WriterStatusActionKind =
    | LocalEngineConnectionAction
    | 'speech-model'
    | 'models'
    | 'device'
    | 'diarization'
    | 'recheck-readiness'
    /** The user's own connection check, then a fresh readiness round. */
    | 'recheck-engine'
    /** Opens the runtime's connection help or native restart section in Settings. */
    | 'troubleshoot'
    /** Opens the file picker. */
    | 'choose-file'
    /** Asks the engine again how the saved analyses stand. */
    | 'refresh-analysis-status';
// Keep the display label separate from the action so each problem retains its own destination.

export interface WriterStatusAction {
    kind: WriterStatusActionKind;
    label: string;
    disabled?: boolean;
}

export const isWriterSetupRow = (row: WriterStatusRow): boolean =>
    row.state === 'intro' || row.state === 'unsupported-platform' || Boolean(row.permissionDenied) || row.state === 'unreachable' || row.state === 'checking' || row.state === 'pairing' || row.stage === 'ready';

export const getWriterVisibleActions = (row: WriterStatusRow): WriterStatusAction[] => {
    if (row.state === 'intro' && row.actions.some(action => action.kind === 'download')) {
        return [...row.actions].sort((a, b) => Number(b.kind === 'download') - Number(a.kind === 'download'));
    }
    if (row.state === 'intro' || row.state === 'unreachable') {
        const priority = (action: WriterStatusAction) => Number(action.kind === 'probe' || action.kind === 'launch');
        return [...row.actions].sort((a, b) => priority(b) - priority(a));
    }
    if (isWriterSetupRow(row)) return row.actions;
    const speechSetup = row.actions.find(candidate => candidate.kind === 'speech-model');
    if (speechSetup) return [speechSetup];
    const action = row.actions.find(candidate => candidate.kind === 'troubleshoot')
        ?? [...row.actions].reverse().find(candidate => !candidate.disabled)
        ?? row.actions.at(-1);
    return action ? [{ ...action, label: '문제해결' }] : [];
};

export interface WriterStatusRow {
    stage: 'connection' | 'readiness' | 'input' | 'ready';
    /** Stable name of the state, exposed as data-state for tests and screenshots. */
    state: string;
    tone: 'neutral' | 'info' | 'warning' | 'error' | 'success';
    busy: boolean;
    title: string;
    message: string | null;
    /** Set when form fields point at the message (or the title, without one) with aria-describedby. */
    messageId?: string;
    offerFirstInstallHelp?: boolean;
    /** 연결하기 was pressed without connecting, so the card must not repeat the same text. */
    permissionTried?: boolean;
    /** The user's own check is running, so the browser's prompt may be on screen. */
    promptExpected?: boolean;
    /** The prompt was closed, so connecting needs the user's own press. */
    needsPermission?: boolean;
    /** The engine runs, but the user closed the browser's prompt. */
    promptClosed?: boolean;
    /** The permission was refused; the row says where to allow it. */
    permissionDenied?: boolean;
    offerManualLaunch?: boolean;
    help: string | null;
    /** In visual order; the last one sits right beside 분석 시작. */
    actions: WriterStatusAction[];
    /** 분석 시작 stays unavailable while this row explains why. */
    blocksStart: boolean;
}

/** What the form itself still blocks, checked once the engine is connected and ready. */
export interface WriterInputState {
    /**
     * The selected resume draft cannot continue: its run is still going elsewhere, it already finished
     * (its result is a saved meeting), or nothing is left to reuse.
     */
    resumeModelLabel?: string;
    resumeUnavailable?: 'running' | 'completed' | 'nano-unsupported' | 'nano-missing' | 'unavailable' | null;
    /** The chosen file is already being analyzed by another run. */
    sameFileRunning?: boolean;
    /** Another run, or a cancelled one still being cleaned up, holds the engine. */
    otherAnalysisRunning?: boolean;
    /** Browser metadata says the chosen file is over the length limit. */
    fileTooLong?: boolean;
    /** A resume draft is selected and its file is not chosen yet, or a different file is. */
    resumeFile?: { sourceFilename: string; problem: 'missing' | 'mismatch' } | null;
    /** Empty required fields after 분석 시작 was pressed, in screen order; empty while nothing was attempted. */
    missingRequired?: string[];
}

/** The required-field list's id; the empty fields point at it with aria-describedby. */
export const WRITER_REQUIRED_FIELDS_MESSAGE_ID = 'writer-form-error';
export const WRITER_FILE_FIELD_LABEL = '영상·음성 파일';

const describeMissingFields = (labels: readonly string[]): string => {
    const onlyFile = labels.length === 1 && labels[0] === WRITER_FILE_FIELD_LABEL;
    return `${withJosa(labels.join(', '), '을/를')} ${onlyFile ? '선택하세요' : '입력하세요'}`;
};

export type WriterReadinessState = 'checking' | 'server-waiting' | 'ready' | 'missing-models' | 'error';

export interface WriterMissingModel {
    key: string;
    label: string;
    downloadable?: boolean;
}

export interface SelectWriterStatusRowInput {
    /** The web connection build's connection step; null where there is none (desktop app, development UI). */
    connection: LocalEngineConnectionViewModel | null;
    /** Desktop app copy: 분석 기능, 문제 해결 instead of `?`, and nothing to download for a reinstall. */
    desktopApp?: boolean;
    /** Opens Settings at connection help (web) or restart (desktop). */
    canOpenTroubleshooting?: boolean;
    /** Development UI without the connection step: the engine refused the request until this browser connects. */
    connectionCheckRequired?: boolean;
    readinessState: WriterReadinessState;
    /** The engine's own reason when readiness could not be confirmed; shown behind `?`. */
    readinessMessage: string;
    /** The readiness check has gone 45s without an answer from the engine (only while it is checking). */
    readinessNoResponse?: boolean;
    /** Required models that are not installed. */
    missingModels: WriterMissingModel[];
    /** Whether the selected speech model can be received inline, including optional alternatives. */
    speechModelDownloadAvailable?: boolean;
    /** 참석자 구분까지 이어서 실행 is on. */
    diarizationDuringAnalysis: boolean;
    diarizationModelMissing?: boolean;
    /** The selected analysis device is a GPU this PC cannot use. */
    gpuUnavailable: boolean;
    installerAvailable: boolean;
    canOpenModelSettings: boolean;
    canOpenAnalysisSettings: boolean;
    /** An engine update was downloaded here and the new version has not answered yet (web only). */
    updateInstalling?: boolean;
    input?: WriterInputState;
}

/** While a downloaded update is installing, losing the engine is expected rather than a fault. */
const UPDATE_INSTALL_STATES = new Set(['no-response', 'unreachable', 'readiness-error']);

// Short names for the list under 모델을 받아야 분석할 수 있습니다 (음성 인식, 참석자 구분).
const getShortModelLabel = (model: WriterMissingModel): string => {
    if (model.key === 'stt_faster_whisper') return '음성 인식';
    if (model.key === 'diarization') return '참석자 구분';
    return model.label;
};

const connectionRow = (connection: LocalEngineConnectionViewModel): WriterStatusRow => {
    const actions: WriterStatusAction[] = [];
    if (connection.secondaryAction && connection.secondaryLabel) {
        actions.push({ kind: connection.secondaryAction, label: connection.secondaryLabel });
    }
    if (connection.primaryAction && connection.primaryLabel) {
        actions.push({ kind: connection.primaryAction, label: connection.primaryLabel, disabled: connection.primaryDisabled });
    }
    return {
        stage: 'connection',
        state: connection.scene,
        tone: connection.tone,
        busy: connection.busy,
        title: connection.title,
        message: connection.message,
        help: connection.help,
        actions,
        blocksStart: true,
        ...(connection.permissionTried ? { permissionTried: true } : {}),
        ...(connection.promptExpected ? { promptExpected: true } : {}),
        ...(connection.needsPermission ? { needsPermission: true } : {}),
        ...(connection.promptClosed ? { promptClosed: true } : {}),
        ...(connection.permissionDenied ? { permissionDenied: true } : {}),
        ...(connection.offerManualLaunch ? { offerManualLaunch: true } : {}),
    };
};

const readinessRow = (
    value: Omit<WriterStatusRow, 'stage' | 'busy' | 'help' | 'blocksStart'> & Partial<WriterStatusRow>,
): WriterStatusRow => ({ stage: 'readiness', busy: false, help: null, blocksStart: true, ...value });

// The desktop app has no `?`: a block that may outlast its first fix offers 문제 해결 (restart) instead, on the
// far side of that fix so the fix stays right beside 분석 시작.
const withTroubleshooting = (row: WriterStatusRow, input: SelectWriterStatusRowInput): WriterStatusRow => {
    if (!input.desktopApp) return row;
    const troubleshoot: WriterStatusAction[] = input.canOpenTroubleshooting ? [{ kind: 'troubleshoot', label: '문제 해결' }] : [];
    return { ...row, help: null, actions: [...troubleshoot, ...row.actions] };
};

const selectReadinessRow = (input: SelectWriterStatusRowInput): WriterStatusRow | null => {
    const recheck: WriterStatusAction = { kind: 'recheck-readiness', label: '다시 확인' };
    switch (input.readinessState) {
        case 'ready':
            return null;
        case 'checking':
        case 'server-waiting':
            if (input.readinessNoResponse && input.desktopApp) {
                // The app starts its own engine; a first start can take minutes, and 문제 해결 holds the restart.
                return readinessRow({
                    state: 'no-response',
                    tone: 'warning',
                    title: '분석 기능이 아직 준비되지 않았습니다',
                    message: '첫 실행은 몇 분 걸릴 수 있습니다.',
                    actions: input.canOpenTroubleshooting ? [{ kind: 'troubleshoot', label: '문제 해결' }] : [],
                });
            }
            if (input.readinessNoResponse) {
                return readinessRow({
                    state: 'no-response',
                    tone: 'warning',
                    title: `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 응답하지 않습니다`,
                    message: '연결 프로그램 실행 후 ‘다시 확인’을 눌러 주세요.',
                    help: `Windows 시작 메뉴에서 ${withJosa(LOCAL_ENGINE_NAME, '을/를')} 실행하세요. 이미 실행 중이면 종료 후 다시 실행해 주세요.`,
                    actions: [{ kind: 'recheck-engine', label: '다시 확인' }],
                });
            }
            return readinessRow({
                state: 'readiness-checking',
                tone: 'neutral',
                busy: true,
                title: input.desktopApp ? '분석 기능 준비 중' : '분석 준비 확인 중',
                message: null,
                actions: [],
            });
        case 'error':
            if (input.connectionCheckRequired && !input.connection) {
                // Development UI: a re-check gets the same refusal; checking the connection hands the row to the
                // connection step, as in the web connection build.
                return readinessRow({
                    state: 'connection-check-required',
                    tone: 'warning',
                    title: '연결 상태를 확인해야 합니다',
                    message: '연결 확인을 눌러 주세요.',
                    actions: [{ kind: 'recheck-engine', label: '연결 확인' }],
                });
            }
            return withTroubleshooting(readinessRow({
                state: 'readiness-error',
                tone: 'warning',
                title: '분석 준비 상태를 확인하지 못했습니다',
                message: '잠시 뒤 다시 확인해 주세요.',
                help: input.readinessMessage || null,
                actions: [recheck],
            }), input);
        case 'missing-models':
            break;
    }

    const missing = input.missingModels;
    if (input.speechModelDownloadAvailable ?? missing.some(model => model.key === 'stt_faster_whisper' && model.downloadable)) {
        return readinessRow({
            state: 'models-missing',
            tone: 'info',
            title: input.canOpenModelSettings ? '음성 인식 모델 받기' : '음성 인식 모델 필요',
            message: input.canOpenModelSettings ? '음성을 텍스트로 바꿉니다.' : null,
            actions: input.canOpenModelSettings ? [{ kind: 'speech-model', label: '음성 인식 모델 받기' }] : [],
        });
    }
    // A model Settings can download is fixed first, even when the GPU is also unusable.
    if (missing.some(model => model.downloadable)) {
        return readinessRow({
            state: 'models-missing',
            tone: 'info',
            title: '모델을 받아야 분석할 수 있습니다',
            message: [...new Set(missing.map(getShortModelLabel))].join(', '),
            actions: input.canOpenModelSettings ? [{ kind: 'models', label: '모델 받기' }] : [],
        });
    }
    if (missing.length > 0) {
        // Only the diarization model is missing and 참석자 구분까지 이어서 실행 requires it: turning that off is the fix.
        if (input.diarizationDuringAnalysis && input.canOpenAnalysisSettings
            && missing.every(model => model.key === 'diarization')) {
            return readinessRow({
                state: 'diarization-model-missing',
                tone: 'warning',
                title: '참석자 구분 모델이 없습니다',
                message: '이어서 실행을 끄면 대화록부터 만들 수 있습니다.',
                actions: [{ kind: 'diarization', label: '참석자 구분 설정' }],
            });
        }
        // The web reinstalls the downloaded connection program; the desktop app is reinstalled whole, from no link here.
        return readinessRow({
            state: 'models-reinstall',
            tone: 'error',
            title: '필요한 모델이 없어 분석을 시작할 수 없습니다',
            message: `${withJosa(input.desktopApp ? BRAND_NAME : LOCAL_ENGINE_NAME, '을/를')} 다시 설치해 주세요.`,
            actions: input.installerAvailable && !input.desktopApp ? [{ kind: 'download', label: '설치 파일' }] : [],
        });
    }
    if (input.gpuUnavailable) {
        return readinessRow({
            state: 'gpu-unavailable',
            tone: 'warning',
            title: 'GPU를 쓸 수 없습니다',
            message: '분석 장치를 CPU로 바꿔 주세요.',
            actions: input.canOpenAnalysisSettings ? [{ kind: 'device', label: '분석 장치 설정' }] : [],
        });
    }
    // Not ready for a reason the engine only describes in words (its first error).
    return withTroubleshooting(readinessRow({
        state: 'readiness-blocked',
        tone: 'warning',
        title: '분석을 시작할 수 없습니다',
        message: '잠시 뒤 다시 확인해 주세요.',
        help: input.readinessMessage || null,
        actions: [recheck],
    }), input);
};

const inputRow = (
    value: Omit<WriterStatusRow, 'stage' | 'busy' | 'help' | 'blocksStart'> & Partial<WriterStatusRow>,
): WriterStatusRow => ({ stage: 'input', busy: false, help: null, blocksStart: true, ...value });

// Analysis-start conditions, then required fields. A selected draft that cannot continue and the same file
// already running come first: they are the specific form of another analysis holding the engine.
const selectInputRow = (state: WriterInputState | undefined): WriterStatusRow | null => {
    if (!state) return null;
    const chooseFile: WriterStatusAction = { kind: 'choose-file', label: '다른 파일 선택' };
    if (state.resumeUnavailable === 'completed') {
        // Nothing went wrong: the run finished elsewhere and its meeting is saved, so do not suggest analyzing again.
        return inputRow({
            state: 'resume-completed',
            tone: 'info',
            title: '이 분석은 이미 끝났습니다',
            message: '결과는 회의록에서 확인해 주세요.',
            actions: [],
        });
    }
    if (state.resumeUnavailable === 'nano-unsupported') {
        return inputRow({
            state: 'resume-unavailable',
            tone: 'error',
            title: `이 기록은 ${state.resumeModelLabel ?? 'Nano'}로만 이어갈 수 있습니다`,
            message: '새 분석에서 모델을 바꿀 수 있습니다.',
            messageId: 'writer-nano-resume-requirement',
            actions: [],
        });
    }
    if (state.resumeUnavailable === 'nano-missing') {
        return inputRow({
            state: 'resume-unavailable',
            tone: 'error',
            title: '',
            message: null,
            actions: [],
        });
    }
    if (state.resumeUnavailable) {
        return inputRow({
            state: 'resume-unavailable',
            tone: 'error',
            title: '이전 분석을 이어서 진행할 수 없습니다',
            message: state.resumeUnavailable === 'running'
                ? '진행이 끝나거나 중단된 뒤 이어갈 수 있습니다.'
                : '새 분석으로 시작할 수 있습니다.',
            actions: [],
        });
    }
    if (state.sameFileRunning) {
        return inputRow({
            state: 'same-file-running',
            tone: 'info',
            title: '같은 파일 분석이 이미 진행 중입니다',
            message: '먼저 상태를 확인해 주세요.',
            actions: [{ kind: 'refresh-analysis-status', label: '상태 확인' }],
        });
    }
    if (state.otherAnalysisRunning) {
        // The way to the running analysis is the sidebar's 분석 중 card, so there is no button here.
        return inputRow({
            state: 'other-analysis',
            tone: 'info',
            title: '진행 중인 분석이 있습니다',
            message: '끝나면 새 회의록을 분석할 수 있습니다.',
            actions: [],
        });
    }
    if (state.fileTooLong) {
        return inputRow({
            state: 'file-too-long',
            tone: 'warning',
            title: ANALYSIS_DURATION_LIMIT_TITLE,
            message: ANALYSIS_DURATION_LIMIT_MESSAGE,
            actions: [chooseFile],
        });
    }
    if (state.resumeFile?.problem === 'missing') {
        return inputRow({
            state: 'resume-choose-file',
            tone: 'info',
            title: '이어서 분석할 파일을 선택해 주세요',
            message: state.resumeFile.sourceFilename,
            actions: [{ kind: 'choose-file', label: '파일 선택' }],
        });
    }
    if (state.resumeFile?.problem === 'mismatch') {
        return inputRow({
            state: 'resume-other-file',
            tone: 'warning',
            title: '선택한 파일이 다릅니다',
            message: `${state.resumeFile.sourceFilename} 파일을 다시 선택해 주세요.`,
            actions: [chooseFile],
        });
    }
    if (state.missingRequired && state.missingRequired.length > 0) {
        // Checked when 분석 시작 is pressed, so the button stays available; the list shrinks as fields fill.
        return inputRow({
            state: 'required-fields',
            tone: 'error',
            title: describeMissingFields(state.missingRequired),
            message: null,
            messageId: WRITER_REQUIRED_FIELDS_MESSAGE_ID,
            actions: [],
            blocksStart: false,
        });
    }
    return null;
};

export const selectWriterStatusRow = (input: SelectWriterStatusRowInput): WriterStatusRow => {
    const inputStatus = selectInputRow(input.input);
    const nanoResumeBlocked = (input.input?.resumeUnavailable === 'nano-unsupported' || input.input?.resumeUnavailable === 'nano-missing')
        && (input.readinessState === 'ready' || input.readinessState === 'missing-models');
    const row = input.connection && !input.connection.analysisReady
        ? connectionRow(input.connection)
        : (nanoResumeBlocked ? inputStatus : selectReadinessRow(input)) ?? inputStatus ?? (input.connection ? {
            stage: 'ready',
            state: 'ready',
            tone: 'success',
            busy: false,
            title: '',
            message: null,
            help: null,
            actions: [],
            blocksStart: false,
        } : {
            // The desktop and development UI also reach this state only after readiness succeeds.
            stage: 'ready',
            state: 'ready',
            tone: 'success',
            busy: false,
            title: '',
            message: null,
            help: null,
            actions: [],
            blocksStart: false,
        });
    if (row.state === 'ready' && input.desktopApp && input.diarizationDuringAnalysis && input.diarizationModelMissing) {
        return {
            ...row,
            state: 'ready-without-diarization',
            tone: 'warning',
            title: '참석자 구분 모델이 없습니다',
            message: '분석을 시작하면 대화록을 만들 수 있습니다.',
        };
    }
    if (row.state === 'ready' && input.connection?.scene === 'update-available') {
        return {
            ...connectionRow(input.connection),
            stage: 'ready',
            blocksStart: false,
        };
    }
    if (input.updateInstalling && !input.desktopApp && UPDATE_INSTALL_STATES.has(row.state)) {
        return {
            ...row,
            tone: 'info',
            busy: true,
            // The page cannot see the installer run, so it says it is waiting rather than installing.
            title: '업데이트 설치를 기다리고 있습니다',
            message: '설치가 끝나면 자동으로 다시 연결합니다.',
            help: null,
            actions: input.canOpenTroubleshooting ? [{ kind: 'troubleshoot', label: '연결 문제 해결' }] : [],
        };
    }
    if (input.canOpenTroubleshooting
        && (row.state === 'models-reinstall' || row.state === 'update-required')) {
        return { ...row, help: null, actions: [{ kind: 'troubleshoot', label: '문제해결' }] };
    }
    if (row.permissionDenied) return { ...row, help: null };
    if (row.state === 'unreachable' && !input.desktopApp && input.connection?.offerFirstInstallHelp) {
        // One thing to do, and the installer for a PC where the program is gone.
        return {
            ...row,
            help: null,
            actions: [
                ...row.actions.filter(action => action.kind === 'probe' || action.kind === 'launch'),
                { kind: 'download', label: input.connection.primaryAction === 'launch' && input.connection.secondaryLabel || '다시 받기' },
            ],
            offerFirstInstallHelp: true,
        };
    }
    if (!input.desktopApp && input.canOpenTroubleshooting
        && ['no-response', 'readiness-error', 'readiness-blocked', 'unreachable', 'invalid-response', 'browser-blocked'].includes(row.state)) {
        return {
            ...row,
            message: row.state === 'no-response'
                ? '프로그램이 실행되면 자동으로 다시 연결합니다.'
                : row.state === 'readiness-error' || row.state === 'readiness-blocked'
                    ? '연결과 모델 준비 상태를 확인해 주세요.'
                    : row.message,
            help: null,
            actions: [
                { kind: 'troubleshoot', label: '연결 문제 해결' },
                ...(row.state === 'unreachable' ? row.actions.filter(action => action.kind === 'probe' || action.kind === 'launch') : []),
            ],
        };
    }
    return row;
};
