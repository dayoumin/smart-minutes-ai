import { useRef } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { WriterActionRow } from '../src/WriterActionRow';
import { UpdateContext, useUpdateControls, type UpdateControls } from '../src/UpdateContext';
import { Button } from '../src/components/common';
import { createInitialLocalEngineConnection } from '../src/localEngineConnection';
import { getLocalEngineConnectionView, type LocalEngineConnectionViewModel } from '../src/localEngineConnectionView';
import { selectWriterStatusRow, type WriterStatusAction } from '../src/writerStatusRow';
import type { ModelDownloadStatus } from '../src/modelDownload';
import { LOCAL_ENGINE_NAME } from '../src/brand';

interface WriterActionPreviewProps {
    speechModelInstalled: boolean;
    nanoResumeUnsupported?: boolean;
    missingRequired?: string[];
    onAction: (action: WriterStatusAction) => void;
    connection?: LocalEngineConnectionViewModel;
    installerUrl?: string;
    updateUrl?: string;
    speechStatus?: ModelDownloadStatus;
    summaryProgramBytes?: number;
}

function WriterActionPreview({ speechModelInstalled, nanoResumeUnsupported, missingRequired, onAction, connection, installerUrl, updateUrl, speechStatus, summaryProgramBytes }: WriterActionPreviewProps) {
    const statusRef = useRef<HTMLDivElement>(null);
    const row = selectWriterStatusRow({
        connection: connection ?? null,
        readinessState: speechModelInstalled ? 'ready' : 'missing-models',
        readinessMessage: '',
        missingModels: speechModelInstalled ? [] : [{ key: 'stt_faster_whisper', label: '음성 인식', downloadable: true }],
        canOpenModelSettings: true,
        canOpenAnalysisSettings: true,
        canOpenTroubleshooting: true,
        desktopApp: false,
        diarizationDuringAnalysis: false,
        gpuUnavailable: false,
        installerAvailable: Boolean(installerUrl),
        input: { missingRequired, resumeUnavailable: nanoResumeUnsupported ? 'nano-unsupported' : undefined },
    });
    return <div className="writer-upload-main max-w-xl"><div className={row.stage === 'connection' ? 'writer-connection' : undefined}>
        <WriterActionRow row={row} statusRef={statusRef} onAction={onAction} installerUrl={installerUrl} installerBytes={installerUrl ? 505_000_000 : undefined} updateUrl={updateUrl}
            speechModelLabel="Whisper" summaryProgramBytes={summaryProgramBytes}
            speechDownload={speechStatus ? { status: speechStatus, error: '', pending: false } : undefined}>
            {row.state === 'ready' && <Button variant="run" className="writer-start-button">분석 시작</Button>}
        </WriterActionRow>
    </div></div>;
}

const meta = {
    title: 'Writer/음성 인식 준비',
    component: WriterActionPreview,
    args: { onAction: fn() },
} satisfies Meta<typeof WriterActionPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Missing: Story = {
    name: '0개 설치 · 모델 받기 필요',
    args: {
        speechModelInstalled: false,
        speechStatus: { key: 'stt_faster_whisper', active: false, status: 'idle', message: '', expected_bytes: 3_090_839_274 },
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('음성 인식 모델 받기')).toBeVisible();
        await expect(canvas.getByText('음성을 텍스트로 바꿉니다. 약 3.1GB')).toBeVisible();
        await expect(canvas.queryByRole('button', { name: '분석 시작' })).not.toBeInTheDocument();
        const download = canvas.getByRole('button', { name: 'Whisper 음성 인식 모델 받기' });
        await expect(download).toHaveTextContent(/^모델 받기$/);
        await expect(download).toHaveClass('btn-primary');
        await userEvent.click(download);
        await expect(args.onAction).toHaveBeenCalledWith({ kind: 'speech-model', label: '음성 인식 모델 받기' });
    },
};

export const MissingWithSummaryProgram: Story = {
    name: '0개 설치 · 요약 프로그램도 받기',
    args: { ...Missing.args, summaryProgramBytes: 1_600_000_000 },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('요약 프로그램까지 약 4.7GB를 받습니다.')).toBeVisible();
        await expect(canvas.getByRole('button', { name: 'Whisper 음성 인식 모델 받기' })).toHaveTextContent(/^모델 받기$/);
    },
};

export const Ready: Story = {
    name: '준비됨 · 추가 안내 없음',
    args: { speechModelInstalled: true },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '분석 시작' })).toHaveClass('btn-run');
        await expect(canvas.queryByRole('button', { name: /음성 인식 모델 .*받기/ })).not.toBeInTheDocument();
    },
};

export const UnsupportedNanoResume: Story = {
    name: 'Nano가 필요한 기록의 이어하기',
    args: { speechModelInstalled: true, nanoResumeUnsupported: true },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('이 기록은 Nano로만 이어갈 수 있습니다', { exact: true })).toBeVisible();
        await expect(canvas.getByText('새 분석에서 모델을 바꿀 수 있습니다.', { exact: true })).toBeVisible();
        await expect(canvas.queryByRole('button', { name: /음성 인식 모델 .*받기/ })).not.toBeInTheDocument();
    },
};

export const Downloading: Story = {
    name: '모델 받는 중 · 진행률과 중지',
    args: {
        speechModelInstalled: false,
        speechStatus: { key: 'stt_faster_whisper', active: true, status: 'running', message: '', progress_percent: 42 },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('progressbar', { name: '음성 인식 모델 받기 진행률' })).toHaveAttribute('aria-valuenow', '42');
        await expect(canvas.getByText('42%')).toBeVisible();
        const stop = canvas.getByRole('button', { name: '음성 인식 모델 중지' });
        await expect(stop.querySelector('.lucide-square')).toBeVisible();
        await expect(stop).toHaveStyle({ borderWidth: '0px' });
    },
};

export const DownloadStarting: Story = {
    name: '모델 받는 중 · 진행률 확인 전',
    args: {
        speechModelInstalled: false,
        speechStatus: { key: 'stt_cohere_nano', active: true, status: 'running', message: '', progress_percent: 0 },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
        await expect(canvas.getByRole('button', { name: '음성 인식 모델 중지' })).toBeVisible();
    },
};

export const DownloadPaused: Story = {
    name: '받기 중지됨 · 이어받기',
    args: {
        speechModelInstalled: false,
        speechStatus: { key: 'stt_faster_whisper', active: false, status: 'cancelled', message: '', progress_percent: 42, can_resume: true },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('42%에서 중지됨')).toBeVisible();
        await expect(canvas.getByRole('button', { name: '음성 인식 모델 이어받기' })).toBeVisible();
    },
};

export const DownloadFailed: Story = {
    name: '저장 공간 부족 · 다시 받기',
    args: {
        speechModelInstalled: false,
        speechStatus: { key: 'stt_faster_whisper', active: false, status: 'failed', message: '저장 공간이 부족합니다. 공간을 확보한 뒤 다시 받아 주세요.' },
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('모델 받기 실패', { exact: true })).toBeVisible();
        await expect(canvas.getByText(args.speechStatus!.message, { exact: true })).toBeVisible();
        await userEvent.click(canvas.getByRole('button', { name: '음성 인식 모델 다시 받기' }));
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'speech-model' }));
    },
};

export const RequiredFields: Story = {
    name: '필수 입력 누락',
    args: { speechModelInstalled: true, missingRequired: ['회의 제목', '회의 목적'] },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('회의 제목, 회의 목적을 입력하세요', { exact: true })).toBeVisible();
    },
};

const offlineEngine = { ...createInitialLocalEngineConnection('web-local-engine'), transport: 'unreachable' as const };

export const Install: Story = {
    name: '첫 접속 · 연결 프로그램 받기',
    args: {
        speechModelInstalled: true,
        installerUrl: 'https://example.test/setup.exe',
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '연결 프로그램 받기' })).toBeVisible();
        await expect(canvas.getByRole('status')).toHaveTextContent('처음 한 번만 설치합니다. 약 505MB');
        await expect(canvas.getAllByRole('button')[0]).toHaveAccessibleName('연결 프로그램 받기');
        await expect(canvas.queryByRole('button', { name: '이미 설치했어요' })).not.toBeInTheDocument();
        await expect(canvas.getAllByRole('button')).toHaveLength(1);
    },
};

export const Reconnect: Story = {
    name: '이전에 연결한 브라우저 · 프로그램 실행 안내',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: false, pairingPhase: 'idle',
            rememberedBrowser: true, installerAvailable: true,
        }),
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText(/시작 메뉴/)).toBeVisible();
        await expect(canvas.queryByRole('button', { name: '연결 프로그램 받기' })).not.toBeInTheDocument();
        await userEvent.click(canvas.getByRole('button', { name: '다시 확인' }));
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'probe' }));
    },
};

export const FirstVisitLaunch: Story = {
    name: '첫 방문 · 설치 또는 기존 프로그램 실행',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: false, pairingPhase: 'idle',
            installerAvailable: true, launchAvailable: true,
        }),
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '연결 프로그램 받기' })).toHaveClass('btn-primary');
        await userEvent.click(canvas.getByRole('button', { name: '이미 설치했다면 실행' }));
        await expect(args.onAction).toHaveBeenCalledWith({ kind: 'launch', label: '이미 설치했다면 실행' });
    },
};

export const EngineLaunching: Story = {
    name: '재방문 · 연결 프로그램 실행 중',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: false, pairingPhase: 'idle',
            rememberedBrowser: true, installerAvailable: true, launchAvailable: true, launchState: 'launching',
        }),
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('연결 프로그램 실행 중');
        await expect(canvas.queryByRole('button', { name: '연결 프로그램 받기' })).not.toBeInTheDocument();
    },
};

export const EngineLaunchUnconfirmed: Story = {
    name: '실행 미확인 · 다시 실행 또는 받기',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: true, pairingPhase: 'idle',
            rememberedBrowser: true, installerAvailable: true, launchAvailable: true, launchState: 'unconfirmed',
        }),
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        const launch = canvas.getByRole('button', { name: '연결 프로그램 실행' });
        await expect(launch).toHaveClass('btn-primary');
        await expect(canvas.getByRole('button', { name: '다시 받기' })).not.toHaveClass('btn-primary');
        await userEvent.click(launch);
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'launch' }));
    },
};

export const RetryConnection: Story = {
    name: '연결 실패 · 작성 화면에서 다시 확인',
    args: {
        speechModelInstalled: true,
        installerUrl: 'https://example.test/setup.exe',
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: true, pairingPhase: 'idle', rememberedBrowser: true, installerAvailable: true,
        }),
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('연결 프로그램을 실행하세요');
        await expect(canvas.queryByRole('button', { name: '연결 문제 해결' })).not.toBeInTheDocument();
        await expect(canvas.getByRole('button', { name: '다시 받기' })).not.toHaveClass('btn-primary');
        await userEvent.click(canvas.getByRole('button', { name: '다시 확인' }));
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'probe' }));
    },
};

export const FirstCheckNoResponse: Story = {
    name: '첫 연결 확인 후 미응답 · 설치 선택 유지',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: true, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '연결 프로그램 받기' })).toBeVisible();
        await expect(canvas.queryByRole('button', { name: '이미 설치했어요' })).not.toBeInTheDocument();
        await expect(canvas.getByText('처음 한 번만 설치합니다. 약 505MB')).toBeVisible();
    },
};

export const PermissionNeeded: Story = {
    name: '첫 방문 · 권한이 정해지지 않아도 버튼 하나',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, blockedBy: 'permission-prompt' },
            connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('처음 한 번만 설치합니다. 약 505MB');
        await expect(canvas.getAllByRole('button')).toHaveLength(1);
        await expect(canvas.getByRole('button', { name: '연결 프로그램 받기' })).toHaveClass('btn-primary');
    },
};

function InstallState({ value, children }: { value: Partial<UpdateControls>; children: React.ReactNode }) {
    return <UpdateContext.Provider value={{ ...useUpdateControls(), ...value }}>{children}</UpdateContext.Provider>;
}

export const AskingWhileRunning: Story = {
    name: '버튼을 누른 뒤 · 권한 창 대기',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, blockedBy: 'permission-pending' },
            connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    decorators: [Story => <InstallState value={{ firstInstallChecking: true }}><Story /></InstallState>],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('브라우저가 물으면 ‘허용’');
        await expect(canvas.getByRole('button', { name: '연결 확인 중' })).toHaveAttribute('aria-disabled', 'true');
    },
};

export const PromptOverlooked: Story = {
    name: '권한 창을 오래 두면 · 위치 안내와 파일 받기',
    args: AskingWhileRunning.args,
    decorators: [Story => <InstallState value={{ firstInstallChecking: true, firstInstallWaiting: true }}><Story /></InstallState>],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('주소창 아래 창에서 ‘허용’');
        await expect(canvas.getByRole('button', { name: '설치 파일 받기' })).not.toHaveAttribute('aria-disabled');
    },
};

export const OtherDevice: Story = {
    name: 'Mac·휴대폰 · 받기 없이 안내만',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: false, pairingPhase: 'idle', supportedPlatform: false,
        }),
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('Windows PC에서 이용해 주세요');
        await expect(canvas.queryByRole('button')).not.toBeInTheDocument();
    },
};

export const PermissionDenied: Story = {
    name: '권한을 거부함 · 허용할 위치와 다시 확인',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, blockedBy: 'browser-permission' }, connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('주소창 왼쪽 아이콘에서 ‘기기에 있는 앱’을 허용하세요.');
        await expect(canvas.getAllByRole('button')).toHaveLength(1);
        await userEvent.click(canvas.getByRole('button', { name: '다시 확인' }));
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'probe' }));
    },
};

export const InstallerUnavailable: Story = {
    name: '설치 파일 정보를 불러오지 못함 · 다시 시도',
    args: {
        speechModelInstalled: true,
        connection: getLocalEngineConnectionView({
            snapshot: offlineEngine, connectionStarted: false, pairingPhase: 'idle', installerLookupFailed: true,
        }),
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('설치 파일을 불러오지 못했습니다');
        await expect(canvas.getByRole('button', { name: '다시 시도' })).toHaveClass('btn-primary');
    },
};

export const ReturningUserChecking: Story = {
    name: '이전 연결 기록 · 받기 전 연결 확인 중',
    args: RetryConnection.args,
    decorators: AskingWhileRunning.decorators,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('연결을 확인하고 있습니다');
        await expect(canvas.getByRole('button', { name: '연결 확인 중' })).toHaveAttribute('aria-disabled', 'true');
    },
};

export const Unresponsive: Story = {
    name: '버튼을 누른 뒤 · 프로그램 무응답',
    args: FirstCheckNoResponse.args,
    decorators: [Story => <InstallState value={{ firstInstallHeld: 'unresponsive' }}><Story /></InstallState>],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('응답하지 않습니다');
        await expect(canvas.getByRole('button', { name: '연결 프로그램 받기' })).toHaveClass('btn-primary');
    },
};

export const ErrorAnswer: Story = {
    name: '첫 방문 · 프로그램이 오류로 응답',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, transport: 'error' }, connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('연결 상태를 확인하지 못했습니다');
        await userEvent.click(canvas.getAllByRole('button')[0]);
        await expect(args.onAction).toHaveBeenCalled();
    },
};

export const PromptClosedWhileRunning: Story = {
    name: '권한 창을 닫음 · 받지 않고 연결하기',
    args: PermissionNeeded.args,
    decorators: [Story => <InstallState value={{ firstInstallHeld: 'prompt-closed' }}><Story /></InstallState>],
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '연결 프로그램 받기' })).not.toHaveClass('btn-primary');
        await userEvent.click(canvas.getByRole('button', { name: '연결하기' }));
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'probe' }));
    },
};

function InstallerRequested({ children }: { children: React.ReactNode }) {
    return <InstallState value={{ firstInstallDownloadRequested: true, installerNotice: '서명되지 않은 시험용 설치 파일입니다.' }}>{children}</InstallState>;
}

export const ConnectsAfterInstall: Story = {
    name: '파일 받은 뒤 · 설치하면 자동 연결',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, blockedBy: 'permission-pending' },
            connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    decorators: [Story => <InstallerRequested><Story /></InstallerRequested>],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('브라우저가 물으면 ‘허용’');
        await expect(canvas.getByText('받은 파일을 실행하세요')).toBeVisible();
        await expect(canvas.getAllByRole('button')).toHaveLength(1);
        await userEvent.click(canvas.getByRole('button', { name: '설치가 안 되나요?' }));
        await expect(canvas.getByText(/다운로드 목록/)).toBeVisible();
        await expect(canvas.queryByText(/시작 메뉴/)).not.toBeInTheDocument();
        await expect(canvas.getByRole('button', { name: '다시 받기' })).not.toHaveClass('btn-primary');
    },
};

export const PermissionAfterDownload: Story = {
    name: '설치하고 돌아옴 · 아직 허용하지 않음',
    args: PermissionNeeded.args,
    decorators: ConnectsAfterInstall.decorators,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('설치가 끝났나요?');
        await expect(canvas.getByRole('button', { name: '연결하기' })).toHaveClass('btn-primary');
        await expect(canvas.getAllByRole('button')).toHaveLength(2);
        await userEvent.click(canvas.getByRole('button', { name: '설치가 안 되나요?' }));
        await expect(canvas.getByRole('button', { name: '다시 받기' })).toBeVisible();
        await expect(canvas.getByRole('status')).toHaveTextContent('설치가 끝났나요?');
        await expect(canvas.getByRole('button', { name: '연결하기' })).toBeVisible();
    },
};

export const PermissionPromptClosed: Story = {
    name: '프로그램 실행 중 · 권한 창을 닫음',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, blockedBy: 'permission-prompt', promptClosed: true },
            connectionStarted: true, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    decorators: PermissionAfterDownload.decorators,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('연결을 허용해 주세요');
        await expect(canvas.getByRole('status')).not.toHaveTextContent('설치 파일을 실행');
        await expect(canvas.getAllByRole('button')).toHaveLength(2);
        await expect(canvas.getByRole('button', { name: '연결하기' })).toHaveClass('btn-primary');
        await userEvent.click(canvas.getByRole('button', { name: '설치가 안 되나요?' }));
        await expect(canvas.getByText(/다운로드 목록/)).toBeVisible();
        await expect(canvas.getByRole('button', { name: '다시 받기' })).toBeVisible();
    },
};

export const PermissionStillUnanswered: Story = {
    name: '파일 받은 뒤 · 연결하기 후 미응답',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, blockedBy: 'permission-prompt' },
            connectionStarted: true, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    decorators: PermissionAfterDownload.decorators,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('status')).toHaveTextContent('연결되지 않았습니다');
        await expect(canvas.getByRole('button', { name: '연결하기' })).toBeVisible();
        await userEvent.click(canvas.getByRole('button', { name: '설치가 안 되나요?' }));
        await expect(canvas.getByText(`설치했다면 시작 메뉴에서 ‘${LOCAL_ENGINE_NAME}’을 여세요.`)).toBeVisible();
        await expect(canvas.getByText(/다운로드 목록/)).toBeVisible();
    },
};

export const OptionalUpdate: Story = {
    name: '분석 가능 · 선택 업데이트',
    args: {
        speechModelInstalled: true,
        updateUrl: 'https://example.test/setup.exe',
        connection: {
            scene: 'update-available', tone: 'info', title: '새 버전이 있습니다', message: null,
            help: null, primaryAction: 'update', primaryLabel: '업데이트 안내', primaryDisabled: false,
            secondaryAction: 'probe', secondaryLabel: '다시 확인', busy: false, analysisReady: true,
        },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '새 업데이트 안내' })).toBeVisible();
        await expect(canvas.queryByText('새 버전이 있습니다')).not.toBeInTheDocument();
    },
};
