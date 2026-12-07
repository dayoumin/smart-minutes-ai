import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Download, Loader2, RefreshCw, X } from 'lucide-react';
import { AppToast, Button, IconButton, StatusBanner, type AppToastMessage } from './components/common';
import { UpdateContext, type SetupProgress } from './UpdateContext';
import type { WriterStatusAction, WriterStatusRow } from './writerStatusRow';
import { useLocalEngineConnection } from './LocalEngineConnectionContext';
import { isNewerEngineVersion } from './localEngineRelease';
import { getDistributionUrl } from './localEngineDistribution';
import { getRuntimeEnvironment, getTauriInvoke } from './runtimeEnvironment';
import { openExternalUrl } from './apiBase';
import { LOCAL_ENGINE_NAME } from './brand';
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
/** Fix buttons that only check again: the checklist keeps following them instead of closing. */
const IN_PLACE_SETUP_ACTIONS = new Set(['probe', 'recheck-readiness', 'recheck-engine']);
const isSetupDone = (row: WriterStatusRow) => row.stage === 'input' || row.stage === 'ready';
const setupRowKey = (row: WriterStatusRow) => JSON.stringify([row.stage, row.state, row.busy, row.title, row.message, row.actions]);

type SetupStepStatus = 'done' | 'current' | 'pending';
const SetupStep: React.FC<{ status: SetupStepStatus; title: string; children?: React.ReactNode }> = ({ status, title, children }) =>
    <li className="flex gap-3" aria-current={status === 'current' ? 'step' : undefined}>
        <span className="status-done" aria-hidden="true">
            {status === 'done'
                ? <CheckCircle2 size={18} />
                : <span className={`h-2.5 w-2.5 rounded-full ${status === 'current' ? 'bg-primary' : 'bg-border-strong'}`} />}
        </span>
        <div className="min-w-0 flex-1">
            <p className={status === 'pending' ? 'text-muted-foreground' : 'font-medium'}>
                {title}{status === 'done' && <span className="sr-only"> 완료</span>}
            </p>
            {status === 'current' && children}
        </div>
    </li>;

export const UpdateProvider: React.FC<Props> = ({ children, busy, isBusy }) => {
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
    const setupActionRef = useRef<SetupProgress['runAction'] | null>(null);
    const setupKeyRef = useRef('');
    const setupPendingRef = useRef(false);
    const [updateInstall, setUpdateInstall] = useState<{ from: string; at: number } | null>(null);
    const [toast, setToast] = useState<AppToastMessage | null>(null);
    const [lastUpdate, setLastUpdate] = useState<{ from: string; to: string } | null>(null);
    const [message, setMessage] = useState('');
    const [downloadStarted, setDownloadStarted] = useState(false);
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
    const openerRef = useRef<HTMLElement | null>(null);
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

    const available = desktop
        ? Boolean(release && installed && isNewerDesktopRelease(release, installed))
        : Boolean(snapshot.updateRequired || (latestRelease && snapshot.engineVersion
            && isNewerEngineVersion(latestRelease.version, snapshot.engineVersion)));
    const openGuide = useCallback((nextPurpose: 'install' | 'update' = 'update') => {
        openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setPurpose(nextPurpose);
        const firstInstall = !desktop && nextPurpose === 'install' && !snapshot.engineVersion;
        setFirstEngineInstall(firstInstall);
        // Opening the first-install guide is the evidence that this PC is being set up here.
        if (firstInstall) setupPendingRef.current = true;
        setDownloadStarted(false);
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
    useEffect(() => {
        if (!setup) return;
        if (setup.state === 'models-missing') {
            setupPendingRef.current = true;
            return;
        }
        if (!isSetupDone(setup) || !setupPendingRef.current) return;
        setupPendingRef.current = false;
        // The open checklist shows the same completion in place.
        if (!guideShowsSetup) setToast({ id: Date.now(), tone: 'success', message: '준비가 끝났습니다. 이제 분석할 수 있습니다.' });
    }, [guideShowsSetup, setup]);

    // A downloaded update counts as being installed until the engine reports another version (then one
    // confirmation) or the window passes.
    useEffect(() => {
        if (!updateInstall) return undefined;
        const version = snapshot.engineVersion;
        if (version && version !== updateInstall.from) {
            setUpdateInstall(null);
            if (isNewerEngineVersion(version, updateInstall.from)) {
                setLastUpdate({ from: updateInstall.from, to: version });
                setToast({ id: Date.now(), tone: 'success', message: `업데이트했습니다 (${updateInstall.from} → ${version})` });
            }
            return undefined;
        }
        const timer = window.setTimeout(() => setUpdateInstall(null),
            Math.max(0, updateInstall.at + UPDATE_INSTALL_WINDOW_MS - Date.now()));
        return () => window.clearTimeout(timer);
    }, [snapshot.engineVersion, updateInstall]);

    useEffect(() => {
        if (!toast) return undefined;
        const timer = window.setTimeout(() => setToast(current => (current?.id === toast.id ? null : current)), 6000);
        return () => window.clearTimeout(timer);
    }, [toast]);
    const close = useCallback(() => {
        guideEpochRef.current += 1;
        downloadRequestRef.current?.abort();
        downloadRequestRef.current = null;
        setRequestingDownload(false);
        setOpen(false);
        window.requestAnimationFrame(() => {
            if (openerRef.current?.isConnected) openerRef.current.focus();
            else document.querySelector<HTMLElement>('[data-update-entry]')?.focus();
        });
    }, []);

    useEffect(() => {
        if (!open) return;
        dialogRef.current?.focus();
        const keydown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
            if (event.key !== 'Tab') return;
            event.stopPropagation();
            const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]') ?? [])];
            const first = items[0];
            const last = items[items.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
                event.preventDefault(); last?.focus();
            } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) {
                event.preventDefault(); first?.focus();
            }
        };
        document.addEventListener('keydown', keydown, true);
        return () => document.removeEventListener('keydown', keydown, true);
    }, [close, open]);

    useEffect(() => {
        if (!open) return;
        // An authorization change invalidates the old check and its download consent.
        // Start unknown again; otherwise an aborted check can leave the button locked.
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
        if (!desktop && snapshot.authorization !== 'authenticated') return;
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
    }, [desktop, firstEngineInstall, open, snapshot.authorization]);

    useEffect(() => {
        if (busy) { manualCheckRef.current = false; setManuallyChecked(false); }
    }, [busy]);

    const installerUrl = latestRelease?.downloadUrl
        ?? getDistributionUrl(import.meta.env.VITE_LOCAL_ENGINE_INSTALLER_URL);
    const engineUpdateUrl = latestRelease?.downloadUrl
        ?? getDistributionUrl(import.meta.env.VITE_LOCAL_ENGINE_UPDATE_URL);
    const downloadUrl = desktop ? (available ? release?.downloadUrl : undefined)
        : purpose === 'install' ? installerUrl : available ? engineUpdateUrl : undefined;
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
            setDownloadStarted(true);
            // Installing replaces the running engine: until it reports a new version, a lost connection is expected.
            // A repair reinstalls the same version, so only an update guide expects a new one.
            if (!desktop && purpose === 'update' && snapshot.engineVersion) {
                setUpdateInstall({ from: snapshot.engineVersion, at: Date.now() });
            }
            setMessage(desktop
                ? '다운로드를 요청했습니다. 아래 순서로 적용해 주세요.'
                : firstEngineInstall ? '다운로드를 요청했습니다.'
                    : '다운로드를 요청했습니다. 받은 설치 파일을 실행해 주세요. 설치가 끝나면 자동으로 다시 연결합니다.');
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
    const setupConnected = Boolean(setup && setup.stage !== 'connection');
    const setupDone = Boolean(setup && isSetupDone(setup));
    const downloadDone = downloadStarted || setupConnected;
    const setupActions = (setup?.actions ?? []).filter(action => action.kind !== 'download' && action.kind !== 'update');
    const runSetupAction = (action: WriterStatusAction) => {
        const run = setupActionRef.current;
        if (!run) return;
        // A connection check stays in the checklist (the browser may ask for access); anything else opens its own screen.
        if (IN_PLACE_SETUP_ACTIONS.has(action.kind)) {
            run(action);
            return;
        }
        close();
        window.requestAnimationFrame(() => run(action));
    };
    const setupStepDetail = (showTitle: boolean) => <>
        {showTitle && setup?.title && <p className="mt-1 flex items-center gap-1.5">
            {setup.busy && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
            <span>{setup.title}{setup.message && <span className="text-muted-foreground"> · {setup.message}</span>}</span>
        </p>}
        {setupActions.length > 0 && <div className="mt-2 flex flex-wrap gap-2">
            {setupActions.map((action, index) => <Button key={action.kind}
                variant={index === setupActions.length - 1 ? 'primary' : 'outline'}
                disabled={action.disabled} onClick={() => runSetupAction(action)}>{action.label}</Button>)}
        </div>}
    </>;
    // The success banner announces completion itself.
    const setupLiveText = !firstEngineInstall || !setup || setupDone ? '' : [setup.title, setup.message].filter(Boolean).join(' ');

    // A step that finishes removes its button; keep focus inside the dialog instead of losing it to the page.
    useEffect(() => {
        if (!open) return;
        const dialog = dialogRef.current;
        if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
    }, [open, setup]);

    const controls = useMemo(() => ({ available, openGuide, guideOpen: open, updateInstalling: Boolean(updateInstall), reportSetup }),
        [available, open, openGuide, reportSetup, updateInstall]);
    const title = desktop ? '데스크톱 앱 업데이트' : purpose === 'install' ? `${LOCAL_ENGINE_NAME} 설치` : `${LOCAL_ENGINE_NAME} 업데이트`;
    return <UpdateContext.Provider value={controls}>
        {toast && createPortal(<AppToast message={toast.message} tone={toast.tone} closeLabel="알림 닫기" onClose={() => setToast(null)} />, document.body)}
        <div className="contents" inert={open || undefined}>{children}</div>
        {open && createPortal(<div className="local-engine-pairing-backdrop" onMouseDown={event => {
            if (event.target === event.currentTarget) close();
        }}>
            <div ref={dialogRef} className="local-engine-pairing-dialog max-h-[85vh] overflow-y-auto" role="dialog" aria-modal="true"
                aria-labelledby="update-guide-title" aria-describedby="update-guide-description" tabIndex={-1}>
                <div className="local-engine-pairing-header">
                    <h3 id="update-guide-title">{title}</h3>
                    <IconButton aria-label="업데이트 안내 닫기" icon={<X size={18} />} onClick={close} />
                </div>
                <div className="mt-4 space-y-3 text-sm leading-6">
                    <p id="update-guide-description">{desktop ? '받은 업데이트 패키지는 직접 적용해 주세요.'
                        : firstEngineInstall ? '설치부터 분석 준비까지 차례로 안내합니다.' : '기존 회의록·설정·모델은 유지됩니다.'}</p>
                    {firstEngineInstall && <>
                        <ol className="space-y-3" aria-label="처음 준비 단계">
                            <SetupStep status={downloadDone ? 'done' : 'current'} title="설치 파일 받기">
                                <p className="text-muted-foreground">아래 ‘설치 파일 받기’를 눌러 주세요.</p>
                            </SetupStep>
                            <SetupStep status={setupConnected ? 'done' : downloadDone ? 'current' : 'pending'} title="설치하고 연결하기">
                                <p>받은 파일을 실행해 설치한 뒤 이 창에서 연결을 확인해 주세요. Chrome이 물으면 ‘허용’을 눌러 주세요.</p>
                                <p className="text-muted-foreground">보안 경고가 뜨면 ‘Windows의 PC 보호’ 화면에서 <strong>추가 정보 → 실행</strong>을 누릅니다.</p>
                                {setupStepDetail(setup?.state !== 'intro')}
                            </SetupStep>
                            <SetupStep status={setupDone ? 'done' : setupConnected ? 'current' : 'pending'} title="분석 모델 받기">
                                {setupStepDetail(true)}
                            </SetupStep>
                        </ol>
                        {setupDone && <StatusBanner tone="success" heading="준비가 끝났습니다">
                            이제 영상·음성 파일을 골라 분석할 수 있습니다.
                        </StatusBanner>}
                        <p role="status" aria-atomic="true" className="sr-only">{setupLiveText}</p>
                    </>}
                    {desktop ? <>
                        {available && installed && release ? <p>설치본: {new Date(installed.generatedAt).toLocaleString('ko-KR')}<br />새 버전: {new Date(release.generatedAt).toLocaleString('ko-KR')}</p>
                            : <p>{checking ? '새 버전을 확인하고 있습니다.' : !installed && checked
                                ? '이 실행 파일의 빌드 정보를 확인할 수 없습니다. 자동으로 업데이트 파일을 선택하지 않습니다.'
                                : !release && checked ? '지금은 공개된 업데이트 정보를 확인할 수 없습니다. 현재 앱은 계속 사용할 수 있습니다.'
                                : '새로 받을 업데이트가 없습니다.'}</p>}
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>업데이트 패키지(ZIP)를 받고 별도 폴더에 압축을 풉니다.</li>
                            <li>작업을 저장하고 이 PC의 모든 LMO 회의록 창을 종료합니다.</li>
                            <li>패키지의 안내에 따라 기존 설치 폴더에 적용한 뒤 다시 실행합니다.</li>
                        </ol>
                        <p>기존 회의록·설정·모델을 유지하는 업데이트 패키지를 사용합니다. 다른 PC에서 처음 시작할 때는 신규 설치 패키지가 필요합니다.</p>
                    </> : !firstEngineInstall && <>
                        {purpose === 'update' && <p>{snapshot.updateRequired
                            ? '새 분석을 시작하려면 업데이트가 필요합니다.'
                            : available ? '새 버전이 있습니다. 현재 작업을 마친 뒤 업데이트할 수 있습니다.'
                            : downloadStarted && lastUpdate && lastUpdate.to === snapshot.engineVersion
                                ? `업데이트했습니다 (${lastUpdate.from} → ${lastUpdate.to}). 이 창을 닫아도 됩니다.`
                            : '새 업데이트가 확인되지 않았습니다. 웹 화면은 작업을 마친 뒤 직접 새로고침하면 최신 버전으로 열립니다.'}</p>}
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>작업을 저장하고 이 PC의 모든 {LOCAL_ENGINE_NAME} 창을 종료한 뒤 설치 파일을 실행합니다.</li>
                            {/* The installer starts the engine itself; the page reconnects on its own. */}
                            <li>설치가 끝나면 자동으로 다시 연결합니다. 이 화면은 그대로 두셔도 됩니다.</li>
                        </ol>
                        <div>
                            <p className="font-medium">설치할 때 보안 경고가 뜨면</p>
                            <p>‘Windows의 PC 보호’ 화면에서 <strong>추가 정보 → 실행</strong>을 눌러 주세요.</p>
                        </div>
                    </>}
                    {blocked && <StatusBanner tone="warning" heading="작업이 끝난 뒤 다운로드할 수 있습니다">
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
                    {message && <p role="status">{message}</p>}
                    {!downloadUrl && !checking && <p>받을 파일이 확인되면 다운로드 버튼이 활성화됩니다.</p>}
                </div>
                <div className="local-engine-pairing-actions flex-wrap">
                    {desktop && <Button variant="ghost" disabled={checking} onClick={() => void checkDesktop(true)}><RefreshCw size={15} />다시 확인</Button>}
                    {/* After a download request the next step is to run the file, so 닫기 becomes primary; the
                        first-install checklist keeps its own next step primary until everything is ready. */}
                    <Button variant={(firstEngineInstall ? setupDone : downloadStarted) ? 'primary' : 'outline'} onClick={close}>
                        {(firstEngineInstall ? downloadDone : downloadStarted) ? '닫기' : '나중에'}
                    </Button>
                    {/* Once the engine is installed the checklist has nothing to download, and a download now would
                        skip the update guide's activity consent. */}
                    {!(firstEngineInstall && (setupConnected || snapshot.engineVersion)) && <Button variant={downloadStarted ? 'outline' : 'primary'} disabled={blocked || !downloadUrl || checking || activityChecking || requestingDownload
                        || (!firstEngineInstall && !activity.verified && !manuallyChecked)} onClick={() => void download()}>
                        <Download size={15} />{requestingDownload ? '확인 중' : downloadStarted ? '다시 받기' : desktop ? '업데이트 받기' : '설치 파일 받기'}
                    </Button>}
                </div>
            </div>
        </div>, document.body)}
    </UpdateContext.Provider>;
};
