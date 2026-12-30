import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, Check, Download, FileSearch, MonitorDown, RefreshCw, ShieldCheck, X } from 'lucide-react';
import type { RuntimeKind } from './runtimeEnvironment';
import { Button, DownloadStopIcon, Input, ProgressBar, TooltipIconButton } from './components/common';
import { fetchDesktopInstallRelease, type DesktopInstallLookup } from './desktopRelease';
import { browserPlatform, canRunWindowsPrograms } from './devicePlatform';
import { LocalProcessingNotice } from './LocalProcessingNotice';
import { requestTrial, reviewTrialFilename } from './reviewTrialDownload';
import { readDownloadFile, saveDownloadedFile } from './downloadFile';
import { requestDesktopInstallArchive } from './publicDesktopArchive';

type LoadRelease = typeof fetchDesktopInstallRelease;

const downloadStyle = "min-w-28 gap-2";
const iconStyle = "hidden shrink-0 rounded-xl bg-primary/10 p-2 text-primary sm:block";
const downloadLabel = <><Download size={16} aria-hidden="true" />다운로드</>;
const retryDownloadLabel = <><Download size={16} aria-hidden="true" />다시 받기</>;
const downloadSizeLabel = (bytes: number) => `${Math.ceil(bytes / 1_000_000)} MB`;
const buildDateFormat = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: 'numeric', day: 'numeric',
});

// Keep download results and the detected installer update for this page visit,
// including closing/reopening the modal or switching the sidebar layout.
let completedZipIdentity: string | null = null;
let completedReview: { bytes?: number; version?: string; generatedAt?: string } | null = null;
let reviewInstallerUpdated = false;

type TrialRequest = typeof requestTrial;
type ZipRequest = typeof requestDesktopInstallArchive;
type TrialPhase = 'idle' | 'password' | 'verifying' | 'downloading';
type TrialAvailability = 'checking' | 'available' | 'unavailable' | 'unknown';
type DownloadProgress = { received: number; total: number | null };

function ownsDownloadFocus(row: HTMLElement | null): boolean {
    return document.activeElement === document.body || Boolean(row?.contains(document.activeElement));
}

function restoreDownloadFocus(row: React.RefObject<HTMLElement | null>, button: React.RefObject<HTMLButtonElement | null>) {
    if (!ownsDownloadFocus(row.current)) return;
    requestAnimationFrame(() => {
        if (ownsDownloadFocus(row.current)) button.current?.focus({ preventScroll: true });
    });
}

function DownloadProgressDisplay({ progress, label }: { progress: DownloadProgress; label: string }) {
    const percent = progress.total === null ? null : Math.floor(progress.received * 100 / progress.total);
    return <div className="min-w-0 space-y-1">
        <div className="flex items-center justify-between gap-2 text-xs">
            <span>{progress.received === 0 ? '다운로드 준비 중' : '다운로드 중'}</span>
            {percent !== null && <span className="tabular-nums text-primary">{percent}%</span>}
        </div>
        <ProgressBar size="sm" label={label} value={percent ?? 0} indeterminate={percent === null} />
    </div>;
}

function DownloadStopButton({ buttonRef, label, onClick }: {
    buttonRef: React.RefObject<HTMLButtonElement | null>; label: string; onClick: () => void;
}) {
    return <Button ref={buttonRef} variant="ghost" className="pc-download-stop gap-2 whitespace-nowrap text-foreground" onClick={onClick} aria-label={label}>
        <DownloadStopIcon />중지
    </Button>;
}

function DownloadNotice({ appName, completed, notice, error, errorId }: {
    appName: string; completed: boolean; notice: string; error: string; errorId?: string;
}) {
    return <div className="pc-download-notice text-xs">
        {error ? <span id={errorId} role="alert" className="text-destructive">{error}</span>
            : <span role="status" aria-label={`${appName} 다운로드 상태`} className="pc-download-status text-muted-foreground">
                {completed ? <><span className="inline-flex items-center gap-1 text-[var(--status-success-fg)] font-medium">
                    <Check size={14} aria-hidden="true" />다운로드 완료
                </span><span>· 다운로드 목록을 확인하세요.</span></> : notice}
            </span>}
    </div>;
}

function DownloadHeading({ name, bytes, updated = false }: {
    name: string; bytes?: number; updated?: boolean;
}) {
    return <div className="pc-download-heading">
        <h4 className="text-lg font-semibold">
            {name}{updated && <sup aria-hidden="true" className="pc-download-new ml-1.5 text-[12px] font-bold">NEW</sup>}
        </h4>
        {bytes !== undefined && <span className="text-xs text-muted-foreground tabular-nums">{downloadSizeLabel(bytes)}</span>}
    </div>;
}

function DownloadBuildDetails({ version, generatedAt }: { version?: string; generatedAt?: string }) {
    return <div className="pc-download-build-details flex min-h-4 flex-wrap items-baseline gap-x-2 text-xs tabular-nums leading-4 text-muted-foreground">
        {version && <span className="whitespace-nowrap">버전 {version}</span>}
        {generatedAt && <span className={version ? 'whitespace-nowrap border-l border-border pl-2' : 'whitespace-nowrap'}>
            빌드 날짜 <time dateTime={generatedAt}>{buildDateFormat.format(Date.parse(generatedAt))}</time>
        </span>}
    </div>;
}

function DesktopZipDownload({ incompatible, lookup, request, retry }: {
    incompatible: boolean; lookup: DesktopInstallLookup | null; request: ZipRequest; retry: () => void;
}) {
    const pending = useRef<AbortController | null>(null);
    const row = useRef<HTMLElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const stopButton = useRef<HTMLButtonElement>(null);
    const [progress, setProgress] = useState<DownloadProgress | null>(null);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');
    const [completedIdentity, setCompletedIdentity] = useState(completedZipIdentity);
    const downloading = progress !== null;
    const release = lookup?.status === 'available' ? lookup.release : undefined;
    const availableIdentity = release ? release.sha256 ?? release.commit : null;
    const completed = !incompatible && !downloading && availableIdentity !== null && completedIdentity === availableIdentity;
    useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
    useEffect(() => {
        if (downloading && ownsDownloadFocus(row.current)) stopButton.current?.focus({ preventScroll: true });
    }, [downloading]);

    function finish(message: string, failed = false) {
        setProgress(null);
        setError(failed ? message : '');
        setNotice(failed ? '' : message);
        restoreDownloadFocus(row, trigger);
    }

    const stop = () => {
        pending.current?.abort();
        pending.current = null;
        finish('다운로드를 중지했습니다.');
    };

    async function start() {
        if (pending.current || incompatible || !release) return;
        const controller = new AbortController();
        pending.current = controller;
        completedZipIdentity = null;
        setCompletedIdentity(null);
        setNotice('');
        setError('');
        setProgress({ received: 0, total: release.bytes });
        const fail = (message: string) => {
            if (pending.current === controller && !controller.signal.aborted) finish(message, true);
        };
        try {
            const response = await request(release, controller.signal);
            if (controller.signal.aborted) { await response.body?.cancel().catch(() => undefined); return; }
            if (response.status !== 200 || response.headers.get('content-type') !== 'application/octet-stream'
                || !response.headers.get('content-disposition')?.startsWith('attachment;')) {
                await response.body?.cancel();
                fail('지금은 다운로드할 수 없습니다.');
                return;
            }
            const length = response.headers.get('content-length');
            if (length !== null && Number(length) !== release.bytes) {
                await response.body?.cancel();
                fail('파일을 다시 받아 주세요.');
                return;
            }
            const file = await readDownloadFile(response, release.bytes, controller.signal, received => {
                if (pending.current === controller) setProgress({ received, total: release.bytes });
            });
            if (controller.signal.aborted) return;
            if (!file) { fail('파일을 다시 받아 주세요.'); return; }
            saveDownloadedFile(file, `LMO_PC_${release.commit.slice(0, 8)}.zip`);
            completedZipIdentity = release.sha256 ?? release.commit;
            setCompletedIdentity(completedZipIdentity);
            finish('');
        } catch {
            fail('연결을 확인하고 다시 시도해 주세요.');
        } finally {
            if (pending.current === controller) pending.current = null;
        }
    }

    return <section ref={row} className="py-4">
        <div className="pc-download-row">
            <AudioLines size={40} className={iconStyle} aria-hidden="true" />
            <div className="pc-download-content">
                <div>
                    <DownloadHeading name="회의록 PC앱" bytes={release?.bytes} />
                    <DownloadBuildDetails version={release?.version} generatedAt={release?.generatedAt} />
                </div>
                <div className="pc-download-controls" data-downloading={Boolean(progress)}>
                    {progress ? <DownloadProgressDisplay progress={progress} label="회의록 PC앱 ZIP 다운로드 진행률" />
                        : <div role="status" className="min-w-0 text-xs leading-4 text-muted-foreground">
                            {incompatible ? <p className="text-[13px] leading-5">음성·영상으로 회의록을 작성합니다.</p>
                                : lookup?.status === 'available' ? <p className="text-[13px] leading-5">압축 해제 후 <strong>lmo_audio.exe</strong>를 실행하세요.</p>
                                    : <p>{!lookup ? '다운로드 정보 확인 중' : lookup.status === 'unpublished'
                                        ? '아직 다운로드가 공개되지 않았습니다' : '다운로드 정보를 확인하지 못했습니다.'}</p>}
                        </div>}
                    <div className="pc-download-actions">
                        {progress ? <DownloadStopButton buttonRef={stopButton} label="회의록 PC앱 ZIP 다운로드 중지" onClick={stop} />
                            : !incompatible && lookup && lookup.status !== 'available' ? <Button className={downloadStyle} onClick={retry}><RefreshCw size={16} aria-hidden="true" />다시 확인</Button>
                            : <Button ref={trigger} disabled={incompatible || lookup?.status !== 'available'} className={downloadStyle}
                                variant={completed ? 'outline' : 'primary'} aria-label={`회의록 PC앱 ZIP ${completed ? '다시 받기' : '다운로드'}`}
                                onClick={() => void start()}>{completed ? retryDownloadLabel : downloadLabel}</Button>}
                    </div>
                </div>
                <DownloadNotice appName="회의록 PC앱" completed={completed} notice={notice} error={error} />
            </div>
        </div>
    </section>;
}

function ReviewTrialDownload({ incompatible, availability, bytes, version, generatedAt, request, refreshRelease }: {
    incompatible: boolean; availability: TrialAvailability; bytes?: number; version?: string; generatedAt?: string;
    request: TrialRequest; refreshRelease: () => void;
}) {
    const disabled = incompatible || availability !== 'available';
    const pending = useRef<AbortController | null>(null);
    const row = useRef<HTMLElement>(null);
    const [phase, setPhase] = useState<TrialPhase>('idle');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [completion, setCompletion] = useState(completedReview);
    const [updated, setUpdated] = useState(reviewInstallerUpdated);
    const [progress, setProgress] = useState<{ received: number; total: number | null }>({ received: 0, total: null });
    const input = useRef<HTMLInputElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const stopButton = useRef<HTMLButtonElement>(null);
    const focusAfterLookup = useRef(false);
    useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
    useEffect(() => {
        if (!ownsDownloadFocus(row.current)) return;
        if (phase === 'password') input.current?.focus({ preventScroll: true });
        if (phase === 'downloading') stopButton.current?.focus({ preventScroll: true });
    }, [phase]);
    useEffect(() => {
        if (!focusAfterLookup.current || availability === 'checking' || phase !== 'idle') return;
        focusAfterLookup.current = false;
        if (!disabled) restoreDownloadFocus(row, trigger);
    }, [availability, disabled, phase]);

    const cancel = () => {
        pending.current?.abort();
        pending.current = null;
        setError('');
        setNotice(phase === 'downloading' ? '다운로드를 중지했습니다.' : '');
        setPhase('idle');
        restoreDownloadFocus(row, trigger);
    };

    async function submit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (pending.current || !input.current) return;
        const controller = new AbortController();
        pending.current = controller;
        completedReview = null;
        setCompletion(null);
        const password = input.current.value;
        input.current.value = '';
        setPhase('verifying');
        setError('');
        setNotice('');
        const fail = (message: string) => {
            if (pending.current !== controller || controller.signal.aborted) return;
            setError(message);
            setPhase('password');
        };
        try {
            const response = await request(password, controller.signal);
            if (controller.signal.aborted) { await response.body?.cancel().catch(() => undefined); return; }
            if (response.status === 403) {
                await response.body?.cancel();
                fail('비밀번호가 맞지 않습니다.');
                return;
            }
            if (response.status !== 200 || response.headers.get('content-type') !== 'application/octet-stream'
                || !response.headers.get('content-disposition')?.startsWith('attachment;')) {
                await response.body?.cancel();
                fail('지금은 다운로드할 수 없습니다.');
                return;
            }
            if (response.headers.get('X-Review-Trial-Version') !== (version ?? null)
                || response.headers.get('X-Review-Trial-Built-At') !== (generatedAt ?? null)) {
                await response.body?.cancel();
                if (pending.current !== controller || controller.signal.aborted) return;
                focusAfterLookup.current = ownsDownloadFocus(row.current);
                reviewInstallerUpdated = true;
                setUpdated(true);
                setPhase('idle');
                refreshRelease();
                return;
            }
            const length = response.headers.get('content-length');
            const total = length === null ? null : Number(length);
            if (total !== null && (!Number.isSafeInteger(total) || total <= 0)) {
                await response.body?.cancel();
                fail('파일을 다시 받아 주세요.');
                return;
            }
            setProgress({ received: 0, total });
            setPhase('downloading');
            const file = await readDownloadFile(response, total, controller.signal, received => {
                if (pending.current === controller) setProgress({ received, total });
            });
            if (controller.signal.aborted) return;
            if (!file) { fail('파일을 다시 받아 주세요.'); return; }
            saveDownloadedFile(file, reviewTrialFilename(response.headers.get('content-disposition')));
            completedReview = { bytes, version, generatedAt };
            reviewInstallerUpdated = false;
            setCompletion(completedReview);
            setUpdated(false);
            setPhase('idle');
            setNotice('');
            restoreDownloadFocus(row, trigger);
        } catch {
            fail('연결을 확인하고 다시 시도해 주세요.');
        } finally {
            if (pending.current === controller) pending.current = null;
        }
    }
    const enteringPassword = !disabled && (phase === 'password' || phase === 'verifying');
    const downloading = !disabled && phase === 'downloading';
    const completed = !disabled && phase === 'idle' && completion !== null && completion.bytes === bytes
        && completion.version === version && completion.generatedAt === generatedAt;
    const showUpdate = updated && !disabled;
    return <section ref={row} className="border-t border-border pt-4">
        <div className="pc-download-row">
            <FileSearch size={40} className={iconStyle} aria-hidden="true" />
            <div className="pc-download-content">
                <div>
                    <DownloadHeading name="LMO 심사지원 PC앱"
                        bytes={availability === 'available' ? bytes : undefined} updated={showUpdate} />
                    <span role="status" className="sr-only">{showUpdate ? '새 심사지원 설치 파일' : ''}</span>
                    <DownloadBuildDetails version={version} generatedAt={generatedAt} />
                </div>
                {enteringPassword ? <form autoComplete="off" className="pc-download-controls" onSubmit={submit}>
                    <Input ref={input} readOnly={phase === 'verifying'} aria-describedby={error ? 'review-error' : undefined}
                        onChange={() => setError('')} type="password" name="password" aria-label="다운로드 비밀번호" required maxLength={64}
                        className="min-w-0 w-full"
                        placeholder="다운로드 비밀번호" />
                    <div className="pc-download-actions">
                        <TooltipIconButton type="button" variant="ghost" aria-label="취소" tooltip="취소" icon={<X size={16} aria-hidden="true" />} onClick={cancel} />
                        <Button type="submit" disabled={phase === 'verifying'} className={downloadStyle}>{phase === 'verifying' ? '확인 중…' : downloadLabel}</Button>
                    </div>
                </form> : <div className="pc-download-controls" data-downloading={downloading}>
                    {downloading ? <DownloadProgressDisplay progress={progress} label="LMO 심사지원 PC앱 다운로드 진행률" />
                        : <div role="status" className="min-w-0 text-xs leading-4 text-muted-foreground">
                            {incompatible ? <p className="text-[13px] leading-5">심사 자료를 검토합니다.</p>
                                : availability === 'available' ? <p className="text-[13px] leading-5">
                                    <span>받은 설치 파일을 실행하세요</span>{!completed && <span> / 비밀번호 필요</span>}
                                </p>
                                    : <p>{availability === 'checking' ? '다운로드 정보 확인 중'
                                        : availability === 'unknown' ? '다운로드 정보 미확인' : '현재 다운로드 불가'}</p>}
                        </div>}
                    <div className="pc-download-actions">
                        {downloading ? <DownloadStopButton buttonRef={stopButton} label="LMO 심사지원 PC앱 다운로드 중지" onClick={cancel} />
                            : <Button disabled={disabled} ref={trigger} className={downloadStyle} variant={completed ? 'outline' : 'primary'}
                            aria-label={`LMO 심사지원 PC앱 ${completed ? '다시 받기' : '다운로드'}`} onClick={() => { setNotice(''); setPhase('password'); }}>
                            {completed ? retryDownloadLabel : downloadLabel}
                        </Button>}
                    </div>
                </div>}
                <DownloadNotice appName="LMO 심사지원 PC앱" completed={completed}
                    notice={notice}
                    error={error} errorId="review-error" />
            </div>
        </div>
    </section>;
}

function DesktopInstallGuide({ loadRelease, onClose, platform = browserPlatform(), trialRequest = requestTrial, zipRequest = requestDesktopInstallArchive }: { trialRequest?: TrialRequest; zipRequest?: ZipRequest; loadRelease: LoadRelease; onClose: () => void; platform?: string }) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const titleRef = useRef<HTMLHeadingElement>(null);
    const [lookup, setLookup] = useState<DesktopInstallLookup | null>(null);
    const [attempt, setAttempt] = useState(0);
    const incompatible = !canRunWindowsPrograms(platform);
    const trialRelease = lookup?.status === 'available' && lookup.reviewTrial ? lookup : null;
    const trialAvailability: TrialAvailability = !lookup ? 'checking' : lookup.status === 'available'
        ? trialRelease ? 'available' : 'unavailable' : 'unknown';

    const retryLookup = () => {
        setLookup(null);
        setAttempt(current => current + 1);
    };

    useEffect(() => {
        const dialog = dialogRef.current;
        dialog?.showModal();
        titleRef.current?.focus();
        return () => dialog?.close();
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        void loadRelease(controller.signal).then(result => {
            if (!controller.signal.aborted) setLookup(result);
        });
        return () => controller.abort();
    }, [attempt, loadRelease]);

    return createPortal(
        <dialog style={{ maxWidth: '32rem' }} ref={dialogRef} className="local-engine-pairing-dialog m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-auto"
            data-no-engine-resume=""
            aria-labelledby="desktop-install-title"
            aria-describedby={incompatible ? 'desktop-install-platform' : undefined}
            onCancel={event => { event.preventDefault(); onClose(); }}
            onKeyDown={event => {
                if (event.key === 'Tab' || event.key === 'Escape') event.stopPropagation();
            }}>
            <div className="local-engine-pairing-header sticky top-0 z-10 bg-background">
                <div className="flex flex-wrap items-center gap-2">
                    <h3 id="desktop-install-title" ref={titleRef} tabIndex={-1} className="outline-none">PC 버전 받기</h3>
                    {incompatible && <span id="desktop-install-platform" className="rounded bg-primary/10 px-2 py-1 text-xs font-medium text-primary">Windows 전용</span>}
                </div>
                <TooltipIconButton aria-label="PC 버전 안내 닫기" tooltip="닫기" variant="ghost" className="h-9 w-9"
                    icon={<X size={18} aria-hidden="true" />} allowEscapeThrough onClick={onClose} />
            </div>
            <div className="text-sm leading-6">
                <DesktopZipDownload incompatible={incompatible} lookup={lookup} request={zipRequest} retry={retryLookup} />
                <ReviewTrialDownload request={trialRequest} refreshRelease={retryLookup} incompatible={incompatible} availability={trialAvailability}
                    bytes={trialRelease?.reviewTrialBytes} version={trialRelease?.reviewTrialVersion} generatedAt={trialRelease?.reviewTrialGeneratedAt} />
            </div>
        </dialog>, document.body,
    );
}

export function DesktopDownloadButton({ compact = false, loadRelease = fetchDesktopInstallRelease, platform, trialRequest, zipRequest }: { trialRequest?: TrialRequest; zipRequest?: ZipRequest; compact?: boolean; loadRelease?: LoadRelease; platform?: string }) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <>
        <button type="button" ref={trigger} className={compact ? 'sidebar-rail-button' : 'sidebar-utility-button'}
            data-no-engine-resume=""
            aria-label="PC 버전 받기" title={compact ? 'PC 버전 받기' : undefined}
            aria-haspopup="dialog" onClick={() => setOpen(true)}>
            <MonitorDown size={compact ? 18 : 15} aria-hidden="true" />{!compact && 'PC 버전 받기'}
        </button>
        {open && <DesktopInstallGuide trialRequest={trialRequest} zipRequest={zipRequest} loadRelease={loadRelease} platform={platform} onClose={() => {
            setOpen(false);
            requestAnimationFrame(() => trigger.current?.focus());
        }} />}
    </>;
}

export function ProcessingInfoButton({ storageMessage, runtime = 'web-local-engine' }: { storageMessage: string; runtime?: RuntimeKind }) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <>
        <button ref={trigger} type="button" className="writer-privacy-button"
            aria-label="파일은 이 PC 밖으로 나가지 않습니다. 처리·보관 방식 자세히" aria-haspopup="dialog" onClick={() => setOpen(true)}>
            <ShieldCheck size={17} aria-hidden="true" />
            파일은 이 PC 밖으로 나가지 않습니다
        </button>
        {open && createPortal(<LocalProcessingNotice runtime={runtime}
            storageMessage={storageMessage} onClose={() => {
                setOpen(false);
                requestAnimationFrame(() => trigger.current?.focus());
            }} />, document.body)}
    </>;
}
