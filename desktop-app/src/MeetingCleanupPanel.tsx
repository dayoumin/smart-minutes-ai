import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderOpen, Loader2, RotateCcw, X } from 'lucide-react';
import { isTauriRuntime } from './apiBase';
import { LOCAL_ENGINE_NAME, withJosa } from './brand';
import { AppToast, Button, getAppToastHost, SelectionActions, TooltipIconButton, useAppDialog, type AppToastMessage } from './components/common';
import { deleteStoredAnalyses } from './meetingDeletion';
import { readPcFiles, restoreStoredAnalyses, type PcFilesState } from './meetingRecovery';

const formatDate = (time: number): string => (
    time ? new Date(time).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' }) : '날짜 없음'
);

const formatBytes = (bytes: number): string => {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
    if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

interface MeetingCleanupPanelProps {
    onClose: () => void;
}

export const MeetingCleanupPanel: React.FC<MeetingCleanupPanelProps> = ({ onClose }) => {
    const appDialog = useAppDialog();
    const [pcFiles, setPcFiles] = useState<PcFilesState>({ status: 'checking' });
    const [pcDeleting, setPcDeleting] = useState(false);
    const [pcRestoring, setPcRestoring] = useState<{ done: number; total: number } | null>(null);
    const [pcSelectedIds, setPcSelectedIds] = useState<Set<string>>(() => new Set());
    const [pcMessage, setPcMessage] = useState('');
    const [toast, setToast] = useState<AppToastMessage | null>(null);
    const headingRef = useRef<HTMLHeadingElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const dialogRef = useRef<HTMLDivElement>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const busy = Boolean(pcDeleting || pcRestoring);
    useEffect(() => {
        const overflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        closeRef.current?.focus();
        return () => { document.body.style.overflow = overflow; };
    }, []);

    useEffect(() => {
        const handleKey = (event: KeyboardEvent) => {
            const dialog = dialogRef.current;
            if (!dialog || event.defaultPrevented) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                if (!busy) onClose();
            } else if (event.key === 'Tab') {
                const controls = [...dialog.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled, summary')]
                    .filter(item => item.getClientRects().length > 0);
                const first = controls[0];
                const last = controls[controls.length - 1];
                if (!controls.some(control => control === document.activeElement)
                    || document.activeElement === (event.shiftKey ? first : last)) {
                    event.preventDefault();
                    ((event.shiftKey ? last : first) ?? dialog).focus();
                }
            }
        };
        window.addEventListener('keydown', handleKey);
        return () => window.removeEventListener('keydown', handleKey);
    }, [busy, onClose]);

    // A button that turned disabled or went away drops focus to the page; bring it back into this view.
    const keepFocusInView = () => {
        const active = document.activeElement;
        if (!active || active === document.body || (active instanceof HTMLButtonElement && active.disabled)) {
            headingRef.current?.focus();
        }
    };

    useEffect(() => {
        if (!toast) return undefined;
        const timerId = window.setTimeout(() => setToast(current => (current?.id === toast.id ? null : current)), 5000);
        return () => window.clearTimeout(timerId);
    }, [toast]);

    const refresh = useCallback(async () => {
        setPcFiles({ status: 'checking' });
        setPcSelectedIds(new Set());
        const files = await readPcFiles().catch(() => ({ status: 'failed' as const }));
        if (mountedRef.current) setPcFiles(files);
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const restorePcFiles = async () => {
        if (pcFiles.status !== 'ready' || pcFiles.unlinked.length === 0 || busy) return;
        const targets = pcFiles.unlinked;
        const confirmed = await appDialog.confirm({
            title: `회의록 ${targets.length}개를 복구할까요?`,
            description: '다른 브라우저의 대화록과 정리도 포함될 수 있습니다. 폴더와 고정 상태는 복구되지 않습니다.',
            confirmLabel: '복구',
        });
        if (!confirmed || !mountedRef.current) return;
        setPcMessage('');
        setPcRestoring({ done: 0, total: targets.length });
        const outcome = await restoreStoredAnalyses(targets, done => {
            if (mountedRef.current) setPcRestoring({ done, total: targets.length });
        });
        if (!mountedRef.current) return;
        if (outcome.failed || outcome.unattempted) {
            setPcMessage([
                outcome.restored > 0 ? `회의록 ${outcome.restored}개를 복구했습니다.` : '',
                outcome.failed > 0 ? `${outcome.failed}개를 복구하지 못했습니다.` : '',
                outcome.unattempted > 0 ? `연결이 끊겨 ${outcome.unattempted}개는 시도하지 못했습니다.` : '',
                '남은 기록은 연결을 확인한 뒤 다시 복구할 수 있습니다.',
            ].filter(Boolean).join(' '));
        } else if (outcome.restored) {
            setToast({ id: Date.now(), tone: 'neutral', message: `회의록 ${outcome.restored}개를 복구했습니다.` });
        }
        await refresh();
        setPcRestoring(null);
        keepFocusInView();
    };

    const deletePcFiles = async () => {
        if (pcFiles.status !== 'ready' || busy) return;
        const jobIds = pcFiles.unlinked.map(file => file.jobId).filter(jobId => pcSelectedIds.has(jobId));
        if (!jobIds.length) return;
        const count = jobIds.length;
        const confirmed = await appDialog.confirm({
            title: `선택한 분석 결과 ${count}개를 삭제할까요?`,
            description: '다른 브라우저에서 쓰는 음성과 대화록도 삭제될 수 있습니다. 삭제한 파일로는 회의록을 복구할 수 없습니다.',
            confirmLabel: '삭제',
            tone: 'danger',
        });
        if (!confirmed || !mountedRef.current) return;
        setPcMessage('');
        setPcDeleting(true);
        const outcome = await deleteStoredAnalyses(jobIds);
        if (!mountedRef.current) return;
        if (outcome.interrupted || outcome.activeCount > 0 || outcome.protectedCount > 0 || outcome.failedCount > 0) {
            setPcMessage([
                outcome.deletedCount > 0 ? `${outcome.deletedCount}개를 삭제했습니다.` : '',
                outcome.activeCount > 0 ? `분석이 진행 중인 ${outcome.activeCount}개는 남겼습니다.` : '',
                outcome.protectedCount > 0 ? `연결 상태를 다시 확인해야 하는 ${outcome.protectedCount}개는 남겼습니다.` : '',
                outcome.failedCount > 0 ? `${outcome.failedCount}개는 지우지 못했습니다. 잠시 후 다시 시도해 주세요.` : '',
                outcome.interrupted
                    ? (isTauriRuntime()
                        ? '분석 기능과 연결이 끊겨 나머지는 지우지 못했습니다.'
                        : `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 응답하지 않아 나머지는 지우지 못했습니다.`)
                    : '',
            ].filter(Boolean).join(' '));
        } else {
            setToast({ id: Date.now(), tone: 'neutral', message: `이 PC의 분석 결과 ${outcome.deletedCount}개를 삭제했습니다.` });
        }
        await refresh();
        setPcDeleting(false);
        keepFocusInView();
    };

    const pcSentence = (() => {
        switch (pcFiles.status) {
            case 'checking': return '분석 파일 확인 중';
            case 'engine-unreachable': return isTauriRuntime()
                ? '분석 기능이 연결되면 확인할 수 있습니다.'
                : `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중일 때 확인할 수 있습니다.`;
            case 'engine-outdated': return `${withJosa(LOCAL_ENGINE_NAME, '을/를')} 업데이트하면 확인할 수 있습니다.`;
            case 'failed': return '이 PC에 남은 분석 파일을 확인하지 못했습니다. 잠시 후 다시 열어 주세요.';
            case 'ready': return pcFiles.unlinked.length === 0 ? '연결되지 않은 분석 파일이 없습니다.' : '';
        }
    })();

    return createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--bg-overlay)] p-4">
        <div className="meeting-cleanup-dialog flex flex-col overflow-hidden rounded-[var(--radius-dialog)] border border-border bg-background shadow-xl"
            ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="meeting-cleanup-title" tabIndex={-1} data-recovery="true">
            <header className="flex shrink-0 items-center justify-between border-b border-border px-6 py-3">
                <h2 id="meeting-cleanup-title" ref={headingRef} tabIndex={-1} className="text-base font-semibold">PC에서 회의록 복구</h2>
                <TooltipIconButton variant="ghost" ref={closeRef} aria-label="복구 창 닫기" tooltip="닫기" allowEscapeThrough
                    icon={<X size={16} aria-hidden="true" />} disabled={busy} onClick={onClose} />
            </header>
        <div className="meeting-cleanup custom-scrollbar flex flex-col px-6 py-5">
            <section className="settings-group" aria-labelledby="meeting-cleanup-files-title">
                <h4 id="meeting-cleanup-files-title" className="sr-only">이 PC의 분석 파일</h4>
                <div className="settings-list">
                    <div className="meeting-cleanup-pc" aria-busy={pcFiles.status === 'checking' || pcDeleting || Boolean(pcRestoring)}>
                        <div className="meeting-cleanup-pc-copy">
                            {pcFiles.status === 'ready' && pcFiles.unlinked.length > 0 ? (
                                <span className="meeting-cleanup-pc-title">연결되지 않은 분석 결과 {pcFiles.unlinked.length}개 · {formatBytes(pcFiles.sizeBytes)}</span>
                            ) : (
                                <span className="meeting-cleanup-empty" role="status">
                                    {pcFiles.status === 'checking'
                                        ? <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                                        : <FolderOpen size={16} aria-hidden="true" />}
                                    {pcSentence}
                                </span>
                            )}
                            {pcRestoring && <span className="meeting-cleanup-pc-status" role="status">회의록 복구 중 {pcRestoring.done}/{pcRestoring.total}</span>}
                            {pcMessage && <span className="meeting-cleanup-kept" role="alert">{pcMessage}</span>}
                        </div>
                        {pcFiles.status === 'ready' && pcFiles.unlinked.length > 0 && (
                            <Button type="button" variant="outline" aria-label="회의록 복구" className="h-8 shrink-0 px-3 text-xs" disabled={busy} onClick={() => void restorePcFiles()}>
                                {pcRestoring ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RotateCcw size={14} aria-hidden="true" />}
                                복구
                            </Button>
                        )}
                    </div>
                    {pcFiles.status === 'ready' && pcFiles.unlinked.length > 0 && (
                        <details className="meeting-cleanup-pc-delete">
                            <summary>삭제할 분석 파일 선택</summary>
                            <p className="meeting-cleanup-pc-description">다른 브라우저에서 쓰는 파일도 포함될 수 있습니다.</p>
                            <ul className="meeting-cleanup-list custom-scrollbar" aria-label="연결되지 않은 분석 파일">
                                {pcFiles.unlinked.map(file => (
                                    <li key={file.jobId}>
                                        <label className="meeting-cleanup-row">
                                            <input type="checkbox" className="meeting-cleanup-checkbox" disabled={busy}
                                                checked={pcSelectedIds.has(file.jobId)} onChange={event => {
                                                    const checked = event.target.checked;
                                                    setPcSelectedIds(current => {
                                                        const next = new Set(current);
                                                        if (checked) next.add(file.jobId);
                                                        else next.delete(file.jobId);
                                                        return next;
                                                    });
                                                }} />
                                            <span className="meeting-cleanup-title" title={file.jobId}>{formatDate(new Date(file.completedAt).getTime())} · {file.jobId}</span>
                                            <span className="meeting-cleanup-date">{formatBytes(file.sizeBytes)}</span>
                                        </label>
                                    </li>
                                ))}
                            </ul>
                            <div className="meeting-cleanup-actions">
                                <span className="text-sm text-muted-foreground" role="status">
                                    {pcDeleting ? '삭제하는 중' : `${pcSelectedIds.size}개 선택`}
                                </span>
                                <SelectionActions target="분석 파일" hasSelection={pcSelectedIds.size > 0}
                                    busy={busy} deleting={pcDeleting} onDelete={() => void deletePcFiles()} />
                            </div>
                        </details>
                    )}
                </div>
            </section>
            {toast && createPortal(
                <AppToast message={toast.message} tone={toast.tone} closeLabel="정리 알림 닫기" onClose={() => setToast(null)} />,
                getAppToastHost(),
            )}
        </div>
        </div>
        </div>, document.body,
    );
};
