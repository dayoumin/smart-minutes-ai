import React, { useEffect, useRef, useState } from 'react';
import { Layout } from './Layout';
import { MeetingWriter } from './MeetingWriter';
import type { AnalysisMeetingView } from './MeetingWriter';
import { MeetingHistory } from './MeetingHistory';
import type { MeetingDetailOpenRequest, MeetingDetailTab } from './MeetingHistory';
import { Settings } from './Settings';
import { UpdateProvider } from './UpdateProvider';
import type { SettingsSection, SettingsTab } from './Settings';
import { isTauriRuntime, setTauriCloseGuardActive } from './apiBase';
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
        >
            <AnalysisRecoveryCoordinator />
            <Layout
                activeTab={activeTab}
                selectedMeetingId={selectedMeetingId}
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
