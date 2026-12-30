import { useEffect, useRef } from 'react';
import type { ModelsPayload } from './localEngineModelStatus';
import { getModelDownloadStatus, requestSummaryRuntimeDownload, type ModelDownloadStatus } from './modelDownload';

// The speech model the user asked for on the first screen. It is stored so that the summary program still
// follows when the page was closed while the engine finished that model.
const STORAGE_KEY = 'summaryRuntimeAfterSpeechModel';
// A press answers for one download, not for a model that is installed days later.
const REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
const COMPLETION_WAIT_MS = 30_000;

interface FollowUpRequest {
    key: string;
    identity: string;
    at: number;
}

const downloadIdentity = (status: ModelDownloadStatus): string | null => status.download_id
    ? `job:${status.download_id}` : status.started_at && status.status !== 'starting' ? `legacy:${status.started_at}` : null;

const readRequest = (): FollowUpRequest | null => {
    try {
        const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<FollowUpRequest> | null;
        if (typeof saved?.key !== 'string' || typeof saved.identity !== 'string' || !saved.identity || typeof saved.at !== 'number') return null;
        const age = Date.now() - saved.at;
        return age >= 0 && age < REQUEST_LIFETIME_MS ? { key: saved.key, identity: saved.identity, at: saved.at } : null;
    } catch { return null; }
};
export const setSummaryRuntimeFollowUpRequest = (status: ModelDownloadStatus | null) => {
    try {
        const identity = status && downloadIdentity(status);
        if (status && identity) {
            const request: FollowUpRequest = { key: status.key, identity, at: Date.now() };
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(request));
            return true;
        } else window.localStorage.removeItem(STORAGE_KEY);
    } catch { /* Without storage the summary program can still be received in Settings. */ }
    return false;
};

/** Only the engine's own word counts: an unknown state must never start a download of more than 1GB. */
export const isSummaryRuntimeMissing = (models: ModelsPayload | null | undefined): boolean =>
    models?.ollama_connection?.status === 'missing' && !models.ollama_runtime_status?.available;

/**
 * 모델 받기 on the first screen also receives the summary program (Ollama), after the speech model:
 * the model an analysis needs is not slowed down, and the two never compete for the last free space.
 */
export const useSummaryRuntimeFollowUp = (
    models: ModelsPayload | null, lastStatus: ModelDownloadStatus | null, lastStatusCheckedAt: number, onResult: (started: boolean) => void,
) => {
    const sending = useRef<AbortController | null>(null);
    useEffect(() => () => {
        sending.current?.abort();
        sending.current = null;
    }, []);

    useEffect(() => {
        const request = readRequest();
        if (!request || lastStatus?.key !== request.key || lastStatusCheckedAt <= request.at) return;
        if (downloadIdentity(lastStatus) !== request.identity || (!lastStatus.active && lastStatus.status !== 'completed')) {
            setSummaryRuntimeFollowUpRequest(null);
        }
    }, [lastStatus, lastStatusCheckedAt]);

    useEffect(() => {
        const request = readRequest();
        if (!request || !models || sending.current) return;
        if (!models.models?.some(model => model.key === request.key && model.installed)) return;
        if (!isSummaryRuntimeMissing(models) || models.ollama_runtime_status?.active) {
            if (models.ollama_connection?.status) setSummaryRuntimeFollowUpRequest(null);
            return;
        }
        const controller = new AbortController();
        sending.current = controller;
        const { signal } = controller;
        const speechDownloadId = request.identity.startsWith('job:') ? request.identity.slice('job:'.length) : undefined;
        const ownsRequest = () => {
            const current = readRequest();
            return !signal.aborted && current?.key === request.key && current.identity === request.identity && current.at === request.at;
        };
        void (async () => {
            let confirmedSpeechCompletion = false;
            let failures = 0;
            const completionDeadline = Date.now() + COMPLETION_WAIT_MS;
            try {
                while (!signal.aborted && failures < MAX_ATTEMPTS) {
                    try {
                        if (!confirmedSpeechCompletion) {
                            if (!ownsRequest()) return;
                            const reply = await getModelDownloadStatus(request.key, signal);
                            if (reply.status >= 500) throw new Error('engine unavailable');
                            const download = reply.ok ? await reply.json() as ModelDownloadStatus : null;
                            if (!ownsRequest()) return;
                            const sameDownload = download?.key === request.key && downloadIdentity(download) === request.identity;
                            if (sameDownload && download.active) {
                                if (Date.now() >= completionDeadline) break;
                                await new Promise(resolve => window.setTimeout(resolve, RETRY_DELAY_MS));
                                continue;
                            }
                            if (!sameDownload || download.status !== 'completed') {
                                setSummaryRuntimeFollowUpRequest(null);
                                return;
                            }
                            confirmedSpeechCompletion = true;
                            // Only an engine with a download ID can deduplicate a replay.
                            if (!speechDownloadId) setSummaryRuntimeFollowUpRequest(null);
                        }
                        if (speechDownloadId && !ownsRequest()) return;
                        const response = await requestSummaryRuntimeDownload(signal, speechDownloadId);
                        if (response.status >= 500) throw new Error('engine unavailable');
                        const status = response.ok ? await response.json() as { active?: boolean; available?: boolean; status?: string } : null;
                        if (signal.aborted || (speechDownloadId && !ownsRequest())) return;
                        if (speechDownloadId) setSummaryRuntimeFollowUpRequest(null);
                        if (status?.status === 'cancelling' || status?.status === 'cancelled') return;
                        onResult(Boolean(status?.active || status?.available));
                        return;
                    } catch {
                        if (signal.aborted) return;
                        // An older engine cannot recognize a replay after the user has stopped it.
                        if (confirmedSpeechCompletion && !speechDownloadId) break;
                        failures += 1;
                        if (failures < MAX_ATTEMPTS) await new Promise(resolve => window.setTimeout(resolve, RETRY_DELAY_MS));
                    }
                }
                const stillOwnsRequest = ownsRequest();
                if (stillOwnsRequest) setSummaryRuntimeFollowUpRequest(null);
                if (!signal.aborted && (stillOwnsRequest || (confirmedSpeechCompletion && !speechDownloadId))) onResult(false);
            } finally {
                if (sending.current === controller) sending.current = null;
            }
        })();
    }, [lastStatus, models, onResult]);
};
