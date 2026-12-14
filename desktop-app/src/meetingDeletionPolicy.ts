export const meetingDeletionDescription = (desktop: boolean) =>
    `이 ${desktop ? '앱' : '브라우저'}에서 같은 분석 결과를 쓰는 마지막 회의록을 삭제하면 이 PC의 분석 파일도 지웁니다. 다운로드한 파일은 남습니다.`;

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
