import { LOCAL_ENGINE_NAME, withJosa } from './brand.ts';
import { requiresLocalEngineUpdate, type LocalEngineConnectionSnapshot } from './localEngineConnection.ts';
import type {
    LocalEnginePairingPhase,
} from './localEngineConnectionCoordinator';
import { isNewerEngineVersion, type LocalEngineRelease } from './localEngineRelease.ts';
import type { LocalEngineLaunchState } from './useLocalEngineLaunch';

export type LocalEngineConnectionScene =
    | 'intro'
    | 'checking'
    | 'unreachable'
    | 'browser-blocked'
    | 'invalid-response'
    | 'pairing-required'
    | 'pairing'
    | 'connected'
    | 'update-available'
    | 'session-ended'
    | 'update-required'
    | 'capability-missing'
    | 'unsupported-platform';

export type LocalEngineConnectionAction =
    | 'probe'
    | 'launch'
    | 'download'
    | 'pair'
    | 'open-code'
    | 'update';

export interface LocalEngineConnectionViewModel {
    scene: LocalEngineConnectionScene;
    tone: 'neutral' | 'info' | 'warning' | 'error' | 'success';
    /** States the step (`…니다`); the writer's status row shows it as the title. */
    title: string;
    /** One line: what to do (`…해 주세요.`). Longer explanations go to `help`. */
    message: string | null;
    /** Behind the row's `?`: only for warnings the first button may not fix. */
    help: string | null;
    /** The fix that sits right beside 분석 시작. */
    primaryAction: LocalEngineConnectionAction | null;
    primaryLabel: string | null;
    primaryDisabled: boolean;
    secondaryAction: LocalEngineConnectionAction | null;
    secondaryLabel: string | null;
    busy: boolean;
    analysisReady: boolean;
    /** The first manual check received no engine response and a verified installer is available. */
    offerFirstInstallHelp?: boolean;
    /** The user already pressed 연결하기 on the first-install card and it did not connect. */
    permissionTried?: boolean;
    /** The user's own check is running, so the browser's prompt may be on screen. */
    promptExpected?: boolean;
    /** The browser will not be asked again until the user presses a button. */
    needsPermission?: boolean;
    /** The engine runs, but the user closed the browser's prompt. */
    promptClosed?: boolean;
    /** The user refused the permission; only the browser's site settings can undo that. */
    permissionDenied?: boolean;
    /** An installed-but-stopped engine may be present even on a new browser. */
    offerManualLaunch?: boolean;
}

export interface GetLocalEngineConnectionViewInput {
    snapshot: LocalEngineConnectionSnapshot;
    pairingPhase: LocalEnginePairingPhase;
    connectionStarted: boolean;
    rememberedBrowser?: boolean;
    launchAvailable?: boolean;
    launchState?: LocalEngineLaunchState;
    installerAvailable?: boolean;
    updateAvailable?: boolean;
    /** False on a device that cannot run the Windows connection program. */
    supportedPlatform?: boolean;
    /** The installer's address could not be loaded, so there is nothing to offer yet. */
    installerLookupFailed?: boolean;
    /** This browser already took the installer, so running it is the next step. */
    installRequested?: boolean;
    latestRelease?: LocalEngineRelease | null;
    /** The user's check is running while the browser may be showing its allow prompt. */
    permissionPromptPending?: boolean;
    /** Why the last browser connection failed, when the coordinator knows. */
    pairingErrorReason?: string;
}

export const ALLOW_PROMPT_HINT = '브라우저가 물으면 ‘허용’을 누르세요.';
const RUN_ENGINE_TITLE = '연결 프로그램을 실행하세요';
const RUN_ENGINE_MESSAGE = `시작 메뉴에서 ‘${LOCAL_ENGINE_NAME}’을 여세요.`;
const NOT_RUNNING_HELP = `Windows 시작 메뉴에서 ${withJosa(LOCAL_ENGINE_NAME, '을/를')} 실행하세요. ${ALLOW_PROMPT_HINT} 회사 정책으로 막히면 관리자에게 문의하세요.`;
const LAUNCH_ALLOW_HINT = '브라우저가 물으면 ‘열기’와 ‘허용’을 누르세요.';
const LAUNCH_FALLBACK_MESSAGE = `시작 메뉴에서 ‘${LOCAL_ENGINE_NAME}’(이전 버전: ‘LMO 회의록 연결’, ‘바로록 연결’)을 열 수도 있습니다.`;

const view = (
    value: Omit<LocalEngineConnectionViewModel, 'help' | 'primaryDisabled' | 'secondaryAction' | 'secondaryLabel' | 'busy' | 'analysisReady'>
        & Partial<LocalEngineConnectionViewModel>,
): LocalEngineConnectionViewModel => ({
    help: null,
    primaryDisabled: false,
    secondaryAction: null,
    secondaryLabel: null,
    busy: false,
    analysisReady: false,
    ...value,
});

export const getLocalEngineConnectionView = ({
    snapshot,
    pairingPhase,
    connectionStarted,
    rememberedBrowser = false,
    launchAvailable = false,
    launchState = 'idle',
    installerAvailable = false,
    updateAvailable = false,
    supportedPlatform = true,
    installerLookupFailed = false,
    installRequested = false,
    latestRelease,
    permissionPromptPending = false,
    pairingErrorReason,
}: GetLocalEngineConnectionViewInput): LocalEngineConnectionViewModel => {
    const analysisReady = snapshot.transport === 'reachable'
        && snapshot.authorization === 'authenticated'
        && snapshot.capabilities.has('analysis')
        && !requiresLocalEngineUpdate(snapshot);
    const installer = installerAvailable
        ? { secondaryAction: 'download' as const, secondaryLabel: '설치 파일' }
        : {};
    const updateView = (ready: boolean): LocalEngineConnectionViewModel | null => {
        if (latestRelease && snapshot.engineVersion && isNewerEngineVersion(latestRelease.version, snapshot.engineVersion)) {
            const installedCore = snapshot.engineVersion.split(/[+-]/)[0];
            const latestCore = latestRelease.version.split(/[+-]/)[0];
            return view({
                scene: 'update-available',
                tone: 'info',
                title: '새 버전이 있습니다',
                message: installedCore === latestCore
                    ? `${snapshot.engineVersion} → ${latestRelease.version}`
                    : `${installedCore} → ${latestCore}`,
                help: `설치된 버전 ${snapshot.engineVersion}, 최신 버전 ${latestRelease.version}. 다운로드한 설치 파일을 실행해 주세요. 설치가 끝나면 자동으로 다시 확인합니다. 분석 중이라면 끝난 뒤 설치해 주세요.`,
                primaryAction: 'update',
                primaryLabel: '업데이트 안내',
                secondaryAction: 'probe',
                secondaryLabel: '다시 확인',
                analysisReady: ready,
            });
        }
        return null;
    };

    if (analysisReady) {
        const update = updateView(true);
        if (update) return update;
        // Model and device checks come next; the writer, not this view, says whether analysis can start.
        return view({
            scene: 'connected',
            tone: 'success',
            title: '연결됨',
            message: null,
            primaryAction: null,
            primaryLabel: null,
            analysisReady: true,
        });
    }

    if (!supportedPlatform && !snapshot.engineVersion) {
        return view({
            scene: 'unsupported-platform',
            tone: 'info',
            title: 'Windows PC에서 이용해 주세요',
            message: '음성 분석은 Windows에서만 할 수 있습니다.',
            primaryAction: null,
            primaryLabel: null,
        });
    }

    // Comes before every other state, and before the first click: while the browser refuses
    // the request, session, pairing or update guidance would send the user to the wrong fix.
    // A background re-check keeps this view; a manual retry clears the flag to show progress.
    // An undecided permission is not shown here: the intro and unreachable views explain it.
    if ((snapshot.blockedBy === 'browser-permission' || snapshot.blockedBy === 'response-blocked')
        && (snapshot.transport === 'unreachable' || snapshot.transport === 'checking')) {
        const permissionDenied = snapshot.blockedBy === 'browser-permission';
        return view({
            scene: 'browser-blocked',
            tone: 'warning',
            title: '브라우저가 연결을 막고 있습니다',
            message: permissionDenied
                ? '주소창 왼쪽 아이콘에서 ‘기기에 있는 앱’을 허용하세요.'
                : '요청을 바꾸는 확장 프로그램을 꺼 주세요.',
            // A response-blocked answer may also come from an older install that does not list
            // this site, so reinstalling stays offered there; a denied permission it cannot fix.
            help: permissionDenied
                ? '주소창 왼쪽의 사이트 정보 아이콘을 누르면 ‘기기에 있는 앱’ 설정이 있습니다. 허용한 뒤에도 같으면 새로고침해 주세요.'
                : `로컬 AI 도우미 같은 확장 프로그램을 끈 뒤 새로고침해 주세요. 계속되면 ${withJosa(LOCAL_ENGINE_NAME, '을/를')} 다시 설치해 주세요.`,
            primaryAction: 'probe',
            primaryLabel: '다시 확인',
            ...(permissionDenied ? { permissionDenied: true } : installer),
        });
    }

    // With an undecided permission, background re-checks are held back without a request,
    // so their brief 'checking' must not flash a spinner over the unreachable guidance.
    const heldBackgroundCheck = snapshot.transport === 'checking' && snapshot.blockedBy === 'permission-prompt';

    // Closing the browser's question ends the wait: connecting is then the next step.
    const permissionUndecided = snapshot.blockedBy === 'permission-prompt';
    if (launchAvailable && launchState === 'launching' && !(permissionUndecided && snapshot.promptClosed)
        && (snapshot.transport === 'checking' || snapshot.transport === 'unreachable')) {
        const askingForAccess = snapshot.blockedBy === 'permission-pending';
        return view({
            scene: 'checking',
            tone: 'neutral',
            title: '연결 프로그램 실행 중',
            // Chrome keeps its question up although the stopped engine has already refused the request.
            message: askingForAccess ? ALLOW_PROMPT_HINT : permissionUndecided ? LAUNCH_ALLOW_HINT : '브라우저가 물으면 프로그램을 열어 주세요.',
            ...(askingForAccess ? { promptExpected: true } : {}),
            primaryAction: null,
            primaryLabel: null,
            primaryDisabled: true,
            busy: true,
        });
    }

    if ((connectionStarted || snapshot.engineVersion) && snapshot.transport === 'checking' && !heldBackgroundCheck
        && pairingPhase !== 'starting' && pairingPhase !== 'completing') {
        return view({
            scene: 'checking',
            tone: 'neutral',
            title: '연결 확인 중',
            message: permissionPromptPending ? ALLOW_PROMPT_HINT : null,
            ...(permissionPromptPending ? { promptExpected: true } : {}),
            primaryAction: null,
            primaryLabel: null,
            primaryDisabled: true,
            busy: true,
        });
    }

    if (requiresLocalEngineUpdate(snapshot)) {
        return view({
            scene: 'update-required',
            tone: 'warning',
            title: `${LOCAL_ENGINE_NAME} 업데이트가 필요합니다`,
            message: '업데이트한 뒤 다시 확인해 주세요.',
            primaryAction: updateAvailable ? 'update' : 'probe',
            primaryLabel: updateAvailable ? '업데이트 안내' : '다시 확인',
            ...(updateAvailable ? { secondaryAction: 'probe' as const, secondaryLabel: '다시 확인' } : {}),
        });
    }

    // A remembered browser only tells us that this browser connected before. Offer execution
    // without assuming the install still exists, and leave the installer as an explicit choice.
    // Once the installer was requested, running that file comes first.
    if (launchAvailable && !installRequested && (snapshot.transport === 'unreachable' || heldBackgroundCheck)
        && !snapshot.promptClosed && (rememberedBrowser || snapshot.engineVersion || launchState === 'unconfirmed')) {
        const connectedBefore = rememberedBrowser || Boolean(snapshot.engineVersion);
        return view({
            scene: 'unreachable',
            tone: 'info',
            // On a new browser a launch that did not answer most likely means there is nothing to launch.
            title: connectedBefore || !installerAvailable ? RUN_ENGINE_TITLE : '연결되지 않았습니다',
            message: !connectedBefore && installerAvailable ? '설치하지 않았다면 먼저 받으세요.'
                : permissionUndecided ? LAUNCH_ALLOW_HINT : LAUNCH_FALLBACK_MESSAGE,
            primaryAction: 'launch',
            primaryLabel: '연결 프로그램 실행',
            ...(installerAvailable ? { secondaryAction: 'download' as const, secondaryLabel: connectedBefore ? '다시 받기' : '연결 프로그램 받기', offerFirstInstallHelp: true } : {}),
        });
    }

    if (snapshot.authorization === 'expired' || snapshot.authorization === 'revoked'
        || pairingPhase === 'expired' || pairingPhase === 'revoked') {
        return view({
            scene: 'session-ended',
            tone: 'warning',
            title: '연결이 만료되었습니다',
            message: '입력 내용은 유지됩니다. 다시 연결해 주세요.',
            primaryAction: 'pair',
            primaryLabel: '다시 연결',
            primaryDisabled: snapshot.transport !== 'reachable',
            secondaryAction: 'probe',
            secondaryLabel: '다시 확인',
        });
    }

    if (pairingPhase === 'starting' || pairingPhase === 'completing' || pairingPhase === 'awaiting-approval') {
        return view({
            scene: 'pairing',
            tone: 'neutral',
            title: '연결 확인 중',
            message: null,
            primaryAction: null,
            primaryLabel: null,
            primaryDisabled: true,
            busy: true,
        });
    }

    if (pairingPhase === 'awaiting-code') {
        const update = snapshot.transport === 'reachable' ? updateView(false) : null;
        if (update) return update;
        return view({
            scene: 'pairing-required',
            tone: 'info',
            title: '이 브라우저를 연결해 주세요',
            message: '연결 창의 일회성 코드를 입력해 주세요.',
            primaryAction: 'open-code',
            primaryLabel: '코드 입력',
        });
    }

    if (snapshot.transport === 'reachable') {
        const update = updateView(false);
        if (update) return update;
    }

    if (pairingPhase === 'error') {
        return view({
            scene: 'pairing-required',
            tone: 'warning',
            title: '연결을 완료하지 못했습니다',
            message: pairingErrorReason || `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중인지 확인해 주세요.`,
            primaryAction: snapshot.transport === 'reachable' ? 'pair' : 'probe',
            primaryLabel: snapshot.transport === 'reachable' ? '다시 연결' : '다시 확인',
        });
    }

    if (snapshot.transport === 'reachable' && snapshot.authorization === 'authenticated') {
        return view({
            scene: 'capability-missing',
            tone: 'warning',
            title: '이 브라우저에 분석 권한이 없습니다',
            message: '다시 연결해 주세요.',
            primaryAction: 'pair',
            primaryLabel: '다시 연결',
        });
    }

    if (snapshot.transport === 'reachable' && snapshot.authorization !== 'authenticated') {
        return view({
            scene: 'pairing-required',
            tone: 'info',
            title: '이 브라우저를 연결해 주세요',
            message: `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중이면 자동으로 연결됩니다.`,
            primaryAction: 'pair',
            primaryLabel: '연결 시작',
            secondaryAction: 'probe',
            secondaryLabel: '다시 확인',
        });
    }

    if (!rememberedBrowser && !snapshot.engineVersion && installerAvailable
        && (snapshot.transport === 'unreachable' || snapshot.transport === 'checking')) {
        // No response alone cannot establish whether the engine is installed.
        // Automatic probes connect once the engine runs, also after the installer was requested here.
        // The download button connects a running engine first; the card shows this action only for a closed prompt.
        const needsPermission = snapshot.blockedBy === 'permission-prompt';
        const promptExpected = snapshot.blockedBy === 'permission-pending';
        return view({
            scene: 'intro',
            tone: 'info',
            title: '연결 프로그램 설치',
            message: needsPermission
                ? connectionStarted
                    ? `설치했다면 ‘${LOCAL_ENGINE_NAME}’을 실행하고, 브라우저가 물으면 ‘허용’을 눌러 주세요.`
                    : null
                : snapshot.transport === 'unreachable'
                    ? `설치했다면 ‘${LOCAL_ENGINE_NAME}’을 실행해 주세요.`
                    : null,
            primaryAction: 'download',
            primaryLabel: '연결 프로그램 받기',
            // A closed question means the engine already runs.
            ...(launchAvailable && !(needsPermission && snapshot.promptClosed) ? { offerManualLaunch: true } : {}),
            ...(needsPermission ? { secondaryAction: 'probe' as const, secondaryLabel: '연결하기' } : {}),
            ...(promptExpected ? { promptExpected: true } : {}),
            ...(needsPermission ? { needsPermission: true } : {}),
            ...(needsPermission && connectionStarted ? { permissionTried: true } : {}),
            ...(needsPermission && snapshot.promptClosed ? { promptClosed: true } : {}),
        });
    }

    // A closed prompt with a running engine means the file is not what is missing. An undecided permission
    // alone does not say so: Chrome asks even when no engine is running.
    const promptJustClosed = connectionStarted && snapshot.blockedBy === 'permission-prompt' && Boolean(snapshot.promptClosed);
    if (installerLookupFailed && !promptJustClosed && !installerAvailable && !rememberedBrowser && !snapshot.engineVersion
        && (snapshot.transport === 'unreachable' || heldBackgroundCheck)) {
        // Someone who already has the file needs the next step, not the missing address.
        if (installRequested) {
            return view({
                scene: 'intro',
                tone: 'info',
                title: '받은 파일을 실행하세요',
                message: snapshot.blockedBy === 'permission-prompt' ? ALLOW_PROMPT_HINT : null,
                primaryAction: 'probe',
                primaryLabel: '연결하기',
            });
        }
        return view({
            scene: 'intro',
            tone: 'warning',
            title: '설치 파일을 불러오지 못했습니다',
            message: '잠시 뒤 다시 시도하세요.',
            primaryAction: 'probe',
            primaryLabel: '다시 시도',
            ...(launchAvailable ? { offerManualLaunch: true } : {}),
        });
    }

    // Something answered with an error: that needs a retry, not the first-visit introduction.
    // A browser that connected before goes straight to 'run the program', with the installer beside it.
    const returning = rememberedBrowser && installerAvailable && (snapshot.transport === 'unreachable' || heldBackgroundCheck);
    if (!connectionStarted && !returning && !snapshot.engineVersion && snapshot.transport !== 'error') {
        // A previous browser approval is a hint, not proof that the engine is still installed.
        if (rememberedBrowser && snapshot.transport === 'unreachable' && !snapshot.blockedBy) {
            return view({
                scene: 'intro',
                tone: 'info',
                title: RUN_ENGINE_TITLE,
                message: RUN_ENGINE_MESSAGE,
                primaryAction: 'probe',
                primaryLabel: '다시 확인',
            });
        }
        // Before any check the page cannot know whether the engine is installed, so it never
        // promises an automatic connection; an undecided permission says what the prompt is for.
        return view({
            scene: 'intro',
            tone: 'info',
            title: installerAvailable ? '이 PC의 연결을 확인해 주세요' : `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 필요합니다`,
            message: snapshot.blockedBy === 'permission-prompt' || snapshot.blockedBy === 'permission-pending'
                ? ALLOW_PROMPT_HINT
                : installerAvailable ? '' : '설치했다면 연결 확인을 눌러 주세요.',
            primaryAction: 'probe',
            primaryLabel: '연결 확인',
            ...(launchAvailable ? { offerManualLaunch: true } : {}),
            ...(!rememberedBrowser && installer),
        });
    }

    if (snapshot.transport === 'unreachable' || heldBackgroundCheck) {
        const offerInstall = !snapshot.engineVersion && installerAvailable;
        if (promptJustClosed) {
            return view({
                scene: 'unreachable',
                offerFirstInstallHelp: offerInstall,
                tone: 'info',
                title: '연결을 허용해 주세요',
                message: ALLOW_PROMPT_HINT,
                needsPermission: true,
                promptClosed: true,
                primaryAction: 'probe',
                primaryLabel: '연결하기',
                ...installer,
            });
        }
        return view({
            scene: 'unreachable',
            offerFirstInstallHelp: offerInstall,
            tone: 'warning',
            title: offerInstall ? RUN_ENGINE_TITLE : '이 PC의 연결 프로그램이 응답하지 않습니다',
            // Undecided permission after a check: the prompt was closed, or nothing answered so
            // Chrome never asked. The page cannot tell which, so it names both fixes.
            ...(snapshot.blockedBy === 'permission-pending' ? { promptExpected: true } : {}),
            ...(snapshot.blockedBy === 'permission-prompt' ? { needsPermission: true, ...(connectionStarted ? { permissionTried: true } : {}) } : {}),
            message: snapshot.blockedBy === 'permission-prompt' || snapshot.blockedBy === 'permission-pending'
                ? `${withJosa(LOCAL_ENGINE_NAME, '을/를')} 실행하고, 브라우저가 물으면 ‘허용’을 눌러 주세요.`
                : RUN_ENGINE_MESSAGE,
            help: NOT_RUNNING_HELP,
            primaryAction: 'probe',
            primaryLabel: '다시 확인',
            ...(launchAvailable && offerInstall ? { offerManualLaunch: true } : {}),
            ...installer,
        });
    }

    return view({
        scene: 'invalid-response',
        tone: 'warning',
        title: '연결 상태를 확인하지 못했습니다',
        message: '잠시 뒤 다시 확인해 주세요.',
        help: `계속되면 Windows 시작 메뉴에서 ${withJosa(LOCAL_ENGINE_NAME, '을/를')} 다시 실행하세요. 그래도 같으면 다시 설치해 주세요.`,
        primaryAction: 'probe',
        primaryLabel: '다시 확인',
    });
};
