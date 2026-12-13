import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleHelp, Download, MonitorDown, ShieldCheck, X } from 'lucide-react';
import { Button, StatusBanner, TooltipIconButton } from './components/common';
import { fetchDesktopInstallRelease, type DesktopInstallLookup } from './desktopRelease';
import { LocalProcessingNotice } from './LocalProcessingNotice';

type LoadRelease = typeof fetchDesktopInstallRelease;

function ReviewTrialDownload() {
    return <details className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
        <summary className="cursor-pointer">LMO 심사 지원 시스템 · 테스트용</summary>
        <form method="post" action="/downloads/review-test" target="_blank" rel="noopener" autoComplete="off"
            className="mt-2 flex flex-wrap items-center gap-2" onSubmit={event => {
                const form = event.currentTarget;
                setTimeout(() => form.reset(), 0);
            }}>
            <input type="password" name="password" aria-label="테스트 다운로드 비밀번호" required maxLength={64}
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5 text-foreground"
                placeholder="다운로드 비밀번호" />
            <button type="submit" className="rounded border border-border px-3 py-1.5 text-foreground hover:bg-muted">
                Windows 설치 파일 받기
            </button>
        </form>
    </details>;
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
        <dialog ref={dialogRef} className="local-engine-pairing-dialog m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-auto"
            aria-labelledby="desktop-install-title" aria-describedby="desktop-install-description"
            onCancel={event => { event.preventDefault(); onClose(); }}
            onKeyDown={event => {
                if (event.key === 'Tab' || event.key === 'Escape') event.stopPropagation();
            }}>
            <div className="local-engine-pairing-header">
                <h3 id="desktop-install-title" ref={titleRef} tabIndex={-1} className="outline-none">데스크톱 앱 받기</h3>
                <TooltipIconButton aria-label="데스크톱 앱 안내 닫기" tooltip="닫기" variant="ghost" className="h-9 w-9"
                    icon={<X size={18} aria-hidden="true" />} allowEscapeThrough onClick={onClose} />
            </div>
            <div className="mt-4 space-y-4 text-sm leading-6">
                <p id="desktop-install-description">Windows에서 웹 연결용 프로그램을 설치하지 않고 데스크톱 앱을 실행할 수 있습니다.</p>
                <ol className="list-decimal space-y-1 pl-5">
                    <li>받은 ZIP을 원하는 폴더에 모두 압축 풀어 주세요.</li>
                    <li>폴더 안의 <strong>lmo_audio.exe</strong>를 실행해 주세요.</li>
                    <li>앱의 모델 준비 안내를 따라 주세요. 인터넷과 추가 저장 공간이 필요합니다.</li>
                </ol>
                <p className="border-t border-border pt-3 text-muted-foreground">웹에서 작성한 회의록은 데스크톱 앱으로 자동으로 옮겨지지 않습니다. 기존 데스크톱 앱은 앱 안의 업데이트 안내를 이용해 주세요.</p>
                {lookup && lookup.status !== 'available' && <StatusBanner tone="warning" heading={
                    lookup.status === 'unpublished' ? '아직 다운로드가 공개되지 않았습니다' : '다운로드 정보를 확인하지 못했습니다'
                }>잠시 후 다시 확인해 주세요.</StatusBanner>}
                <p role="status" className="text-muted-foreground">
                    {!lookup ? '다운로드 정보를 확인하고 있습니다.'
                        : lookup.status === 'available' ? `Windows용 ZIP · ${Math.ceil(lookup.release.bytes / 1_000_000)} MB` : ''}
                </p>
            </div>
            <div className="local-engine-pairing-actions flex-wrap">
                {lookup?.status === 'available' && <a className="btn btn-primary" href={lookup.release.downloadUrl}
                    download target="_blank" rel="noopener noreferrer">
                    <Download size={16} aria-hidden="true" />Windows용 ZIP 받기
                </a>}
                {lookup && lookup.status !== 'available' && <Button onClick={() => {
                    setLookup(null);
                    setAttempt(current => current + 1);
                }}>다시 확인</Button>}
            </div>
            {lookup?.status === 'available' && lookup.reviewTrial && <ReviewTrialDownload />}
        </dialog>, document.body,
    );
}

export function WriterHelpMenu({ storageMessage, loadRelease = fetchDesktopInstallRelease }: { storageMessage: string; loadRelease?: LoadRelease }) {
    const [expanded, setExpanded] = useState(false);
    const [dialog, setDialog] = useState<'privacy' | 'download' | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const wrapperRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!expanded) return;
        const outside = (event: PointerEvent) => {
            if (event.target instanceof Node && !wrapperRef.current?.contains(event.target)) setExpanded(false);
        };
        document.addEventListener('pointerdown', outside);
        return () => document.removeEventListener('pointerdown', outside);
    }, [expanded]);

    const openDialog = (next: 'privacy' | 'download') => {
        triggerRef.current?.focus();
        setExpanded(false);
        setDialog(next);
    };
    const closeDialog = () => {
        setDialog(null);
        requestAnimationFrame(() => triggerRef.current?.focus());
    };

    return <><div className="relative shrink-0" ref={wrapperRef}
        onBlur={event => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setExpanded(false);
        }}
        onKeyDown={event => {
            if (event.key !== 'Escape' || !expanded) return;
            event.stopPropagation();
            setExpanded(false);
            triggerRef.current?.focus();
        }}>
        <TooltipIconButton ref={triggerRef} variant="ghost" className="h-9 w-9" aria-label="도움말"
            tooltip="도움말" tooltipSide="left" allowEscapeThrough icon={<CircleHelp size={20} aria-hidden="true" />}
            aria-expanded={expanded} aria-controls={expanded ? 'writer-help-options' : undefined}
            onClick={() => setExpanded(current => !current)} />
        {expanded && <div className="menu-panel absolute right-0 top-full z-20 mt-1 w-48" id="writer-help-options">
            <button type="button" className="menu-item" aria-haspopup="dialog" onClick={() => openDialog('privacy')}>
                <ShieldCheck size={16} aria-hidden="true" />처리·보관 방식
            </button>
            <button type="button" className="menu-item" aria-haspopup="dialog" onClick={() => openDialog('download')}>
                <MonitorDown size={16} aria-hidden="true" />데스크톱 앱 받기
            </button>
        </div>}
    </div>
        {dialog === 'download' && <DesktopInstallGuide loadRelease={loadRelease} onClose={closeDialog} />}
        {dialog === 'privacy' && createPortal(<LocalProcessingNotice runtime="web-local-engine" mode="help"
            storageMessage={storageMessage} onClose={closeDialog} />, document.body)}
    </>;
}
