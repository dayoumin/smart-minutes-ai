import { useRef } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { WriterActionRow } from '../src/WriterActionRow';
import { type LocalEngineConnectionViewModel } from '../src/localEngineConnectionView';
import { selectWriterStatusRow, type WriterStatusAction } from '../src/writerStatusRow';
import type { ModelDownloadStatus } from '../src/modelDownload';

interface WriterActionPreviewProps {
    speechModelInstalled: boolean;
    missingRequired?: string[];
    onAction: (action: WriterStatusAction) => void;
    connection?: LocalEngineConnectionViewModel;
    installerUrl?: string;
    updateUrl?: string;
    speechStatus?: ModelDownloadStatus;
}

function WriterActionPreview({ speechModelInstalled, missingRequired, onAction, connection, installerUrl, updateUrl, speechStatus }: WriterActionPreviewProps) {
    const statusRef = useRef<HTMLDivElement>(null);
    const row = selectWriterStatusRow({
        connection: connection ?? null,
        readinessState: speechModelInstalled ? 'ready' : 'missing-models',
        readinessMessage: '',
        missingModels: speechModelInstalled ? [] : [{ key: 'stt_faster_whisper', label: '음성 인식', downloadable: true }],
        canOpenModelSettings: true,
        canOpenAnalysisSettings: true,
        canOpenTroubleshooting: false,
        desktopApp: false,
        diarizationDuringAnalysis: false,
        gpuUnavailable: false,
        installerAvailable: Boolean(installerUrl),
        input: { missingRequired },
    });
    return <div className="writer-upload-main max-w-xl">
        <WriterActionRow row={row} statusRef={statusRef} onAction={onAction} installerUrl={installerUrl} updateUrl={updateUrl}
            speechDownload={speechStatus ? { status: speechStatus, error: '', pending: false } : undefined}>{null}</WriterActionRow>
    </div>;
}

const meta = {
    title: 'Writer/음성 인식 준비',
    component: WriterActionPreview,
    args: { onAction: fn() },
} satisfies Meta<typeof WriterActionPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Missing: Story = {
    name: '모델 받기 필요',
    args: { speechModelInstalled: false },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await userEvent.click(canvas.getByRole('button', { name: '음성 인식 모델 받기' }));
        await expect(args.onAction).toHaveBeenCalledWith({ kind: 'speech-model', label: '음성 인식 모델 받기' });
    },
};

export const Ready: Story = {
    name: '준비됨 · 추가 안내 없음',
    args: { speechModelInstalled: true },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.queryByRole('button', { name: '음성 인식 모델 받기' })).not.toBeInTheDocument();
    },
};

export const Downloading: Story = {
    name: '메인 설명 영역에서 받는 중',
    args: {
        speechModelInstalled: false,
        speechStatus: { key: 'stt_faster_whisper', active: true, status: 'running', message: '', progress_percent: 42 },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('progressbar', { name: '음성 인식 모델 받기 진행률' })).toHaveAttribute('aria-valuenow', '42');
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

export const Install: Story = {
    name: '연결 프로그램 설치',
    args: {
        speechModelInstalled: true,
        installerUrl: 'https://example.test/setup.exe',
        connection: {
            scene: 'intro', tone: 'info', title: '연결 프로그램 설치', message: '설치한 뒤 이 화면으로 돌아오세요.',
            help: null, primaryAction: 'probe', primaryLabel: '연결 확인', primaryDisabled: false,
            secondaryAction: 'download', secondaryLabel: '설치 파일', busy: false, analysisReady: false,
        },
    },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: /^설치$/ })).toBeVisible();
        await userEvent.click(canvas.getByRole('button', { name: '설치 완료' }));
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
