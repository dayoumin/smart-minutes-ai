import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { readApiErrorInfo } from './apiError';
import type { DiarizationStepProgress } from './diarizationProgress';
import { localEngineClient } from './localEngineClient';
import { requestMeetingOutputMutation } from './meetingOutputMutation';
import type { MeetingRecord } from './meetingRepository';

export type DiarizationStopAction = 'cancel' | 'defer';

interface DiarizationProgress {
    attempt_id?: string;
    started_at?: string;
    updated_at?: string;
    active?: boolean;
    progress?: number;
    status?: string;
    message?: string;
    action?: DiarizationStopAction;
    eta_seconds?: number | null;
    etaSeconds?: number | null;
    diarization_step_progress?: DiarizationStepProgress | null;
}

interface DiarizationStopResponse extends DiarizationProgress {
    accepted?: boolean;
}

export interface DiarizationAttempt {
    readonly id?: string;
    readonly startedAt: number;
}

interface TrackedAttempt {
    attempt: DiarizationAttempt;
    progress: DiarizationProgress;
    observedActive: boolean;
    pendingStop?: DiarizationStopAction;
}

interface LocalRequest {
    attempt: DiarizationAttempt;
    jobId: string;
    controller: AbortController;
}

type TerminalStatus = 'completed' | 'failed' | 'deferred' | 'cancelled' | 'stopped';

interface DiarizationGenerationOptions {
    selectedJobId?: string;
    onFailure: (jobId: string, message?: string) => void;
    onTerminalStatus: (jobId: string, status: TerminalStatus, isCurrent: () => boolean) => Promise<void>;
}

export class DiarizationRequestError extends Error {
    constructor(message: string, readonly detail?: string, readonly isCurrent?: () => boolean) {
        super(message);
    }
}

const terminalStatuses = new Set<string>(['completed', 'failed', 'deferred', 'cancelled', 'stopped']);
const isTerminal = (status?: string): status is TerminalStatus => Boolean(status && terminalStatuses.has(status));

export const parseDiarizationTimestamp = (value?: string): number | null => {
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
};

const readResponse = async <T,>(response: Response, fallback: string): Promise<T> => {
    if (response.ok) return await response.json() as T;
    const { message, detail } = await readApiErrorInfo(response, fallback);
    throw new DiarizationRequestError(message, detail);
};

const stopMessage = (action: DiarizationStopAction): string => (
    action === 'defer'
        ? '참석자 구분을 중지하고 있습니다. 원본 음성이 남아 있으면 이 회의록에서 다시 실행할 수 있습니다.'
        : '참석자 구분 실행을 취소하고 있습니다. 나중에 다시 실행할 수 있습니다.'
);

export function useDiarizationGeneration({ selectedJobId, onFailure, onTerminalStatus }: DiarizationGenerationOptions) {
    const [entries, setEntries] = useState(() => new Map<string, TrackedAttempt>());
    const entriesRef = useRef(entries);
    const requestRef = useRef<LocalRequest | null>(null);
    const readsRef = useRef(new Map<string, { attempt?: DiarizationAttempt; controller: AbortController }>());
    const [now, setNow] = useState(Date.now);
    const [reattach, setReattach] = useState<{ jobId: string } | null>(null);

    const publish = (jobId: string, entry?: TrackedAttempt) => {
        const next = new Map(entriesRef.current);
        if (entry) next.set(jobId, entry);
        else next.delete(jobId);
        entriesRef.current = next;
        setEntries(next);
    };

    const readProgress = useEffectEvent(async (jobId: string) => {
        const attempt = entriesRef.current.get(jobId)?.attempt;
        const existing = readsRef.current.get(jobId);
        if (existing && existing.attempt === attempt) return;
        existing?.controller.abort();
        const read = { attempt, controller: new AbortController() };
        readsRef.current.set(jobId, read);
        try {
            const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}/generation-progress/diarization`, {
                signal: read.controller.signal,
            });
            if (!response.ok) return;
            const progress = await response.json() as DiarizationProgress;
            const current = entriesRef.current.get(jobId);
            if (read.controller.signal.aborted || current?.attempt !== attempt) return;

            const local = requestRef.current?.attempt === attempt && requestRef.current?.jobId === jobId;
            const beganAt = parseDiarizationTimestamp(progress.started_at);
            const previousServerStart = parseDiarizationTimestamp(current?.progress.started_at);
            const previousUpdate = parseDiarizationTimestamp(current?.progress.updated_at);
            const nextUpdate = parseDiarizationTimestamp(progress.updated_at);
            const differentAttempt = Boolean(progress.attempt_id && progress.attempt_id !== attempt?.id);
            const legacyRestartReusingStart = !progress.attempt_id && progress.active && !current?.progress.active
                && isTerminal(current?.progress.status) && previousUpdate !== null && nextUpdate !== null && nextUpdate > previousUpdate;
            const newerLegacyAttempt = !progress.attempt_id && (
                legacyRestartReusingStart || (beganAt !== null && previousServerStart !== null && beganAt > previousServerStart)
            );
            if (local && (differentAttempt || (!progress.attempt_id && !current?.observedActive && !progress.active))) return;
            if (previousServerStart !== null && beganAt !== null && beganAt < previousServerStart) return;

            const replacesAttempt = !attempt || (!local && (differentAttempt || newerLegacyAttempt));
            if (!progress.active && !isTerminal(progress.status)) {
                if (current && !local && !current.pendingStop) publish(jobId);
                return;
            }
            if (!replacesAttempt && current) {
                if (previousUpdate !== null && nextUpdate !== null && nextUpdate < previousUpdate) return;
                if (!current.progress.active && progress.active) return;
                if (current.progress.status === 'stopping' && progress.active && progress.status !== 'stopping') return;
            }

            const owner = !attempt || replacesAttempt
                ? { id: progress.attempt_id, startedAt: (legacyRestartReusingStart ? nextUpdate : beganAt) ?? Date.now() }
                : attempt;
            const entry: TrackedAttempt = {
                attempt: owner,
                observedActive: Boolean(progress.active || (!replacesAttempt && current?.observedActive)),
                pendingStop: replacesAttempt ? undefined : current?.pendingStop,
                progress: progress.status === 'stopping' && !replacesAttempt
                    ? { ...progress, action: progress.action ?? current?.progress.action }
                    : progress,
            };
            const firstFailure = progress.status === 'failed' && current?.progress.active && !replacesAttempt && !local;
            publish(jobId, entry);
            if (firstFailure) onFailure(jobId, progress.message);
            if (isTerminal(progress.status)) {
                await onTerminalStatus(jobId, progress.status, () => {
                    const latest = entriesRef.current.get(jobId);
                    return latest?.attempt === owner && !latest.progress.active && latest.progress.status === progress.status;
                });
            }
        } catch {
            // Keep the last progress while the local engine cannot be reached.
        } finally {
            if (readsRef.current.get(jobId) === read) readsRef.current.delete(jobId);
        }
    });

    const hasActiveAttempt = [...entries.values()].some(entry => entry.progress.active || entry.pendingStop);
    useEffect(() => {
        if (selectedJobId) void readProgress(selectedJobId);
    }, [selectedJobId]);

    useEffect(() => {
        if (reattach) void readProgress(reattach.jobId);
    }, [reattach]);

    useEffect(() => {
        if (!hasActiveAttempt) return;
        const tick = () => {
            setNow(Date.now());
            for (const [jobId, entry] of entriesRef.current) {
                if (entry.progress.active || entry.pendingStop) void readProgress(jobId);
            }
        };
        tick();
        const timer = window.setInterval(tick, 1500);
        return () => window.clearInterval(timer);
    }, [hasActiveAttempt]);

    useEffect(() => {
        const reads = readsRef.current;
        return () => {
            for (const read of reads.values()) read.controller.abort();
            reads.clear();
        };
    }, []);

    const start = async <T,>(meeting: MeetingRecord): Promise<{ data: T; elapsedMs: number; isCurrent: () => boolean } | null> => {
        const jobId = meeting.jobId;
        if (!jobId || requestRef.current || entriesRef.current.get(jobId)?.progress.active || entriesRef.current.get(jobId)?.pendingStop) return null;
        const attempt = { id: crypto.randomUUID(), startedAt: Date.now() };
        const isCurrent = () => entriesRef.current.get(jobId)?.attempt === attempt;
        const request = { attempt, jobId, controller: new AbortController() };
        requestRef.current = request;
        setNow(attempt.startedAt);
        publish(jobId, {
            attempt, observedActive: false,
            progress: { active: true, progress: 0, status: 'processing', message: '참석자 구분 준비 중' },
        });
        try {
            const response = await requestMeetingOutputMutation(
                meeting.id, jobId, 'generate-diarization', { ...meeting, attempt_id: attempt.id }, request.controller.signal,
            );
            const data = await readResponse<T>(response, '참석자 구분을 실행하지 못했습니다.');
            const current = entriesRef.current.get(jobId);
            if (current?.attempt !== attempt || request.controller.signal.aborted) return null;
            publish(jobId, {
                ...current, progress: { ...current.progress, active: false, progress: 100, status: 'completed', message: '참석자 구분 완료' },
            });
            return { data, elapsedMs: Math.max(0, Date.now() - attempt.startedAt), isCurrent };
        } catch (error) {
            const current = entriesRef.current.get(jobId);
            if (current?.attempt !== attempt || request.controller.signal.aborted) return null;
            const detail = error instanceof DiarizationRequestError ? error.detail : undefined;
            if (detail === 'diarization_cancelled' || detail === 'diarization_deferred') return null;
            if (detail === 'diarization generation is already running') {
                publish(jobId);
                setReattach({ jobId });
                return null;
            }
            publish(jobId, {
                ...current,
                progress: { ...current.progress, active: false, status: 'failed', message: error instanceof Error ? error.message : undefined },
            });
            if (error instanceof DiarizationRequestError) throw new DiarizationRequestError(error.message, detail, isCurrent);
            throw error;
        } finally {
            if (requestRef.current === request) requestRef.current = null;
        }
    };

    const stop = async (jobId: string, attempt: DiarizationAttempt, action: DiarizationStopAction): Promise<(DiarizationStopResponse & { isCurrent: () => boolean }) | null> => {
        const entry = entriesRef.current.get(jobId);
        if (entry?.attempt !== attempt || !entry.progress.active || entry.pendingStop) return null;
        const isCurrent = () => entriesRef.current.get(jobId)?.attempt === attempt;
        const request = requestRef.current?.attempt === attempt ? requestRef.current : null;
        publish(jobId, { ...entry, pendingStop: action });
        try {
            const attemptId = entry.progress.attempt_id ?? (request && !entry.observedActive ? attempt.id : undefined);
            const response = await localEngineClient.request(`/api/outputs/${encodeURIComponent(jobId)}/generation-stop/diarization`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, attempt_id: attemptId }),
            });
            const data = await readResponse<DiarizationStopResponse>(response, '참석자 구분을 중지하지 못했습니다.');
            const current = entriesRef.current.get(jobId);
            if (current?.attempt !== attempt || (data.attempt_id && attemptId && data.attempt_id !== attemptId)) return null;
            if (data.accepted === false) return { ...data, isCurrent };
            request?.controller.abort();
            const acceptedAction = data.action ?? action;
            const message = data.message || stopMessage(acceptedAction);
            if (current.progress.active) {
                publish(jobId, {
                    ...current,
                    progress: { ...current.progress, ...data, action: acceptedAction, message },
                });
            }
            return { ...data, action: acceptedAction, message, isCurrent };
        } catch (error) {
            if (!isCurrent() || (error instanceof DiarizationRequestError && error.detail === 'diarization_attempt_changed')) return null;
            throw error;
        } finally {
            const current = entriesRef.current.get(jobId);
            if (current?.attempt === attempt && current.pendingStop) publish(jobId, { ...current, pendingStop: undefined });
        }
    };

    const selected = selectedJobId ? entries.get(selectedJobId) : undefined;
    return {
        start, stop, hasActiveAttempt,
        attempt: selected?.attempt,
        progress: selected?.progress,
        stoppingAction: selected?.pendingStop,
        elapsedMs: selected ? Math.max(0, now - selected.attempt.startedAt) : 0,
        now,
    };
}
