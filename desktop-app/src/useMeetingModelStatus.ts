import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauriRuntime } from './apiBase';
import { readWithDesktopStartupRecovery } from './desktopStartupRead';
import { localEngineClient } from './localEngineClient';
import type { LocalEngineAuthorizationState } from './localEngineConnection';

interface ModelsStatusResponse {
    models?: { key: string; installed?: boolean }[];
    summary_ready?: boolean;
    summary_reason?: string;
    summary_message?: string;
    ollama_connection?: {
        status?: string;
        can_auto_start?: boolean;
        managed_runtime_available?: boolean;
    };
}

export function useMeetingModelStatus(
    authorization: LocalEngineAuthorizationState,
    jobId: string | undefined,
    analysisRunning: boolean,
    onSummaryReady: () => void,
) {
    const [summary, setSummary] = useState<ModelsStatusResponse | null>(null);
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
                    const response = await localEngineClient.request('/api/models/status', { signal, timeoutMs: 10000, bufferJson: true });
                    if (!response.ok) throw new Error(`models=${response.status}`);
                    const status = await response.json() as ModelsStatusResponse;
                    // The speaker model status is usable even when the summary service still needs retries.
                    if (!request.signal.aborted && !signal.aborted) {
                        const installed = status.models?.find(model => model.key === 'diarization')?.installed ?? null;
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
        window.addEventListener('analysis:settings-updated', syncModelStatus);
        return () => {
            loadRef.current = null;
            currentRequest?.abort();
            window.removeEventListener('focus', syncModelStatus);
            window.removeEventListener('analysis:settings-updated', syncModelStatus);
        };
    }, [authorization, jobId, analysisRunning, onSummaryReady]);

    const ollama = summary?.ollama_connection;
    return {
        diarizationModelInstalled,
        diarizationRecheck,
        initialModelStatusPending,
        recheckDiarizationModel,
        summaryModelReady: summary ? Boolean(summary.summary_ready) : null,
        summaryModelMessage: summary?.summary_message || '',
        summaryRuntimeCanAutoStart: Boolean(summary && !summary.summary_ready && (
            summary.summary_reason === 'runtime_preparing' || (
                (ollama?.status === 'managed_stopped' || ollama?.status === 'managed_starting')
                && ollama.can_auto_start && ollama.managed_runtime_available
            )
        )),
    };
}
