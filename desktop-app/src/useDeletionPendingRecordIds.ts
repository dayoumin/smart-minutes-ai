import { useEffect, useState } from 'react';
import { listDeletionPendingRecordIds, MEETING_DELETION_CHANGED_EVENT } from './meetingDeletionIntents';

/**
 * What happens to a 삭제 대기 record. The recovery sync retries every saved deletion on its interval, whatever stopped
 * it (no answer, an expired connection, an engine error, browser storage), so the sentence promises only that.
 */
export const DELETION_PENDING_NEXT_STEP = '잠시 뒤 자동으로 다시 시도하며, 회의록 목록 메뉴에서 바로 다시 삭제할 수도 있습니다.';

const sameIds = (left: Set<string>, right: Set<string>) => (
    left.size === right.size && [...left].every(id => right.has(id))
);

/** Record ids shown as 삭제 대기: their deletion is saved and finishes on the next sync with the engine. */
export const useDeletionPendingRecordIds = (): Set<string> => {
    const [ids, setIds] = useState(listDeletionPendingRecordIds);
    useEffect(() => {
        const refresh = () => {
            const next = listDeletionPendingRecordIds();
            setIds(current => (sameIds(current, next) ? current : next));
        };
        refresh();
        window.addEventListener(MEETING_DELETION_CHANGED_EVENT, refresh);
        window.addEventListener('meetings:updated', refresh);
        // Another tab of the same app can finish or start a deletion.
        window.addEventListener('storage', refresh);
        return () => {
            window.removeEventListener(MEETING_DELETION_CHANGED_EVENT, refresh);
            window.removeEventListener('meetings:updated', refresh);
            window.removeEventListener('storage', refresh);
        };
    }, []);
    return ids;
};
