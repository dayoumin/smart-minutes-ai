import { isAnalysisJobClaimed, queueAnalysisJobMutation } from './analysisJobRuntime';
import { meetingRecordFromSavedAnalysis, type AnalyzeResult } from './analysisMeetingPersistence';
import { localEngineClient } from './localEngineClient';
import { listAnalysisResumeDrafts } from './analysisResumeDrafts';
import { listPendingMeetingOutputCleanups, listStoredAnalyses, type StoredAnalysis, type StoredAnalysesLookup } from './meetingDeletion';
import { restoreMeetingGenerationStatus } from './meetingGeneration';
import { listMeetingDeletionIntents, readMeetingDeletionIntent } from './meetingDeletionIntents';
import { withMeetingOutputLock } from './meetingOutputMutation';
import { analysisIdsForRecord, getAllMeetings, mergeStoredAnalysisMeeting, type MeetingRecord } from './meetingRepository';

export type PcFilesState =
    | { status: 'checking' }
    | { status: 'ready'; unlinked: StoredAnalysis[]; sizeBytes: number }
    | { status: Exclude<StoredAnalysesLookup['status'], 'ok'> };

export async function readPcFiles(): Promise<PcFilesState> {
    const lookup = await listStoredAnalyses();
    if (lookup.status !== 'ok') return { status: lookup.status };
    if (!lookup.analyses.length) return { status: 'ready', unlinked: [], sizeBytes: 0 };
    // Never treat a failed read as an empty meeting list.
    const knownRecords = await getAllMeetings().catch(() => null);
    if (!knownRecords) return { status: 'failed' };
    const usedJobIds = new Set([
        ...knownRecords.flatMap(analysisIdsForRecord),
        ...listAnalysisResumeDrafts().map(draft => draft.jobId),
        ...listPendingMeetingOutputCleanups(), ...listMeetingDeletionIntents().map(intent => intent.jobId),
    ]);
    const unlinked = lookup.analyses.filter(analysis => !usedJobIds.has(analysis.jobId));
    return { status: 'ready', unlinked, sizeBytes: unlinked.reduce((total, analysis) => total + analysis.sizeBytes, 0) };
}

type RecoveryMetadata = {
    title?: string;
    date?: string;
    participants?: string;
    meeting_purpose?: string;
    speaker_labels?: Record<string, string>;
    meeting_report?: MeetingRecord['meetingReport'];
    transcript_edit_meta?: MeetingRecord['transcriptEditMeta'];
    original_display_segments?: MeetingRecord['displaySegments'];
};

type RecoveryResult = AnalyzeResult & { recovery_metadata?: RecoveryMetadata };
type LegacyResult = RecoveryMetadata & {
    job_id?: string;
    meeting_title?: string;
    meeting_date?: string;
    created_at?: string;
    summary?: { title?: string };
};
const RECOVERY_REQUEST_OPTIONS = { bufferJson: true, timeoutMs: 15_000, userInitiated: true };

const readLegacyMetadata = (raw: LegacyResult): RecoveryMetadata => {
    const summaryTitle = raw.summary?.title;
    return {
        title: raw.meeting_title || (summaryTitle === '회의록' ? undefined : summaryTitle),
        date: raw.meeting_date || raw.created_at,
        participants: raw.participants,
        meeting_purpose: raw.meeting_purpose,
        speaker_labels: raw.speaker_labels,
        meeting_report: raw.meeting_report,
        transcript_edit_meta: raw.transcript_edit_meta,
    };
};

const nonEmptyText = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

const asRecoveryRecord = (saved: RecoveryResult, metadata: RecoveryMetadata, entry: StoredAnalysis): MeetingRecord => {
    const sourceFilename = nonEmptyText(saved.source_file);
    const title = nonEmptyText(metadata.title) || sourceFilename || '복구한 회의록';
    const date = [metadata.date, entry.completedAt].find(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
        ?? new Date().toISOString();
    const record = meetingRecordFromSavedAnalysis(saved, {
        jobId: entry.jobId, title, date, participants: nonEmptyText(metadata.participants),
        meetingPurpose: nonEmptyText(metadata.meeting_purpose), sourceFilename,
        sourceSize: 0, sourceLastModified: 0, status: 'completed', createdAt: date, updatedAt: date,
    });
    const labels = metadata.speaker_labels;
    const speakerLabels = labels && typeof labels === 'object' && !Array.isArray(labels)
        ? Object.fromEntries(Object.entries(labels).filter(([, name]) => typeof name === 'string')) : undefined;
    const report = metadata.meeting_report;
    const meetingReport = report && typeof report.templateId === 'string' && typeof report.generatedAt === 'string'
        && typeof report.content === 'string' ? report : undefined;
    // A persisted in-progress state has no corresponding request in the restored browser.
    const generationStatus = restoreMeetingGenerationStatus(record.generationStatus,
        Boolean(metadata.transcript_edit_meta?.summaryEdited && record.summary?.trim()));
    const originalSegments = metadata.original_display_segments;
    return {
        ...record, createdAt: date, updatedAt: date, speakerLabels, meetingReport, generationStatus,
        transcriptEditMeta: metadata.transcript_edit_meta,
        ...(originalSegments?.length ? { displaySegments: originalSegments, editedDisplaySegments: record.displaySegments } : {}),
    };
};

type RecoveryOutcome = 'restored' | 'existing' | 'failed' | 'interrupted';

const restoreOne = async (entry: StoredAnalysis): Promise<RecoveryOutcome> => {
    const { jobId } = entry;
    const encodedJobId = encodeURIComponent(jobId);
    return queueAnalysisJobMutation(jobId, () => withMeetingOutputLock<RecoveryOutcome>(
        jobId, 'exclusive', () => 'failed', async () => {
            if (isAnalysisJobClaimed(jobId) || readMeetingDeletionIntent(jobId) || listPendingMeetingOutputCleanups().includes(jobId)) return 'failed';
            const response = await localEngineClient.request(
                `/api/outputs/${encodedJobId}/json?for_recovery=true`, RECOVERY_REQUEST_OPTIONS,
            ).catch(() => null);
            if (!response || response.status === 401 || response.status === 403) return 'interrupted';
            if (!response.ok) return 'failed';
            const payload = await response.json() as (RecoveryResult & LegacyResult) | null;
            if (!payload || (payload.job_id && payload.job_id !== jobId)) return 'failed';
            let saved: RecoveryResult = payload;
            let metadata = payload.recovery_metadata;
            if (!metadata && typeof payload.partial !== 'boolean') {
                // Older engines ignore the query and return the original file. Their analysis route still normalizes timings.
                const legacy = await localEngineClient.request(
                    `/api/analyze/${encodedJobId}/recoverable-result`, RECOVERY_REQUEST_OPTIONS,
                ).catch(() => null);
                if (!legacy || legacy.status === 401 || legacy.status === 403) return 'interrupted';
                if (!legacy.ok) return 'failed';
                saved = await legacy.json() as RecoveryResult;
                metadata = readLegacyMetadata(payload);
            }
            const hasTranscript = [saved?.segments, saved?.display_segments, saved?.displaySegments].some(segments => (
                Array.isArray(segments) && segments.some(segment => Boolean(nonEmptyText(segment?.text)))
            ));
            if (saved?.partial !== false || saved.job_id !== jobId || !hasTranscript) return 'failed';
            const record = asRecoveryRecord(saved, metadata ?? {}, entry);
            const restoredId = await mergeStoredAnalysisMeeting(record, (_current, hasMatchingRecord) =>
                hasMatchingRecord ? undefined : record);
            return restoredId ? 'restored' : 'existing';
        },
    ).catch(() => 'failed'));
};

export const restoreStoredAnalyses = async (entries: StoredAnalysis[], onProgress: (done: number) => void) => {
    const result = { restored: 0, existing: 0, failed: 0, unattempted: 0 };
    for (const [index, entry] of entries.entries()) {
        const outcome = await restoreOne(entry);
        if (outcome === 'interrupted') {
            result.unattempted = entries.length - index;
            break;
        }
        result[outcome] += 1;
        onProgress(index + 1);
    }
    if (result.restored) window.dispatchEvent(new Event('meetings:updated'));
    return result;
};
