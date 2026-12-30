import React from 'react';
import { ArrowLeft, BookOpen, KeyRound, Play, Plug, RefreshCw, Settings, Unplug } from 'lucide-react';
import { Button, TooltipIconButton } from './components/common';
import { LOCAL_ENGINE_NAME, withJosa } from './brand';
import { LocalEngineCodeDialog } from './LocalEngineCodeDialog';
import { useLocalEngineConnectionControls } from './useLocalEngineConnectionControls';
import { useUpdateControls } from './UpdateContext';

/** Recovery lives in Settings; first-use browser permission still follows an explicit click. */
interface LocalEngineConnectionHelpProps {
    onReturnToWriter?: () => void;
    preparationReady: boolean;
    remainingIssue?: { title: string; description: string; actionLabel: string; onAction: () => void };
    requiresReinstall?: boolean;
    loadError?: string;
    onRetrySettings: () => void;
    checkingSettings: boolean;
}

export const LocalEngineConnectionHelp: React.FC<LocalEngineConnectionHelpProps> = ({ onReturnToWriter, preparationReady, remainingIssue, requiresReinstall = false, loadError, onRetrySettings, checkingSettings }) => {
    const controls = useLocalEngineConnectionControls({ connectionRequested: true, recoveryPage: true });
    const { openGuide } = useUpdateControls();
    const { view, installerUrl, updateUrl } = controls;
    const updateNeeded = view.scene === 'update-required' || view.primaryAction === 'update';
    const repairRequired = view.analysisReady && requiresReinstall;
    const loadFailed = view.analysisReady && Boolean(loadError) && !repairRequired;
    const downloadUrl = repairRequired ? installerUrl ?? updateUrl : updateNeeded ? updateUrl : installerUrl;
    const distributionNeeded = (!view.analysisReady || repairRequired)
        && (view.scene !== 'browser-blocked' || view.secondaryAction === 'download');
    const disconnected = view.scene === 'unreachable';
    const retryLabel = loadFailed ? '설정 다시 불러오기' : '연결 다시 확인';
    const retrying = loadFailed ? checkingSettings : view.busy;
    return <>
        <div className="settings-list" data-no-engine-resume="">
            <div className="settings-row">
                {disconnected && <Unplug size={18} className="shrink-0 text-[var(--status-error-fg)]" aria-hidden="true" />}
                <span className="settings-row-copy">
                    <span className="settings-row-title">{disconnected ? '연결 안 됨' : repairRequired ? '필수 모델 파일 복구' : loadFailed ? '설정을 확인하지 못했습니다' : view.analysisReady ? remainingIssue?.title || (preparationReady ? '연결이 확인되었습니다' : '분석 준비 확인 중') : view.title}</span>
                    <span className="settings-row-description">
                        {disconnected ? view.message || `시작 메뉴에서 ‘${LOCAL_ENGINE_NAME}’을 실행하고, 권한을 물으면 허용하세요.` : repairRequired ? `${withJosa(LOCAL_ENGINE_NAME, '을/를')} 다시 설치해 주세요.` : loadFailed ? loadError : view.analysisReady ? remainingIssue?.description || (preparationReady ? '작성 화면에서 계속할 수 있습니다.' : '연결은 확인됐습니다. 분석에 필요한 상태를 확인하고 있습니다.') : view.help || view.message}
                    </span>
                </span>
                {repairRequired ? null : view.offerManualLaunch && view.primaryAction === 'download'
                    ? <Button data-no-engine-resume="" variant="ghost" onClick={() => void controls.runAction('launch')}><Play size={15} aria-hidden="true" />연결 프로그램 실행</Button>
                    : loadFailed || (!view.analysisReady && (view.primaryAction === 'probe' || view.primaryAction === 'download'))
                    ? <TooltipIconButton data-no-engine-resume="" aria-label={retryLabel} tooltip={retryLabel} className="h-8 w-8 shrink-0"
                        icon={<RefreshCw size={16} aria-hidden="true" className={retrying ? 'animate-spin' : undefined} />}
                        onClick={loadFailed ? onRetrySettings : () => void controls.runAction('probe')}
                        disabled={retrying || (!loadFailed && view.primaryDisabled)} />
                    : view.analysisReady
                    ? remainingIssue
                        ? <Button variant="ghost" onClick={remainingIssue.onAction}><Settings size={15} aria-hidden="true" />{remainingIssue.actionLabel}</Button>
                        : preparationReady ? <Button variant="ghost" disabled={!onReturnToWriter} onClick={onReturnToWriter}><ArrowLeft size={15} aria-hidden="true" />작성 화면으로 돌아가기</Button> : null
                    : view.primaryAction && !['download', 'update'].includes(view.primaryAction)
                        ? <Button data-no-engine-resume="" variant="ghost" disabled={view.primaryDisabled || view.busy}
                            onClick={() => { if (view.primaryAction) void controls.runAction(view.primaryAction); }}>
                            {view.primaryAction === 'launch' ? <Play size={15} aria-hidden="true" />
                                : view.primaryAction === 'open-code' ? <KeyRound size={15} aria-hidden="true" />
                                : <Plug size={15} aria-hidden="true" />}
                            {view.primaryLabel}
                        </Button>
                        : null}
            </div>
            {distributionNeeded && downloadUrl && <div className="settings-row">
                    <span className="settings-row-copy">
                        <span className="settings-row-title">{repairRequired ? '연결 프로그램 다시 설치' : updateNeeded ? '업데이트' : '연결 프로그램 설치'}</span>
                    </span>
                    <Button data-no-engine-resume="" variant="ghost" onClick={() => openGuide(updateNeeded && !repairRequired ? 'update' : 'install')}>
                        <BookOpen size={15} aria-hidden="true" />
                        {updateNeeded && !repairRequired ? '업데이트 안내' : '설치 안내'}
                    </Button>
                </div>}
        </div>
        {controls.codeDialogOpen && <LocalEngineCodeDialog onClose={controls.closeCodeDialog} />}
    </>;
};
