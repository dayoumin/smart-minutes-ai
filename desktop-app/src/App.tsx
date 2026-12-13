import React, { useEffect, useRef, useState } from 'react';
import { Layout } from './Layout';
import { MeetingWriter } from './MeetingWriter';
import type { AnalysisMeetingView } from './MeetingWriter';
import { MeetingHistory } from './MeetingHistory';
import type { MeetingDetailOpenRequest, MeetingDetailTab } from './MeetingHistory';
import { Settings } from './Settings';
import { UpdateProvider } from './UpdateProvider';
import type { SettingsSection, SettingsTab } from './Settings';
import { AsrBenchmark } from './AsrBenchmark';
import { addMeeting, getAllMeetings, MeetingRecord, MeetingSegment } from './meetingRepository';
import { isTauriRuntime, setTauriCloseGuardActive } from './apiBase';
import { localEngineClient } from './localEngineClient';
import { createModelAvailabilityObserver } from './localEngineModelStatus';
import { AppView, getInitialAppView, type LeaveGuard } from './appView';
import { AnalysisRecoveryCoordinator } from './AnalysisRecoveryCoordinator';
import { RecentMeetingsPanel } from './RecentMeetingsPanel';
import { MeetingArchive } from './MeetingArchive';
import { useAnalysisResumeSnapshot } from './analysisResumeState';

interface AnalysisStatus {
    active: boolean;
    progress: number;
    message: string;
    rawMessage?: string;
    startedAt?: number | null;
    stalled?: boolean;
    transcriptReady?: boolean;
    etaSeconds?: number | null;
    completionVisible?: boolean;
}

interface BenchmarkScore {
    hangul_ratio?: number;
}

interface BenchmarkResult {
    seconds?: number;
    score?: BenchmarkScore;
    segments?: Array<Record<string, unknown>>;
    display_segments?: Array<Record<string, unknown>>;
    aligned_segments?: Array<Record<string, unknown>>;
}

interface BenchmarkPayload extends BenchmarkResult {
    fast_seconds?: number;
    fast_score?: BenchmarkScore;
    fast_segments?: number;
    speakers?: unknown[];
    aligned_segments?: Array<Record<string, unknown>>;
    faster_whisper?: BenchmarkResult;
    samples?: Array<{ results?: BenchmarkResult[] }>;
}

const formatSegmentTime = (seconds: number): string => {
    const total = Math.max(0, Math.round(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const remain = total % 60;
    return [hours, minutes, remain].map(value => String(value).padStart(2, '0')).join(':');
};

const toMeetingSegments = (segments: Array<Record<string, unknown>> = []): MeetingSegment[] => segments.map(segment => ({
    start: formatSegmentTime(Number(segment.start ?? 0)),
    end: formatSegmentTime(Number(segment.end ?? 0)),
    speaker: String(segment.speaker_name || segment.speaker || '참석자'),
    text: String(segment.text || ''),
    timingApproximate: Boolean(segment.timing_approximate),
    speakerNeedsReview: Boolean(segment.speakerNeedsReview ?? segment.speaker_needs_review),
    speakerSplitCoverageGap: Boolean(segment.speakerSplitCoverageGap ?? segment.speaker_split_coverage_gap),
    speakerSplitCoverageOverlap: Boolean(segment.speakerSplitCoverageOverlap ?? segment.speaker_split_coverage_overlap),
    shortSpeakerOverlap: Boolean(segment.shortSpeakerOverlap ?? segment.short_speaker_overlap),
    mixedSpeakerSplit: Boolean(segment.mixedSpeakerSplit ?? segment.mixed_speaker_split),
}));

const fetchBenchmarkPayload = async (id: string): Promise<BenchmarkPayload> => {
    const response = await localEngineClient.request(`/api/dev/asr-benchmarks/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Failed to load benchmark: ${id}`);
    const data = await response.json();
    return data.payload;
};

const firstBenchmarkResult = (payload: BenchmarkPayload): BenchmarkResult => (
    payload?.samples?.[0]?.results?.[0] ?? payload
);

const benchmarkSegments = (result: BenchmarkResult): MeetingSegment[] => (
    toMeetingSegments(result.display_segments || result.segments || [])
);

const buildComparisonSummary = (label: string, model: string, seconds: number, hangulRatio?: number, segmentCount?: number, speakerCount?: number): string => (
    `${label} ${model} 테스트 결과입니다. 처리 시간은 ${seconds.toFixed(2)}초, 한글 비율은 ${hangulRatio !== undefined ? `${(hangulRatio * 100).toFixed(1)}%` : '확인 필요'}, ` +
    `대화 구간은 ${segmentCount ?? 0}개, 참석자 수는 ${speakerCount ?? 0}명으로 확인했습니다.`
);

const seedAsrComparisonMeetings = async (): Promise<string | null> => {
    if (!import.meta.env.DEV) return null;

    const existing = await getAllMeetings();
    const existingIds = new Set(existing.map(record => record.id));
    const test4FastAlign = await fetchBenchmarkPayload('asr_benchmark/faster_whisper_test4_90s_speaker_alignment_compare.json');

    const records: MeetingRecord[] = [
        {
            id: 'asr-compare-test4-faster-whisper',
            title: 'ASR 비교 test(4) - faster-whisper',
            date: '2026-05-07 22:30',
            participants: 'faster-whisper-large-v3, pyannote',
            sourceFile: 'test (4).mp4',
            summary: buildComparisonSummary(
                'test (4) 90초',
                'faster-whisper',
                Number(test4FastAlign.fast_seconds ?? 0),
                Number(test4FastAlign.fast_score?.hangul_ratio ?? 0),
                Number(test4FastAlign.fast_segments ?? 0),
                Array.isArray(test4FastAlign.speakers) ? test4FastAlign.speakers.length : 0,
            ),
            topics: ['faster-whisper 전사 품질', '발화 경계', '참석자 정렬'],
            actions: ['다른 실제 대화 샘플에서 반복 확인'],
            decisions: ['test (4)에서는 faster-whisper가 더 빠르고 발화 경계가 자연스러움'],
            needsCheck: ['긴 파일에서 처리 시간과 반복 문장 여부 확인'],
            segments: toMeetingSegments(test4FastAlign.aligned_segments),
            generationStatus: { topicSections: 'not_started', speakerContextSummaries: 'not_started' },
        },
    ];

    for (const record of records) {
        await addMeeting(existingIds.has(record.id) ? { ...existing.find(item => item.id === record.id), ...record } : record);
    }
    window.dispatchEvent(new CustomEvent('meetings:updated', { detail: { id: 'asr-compare-test4-faster-whisper', openHistory: true } }));
    return 'asr-compare-test4-faster-whisper';
};

const seedHermesComparisonMeetings = async (): Promise<string | null> => {
    if (!import.meta.env.DEV) return null;

    const existing = await getAllMeetings();
    const existingIds = new Set(existing.map(record => record.id));
    const fasterPayload = await fetchBenchmarkPayload('asr_benchmark/hermes_faster_whisper_90s_compare.json');
    const faster = firstBenchmarkResult(fasterPayload);

    const records: MeetingRecord[] = [
        {
            id: 'asr-compare-hermes-faster-whisper',
            title: 'ASR 비교 Hermes 90초 - faster-whisper',
            date: '2026-05-07 23:05',
            participants: 'faster-whisper-large-v3',
            sourceFile: '[Hermes Agent] 기억하고 진화하는 AI 헤르메스 에이전트.mp4',
            summary: `Hermes 파일 앞 90초 faster-whisper 테스트 결과입니다. 처리 시간은 ${Number(faster.seconds ?? 0).toFixed(2)}초, 한글 비율은 ${(Number(faster.score?.hangul_ratio ?? 0) * 100).toFixed(1)}%, 대화 구간은 ${(faster.segments || []).length}개입니다.`,
            topics: ['전사 품질', '처리 속도', '발화 경계'],
            actions: ['긴 구간에서도 반복 문장 여부 확인'],
            decisions: ['Hermes 90초 구간에서도 faster-whisper가 훨씬 빠름'],
            needsCheck: ['일부 고유명사와 제품명 오인식 확인'],
            segments: benchmarkSegments(faster),
            generationStatus: { topicSections: 'not_started', speakerContextSummaries: 'not_started' },
        },
    ];

    for (const record of records) {
        await addMeeting(existingIds.has(record.id) ? { ...existing.find(item => item.id === record.id), ...record } : record);
    }
    window.dispatchEvent(new CustomEvent('meetings:updated', { detail: { id: 'asr-compare-hermes-faster-whisper', openHistory: true } }));
    return 'asr-compare-hermes-faster-whisper';
};

export const App: React.FC = () => {
    const [activeTab, setActiveTab] = useState<AppView>(getInitialAppView);
    const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null);
    const [meetingDetailOpenRequest, setMeetingDetailOpenRequest] = useState<MeetingDetailOpenRequest | null>(null);
    const [resumeDraftSelectionRequest, setResumeDraftSelectionRequest] = useState<{ jobId: string; requestId: number } | null>(null);
    const [writerSessionKey, setWriterSessionKey] = useState(0);
    const [closeGuardActive, setCloseGuardActive] = useState(false);
    const closeGuardSourcesRef = useRef(new Map<string, boolean>());
    const [searchOpen, setSearchOpen] = useState(() =>
        import.meta.env.DEV && new URLSearchParams(window.location.search).get('view') === 'archive');
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    const [modelAvailability] = useState(createModelAvailabilityObserver);
    const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('general');
    const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSection | undefined>(undefined);
    const leaveGuardRef = React.useRef<LeaveGuard>(() => true);
    const writerLeaveGuardRef = React.useRef<LeaveGuard>(() => true);
    const writerSurfaceRef = useRef<HTMLDivElement>(null);
    const meetingSurfaceRef = useRef<HTMLDivElement>(null);
    const [analysisMeetingView, setAnalysisMeetingView] = useState<AnalysisMeetingView | null>(null);
    const [analysisStatusTarget, setAnalysisStatusTarget] = useState<HTMLDivElement | null>(null);
    const [analysisToastTarget, setAnalysisToastTarget] = useState<HTMLDivElement | null>(null);
    useEffect(() => {
        if (activeTab === 'minutes' && analysisMeetingView?.meeting.analysisStatus === 'completed') {
            setSelectedMeetingId(analysisMeetingView.meeting.id);
        }
    }, [activeTab, analysisMeetingView]);
    const [analysisStatus, setAnalysisStatus] = useState<AnalysisStatus>({
        active: false,
        progress: 0,
        message: '',
    });
    const [backendTaskActive, setBackendTaskActive] = useState(false);
    const recoverySnapshot = useAnalysisResumeSnapshot();
    const pendingCancelledCleanupActive = recoverySnapshot.pendingCancelledCleanupJobIds.length > 0;
    const remoteDraftActive = recoverySnapshot.drafts.some(draft => draft.status === 'active');
    const remoteAnalysisActive = remoteDraftActive || pendingCancelledCleanupActive;
    const analysisStartBlocked = pendingCancelledCleanupActive
        || (remoteDraftActive && !analysisStatus.active);
    const newMeetingBlockedReason = pendingCancelledCleanupActive
        ? '취소한 분석을 정리하고 있습니다. 정리가 끝나면 새 회의록을 만들 수 있습니다.'
        : '다른 실행에서 진행 중인 분석이 끝난 뒤 새 회의록을 만들 수 있습니다.';
    const backendTaskSourcesRef = useRef(new Map<string, boolean>());
    const showAsrBenchmark = import.meta.env.VITE_ENABLE_ASR_BENCHMARK === 'true';
    // Guards may ask in an app dialog, so leaving is decided asynchronously; callers navigate only after it resolves.
    const canLeaveCurrentMeeting = React.useCallback(async () => {
        if (activeTab === 'minutes') {
            if (analysisMeetingView && !(await leaveGuardRef.current())) return false;
            return writerLeaveGuardRef.current();
        }
        if (activeTab === 'history') return leaveGuardRef.current();
        return true;
    }, [activeTab, analysisMeetingView]);

    const handleCreateMeeting = async () => {
        if (!(await canLeaveCurrentMeeting())) return;
        if (analysisStartBlocked) return;
        setMeetingDetailOpenRequest(null);
        setSelectedMeetingId(null);
        setResumeDraftSelectionRequest(null);
        if (!analysisStatus.active) setWriterSessionKey(current => current + 1);
        setActiveTab('minutes');
    };
    const handleSelectResumeDraft = async (jobId: string) => {
        if (!(await canLeaveCurrentMeeting())) return;
        const selectedDraft = recoverySnapshot.drafts.find(draft => draft.jobId === jobId);
        if (analysisStartBlocked && selectedDraft?.status !== 'active') return;
        setMeetingDetailOpenRequest(null);
        setSelectedMeetingId(null);
        setActiveTab('minutes');
        setResumeDraftSelectionRequest({ jobId, requestId: Date.now() });
    };
    const handleDeleteMeeting = (id: string, fallbackId: string | null) => {
        setMeetingDetailOpenRequest(null);
        setSelectedMeetingId(current => current === id ? fallbackId : current);
        if (activeTab === 'minutes' && analysisMeetingView?.meeting.id === id && !analysisMeetingView.running) {
            setAnalysisMeetingView(null);
            setWriterSessionKey(current => current + 1);
            setActiveTab(fallbackId ? 'history' : 'minutes');
        }
    };
    // 회의록 정리 deletes many at once; an open meeting among them leaves for the new-record page.
    const handleMeetingsDeleted = (ids: string[]) => {
        if (selectedMeetingId && ids.includes(selectedMeetingId)) {
            setMeetingDetailOpenRequest(null);
            setSelectedMeetingId(null);
            if (activeTab === 'history') setActiveTab('minutes');
        }
        if (analysisMeetingView && ids.includes(analysisMeetingView.meeting.id) && !analysisMeetingView.running) {
            setAnalysisMeetingView(null);
            setWriterSessionKey(current => current + 1);
        }
    };
    const openSettings = (tab: SettingsTab = 'general', section?: SettingsSection) => {
        setSettingsInitialTab(tab);
        setSettingsInitialSection(section);
        setIsSettingsOpen(true);
    };

    useEffect(() => {
        const handleCloseGuardState = (event: Event) => {
            const detail = (event as CustomEvent<{ source?: string; active?: boolean }>).detail;
            const source = detail?.source || 'global';
            closeGuardSourcesRef.current.set(source, Boolean(detail?.active));
            setCloseGuardActive([...closeGuardSourcesRef.current.values()].some(Boolean));
        };

        window.addEventListener('close-guard:state', handleCloseGuardState);
        return () => window.removeEventListener('close-guard:state', handleCloseGuardState);
    }, []);

    useEffect(() => {
        if (!isTauriRuntime()) return;
        void setTauriCloseGuardActive(closeGuardActive);
        return () => {
            void setTauriCloseGuardActive(false);
        };
    }, [closeGuardActive]);

    useEffect(() => {
        if (!closeGuardActive) return;
        if (isTauriRuntime()) return;

        const handleBeforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = '';
        };

        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => window.removeEventListener('beforeunload', handleBeforeUnload);
    }, [closeGuardActive]);

    useEffect(() => {
        const handleAnalysisStatus = (event: Event) => {
            const detail = (event as CustomEvent<AnalysisStatus>).detail;
            if (!detail) return;
            setAnalysisStatus({
                active: detail.active,
                progress: Math.min(100, Math.max(0, detail.progress || 0)),
                message: detail.message || '',
                rawMessage: detail.rawMessage || detail.message || '',
                startedAt: detail.startedAt || null,
                stalled: Boolean(detail.stalled),
                transcriptReady: Boolean(detail.transcriptReady),
                etaSeconds: typeof detail.etaSeconds === 'number' ? detail.etaSeconds : null,
                completionVisible: Boolean(detail.completionVisible),
            });
        };

        window.addEventListener('analysis:status', handleAnalysisStatus);
        return () => window.removeEventListener('analysis:status', handleAnalysisStatus);
    }, []);

    useEffect(() => {
        const handleBackendTaskState = (event: Event) => {
            const detail = (event as CustomEvent<{ source?: string; active?: boolean }>).detail;
            const source = detail?.source || 'global';
            backendTaskSourcesRef.current.set(source, Boolean(detail?.active));
            setBackendTaskActive([...backendTaskSourcesRef.current.values()].some(Boolean));
        };

        window.addEventListener('backend-task:state', handleBackendTaskState);
        return () => window.removeEventListener('backend-task:state', handleBackendTaskState);
    }, []);

    useEffect(() => {
        const handleMeetingsUpdated = async (event: Event) => {
            const detail = (event as CustomEvent<{ id?: string; openHistory?: boolean; detailTab?: MeetingDetailTab; focusHeading?: boolean }>).detail;
            if (!detail?.id || !detail.openHistory) return;
            const changesWorkSurface = activeTab !== 'history' || detail.id !== selectedMeetingId;
            if (changesWorkSurface) {
                const canOpenMeeting = await canLeaveCurrentMeeting();
                if (!canOpenMeeting) return;
            }
            setMeetingDetailOpenRequest({
                meetingId: detail.id,
                detailTab: detail.detailTab ?? 'script',
                focusHeading: detail.focusHeading,
            });
            setSelectedMeetingId(detail.id);
            setActiveTab('history');
        };

        window.addEventListener('meetings:updated', handleMeetingsUpdated);
        return () => window.removeEventListener('meetings:updated', handleMeetingsUpdated);
    }, [activeTab, canLeaveCurrentMeeting, selectedMeetingId]);

    useEffect(() => {
        if (!showAsrBenchmark) return;
        let cancelled = false;
        let completed = false;

        const runSeed = async () => {
            if (completed) return;
            try {
                const id = await Promise.all([
                    seedAsrComparisonMeetings(),
                    seedHermesComparisonMeetings(),
                ]);
                const selectedId = id[1] || id[0];
                if (cancelled || !selectedId) return;
                completed = true;
                setSelectedMeetingId(selectedId);
                setActiveTab('history');
            } catch (error) {
                console.warn('Failed to seed ASR comparison meetings', error);
            }
        };

        void runSeed();
        const retryTimer = window.setInterval(() => void runSeed(), 5000);
        return () => {
            cancelled = true;
            window.clearInterval(retryTimer);
        };
    }, [showAsrBenchmark]);

    const handleTabChange = async (tab: AppView) => {
        if (tab === activeTab) return;
        if (!(await canLeaveCurrentMeeting())) return;
        if (tab === 'history') {
            setMeetingDetailOpenRequest(null);
        }
        setActiveTab(tab);
    };

    return (
        <UpdateProvider
            busy={analysisStatus.active || remoteAnalysisActive || backendTaskActive}
            isBusy={() => analysisStatus.active || remoteAnalysisActive || backendTaskActive
                || [...backendTaskSourcesRef.current.values()].some(Boolean)}
            onOpenSummaryModelSettings={startDownload => openSettings('general', startDownload ? 'summary-model-download' : 'summary-model')}
        >
            <AnalysisRecoveryCoordinator />
            <Layout
                activeTab={activeTab}
                selectedMeetingId={selectedMeetingId}
                onTabChange={handleTabChange}
                onOpenSettings={() => openSettings('general')}
                onOpenArchive={() => setSearchOpen(true)}
                searchOpen={searchOpen}
                onOpenStart={() => {
                    // A finished analysis notice is stale once the user has moved on; the logo starts a fresh record.
                    if (analysisStatus.completionVisible && !analysisStatus.active && !analysisStartBlocked) {
                        handleCreateMeeting();
                        return;
                    }
                    handleTabChange('minutes');
                }}
                onOpenAnalysis={async () => {
                    if (!(await canLeaveCurrentMeeting())) return;
                    setActiveTab('minutes');
                    window.requestAnimationFrame(() => {
                        const surface = analysisMeetingView ? meetingSurfaceRef.current : writerSurfaceRef.current;
                        surface?.querySelector<HTMLElement>('.meeting-detail-title, .writer-header .page-title')?.focus();
                    });
                }}
                newMeetingBlocked={analysisStartBlocked}
                newMeetingBlockedReason={newMeetingBlockedReason}
                resumeSelectionBlocked={analysisStartBlocked}
                onCreateMeeting={handleCreateMeeting}
                onDeleteMeeting={handleDeleteMeeting}
                onSelectResumeDraft={handleSelectResumeDraft}
                analysisStatus={analysisStatus}
                showAsrBenchmark={showAsrBenchmark}
                onSelectMeeting={async (id) => {
                    if (activeTab === 'history' && id === selectedMeetingId) return;
                    if (!(await canLeaveCurrentMeeting())) return;
                    setMeetingDetailOpenRequest(null);
                    setSelectedMeetingId(id);
                    setActiveTab('history');
                }}
            >
                <div ref={writerSurfaceRef} className={activeTab === 'minutes' && !analysisMeetingView ? 'contents' : 'hidden'}>
                    <MeetingWriter
                        onModelStatusRead={modelAvailability.seed}
                        key={writerSessionKey}
                        onAnalysisViewChange={setAnalysisMeetingView}
                        analysisStatusTarget={activeTab === 'minutes' ? analysisStatusTarget : null}
                        analysisToastTarget={activeTab === 'minutes' ? analysisToastTarget : null}
                        onOpenSettings={() => openSettings('general', 'speech-model')}
                        analysisStartBlocked={analysisStartBlocked}
                        analysisStartBlockedReason={newMeetingBlockedReason}
                        resumeDraftSelectionRequest={resumeDraftSelectionRequest}
                        onOpenTroubleshooting={() => openSettings('general', 'troubleshooting')}
                        onOpenAnalysisSettings={section => openSettings('general', section)}
                        onRegisterLeaveGuard={(guard) => {
                            writerLeaveGuardRef.current = guard ?? (() => true);
                        }}
                        idleCompanion={activeTab === 'minutes' && (
                            <RecentMeetingsPanel
                                onResumeDraft={handleSelectResumeDraft}
                                newMeetingBlocked={analysisStartBlocked}
                            />
                        )}
                    />
                </div>
                <div ref={meetingSurfaceRef} className={activeTab === 'history' || activeTab === 'minutes' && analysisMeetingView ? 'contents' : 'hidden'}>
                    <MeetingHistory
                        selectedMeetingId={activeTab === 'minutes' && analysisMeetingView ? analysisMeetingView.meeting.id : selectedMeetingId}
                        analysisMeeting={activeTab === 'minutes' ? analysisMeetingView?.meeting : null}
                        analysisRunning={activeTab === 'minutes' && Boolean(analysisMeetingView?.running)}
                        analysisFailed={activeTab === 'minutes' && Boolean(analysisMeetingView?.failed)}
                        analysisStatusRef={activeTab === 'minutes' && analysisMeetingView ? setAnalysisStatusTarget : undefined}
                        analysisToastRef={activeTab === 'minutes' && analysisMeetingView ? setAnalysisToastTarget : undefined}
                        surfaceHidden={!(activeTab === 'history' || activeTab === 'minutes' && Boolean(analysisMeetingView))}
                        detailOpenRequest={activeTab === 'history' ? meetingDetailOpenRequest : null}
                        onOpenSettings={() => openSettings('general', 'summary-model')}
                        onOpenDiarizationSettings={() => openSettings('general', 'diarization')}
                        onCreateMeeting={handleCreateMeeting}
                        newMeetingBlocked={analysisStartBlocked}
                        newMeetingBlockedReason={newMeetingBlockedReason}
                        onSelectMeetingId={setSelectedMeetingId}
                        onRegisterLeaveGuard={(guard) => {
                            leaveGuardRef.current = guard ?? (() => true);
                        }}
                    />
                </div>
                {showAsrBenchmark && (
                    <div className={activeTab === 'asr-benchmark' ? 'contents' : 'hidden'}>
                        <AsrBenchmark />
                    </div>
                )}
            </Layout>
            {searchOpen && (
                <MeetingArchive
                    onClose={() => setSearchOpen(false)}
                    onMeetingsDeleted={handleMeetingsDeleted}
                    beforeDelete={ids => selectedMeetingId && ids.includes(selectedMeetingId) ? canLeaveCurrentMeeting() : true}
                    onOpenMeeting={async id => {
                        if (!(await canLeaveCurrentMeeting())) return;
                        setSearchOpen(false);
                        setMeetingDetailOpenRequest({ meetingId: id, detailTab: 'script', focusHeading: true });
                        setSelectedMeetingId(id);
                        setActiveTab('history');
                    }}
                />
            )}
            {isSettingsOpen && (
                <Settings
                    onClose={() => setIsSettingsOpen(false)}
                    onModelStatusRead={modelAvailability.observe}
                    initialSummaryOptions={modelAvailability.summaryOptions()}
                    onEngineRestarted={modelAvailability.engineRestarted}
                    initialTab={settingsInitialTab}
                    initialSection={settingsInitialSection}
                    analysisActive={analysisStatus.active || remoteAnalysisActive || backendTaskActive}
                />
            )}
        </UpdateProvider>
    );
};

export default App;
