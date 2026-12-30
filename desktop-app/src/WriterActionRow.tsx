import React from 'react';
import {
    AlertTriangle,
    CheckCircle2,
    CircleHelp,
    Download,
    Info,
    Link2,
    Loader2,
    Play,
    RefreshCw,
    Settings,
    Upload,
    Square,
    XCircle,
} from 'lucide-react';
import { LOCAL_ENGINE_NAME } from './brand';
import { Button, ProgressBar, TooltipIconButton } from './components/common';
import { ALLOW_PROMPT_HINT } from './localEngineConnectionView';
import { getSpeechModelDownloadControls, type SpeechModelDownload } from './modelDownload';
import { useUpdateControls } from './UpdateContext';
import { getWriterVisibleActions, isWriterSetupRow, type WriterStatusAction, type WriterStatusRow } from './writerStatusRow';

interface WriterActionRowProps {
    row: WriterStatusRow;
    statusRef: React.Ref<HTMLDivElement>;
    onAction: (action: WriterStatusAction) => void;
    installerUrl?: string;
    installerBytes?: number;
    updateUrl?: string;
    /** The readiness re-check is running (its button spins instead of changing its label). */
    recheckingReadiness?: boolean;
    /** The saved analyses are being checked again (상태 확인 spins the same way). */
    refreshingAnalysisStatus?: boolean;
    speechModelLabel?: string;
    speechDownload?: Pick<SpeechModelDownload, 'status' | 'pending' | 'error' | 'checkingPreviousDownload'>;
    /** Set while the summary program is missing: 모델 받기 receives it after the model. 0 when its size is unknown. */
    summaryProgramBytes?: number;
    /** Start/resume appears last only after file selection and blocking issues are resolved. */
    children: React.ReactNode;
}

const StatusIcon: React.FC<{ row: WriterStatusRow }> = ({ row }) => {
    if (row.busy) return <Loader2 size={16} className="animate-spin motion-reduce:animate-none" />;
    if (row.tone === 'success') return <CheckCircle2 size={16} />;
    if (row.tone === 'warning') return <AlertTriangle size={16} />;
    if (row.tone === 'error') return <XCircle size={16} />;
    return <Info size={16} />;
};

const actionIcon = (action: WriterStatusAction, spinning: boolean, problem: boolean) => {
    if (problem) return <Settings size={15} className={spinning ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />;
    switch (action.kind) {
        case 'download':
        case 'update':
        case 'speech-model':
        case 'models':
            return <Download size={15} aria-hidden="true" />;
        case 'pair':
        case 'open-code':
            return <Link2 size={15} aria-hidden="true" />;
        case 'launch':
            return <Play size={15} aria-hidden="true" />;
        case 'device':
        case 'diarization':
        case 'troubleshoot':
            return <Settings size={15} aria-hidden="true" />;
        case 'choose-file':
            return <Upload size={15} aria-hidden="true" />;
        default:
            return <RefreshCw size={15} className={spinning ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />;
    }
};

// The new-meeting action row: one status line naming the first blocked step, the buttons that fix it,
// then 분석 시작 when available. The line is the only live region and stays mounted even when it has nothing to say
// (desktop app and development UI once ready). Details live at the recovery destination.
export const WriterActionRow: React.FC<WriterActionRowProps> = ({
    row,
    statusRef,
    onAction,
    installerUrl,
    installerBytes,
    updateUrl,
    recheckingReadiness = false,
    refreshingAnalysisStatus = false,
    speechDownload,
    summaryProgramBytes,
    speechModelLabel,
    children,
}) => {
    const { openGuide, firstInstallDownloadRequested, startFirstInstall, firstInstallChecking, firstInstallWaiting, firstInstallHeld, installerNotice } = useUpdateControls();
    const installHelp = React.useRef<HTMLDivElement>(null);
    const installHelpId = React.useId();
    const [installHelpOpen, setInstallHelpOpen] = React.useState(false);
    React.useEffect(() => {
        if (!installHelpOpen) return;
        // The popup is placed once, so it must not stay behind when the page moves under it.
        const close = () => installHelp.current?.hidePopover();
        const closeOnPageScroll = (event: Event) => {
            if (event.target instanceof Node && installHelp.current?.contains(event.target)) return;
            close();
        };
        window.addEventListener('scroll', closeOnPageScroll, true);
        window.addEventListener('resize', close);
        return () => {
            window.removeEventListener('scroll', closeOnPageScroll, true);
            window.removeEventListener('resize', close);
        };
    }, [installHelpOpen]);
    // Coming back from the installer is when connecting becomes the next step. A reload counts too, and so does
    // a minute's wait, because the installer can also be run without leaving this window.
    const [backFromInstaller, setBackFromInstaller] = React.useState(firstInstallDownloadRequested);
    React.useEffect(() => {
        if (!firstInstallDownloadRequested) return;
        let leftAt: number | null = null;
        let returned: number | undefined;
        const leave = () => { leftAt ??= Date.now(); };
        // A click on the browser's own prompt also takes the focus, but only for a moment.
        const comeBack = () => {
            // The click that brings the window back lands first; changing the card under it would press another button.
            if (leftAt !== null && Date.now() - leftAt >= 3000) returned = window.setTimeout(() => setBackFromInstaller(true), 500);
            leftAt = null;
        };
        // Chrome reports a minimized window only through its visibility.
        const visibility = () => (document.hidden ? leave() : comeBack());
        window.addEventListener('blur', leave);
        window.addEventListener('focus', comeBack);
        document.addEventListener('visibilitychange', visibility);
        const waited = window.setTimeout(() => setBackFromInstaller(true), 60_000);
        return () => {
            window.clearTimeout(waited);
            window.clearTimeout(returned);
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('blur', leave);
            window.removeEventListener('focus', comeBack);
        };
    }, [firstInstallDownloadRequested]);
    // Decided once: opening the help later must not take the button away again.
    const [connectReady, setConnectReady] = React.useState(backFromInstaller);
    if (backFromInstaller && !installHelpOpen && !connectReady) setConnectReady(true);
    const problem = !isWriterSetupRow(row);
    const speechSetup = row.actions.some(action => action.kind === 'speech-model');
    const modelStatus = speechSetup ? speechDownload?.status : null;
    const { active: speechDownloadActive, pending: speechDownloadPending, failed: speechDownloadFailed, label: speechActionLabel } =
        getSpeechModelDownloadControls(speechSetup ? speechDownload : undefined);
    const offerDownload = speechSetup && speechActionLabel === '모델 받기';
    const speechActionName = offerDownload ? `${speechModelLabel ? `${speechModelLabel} ` : ''}음성 인식 모델 받기` : `음성 인식 모델 ${speechActionLabel}`;
    const progress = modelStatus?.progress_percent;
    const paused = modelStatus?.status === 'cancelled';
    const percent = typeof progress === 'number' && Number.isFinite(progress) && progress >= 0
        ? Math.min(100, Math.round(progress * 10) / 10) : null;
    const hasProgress = percent !== null && percent > 0;
    const title = modelStatus?.status === 'cancelling' ? '중지 중' : speechDownloadActive ? '모델 받는 중'
        : paused ? (percent !== null ? `${percent}%에서 중지됨` : '모델 받기 중지됨')
            : speechDownloadFailed ? '모델 받기 실패' : row.title;
    const firstInstall = row.state === 'intro' && Boolean(installerUrl) && row.actions.some(action => action.kind === 'download');
    const offersInstall = firstInstall || Boolean(row.offerFirstInstallHelp && installerUrl);
    const launchRecovery = row.actions.some(action => action.kind === 'launch');
    const installRequested = offersInstall && firstInstallDownloadRequested && !launchRecovery;
    // Chrome asked when the installer was requested. Until that is answered, only this button may ask again.
    const needsAllow = offersInstall && Boolean(row.needsPermission);
    const allowNext = needsAllow && (Boolean(row.promptClosed)
        || (installRequested ? connectReady || Boolean(row.permissionTried) : firstInstallHeld === 'prompt-closed'));
    const installChecking = offersInstall && firstInstallChecking;
    const awaitingAllow = installChecking && firstInstallWaiting && Boolean(row.promptExpected);
    const held = offersInstall && !installRequested ? firstInstallHeld : null;
    // 연결하기 waits for the prompt as long as it stays open; by then it was probably overlooked.
    const askingNow = row.state === 'checking' && Boolean(row.promptExpected);
    const [promptOverlooked, setPromptOverlooked] = React.useState(false);
    React.useEffect(() => {
        if (!askingNow) return;
        const timer = window.setTimeout(() => setPromptOverlooked(true), 10_000);
        return () => {
            window.clearTimeout(timer);
            setPromptOverlooked(false);
        };
    }, [askingNow]);
    const promptPlace = '주소창 아래 창에서 ‘허용’을 누르세요.';
    const allowHint = ALLOW_PROMPT_HINT;
    const installCopy = firstInstall ? { title: '연결 프로그램 설치', message: `처음 한 번만 설치합니다.${installerBytes ? ` 약 ${Math.round(installerBytes / 1e6)}MB` : ''}` } : { title: row.title, message: row.message };
    // The setup card says one thing to do and at most one line under it.
    const setup = promptOverlooked ? { title: '허용을 기다리고 있습니다', message: promptPlace }
        : !offersInstall ? null
        : awaitingAllow ? { title: '허용을 기다리고 있습니다', message: promptPlace }
        : installChecking ? { title: installCopy.title, message: row.promptExpected ? allowHint : '연결을 확인하고 있습니다.' }
        : held === 'unresponsive' ? { title: '연결 프로그램이 응답하지 않습니다', message: '다시 실행하거나 새로 받아 설치하세요.' }
        : allowNext && row.promptClosed ? { title: '연결을 허용해 주세요', message: allowHint }
        : allowNext && row.permissionTried
            ? { title: '연결되지 않았습니다', message: installRequested ? '설치를 마친 뒤 다시 누르세요.' : '설치하지 않았다면 먼저 받으세요.' }
        : allowNext ? { title: installRequested ? '설치가 끝났나요?' : '연결을 허용해 주세요', message: allowHint }
        : installRequested ? { title: '받은 파일을 실행하세요', message: row.promptExpected || needsAllow ? allowHint : null }
        : installCopy;
    const sizeOf = (bytes?: number) => bytes ? `약 ${(bytes / 1e9).toFixed(1)}GB` : '';
    const modelBytes = offerDownload ? modelStatus?.expected_bytes : undefined;
    // One line in every case, so the card keeps its height when the sizes arrive.
    const offerMessage = offerDownload && summaryProgramBytes !== undefined
        ? modelBytes && summaryProgramBytes ? `요약 프로그램까지 ${sizeOf(modelBytes + summaryProgramBytes)}를 받습니다.` : '요약 프로그램도 함께 받습니다.'
        : row.message && [row.message, sizeOf(modelBytes)].filter(Boolean).join(' ');
    const checkingPreviousDownload = speechSetup && speechDownload?.checkingPreviousDownload;
    const speechMessage = checkingPreviousDownload ? '이전에 받던 파일이 있는지 확인 중입니다.'
        : (speechSetup && speechDownload?.error) || (speechDownloadActive ? null
        : modelStatus?.status === 'failed' ? modelStatus.message?.trim() || '모델을 받지 못했어요. 다시 시도해 주세요.'
        : paused ? null : offerMessage);
    // 다시 받기 after a stop or a failure receives the summary program as well, so it says so too.
    const alsoReceives = speechSetup && !checkingPreviousDownload && !offerDownload && !speechDownloadActive && summaryProgramBytes !== undefined && '다시 받으면 요약 프로그램도 받습니다.';
    const message = setup ? setup.message : [speechMessage, alsoReceives].filter(Boolean).join(' ') || null;
    const heading = setup?.title ?? title;
    // Every setup step is centered in the same place, so the card does not shift from one step to the next.
    const centered = offersInstall || offerDownload || launchRecovery || Boolean(row.permissionDenied)
        || (row.stage === 'connection' && ['intro', 'checking', 'pairing', 'unsupported-platform'].includes(row.state));
    // Permission can be requested even when the program is stopped. Keep access to the installer.
    const offersInstallHelp = installRequested;
    // A popup removed while open sends no toggle event.
    if (installHelpOpen && !offersInstallHelp) setInstallHelpOpen(false);
    // The step to take comes first; 다시 받기 follows on its own line.
    const actionOrder = (action: WriterStatusAction) => Number(action.kind !== 'probe');
    const visibleActions = getWriterVisibleActions(row);
    const orderedActions = allowNext ? [...visibleActions].sort((a, b) => actionOrder(a) - actionOrder(b)) : visibleActions;
    // A step that ends by itself (the engine connects) takes the focused button with it.
    const rowRef = React.useRef<HTMLDivElement>(null);
    const lastFocus = React.useRef<HTMLElement | null>(null);
    React.useLayoutEffect(() => {
        const previous = lastFocus.current;
        if (!previous || previous.isConnected) return;
        lastFocus.current = null;
        // The writer moves focus between the model's own buttons.
        if (previous.hasAttribute('data-speech-model-action')) return;
        if (document.activeElement && document.activeElement !== document.body) return;
        rowRef.current?.querySelector<HTMLElement>('[role="status"]')?.focus({ preventScroll: true });
    });
    const optionalUpdate = row.stage === 'ready' && row.state === 'update-available' && Boolean(updateUrl);
    return <div ref={rowRef} className={`writer-action-row${speechSetup ? ' writer-action-row-model-setup' : ''}`} data-stage={row.stage} data-state={row.state}
        data-no-engine-resume={row.stage === 'connection' ? '' : undefined}
        data-centered={centered || undefined} data-offer-download={offerDownload || undefined} data-model-downloading={speechDownloadActive || undefined}
        onFocus={event => { lastFocus.current = event.target; }}
        // Leaving for the installer's window keeps the button active in this page.
        onBlur={event => { if (document.activeElement !== event.target) lastFocus.current = null; }}>
        <div className="writer-issue-row">
            <div className={`writer-status-line writer-status-${row.busy ? 'busy' : speechDownloadFailed ? 'warning' : row.tone}`}>
                <div
                    ref={statusRef}
                    id="writer-local-engine-requirement"
                    className="writer-status"
                    role="status"
                    aria-atomic="true"
                    tabIndex={-1}
                >
                    {heading && !optionalUpdate && (
                        <>
                            {!centered && <span className="writer-status-icon" aria-hidden="true">
                                {speechDownloadActive ? <Download size={16} className="text-primary" />
                                    : speechDownloadFailed ? <AlertTriangle size={16} className="text-[var(--status-warning-fg)]" />
                                        : <StatusIcon row={row} />}
                            </span>}
                            <strong id={message ? undefined : row.messageId} className="writer-status-title">
                                {centered && row.busy && <Loader2 size={16} className="mr-2 inline animate-spin align-[-3px] text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />}
                                {heading}
                                {speechDownloadActive && hasProgress && <span className="ml-2 tabular-nums text-primary">{percent}%</span>}
                            </strong>
                        </>
                    )}
                    {message && !optionalUpdate && (!problem || speechSetup || row.messageId) && <span id={row.messageId} className="writer-status-message">{message}</span>}
                </div>
            </div>
            <div className="writer-status-actions">
                {!optionalUpdate && orderedActions.map(action => {
                    // One button on the first visit: it connects a running engine by itself. After a download so does the page.
                    if (offersInstall && action.kind === 'probe' && !allowNext && (firstInstall || installRequested)) return null;
                    // After the download the file is offered again only under the help link.
                    if (installRequested && action.kind === 'download') return null;
                    if (offersInstall && action.kind === 'download') {
                        const next = firstInstall && !allowNext && !awaitingAllow;
                        return (
                            <Button
                                key={action.kind}
                                data-no-engine-resume=""
                                variant={next ? 'primary' : 'ghost'}
                                className={next ? undefined : 'writer-hint-action'}
                                aria-disabled={(installChecking && !awaitingAllow) || undefined}
                                onClick={startFirstInstall}
                            >
                                {installChecking && !awaitingAllow ? <Loader2 size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                                    : next && <Download size={15} aria-hidden="true" />}
                                {awaitingAllow ? '설치 파일 받기' : installChecking ? '연결 확인 중' : action.label}
                            </Button>
                        );
                    }
                    const href = action.kind === 'download' ? installerUrl : action.kind === 'update' ? updateUrl : undefined;
                    if (href) {
                        return (
                            <Button
                                key={action.kind}
                                data-no-engine-resume=""
                                variant="outline"
                                className="writer-hint-action"
                                onClick={() => openGuide(action.kind === 'download' ? 'install' : 'update')}
                            >
                                {actionIcon(action, false, problem)}
                                {action.kind === 'download' ? '설치 안내' : '업데이트 안내'}
                            </Button>
                        );
                    }
                    if (action.kind === 'download' || action.kind === 'update') return null;
                    if (speechDownloadActive) return (
                        <TooltipIconButton key={action.kind} variant="ghost" className="settings-model-icon"
                            data-speech-model-action="" aria-label="음성 인식 모델 중지"
                            tooltip={speechDownloadPending ? '중지 중' : '받기 중지'}
                            tooltipSide="top"
                            icon={speechDownloadPending ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Square size={16} aria-hidden="true" />}
                            disabled={action.disabled} aria-disabled={speechDownloadPending || undefined}
                            onClick={() => { if (!speechDownloadPending) onAction(action); }} />
                    );
                    const rechecking = action.kind === 'recheck-readiness' && recheckingReadiness;
                    // A repeated 상태 확인 only queues one more check, so it spins without losing focus.
                    const spinning = rechecking || (action.kind === 'refresh-analysis-status' && refreshingAnalysisStatus);
                    const checkConnection = action.kind === 'launch' || (action.kind === 'probe'
                        && (row.state === 'intro' || row.state === 'unreachable' || Boolean(row.permissionDenied)));
                    return (
                        <Button
                            key={action.kind}
                            data-no-engine-resume={row.stage === 'connection'
                                || ['probe', 'troubleshoot', 'recheck-readiness', 'pair', 'launch', 'open-code'].includes(action.kind) ? '' : undefined}
                            variant={speechSetup || checkConnection ? 'primary' : 'outline'}
                            className={speechSetup || checkConnection ? undefined : 'writer-hint-action'}
                            data-speech-model-action={speechSetup ? '' : undefined}
                            data-speech-model-attention={speechSetup && !speechDownloadActive && !speechDownloadPending && !speechDownloadFailed ? '' : undefined}
                            aria-label={speechSetup ? speechActionName : undefined}
                            onClick={() => onAction(action)}
                            disabled={action.disabled || rechecking}
                            aria-disabled={speechSetup && speechDownloadPending || undefined}
                        >
                            {allowNext ? <Link2 size={15} aria-hidden="true" /> : actionIcon(action, spinning, problem && !speechSetup)}
                            {speechSetup ? speechActionLabel : allowNext && action.kind === 'probe' ? '연결하기' : action.label}
                        </Button>
                    );
                })}
                {row.offerManualLaunch && !installRequested && !installChecking && !row.busy && (
                    <Button data-no-engine-resume="" variant="ghost" className="writer-hint-action" onClick={() => onAction({ kind: 'launch', label: '이미 설치했다면 실행' })}>
                        <Play size={14} aria-hidden="true" />이미 설치했다면 실행
                    </Button>
                )}
                {offersInstallHelp && (
                    <Button data-no-engine-resume="" variant="ghost" className="writer-hint-action" popoverTarget={installHelpId} aria-haspopup="dialog"
                        onClick={event => {
                            const node = installHelp.current;
                            if (!node) return;
                            const rect = event.currentTarget.getBoundingClientRect();
                            node.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
                            // The two recovery instructions may wrap. Give the popup the larger available
                            // space on short windows, keeping its download action reachable through scrolling.
                            const aboveSpace = Math.max(0, rect.top - 12);
                            const belowSpace = Math.max(0, window.innerHeight - rect.bottom - 12);
                            const below = belowSpace >= 180 || belowSpace >= aboveSpace;
                            node.style.top = below ? `${Math.round(rect.bottom + 4)}px` : 'auto';
                            node.style.bottom = below ? 'auto' : `${Math.round(window.innerHeight - rect.top + 4)}px`;
                            node.style.maxHeight = `${below ? belowSpace : aboveSpace}px`;
                        }}>
                        <CircleHelp size={14} aria-hidden="true" />설치가 안 되나요?
                    </Button>
                )}
            </div>
            {offersInstallHelp && (
                <div ref={installHelp} id={installHelpId} popover="auto" role="dialog" aria-label="설치 도움말" className="writer-install-help" data-no-engine-resume=""
                    onToggle={event => setInstallHelpOpen(event.currentTarget.matches(':popover-open'))}>
                    <p>파일은 브라우저 다운로드 목록에 있습니다.</p>
                    {row.permissionTried && !row.offerManualLaunch && <p>설치했다면 시작 메뉴에서 ‘{LOCAL_ENGINE_NAME}’을 여세요.</p>}
                    {installerNotice && <p className="text-xs text-muted-foreground">{installerNotice}</p>}
                    {row.offerManualLaunch && <Button variant="outline" data-no-engine-resume="" onClick={() => {
                        installHelp.current?.hidePopover();
                        onAction({ kind: 'launch', label: '설치했다면 실행' });
                    }}><Play size={14} aria-hidden="true" />설치했다면 실행</Button>}
                    <Button variant="outline" data-no-engine-resume="" onClick={() => {
                        installHelp.current?.hidePopover();
                        startFirstInstall();
                    }}><Download size={14} aria-hidden="true" />다시 받기</Button>
                </div>
            )}
        </div>
        {speechDownloadActive && <ProgressBar size="sm" value={percent ?? 0} indeterminate={!hasProgress} label="음성 인식 모델 받기 진행률" />}
        <div className="writer-action-buttons">
            {optionalUpdate && <TooltipIconButton
                data-no-engine-resume=""
                icon={<RefreshCw size={16} aria-hidden="true" className="writer-update-icon" />}
                aria-label="새 업데이트 안내"
                tooltip="새 업데이트 안내"
                className="writer-update-available"
                onClick={() => openGuide('update')}
            />}
            {children}
        </div>
    </div>;
};
