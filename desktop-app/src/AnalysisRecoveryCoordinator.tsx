import React, { useEffect, useRef } from 'react';
import {
    AnalysisResumeDraft,
    AnalysisResumeDraftStatus,
    ANALYSIS_RESUME_DRAFTS_UPDATED_EVENT,
    canRetireMatchingResumeDraft,
    flushPendingAnalysisResumeDraftPersistence,
    getAnalysisResumeDraft,
    hasPendingAnalysisResumeDraftPersistence,
    listAnalysisResumeDrafts,
    listPendingAnalysisDraftCleanups,
    listPendingCancelledAnalysisCleanups,
    markAnalysisResumeDraftUnavailable,
    removeAnalysisResumeDraft,
    removePendingAnalysisDraftCleanup,
    removePendingCancelledAnalysisCleanup,
    upsertAnalysisResumeDraft,
} from './analysisResumeDrafts';
import { ANALYSIS_RECOVERY_SYNC_REQUESTED_EVENT, setAnalysisResumeSyncState } from './analysisResumeState';
import { ANALYSIS_JOB_CLAIMS_UPDATED_EVENT, isAnalysisJobClaimed, queueAnalysisJobMutation } from './analysisJobRuntime';
import { writeFrontendLog } from './apiBase';
import { localEngineClient } from './localEngineClient';
import { subscribeToModelStatusChanges } from './localEngineModelStatus';
import { flushPendingMeetingOutputCleanups, listPendingMeetingOutputCleanups } from './meetingDeletion';
import { listMeetingDeletionIntents, readMeetingDeletionIntent } from './meetingDeletionIntents';
import {
    AnalyzeResult,
    deleteMeetingRecordForJob,
    DraftStatusPayload,
    meetingRecordFromSavedAnalysis,
    updateMeetingAnalysisStatus,
    upsertMeetingRecord,
} from './analysisMeetingPersistence';

const ANALYSIS_MODE = import.meta.env.VITE_ANALYSIS_MODE ?? 'real';
const ACTIVE_SYNC_INTERVAL_MS = 10_000;
const isRecoveryBlocked = (jobId: string): boolean => (
    isAnalysisJobClaimed(jobId) || Boolean(readMeetingDeletionIntent(jobId))
);
const canRecheckDraft = (draft: AnalysisResumeDraft): boolean => (
    draft.status === 'unavailable' && draft.resumeUnavailableReason === 'not-candidate'
    && (draft.sttModel === 'cohere-transcribe-2.0-nano' || draft.sttModel === 'cohere-transcribe-2.0')
);
const canSyncDraft = (draft: AnalysisResumeDraft): boolean => (
    draft.status !== 'completed'
    && (draft.status !== 'unavailable' || canRecheckDraft(draft))
);

const dispatchMeetingsUpdated = (id: string): void => {
    window.dispatchEvent(new CustomEvent('meetings:updated', {
        detail: { id, openHistory: false },
    }));
};

export const AnalysisRecoveryCoordinator: React.FC = () => {
    const syncInFlightRef = useRef(false);
    const syncQueuedRef = useRef(false);
    const mountedRef = useRef(true);
    const ownDraftWriteDepthRef = useRef(0);
    const outputCleanupInFlightRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        // A sync's own draft writes dispatch the same update event as outside changes. Re-syncing on
        // them would retry a failed import at once instead of on the next interval.
        const writeOwnDrafts = <T,>(write: () => T): T => {
            ownDraftWriteDepthRef.current += 1;
            try {
                return write();
            } finally {
                ownDraftWriteDepthRef.current -= 1;
            }
        };
        const currentDraftForReply = (observed: AnalysisResumeDraft): AnalysisResumeDraft | null => {
            if (isRecoveryBlocked(observed.jobId)) return null;
            const latest = getAnalysisResumeDraft(observed.jobId);
            if (!latest || !canSyncDraft(latest)) return null;
            // Another tab can resume the job while this tab waits for an earlier engine response.
            if (JSON.stringify(latest) !== JSON.stringify(observed)) {
                syncQueuedRef.current = true;
                return null;
            }
            return latest;
        };
        const syncRecovery = async (): Promise<void> => {
            if (syncInFlightRef.current) {
                syncQueuedRef.current = true;
                return;
            }

            syncInFlightRef.current = true;
            setAnalysisResumeSyncState('syncing', { error: null });

            try {
                // While storage still refuses the last draft write, the in-memory list already lacks a
                // removed draft, so its cleanup would look finished and be dropped while storage keeps it.
                const draftsPersisted = writeOwnDrafts(flushPendingAnalysisResumeDraftPersistence);
                let localDrafts = listAnalysisResumeDrafts();
                if (ANALYSIS_MODE !== 'real') {
                    setAnalysisResumeSyncState('ready', {
                        error: null,
                        successfulAt: new Date().toISOString(),
                    });
                    return;
                }

                // Retry both sides of a confirmed deletion without delaying the rest of recovery.
                if (!outputCleanupInFlightRef.current) {
                    outputCleanupInFlightRef.current = true;
                    void flushPendingMeetingOutputCleanups()
                        .catch(error => writeFrontendLog(`pending meeting output cleanup error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`))
                        .finally(() => { outputCleanupInFlightRef.current = false; });
                }

                const pendingCancelledJobIds = new Set(listPendingCancelledAnalysisCleanups());
                const pendingJobIds = [...new Set([
                    ...listPendingAnalysisDraftCleanups(),
                    ...pendingCancelledJobIds,
                ])];
                const unclaimedPendingJobIds = pendingJobIds.filter(jobId => !isRecoveryBlocked(jobId));
                const unclaimedDrafts = localDrafts.filter(draft => !isRecoveryBlocked(draft.jobId));

                if (unclaimedPendingJobIds.length === 0 && unclaimedDrafts.length === 0) {
                    setAnalysisResumeSyncState('ready', {
                        error: null,
                        successfulAt: new Date().toISOString(),
                    });
                    return;
                }

                for (const jobId of draftsPersisted ? unclaimedPendingJobIds : []) {
                    try {
                        await queueAnalysisJobMutation(jobId, async () => {
                            if (isRecoveryBlocked(jobId)) return;
                            const response = await localEngineClient.request(`/api/analyze/drafts/${encodeURIComponent(jobId)}`, {
                                method: 'DELETE',
                            });
                            if (!response.ok && response.status !== 404) return;

                            if (pendingCancelledJobIds.has(jobId)) {
                                await deleteMeetingRecordForJob(jobId);
                                if (!writeOwnDrafts(() => removeAnalysisResumeDraft(jobId))) return;
                                dispatchMeetingsUpdated(jobId);
                            }
                            if (!writeOwnDrafts(() => removePendingAnalysisDraftCleanup(jobId))) return;
                            writeOwnDrafts(() => removePendingCancelledAnalysisCleanup(jobId));
                        });
                    } catch (error) {
                        await writeFrontendLog(`pending analysis cleanup error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
                    }
                }

                localDrafts = listAnalysisResumeDrafts().filter(draft => (
                    canSyncDraft(draft) && !isRecoveryBlocked(draft.jobId)
                ));
                if (localDrafts.length > 0) {
                    const requestedDrafts = new Map(localDrafts.map(draft => [draft.jobId, draft]));
                    const recheckModels = new Set(localDrafts.filter(canRecheckDraft).map(draft => draft.sttModel));
                    const response = await localEngineClient.request('/api/analyze/draft-statuses', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            job_ids: localDrafts.map(draft => draft.jobId),
                            ...(recheckModels.has('cohere-transcribe-2.0-nano') ? { check_nano_resume: true } : {}),
                            ...(recheckModels.has('cohere-transcribe-2.0') ? { check_full_stt_resume: true } : {}),
                        }),
                    });
                    if (!response.ok) {
                        throw new Error(`이어서 할 분석의 상태를 확인하지 못했습니다 (${response.status})`);
                    }

                    const payload = await response.json() as DraftStatusPayload;
                    const remoteDrafts = payload.drafts || [];
                    const remoteDraftByJobId = new Map(remoteDrafts.map(remote => [remote.job_id, remote]));
                    const now = new Date().toISOString();

                    for (const draft of localDrafts) {
                        const currentDraft = currentDraftForReply(draft);
                        if (!currentDraft) continue;

                        const remote = remoteDraftByJobId.get(draft.jobId);
                        if (currentDraft.status === 'unavailable' && remote?.status !== 'completed') {
                            const compatible = currentDraft.sttModel === 'cohere-transcribe-2.0'
                                ? remote?.full_stt_resume_compatible : remote?.nano_resume_compatible;
                            if (compatible !== true || remote?.status === 'cancelled') continue;
                        }
                        // A resumed upload may still expose the previous run's terminal checkpoint.
                        if (remote?.active === true && remote.status !== 'active') continue;
                        if (!remote || remote.status === 'missing') {
                            writeOwnDrafts(() => markAnalysisResumeDraftUnavailable(draft.jobId, 'no-checkpoint', {
                                errorMessage: '재사용 가능한 체크포인트를 찾지 못했습니다.',
                                updatedAt: now,
                            }));
                            continue;
                        }

                        const remoteTranscriptReady = Boolean(
                            remote.last_progress?.transcript_ready
                            || remote.last_progress?.transcriptReady
                            || currentDraft.transcriptReady,
                        );
                        const remoteExplicitCancellation = remote.status === 'cancelled'
                            && currentDraft.status !== 'cancelled'
                            && currentDraft.status !== 'stopped';

                        if (remoteExplicitCancellation) {
                            try {
                                await queueAnalysisJobMutation(draft.jobId, async () => {
                                    if (!currentDraftForReply(currentDraft)) return;
                                    await deleteMeetingRecordForJob(draft.jobId);
                                    dispatchMeetingsUpdated(draft.jobId);
                                });
                            } catch (error) {
                                await writeFrontendLog(`cancelled meeting recovery cleanup error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
                            }
                        }

                        let completedResultImported = remote.status !== 'completed';
                        if (!remoteExplicitCancellation && (remote.status === 'completed' || remoteTranscriptReady)) {
                            try {
                                const savedResultResponse = await localEngineClient.request(
                                    `/api/analyze/${encodeURIComponent(draft.jobId)}/recoverable-result`,
                                );
                                if (!savedResultResponse.ok) {
                                    throw new Error(`saved result unavailable: ${savedResultResponse.status}`);
                                }
                                const savedResult = await savedResultResponse.json() as AnalyzeResult;
                                const recoveryDraft: AnalysisResumeDraft = {
                                    ...currentDraft,
                                    status: remote.status === 'failed'
                                        ? 'failed'
                                        : remote.status === 'stopped'
                                            ? 'stopped'
                                            : remote.status === 'cancelled'
                                                ? 'cancelled'
                                                : currentDraft.status,
                                };
                                const savedMeetingId = await queueAnalysisJobMutation(draft.jobId, async () => {
                                    if (!currentDraftForReply(currentDraft)) return null;
                                    return upsertMeetingRecord(meetingRecordFromSavedAnalysis(savedResult, recoveryDraft));
                                });
                                if (savedMeetingId) {
                                    dispatchMeetingsUpdated(savedMeetingId);
                                    if (remote.status === 'completed') completedResultImported = true;
                                }
                            } catch (error) {
                                await writeFrontendLog(`analysis recovery import error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
                                if (!currentDraftForReply(currentDraft)) continue;
                                if (remote.status === 'completed') {
                                    const recoveryStateSaved = writeOwnDrafts(() => upsertAnalysisResumeDraft({
                                        ...currentDraft,
                                        stage: 'recovering-result',
                                        lastMessage: '완료된 분석 결과를 다시 가져오고 있습니다.',
                                        errorMessage: '완료된 결과를 아직 가져오지 못했습니다. 잠시 후 다시 확인합니다.',
                                        resumeEligible: false,
                                    }));
                                    if (!recoveryStateSaved) {
                                        await writeFrontendLog('analysis recovery state persistence deferred until storage is available');
                                    }
                                    continue;
                                }
                                if (remote.status === 'failed' || remote.status === 'stopped') {
                                    await queueAnalysisJobMutation(
                                        draft.jobId,
                                        async () => {
                                            if (!currentDraftForReply(currentDraft)) return;
                                            await updateMeetingAnalysisStatus(
                                                draft.jobId,
                                                remote.status === 'failed' ? 'diarization_failed' : 'diarization_stopped',
                                            );
                                        },
                                    );
                                }
                            }
                        }

                        if (!currentDraftForReply(currentDraft)) continue;
                        if (remote.status === 'completed') {
                            if (!completedResultImported) continue;
                            const completedCandidates = listAnalysisResumeDrafts()
                                .filter(candidate => {
                                    if (candidate.jobId === draft.jobId) return true;
                                    if (candidate.status === 'unavailable') return false;
                                    const siblingRemote = remoteDraftByJobId.get(candidate.jobId);
                                    const siblingRequested = requestedDrafts.get(candidate.jobId);
                                    return canRetireMatchingResumeDraft(candidate, currentDraft, currentDraft.sttHotwords, currentDraft.sttModel)
                                        && siblingRemote !== undefined && siblingRemote.status !== 'active' && siblingRemote.active !== true
                                        && siblingRequested !== undefined && currentDraftForReply(siblingRequested) !== null;
                                });
                            let completedStateSaved = true;
                            completedCandidates.forEach(candidate => {
                                completedStateSaved = writeOwnDrafts(() => markAnalysisResumeDraftUnavailable(candidate.jobId, 'completed', {
                                    status: 'completed',
                                    errorMessage: '분석이 완료되어 이어할 필요가 없습니다. 결과는 회의 기록에서 확인하세요.',
                                    updatedAt: now,
                                })) && completedStateSaved;
                            });
                            if (!completedStateSaved) {
                                await writeFrontendLog('completed analysis recovery state persistence deferred until storage is available');
                            }
                            continue;
                        }

                        const keepLocalCancellation = (remote.status === 'active' || remote.status === 'cancelled')
                            && (currentDraft.status === 'cancelled' || currentDraft.status === 'stopped');
                        const nextStatus: AnalysisResumeDraftStatus = keepLocalCancellation
                            ? currentDraft.status
                            : remote.status === 'cancelled'
                                ? 'cancelled'
                                : remote.status === 'active'
                                    ? 'active'
                                    : remote.status === 'stopped'
                                        ? 'stopped'
                                        : 'failed';
                        const resumeEligible = Boolean(remote.resume_supported) && Number(remote.completed_chunk_count || 0) > 0;
                        if (currentDraft.status === 'unavailable' && !resumeEligible && nextStatus !== 'active') continue;
                        const nextDraft: AnalysisResumeDraft = {
                            ...currentDraft,
                            status: nextStatus,
                            updatedAt: remote.updated_at || currentDraft.updatedAt,
                            stage: remote.stage || currentDraft.stage,
                            lastMessage: remote.last_progress?.message || currentDraft.lastMessage,
                            lastProgress: typeof remote.last_progress?.progress === 'number'
                                ? remote.last_progress.progress
                                : currentDraft.lastProgress,
                            lastEtaSeconds: remote.last_progress
                                ? Object.prototype.hasOwnProperty.call(remote.last_progress, 'eta_seconds')
                                    ? (typeof remote.last_progress.eta_seconds === 'number' ? remote.last_progress.eta_seconds : null)
                                    : Object.prototype.hasOwnProperty.call(remote.last_progress, 'etaSeconds')
                                        ? (typeof remote.last_progress.etaSeconds === 'number' ? remote.last_progress.etaSeconds : null)
                                        : null
                                : currentDraft.lastEtaSeconds,
                            transcriptReady: Boolean(remoteTranscriptReady),
                            errorMessage: remote.last_error || (resumeEligible ? undefined : currentDraft.errorMessage),
                            resumeEligible,
                            resumeUnavailableReason: resumeEligible ? undefined : currentDraft.resumeUnavailableReason,
                            completedChunkCount: Number(remote.completed_chunk_count || 0),
                        };
                        if (
                            nextDraft.status !== currentDraft.status
                            || nextDraft.updatedAt !== currentDraft.updatedAt
                            || nextDraft.stage !== currentDraft.stage
                            || nextDraft.lastMessage !== currentDraft.lastMessage
                            || nextDraft.lastProgress !== currentDraft.lastProgress
                            || nextDraft.lastEtaSeconds !== currentDraft.lastEtaSeconds
                            || nextDraft.transcriptReady !== currentDraft.transcriptReady
                            || nextDraft.errorMessage !== currentDraft.errorMessage
                            || nextDraft.resumeEligible !== currentDraft.resumeEligible
                            || nextDraft.completedChunkCount !== currentDraft.completedChunkCount
                        ) {
                            writeOwnDrafts(() => upsertAnalysisResumeDraft(nextDraft));
                        }
                    }
                }

                if (mountedRef.current) {
                    setAnalysisResumeSyncState('ready', {
                        error: null,
                        successfulAt: new Date().toISOString(),
                    });
                }
            } catch (error) {
                if (mountedRef.current) {
                    setAnalysisResumeSyncState('error', {
                        error: error instanceof Error ? error.message : '이어서 할 분석의 상태를 확인하지 못했습니다.',
                    });
                }
            } finally {
                syncInFlightRef.current = false;
                if (syncQueuedRef.current && mountedRef.current) {
                    syncQueuedRef.current = false;
                    window.setTimeout(() => void syncRecovery(), 0);
                }
            }
        };
        void syncRecovery();
        const handleSync = () => void syncRecovery();
        const handleDraftsUpdated = () => {
            if (ownDraftWriteDepthRef.current === 0) void syncRecovery();
        };
        const unsubscribeFromModelStatus = subscribeToModelStatusChanges(() => {
            if (listAnalysisResumeDrafts().some(canRecheckDraft)) void syncRecovery();
        });
        const intervalId = window.setInterval(() => {
            if (
                listAnalysisResumeDrafts().some(draft => draft.status === 'active')
                || listAnalysisResumeDrafts().some(draft => draft.stage === 'recovering-result')
                || hasPendingAnalysisResumeDraftPersistence()
                || listPendingAnalysisDraftCleanups().length > 0
                || listPendingCancelledAnalysisCleanups().length > 0
                || listPendingMeetingOutputCleanups().length > 0
                || listMeetingDeletionIntents().length > 0
            ) {
                void syncRecovery();
            }
        }, ACTIVE_SYNC_INTERVAL_MS);
        window.addEventListener('focus', handleSync);
        window.addEventListener(ANALYSIS_RESUME_DRAFTS_UPDATED_EVENT, handleDraftsUpdated);
        window.addEventListener(ANALYSIS_RECOVERY_SYNC_REQUESTED_EVENT, handleSync);
        window.addEventListener(ANALYSIS_JOB_CLAIMS_UPDATED_EVENT, handleSync);
        return () => {
            mountedRef.current = false;
            window.clearInterval(intervalId);
            unsubscribeFromModelStatus();
            window.removeEventListener('focus', handleSync);
            window.removeEventListener(ANALYSIS_RESUME_DRAFTS_UPDATED_EVENT, handleDraftsUpdated);
            window.removeEventListener(ANALYSIS_RECOVERY_SYNC_REQUESTED_EVENT, handleSync);
            window.removeEventListener(ANALYSIS_JOB_CLAIMS_UPDATED_EVENT, handleSync);
        };
    }, []);

    return null;
};
