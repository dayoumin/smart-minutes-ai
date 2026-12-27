import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isTauriRuntime } from './apiBase';
import { LOCAL_ENGINE_NAME, withJosa } from './brand';
import { AppToast, getAppToastHost, useAppDialog, type AppToastMessage } from './components/common';
import { deleteMeetingsWithAnalysis, type MeetingDeletionSummary } from './meetingDeletion';
import { meetingDeletionDescription } from './meetingDeletionPolicy';
import { moveMeetingsToFolder, type MeetingRecord } from './meetingRepository';

const engineLaterSentence = (): string => (
    isTauriRuntime()
        ? '이 PC의 분석 파일은 분석 기능이 다시 연결되면 지웁니다.'
        : `이 PC의 분석 파일은 ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행되면 지웁니다.`
);

const keptSentence = (summary: MeetingDeletionSummary, desktop: boolean): string => {
    const counts = new Map<string, number>();
    for (const item of summary.kept) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    const reasons = [
        counts.get('analysis-active') ? `작업이 진행 중인 ${counts.get('analysis-active')}개` : '',
        counts.get('engine-failed') ? `이 PC의 분석 파일을 지우지 못한 ${counts.get('engine-failed')}개` : '',
        counts.get('cleanup-not-remembered') ? `나중에 지울 분석 파일을 기억하지 못한 ${counts.get('cleanup-not-remembered')}개` : '',
        counts.get('record-cleanup-pending') ? `삭제를 이어서 처리할 ${counts.get('record-cleanup-pending')}개` : '',
        counts.get('record-failed') ? `${desktop ? '앱' : '브라우저'}에서 지우지 못한 ${counts.get('record-failed')}개` : '',
    ].filter(Boolean);
    const lead = summary.deletedIds.length > 0 ? `${summary.deletedIds.length}개를 삭제했습니다. ` : '';
    const next = counts.get('analysis-active') && reasons.length === 1
        ? '작업이 끝난 뒤 다시 삭제해 주세요.'
        : '잠시 후 다시 삭제해 주세요.';
    const later = summary.deferredCount > 0 ? ` ${engineLaterSentence()}` : '';
    return `${lead}${reasons.join(', ')}는 남겼습니다. ${next}${later}`;
};

export const useMeetingSelection = (
    onMeetingsDeleted: ((ids: string[]) => void) | undefined,
    setSelectedIds: (ids: Set<string>) => void,
) => {
    const appDialog = useAppDialog();
    const [deleting, setDeleting] = useState<{ done: number; total: number } | null>(null);
    const [moving, setMoving] = useState(false);
    const [keptMessage, setKeptMessage] = useState('');
    const [toast, setToast] = useState<AppToastMessage | null>(null);
    const mountedRef = useRef(true);
    const notifyDeleted = useRef(onMeetingsDeleted);

    // The user can open a different meeting from the sidebar before a batch finishes.
    useLayoutEffect(() => {
        notifyDeleted.current = onMeetingsDeleted;
    }, [onMeetingsDeleted]);

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    useEffect(() => {
        if (!toast) return undefined;
        const timerId = window.setTimeout(() => setToast(null), 5000);
        return () => window.clearTimeout(timerId);
    }, [toast]);

    const deleteSelected = async (targets: MeetingRecord[]) => {
        if (!targets.length || deleting || moving) return;
        const confirmed = await appDialog.confirm({
            title: `회의록 ${targets.length}개를 삭제할까요?`,
            description: meetingDeletionDescription(isTauriRuntime()),
            confirmLabel: '삭제',
            tone: 'danger',
        });
        if (!confirmed || !mountedRef.current) return;
        setKeptMessage('');
        setToast(null);
        setDeleting({ done: 0, total: targets.length });
        try {
            const summary = await deleteMeetingsWithAnalysis(targets, done => {
                if (mountedRef.current) setDeleting({ done, total: targets.length });
            });
            if (summary.deletedIds.length > 0) {
                window.dispatchEvent(new Event('meetings:updated'));
                notifyDeleted.current?.(summary.deletedIds);
            }
            if (!mountedRef.current) return;
            setSelectedIds(new Set(summary.kept.map(item => item.id)));
            if (summary.kept.length) {
                setKeptMessage(keptSentence(summary, isTauriRuntime()));
            } else {
                setToast({
                    id: Date.now(),
                    tone: 'neutral',
                    message: `회의록 ${summary.deletedIds.length}개를 삭제했습니다.${summary.deferredCount > 0 ? ` ${engineLaterSentence()}` : ''}`,
                });
            }
        } catch {
            // The batch might have stopped after deleting some records. Never offer a blind retry.
            window.dispatchEvent(new Event('meetings:updated'));
            if (mountedRef.current) {
                setSelectedIds(new Set());
                setKeptMessage('삭제 결과를 확인하지 못했습니다. 목록을 확인한 뒤 다시 선택해 주세요.');
            }
        } finally {
            if (mountedRef.current) setDeleting(null);
        }
    };

    /** Moves all of them or none; an empty folder id takes them out of their folders. */
    const moveSelected = async (targets: MeetingRecord[], folder: { id: string; name: string } | null) => {
        if (!targets.length || deleting || moving) return;
        setKeptMessage('');
        setToast(null);
        setMoving(true);
        try {
            await moveMeetingsToFolder(targets.map(record => record.id), folder?.id);
            if (mountedRef.current) {
                setSelectedIds(new Set());
                setToast({
                    id: Date.now(),
                    tone: 'neutral',
                    message: folder
                        ? `회의록 ${targets.length}개를 ‘${folder.name}’ 폴더로 옮겼습니다.`
                        : `회의록 ${targets.length}개를 폴더에서 뺐습니다.`,
                });
            }
        } catch {
            if (mountedRef.current) setKeptMessage('회의록을 옮기지 못했습니다. 목록을 확인한 뒤 다시 시도해 주세요.');
        } finally {
            window.dispatchEvent(new Event('meetings:updated'));
            if (mountedRef.current) setMoving(false);
        }
    };

    return {
        busy: Boolean(deleting) || moving,
        deleting: Boolean(deleting),
        moveSelected,
        progress: moving ? '옮기는 중' : deleting ? `삭제하는 중 ${deleting.done}/${deleting.total}` : '',
        deleteSelected,
        clearMessage: () => setKeptMessage(''),
        feedback: keptMessage ? <p className="meeting-cleanup-kept" role="alert">{keptMessage}</p> : toast && createPortal(
            <AppToast message={toast.message} tone={toast.tone} closeLabel="정리 알림 닫기" onClose={() => setToast(null)} />,
            getAppToastHost(),
        ),
    };
};
