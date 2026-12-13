import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauriRuntime } from './apiBase';
import { readWithDesktopStartupRecovery } from './desktopStartupRead';
import type { LocalEngineAuthorizationState } from './localEngineConnection';
import { readModelStatus, requestModelStatus, subscribeToModelStatusChanges, type ModelsPayload } from './localEngineModelStatus';

export function useMeetingModelStatus(
    authorization: LocalEngineAuthorizationState,
    jobId: string | undefined,
    analysisRunning: boolean,
    onSummaryReady: () => void,
) {
    const [summary, setSummary] = useState<ModelsPayload | null>(null);
    const [initialModelStatusPending, setInitialModelStatusPending] = useState(true);
    const [diarizationModelInstalled, setDiarizationModelInstalled] = useState<boolean | null>(null);
    const [diarizationRecheck, setDiarizationRecheck] = useState<'checking' | 'unconfirmed' | null>(null);
    const loadRef = useRef<(() => void) | null>(null);
    const recheckDiarizationModel = useCallback(() => {
        if (!loadRef.current) return;
        setDiarizationRecheck('checking');
        loadRef.current();
    }, []);

    useEffect(() => {
        let currentRequest: AbortController | null = null;
        const load = async () => {
            currentRequest?.abort();
            const request = new AbortController();
            currentRequest = request;
            try {
                const payload = await readWithDesktopStartupRecovery(async signal => {
                    const response = await requestModelStatus(10000, { signal });
                    if (!response.ok) throw new Error(`models=${response.status}`);
                    const status = await readModelStatus(response);
                    // The speaker model status is usable even when the summary service still needs retries.
                    if (!request.signal.aborted && !signal.aborted) {
                        const installed = status.models.find(model => model.key === 'diarization')?.installed ?? null;
                        setDiarizationModelInstalled(installed);
                        setDiarizationRecheck(current => installed === null && current ? 'unconfirmed' : null);
                    }
                    return status;
                }, {
                    desktop: isTauriRuntime(), signal: request.signal,
                    retryResult: status => !status.summary_ready
                        && !(status.ollama_connection?.can_auto_start && status.ollama_connection.managed_runtime_available)
                        && ['runtime_preparing', 'server_unreachable'].includes(status.summary_reason || ''),
                });
                if (request.signal.aborted) return;
                setSummary(payload);
                if (payload.summary_ready) onSummaryReady();
            } catch {
                if (!request.signal.aborted) {
                    setSummary(null);
                    setDiarizationRecheck(current => current ? 'unconfirmed' : null);
                }
            } finally {
                if (!request.signal.aborted) setInitialModelStatusPending(false);
            }
        };
        const syncModelStatus = () => { void load(); };
        loadRef.current = syncModelStatus;
        syncModelStatus();
        window.addEventListener('focus', syncModelStatus);
        const unsubscribe = subscribeToModelStatusChanges(syncModelStatus);
        return () => {
            loadRef.current = null;
            currentRequest?.abort();
            window.removeEventListener('focus', syncModelStatus);
            unsubscribe();
        };
    }, [authorization, jobId, analysisRunning, onSummaryReady]);

    const ollama = summary?.ollama_connection;
    return {
        diarizationModelInstalled,
        diarizationRecheck,
        initialModelStatusPending,
        recheckDiarizationModel,
        summaryModelReady: summary ? Boolean(summary.summary_ready) : null,
        summaryModelReason: summary?.summary_reason,
        summaryModelMessage: summary?.summary_message || '',
        summaryRuntimeCanAutoStart: Boolean(summary && !summary.summary_ready && (
            summary.summary_reason === 'runtime_preparing' || (
                (ollama?.status === 'managed_stopped' || ollama?.status === 'managed_starting')
                && ollama.can_auto_start && ollama.managed_runtime_available
            )
        )),
    };
}
