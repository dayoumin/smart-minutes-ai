const STORAGE_PREFIX = 'meetingDeletionIntent:';
/** Fired whenever an intent is stored or cleared, so 삭제 대기 marks follow without a reload. */
export const MEETING_DELETION_CHANGED_EVENT = 'meetings:deletion-changed';

const announceMeetingDeletionChange = () => {
    window.dispatchEvent(new Event(MEETING_DELETION_CHANGED_EVENT));
};

export interface MeetingDeletionIntent {
    jobId: string;
    recordId: string;
    phase: 'engine' | 'record' | 'output-only';
}

export const readMeetingDeletionIntent = (jobId: string): MeetingDeletionIntent | undefined => {
    try {
        const raw = window.localStorage.getItem(STORAGE_PREFIX + jobId);
        if (!raw) return undefined;
        const intent = JSON.parse(raw) as Partial<MeetingDeletionIntent> | null;
        if (intent?.jobId !== jobId || typeof intent.recordId !== 'string' || !intent.recordId
            || (intent.phase !== 'engine' && intent.phase !== 'record' && intent.phase !== 'output-only')) return undefined;
        return { jobId, recordId: intent.recordId, phase: intent.phase };
    } catch {
        return undefined;
    }
};

export const listMeetingDeletionIntents = (): MeetingDeletionIntent[] => {
    try {
        return Object.keys(window.localStorage).filter(key => key.startsWith(STORAGE_PREFIX)).flatMap(key => {
            const intent = readMeetingDeletionIntent(key.slice(STORAGE_PREFIX.length));
            return intent ? [intent] : [];
        });
    } catch {
        return [];
    }
};

export const storeMeetingDeletionIntent = (intent: MeetingDeletionIntent): boolean => {
    try {
        window.localStorage.setItem(STORAGE_PREFIX + intent.jobId, JSON.stringify(intent));
        announceMeetingDeletionChange();
        return true;
    } catch {
        return false;
    }
};

export const clearMeetingDeletionIntent = (jobId: string): void => {
    try {
        window.localStorage.removeItem(STORAGE_PREFIX + jobId);
        announceMeetingDeletionChange();
    } catch {
        // A later attempt can repeat the same deletion safely.
    }
};

// Jobs the user is deleting right now. Their intent exists from the first step, but they are not 삭제 대기 unless
// the attempt ends without finishing; marking them would flash the label and lock on every ordinary deletion.
const deletionsInProgress = new Set<string>();

export const setMeetingDeletionInProgress = (jobId: string, inProgress: boolean): void => {
    if (inProgress) deletionsInProgress.add(jobId);
    else deletionsInProgress.delete(jobId);
    announceMeetingDeletionChange();
};

/** Records whose deletion was requested but not finished. An output-only intent belongs to a record already gone. */
export const listDeletionPendingRecordIds = (): Set<string> => new Set(
    listMeetingDeletionIntents()
        .filter(intent => intent.phase !== 'output-only' && !deletionsInProgress.has(intent.jobId))
        .map(intent => intent.recordId),
);
