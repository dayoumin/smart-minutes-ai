import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, ChevronRight, Download, FileSearch, Info, MonitorDown, X } from 'lucide-react';
import { Button, StatusBanner, TooltipIconButton } from './components/common';
import { fetchDesktopInstallRelease, type DesktopInstallLookup } from './desktopRelease';
import { LocalProcessingNotice } from './LocalProcessingNotice';

type LoadRelease = typeof fetchDesktopInstallRelease;

const downloadStyle = "btn btn-primary min-w-32 gap-2";
const iconStyle = "shrink-0 rounded-xl bg-primary/10 p-3 text-primary";

function ReviewTrialDownload() {
    const [expanded, setExpanded] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <section className="border-t border-border py-5">
        <div className="flex flex-wrap items-center gap-4">
            <FileSearch size={48} className={iconStyle} aria-hidden="true" />
            <div className="flex-1 basis-60">
                <h4 className="text-lg font-semibold">LMO 심사 지원 시스템 <span className="rounded bg-primary/10 px-2 py-1 text-xs text-primary">시험용</span></h4>
                <p className="text-muted-foreground">심사자료에 질문하고 인용된 원문을 확인합니다.</p>
                <p className="mt-2 text-xs text-muted-foreground">Windows 64비트 · EXE</p>
            </div>
            {!expanded && <button type="button" ref={trigger} className={downloadStyle}
                aria-label="LMO 심사 지원 시스템 다운로드" onClick={() => setExpanded(true)}>
                <Download size={16} aria-hidden="true" />다운로드
            </button>}
        </div>
        {expanded && <form method="post" action="/downloads/review-test" target="_blank" rel="noopener" autoComplete="off"
            className="mt-4 flex flex-wrap items-center gap-2" onSubmit={event => {
                const form = event.currentTarget;
                setTimeout(() => form.reset(), 0);
            }}>
            <input autoFocus type="password" name="password" aria-label="테스트 다운로드 비밀번호" required maxLength={64}
                className="min-w-0 basis-44 flex-1 rounded border border-border bg-background px-2 py-1.5 text-foreground"
                placeholder="다운로드 비밀번호" />

            <button type="button" className="btn" onClick={() => {
                setExpanded(false);
                requestAnimationFrame(() => trigger.current?.focus());
            }}>취소</button>
            <button type="submit" className={downloadStyle}>확인 후 다운로드</button>
        </form>}
    </section>;
}

function DesktopInstallGuide({ loadRelease, onClose }: { loadRelease: LoadRelease; onClose: () => void }) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const titleRef = useRef<HTMLHeadingElement>(null);
    const [lookup, setLookup] = useState<DesktopInstallLookup | null>(null);
    const [attempt, setAttempt] = useState(0);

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
        <dialog style={{ maxWidth: '49rem' }} ref={dialogRef} className="local-engine-pairing-dialog m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-auto"
            aria-labelledby="desktop-install-title" aria-describedby="desktop-install-description"
            onCancel={event => { event.preventDefault(); onClose(); }}
            onKeyDown={event => {
                if (event.key === 'Tab' || event.key === 'Escape') event.stopPropagation();
            }}>
            <div className="local-engine-pairing-header">
                <h3 id="desktop-install-title" ref={titleRef} tabIndex={-1} className="outline-none">PC 버전 받기</h3>
                <TooltipIconButton aria-label="PC 버전 안내 닫기" tooltip="닫기" variant="ghost" className="h-9 w-9"
                    icon={<X size={18} aria-hidden="true" />} allowEscapeThrough onClick={onClose} />
            </div>
            <div className="text-sm leading-6">
                <p id="desktop-install-description" className="mb-5 text-muted-foreground">Windows PC에서 사용할 앱을 선택하세요.</p>
                <section className="border-t border-border py-5">
                    <div className="flex flex-wrap items-center gap-4">
                        <AudioLines size={48} className={iconStyle} aria-hidden="true" />
                        <div className="flex-1 basis-60">
                            <h4 className="text-lg font-semibold">회의록 데스크톱 앱</h4>
                            <p className="text-muted-foreground">회의 음성을 녹음하고 회의록을 작성합니다.</p>
                            <p role="status" className="mt-2 text-xs text-muted-foreground">
                                {!lookup ? '다운로드 정보를 확인하고 있습니다.'
                                    : lookup.status === 'available' ? `Windows용 ZIP · ${Math.ceil(lookup.release.bytes / 1_000_000)} MB` : ''}
                            </p>
                        </div>
                        {lookup?.status === 'available' && <a className={downloadStyle} href={lookup.release.downloadUrl}
                            aria-label="Windows용 ZIP 받기" download target="_blank" rel="noopener noreferrer">
                            <Download size={16} aria-hidden="true" />다운로드
                        </a>}
                    </div>
                    {lookup && lookup.status !== 'available' && <StatusBanner tone="warning" heading={
                        lookup.status === 'unpublished' ? '아직 다운로드가 공개되지 않았습니다' : '다운로드 정보를 확인하지 못했습니다'
                    }>잠시 후 다시 확인해 주세요.</StatusBanner>}
                    {lookup && lookup.status !== 'available' && <Button onClick={() => {
                        setLookup(null);
                        setAttempt(current => current + 1);
                    }}>다시 확인</Button>}
                    <details className="mt-3 sm:ml-16">
                        <summary className="cursor-pointer font-medium text-primary">압축 해제 후 실행</summary>
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>받은 ZIP을 원하는 폴더에 모두 압축 풀어 주세요.</li>
                            <li>폴더 안의 <strong>lmo_audio.exe</strong>를 실행해 주세요.</li>
                            <li>앱의 모델 준비 안내를 따라 주세요. 인터넷과 추가 저장 공간이 필요합니다.</li>
                        </ol>
                        <p className="border-t border-border pt-3 text-muted-foreground">웹에서 작성한 회의록은 데스크톱 앱으로 자동으로 옮겨지지 않습니다. 기존 데스크톱 앱은 앱 안의 업데이트 안내를 이용해 주세요.</p>
                    </details>
                </section>
                {lookup?.status === 'available' && lookup.reviewTrial && <>
                    <ReviewTrialDownload />
                    <p className="flex items-center gap-2 border-t border-border pt-4 text-muted-foreground">
                        <Info size={16} aria-hidden="true" />시험용 앱을 받으려면 비밀번호가 필요합니다.
                    </p>
                </>}
            </div>
        </dialog>, document.body,
    );
}

export function DesktopDownloadButton({ compact = false, loadRelease = fetchDesktopInstallRelease }: { compact?: boolean; loadRelease?: LoadRelease }) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <>
        <button type="button" ref={trigger} className={compact ? 'sidebar-rail-button' : 'sidebar-utility-button'}
            aria-label="PC 버전 받기" title={compact ? 'PC 버전 받기' : undefined}
            aria-haspopup="dialog" onClick={() => setOpen(true)}>
            <MonitorDown size={compact ? 18 : 15} aria-hidden="true" />{!compact && 'PC 버전 받기'}
        </button>
        {open && <DesktopInstallGuide loadRelease={loadRelease} onClose={() => {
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
