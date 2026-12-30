import type { ReportTemplate, TermGlossary } from './meetingKnowledge';

export type AnalysisResumeDraftStatus = 'active' | 'cancelled' | 'stopped' | 'failed' | 'completed' | 'unavailable';
export type AnalysisResumeDraftUnavailableReason = 'no-checkpoint' | 'file-mismatch' | 'completed' | 'not-candidate';

export interface AnalysisResumeDraft {
    jobId: string;
    title: string;
    date: string;
    participants: string;
    meetingPurpose?: string;
    selectedReportTemplateId?: string;
    reportTemplate?: ReportTemplate;
    selectedTermGlossaryIds?: string[];
    termGlossaries?: TermGlossary[];
    sttHotwords?: string[];
    sttModel?: 'faster-whisper-large-v3' | 'cohere-transcribe-2.0-nano' | 'cohere-transcribe-2.0';
    sourceFilename: string;
    sourceSize: number;
    sourceLastModified: number;
    status: AnalysisResumeDraftStatus;
    createdAt: string;
    updatedAt: string;
    stage?: string;
    lastMessage?: string;
    lastProgress?: number;
    lastEtaSeconds?: number | null;
    transcriptReady?: boolean;
    errorMessage?: string;
    resumeEligible?: boolean;
    resumeUnavailableReason?: AnalysisResumeDraftUnavailableReason;
    completedChunkCount?: number;
}

export interface AnalysisResumeDraftFileKey {
    sourceFilename: string;
    sourceSize: number;
    sourceLastModified: number;
}

export const sameSttHotwords = (left: string[] = [], right: string[] = []): boolean => (
    left.length === right.length && left.every((term, index) => term === right[index])
);

const STORAGE_KEY = 'analysisResumeDrafts';
const SUPPRESSED_STORAGE_KEY = 'suppressedResumeCandidateKeys';
const PENDING_CLEANUP_STORAGE_KEY = 'pendingAnalysisDraftCleanups';
const PENDING_CANCEL_CLEANUP_STORAGE_KEY = 'pendingCancelledAnalysisCleanups';
const UPDATED_EVENT = 'analysis-resume-drafts:updated';
const VOLATILE_UPDATED_EVENT = 'analysis-resume-drafts:volatile-updated';

const canUseStorage = (): boolean => {
    if (typeof window === 'undefined') return false;
    try {
        return typeof window.localStorage !== 'undefined';
    } catch {
        return false;
    }
};

// Keep only this tab's changes. A delayed retry must never replay a stale list.
type Draft = AnalysisResumeDraft | undefined;
const pending = new Map<string, { base: Draft; next: Draft }>();
const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);
let lastStoredDrafts: AnalysisResumeDraft[] | null = null;

const readStored = (): AnalysisResumeDraft[] | null => {
    if (!canUseStorage()) return null;
    try {
        const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
        if (!Array.isArray(parsed) || !parsed.every(item => typeof item?.jobId === 'string')) return null;
        lastStoredDrafts = parsed;
        return lastStoredDrafts;
    } catch {
        return null;
    }
};

const overlay = (stored: AnalysisResumeDraft[] | null) => {
    const latest = new Map(stored?.map(item => [item.jobId, item]));
    for (const [id, { base, next }] of pending) {
        // A newer edit or removal of the same job in another tab takes precedence.
        if (stored && !sameDraft(latest.get(id), base)) continue;
        if (next) latest.set(id, next);
        else latest.delete(id);
    }
    return [...latest.values()];
};

const readDrafts = (useLastStored = false) => overlay(readStored() ?? (useLastStored ? lastStoredDrafts : null));
export const hasPendingAnalysisResumeDraftPersistence = () => pending.size > 0;

export const flushPendingAnalysisResumeDraftPersistence = (): boolean => {
    if (!pending.size) return true;
    const stored = readStored();
    if (stored) {
        const merged = overlay(stored);
        try {
            if (JSON.stringify(merged) !== JSON.stringify(stored)) {
                window.localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
                lastStoredDrafts = merged;
            }
            pending.clear();
        } catch (error) {
            console.warn('Unable to persist analysis resume drafts:', error);
        }
    }
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(pending.size ? VOLATILE_UPDATED_EVENT : UPDATED_EVENT));
    }
    return !pending.size;
};

const writeDrafts = (before: AnalysisResumeDraft[], after: AnalysisResumeDraft[]) => {
    const previous = new Map(before.map(item => [item.jobId, item]));
    const changes = new Map(after.map(item => [item.jobId, item]));
    for (const id of new Set([...previous.keys(), ...changes.keys()])) {
        const current = previous.get(id);
        const next = changes.get(id);
        if (sameDraft(current, next)) continue;
        const prior = pending.get(id);
        const base = prior && sameDraft(prior.next, current) ? prior.base : current;
        pending.set(id, { base, next });
    }
    return flushPendingAnalysisResumeDraftPersistence();
};

export const ANALYSIS_RESUME_DRAFTS_UPDATED_EVENT = UPDATED_EVENT;
export const ANALYSIS_RESUME_DRAFTS_VOLATILE_UPDATED_EVENT = VOLATILE_UPDATED_EVENT;

export const getResumeDraftKey = (value: AnalysisResumeDraftFileKey): string => (
    `${value.sourceFilename}::${value.sourceSize}::${value.sourceLastModified}`
);

export const getResumeCandidateKey = (source: AnalysisResumeDraftFileKey, model: AnalysisResumeDraft['sttModel']): string => {
    const fileKey = getResumeDraftKey(source);
    // Previously stored suppressions belong to the original Whisper flow.
    return model && model !== 'faster-whisper-large-v3' ? `${fileKey}::${model}` : fileKey;
};

export const canRetireMatchingResumeDraft = (
    draft: AnalysisResumeDraft, source: AnalysisResumeDraftFileKey, sttHotwords?: string[], sttModel?: AnalysisResumeDraft['sttModel'],
): boolean => (
    draft.status !== 'active'
    && getResumeDraftKey(draft) === getResumeDraftKey(source)
    && sameSttHotwords(draft.sttHotwords, sttHotwords)
    && (draft.sttModel ?? 'faster-whisper-large-v3') === (sttModel ?? 'faster-whisper-large-v3')
);

export const listAnalysisResumeDrafts = (): AnalysisResumeDraft[] => (
    readDrafts().sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
);

export const getAnalysisResumeDraft = (jobId: string): AnalysisResumeDraft | undefined => (
    readDrafts().find(draft => draft.jobId === jobId)
);

// null means unknown. Cleanup must not treat an unavailable store as an absent draft.
export const readDraftForCleanup = (jobId: string): AnalysisResumeDraft | undefined | null => {
    const stored = readStored();
    if (!stored || pending.has(jobId)) return null;
    return stored.find(item => item.jobId === jobId);
};

export const listSuppressedResumeCandidateKeys = (): string[] => {
    if (!canUseStorage()) return [];
    try {
        const raw = window.localStorage.getItem(SUPPRESSED_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : [];
    } catch {
        return [];
    }
};

const writeSuppressedResumeCandidateKeys = (keys: string[]): void => {
    if (!canUseStorage()) return;
    try {
        window.localStorage.setItem(SUPPRESSED_STORAGE_KEY, JSON.stringify(keys));
        window.dispatchEvent(new CustomEvent(UPDATED_EVENT));
    } catch (error) {
        console.warn('Unable to persist suppressed resume candidates:', error);
    }
};

export const suppressResumeCandidateKey = (key: string): void => {
    const current = listSuppressedResumeCandidateKeys();
    if (current.includes(key)) return;
    writeSuppressedResumeCandidateKeys([...current, key]);
};

export const unsuppressResumeCandidateKey = (key: string): void => {
    const current = listSuppressedResumeCandidateKeys();
    if (!current.includes(key)) return;
    writeSuppressedResumeCandidateKeys(current.filter(item => item !== key));
};

export const listPendingAnalysisDraftCleanups = (): string[] => {
    if (!canUseStorage()) return [];
    try {
        const raw = window.localStorage.getItem(PENDING_CLEANUP_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : [];
    } catch {
        return [];
    }
};

const writePendingAnalysisDraftCleanups = (jobIds: string[]): boolean => {
    if (!canUseStorage()) return false;
    const uniqueJobIds = [...new Set(jobIds)].filter(Boolean);
    try {
        window.localStorage.setItem(PENDING_CLEANUP_STORAGE_KEY, JSON.stringify(uniqueJobIds));
        window.dispatchEvent(new CustomEvent(UPDATED_EVENT));
        return true;
    } catch (error) {
        console.warn('Unable to persist pending analysis draft cleanups:', error);
        return false;
    }
};

export const queuePendingAnalysisDraftCleanup = (jobId: string): boolean => {
    const current = listPendingAnalysisDraftCleanups();
    if (current.includes(jobId)) return true;
    return writePendingAnalysisDraftCleanups([...current, jobId]);
};

export const removePendingAnalysisDraftCleanup = (jobId: string): boolean => {
    const current = listPendingAnalysisDraftCleanups();
    if (!current.includes(jobId)) return true;
    return writePendingAnalysisDraftCleanups(current.filter(item => item !== jobId));
};

export const listPendingCancelledAnalysisCleanups = (): string[] => {
    if (!canUseStorage()) return [];
    try {
        const raw = window.localStorage.getItem(PENDING_CANCEL_CLEANUP_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : [];
    } catch {
        return [];
    }
};

const writePendingCancelledAnalysisCleanups = (jobIds: string[]): boolean => {
    if (!canUseStorage()) return false;
    const uniqueJobIds = [...new Set(jobIds)].filter(Boolean);
    try {
        window.localStorage.setItem(PENDING_CANCEL_CLEANUP_STORAGE_KEY, JSON.stringify(uniqueJobIds));
        window.dispatchEvent(new CustomEvent(UPDATED_EVENT));
        return true;
    } catch (error) {
        console.warn('Unable to persist pending cancelled analysis cleanups:', error);
        return false;
    }
};

export const queuePendingCancelledAnalysisCleanup = (jobId: string): boolean => {
    const current = listPendingCancelledAnalysisCleanups();
    if (current.includes(jobId)) return true;
    return writePendingCancelledAnalysisCleanups([...current, jobId]);
};

export const removePendingCancelledAnalysisCleanup = (jobId: string): boolean => {
    const current = listPendingCancelledAnalysisCleanups();
    if (!current.includes(jobId)) return true;
    return writePendingCancelledAnalysisCleanups(current.filter(item => item !== jobId));
};

export const updateAnalysisResumeDraft = (
    jobId: string,
    update: (existing: AnalysisResumeDraft | undefined) => AnalysisResumeDraft,
): boolean => {
    // An unreadable store does not make an existing draft new. The last
    // readable version is only a comparison base for the next successful read.
    const drafts = readDrafts(true);
    const existing = drafts.find(item => item.jobId === jobId);
    const draft = update(existing);
    if (sameDraft(existing, draft)) {
        return flushPendingAnalysisResumeDraftPersistence();
    }
    const next = drafts.filter(item => item.jobId !== jobId);
    next.push(draft);
    return writeDrafts(drafts, next);
};

export const upsertAnalysisResumeDraft = (draft: AnalysisResumeDraft): boolean =>
    updateAnalysisResumeDraft(draft.jobId, () => draft);

export const removeAnalysisResumeDraft = (jobId: string): boolean => {
    const stored = readStored();
    if (!stored) return false;
    const drafts = overlay(stored);
    const next = drafts.filter(item => item.jobId !== jobId);
    if (next.length === drafts.length) return flushPendingAnalysisResumeDraftPersistence();
    return writeDrafts(drafts, next);
};

export const dismissAnalysisResumeDraft = (draft: AnalysisResumeDraft): void => {
    suppressResumeCandidateKey(getResumeCandidateKey(draft, draft.sttModel));
    removeAnalysisResumeDraft(draft.jobId);
};

export const removeAnalysisResumeDraftsForKey = (
    value: AnalysisResumeDraftFileKey,
    options: { clearSuppression?: boolean } = {},
): void => {
    const draftKey = getResumeDraftKey(value);
    const drafts = readDrafts();
    const next = drafts.filter(item => getResumeDraftKey(item) !== draftKey);
    const draftsChanged = next.length !== drafts.length;
    const currentSuppressed = listSuppressedResumeCandidateKeys();
    const suppressionChanged = options.clearSuppression !== false && currentSuppressed.includes(draftKey);

    if (draftsChanged) {
        writeDrafts(drafts, next);
    }

    if (suppressionChanged) {
        writeSuppressedResumeCandidateKeys(currentSuppressed.filter(item => item !== draftKey));
    }
};

export const markAnalysisResumeDraftUnavailable = (
    jobId: string,
    reason: AnalysisResumeDraftUnavailableReason,
    options: {
        status?: Extract<AnalysisResumeDraftStatus, 'completed' | 'unavailable'>;
        errorMessage?: string;
        updatedAt?: string;
    } = {},
): boolean => {
    const drafts = readDrafts();
    let changed = false;
    const next = drafts.map(draft => {
        if (draft.jobId !== jobId) return draft;
        changed = true;
        return {
            ...draft,
            status: options.status || (reason === 'completed' ? 'completed' : 'unavailable'),
            updatedAt: options.updatedAt || new Date().toISOString(),
            resumeEligible: false,
            resumeUnavailableReason: reason,
            errorMessage: options.errorMessage || draft.errorMessage,
        };
    });
    if (!changed) return true;
    return writeDrafts(drafts, next);
};

export const markAnalysisResumeDraftsForKeyUnavailable = (
    value: AnalysisResumeDraftFileKey,
    reason: AnalysisResumeDraftUnavailableReason,
    options: {
        status?: Extract<AnalysisResumeDraftStatus, 'completed' | 'unavailable'>;
        errorMessage?: string;
        updatedAt?: string;
        exceptJobId?: string | null;
        clearSuppression?: boolean;
        sttHotwords?: string[];
        sttModel?: AnalysisResumeDraft['sttModel'];
    } = {},
): void => {
    const draftKey = getResumeCandidateKey(value, options.sttModel);
    const now = options.updatedAt || new Date().toISOString();
    const drafts = readDrafts();
    let draftsChanged = false;
    const next = drafts.map(draft => {
        if (draft.jobId === options.exceptJobId || !canRetireMatchingResumeDraft(draft, value, options.sttHotwords, options.sttModel)) return draft;
        draftsChanged = true;
        return {
            ...draft,
            status: options.status || (reason === 'completed' ? 'completed' : 'unavailable'),
            updatedAt: now,
            resumeEligible: false,
            resumeUnavailableReason: reason,
            errorMessage: options.errorMessage || draft.errorMessage,
        };
    });
    const currentSuppressed = listSuppressedResumeCandidateKeys();
    const suppressionChanged = options.clearSuppression !== false && currentSuppressed.includes(draftKey);

    if (draftsChanged) {
        writeDrafts(drafts, next);
    }

    if (suppressionChanged) {
        writeSuppressedResumeCandidateKeys(currentSuppressed.filter(item => item !== draftKey));
    }
};
