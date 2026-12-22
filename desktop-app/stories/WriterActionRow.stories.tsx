import { useRef } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { WriterActionRow } from '../src/WriterActionRow';
import { Button } from '../src/components/common';
import { createInitialLocalEngineConnection } from '../src/localEngineConnection';
import { getLocalEngineConnectionView, type LocalEngineConnectionViewModel } from '../src/localEngineConnectionView';
import { selectWriterStatusRow, type WriterStatusAction } from '../src/writerStatusRow';
import type { ModelDownloadStatus } from '../src/modelDownload';

interface WriterActionPreviewProps {
    speechModelInstalled: boolean;
    nanoResumeUnsupported?: boolean;
    missingRequired?: string[];
    onAction: (action: WriterStatusAction) => void;
    connection?: LocalEngineConnectionViewModel;
    installerUrl?: string;
    updateUrl?: string;
    speechStatus?: ModelDownloadStatus;
}

function WriterActionPreview({ speechModelInstalled, nanoResumeUnsupported, missingRequired, onAction, connection, installerUrl, updateUrl, speechStatus }: WriterActionPreviewProps) {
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
        <WriterActionRow row={row} statusRef={statusRef} onAction={onAction} installerUrl={installerUrl} updateUrl={updateUrl}
            speechModelLabel="Whisper"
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
    args: { speechModelInstalled: false },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('음성을 텍스트로 바꿉니다.')).toBeVisible();
        await expect(canvas.queryByRole('button', { name: '분석 시작' })).not.toBeInTheDocument();
        const download = canvas.getByRole('button', { name: '음성 인식 모델 Whisper 받기' });
        await expect(download).toHaveTextContent(/^음성 인식 모델$/);
        await userEvent.click(download);
        await expect(args.onAction).toHaveBeenCalledWith({ kind: 'speech-model', label: '음성 인식 모델 받기' });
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
        await expect(canvas.getByText('회의 제목, 회의 목적', { exact: true })).toBeVisible();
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
        await expect(canvas.getByRole('status')).toHaveTextContent('실행해 주세요');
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
        await expect(canvas.getByText(/Windows 시작 메뉴/)).toBeVisible();
        await expect(canvas.queryByRole('button', { name: '연결 프로그램 받기' })).not.toBeInTheDocument();
        await userEvent.click(canvas.getByRole('button', { name: '연결 확인' }));
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'probe' }));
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
        await expect(canvas.getByRole('button', { name: '연결 문제 해결' })).toBeVisible();
        await expect(canvas.getByRole('button', { name: '설치 안내' })).toBeVisible();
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
        await expect(canvas.getByText(/설치했다면.*실행해 주세요/)).toBeVisible();
    },
};

export const PermissionNeeded: Story = {
    name: '첫 방문 · 브라우저 연결 권한 대기',
    args: {
        ...Install.args,
        connection: getLocalEngineConnectionView({
            snapshot: { ...offlineEngine, blockedBy: 'permission-prompt' },
            connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
        }),
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '연결 프로그램 받기' })).toBeVisible();
        await userEvent.click(canvas.getByRole('button', { name: '연결 허용' }));
        await expect(args.onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'probe' }));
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
