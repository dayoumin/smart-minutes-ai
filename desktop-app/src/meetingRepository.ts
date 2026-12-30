export interface TranscriptReviewIssue {
    reason: 'timing_estimated' | 'timing_legacy' | 'timestamp_adjusted' | 'speaker_unassigned' | 'speaker_split'
        | 'short_speaker_overlap' | 'speaker_coverage_gap' | 'speaker_coverage_overlap' | 'speaker_review';
    start: number;
    end: number;
}

export interface MeetingSegment {
    start: string;
    end: string;
    speaker: string;
    displaySpeaker?: string;
    text: string;
    timingApproximate?: boolean;
    reviewVersion?: 1;
    reviewIssues?: TranscriptReviewIssue[];
    speakerNeedsReview?: boolean;
    speaker_needs_review?: boolean;
    speakerSplitCoverageGap?: boolean;
    speaker_split_coverage_gap?: boolean;
    speakerSplitCoverageOverlap?: boolean;
    speaker_split_coverage_overlap?: boolean;
    shortSpeakerOverlap?: boolean;
    short_speaker_overlap?: boolean;
    mixedSpeakerSplit?: boolean;
    mixed_speaker_split?: boolean;
    displayOnly?: boolean;
}

export type SummaryDraft = { summary: string; decisions: string[]; actions: string[] };
export type SummaryRevision = SummaryDraft & { outdated?: boolean; savedAt?: string };

export interface TranscriptEditMeta {
    edited?: boolean;
    editedAt?: string;
    summaryOutdated?: boolean;
    summaryEdited?: boolean;
    aiSummary?: SummaryRevision;
    previousSummary?: SummaryRevision;
    userSavedAt?: string;
    syncedUserAt?: string;
    aiSavedAt?: string;
    userHistory?: SummaryRevision[];
    aiHistory?: SummaryRevision[];
    topicSectionsOutdated?: boolean;
    speakerContextOutdated?: boolean;
}

export interface MeetingReportTemplate {
    id: string;
    name: string;
    purpose?: string;
    instructions?: string;
    sections?: string[];
    requiredSections?: string[];
    optionalSections?: string[];
    tone?: string;
    detailLevel?: string;
    updatedAt?: string;
    builtIn?: boolean;
}

export interface MeetingContextTemplate {
    id: string;
    name: string;
    purpose?: string;
    prompt?: string;
    termGlossaryIds?: string[];
    focus?: string[];
    updatedAt?: string;
}

export interface MeetingTermGlossary {
    id: string;
    name: string;
    category: string;
    description?: string;
    entries?: Array<{
        id: string;
        canonical: string;
        variants?: string[];
        description?: string;
        use?: 'summary' | 'correction' | 'both';
        active?: boolean;
    }>;
}

export interface MeetingRecord {
    id: string;
    restoredFromBackup?: boolean;
    date: string;
    title: string;
    folderId?: string;
    createdAt?: string;
    updatedAt?: string;
    summary: string;
    participants: string;
    meetingPurpose?: string;
    selectedReportTemplateId?: string;
    reportTemplate?: MeetingReportTemplate;
    selectedContextTemplateId?: string;
    contextTemplate?: MeetingContextTemplate;
    selectedMinutesTemplateId?: string;
    minutesTemplate?: MeetingReportTemplate;
    selectedTermGlossaryIds?: string[];
    termGlossaries?: MeetingTermGlossary[];
    sttHotwords?: string[];
    confirmedMinutes?: {
        updatedAt: string;
        segments: MeetingSegment[];
    };
    meetingReport?: {
        templateId: string;
        templateName?: string;
        templateSnapshot?: MeetingReportTemplate;
        generatedAt: string;
        content: string;
        sections?: Array<{ title: string; content: string }>;
    };
    segments?: MeetingSegment[];
    displaySegments?: MeetingSegment[];
    editedDisplaySegments?: MeetingSegment[];
    transcriptEditMeta?: TranscriptEditMeta;
    speakerLabels?: Record<string, string>;
    sourceFile?: string;
    sourceFileMetadata?: {
        kind: 'audio' | 'video' | 'unknown';
        sizeBytes: number;
        durationSeconds?: number;
    };
    analysisElapsedMs?: number;
    analysisStageElapsedMs?: { transcript?: number; diarization?: number };
    analysisNotes?: string[];
    jobId?: string;
    pinned?: boolean;
    analysisStatus?: 'diarization_in_progress' | 'diarization_failed' | 'diarization_stopped' | 'completed';
    topics?: string[];
    topicSections?: MeetingTopicSection[];
    participantSummaries?: MeetingParticipantSummary[];
    speakerContextSummaries?: MeetingSpeakerContextSummary[];
    generationStatus?: MeetingGenerationStatus;
    generationIssues?: Partial<Record<'summary' | 'topicSections' | 'speakerContextSummaries' | 'meetingReport', string>>;
    actions?: string[];
    decisions?: string[];
    needsCheck?: string[];
    diarizationSkipped?: boolean;
    diarizationSkipMessage?: string;
    diarizationApplied?: boolean;
    diarizationRequested?: boolean;
    diarizationSkipReason?: string;
    diarizationDeferred?: boolean;
    diarizationDeferMessage?: string;
    outputFiles?: {
        json?: string | null;
        txt?: string | null;
        md?: string | null;
        docx?: string | null;
        hwpx?: string | null;
        audio?: string | null;
    };
}

type StoredMeetingRecord = Partial<MeetingRecord> & {
    topic_sections?: MeetingTopicSection[];
    display_segments?: MeetingSegment[];
    edited_display_segments?: MeetingSegment[];
    speaker_labels?: Record<string, string>;
    participant_summaries?: MeetingParticipantSummary[];
    speaker_context_summaries?: MeetingSpeakerContextSummary[];
    generation_status?: MeetingGenerationStatus;
    needs_check?: string[];
    diarization_skipped?: boolean;
    diarization_skip_message?: string;
    diarization_applied?: boolean;
    diarization_requested?: boolean;
    diarization_skip_reason?: string;
    diarization_deferred?: boolean;
    diarization_defer_message?: string;
    transcript_edit_meta?: TranscriptEditMeta;
    meeting_purpose?: string;
    selected_report_template_id?: string;
    report_template?: MeetingReportTemplate;
    selected_context_template_id?: string;
    context_template?: MeetingContextTemplate;
    selected_minutes_template_id?: string;
    minutes_template?: MeetingReportTemplate;
    selected_term_glossary_ids?: string[];
    term_glossaries?: MeetingTermGlossary[];
    stt_hotwords?: string[];
    confirmed_minutes?: MeetingRecord['confirmedMinutes'];
    meeting_report?: MeetingRecord['meetingReport'];
    folder_id?: string;
    created_at?: string;
    updated_at?: string;
};

const normalizeMeetingRecord = (record: StoredMeetingRecord): MeetingRecord => ({
    ...(record as MeetingRecord),
    topicSections: record.topicSections ?? record.topic_sections ?? [],
    displaySegments: record.displaySegments ?? record.display_segments ?? [],
    editedDisplaySegments: record.editedDisplaySegments ?? record.edited_display_segments ?? [],
    // Keep legacy absence distinct from an explicit user-cleared label set ({}).
    speakerLabels: record.speakerLabels ?? record.speaker_labels,
    participantSummaries: record.participantSummaries ?? record.participant_summaries ?? [],
    speakerContextSummaries: record.speakerContextSummaries ?? record.speaker_context_summaries ?? [],
    generationStatus: record.generationStatus ?? record.generation_status ?? {},
    needsCheck: record.needsCheck ?? record.needs_check ?? [],
    diarizationSkipped: record.diarizationSkipped ?? record.diarization_skipped ?? false,
    diarizationSkipMessage: record.diarizationSkipMessage ?? record.diarization_skip_message ?? '',
    diarizationApplied: record.diarizationApplied ?? record.diarization_applied,
    diarizationRequested: record.diarizationRequested ?? record.diarization_requested,
    diarizationSkipReason: record.diarizationSkipReason ?? record.diarization_skip_reason ?? '',
    diarizationDeferred: record.diarizationDeferred ?? record.diarization_deferred ?? false,
    diarizationDeferMessage: record.diarizationDeferMessage ?? record.diarization_defer_message ?? '',
    transcriptEditMeta: record.transcriptEditMeta ?? record.transcript_edit_meta ?? {},
    meetingPurpose: record.meetingPurpose ?? record.meeting_purpose ?? '',
    selectedReportTemplateId: record.selectedReportTemplateId ?? record.selected_report_template_id ?? 'standard-minutes',
    reportTemplate: record.reportTemplate ?? record.report_template,
    selectedContextTemplateId: record.selectedContextTemplateId ?? record.selected_context_template_id ?? 'general',
    contextTemplate: record.contextTemplate ?? record.context_template,
    selectedMinutesTemplateId: record.selectedMinutesTemplateId ?? record.selected_minutes_template_id ?? 'archive-minutes',
    minutesTemplate: record.minutesTemplate ?? record.minutes_template,
    selectedTermGlossaryIds: record.selectedTermGlossaryIds ?? record.selected_term_glossary_ids ?? [],
    termGlossaries: record.termGlossaries ?? record.term_glossaries ?? [],
    sttHotwords: record.sttHotwords ?? record.stt_hotwords,
    confirmedMinutes: record.confirmedMinutes ?? record.confirmed_minutes,
    meetingReport: record.meetingReport ?? record.meeting_report,
    folderId: record.folderId ?? record.folder_id,
    createdAt: record.createdAt ?? record.created_at ?? record.date,
    updatedAt: record.updatedAt ?? record.updated_at ?? record.createdAt ?? record.created_at ?? record.date,
});

export interface MeetingFolder {
    id: string;
    name: string;
    createdAt: string;
    updatedAt: string;
    pinned?: boolean;
    sortOrder?: number;
}

export interface MeetingTopicSection {
    topic: string;
    summary: string;
    evidence?: string[];
    actions?: string[];
}

export interface MeetingParticipantSummary {
    participant: string;
    summary: string;
    key_points?: string[];
    actions?: string[];
}

export interface MeetingSpeakerContextSummary {
    speaker: string;
    display_name?: string;
    role_in_meeting?: string;
    summary: string;
    key_points?: string[];
    actions?: string[];
    needs_check?: string[];
}

export interface MeetingGenerationStatus {
    summary?: 'not_started' | 'generating' | 'completed' | 'failed' | 'skipped';
    topicSections?: 'not_started' | 'generating' | 'completed' | 'failed' | 'skipped';
    topic_sections?: 'not_started' | 'generating' | 'completed' | 'failed' | 'skipped';
    speakerContextSummaries?: 'not_started' | 'generating' | 'completed' | 'failed' | 'skipped';
    speaker_context_summaries?: 'not_started' | 'generating' | 'completed' | 'failed' | 'skipped';
    meetingReport?: 'not_started' | 'generating' | 'completed' | 'failed' | 'skipped';
    meeting_report?: 'not_started' | 'generating' | 'completed' | 'failed' | 'skipped';
}

const DB_NAME = 'MeetingHistoryDB';
const STORE_NAME = 'meetings';
const FOLDER_STORE_NAME = 'folders';
const DB_VERSION = 2;
const normalizeFolderName = (name: string): string => name.trim().toLocaleLowerCase('ko-KR');

const initDB = (): Promise<IDBDatabase> => {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(FOLDER_STORE_NAME)) {
                db.createObjectStore(FOLDER_STORE_NAME, { keyPath: 'id' });
            }
        };
    });
};

export interface MeetingLibrarySnapshot {
    meetings: MeetingRecord[];
    folders: MeetingFolder[];
}

export const readMeetingLibrary = async (): Promise<MeetingLibrarySnapshot> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME, FOLDER_STORE_NAME], 'readonly');
        const request = transaction.objectStore(STORE_NAME).getAll();
        const folderRequest = transaction.objectStore(FOLDER_STORE_NAME).getAll();
        transaction.oncomplete = () => {
            db.close();
            try {
                const folders = folderRequest.result as MeetingFolder[];
                const folderIds = new Set(folders.map(folder => folder.id));
                const meetings = (request.result as StoredMeetingRecord[]).map(normalizeMeetingRecord)
                    .map(record => record.folderId && !folderIds.has(record.folderId)
                        ? { ...record, folderId: undefined, folder_id: undefined }
                        : record);
                resolve({ meetings, folders });
            } catch (error) {
                reject(error);
            }
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error);
        };
    });
};

export const getAllMeetings = async (): Promise<MeetingRecord[]> => (await readMeetingLibrary()).meetings;

export const MEETING_LIBRARY_READ_RECOVERED = 'meeting-library:read-recovered';

export interface MeetingLibraryImportResult {
    meetingsAdded: number;
    meetingsSkipped: number;
    foldersAdded: number;
}

export const appendMeetingLibrary = async (
    snapshot: MeetingLibrarySnapshot,
    blocked: () => ReadonlyArray<{ recordId: string; jobId: string }>,
): Promise<MeetingLibraryImportResult> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME, FOLDER_STORE_NAME], 'readwrite');
        const meetingStore = transaction.objectStore(STORE_NAME);
        const folderStore = transaction.objectStore(FOLDER_STORE_NAME);
        const currentMeetings = meetingStore.getAll();
        const currentFolders = folderStore.getAll();
        const result = { meetingsAdded: 0, meetingsSkipped: 0, foldersAdded: 0 };
        let mergeError: unknown;
        currentFolders.onsuccess = () => {
            try {
                // Reads and inserts share one write transaction, including imports from other tabs.
                const existingMeetings = currentMeetings.result as StoredMeetingRecord[];
                const pending = blocked();
                const ids = new Set([...existingMeetings.map(record => record.id), ...pending.map(intent => intent.recordId)]);
                const blockedJobs = new Set(pending.map(intent => intent.jobId));
                const existingFolders = currentFolders.result as MeetingFolder[];
                const folderIds = new Set(existingFolders.map(folder => folder.id));
                const folderNames = new Map(existingFolders.map(folder => [normalizeFolderName(folder.name), folder.id]));
                const folderMap = new Map<string, string>();
                for (const folder of snapshot.folders) {
                    const name = normalizeFolderName(folder.name);
                    const existing = folderIds.has(folder.id) ? folder.id : folderNames.get(name);
                    folderMap.set(folder.id, existing ?? folder.id);
                    if (existing) continue;
                    folderStore.add(folder);
                    folderIds.add(folder.id);
                    folderNames.set(name, folder.id);
                    result.foldersAdded++;
                }
                for (const meeting of snapshot.meetings) {
                    // An analysis can be shared by distinct legacy records with their own edits.
                    if (ids.has(meeting.id) || (meeting.jobId && blockedJobs.has(meeting.jobId))) {
                        result.meetingsSkipped++;
                        continue;
                    }
                    meetingStore.add({ ...meeting, restoredFromBackup: true, folderId: meeting.folderId ? folderMap.get(meeting.folderId) : undefined });
                    ids.add(meeting.id);
                    result.meetingsAdded++;
                }
            } catch (error) {
                mergeError = error;
                transaction.abort();
            }
        };
        transaction.oncomplete = () => { db.close(); resolve(result); };
        transaction.onabort = () => { db.close(); reject(mergeError ?? transaction.error); };
    });
};

export const addMeeting = async (meeting: MeetingRecord): Promise<void> => {
    const now = new Date().toISOString();
    const storedMeeting: MeetingRecord = {
        ...meeting,
        createdAt: meeting.createdAt ?? now,
        updatedAt: meeting.updatedAt ?? now,
    };
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.put(storedMeeting);
        request.onerror = () => transaction.abort();
        transaction.oncomplete = () => {
            db.close();
            resolve();
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
    });
};

export const getMeetingById = async (id: string): Promise<MeetingRecord | undefined> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.get(id);
        let result: MeetingRecord | undefined;
        request.onsuccess = () => {
            result = request.result ? normalizeMeetingRecord(request.result as StoredMeetingRecord) : undefined;
        };
        transaction.oncomplete = () => {
            db.close();
            resolve(result);
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
    });
};

export const modifyMeeting = async (
    id: string,
    change: (latest: MeetingRecord) => MeetingRecord,
): Promise<MeetingRecord> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.get(id);
        let saved: MeetingRecord | undefined;
        let changeError: unknown;
        request.onsuccess = () => {
            if (!request.result) return;
            try {
                const latest = normalizeMeetingRecord(request.result);
                const next = change(latest);
                const now = new Date().toISOString();
                saved = { ...next, id, createdAt: next.createdAt ?? latest.createdAt ?? now, updatedAt: now };
                store.put(saved);
            } catch (error) {
                changeError = error;
                transaction.abort();
            }
        };
        transaction.oncomplete = () => {
            db.close();
            if (saved) resolve(saved);
            else reject(new Error('수정할 회의록을 찾을 수 없습니다.'));
        };
        transaction.onabort = () => {
            db.close();
            reject(changeError ?? transaction.error ?? request.error);
        };
    });
};

export const updateMeeting = async (meeting: MeetingRecord): Promise<void> => {
    await modifyMeeting(meeting.id, () => meeting);
};

type AnalysisReference = Pick<StoredMeetingRecord, 'id' | 'jobId'>;

// Legacy records may use the job ID as their record ID. A restored copy
// protects the files too, even though it need not own the running analysis.
export const analysisIdsForRecord = ({ id, jobId }: AnalysisReference): string[] => {
    if (!id) return jobId ? [jobId] : [];
    return jobId && jobId !== id ? [id, jobId] : [id];
};

export const hasAnalysisReference = (
    records: readonly AnalysisReference[], jobId: string, excludingRecordId?: string,
): boolean => records.some(record =>
    (excludingRecordId === undefined || record.id !== excludingRecordId)
    && analysisIdsForRecord(record).includes(jobId));

// Choosing which record to update is stricter than protecting its files.
export const getAnalysisMeetingOwner = <T extends Pick<StoredMeetingRecord, 'id' | 'jobId' | 'restoredFromBackup'>>(
    records: T[], record: Pick<MeetingRecord, 'id' | 'jobId'>,
): T | undefined => {
    const exact = records.find(item => item.id === record.id);
    if (exact && !exact.restoredFromBackup) return exact;
    const localOwners = records.filter(item => record.jobId && item.jobId === record.jobId && !item.restoredFromBackup);
    // A sole local legacy record may use a different ID. Otherwise honor the exact identity, if present.
    return localOwners.length === 1 ? localOwners[0] : exact;
};

// Recovery, cancellation and edits from another window must see each other's committed writes.
const changeStoredAnalysisMeetings = async (
    record: Pick<MeetingRecord, 'id' | 'jobId'>,
    change: (current: MeetingRecord | undefined, hasMatchingRecord: boolean) => { update?: MeetingRecord; deleteId?: string },
): Promise<string | undefined> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME, FOLDER_STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const folders = transaction.objectStore(FOLDER_STORE_NAME).getAllKeys();
        const records = store.getAll();
        let savedId: string | undefined;
        let changeError: unknown;

        records.onsuccess = () => {
            try {
                const folderIds = new Set(folders.result);
                const stored = records.result as StoredMeetingRecord[];
                const owner = getAnalysisMeetingOwner(stored, record);
                const current = owner ? normalizeMeetingRecord(owner) : undefined;
                if (current?.folderId && !folderIds.has(current.folderId)) current.folderId = undefined;
                const hasMatchingRecord = Boolean(owner || (record.jobId && hasAnalysisReference(stored, record.jobId)));
                const { update, deleteId } = change(current, hasMatchingRecord);
                const now = new Date().toISOString();
                if (update) {
                    store.put({
                        ...update,
                        createdAt: update.createdAt ?? now,
                        updatedAt: current ? now : update.updatedAt ?? now,
                    });
                    savedId = update.id;
                }
                if (deleteId) store.delete(deleteId);
            } catch (error) {
                changeError = error;
                transaction.abort();
            }
        };
        transaction.oncomplete = () => {
            db.close();
            resolve(savedId);
        };
        transaction.onabort = () => {
            db.close();
            reject(changeError ?? transaction.error);
        };
    });
};

export const mergeStoredAnalysisMeeting = (
    record: Pick<MeetingRecord, 'id' | 'jobId'>,
    merge: (current: MeetingRecord | undefined, hasMatchingRecord: boolean) => MeetingRecord | undefined,
): Promise<string | undefined> => changeStoredAnalysisMeetings(record, (current, hasMatchingRecord) => ({
    update: merge(current, hasMatchingRecord),
}));

export const cancelStoredAnalysisMeetings = async (
    jobId: string,
    keep: (meeting: MeetingRecord) => boolean,
): Promise<void> => {
    await changeStoredAnalysisMeetings({ id: jobId, jobId }, meeting => {
        if (!meeting || meeting.restoredFromBackup) return {};
        if (!keep(meeting)) return { deleteId: meeting.id };
        return meeting.analysisStatus === 'diarization_in_progress'
            ? { update: { ...meeting, analysisStatus: 'diarization_stopped' } }
            : {};
    });
};

export const updateMeetingPinned = async (meetingId: string, pinned: boolean): Promise<void> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.get(meetingId);
        let updated = false;
        request.onsuccess = () => {
            const meeting = request.result as StoredMeetingRecord | undefined;
            if (!meeting) {
                transaction.abort();
                return;
            }
            updated = true;
            store.put({
                ...meeting,
                pinned,
                updatedAt: new Date().toISOString(),
            }).onerror = () => transaction.abort();
        };
        request.onerror = () => transaction.abort();
        transaction.oncomplete = () => {
            db.close();
            if (updated) resolve();
            else reject(new Error('수정할 회의록을 찾을 수 없습니다.'));
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? request.error ?? new Error('회의록 고정 상태를 바꾸지 못했습니다.'));
        };
    });
};

export const deleteMeeting = async (id: string, expectedJobId?: string): Promise<void> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        if (expectedJobId === undefined) {
            store.delete(id);
        } else {
            const record = store.get(id);
            record.onsuccess = () => {
                if (record.result?.jobId === expectedJobId) store.delete(id);
            };
        }
        transaction.oncomplete = () => {
            db.close();
            resolve();
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error);
        };
    });
};

export const getAllMeetingFolders = async (): Promise<MeetingFolder[]> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(FOLDER_STORE_NAME, 'readonly');
        const request = transaction.objectStore(FOLDER_STORE_NAME).getAll();
        let folders: MeetingFolder[] = [];
        request.onsuccess = () => {
            folders = request.result as MeetingFolder[];
        };
        transaction.oncomplete = () => {
            db.close();
            resolve(folders);
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
    });
};

export const addMeetingFolder = async (name: string): Promise<MeetingFolder> => {
    const now = new Date().toISOString();
    const folder: MeetingFolder = {
        id: crypto.randomUUID(),
        name: name.trim(),
        createdAt: now,
        updatedAt: now,
    };
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(FOLDER_STORE_NAME, 'readwrite');
        const store = transaction.objectStore(FOLDER_STORE_NAME);
        const request = store.getAll();
        let failure: Error | null = null;
        request.onsuccess = () => {
            const existingFolders = request.result as MeetingFolder[];
            const duplicate = existingFolders
                .some(existing => normalizeFolderName(existing.name) === normalizeFolderName(folder.name));
            if (duplicate) {
                failure = new Error('같은 이름의 폴더가 이미 있습니다.');
                transaction.abort();
                return;
            }
            const orderedFolders = existingFolders.slice().sort((a, b) => {
                if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
                const aOrder = Number.isFinite(a.sortOrder) ? a.sortOrder as number : Number.MAX_SAFE_INTEGER;
                const bOrder = Number.isFinite(b.sortOrder) ? b.sortOrder as number : Number.MAX_SAFE_INTEGER;
                if (aOrder !== bOrder) return aOrder - bOrder;
                return a.name.localeCompare(b.name, 'ko');
            });
            orderedFolders.forEach((existing, index) => {
                if (existing.sortOrder === index) return;
                store.put({
                    ...existing,
                    sortOrder: index,
                    updatedAt: new Date().toISOString(),
                });
            });
            folder.sortOrder = orderedFolders.length;
            store.add(folder);
        };
        // IndexedDB aborts on unhandled request errors. Aborting again on an
        // already cancelled request throws InvalidStateError in the page.
        transaction.oncomplete = () => {
            db.close();
            resolve(folder);
        };
        transaction.onabort = () => {
            db.close();
            reject(failure ?? new Error('폴더를 만들지 못했습니다. 다시 시도해 주세요.'));
        };
    });
};

export const renameMeetingFolder = async (folderId: string, name: string): Promise<MeetingFolder> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(FOLDER_STORE_NAME, 'readwrite');
        const store = transaction.objectStore(FOLDER_STORE_NAME);
        const request = store.getAll();
        let updatedFolder: MeetingFolder | null = null;
        let failure: Error | null = null;
        request.onsuccess = () => {
            const folders = request.result as MeetingFolder[];
            const folder = folders.find(existing => existing.id === folderId);
            if (!folder) {
                failure = new Error('폴더를 찾을 수 없습니다.');
                transaction.abort();
                return;
            }
            const duplicate = folders.some(existing => (
                existing.id !== folderId
                && normalizeFolderName(existing.name) === normalizeFolderName(name)
            ));
            if (duplicate) {
                failure = new Error('같은 이름의 폴더가 이미 있습니다.');
                transaction.abort();
                return;
            }
            updatedFolder = {
                ...folder,
                name: name.trim(),
                updatedAt: new Date().toISOString(),
            };
            store.put(updatedFolder);
        };
        request.onerror = () => transaction.abort();
        transaction.oncomplete = () => {
            db.close();
            if (updatedFolder) resolve(updatedFolder);
            else reject(new Error('폴더를 찾을 수 없습니다.'));
        };
        transaction.onerror = () => {
            db.close();
            reject(failure ?? transaction.error ?? request.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(failure ?? transaction.error ?? request.error ?? new Error('폴더 이름을 바꾸지 못했습니다.'));
        };
    });
};

export const updateMeetingFolderPinned = async (folderId: string, pinned: boolean): Promise<MeetingFolder> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(FOLDER_STORE_NAME, 'readwrite');
        const store = transaction.objectStore(FOLDER_STORE_NAME);
        const request = store.get(folderId);
        let updatedFolder: MeetingFolder | null = null;
        request.onsuccess = () => {
            const folder = request.result as MeetingFolder | undefined;
            if (!folder) {
                transaction.abort();
                return;
            }
            updatedFolder = {
                ...folder,
                pinned,
                updatedAt: new Date().toISOString(),
            };
            store.put(updatedFolder);
        };
        request.onerror = () => transaction.abort();
        transaction.oncomplete = () => {
            db.close();
            if (updatedFolder) resolve(updatedFolder);
            else reject(new Error('폴더를 찾을 수 없습니다.'));
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? request.error ?? new Error('폴더 고정 상태를 바꾸지 못했습니다.'));
        };
    });
};

export const reorderMeetingFolders = async (folderIds: string[]): Promise<void> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(FOLDER_STORE_NAME, 'readwrite');
        const store = transaction.objectStore(FOLDER_STORE_NAME);
        const request = store.getAll();
        const orderById = new Map(folderIds.map((id, index) => [id, index]));
        request.onsuccess = () => {
            (request.result as MeetingFolder[]).forEach(folder => {
                const sortOrder = orderById.get(folder.id);
                if (sortOrder === undefined) return;
                store.put({
                    ...folder,
                    sortOrder,
                    updatedAt: new Date().toISOString(),
                });
            });
        };
        request.onerror = () => transaction.abort();
        transaction.oncomplete = () => {
            db.close();
            resolve();
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error ?? request.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? request.error ?? new Error('폴더 순서를 바꾸지 못했습니다.'));
        };
    });
};

/** Moves every listed meeting or, when one of them or the folder is gone, none of them. */
export const moveMeetingsToFolder = async (meetingIds: string[], folderId?: string): Promise<void> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME, FOLDER_STORE_NAME], 'readwrite');
        const meetingStore = transaction.objectStore(STORE_NAME);
        const folderStore = transaction.objectStore(FOLDER_STORE_NAME);
        const updatedAt = new Date().toISOString();

        const move = () => {
            for (const meetingId of meetingIds) {
                const meetingRequest = meetingStore.get(meetingId);
                meetingRequest.onsuccess = () => {
                    const record = meetingRequest.result as StoredMeetingRecord | undefined;
                    if (!record) {
                        transaction.abort();
                        return;
                    }
                    meetingStore.put({
                        ...record,
                        folderId: folderId || undefined,
                        folder_id: undefined,
                        updatedAt,
                    });
                };
                // A failed read ends the transaction by itself; aborting again throws.
            }
        };

        if (!folderId) {
            move();
        } else {
            const folderRequest = folderStore.get(folderId);
            folderRequest.onsuccess = () => {
                if (!folderRequest.result) {
                    transaction.abort();
                    return;
                }
                move();
            };
            folderRequest.onerror = () => transaction.abort();
        }
        transaction.oncomplete = () => {
            db.close();
            resolve();
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? new Error('회의록 폴더를 변경하지 못했습니다.'));
        };
    });
};

export const moveMeetingToFolder = (meetingId: string, folderId?: string): Promise<void> =>
    moveMeetingsToFolder([meetingId], folderId);

export const deleteMeetingFolder = async (folderId: string): Promise<void> => {
    const db = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME, FOLDER_STORE_NAME], 'readwrite');
        const meetingStore = transaction.objectStore(STORE_NAME);
        const folderStore = transaction.objectStore(FOLDER_STORE_NAME);
        const meetingsRequest = meetingStore.getAll();
        meetingsRequest.onsuccess = () => {
            (meetingsRequest.result as StoredMeetingRecord[])
                .filter(record => (record.folderId ?? record.folder_id) === folderId)
                .forEach(record => meetingStore.put({
                    ...record,
                    folderId: undefined,
                    folder_id: undefined,
                    updatedAt: new Date().toISOString(),
                }));
            folderStore.delete(folderId);
        };
        meetingsRequest.onerror = () => transaction.abort();
        transaction.oncomplete = () => {
            db.close();
            resolve();
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error);
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? new Error('폴더를 삭제하지 못했습니다.'));
        };
    });
};
