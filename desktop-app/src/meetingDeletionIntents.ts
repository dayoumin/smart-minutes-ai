const STORAGE_PREFIX = 'meetingDeletionIntent:';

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
        return true;
    } catch {
        return false;
    }
};

export const clearMeetingDeletionIntent = (jobId: string): void => {
    try {
        window.localStorage.removeItem(STORAGE_PREFIX + jobId);
    } catch {
        // A later attempt can repeat the same deletion safely.
    }
};
