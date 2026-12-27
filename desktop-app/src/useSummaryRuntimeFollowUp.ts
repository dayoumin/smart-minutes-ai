import { useCallback, useEffect, useRef } from 'react';
import type { ModelsPayload } from './localEngineModelStatus';
import { requestSummaryRuntimeDownload, type ModelDownloadStatus } from './modelDownload';

// The speech model the user asked for on the first screen. It is stored so that the summary program still
// follows when the page was closed while the engine finished that model.
const STORAGE_KEY = 'summaryRuntimeAfterSpeechModel';
// A press answers for one download, not for a model that is installed days later.
const REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;

const readRequest = (): string | null => {
    try {
        const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as { key?: unknown; at?: unknown } | null;
        const age = Date.now() - Number(saved?.at);
        return typeof saved?.key === 'string' && age >= 0 && age < REQUEST_LIFETIME_MS ? saved.key : null;
    } catch { return null; }
};
const storeRequest = (modelKey: string | null) => {
    try {
        if (modelKey) window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ key: modelKey, at: Date.now() }));
        else window.localStorage.removeItem(STORAGE_KEY);
    } catch { /* Without storage the summary program can still be received in Settings. */ }
};

/** Only the engine's own word counts: an unknown state must never start a download of more than 1GB. */
export const isSummaryRuntimeMissing = (models: ModelsPayload | null | undefined): boolean =>
    models?.ollama_connection?.status === 'missing' && !models.ollama_runtime_status?.available;

/**
 * 모델 받기 on the first screen also receives the summary program (Ollama), after the speech model:
 * the model an analysis needs is not slowed down, and the two never compete for the last free space.
 */
export const useSummaryRuntimeFollowUp = (
    models: ModelsPayload | null, lastStatus: ModelDownloadStatus | null, onResult: (started: boolean) => void,
) => {
    const sending = useRef(false);
    const attempts = useRef(0);

    // The request lives only as long as its own download: a stop, a failure, a start the engine refused and
    // an engine that restarted (idle) all end it. The next press makes it again.
    useEffect(() => {
        if (!lastStatus || lastStatus.active || lastStatus.status === 'completed') return;
        if (lastStatus.key === readRequest()) storeRequest(null);
    }, [lastStatus]);

    useEffect(() => {
        const modelKey = readRequest();
        if (!modelKey || !models || sending.current) return;
        if (!models.models?.some(model => model.key === modelKey && model.installed)) return;
        // Taken before asking, so another tab or a second status answer does not ask again.
        storeRequest(null);
        if (!isSummaryRuntimeMissing(models) || models.ollama_runtime_status?.active) return;
        sending.current = true;
        void (async () => {
            try {
                const response = await requestSummaryRuntimeDownload();
                if (response.status >= 500) throw new Error('engine unavailable');
                attempts.current = 0;
                const status = response.ok ? await response.json() as { active?: boolean; available?: boolean } : null;
                onResult(Boolean(status?.active || status?.available));
            } catch {
                // The engine did not answer. The next status answers try again, a few times.
                attempts.current += 1;
                if (attempts.current < MAX_ATTEMPTS) storeRequest(modelKey);
                else {
                    attempts.current = 0;
                    onResult(false);
                }
            } finally {
                sending.current = false;
            }
        })();
    }, [models, onResult]);

    return useCallback((modelKey: string | null) => storeRequest(modelKey), []);
};
