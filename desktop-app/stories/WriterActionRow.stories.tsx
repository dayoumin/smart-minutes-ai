import { useRef } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { WriterActionRow } from '../src/WriterActionRow';
import { selectWriterStatusRow, type WriterStatusAction } from '../src/writerStatusRow';

interface WriterActionPreviewProps {
    speechModelInstalled: boolean;
    missingRequired?: string[];
    onAction: (action: WriterStatusAction) => void;
}

function WriterActionPreview({ speechModelInstalled, missingRequired, onAction }: WriterActionPreviewProps) {
    const statusRef = useRef<HTMLDivElement>(null);
    const row = selectWriterStatusRow({
        connection: null,
        readinessState: speechModelInstalled ? 'ready' : 'missing-models',
        readinessMessage: '',
        missingModels: speechModelInstalled ? [] : [{ key: 'stt_faster_whisper', label: '음성 인식', downloadable: true }],
        canOpenModelSettings: true,
        canOpenAnalysisSettings: true,
        canOpenTroubleshooting: false,
        desktopApp: false,
        diarizationDuringAnalysis: false,
        gpuUnavailable: false,
        installerAvailable: false,
        input: { missingRequired },
    });
    return <div className="writer-upload-main max-w-xl">
        <WriterActionRow row={row} statusRef={statusRef} onAction={onAction}>{null}</WriterActionRow>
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

export const RequiredFields: Story = {
    name: '필수 입력 누락',
    args: { speechModelInstalled: true, missingRequired: ['회의 제목', '회의 목적'] },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('회의 제목, 회의 목적', { exact: true })).toBeVisible();
    },
};
