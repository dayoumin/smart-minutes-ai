import { isAnalysisJobClaimed, queueAnalysisJobMutation } from './analysisJobRuntime';
import { readDraftForCleanup, removeAnalysisResumeDraft } from './analysisResumeDrafts';
import { localEngineClient } from './localEngineClient';
import {
    clearMeetingDeletionIntent,
    listMeetingDeletionIntents,
    readMeetingDeletionIntent,
    setMeetingDeletionInProgress,
    storeMeetingDeletionIntent,
    type MeetingDeletionIntent,
} from './meetingDeletionIntents';
import { decideMeetingDeletionAfterResponse, type MeetingDeletionAttempt } from './meetingDeletionPolicy';
import { withMeetingOutputLock } from './meetingOutputMutation';
import { deleteMeeting, getAllMeetings, getAnalysisMeetingOwner, hasAnalysisReference, type MeetingRecord } from './meetingRepository';

// Engine copies of deleted meetings that still have to be deleted. A record deleted while the engine did not
// answer leaves its analysis on this PC; the recovery sync retries these until the engine confirms each one.
const PENDING_CLEANUP_STORAGE_KEY = 'pendingMeetingOutputCleanups';
// A running engine can stop answering; deletion must still finish or enter the retry queue.
const MEETING_CLEANUP_REQUEST_TIMEOUT_MS = 15_000;
/** Recovery finished a deletion the user had asked for earlier; detail.recordId names the record. */
export const MEETING_DELETION_FINISHED_EVENT = 'meetings:deletion-finished';

export const listPendingMeetingOutputCleanups = (): string[] => {
    try {
        const raw = window.localStorage.getItem(PENDING_CLEANUP_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
    } catch {
        return [];
    }
};

const writePendingMeetingOutputCleanups = (jobIds: string[]): boolean => {
    try {
        const unique = [...new Set(jobIds)];
        if (unique.length === 0) window.localStorage.removeItem(PENDING_CLEANUP_STORAGE_KEY);
        else window.localStorage.setItem(PENDING_CLEANUP_STORAGE_KEY, JSON.stringify(unique));
        return true;
    } catch {
        return false;
    }
};

/** False when the job could not be remembered; the caller must then keep the record instead of deleting it. */
export const queuePendingMeetingOutputCleanup = (jobId: string): boolean => {
    const current = listPendingMeetingOutputCleanups();
    if (current.includes(jobId)) return true;
    return writePendingMeetingOutputCleanups([...current, jobId]);
};

export const removePendingMeetingOutputCleanup = (jobId: string): boolean => {
    const current = listPendingMeetingOutputCleanups();
    if (!current.includes(jobId)) return true;
    return writePendingMeetingOutputCleanups(current.filter(item => item !== jobId));
};

export type MeetingDeletionResult =
    /** The record is gone. Shared analysis files stay available to other records. */
    | 'deleted'
    /** The record is gone; its copy on this PC is deleted the next time the engine answers. */
    | 'deleted-engine-later'
    /** Kept: the analysis is still running. */
    | 'analysis-active'
    /** Kept: the engine answered but could not delete its copy. */
    | 'engine-failed'
    /** Kept: this browser could not remember the deletion before touching the engine. */
    | 'cleanup-not-remembered'
    /** A durable intent remains so deletion can be finished after a storage failure or restart. */
    | 'record-cleanup-pending';

const queueMeetingDeletion = <T,>(jobId: string, busy: () => T, operation: () => Promise<T>): Promise<T> => (
    queueAnalysisJobMutation(jobId, () => withMeetingOutputLock(jobId, 'exclusive', busy, operation))
);

const continueMeetingDeletion = async (
    intent: MeetingDeletionIntent,
    options: { attempt: MeetingDeletionAttempt; engineUnreachable?: boolean } = { attempt: 'recovery' },
): Promise<MeetingDeletionResult> => {
    const { jobId, recordId, phase } = intent;
    if (isAnalysisJobClaimed(jobId)) return 'analysis-active';
    const records = await getAllMeetings().catch(() => null);
    if (!records) return 'record-cleanup-pending';
    const original = records.find(record => record.id === recordId);
    const anotherRecord = hasAnalysisReference(records, jobId, recordId);
    const draft = readDraftForCleanup(jobId);
    if (draft === null) return 'record-cleanup-pending';
    if (anotherRecord && original?.jobId === jobId && phase !== 'output-only') {
        const owner = getAnalysisMeetingOwner(records, { id: jobId, jobId });
        // Retire the owner's recovery draft so it cannot recreate the record. Other records still use the files.
        if (owner?.id === recordId && !removeAnalysisResumeDraft(jobId)) return 'record-cleanup-pending';
        try {
            await deleteMeeting(recordId, jobId);
        } catch {
            return 'record-cleanup-pending';
        }
        clearMeetingDeletionIntent(jobId);
        return 'deleted';
    }
    if (anotherRecord || (original && (original.jobId !== jobId || phase === 'output-only'))
        || (phase === 'output-only' && draft && draft.status !== 'completed' && draft.status !== 'unavailable')) {
        clearMeetingDeletionIntent(jobId);
        return 'engine-failed';
    }

    let engineDeleted = phase === 'record';
    if (!engineDeleted) {
        const response = options.engineUnreachable ? null : await localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}`, {
            method: 'DELETE',
            timeoutMs: MEETING_CLEANUP_REQUEST_TIMEOUT_MS,
        }).catch(() => null);
        const decision = decideMeetingDeletionAfterResponse(response?.status, options.attempt);
        if (decision === 'delete-record') {
            engineDeleted = true;
            storeMeetingDeletionIntent({ ...intent, phase: 'record' });
        } else if (decision === 'wait') {
            return 'record-cleanup-pending';
        } else if (decision === 'keep-record' || decision === 'keep-intent') {
            if (decision === 'keep-record' && original) clearMeetingDeletionIntent(jobId);
            const detail = await response?.json().catch(() => null) as { detail?: string } | null | undefined;
            if (response?.status === 409 && detail?.detail === 'analysis_job_active') return 'analysis-active';
            return decision === 'keep-intent' && options.attempt !== 'recovery' ? 'record-cleanup-pending' : 'engine-failed';
        }
    }

    if (!removeAnalysisResumeDraft(jobId)) return 'record-cleanup-pending';
    try {
        if (original) await deleteMeeting(recordId, jobId);
    } catch {
        return 'record-cleanup-pending';
    }
    if (engineDeleted) {
        clearMeetingDeletionIntent(jobId);
        removePendingMeetingOutputCleanup(jobId);
        return 'deleted';
    }
    storeMeetingDeletionIntent({ ...intent, phase: 'output-only' });
    return 'deleted-engine-later';
};

/** Deletes a meeting record and cleans up its analysis once the last record is removed. */
export const deleteMeetingWithAnalysis = async (
    record: Pick<MeetingRecord, 'id' | 'jobId'>,
    /** The engine already failed to answer in this batch; queue the copy instead of asking again. */
    options: { engineUnreachable?: boolean } = {},
): Promise<MeetingDeletionResult> => {
    const jobId = record.jobId;
    if (!jobId) {
        await deleteMeeting(record.id);
        return 'deleted';
    }
    return queueMeetingDeletion<MeetingDeletionResult>(jobId, () => 'analysis-active', async () => {
        if (isAnalysisJobClaimed(jobId)) return 'analysis-active';
        const pending = readMeetingDeletionIntent(jobId);
        if (pending && pending.recordId !== record.id) return 'engine-failed';
        const intent: MeetingDeletionIntent = pending?.phase === 'record'
            ? pending : { jobId, recordId: record.id, phase: 'engine' };
        setMeetingDeletionInProgress(jobId, true);
        try {
            if (!storeMeetingDeletionIntent(intent)) return 'cleanup-not-remembered';
            const attempt: MeetingDeletionAttempt = pending && pending.phase !== 'output-only' ? 'user-retry' : 'first';
            return await continueMeetingDeletion(intent, { ...options, attempt });
        } finally {
            setMeetingDeletionInProgress(jobId, false);
        }
    });
};

export interface MeetingDeletionSummary {
    deletedIds: string[];
    /** Deleted records whose copy on this PC waits for the engine. */
    deferredCount: number;
    kept: Array<{ id: string; reason: Exclude<MeetingDeletionResult, 'deleted' | 'deleted-engine-later'> | 'record-failed' }>;
}

/** Deletes records one at a time, so one refusal (a running analysis) never stops the rest. */
export const deleteMeetingsWithAnalysis = async (
    records: Array<Pick<MeetingRecord, 'id' | 'jobId'>>,
    onProgress?: (done: number) => void,
): Promise<MeetingDeletionSummary> => {
    const summary: MeetingDeletionSummary = { deletedIds: [], deferredCount: 0, kept: [] };
    let engineUnreachable = false;
    for (const [index, record] of records.entries()) {
        try {
            const result = await deleteMeetingWithAnalysis(record, { engineUnreachable });
            // One unanswered request is enough: waiting for every record's refusal would stall the whole batch.
            if (result === 'deleted-engine-later') engineUnreachable = true;
            if (result === 'deleted' || result === 'deleted-engine-later') {
                summary.deletedIds.push(record.id);
                if (result === 'deleted-engine-later') summary.deferredCount += 1;
            } else {
                summary.kept.push({ id: record.id, reason: result });
            }
        } catch {
            summary.kept.push({ id: record.id, reason: 'record-failed' });
        }
        onProgress?.(index + 1);
    }
    return summary;
};

export interface StoredAnalysis {
    jobId: string;
    completedAt: string;
    sizeBytes: number;
}

export type StoredAnalysesLookup =
    | { status: 'ok'; analyses: StoredAnalysis[] }
    | { status: 'engine-unreachable' }
    /** An engine from before the listing existed refuses (web session) or does not know (desktop) the route. */
    | { status: 'engine-outdated' }
    | { status: 'failed' };

/** Completed analyses kept on this PC, whichever browser's records they belong to. */
export const listStoredAnalyses = async (): Promise<StoredAnalysesLookup> => {
    const response = await localEngineClient.request('/api/stored-analyses', {
        timeoutMs: MEETING_CLEANUP_REQUEST_TIMEOUT_MS,
    }).catch(() => null);
    if (!response) return { status: 'engine-unreachable' };
    if (response.status === 403 || response.status === 404) return { status: 'engine-outdated' };
    if (!response.ok) return { status: 'failed' };
    const payload = await response.json().catch(() => null) as { analyses?: unknown } | null;
    if (!Array.isArray(payload?.analyses)) return { status: 'failed' };
    const analyses = payload.analyses.flatMap((row): StoredAnalysis[] => {
        if (!row || typeof row !== 'object') return [];
        const { job_id: jobId, completed_at: completedAt, size_bytes: sizeBytes } = row as Record<string, unknown>;
        if (typeof jobId !== 'string' || !jobId) return [];
        return [{
            jobId,
            completedAt: typeof completedAt === 'string' ? completedAt : '',
            sizeBytes: typeof sizeBytes === 'number' && sizeBytes > 0 ? sizeBytes : 0,
        }];
    });
    return { status: 'ok', analyses };
};

export interface StoredAnalysesDeletion {
    deletedCount: number;
    /** Still running, so the engine kept them. */
    activeCount: number;
    /** Now linked to a record or a draft, or storage could not confirm eligibility. */
    protectedCount: number;
    /** The engine answered but could not delete them (a locked file, for example). */
    failedCount: number;
    /** The engine stopped answering or stopped accepting this browser part way; the rest were not tried. */
    interrupted: boolean;
}

/** Deletes analyses on this PC that no record of this browser uses. */
export const deleteStoredAnalyses = async (jobIds: string[]): Promise<StoredAnalysesDeletion> => {
    const outcome: StoredAnalysesDeletion = { deletedCount: 0, activeCount: 0, protectedCount: 0, failedCount: 0, interrupted: false };
    for (const jobId of jobIds) {
        const response = await queueMeetingDeletion<Response | 'protected' | null>(jobId, () => 'protected', async () => {
            if (isAnalysisJobClaimed(jobId) || readMeetingDeletionIntent(jobId) || readDraftForCleanup(jobId) !== undefined) return 'protected';
            const records = await getAllMeetings().catch(() => null);
            if (!records || hasAnalysisReference(records, jobId)) return 'protected';
            return localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}`, {
                method: 'DELETE',
                timeoutMs: MEETING_CLEANUP_REQUEST_TIMEOUT_MS,
            }).catch(() => null);
        }).catch(() => 'protected' as const);
        if (response === 'protected') {
            outcome.protectedCount += 1;
            continue;
        }
        if (!response || response.status === 401 || response.status === 403) {
            outcome.interrupted = true;
            break;
        }
        if (response.ok || response.status === 404) {
            outcome.deletedCount += 1;
            removePendingMeetingOutputCleanup(jobId);
        } else if (response.status === 409) {
            outcome.activeCount += 1;
        } else {
            outcome.failedCount += 1;
        }
    }
    return outcome;
};

/**
 * Retries the queued deletions of this PC's copies. A job an analysis claims is skipped, and a job a record or
 * draft uses again (the same file resumed under the same job) leaves the queue: its files are no longer leftovers.
 */
export const flushPendingMeetingOutputCleanups = async (): Promise<void> => {
    const intents = listMeetingDeletionIntents();
    // An offline engine must not delay cleanup that only needs IndexedDB.
    const ordered = [...intents.filter(intent => intent.phase === 'record'), ...intents.filter(intent => intent.phase !== 'record')];
    for (const { jobId, phase } of ordered) {
        const outcome = await queueMeetingDeletion<{ result: MeetingDeletionResult; intent: MeetingDeletionIntent } | undefined>(
            jobId, () => undefined, async () => {
                // Read inside the queue: a deletion that ran while this one waited can have moved the intent on.
                const intent = readMeetingDeletionIntent(jobId);
                if (!intent) return undefined;
                return { result: await continueMeetingDeletion(intent), intent };
            },
        );
        const result = outcome?.result;
        if (outcome?.result === 'deleted') {
            // A record shown as 삭제 대기 leaves the list on its own; tell the user before the list reloads.
            if (outcome.intent.phase !== 'output-only') {
                window.dispatchEvent(new CustomEvent(MEETING_DELETION_FINISHED_EVENT, { detail: { recordId: outcome.intent.recordId } }));
            }
            window.dispatchEvent(new Event('meetings:updated'));
        }
        if (result === 'record-cleanup-pending' && phase !== 'record') break;
    }
    for (const jobId of listPendingMeetingOutputCleanups()) {
        const outcome = await queueMeetingDeletion<'skipped' | 'answered' | 'unreachable' | 'records-unavailable'>(jobId, () => 'skipped', async () => {
            if (isAnalysisJobClaimed(jobId) || readMeetingDeletionIntent(jobId)
                || !listPendingMeetingOutputCleanups().includes(jobId)) return 'skipped';
            // Another recovery or deletion can finish while a preceding cleanup is waiting for the engine.
            const records = await getAllMeetings().catch(() => null);
            if (!records) return 'records-unavailable';
            const draft = readDraftForCleanup(jobId);
            if (draft === null) return 'skipped';
            if (hasAnalysisReference(records, jobId)
                || (draft && draft.status !== 'completed' && draft.status !== 'unavailable')) {
                removePendingMeetingOutputCleanup(jobId);
                return 'skipped';
            }
            const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}`, {
                method: 'DELETE',
                timeoutMs: MEETING_CLEANUP_REQUEST_TIMEOUT_MS,
            }).catch(() => null);
            if (!response || response.status === 401 || response.status === 403) return 'unreachable';
            if (response.ok || response.status === 404) removePendingMeetingOutputCleanup(jobId);
            return 'answered';
        });
        // Every remaining item would get the same no-answer or refusal; try again on the next sync.
        if (outcome === 'unreachable' || outcome === 'records-unavailable') break;
    }
};
