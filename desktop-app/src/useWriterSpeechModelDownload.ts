import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readApiErrorMessage } from './apiError';
import { getModelDownloadStatus, requestModelDownload, type ModelDownloadStatus, type SpeechModelDownload } from './modelDownload';
import { beginSettingsUpdateActivity } from './updateActivity';

const MODEL_KEY = 'stt_faster_whisper';

interface DownloadCommandError {
    stop: boolean;
    message: string;
    previousStatus?: ModelDownloadStatus['status'];
    previousUpdate?: string;
}

export const useWriterSpeechModelDownload = (enabled: boolean, onReady: () => void): SpeechModelDownload => {
    const [status, setStatus] = useState<ModelDownloadStatus | null>(null);
    const [pending, setPending] = useState(false);
    const [commandError, setCommandError] = useState<DownloadCommandError | null>(null);
    const [pollVersion, setPollVersion] = useState(0);
    const mutation = useRef<AbortController | null>(null);
    const readyReported = useRef(false);
    const activeDownload = useRef(false);
    const tracking = enabled || Boolean(status?.active);

    const applyStatus = useCallback((next: ModelDownloadStatus) => {
        activeDownload.current = next.active;
        setStatus(next);
        setCommandError(current => {
            if (!current) return null;
            const changed = next.status !== current.previousStatus || (Boolean(next.updated_at) && next.updated_at !== current.previousUpdate);
            const reachedTerminalState = next.status === 'completed'
                || (changed && (next.status === 'failed' || next.status === 'cancelled'));
            const applied = current.stop
                ? next.status === 'cancelling' || next.status === 'cancelled'
                : next.active;
            return applied || reachedTerminalState ? null : current;
        });
        const completed = next.status === 'completed';
        if (completed && !readyReported.current) onReady();
        readyReported.current = completed;
    }, [onReady]);

    useEffect(() => () => mutation.current?.abort(), []);

    useEffect(() => {
        if (!tracking) {
            readyReported.current = false;
            return;
        }
        const controller = new AbortController();
        let timer: number | undefined;
        const check = async () => {
            let interval = activeDownload.current ? 2_000 : 10_000;
            try {
                if (mutation.current) return;
                const response = await getModelDownloadStatus(MODEL_KEY, controller.signal);
                if (response.ok) {
                    const next = await response.json() as ModelDownloadStatus;
                    if (!controller.signal.aborted && !mutation.current) applyStatus(next);
                    interval = next.active ? 2_000 : 10_000;
                }
            } catch {
                // The existing progress stays visible during a temporary status outage.
            } finally {
                if (!controller.signal.aborted) timer = window.setTimeout(() => void check(), interval);
            }
        };
        void check();
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [applyStatus, pollVersion, tracking]);

    const toggle = useCallback(async (stop = Boolean(status?.active)) => {
        if (!(enabled || (stop && status?.active)) || mutation.current || status?.status === 'cancelling') return;
        const controller = new AbortController();
        mutation.current = controller;
        const finishUpdateActivity = beginSettingsUpdateActivity();
        setCommandError(null);
        setPending(true);
        setPollVersion(version => version + 1);
        const fallback = stop ? '중지 요청을 확인하지 못했어요. 다시 시도해 주세요.' : '받기 요청을 확인하지 못했어요. 다시 시도해 주세요.';
        const reportError = (message: string) => {
            if (!controller.signal.aborted) setCommandError({ stop, message, previousStatus: status?.status, previousUpdate: status?.updated_at });
        };
        try {
            const response = await requestModelDownload(MODEL_KEY, stop, controller.signal);
            if (!response.ok) {
                reportError(await readApiErrorMessage(response, fallback));
            } else {
                const next = await response.json() as ModelDownloadStatus;
                if (!controller.signal.aborted) applyStatus(next);
            }
        } catch {
            reportError(fallback);
        } finally {
            finishUpdateActivity();
            mutation.current = null;
            if (!controller.signal.aborted) {
                setPending(false);
                setPollVersion(version => version + 1);
            }
        }
    }, [applyStatus, enabled, status]);

    const error = commandError?.message ?? '';
    return useMemo(() => ({ status, pending, error, toggle }), [status, pending, error, toggle]);
};
