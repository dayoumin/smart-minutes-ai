import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
    // Even A -> B -> A needs a fresh check. Focus refreshes keep the current view until a reply.
    const scope = useMemo(() => ({ authorization, jobId }), [authorization, jobId]);
    const [status, setStatus] = useState<{
        scope: typeof scope;
        summary?: ModelsPayload | null;
        installed?: boolean | null;
        checking?: boolean;
    }>({ scope });
    const current = status.scope === scope ? status : undefined;
    const summary = current?.summary;
    const loadRef = useRef<{ scope: typeof scope; recheck: () => void } | null>(null);
    const recheckDiarizationModel = useCallback(() => {
        if (loadRef.current?.scope === scope) loadRef.current.recheck();
    }, [scope]);

    useLayoutEffect(() => {
        let currentRequest: AbortController | null = null;
        const load = async (manual = false) => {
            currentRequest?.abort();
            const request = new AbortController();
            currentRequest = request;
            if (manual) setStatus(previous => ({ ...previous, checking: true }));
            let installed: boolean | null = null;
            try {
                const payload = await readWithDesktopStartupRecovery(async signal => {
                    const response = await requestModelStatus(10000, { signal });
                    if (!response.ok) throw new Error(`models=${response.status}`);
                    const status = await readModelStatus(response);
                    // The speaker model status is usable even when the summary service still needs retries.
                    if (!request.signal.aborted && !signal.aborted) {
                        const confirmed = status.models.find(model => model.key === 'diarization')?.installed ?? null;
                        installed = confirmed;
                        setStatus(previous => ({
                            scope, installed: confirmed, summary: previous.scope === scope ? previous.summary : undefined,
                        }));
                    }
                    return status;
                }, {
                    desktop: isTauriRuntime(), signal: request.signal,
                    retryResult: status => !status.summary_ready
                        && !(status.ollama_connection?.can_auto_start && status.ollama_connection.managed_runtime_available)
                        && ['runtime_preparing', 'server_unreachable'].includes(status.summary_reason || ''),
                });
                if (request.signal.aborted) return;
                setStatus({ scope, summary: payload, installed });
                if (payload.summary_ready) onSummaryReady();
            } catch {
                if (!request.signal.aborted) {
                    // Only a speaker result from this request survives a later summary retry failure.
                    setStatus({ scope, summary: null, installed });
                }
            }
        };
        const syncModelStatus = () => { void load(); };
        loadRef.current = { scope, recheck: () => { void load(true); } };
        syncModelStatus();
        window.addEventListener('focus', syncModelStatus);
        const unsubscribe = subscribeToModelStatusChanges(syncModelStatus);
        return () => {
            loadRef.current = null;
            currentRequest?.abort();
            window.removeEventListener('focus', syncModelStatus);
            unsubscribe();
        };
    }, [scope, analysisRunning, onSummaryReady]);

    const ollama = summary?.ollama_connection;
    return {
        diarizationModelInstalled: current?.installed ?? null,
        diarizationRecheck: current?.checking || current?.installed === undefined
            ? 'checking' as const : current.installed === null ? 'unconfirmed' as const : null,
        initialModelStatusPending: summary === undefined,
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
