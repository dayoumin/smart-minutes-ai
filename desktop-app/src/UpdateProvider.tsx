import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, RefreshCw, X } from 'lucide-react';
import { UpdateSummary } from './UpdateSummary';
import { AppToast, Button, TooltipIconButton, StatusBanner, getAppToastHost, type AppToastMessage } from './components/common';
import { UpdateContext, type SetupProgress, type UpdateControls } from './UpdateContext';
import { useLocalEngineConnection } from './LocalEngineConnectionContext';
import { requiresLocalEngineUpdate } from './localEngineConnection';
import { getLocalEngineInstallerNotice, isNewerEngineVersion } from './localEngineRelease';
import { getDistributionUrl } from './localEngineDistribution';
import { getRuntimeEnvironment, getTauriInvoke } from './runtimeEnvironment';
import { rememberFirstInstallRequest, wasFirstInstallRequested } from './firstInstallRequest';
import { openExternalUrl } from './apiBase';
import { BRAND_NAME, LOCAL_ENGINE_NAME } from './brand';
import { localEngineClient } from './localEngineClient';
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
}

/** How long a downloaded engine update counts as "being installed" without the version changing. */
const UPDATE_INSTALL_WINDOW_MS = 30 * 60_000;
/** Same short form as the status row: the full version only when the base versions match. */
const shortVersions = (from: string, to: string) => {
    const core = (version: string) => version.split(/[-+]/)[0];
    return core(from) === core(to) ? `${from} → ${to}` : `${core(from)} → ${core(to)}`;
};

const requestInstallerFile = (url: string) => {
    // Attachment errors must never replace a tab containing an unsaved meeting.
    const link = document.createElement('a');
    link.href = url;
    link.download = '';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.append(link);
    link.click();
    link.remove();
};

export const UpdateProvider: React.FC<Props> = ({ children, busy, isBusy }) => {
    const desktop = getRuntimeEnvironment().kind === 'tauri-desktop';
    const { snapshot, latestRelease, connectAfterInstall, checkBeforeInstall } = useLocalEngineConnection();
    const [installed, setInstalled] = useState<DesktopReleaseIdentity | null>(null);
    const [release, setRelease] = useState<DesktopRelease | null>(null);
    const [checking, setChecking] = useState(false);
    const [checked, setChecked] = useState(false);
    const [open, setOpen] = useState(false);
    const [purpose, setPurpose] = useState<'install' | 'update'>('update');
    const [firstEngineInstall, setFirstEngineInstall] = useState(false);
    const [firstInstallDownloadRequested, setFirstInstallDownloadRequested] = useState(() => wasFirstInstallRequested());
    const [firstInstallWaiting, setFirstInstallWaiting] = useState(false);
    const [firstInstallChecking, setFirstInstallChecking] = useState(false);
    const [firstInstallHeld, setFirstInstallHeld] = useState<UpdateControls['firstInstallHeld']>(null);
    const firstInstallCheckRef = useRef<object | null>(null);
    const [setup, reportSetup] = useState<SetupProgress>('disconnected');
    const setupPendingRef = useRef(false);
    const [updateInstall, setUpdateInstall] = useState<{ from: string; at: number } | null>(null);
    const [toast, setToast] = useState<AppToastMessage | null>(null);
    const [lastUpdate, setLastUpdate] = useState<{ from: string; to: string } | null>(null);
    const [message, setMessage] = useState('');
    const [guideDownloadStarted, setGuideDownloadStarted] = useState(false);
    const [activity, setActivity] = useState<BackendUpdateActivity>({ busy: false, verified: false });
    const [activityChecking, setActivityChecking] = useState(false);
    const [manuallyChecked, setManuallyChecked] = useState(false);
    const [requestingDownload, setRequestingDownload] = useState(false);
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
    useEffect(() => {
        if (!snapshot.engineVersion) return;
        setFirstInstallDownloadRequested(false);
        setFirstInstallHeld(null);
    }, [snapshot.engineVersion]);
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

    // Only the writer can confirm readiness. A browser download does not mean installation succeeded.
    useEffect(() => {
        if (setup === 'models-missing') setupPendingRef.current = true;
        if (setup !== 'ready' || !setupPendingRef.current) return;
        setupPendingRef.current = false;
        setToast({ id: Date.now(), tone: 'success', message: '준비가 끝났습니다. 이제 분석할 수 있습니다.' });
    }, [setup]);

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
            const targets = [opener, scope?.querySelector<HTMLElement>('.writer-start-button'), ...fallbacks, scope?.querySelector<HTMLElement>('.writer-header .page-title'),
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

    const setupConnected = setup !== 'disconnected';
    useEffect(() => {
        if (open && firstEngineInstall && (firstInstallDetected || setupConnected)) close();
    }, [open, firstEngineInstall, firstInstallDetected, setupConnected, close]);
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
    const downloadStarted = guideDownloadStarted;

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
            else requestInstallerFile(downloadUrl);
            if (epoch !== guideEpochRef.current) return;
            if (firstEngineInstall) {
                rememberFirstInstallRequest();
                setFirstInstallDownloadRequested(true);
                connectAfterInstall();
                close();
                return;
            }
            setGuideDownloadStarted(true);
            // Installing replaces the running engine: until it reports a new version, a lost connection is expected.
            // A repair reinstalls the same version, so only an update guide expects a new one.
            if (!desktop && purpose === 'update' && snapshot.engineVersion) {
                setUpdateInstall({ from: snapshot.engineVersion, at: Date.now() });
            }
            setMessage(desktop
                ? '다운로드한 패키지를 안내에 따라 적용해 주세요.'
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

    const startFirstInstall = useCallback(async () => {
        // While the browser's question goes unanswered the file can still be taken.
        const skipWait = Boolean(firstInstallCheckRef.current) && firstInstallWaiting && snapshot.blockedBy === 'permission-pending';
        if (firstInstallCheckRef.current && !skipWait) return;
        if (!installerUrl || snapshot.engineVersion || latestBusyRef.current()) { openGuide('install'); return; }
        // Asking here is the evidence that this PC is being set up here.
        setupPendingRef.current = true;
        // A repeat, or a download chosen after closing the browser's question, wants the file itself.
        if (skipWait) {
            firstInstallCheckRef.current = null;
            setFirstInstallWaiting(false);
            setFirstInstallChecking(false);
        } else if (!firstInstallDownloadRequested && !firstInstallHeld) {
            const check = {};
            firstInstallCheckRef.current = check;
            // A stopped engine refuses at once; only a wait worth explaining is shown.
            const showWait = window.setTimeout(() => setFirstInstallChecking(true), 400);
            // By then an open prompt was probably overlooked; the card says so only when one may be open.
            const showPromptPlace = window.setTimeout(() => setFirstInstallWaiting(true), 10_000);
            const result = await checkBeforeInstall();
            window.clearTimeout(showWait);
            window.clearTimeout(showPromptPlace);
            if (firstInstallCheckRef.current !== check) return;
            firstInstallCheckRef.current = null;
            setFirstInstallWaiting(false);
            setFirstInstallChecking(false);
            if (result === 'prompt-closed' || result === 'unresponsive') setFirstInstallHeld(result);
            if (result !== 'no-response') return;
        }
        requestInstallerFile(installerUrl);
        rememberFirstInstallRequest();
        setFirstInstallDownloadRequested(true);
    }, [checkBeforeInstall, firstInstallDownloadRequested, firstInstallHeld, firstInstallWaiting, installerUrl, openGuide, snapshot.blockedBy, snapshot.engineVersion]);
    const firstInstallNotice = getLocalEngineInstallerNotice(latestRelease, import.meta.env.VITE_LOCAL_ENGINE_TEST_RELEASE === 'true');
    const controls = useMemo(() => ({ available, openGuide, guideOpen: open, updateInstalling: Boolean(updateInstall), firstInstallDownloadRequested,
        startFirstInstall: () => void startFirstInstall(), firstInstallChecking, firstInstallWaiting, firstInstallHeld, installerNotice: firstInstallNotice, reportSetup }),
        [available, open, openGuide, updateInstall, firstInstallDownloadRequested, startFirstInstall, firstInstallChecking, firstInstallWaiting, firstInstallHeld, firstInstallNotice]);
    const title = desktop ? '데스크톱 앱 업데이트' : purpose === 'install' ? '연결 프로그램 설치' : `${LOCAL_ENGINE_NAME} 업데이트`;
    const summaryState = checking || (desktop && !checked) ? 'checking' : engineUpdateRequired ? 'required' : available ? 'available'
        : updateFinished ? 'finished'
        : (desktop ? installed && release : snapshot.engineVersion && latestRelease &&
            (snapshot.engineVersion === latestRelease.version || isNewerEngineVersion(snapshot.engineVersion, latestRelease.version)))
            ? 'current' : 'unknown';
    const downloadButton = showFileDownload && <Button variant={downloadStarted ? 'outline' : 'primary'} disabled={blocked || !downloadUrl || checking || activityChecking || requestingDownload
        || (!firstEngineInstall && !activity.verified && !manuallyChecked)} onClick={() => void download()}>
        <Download size={15} />{requestingDownload ? '확인 중' : downloadStarted ? '다시 받기' : desktop ? '업데이트 받기' : firstEngineInstall ? '파일 받기' : '설치 파일 받기'}
    </Button>;
    const securityWarning = <div role="note" className="shrink-0 rounded-[var(--radius-btn)] border border-border px-3 py-2 text-sm leading-5 text-muted-foreground">
        <p className="font-medium text-foreground">Windows 보안 경고가 뜨면</p>
        {installerNotice && <p>{installerNotice}</p>}
        <p>파일 출처를 확인하세요.</p>
    </div>;
    const busyNotice = '작업이 끝난 뒤 다운로드할 수 있습니다';
    return <UpdateContext.Provider value={controls}>
        {toast && !settingsOpen && createPortal(<AppToast message={toast.message} tone={toast.tone} closeLabel="알림 닫기" onClose={() => setToast(null)} />, getAppToastHost())}
        <div className="contents" inert={open || undefined}>{children}</div>
        {open && createPortal(<div className="local-engine-pairing-backdrop" data-no-engine-resume="" onMouseDown={event => {
            if (event.target === event.currentTarget) close();
        }}>
            <div ref={dialogRef} className={`local-engine-pairing-dialog max-h-[85vh] ${purpose === 'update' ? 'flex flex-col' : firstEngineInstall ? 'h-72 flex flex-col' : 'overflow-y-auto'}`} role="dialog" aria-modal="true"
                aria-labelledby="update-guide-title" aria-describedby={firstEngineInstall ? undefined : 'update-guide-description'} tabIndex={-1}>
                <div className="local-engine-pairing-header shrink-0 items-center">
                    <h3 id="update-guide-title">{title}</h3>
                    <TooltipIconButton variant="ghost" tooltip="닫기" allowEscapeThrough aria-label={purpose === 'install' ? '설치 안내 닫기' : '업데이트 안내 닫기'} icon={<X size={18} aria-hidden="true" />} onClick={close} />
                </div>
                <div ref={guideBodyRef} className={`mt-3 text-sm leading-6 ${firstEngineInstall ? 'flex-1 ' : ''}${purpose === 'update' || firstEngineInstall ? 'min-h-0 overflow-y-auto custom-scrollbar' : ''}`}>
                <div className={firstEngineInstall ? 'flex h-full flex-col gap-2' : 'space-y-3'}>
                    {purpose === 'update' && <UpdateSummary state={summaryState} desktop={desktop}
                        installed={desktop ? (installed ? new Date(installed.generatedAt).toLocaleString('ko-KR') : undefined) : snapshot.engineVersion}
                        latest={desktop ? (release ? new Date(release.generatedAt).toLocaleString('ko-KR') : undefined) : showEngineVersions ? latestRelease.version : undefined} />}
                    {purpose === 'install' && !firstEngineInstall && <p id="update-guide-description">기존 회의록·설정·모델은 유지됩니다.</p>}
                    {purpose === 'update' && noNewerPackage && <p>설치된 버전보다 새로운 파일이 없습니다. 관리자에게 문의해 주세요.</p>}
                    {firstEngineInstall && <>
                        <p>설치 파일을 실행한 뒤 작성 화면으로 돌아오세요.</p>
                        {securityWarning}
                    </>}
                    {desktop && available && <>
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>업데이트 패키지(ZIP)를 받고 별도 폴더에 압축을 풉니다.</li>
                            <li>작업을 저장하고 이 PC의 모든 {BRAND_NAME} 창을 종료합니다.</li>
                            <li>패키지의 안내에 따라 기존 설치 폴더에 적용한 뒤 다시 실행합니다.</li>
                        </ol>
                    </>}
                    {!desktop && !firstEngineInstall && showFileDownload && <>
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>작업을 저장하고 이 PC의 모든 {LOCAL_ENGINE_NAME} 창을 닫습니다.</li>
                            <li>설치 파일을 실행합니다. 설치 후 자동으로 다시 연결됩니다.</li>
                        </ol>
                        {securityWarning}
                    </>}
                    {showFileDownload && blocked && firstEngineInstall && <p role="status">{busyNotice}</p>}
                    {showFileDownload && blocked && !firstEngineInstall && <StatusBanner tone="warning" heading={busyNotice}>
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
                    {message && !updateFinished && <p role="status">{message}</p>}
                    {showFileDownload && !downloadUrl && !checking && <p>받을 파일이 확인되면 다운로드 버튼이 활성화됩니다.</p>}
                    {firstEngineInstall && <div className="mt-auto flex justify-end [&>button]:min-w-28">{downloadButton}</div>}
                </div>
                </div>
                {!firstEngineInstall && (showFileDownload || desktop) && <div className="local-engine-pairing-actions shrink-0 flex-wrap">
                    {desktop && <Button variant="ghost" disabled={checking} onClick={() => void checkDesktop(true)}><RefreshCw size={15} />다시 확인</Button>}
                    {downloadButton}
                </div>}
            </div>
        </div>, document.body)}
    </UpdateContext.Provider>;
};
