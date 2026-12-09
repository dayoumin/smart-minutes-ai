import { useEffect, useState } from 'react';
import { localEngineClient } from './localEngineClient';
import type { LocalEngineAuthorizationState } from './localEngineConnection';

type DiarizationSourceAvailability = boolean | 'unsupported' | null;

/** Source the engine can use for diarization, even when there is no playback WAV. */
export function useDiarizationSourceAvailability(
    jobId: string | undefined, sourceFile: string | undefined, authorization: LocalEngineAuthorizationState,
) {
    const key = JSON.stringify([jobId, sourceFile, authorization]);
    const [read, setRead] = useState<{ key: string; available: DiarizationSourceAvailability } | null>(null);

    useEffect(() => {
        if (!jobId || authorization === 'expired' || authorization === 'revoked') return;
        let currentRequest: AbortController | null = null;
        const load = async () => {
            currentRequest?.abort();
            const request = new AbortController();
            currentRequest = request;
            let available: DiarizationSourceAvailability = null;
            try {
                const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}/generation-diarization-source`, {
                    method: 'POST', signal: request.signal, timeoutMs: 10000, bufferJson: true,
                    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceFile }),
                });
                if (response.ok) {
                    const data = await response.json() as { available?: unknown };
                    available = typeof data.available === 'boolean' ? data.available : null;
                } else if (response.status === 404) {
                    available = 'unsupported';
                }
            } catch {
                // A failed read cannot confirm whether the original is present.
            }
            if (!request.signal.aborted) setRead({ key, available });
        };
        const refresh = () => { void load(); };
        refresh();
        window.addEventListener('focus', refresh);
        return () => {
            currentRequest?.abort();
            window.removeEventListener('focus', refresh);
        };
    }, [jobId, sourceFile, authorization, key]);

    if (authorization === 'expired' || authorization === 'revoked') return null;
    return read?.key === key ? read.available : null;
}
