import React, { useEffect, useRef } from 'react';
import { Globe, HardDrive, Laptop, ShieldCheck, X } from 'lucide-react';
import { TooltipIconButton } from './components/common';
import type { RuntimeKind } from './runtimeEnvironment';

interface LocalProcessingNoticeProps {
    runtime: RuntimeKind;
    /** Setting-aware storage sentence; do not promise a retention the engine does not apply. */
    storageMessage: string;
    onClose: () => void;
}

export const LocalProcessingNotice: React.FC<LocalProcessingNoticeProps> = ({
    runtime,
    storageMessage,
    onClose,
}) => {
    const dialogRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const closeRef = useRef(onClose);
    useEffect(() => {
        closeRef.current = onClose;
    }, [onClose]);
    const isWeb = runtime === 'web-local-engine';

    useEffect(() => {
        const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const focusTimer = window.setTimeout(() => contentRef.current?.focus(), 0);
        const handleKeyDown = (event: KeyboardEvent) => {
            const dialog = dialogRef.current;
            // A dialog opened above this one (the pairing code dialog) owns Escape and Tab while it has focus.
            if (event.defaultPrevented || !dialog) return;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest('[aria-modal="true"]') && !dialog.contains(target)) return;
            // Without focus in either dialog, the one opened later (later in the page) is on top.
            const modals = document.querySelectorAll('[aria-modal="true"]');
            if (modals[modals.length - 1] !== dialog) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                closeRef.current();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = [...dialog.querySelectorAll<HTMLElement>(
                'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
            )];
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (!dialog.contains(document.activeElement)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            } else if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            window.clearTimeout(focusTimer);
            document.removeEventListener('keydown', handleKeyDown);
            window.setTimeout(() => previousFocus?.isConnected && previousFocus.focus(), 0);
        };
    }, []);

    return (
        <div
            className="local-processing-backdrop"
            onMouseDown={event => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby="local-processing-title"
                aria-describedby="local-processing-summary"
                className="local-processing-dialog"
            >
                <div className="local-processing-close">
                    <TooltipIconButton variant="ghost" className="h-9 w-9" onClick={onClose}
                        aria-label="처리·보관 방식 닫기" tooltip="닫기" allowEscapeThrough icon={<X size={18} aria-hidden="true" />} />
                </div>
                <div ref={contentRef} className="local-processing-content" role="region" aria-label="처리 방식 안내 내용" tabIndex={0}>
                    <div className="local-processing-header pr-9">
                        <span className="icon-badge" aria-hidden="true">
                            <ShieldCheck size={20} />
                        </span>
                        <h2 id="local-processing-title">처리·보관 방식</h2>
                    </div>
                    <dl id="local-processing-details" className="local-processing-details">
                        <div>
                            <dt><Laptop size={15} aria-hidden="true" />처리</dt>
                            <dd id="local-processing-summary">음성 인식, 참석자 구분, 요약까지 모두 이 PC에서 합니다.</dd>
                        </div>
                        <div>
                            <dt><Globe size={15} aria-hidden="true" />인터넷</dt>
                            <dd>
                                {isWeb
                                    ? '웹사이트 접속, 업데이트 확인, 연결 프로그램과 모델 다운로드에 사용합니다.'
                                    : '업데이트를 확인하거나 프로그램과 모델을 받을 때 사용합니다.'}
                            </dd>
                        </div>
                        <div>
                            <dt><HardDrive size={15} aria-hidden="true" />보관</dt>
                            <dd>{storageMessage}</dd>
                        </div>
                    </dl>
                </div>
            </div>
        </div>
    );
};
