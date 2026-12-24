import { appendMeetingLibrary, readMeetingLibrary } from './meetingRepository';
import type { MeetingLibraryImportResult, MeetingLibrarySnapshot } from './meetingRepository';
import { listMeetingDeletionIntents } from './meetingDeletionIntents';
import { listPendingMeetingOutputCleanups } from './meetingDeletion';
import { listPendingAnalysisDraftCleanups, listPendingCancelledAnalysisCleanups } from './analysisResumeDrafts';
import { restoreMeetingGenerationStatus } from './meetingGeneration';
import { BRAND_NAME } from './brand';

const FORMAT = 'lmo-meeting-library';
const VERSION = 1;
export class MeetingBackupError extends Error {}

type Check = (value: unknown) => boolean;
const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const text: Check = value => typeof value === 'string';
const id: Check = value => typeof value === 'string' && Boolean(value.trim());
const number: Check = value => typeof value === 'number' && Number.isFinite(value);
const flag: Check = value => typeof value === 'boolean';
const list = (check: Check): Check => value => Array.isArray(value) && value.every(check);
const texts = list(text);
const oneOf = (...values: string[]): Check => value => typeof value === 'string' && values.includes(value);
const shape = (required: Record<string, Check>, optional: Record<string, Check> = {}): Check => value =>
    object(value) && Object.entries(required).every(([key, check]) => check(value[key]))
    && Object.entries(optional).every(([key, check]) => value[key] === undefined || check(value[key]));

const revision = shape({ summary: id, decisions: texts, actions: texts }, { outdated: flag, savedAt: text });
const segment = shape({ start: text, end: text, speaker: text, text }, {
    displaySpeaker: text, timingApproximate: flag, reviewVersion: value => value === 1,
    reviewIssues: list(shape({ reason: text, start: number, end: number })),
    speakerNeedsReview: flag, speaker_needs_review: flag, speakerSplitCoverageGap: flag,
    speaker_split_coverage_gap: flag, speakerSplitCoverageOverlap: flag, speaker_split_coverage_overlap: flag,
    shortSpeakerOverlap: flag, short_speaker_overlap: flag, mixedSpeakerSplit: flag, mixed_speaker_split: flag,
    displayOnly: flag,
});
const reportTemplate = shape({ id, name: text }, {
    purpose: text, instructions: text, sections: texts, requiredSections: texts, optionalSections: texts,
    tone: text, detailLevel: text, updatedAt: text, builtIn: flag,
});
const stage = oneOf('not_started', 'generating', 'completed', 'failed', 'skipped');
const fileRef: Check = value => value === null || text(value);
const meeting = shape({ id, title: text, date: text, participants: text, summary: text }, {
    folderId: id, jobId: value => typeof value === 'string' && !/[\\/:]/.test(value) && !value.includes('..'),
    createdAt: text, updatedAt: text, pinned: flag, meetingPurpose: text, sourceFile: text,
    sourceFileMetadata: shape({ kind: oneOf('audio', 'video', 'unknown'), sizeBytes: number }, { durationSeconds: number }),
    selectedReportTemplateId: id, reportTemplate, selectedMinutesTemplateId: id, minutesTemplate: reportTemplate,
    selectedContextTemplateId: id, contextTemplate: shape({ id, name: text }, {
        purpose: text, prompt: text, termGlossaryIds: texts, focus: texts, updatedAt: text,
    }),
    selectedTermGlossaryIds: texts, sttHotwords: texts, termGlossaries: list(shape({ id, name: text, category: text }, {
        description: text, entries: list(shape({ id, canonical: text }, {
            variants: texts, description: text, use: oneOf('summary', 'correction', 'both'), active: flag,
        })),
    })),
    segments: list(segment), displaySegments: list(segment), editedDisplaySegments: list(segment),
    confirmedMinutes: shape({ updatedAt: text, segments: list(segment) }),
    meetingReport: shape({ templateId: id, generatedAt: text, content: text }, {
        templateName: text, templateSnapshot: reportTemplate, sections: list(shape({ title: text, content: text })),
    }),
    transcriptEditMeta: shape({}, {
        edited: flag, editedAt: text, summaryEdited: flag, summaryOutdated: flag,
        topicSectionsOutdated: flag, speakerContextOutdated: flag,
        previousSummary: revision, aiSummary: revision, userSavedAt: text, aiSavedAt: text,
        userHistory: list(revision), aiHistory: list(revision), syncedUserAt: text,
    }),
    speakerLabels: value => object(value) && Object.values(value).every(text),
    analysisElapsedMs: number, analysisStageElapsedMs: shape({}, { transcript: number, diarization: number }),
    analysisNotes: texts, analysisStatus: oneOf('diarization_in_progress', 'diarization_failed', 'diarization_stopped', 'completed'),
    topics: texts, topicSections: list(shape({ topic: text, summary: text }, { evidence: texts, actions: texts })),
    participantSummaries: list(shape({ participant: text, summary: text }, { key_points: texts, actions: texts })),
    speakerContextSummaries: list(shape({ speaker: text, summary: text }, {
        display_name: text, role_in_meeting: text, key_points: texts, actions: texts, needs_check: texts,
    })),
    generationStatus: shape({}, {
        summary: stage, topicSections: stage, topic_sections: stage, speakerContextSummaries: stage,
        speaker_context_summaries: stage, meetingReport: stage, meeting_report: stage,
    }),
    actions: texts, decisions: texts, needsCheck: texts, diarizationSkipped: flag, diarizationSkipMessage: text,
    diarizationApplied: flag, diarizationRequested: flag, diarizationSkipReason: text, diarizationDeferred: flag,
    diarizationDeferMessage: text,
    outputFiles: shape({}, { json: fileRef, txt: fileRef, md: fileRef, docx: fileRef, hwpx: fileRef, audio: fileRef }),
});
const folder = shape({ id, name: id, createdAt: text, updatedAt: text }, { pinned: flag, sortOrder: number });

// The format contains normalized values. Drop legacy aliases so imported data cannot bypass validation during reads.
const legacyFields = new Set([
    'topic_sections', 'display_segments', 'edited_display_segments', 'speaker_labels', 'participant_summaries',
    'speaker_context_summaries', 'generation_status', 'needs_check', 'diarization_skipped', 'diarization_skip_message',
    'diarization_applied', 'diarization_requested', 'diarization_skip_reason', 'diarization_deferred', 'diarization_defer_message',
    'transcript_edit_meta', 'meeting_purpose', 'selected_report_template_id', 'report_template', 'selected_context_template_id',
    'context_template', 'selected_minutes_template_id', 'minutes_template', 'selected_term_glossary_ids', 'term_glossaries',
    'stt_hotwords', 'confirmed_minutes', 'meeting_report', 'folder_id', 'created_at', 'updated_at',
]);

const canonicalRecord = (value: unknown): unknown => {
    if (!object(value)) return value;
    const record = Object.fromEntries(Object.entries(value).filter(([key]) => !legacyFields.has(key)));
    for (const key of ['reportTemplate', 'contextTemplate', 'minutesTemplate']) {
        // Old analysis results used an empty object when the template was unavailable.
        const template = record[key];
        if (object(template) && Object.keys(template).length === 0) delete record[key];
    }
    const generatedLists = [
        ['topicSections', ['evidence', 'actions']],
        ['participantSummaries', ['key_points', 'actions']],
        ['speakerContextSummaries', ['key_points', 'actions', 'needs_check']],
    ] as const;
    for (const [field, keys] of generatedLists) {
        const sections = record[field];
        if (!Array.isArray(sections)) continue;
        record[field] = sections.map((section: unknown) => {
            if (!object(section)) return section;
            const normalized = { ...section };
            for (const key of keys) {
                const entries = section[key];
                if (Array.isArray(entries)) normalized[key] = entries.map((entry: unknown) =>
                    typeof entry === 'string' ? entry : JSON.stringify(entry) ?? '');
            }
            return normalized;
        });
    }
    return record;
};

const readSnapshot = (value: unknown): MeetingLibrarySnapshot => {
    if (!object(value) || !Array.isArray(value.meetings) || !Array.isArray(value.folders)) {
        throw new MeetingBackupError('백업 파일의 회의록이나 폴더 정보가 올바르지 않습니다.');
    }
    const meetings = value.meetings.map(canonicalRecord);
    if (!meetings.every(meeting) || !value.folders.every(folder)) {
        throw new MeetingBackupError('백업 파일의 회의록이나 폴더 정보가 올바르지 않습니다.');
    }
    const snapshot = { meetings, folders: value.folders } as MeetingLibrarySnapshot;
    const folderIds = new Set(snapshot.folders.map(item => item.id));
    const meetingIds = new Set(snapshot.meetings.map(item => item.id));
    if (folderIds.size !== snapshot.folders.length || meetingIds.size !== snapshot.meetings.length
        || snapshot.meetings.some(item => item.folderId && !folderIds.has(item.folderId))) {
        throw new MeetingBackupError('백업 파일에 중복된 기록이나 연결되지 않은 폴더가 있습니다.');
    }
    return snapshot;
};

const pendingDeletions = () => [
    ...listMeetingDeletionIntents(),
    ...[...listPendingMeetingOutputCleanups(), ...listPendingAnalysisDraftCleanups(), ...listPendingCancelledAnalysisCleanups()]
        .map(jobId => ({ jobId, recordId: jobId })),
];

export interface MeetingBackupActions {
    exportFile: () => Promise<{ file: Blob; filename: string; meetings: number; folders: number; meetingsSkipped: number }>;
    importFile: (file: File) => Promise<MeetingLibraryImportResult>;
}

export const meetingBackupActions: MeetingBackupActions = {
    async exportFile() {
        const saved = await readMeetingLibrary();
        const pending = pendingDeletions();
        const records = new Set(pending.map(intent => intent.recordId));
        const jobs = new Set(pending.map(intent => intent.jobId));
        const snapshot = readSnapshot({ ...saved, meetings: saved.meetings.filter(item =>
            !records.has(item.id) && (!item.jobId || !jobs.has(item.jobId))) });
        const createdAt = new Date().toISOString();
        const file = new Blob([JSON.stringify({ format: FORMAT, version: VERSION, createdAt, ...snapshot })], { type: 'application/json' });
        return { file, filename: `LMO-회의록-백업-${createdAt.slice(0, 10)}.json`, meetings: snapshot.meetings.length,
            folders: snapshot.folders.length, meetingsSkipped: saved.meetings.length - snapshot.meetings.length };
    },
    async importFile(file) {
        let value: unknown;
        try {
            value = JSON.parse(await file.text(), (key, entry: unknown) => key === '__proto__' ? undefined : entry);
        } catch {
            throw new MeetingBackupError(`백업 파일을 읽지 못했습니다. ${BRAND_NAME}에서 내보낸 JSON 파일을 선택해 주세요.`);
        }
        if (!object(value) || value.format !== FORMAT || value.version !== VERSION) {
            throw new MeetingBackupError(`이 버전에서 가져올 수 있는 ${BRAND_NAME} 백업 파일을 선택해 주세요.`);
        }
        const snapshot = readSnapshot(value);
        const meetings = snapshot.meetings.map((item): MeetingLibrarySnapshot['meetings'][number] => {
            const restored = { ...item, generationStatus: restoreMeetingGenerationStatus(item.generationStatus,
                Boolean(item.transcriptEditMeta?.summaryEdited && item.summary.trim())) };
            // A backup carries saved results but cannot carry a running engine request.
            if (item.analysisStatus !== 'diarization_in_progress') return restored;
            return {
                ...restored,
                analysisStatus: item.diarizationApplied ? 'completed' : 'diarization_stopped',
                diarizationDeferred: !item.diarizationApplied,
            };
        });
        return appendMeetingLibrary({ ...snapshot, meetings }, pendingDeletions);
    },
};
