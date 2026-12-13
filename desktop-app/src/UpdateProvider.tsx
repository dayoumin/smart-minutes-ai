import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, ChevronRight, Download, Loader2, RefreshCw, X, XCircle } from 'lucide-react';
import { UpdateSummary } from './UpdateSummary';
import { AppToast, Button, TooltipIconButton, ProgressBar, StatusBanner, getAppToastHost, type AppToastMessage } from './components/common';
import { UpdateContext, type SetupProgress, type UpdateControls } from './UpdateContext';
import type { WriterStatusAction, WriterStatusRow } from './writerStatusRow';
import { useLocalEngineConnection } from './LocalEngineConnectionContext';
import { requiresLocalEngineUpdate } from './localEngineConnection';
import { getLocalEngineInstallerNotice, isNewerEngineVersion } from './localEngineRelease';
import { getDistributionUrl } from './localEngineDistribution';
import { getRuntimeEnvironment, getTauriInvoke } from './runtimeEnvironment';
import { openExternalUrl } from './apiBase';
import { LOCAL_ENGINE_NAME } from './brand';
import { localEngineClient } from './localEngineClient';
import { getSpeechModelDownloadControls } from './modelDownload';
import { checkBackendUpdateActivity, type BackendUpdateActivity } from './updateActivity';
import {
    fetchDesktopRelease, isNewerDesktopRelease, parseDesktopReleaseIdentity,
    type DesktopRelease, type DesktopReleaseIdentity,
} from './desktopRelease';

interface Props {
    children: React.ReactNode;
    busy: boolean;
    /** Reads current event sources as well as rendered state at the moment of a click. */
    isBusy: () => boolean;
    onOpenSummaryModelSettings?: (startDownload: boolean) => void;
}

/** How long a downloaded engine update counts as "being installed" without the version changing. */
const UPDATE_INSTALL_WINDOW_MS = 30 * 60_000;
/** Fix buttons that only check again: the checklist keeps following them instead of closing. */
const IN_PLACE_SETUP_ACTIONS = new Set(['probe', 'recheck-readiness', 'recheck-engine']);
/** Failed checks whose row offers only 연결 문제 해결: the checklist adds a 다시 확인 that keeps it open. */
const SETUP_RETRY_STATES = new Set(['no-response', 'readiness-error', 'readiness-blocked', 'unreachable', 'invalid-response', 'browser-blocked']);
/** Same short form as the status row: the full version only when the base versions match. */
const shortVersions = (from: string, to: string) => {
    const core = (version: string) => version.split(/[-+]/)[0];
    return core(from) === core(to) ? `${from} → ${to}` : `${core(from)} → ${core(to)}`;
};
const isSetupDone = (row: WriterStatusRow) => row.stage === 'input' || row.stage === 'ready';
const SETUP_READY_TITLE = '준비가 끝났습니다';
const SETUP_READY_MESSAGE = '영상·음성 파일을 골라 분석할 수 있습니다.';
const setupRowKey = (row: WriterStatusRow) => JSON.stringify([row.stage, row.state, row.busy, row.title, row.message, row.actions]);

/** The writer row inside the current step: its sentence (warning/error in status colour) and its fix buttons. */
const SetupStepDetail: React.FC<{
    line: WriterStatusRow | null;
    actions: WriterStatusAction[];
    allowPrimary: boolean;
    onAction: (action: WriterStatusAction) => void;
}> = ({ line, actions, allowPrimary, onAction }) => {
    const tone = line?.tone === 'warning' || line?.tone === 'error' ? line.tone : null;
    return <>
        {line && <p className="mt-1 flex items-start gap-1.5" style={tone ? { color: tone === 'warning' ? 'var(--status-warning-fg)' : 'var(--status-error-fg)' } : undefined}>
            {line.busy ? <Loader2 size={14} className="mt-1 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                : tone === 'warning' ? <AlertTriangle size={14} className="mt-1 shrink-0" aria-hidden="true" />
                    : tone === 'error' ? <XCircle size={14} className="mt-1 shrink-0" aria-hidden="true" /> : null}
            <span>{line.title}{line.message && <span className={tone ? undefined : 'text-muted-foreground'}> · {line.message}</span>}</span>
        </p>}
        {actions.length > 0 && <div className="mt-2 flex flex-wrap gap-2">
            {actions.map((action, index) => <Button key={action.kind}
                variant={allowPrimary && index === actions.length - 1 ? 'primary' : 'outline'}
                disabled={action.disabled} onClick={() => onAction(action)}>{action.label}</Button>)}
        </div>}
    </>;
};

type SetupStepStatus = 'done' | 'current' | 'pending';
const SetupStep: React.FC<{ status: SetupStepStatus; title: string; children?: React.ReactNode }> = ({ status, title, children }) =>
    <li className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-start gap-x-3" aria-current={status === 'current' ? 'step' : undefined}>
        {/* Only a finished step uses the success colour; current and waiting steps are neutral dots. */}
        <span className={status === 'done' ? 'status-done' : 'inline-flex h-6 w-6 shrink-0 items-center justify-center'} aria-hidden="true">
            {status === 'done'
                ? <CheckCircle2 size={18} />
                : <span className={`h-2.5 w-2.5 rounded-full ${status === 'current' ? 'bg-foreground' : 'bg-border-strong'}`} />}
        </span>
        <p className={status === 'pending' ? 'text-muted-foreground' : 'font-medium'}>
            {title}{status === 'done' && <span className="sr-only"> 완료</span>}
        </p>
        {status === 'current' && children && <div className="col-start-2">{children}</div>}
    </li>;

const SetupModelRow: React.FC<{ name: string; required?: boolean; description: React.ReactNode; details?: React.ReactNode; children: React.ReactNode }> = ({
    name, required, description, details, children,
}) => (
    <div role="group" aria-label={name} className={'flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-border px-3 py-2.5' + (required ? ' bg-[var(--brand-primary-soft)]' : '')}>
        <div className="min-w-0 flex-1 basis-40">
            <p className="flex flex-wrap items-baseline gap-x-2 font-semibold text-foreground">
                {name} <span className={required ? 'text-xs text-[var(--brand-primary-hover)]' : 'text-xs text-muted-foreground'}>{required ? '필수' : '선택'}</span>
            </p>
            <p className="text-xs leading-5 text-muted-foreground">{description}</p>
        </div>
        <div className="ml-auto shrink-0">{children}</div>
        {details && <div className="w-full space-y-1.5">{details}</div>}
    </div>
);

const SetupModelComplete = () => (
    <span className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--status-success-fg)]">
        <CheckCircle2 size={16} aria-hidden="true" /> 완료
    </span>
);

export const UpdateProvider: React.FC<Props> = ({ children, busy, isBusy, onOpenSummaryModelSettings }) => {
    const desktop = getRuntimeEnvironment().kind === 'tauri-desktop';
    const { snapshot, latestRelease } = useLocalEngineConnection();
    const [installed, setInstalled] = useState<DesktopReleaseIdentity | null>(null);
    const [release, setRelease] = useState<DesktopRelease | null>(null);
    const [checking, setChecking] = useState(false);
    const [checked, setChecked] = useState(false);
    const [open, setOpen] = useState(false);
    const [purpose, setPurpose] = useState<'install' | 'update'>('update');
    // Decided when the guide opens: connecting the new engine while it is open must not turn the
    // first-install checklist into update wording and consent checks.
    const [firstEngineInstall, setFirstEngineInstall] = useState(false);
    const [setup, setSetup] = useState<WriterStatusRow | null>(null);
    const [speechDownload, setSpeechDownload] = useState<SetupProgress['speechDownload']>();
    const [speechInstalled, setSpeechInstalled] = useState(false);
    const [summaryModel, setSummaryModel] = useState<SetupProgress['summaryModel']>();
    const setupActionRef = useRef<SetupProgress['runAction'] | null>(null);
    const setupKeyRef = useRef('');
    const setupPendingRef = useRef(false);
    const [updateInstall, setUpdateInstall] = useState<{ from: string; at: number } | null>(null);
    const [toast, setToast] = useState<AppToastMessage | null>(null);
    const [lastUpdate, setLastUpdate] = useState<{ from: string; to: string } | null>(null);
    const [message, setMessage] = useState('');
    const [guideDownloadStarted, setGuideDownloadStarted] = useState(false);
    // The browser can confirm only a request for this file, never that Windows installed it.
    const [firstInstallRequest, setFirstInstallRequest] = useState<{ url: string; version?: string } | null>(null);
    const [activity, setActivity] = useState<BackendUpdateActivity>({ busy: false, verified: false });
    const [activityChecking, setActivityChecking] = useState(false);
    const [manuallyChecked, setManuallyChecked] = useState(false);
    const [requestingDownload, setRequestingDownload] = useState(false);
    const setupCompleteButtonRef = useRef<HTMLButtonElement>(null);
    const latestBusyRef = useRef(isBusy);
    useLayoutEffect(() => { latestBusyRef.current = isBusy; }, [isBusy]);
    const manualCheckRef = useRef(manuallyChecked);
    useLayoutEffect(() => { manualCheckRef.current = manuallyChecked; }, [manuallyChecked]);
    const downloadRequestRef = useRef<AbortController | null>(null);
    const guideEpochRef = useRef(0);
    const dialogRef = useRef<HTMLDivElement>(null);
    const guideBodyRef = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const body = guideBodyRef.current;
        if (!body || !open || purpose !== 'update') return;
        const sync = () => {
            if (body.scrollHeight > body.clientHeight) body.tabIndex = 0;
            else body.removeAttribute('tabindex');
        };
        sync();
        const observer = new ResizeObserver(sync);
        observer.observe(body);
        if (body.firstElementChild) observer.observe(body.firstElementChild);
        return () => {
            observer.disconnect();
            body.removeAttribute('tabindex');
        };
    }, [open, purpose]);
    const openerRef = useRef<HTMLElement | null>(null);
    const openerScopeRef = useRef<Element | null>(null);
    const requestRef = useRef<AbortController | null>(null);
    const lastCheckRef = useRef(0);

    const checkDesktop = useCallback(async (force = false) => {
        if (!desktop || (!force && Date.now() - lastCheckRef.current < 60_000)) return;
        requestRef.current?.abort();
        const controller = new AbortController();
        requestRef.current = controller;
        lastCheckRef.current = Date.now();
        setChecking(true);
        try {
            const identity = parseDesktopReleaseIdentity(await getTauriInvoke()?.('get_desktop_release_identity'));
            const latest = await fetchDesktopRelease(controller.signal);
            if (controller.signal.aborted) return;
            setInstalled(identity);
            setRelease(latest);
            setChecked(true);
        } catch {
            if (!controller.signal.aborted) setChecked(true);
        } finally {
            if (!controller.signal.aborted) setChecking(false);
        }
    }, [desktop]);

    useEffect(() => {
        void checkDesktop();
        const focus = () => { void checkDesktop(); };
        window.addEventListener('focus', focus);
        return () => {
            requestRef.current?.abort();
            downloadRequestRef.current?.abort();
            downloadRequestRef.current = null;
            guideEpochRef.current += 1;
            window.removeEventListener('focus', focus);
        };
    }, [checkDesktop]);

    const engineUpdateRequired = !desktop && requiresLocalEngineUpdate(snapshot);
    const firstInstallDetected = firstEngineInstall && Boolean(snapshot.engineVersion);
    const available = desktop
        ? Boolean(release && installed && isNewerDesktopRelease(release, installed))
        : Boolean(engineUpdateRequired || (latestRelease && snapshot.engineVersion
            && isNewerEngineVersion(latestRelease.version, snapshot.engineVersion)));
    const openGuide = useCallback<UpdateControls['openGuide']>((nextPurpose = 'update') => {
        if (!dialogRef.current?.contains(document.activeElement)) {
            openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            openerScopeRef.current = openerRef.current?.closest('[data-settings-focus-scope]') ?? null;
        }
        setPurpose(nextPurpose);
        const firstInstall = !desktop && nextPurpose === 'install' && !snapshot.engineVersion;
        setFirstEngineInstall(firstInstall);
        // Opening the first-install guide is the evidence that this PC is being set up here.
        if (firstInstall) setupPendingRef.current = true;
        setGuideDownloadStarted(false);
        guideEpochRef.current += 1;
        manualCheckRef.current = false;
        setManuallyChecked(false);
        setActivity({ busy: false, verified: false });
        setMessage('');
        setOpen(true);
        if (desktop) void checkDesktop();
    }, [checkDesktop, desktop, snapshot.engineVersion]);

    const reportSetup = useCallback((progress: SetupProgress | null) => {
        setupActionRef.current = progress?.runAction ?? null;
        setSpeechDownload(progress?.speechDownload);
        setSpeechInstalled(progress?.speechInstalled === true);
        setSummaryModel(progress?.summaryModel);
        const row = progress?.row ?? null;
        const key = row ? setupRowKey(row) : '';
        if (key === setupKeyRef.current) return;
        setupKeyRef.current = key;
        setSetup(row);
    }, []);

    // Once per page session: a PC set up here (the first-install guide was opened, or the engine reported missing
    // models) and now ready gets one short confirmation. A page load passes through the connection intro before its
    // first check, so that state alone is no evidence: reloads and reconnects of a ready PC stay silent.
    const guideShowsSetup = open && firstEngineInstall;
    const speechTransferInProgress = Boolean(speechDownload?.pending || speechDownload?.status?.active);
    useEffect(() => {
        if (!setup) return;
        if (setup.state === 'models-missing') {
            setupPendingRef.current = true;
            return;
        }
        if (speechTransferInProgress || !isSetupDone(setup) || !setupPendingRef.current) return;
        setupPendingRef.current = false;
        // The open checklist shows the same completion in place.
        if (!guideShowsSetup) setToast({ id: Date.now(), tone: 'success', message: '준비가 끝났습니다. 이제 분석할 수 있습니다.' });
    }, [guideShowsSetup, setup, speechTransferInProgress]);

    // A downloaded update counts as being installed until the engine reports another version (then one
    // confirmation) or the window passes.
    useEffect(() => {
        if (!updateInstall) return undefined;
        const version = snapshot.engineVersion;
        if (version && version !== updateInstall.from) {
            setUpdateInstall(null);
            if (!engineUpdateRequired && isNewerEngineVersion(version, updateInstall.from)) {
                setLastUpdate({ from: updateInstall.from, to: version });
                // An open update guide says the same in place.
                if (!(open && purpose === 'update')) {
                    setToast({ id: Date.now(), tone: 'success',
                        message: `${LOCAL_ENGINE_NAME} 업데이트가 끝났습니다 (${shortVersions(updateInstall.from, version)})` });
                }
            }
            return undefined;
        }
        const timer = window.setTimeout(() => setUpdateInstall(null),
            Math.max(0, updateInstall.at + UPDATE_INSTALL_WINDOW_MS - Date.now()));
        return () => window.clearTimeout(timer);
    }, [engineUpdateRequired, open, purpose, snapshot.engineVersion, updateInstall]);

    // Settings covers the page and its close button sits where the toast appears: hold the notice until it closes.
    const [settingsOpen, setSettingsOpen] = useState(false);
    useEffect(() => {
        if (!toast) return undefined;
        const check = () => setSettingsOpen(Boolean(document.querySelector('#settings-dialog-title, #meeting-cleanup-title')));
        check();
        const observer = new MutationObserver(check);
        observer.observe(document.body, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, [toast]);
    useEffect(() => {
        if (!toast || settingsOpen) return undefined;
        const timer = window.setTimeout(() => setToast(current => (current?.id === toast.id ? null : current)), 7000);
        return () => window.clearTimeout(timer);
    }, [settingsOpen, toast]);
    const close = useCallback(() => {
        guideEpochRef.current += 1;
        downloadRequestRef.current?.abort();
        downloadRequestRef.current = null;
        setRequestingDownload(false);
        setOpen(false);
        const opener = openerRef.current;
        const scope = openerScopeRef.current;
        window.requestAnimationFrame(() => {
            const fallbacks = scope?.querySelectorAll<HTMLElement>('[data-settings-focus-fallback]') ?? [];
            const targets = [opener, ...fallbacks, scope?.querySelector<HTMLElement>('.writer-header .page-title'),
                document.querySelector<HTMLElement>('[data-update-entry]')];
            targets.find(element => element?.isConnected && element.getClientRects().length
                && !element.matches(':disabled, [aria-disabled="true"]') && !element.closest('[inert]'))?.focus();
        });
    }, []);

    useEffect(() => {
        if (!open) return;
        dialogRef.current?.focus();
        const keydown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
            if (event.key !== 'Tab') return;
            event.stopPropagation();
            const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), a[href], summary:first-of-type, [tabindex="0"]') ?? [])]
                .filter(item => item.getClientRects().length > 0);
            const first = items[0];
            const last = items[items.length - 1];
            const outsideItems = !items.some(item => item === document.activeElement);
            if (event.shiftKey && (document.activeElement === first || outsideItems)) {
                event.preventDefault(); last?.focus();
            } else if (!event.shiftKey && (document.activeElement === last || outsideItems)) {
                event.preventDefault(); first?.focus();
            }
        };
        document.addEventListener('keydown', keydown, true);
        return () => document.removeEventListener('keydown', keydown, true);
    }, [close, open]);

    const setupConnected = Boolean(setup && setup.stage !== 'connection');
    const updateFinished = !desktop && purpose === 'update' && !available && Boolean(lastUpdate && lastUpdate.to === snapshot.engineVersion);
    // A required API upgrade does not make a stale published package safe to install.
    const noNewerPackage = engineUpdateRequired && Boolean(snapshot.engineVersion && latestRelease
        && !isNewerEngineVersion(latestRelease.version, snapshot.engineVersion));
    const showFileDownload = purpose === 'install' ? !(firstInstallDetected || (firstEngineInstall && setupConnected)) : available && !noNewerPackage;
    const installerUrl = latestRelease?.downloadUrl
        ?? getDistributionUrl(import.meta.env.VITE_LOCAL_ENGINE_INSTALLER_URL);
    const engineUpdateUrl = latestRelease?.downloadUrl
        ?? getDistributionUrl(import.meta.env.VITE_LOCAL_ENGINE_UPDATE_URL);
    const downloadUrl = !showFileDownload ? undefined : desktop ? (available ? release?.downloadUrl : undefined)
        : purpose === 'install' ? installerUrl : available ? engineUpdateUrl : undefined;
    const installerVersion = latestRelease?.version;
    const downloadStarted = firstEngineInstall
        ? firstInstallRequest !== null && firstInstallRequest.url === installerUrl && firstInstallRequest.version === installerVersion
        : guideDownloadStarted;

    useLayoutEffect(() => {
        if (!open) return;
        // A change of authorization or file invalidates the old check and download consent.
        guideEpochRef.current += 1;
        downloadRequestRef.current?.abort();
        downloadRequestRef.current = null;
        manualCheckRef.current = false;
        setManuallyChecked(false);
        setRequestingDownload(false);
        setActivityChecking(false);
        setActivity({ busy: false, verified: false });
        setMessage('');
        // Showing recovery guidance must not initiate a loopback permission prompt.
        if (!downloadUrl || (!desktop && snapshot.authorization !== 'authenticated')) return;
        const controller = new AbortController();
        const check = async () => {
            setActivityChecking(true);
            const result = await checkBackendUpdateActivity(localEngineClient, controller.signal);
            if (!controller.signal.aborted) {
                setActivity(result);
                if (result.busy) { manualCheckRef.current = false; setManuallyChecked(false); }
                setActivityChecking(false);
            }
        };
        void check();
        const timer = window.setInterval(() => void check(), 15_000);
        return () => { controller.abort(); window.clearInterval(timer); };
    }, [desktop, downloadUrl, installerVersion, open, snapshot.authorization]);

    useEffect(() => {
        if (busy) { manualCheckRef.current = false; setManuallyChecked(false); }
    }, [busy]);

    const installerNotice = !desktop && downloadUrl
        ? getLocalEngineInstallerNotice(latestRelease, import.meta.env.VITE_LOCAL_ENGINE_TEST_RELEASE === 'true') : undefined;
    const showEngineVersions = purpose === 'update' && snapshot.engineVersion && latestRelease
        && isNewerEngineVersion(latestRelease.version, snapshot.engineVersion);
    const blocked = busy || activity.busy;

    const download = async () => {
        if (latestBusyRef.current() || blocked) {
            setMessage('진행 중인 작업이 끝난 뒤 다시 눌러 주세요.');
            return;
        }
        // A repeat click requests the file again (after the same activity check); the page cannot see a
        // cancelled or failed download. Only a request still in flight is ignored.
        if (!downloadUrl || downloadRequestRef.current) return;
        const controller = new AbortController();
        downloadRequestRef.current = controller;
        const epoch = guideEpochRef.current;
        setRequestingDownload(true);
        try {
            const result = desktop || snapshot.authorization === 'authenticated'
                ? await checkBackendUpdateActivity(localEngineClient, controller.signal)
                : { busy: false, verified: false };
            if (epoch !== guideEpochRef.current || controller.signal.aborted) return;
            setActivity(result);
            if (latestBusyRef.current() || result.busy) {
                manualCheckRef.current = false;
                setManuallyChecked(false);
                setMessage('진행 중인 작업이 있습니다. 작업이 끝난 뒤 다시 눌러 주세요.');
                return;
            }
            if (!firstEngineInstall && !result.verified && !manualCheckRef.current) {
                setMessage('다른 창의 작업을 마친 뒤 확인란을 선택해 주세요.');
                return;
            }
            // The only navigation to the artifact is this explicit user action.
            if (desktop) await openExternalUrl(downloadUrl);
            else {
                // Attachment errors must never replace a tab containing an unsaved meeting.
                const link = document.createElement('a');
                link.href = downloadUrl;
                link.download = '';
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                document.body.append(link);
                link.click();
                link.remove();
            }
            if (epoch !== guideEpochRef.current) return;
            if (firstEngineInstall) setFirstInstallRequest({ url: downloadUrl, version: installerVersion });
            else setGuideDownloadStarted(true);
            // Installing replaces the running engine: until it reports a new version, a lost connection is expected.
            // A repair reinstalls the same version, so only an update guide expects a new one.
            if (!desktop && purpose === 'update' && snapshot.engineVersion) {
                setUpdateInstall({ from: snapshot.engineVersion, at: Date.now() });
            }
            setMessage(desktop
                ? '다운로드한 패키지를 안내에 따라 적용해 주세요.'
                : firstEngineInstall ? ''
                    : '다운로드를 요청했습니다. 받은 설치 파일을 실행해 주세요.');
        } catch {
            if (epoch === guideEpochRef.current) setMessage('다운로드를 열지 못했습니다. 잠시 후 다시 눌러 주세요.');
        } finally {
            if (downloadRequestRef.current === controller) {
                downloadRequestRef.current = null;
                setRequestingDownload(false);
            }
        }
    };

    // First-install checklist: download → install and connect → models, following the writer's own status row.
    const showModelSetup = firstEngineInstall && setupConnected;
    const setupDone = Boolean(setup && isSetupDone(setup) && !speechTransferInProgress);
    const speechModelAction = setup?.actions.find(action => action.kind === 'speech-model');
    const showSpeechDownload = Boolean(speechModelAction || speechTransferInProgress);
    const speechStatus = showSpeechDownload ? speechDownload?.status : null;
    const { active: speechActive, pending: speechPending, label: speechActionLabel } = getSpeechModelDownloadControls(showSpeechDownload ? speechDownload : undefined);
    const speechPercentage = speechStatus?.progress_percent;
    const showSpeechProgress = typeof speechPercentage === 'number' && (speechActive || speechStatus?.can_resume);
    const speechVerifying = speechStatus?.status === 'completed';
    const [speechVerificationDelayed, setSpeechVerificationDelayed] = useState(false);
    useEffect(() => {
        setSpeechVerificationDelayed(false);
        if (!open || !speechVerifying || speechPending) return;
        const timer = window.setTimeout(() => setSpeechVerificationDelayed(true), 10_000);
        return () => window.clearTimeout(timer);
    }, [open, speechPending, speechVerifying]);
    const speechRetryAfterVerification = speechVerificationDelayed || Boolean(speechDownload?.error);
    const speechLabel = speechVerifying ? '다시 받기' : speechActionLabel === '모델 받기' ? '받기' : speechActionLabel;
    const speechMessage = speechDownload?.error || (speechStatus?.status === 'cancelling' ? '중지 요청을 처리하고 있습니다.'
        : speechActive ? '받는 중' : speechVerifying ? (speechVerificationDelayed ? '모델을 사용할 수 있는지 확인하지 못했습니다. 다시 받을 수 있습니다.'
            : '모델을 받았습니다. 분석 준비 상태를 확인하고 있습니다.')
            : speechStatus?.status === 'failed' ? speechStatus.message || '모델을 받지 못했습니다. 다시 시도해 주세요.'
                : speechStatus?.status === 'cancelled' ? '중지됨' : speechPending ? '다운로드를 요청하고 있습니다.' : '');
    const downloadDone = downloadStarted || setupConnected || firstInstallDetected;
    const rowSetupActions = (setup?.actions ?? []).filter(action => action.kind !== 'download'
        && (action.kind !== 'update' || (firstInstallDetected && engineUpdateRequired)));
    const setupRetry: WriterStatusAction | null = setup && !setup.busy && SETUP_RETRY_STATES.has(setup.state)
        && !rowSetupActions.some(action => IN_PLACE_SETUP_ACTIONS.has(action.kind))
        ? { kind: setup.stage === 'connection' ? 'probe' : 'recheck-engine', label: '다시 확인' }
        : null;
    const setupActions = setupRetry ? [...rowSetupActions, setupRetry] : rowSetupActions;
    const runSetupAction = useCallback((action: WriterStatusAction) => {
        if (action.kind === 'update') {
            openGuide('update');
            return;
        }
        const run = setupActionRef.current;
        if (!run) return;
        // A connection check stays in the checklist (the browser may ask for access); anything else opens its own screen.
        if (IN_PLACE_SETUP_ACTIONS.has(action.kind)) {
            run(action);
            return;
        }
        close();
        window.requestAnimationFrame(() => run(action));
    }, [close, openGuide]);
    // The device controls explain GPU availability where the user can change the setting.
    const showDeviceSettings = setup?.state === 'gpu-unavailable' && setupActions.some(action => action.kind === 'device');
    const setupLine = setup && setup.state !== 'intro' && !showDeviceSettings && setup.title ? setup : null;
    const setupLiveText = !firstEngineInstall ? '' : setupDone ? `${SETUP_READY_TITLE}. ${SETUP_READY_MESSAGE}`
        : setupLine ? [setupLine.title, setupLine.message].filter(Boolean).join(' ') : '';

    // A step that finishes removes its button; keep focus inside the dialog instead of losing it to the page.
    useEffect(() => {
        if (!open) return;
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusOutside = !dialog.contains(document.activeElement);
        if (setupCompleteButtonRef.current && (focusOutside || document.activeElement === dialog)) {
            setupCompleteButtonRef.current.focus();
        } else if (focusOutside) dialog.focus();
    }, [open, setup, setupDone, downloadDone, showFileDownload, speechVerifying, speechRetryAfterVerification, summaryModel]);

    const controls = useMemo(() => ({ available, openGuide, guideOpen: open, setupGuideOpen: guideShowsSetup, updateInstalling: Boolean(updateInstall), reportSetup }),
        [available, guideShowsSetup, open, openGuide, reportSetup, updateInstall]);
    const title = desktop ? '데스크톱 앱 업데이트' : purpose === 'install' ? '연결 프로그램 설치' : `${LOCAL_ENGINE_NAME} 업데이트`;
    const summaryState = checking || (desktop && !checked) ? 'checking' : engineUpdateRequired ? 'required' : available ? 'available'
        : updateFinished ? 'finished'
        : (desktop ? installed && release : snapshot.engineVersion && latestRelease &&
            (snapshot.engineVersion === latestRelease.version || isNewerEngineVersion(snapshot.engineVersion, latestRelease.version)))
            ? 'current' : 'unknown';
    const downloadButton = showFileDownload && <Button variant={downloadStarted ? 'outline' : 'primary'} disabled={blocked || !downloadUrl || checking || activityChecking || requestingDownload
        || (!firstEngineInstall && !activity.verified && !manuallyChecked)} onClick={() => void download()}>
        <Download size={15} />{requestingDownload ? '확인 중' : downloadStarted ? '다시 받기' : desktop ? '업데이트 받기' : '설치 파일 받기'}
    </Button>;
    const downloadInFirstStep = firstEngineInstall && !downloadDone;
    const downloadNotice = installerNotice && <p className="text-muted-foreground">{installerNotice}</p>;
    return <UpdateContext.Provider value={controls}>
        {toast && !settingsOpen && createPortal(<AppToast message={toast.message} tone={toast.tone} closeLabel="알림 닫기" onClose={() => setToast(null)} />, getAppToastHost())}
        <div className="contents" inert={open || undefined}>{children}</div>
        {open && createPortal(<div className="local-engine-pairing-backdrop" onMouseDown={event => {
            if (event.target === event.currentTarget) close();
        }}>
            <div ref={dialogRef} className={`local-engine-pairing-dialog max-h-[85vh] ${purpose === 'update' ? 'flex flex-col' : showModelSetup ? 'max-w-xl overflow-y-auto' : 'overflow-y-auto'}`} role="dialog" aria-modal="true"
                aria-labelledby="update-guide-title" aria-describedby={firstEngineInstall ? undefined : 'update-guide-description'} tabIndex={-1}>
                <div className="local-engine-pairing-header shrink-0 items-center">
                    <h3 id="update-guide-title">{title}</h3>
                    <TooltipIconButton variant="ghost" tooltip="닫기" allowEscapeThrough aria-label={purpose === 'install' ? '설치 안내 닫기' : '업데이트 안내 닫기'} icon={<X size={18} aria-hidden="true" />} onClick={close} />
                </div>
                <div ref={guideBodyRef} className={`mt-3 text-sm leading-6 ${purpose === 'update' ? 'min-h-0 overflow-y-auto custom-scrollbar' : ''}`}>
                <div className="space-y-3">
                    {purpose === 'update' && <UpdateSummary state={summaryState} desktop={desktop}
                        installed={desktop ? (installed ? new Date(installed.generatedAt).toLocaleString('ko-KR') : undefined) : snapshot.engineVersion}
                        latest={desktop ? (release ? new Date(release.generatedAt).toLocaleString('ko-KR') : undefined) : showEngineVersions ? latestRelease.version : undefined} />}
                    {purpose === 'install' && !firstEngineInstall && <p id="update-guide-description">기존 회의록·설정·모델은 유지됩니다.</p>}
                    {purpose === 'update' && noNewerPackage && <p>설치된 버전보다 새로운 파일이 없습니다. 관리자에게 문의해 주세요.</p>}
                    {firstEngineInstall && <>
                        {downloadInFirstStep ? <>
                            <ol className="flex flex-wrap items-center gap-2 border-b border-border pb-3 text-muted-foreground" aria-label="처음 준비 단계">
                                <li aria-current="step" className="font-semibold text-foreground">파일 받기</li>
                                <li className="flex items-center gap-2"><ChevronRight size={14} aria-hidden="true" />설치 및 연결</li>
                                <li className="flex items-center gap-2"><ChevronRight size={14} aria-hidden="true" />분석 준비</li>
                            </ol>
                            <section aria-labelledby="setup-download-heading" className="space-y-3">
                                <div>
                                    <h4 id="setup-download-heading" className="font-semibold">설치 파일을 받아 실행해 주세요</h4>
                                    <p className="text-muted-foreground">설치가 끝나면 이 화면으로 돌아와 연결을 확인하세요.</p>
                                </div>
                                {downloadButton}
                                {installerNotice && <p className="rounded-md bg-[var(--status-warning-bg)] px-3 py-2 text-[var(--status-warning-fg)]">{installerNotice}</p>}
                            </section>
                            {setup && <div className="border-t border-border pt-3">
                                {setup.state === 'intro' ? <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-muted-foreground">이미 설치하셨나요?</span>
                                    <Button variant="ghost" className="underline underline-offset-4" onClick={() => runSetupAction({ kind: 'probe', label: '연결 확인' })}>연결 확인</Button>
                                </div> : <SetupStepDetail line={setupLine} actions={setupActions} allowPrimary={false} onAction={runSetupAction} />}
                            </div>}
                        </> : setupConnected ? <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" aria-label="처음 준비 단계">
                            <li className="flex items-center gap-1.5"><CheckCircle2 size={15} className="text-[var(--status-success-fg)]" aria-hidden="true" />설치 파일 받기<span className="sr-only"> 완료</span></li>
                            <li className="flex items-center gap-1.5"><ChevronRight size={14} aria-hidden="true" /><CheckCircle2 size={15} className="text-[var(--status-success-fg)]" aria-hidden="true" />설치하고 연결하기<span className="sr-only"> 완료</span></li>
                        </ol> : <ol className="space-y-3" aria-label="처음 준비 단계">
                            <SetupStep status="done" title={firstInstallDetected ? '설치 파일 받기' : '설치 파일 요청'} />
                            <SetupStep status="current" title="설치하고 연결하기">
                                <p>받은 파일을 실행해 주세요. 설치가 끝나면 이 창에서 연결을 확인해 주세요.</p>
                                <p>Chrome에서 연결 권한을 요청하면 <strong>허용</strong>을 눌러 주세요.</p>
                                <details>
                                    <summary>Windows 보안 경고</summary>
                                    <p>받은 사이트와 파일을 확인하세요. 회사 PC라면 관리자에게 문의하세요.</p>
                                </details>
                                <SetupStepDetail line={setupLine} actions={setupActions} allowPrimary onAction={runSetupAction} />
                            </SetupStep>
                            <SetupStep status="pending" title="분석 준비하기" />
                        </ol>}
                        {setupConnected && <section className="space-y-2.5" aria-labelledby="setup-models-heading">
                            <h4 id="setup-models-heading" className="text-lg font-semibold leading-7 text-foreground">분석 준비하기</h4>
                            {(showSpeechDownload || speechInstalled || setupDone) && (
                                <SetupModelRow name="음성 인식 모델" required description={setupDone ? <span>
                                    <span className="font-medium text-[var(--status-success-fg)]">{SETUP_READY_TITLE}</span>
                                    <span className="block">{SETUP_READY_MESSAGE}</span>
                                </span> : '녹음을 글로 바꾸는 데 필요합니다.'}
                                    details={showSpeechDownload && (speechMessage || showSpeechProgress) ? <>
                                        {speechMessage && <p role="status" className={'text-xs leading-5 ' + (speechDownload?.error || speechStatus?.status === 'failed' ? 'text-[var(--status-error-fg)]' : 'text-muted-foreground')}>
                                            {speechMessage}{showSpeechProgress && <span aria-hidden="true"> · {Math.floor(speechPercentage)}%</span>}
                                        </p>}
                                        {showSpeechProgress && <ProgressBar value={speechPercentage} label="음성 인식 모델 받기 진행률" size="sm" />}
                                    </> : undefined}>
                                    {setupDone ? <Button ref={setupCompleteButtonRef} variant="primary" onClick={close}>완료</Button>
                                        : !showSpeechDownload ? <SetupModelComplete />
                                        : speechVerifying && !speechRetryAfterVerification && !speechPending ? null
                                            : <Button variant={speechActive ? 'outline' : 'primary'} aria-label={'음성 인식 모델 ' + speechLabel}
                                                aria-disabled={speechPending || undefined} disabled={speechModelAction?.disabled || !speechDownload}
                                                onClick={() => { if (!speechPending) void speechDownload?.toggle(speechActive); }}>
                                                {speechStatus?.status === 'cancelling' ? '중지 중' : speechLabel}
                                            </Button>}
                                </SetupModelRow>
                            )}
                            {!showSpeechDownload && !setupDone && <SetupStepDetail line={setupLine} actions={setupActions} allowPrimary onAction={runSetupAction} />}
                            {onOpenSummaryModelSettings && <SetupModelRow name="기록 정리 모델" description="대화록을 요약하고 정리할 때 사용합니다.">
                                {summaryModel === 'installed' ? <SetupModelComplete />
                                    : !summaryModel ? <span className="text-xs text-muted-foreground">확인 중</span>
                                        : <Button variant="outline" aria-label={summaryModel === 'missing' ? '기록 정리 모델 받기' : '기록 정리 모델 설정'} onClick={() => {
                                            close();
                                            window.requestAnimationFrame(() => onOpenSummaryModelSettings(summaryModel === 'missing'));
                                        }}>{summaryModel === 'missing' ? '받기' : '설정'}</Button>}
                            </SetupModelRow>}
                        </section>}
                        <p role="status" aria-atomic="true" className="sr-only">{setupLiveText}</p>
                    </>}
                    {desktop && available && <>
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>업데이트 패키지(ZIP)를 받고 별도 폴더에 압축을 풉니다.</li>
                            <li>작업을 저장하고 이 PC의 모든 LMO 회의록 창을 종료합니다.</li>
                            <li>패키지의 안내에 따라 기존 설치 폴더에 적용한 뒤 다시 실행합니다.</li>
                        </ol>
                    </>}
                    {!desktop && !firstEngineInstall && showFileDownload && <>
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>작업을 저장하고 이 PC의 모든 {LOCAL_ENGINE_NAME} 창을 닫습니다.</li>
                            <li>설치 파일을 실행합니다. 설치 후 자동으로 다시 연결됩니다.</li>
                        </ol>
                        <details>
                            <summary>Windows 보안 경고</summary>
                            <p>받은 사이트와 파일을 확인하세요. 회사 PC라면 관리자에게 문의하세요.</p>
                        </details>
                    </>}
                    {showFileDownload && blocked && <StatusBanner tone="warning" heading="작업이 끝난 뒤 다운로드할 수 있습니다">
                        분석·요약·모델 준비가 끝난 뒤 다시 눌러 주세요.
                    </StatusBanner>}
                    {downloadUrl && !firstEngineInstall && !blocked && !activity.verified && !activityChecking && <StatusBanner tone="warning" heading="다른 창의 작업도 확인해 주세요">
                        <p>연결 상태를 확인하지 못했습니다. 분석·요약·모델 다운로드가 모두 끝난 뒤 진행해 주세요.</p>
                        <label className="mt-2 flex items-start gap-2">
                            <input type="checkbox" className="mt-1" checked={manuallyChecked}
                                disabled={requestingDownload}
                                onChange={event => { manualCheckRef.current = event.target.checked; setManuallyChecked(event.target.checked); }} />
                            작업을 마치고 작성 중인 내용을 저장했습니다.
                        </label>
                    </StatusBanner>}
                    {/* In the checklist the ticked first step says the same once the engine is connected. */}
                    {message && !(firstEngineInstall && setupConnected) && !updateFinished && <p role="status">{message}</p>}
                    {showFileDownload && !showModelSetup && !downloadUrl && !checking && <p>받을 파일이 확인되면 다운로드 버튼이 활성화됩니다.</p>}
                    {!showModelSetup && !downloadInFirstStep && downloadNotice}
                </div>
                </div>
                {!showModelSetup && !downloadInFirstStep && (showFileDownload || desktop) && <div className="local-engine-pairing-actions shrink-0 flex-wrap">
                    {desktop && <Button variant="ghost" disabled={checking} onClick={() => void checkDesktop(true)}><RefreshCw size={15} />다시 확인</Button>}
                    {/* The downloaded file is the next step outside the first-install checklist. */}
                    <Button variant={!firstEngineInstall && downloadStarted ? 'primary' : 'outline'} onClick={close}>
                        {!showFileDownload || (firstEngineInstall ? downloadDone : downloadStarted) ? '닫기' : '나중에'}
                    </Button>
                    {downloadButton}
                </div>}
            </div>
        </div>, document.body)}
    </UpdateContext.Provider>;
};
