import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, ChevronRight, Download, FileSearch, MonitorDown, X } from 'lucide-react';
import { Button, StatusBanner, TooltipIconButton } from './components/common';
import { fetchDesktopInstallRelease, type DesktopInstallLookup } from './desktopRelease';
import { LocalProcessingNotice } from './LocalProcessingNotice';

type LoadRelease = typeof fetchDesktopInstallRelease;

const downloadStyle = "btn btn-primary min-w-28 gap-2";
const iconStyle = "hidden shrink-0 rounded-xl bg-primary/10 p-2 text-primary sm:block";
const downloadLabel = <><Download size={16} aria-hidden="true" />다운로드</>;

function browserPlatform() {
    const { userAgentData } = navigator as Navigator & { userAgentData?: { platform?: string } };
    return userAgentData?.platform || navigator.platform;
}

type TrialRequest = (body: URLSearchParams, signal: AbortSignal) => Promise<Response>;
const requestTrial: TrialRequest = (body, signal) => fetch('/downloads/review-test', {
    method: 'POST', body, signal, redirect: 'error', mode: 'same-origin', cache: 'no-store',
});

function ReviewTrialDownload({ disabled, request }: { disabled: boolean; request: TrialRequest }) {
    const pending = useRef<AbortController | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const input = useRef<HTMLInputElement>(null);
    useEffect(() => () => pending.current?.abort(), []);

    async function submit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (pending.current || !input.current) return;
        const controller = new AbortController();
        pending.current = controller;
        const body = new URLSearchParams({ password: input.current.value });
        input.current.value = '';
        setBusy(true);
        setError('');
        try {
            const response = await request(body, controller.signal);
            if (controller.signal.aborted) return;
            if (response.status === 403) {
                setError('비밀번호가 맞지 않습니다.');
                return;
            }
            if (response.status !== 200 || response.headers.get('content-type') !== 'application/octet-stream'
                || !response.headers.get('content-disposition')?.startsWith('attachment;')) {
                await response.body?.cancel();
                setError('지금은 다운로드할 수 없습니다.');
                return;
            }
            const file = await response.blob();
            if (controller.signal.aborted) return;
            const length = response.headers.get('content-length');
            if (!file.size || (length !== null && file.size !== Number(length))) {
                setError('파일을 다시 받아 주세요.');
                return;
            }
            const link = document.createElement('a');
            link.href = URL.createObjectURL(file);
            link.download = 'LMO_Review_Test_x64.exe';
            setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
            link.click();
            setRequested(false);
            requestAnimationFrame(() => trigger.current?.focus());
        } catch {
            if (!controller.signal.aborted) setError('연결을 확인하고 다시 시도해 주세요.');
        } finally {
            if (pending.current === controller) {
                pending.current = null;
                if (!controller.signal.aborted) {
                    setBusy(false);
                    input.current?.focus();
                }
            }
        }
    }
    const [requested, setRequested] = useState(false);
    const expanded = requested && !disabled;
    const trigger = useRef<HTMLButtonElement>(null);
    return <section className="border-t border-border pt-4">
        <div className="flex min-h-[8rem] flex-wrap items-center gap-3 min-[480px]:min-h-[4.5rem]">
            <FileSearch size={40} className={iconStyle} aria-hidden="true" />
            <div className="flex-1 basis-60">
                <h4 className="text-lg font-semibold">LMO 심사 지원 시스템 <span className="rounded bg-primary/10 px-2 py-1 text-xs text-primary">시험용</span></h4>
                {!expanded && <>
                    <p className="text-muted-foreground">심사자료에 질문하고 출처를 확인합니다.</p>
                    <p className="mt-1 text-xs text-muted-foreground">EXE · 64비트{!disabled && ' · 비밀번호 필요'}</p>
                </>}
                {expanded && <form autoComplete="off" className="mt-1 flex flex-wrap items-center gap-2" onSubmit={submit}>
                    <input ref={input} readOnly={busy} aria-describedby={error ? 'review-error' : undefined}
                        onChange={() => setError('')} autoFocus type="password" name="password" aria-label="테스트 다운로드 비밀번호" required maxLength={64}
                        className="min-w-0 basis-44 flex-1 rounded border border-border bg-background px-2 py-1.5 text-foreground"
                        placeholder="다운로드 비밀번호" />
                    <button type="button" className="btn" onClick={() => {
                        pending.current?.abort();
                        pending.current = null;
                        setBusy(false);
                        setError('');
                        setRequested(false);
                        requestAnimationFrame(() => trigger.current?.focus());
                    }}>취소</button>
                    <button type="submit" disabled={busy} className={downloadStyle}>{busy ? '받는 중…' : '확인 후 다운로드'}</button>
                    <span id="review-error" role="alert" className="basis-full min-h-4 text-xs text-destructive">{error}</span>
                </form>}
            </div>
            {!expanded && <button type="button" disabled={disabled} ref={trigger} className={downloadStyle}
                aria-label="LMO 심사 지원 시스템 다운로드" onClick={() => setRequested(true)}>
                {downloadLabel}
            </button>}
        </div>
    </section>;
}

function DesktopInstallGuide({ loadRelease, onClose, platform = browserPlatform(), trialRequest = requestTrial }: { trialRequest?: TrialRequest; loadRelease: LoadRelease; onClose: () => void; platform?: string }) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const titleRef = useRef<HTMLHeadingElement>(null);
    const [lookup, setLookup] = useState<DesktopInstallLookup | null>(null);
    const [attempt, setAttempt] = useState(0);
    const incompatible = /^(mac|ios|iphone|ipad|ipod|android|linux|chrome os|cros|freebsd)/i.test(platform);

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
            aria-labelledby="desktop-install-title"
            aria-describedby={incompatible ? 'desktop-install-platform desktop-install-description' : 'desktop-install-description'}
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
                <section className="py-4">
                    <div className="flex flex-wrap items-center gap-3">
                        <AudioLines size={40} className={iconStyle} aria-hidden="true" />
                        <div className="flex-1 basis-60">
                            <h4 className="text-lg font-semibold">회의록 데스크톱 앱</h4>
                            <p className="text-muted-foreground">{incompatible ? '회의를 녹음하고 회의록을 작성합니다.' : <>ZIP을 모두 풀고 <strong>lmo_audio.exe</strong>를 실행하세요.</>}</p>
                            <p role="status" className="mt-1 text-xs text-muted-foreground">
                                {!lookup ? '다운로드 정보를 확인하고 있습니다.'
                                    : lookup.status === 'available' ? `ZIP · ${Math.ceil(lookup.release.bytes / 1_000_000)} MB` : ''}
                            </p>
                        </div>
                        {lookup?.status === 'available' && (incompatible
                            ? <button type="button" disabled className={downloadStyle} aria-label="회의록 데스크톱 앱 ZIP 다운로드">
                                {downloadLabel}
                            </button>
                            : <a className={downloadStyle} href={lookup.release.downloadUrl}
                                aria-label="회의록 데스크톱 앱 ZIP 다운로드" download target="_blank" rel="noopener noreferrer">
                                {downloadLabel}
                            </a>)}
                    </div>
                    {lookup && lookup.status !== 'available' && <StatusBanner tone="warning" heading={
                        lookup.status === 'unpublished' ? '아직 다운로드가 공개되지 않았습니다' : '다운로드 정보를 확인하지 못했습니다'
                    }>잠시 후 다시 확인해 주세요.</StatusBanner>}
                    {lookup && lookup.status !== 'available' && <Button onClick={() => {
                        setLookup(null);
                        setAttempt(current => current + 1);
                    }}>다시 확인</Button>}
                    <p id="desktop-install-description" className="mt-3 text-[13px] leading-5 text-muted-foreground max-[479px]:min-h-10 sm:ml-[3.25rem]">
                        웹 회의록은 자동으로 옮겨지지 않습니다. 기존 앱은 앱 안에서 업데이트하세요.
                    </p>
                </section>
                {lookup?.status === 'available' && lookup.reviewTrial && <ReviewTrialDownload request={trialRequest} disabled={incompatible} />}
            </div>
        </dialog>, document.body,
    );
}

export function DesktopDownloadButton({ compact = false, loadRelease = fetchDesktopInstallRelease, platform, trialRequest }: { trialRequest?: TrialRequest; compact?: boolean; loadRelease?: LoadRelease; platform?: string }) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <>
        <button type="button" ref={trigger} className={compact ? 'sidebar-rail-button' : 'sidebar-utility-button'}
            aria-label="PC 버전 받기" title={compact ? 'PC 버전 받기' : undefined}
            aria-haspopup="dialog" onClick={() => setOpen(true)}>
            <MonitorDown size={compact ? 18 : 15} aria-hidden="true" />{!compact && 'PC 버전 받기'}
        </button>
        {open && <DesktopInstallGuide trialRequest={trialRequest} loadRelease={loadRelease} platform={platform} onClose={() => {
            setOpen(false);
            requestAnimationFrame(() => trigger.current?.focus());
        }} />}
    </>;
}

export function ProcessingInfoButton({ storageMessage }: { storageMessage: string }) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <>
        <Button ref={trigger} variant="ghost" className="ml-auto -mr-1 h-7 shrink-0 gap-0.5 px-1 py-0 text-[13px] text-primary"
            aria-label="처리·보관 방식 자세히" aria-haspopup="dialog" onClick={() => setOpen(true)}>
            자세히<ChevronRight size={15} aria-hidden="true" />
        </Button>
        {open && createPortal(<LocalProcessingNotice runtime="web-local-engine" mode="help"
            storageMessage={storageMessage} onClose={() => {
                setOpen(false);
                requestAnimationFrame(() => trigger.current?.focus());
            }} />, document.body)}
    </>;
}
