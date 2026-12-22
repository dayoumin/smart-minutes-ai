import React from 'react';
import {
    AlertTriangle,
    CheckCircle2,
    Download,
    Info,
    Link2,
    Loader2,
    RefreshCw,
    Settings,
    Upload,
    Square,
    XCircle,
} from 'lucide-react';
import { Button, ProgressBar, TooltipIconButton } from './components/common';
import { getSpeechModelDownloadControls, type SpeechModelDownload } from './modelDownload';
import { useUpdateControls } from './UpdateContext';
import { getWriterVisibleActions, isWriterSetupRow, type WriterStatusAction, type WriterStatusRow } from './writerStatusRow';

interface WriterActionRowProps {
    row: WriterStatusRow;
    statusRef: React.Ref<HTMLDivElement>;
    onAction: (action: WriterStatusAction) => void;
    installerUrl?: string;
    updateUrl?: string;
    /** The readiness re-check is running (its button spins instead of changing its label). */
    recheckingReadiness?: boolean;
    /** The saved analyses are being checked again (상태 확인 spins the same way). */
    refreshingAnalysisStatus?: boolean;
    speechModelLabel?: string;
    speechDownload?: Pick<SpeechModelDownload, 'status' | 'pending' | 'error'>;
    /** Start/resume appears last only after file selection and blocking issues are resolved. */
    children: React.ReactNode;
}

const StatusIcon: React.FC<{ row: WriterStatusRow }> = ({ row }) => {
    if (row.busy) return <Loader2 size={16} className="animate-spin motion-reduce:animate-none" />;
    if (row.tone === 'success') return <CheckCircle2 size={16} />;
    if (row.tone === 'warning') return <AlertTriangle size={16} />;
    if (row.tone === 'error') return <XCircle size={16} />;
    return <Info size={16} />;
};

const actionIcon = (action: WriterStatusAction, spinning: boolean, problem: boolean) => {
    if (problem) return <Settings size={15} className={spinning ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />;
    if (action.kind === 'probe' && action.label === '연결 허용') return <Link2 size={15} aria-hidden="true" />;
    switch (action.kind) {
        case 'download':
        case 'update':
        case 'speech-model':
        case 'models':
            return <Download size={15} aria-hidden="true" />;
        case 'pair':
        case 'open-code':
            return <Link2 size={15} aria-hidden="true" />;
        case 'device':
        case 'diarization':
        case 'troubleshoot':
            return <Settings size={15} aria-hidden="true" />;
        case 'choose-file':
            return <Upload size={15} aria-hidden="true" />;
        default:
            return <RefreshCw size={15} className={spinning ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />;
    }
};

// The new-meeting action row: one status line naming the first blocked step, the buttons that fix it,
// then 분석 시작 when available. The line is the only live region and stays mounted even when it has nothing to say
// (desktop app and development UI once ready). Details live at the recovery destination.
export const WriterActionRow: React.FC<WriterActionRowProps> = ({
    row,
    statusRef,
    onAction,
    installerUrl,
    updateUrl,
    recheckingReadiness = false,
    refreshingAnalysisStatus = false,
    speechDownload,
    speechModelLabel,
    children,
}) => {
    const { openGuide, firstInstallDownloadRequested } = useUpdateControls();
    const problem = !isWriterSetupRow(row);
    const speechSetup = row.actions.some(action => action.kind === 'speech-model');
    const modelStatus = speechSetup ? speechDownload?.status : null;
    const { active: speechDownloadActive, pending: speechDownloadPending, failed: speechDownloadFailed, label: speechActionLabel } =
        getSpeechModelDownloadControls(speechSetup ? speechDownload : undefined);
    const offerDownload = speechSetup && speechActionLabel === '모델 받기';
    const speechButtonText = offerDownload ? '음성 인식 모델' : speechActionLabel;
    const speechActionName = offerDownload ? (speechModelLabel ? `${speechModelLabel} 받기` : '받기') : speechActionLabel;
    const progress = modelStatus?.progress_percent;
    const paused = modelStatus?.status === 'cancelled';
    const percent = typeof progress === 'number' && Number.isFinite(progress) && progress >= 0
        ? Math.min(100, Math.round(progress * 10) / 10) : null;
    const hasProgress = percent !== null && percent > 0;
    const title = modelStatus?.status === 'cancelling' ? '중지 중' : speechDownloadActive ? '모델 받는 중'
        : paused ? (percent !== null ? `${percent}%에서 중지됨` : '모델 받기 중지됨')
            : speechDownloadFailed ? '모델 받기 실패' : row.title;
    const firstInstall = row.state === 'intro' && Boolean(installerUrl) && row.actions.some(action => action.kind === 'download');
    const installRequested = (firstInstall || row.offerFirstInstallHelp) && firstInstallDownloadRequested;
    const message = installRequested
        ? (row.actions.some(action => action.kind === 'probe' && action.label === '연결 허용')
            ? '브라우저 오른쪽 상단 다운로드에서 받은 설치 파일을 실행한 뒤 연결을 허용하세요.'
            : '브라우저 오른쪽 상단 다운로드에서 받은 설치 파일을 실행하세요.')
        : (speechSetup && speechDownload?.error) || (speechDownloadActive ? null
        : modelStatus?.status === 'failed' ? modelStatus.message?.trim() || '모델을 받지 못했어요. 다시 시도해 주세요.' : row.message);
    const hideIntroTitle = row.state === 'intro' && Boolean(installerUrl);
    const optionalUpdate = row.stage === 'ready' && row.state === 'update-available' && Boolean(updateUrl);
    return <div className={`writer-action-row${speechSetup ? ' writer-action-row-model-setup' : ''}`} data-stage={row.stage} data-state={row.state}
        data-offer-download={offerDownload || undefined} data-model-downloading={speechDownloadActive || undefined}>
        <div className="writer-issue-row">
            <div className={`writer-status-line writer-status-${row.busy ? 'busy' : speechDownloadFailed ? 'warning' : row.tone}${firstInstall && !message ? ' sr-only' : ''}`}>
                <div
                    ref={statusRef}
                    id="writer-local-engine-requirement"
                    className="writer-status"
                    role="status"
                    aria-atomic="true"
                    tabIndex={-1}
                >
                    {firstInstall && !message && <span className="sr-only">{title}</span>}
                    {title && !hideIntroTitle && !optionalUpdate && (
                        <>
                            {!offerDownload && <span className="writer-status-icon" aria-hidden="true">
                                {speechDownloadActive ? <Download size={16} className="text-primary" />
                                    : speechDownloadFailed ? <AlertTriangle size={16} className="text-[var(--status-warning-fg)]" />
                                        : <StatusIcon row={row} />}
                            </span>}
                            <strong className="writer-status-title">{title}
                                {speechDownloadActive && hasProgress && <span className="ml-2 tabular-nums text-primary">{percent}%</span>}
                            </strong>
                        </>
                    )}
                    {message && !optionalUpdate && (!problem || speechSetup || row.messageId) && <span id={row.messageId} className="writer-status-message">{message}</span>}
                </div>
                {row.offerFirstInstallHelp && installerUrl && (
                    <div className="col-start-2 row-start-3 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
                        {!installRequested && <span>아직 설치하지 않았나요?</span>}
                        <Button variant="ghost" className="writer-hint-action" onClick={() => openGuide('install')}>{installRequested ? '다시 받기' : '설치 안내'}</Button>
                    </div>
                )}
            </div>
            <div className="writer-status-actions">
                {!optionalUpdate && getWriterVisibleActions(row).map(action => {
                    const href = action.kind === 'download' ? installerUrl : action.kind === 'update' ? updateUrl : undefined;
                    if (href) {
                        return (
                            <Button
                                key={action.kind}
                                variant={firstInstall && action.kind === 'download' ? 'primary' : 'outline'}
                                className={firstInstall && action.kind === 'download' ? undefined : 'writer-hint-action'}
                                onClick={() => openGuide(action.kind === 'download' ? 'install' : 'update')}
                            >
                                {actionIcon(action, false, problem)}
                                {action.kind === 'download' ? (installRequested ? '다시 받기' : firstInstall ? action.label : '설치 안내') : '업데이트 안내'}
                            </Button>
                        );
                    }
                    if (action.kind === 'download' || action.kind === 'update') return null;
                    if (speechDownloadActive) return (
                        <TooltipIconButton key={action.kind} variant="ghost" className="settings-model-icon"
                            data-speech-model-action="" aria-label="음성 인식 모델 중지"
                            tooltip={speechDownloadPending ? '중지 중' : '받기 중지'}
                            tooltipSide="top"
                            icon={speechDownloadPending ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Square size={16} aria-hidden="true" />}
                            disabled={action.disabled} aria-disabled={speechDownloadPending || undefined}
                            onClick={() => { if (!speechDownloadPending) onAction(action); }} />
                    );
                    const rechecking = action.kind === 'recheck-readiness' && recheckingReadiness;
                    // A repeated 상태 확인 only queues one more check, so it spins without losing focus.
                    const spinning = rechecking || (action.kind === 'refresh-analysis-status' && refreshingAnalysisStatus);
                    const checkConnection = !firstInstall && action.kind === 'probe' && (row.state === 'intro' || row.state === 'unreachable');
                    return (
                        <Button
                            key={action.kind}
                            variant={speechSetup ? 'run' : checkConnection ? 'primary' : 'outline'}
                            className={speechSetup || checkConnection ? undefined : 'writer-hint-action'}
                            data-speech-model-action={speechSetup ? '' : undefined}
                            data-speech-model-attention={speechSetup && !speechDownloadActive && !speechDownloadPending && !speechDownloadFailed ? '' : undefined}
                            aria-label={speechSetup ? `음성 인식 모델 ${speechActionName}` : undefined}
                            onClick={() => onAction(action)}
                            disabled={action.disabled || rechecking}
                            aria-disabled={speechSetup && speechDownloadPending || undefined}
                        >
                            {actionIcon(action, spinning, problem && !speechSetup)}
                            {speechSetup ? speechButtonText : action.label}
                        </Button>
                    );
                })}
            </div>
        </div>
        {speechDownloadActive && <ProgressBar size="sm" value={percent ?? 0} indeterminate={!hasProgress} label="음성 인식 모델 받기 진행률" />}
        <div className="writer-action-buttons">
            {optionalUpdate && <TooltipIconButton
                icon={<RefreshCw size={16} aria-hidden="true" className="writer-update-icon" />}
                aria-label="새 업데이트 안내"
                tooltip="새 업데이트 안내"
                className="writer-update-available"
                onClick={() => openGuide('update')}
            />}
            {children}
        </div>
    </div>;
};
