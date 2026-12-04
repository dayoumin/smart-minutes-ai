export type MeetingDeletionAttempt = 'first' | 'user-retry' | 'recovery';

export const decideMeetingDeletionAfterResponse = (status: number | undefined, attempt: MeetingDeletionAttempt) => {
    if (status === undefined) return attempt === 'recovery' ? 'wait' : 'delete-record-offline';
    if ((status >= 200 && status < 300) || status === 404) return 'delete-record';
    if (status === 401 || status === 403) return 'wait';
    // A server error can arrive after some files were already removed.
    if (status >= 500) return 'keep-intent';
    // When a previous reply was lost, a later refusal does not tell us what the first request deleted.
    return attempt === 'first' ? 'keep-record' : 'keep-intent';
};
