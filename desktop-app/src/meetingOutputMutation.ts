import { localEngineClient } from './localEngineClient';
import { requestFiniteEngineJson } from './localEngineClientCore';
import { readMeetingDeletionIntent } from './meetingDeletionIntents';
import { getMeetingById, type MeetingRecord } from './meetingRepository';

export const withMeetingOutputLock = <T,>(
    jobId: string, mode: LockMode, busy: () => T, operation: () => Promise<T>,
): Promise<T> => (
    navigator.locks
        ? navigator.locks.request(`meeting-output:${jobId}`, { mode, ifAvailable: true }, lock => lock ? operation() : busy())
        : operation()
);

// These endpoints can rebuild a missing engine result from a browser record.
export const requestMeetingOutputMutation = (
    meetingId: string,
    jobId: string,
    action: 'sync-record' | `generate-${string}`,
    payload?: MeetingRecord & { topicTitle?: string; attempt_id?: string; preserveUserSummary?: boolean },
    signal?: AbortSignal,
): Promise<Response> => {
    const unavailable = () => Response.json({ detail: '이 회의록은 삭제 중이거나 이미 삭제되었습니다.' }, { status: 409 });
    const send = () => withMeetingOutputLock(jobId, 'shared', unavailable, async () => {
        if (readMeetingDeletionIntent(jobId)) return unavailable();
        const latest = await getMeetingById(meetingId);
        if (!latest || (latest.jobId || latest.id) !== jobId) return unavailable();
        const path = `/api/outputs/${encodeURIComponent(jobId)}/${action}`;
        const init = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload ?? latest),
            signal,
        };
        // Edits are already stored locally. A stalled sync must not keep editors locked.
        return action === 'sync-record'
            ? requestFiniteEngineJson(localEngineClient, path, init)
            : localEngineClient.request(path, init);
    });
    // Queue writes across tabs. Read the newest IndexedDB snapshot only after
    // our turn starts. Generation still runs concurrently with user edits.
    return action === 'sync-record' && navigator.locks
        ? navigator.locks.request(`meeting-sync:${jobId}`, send)
        : send();
};
