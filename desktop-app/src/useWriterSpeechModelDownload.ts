import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readApiErrorMessage } from './apiError';
import { getModelDownloadStatus, requestModelDownload, type ModelDownloadStatus, type SpeechModelDownload } from './modelDownload';
import { beginSettingsUpdateActivity } from './updateActivity';
import type { SpeechModelKey } from './writerSpeechChoices';

interface DownloadCommandError {
    key: string;
    stop: boolean;
    message: string;
    previousStatus?: ModelDownloadStatus['status'];
    previousUpdate?: string;
}

export const useWriterSpeechModelDownload = (
    enabled: boolean, onReady: () => void, preferredKey: SpeechModelKey, previousDefaultKey?: SpeechModelKey,
): SpeechModelDownload => {
    const [{ lastStatus, lastStatusCheckedAt }, setObservation] = useState<{
        lastStatus: ModelDownloadStatus | null; lastStatusCheckedAt: number;
    }>({ lastStatus: null, lastStatusCheckedAt: 0 });
    // Keep stop and progress requests on the download already in flight.
    const modelKey = lastStatus?.active ? lastStatus.key : preferredKey;
    const status = lastStatus?.key === modelKey ? lastStatus : null;
    const [pending, setPending] = useState(false);
    const [checkedPreviousDefaultKey, setCheckedPreviousDefaultKey] = useState<SpeechModelKey>();
    const [commandError, setCommandError] = useState<DownloadCommandError | null>(null);
    const [pollVersion, setPollVersion] = useState(0);
    const mutation = useRef<AbortController | null>(null);
    const readyReported = useRef<string | null>(null);
    const activeDownload = useRef(false);
    const checkingPreviousDefault = enabled && Boolean(previousDefaultKey && checkedPreviousDefaultKey !== previousDefaultKey);
    const tracking = !checkingPreviousDefault && (enabled || Boolean(status?.active));

    const applyStatus = useCallback((next: ModelDownloadStatus, checkedAt: number) => {
        activeDownload.current = next.active;
        setObservation({ lastStatus: next, lastStatusCheckedAt: checkedAt });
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
        if (completed && readyReported.current !== next.key) onReady();
        readyReported.current = completed ? next.key : null;
    }, [onReady]);

    useEffect(() => () => mutation.current?.abort(), []);
    useEffect(() => {
        if (!checkingPreviousDefault || !previousDefaultKey) return;
        const controller = new AbortController();
        let retryTimer: number | undefined;
        const checkPreviousDownload = async () => {
            const checkedAt = Date.now();
            try {
                const response = await getModelDownloadStatus(previousDefaultKey, controller.signal);
                if (response.ok) {
                    const next = await response.json() as ModelDownloadStatus;
                    if (!controller.signal.aborted && next.key === previousDefaultKey) {
                        if (next.active) applyStatus(next, checkedAt);
                        setCheckedPreviousDefaultKey(previousDefaultKey);
                        return;
                    }
                }
            } catch {
                // The previous download may still be running while the status request fails.
            }
            if (!controller.signal.aborted) retryTimer = window.setTimeout(() => void checkPreviousDownload(), 2_000);
        };
        void checkPreviousDownload();
        return () => {
            controller.abort();
            window.clearTimeout(retryTimer);
        };
    }, [applyStatus, checkingPreviousDefault, previousDefaultKey]);

    useEffect(() => {
        if (!tracking) {
            readyReported.current = null;
            return;
        }
        const controller = new AbortController();
        let timer: number | undefined;
        const check = async () => {
            let interval = activeDownload.current ? 2_000 : 10_000;
            try {
                if (mutation.current) return;
                const checkedAt = Date.now();
                const response = await getModelDownloadStatus(modelKey, controller.signal);
                if (response.ok) {
                    const next = await response.json() as ModelDownloadStatus;
                    if (!controller.signal.aborted && !mutation.current) applyStatus(next, checkedAt);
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
    }, [applyStatus, modelKey, pollVersion, tracking]);

    const toggle = useCallback<SpeechModelDownload['toggle']>(async (stop = Boolean(status?.active), onStartAccepted) => {
        if (checkingPreviousDefault || !(enabled || (stop && status?.active)) || mutation.current || status?.status === 'cancelling') return;
        const controller = new AbortController();
        mutation.current = controller;
        const finishUpdateActivity = beginSettingsUpdateActivity();
        setCommandError(null);
        setPending(true);
        setPollVersion(version => version + 1);
        const fallback = stop ? '중지 요청을 확인하지 못했어요. 다시 시도해 주세요.' : '받기 요청을 확인하지 못했어요. 다시 시도해 주세요.';
        const reportError = (message: string) => {
            if (!controller.signal.aborted) setCommandError({ key: modelKey, stop, message, previousStatus: status?.status, previousUpdate: status?.updated_at });
        };
        try {
            const checkedAt = Date.now();
            const response = await requestModelDownload(modelKey, stop, controller.signal);
            if (!response.ok) {
                reportError(await readApiErrorMessage(response, fallback));
            } else {
                const next = await response.json() as ModelDownloadStatus;
                if (!controller.signal.aborted) {
                    if (!stop && next.key === modelKey && ['starting', 'running', 'completed'].includes(next.status)) onStartAccepted?.(next);
                    applyStatus(next, checkedAt);
                }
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
    }, [applyStatus, checkingPreviousDefault, enabled, modelKey, status]);

    const error = commandError?.key === modelKey ? commandError.message : '';
    const actionPending = pending || checkingPreviousDefault;
    return useMemo(() => ({ status, lastStatus, lastStatusCheckedAt, pending: actionPending,
        checkingPreviousDownload: checkingPreviousDefault, error, toggle }),
    [status, lastStatus, lastStatusCheckedAt, actionPending, checkingPreviousDefault, error, toggle]);
};
