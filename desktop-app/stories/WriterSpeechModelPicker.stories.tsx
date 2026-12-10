import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { WriterSpeechModelPicker } from '../src/WriterSpeechModelPicker';

const meta = {
    id: 'writer-speech-model',
    title: 'Writer/음성 인식 모델 선택',
    component: WriterSpeechModelPicker,
    args: {
        value: 'faster-whisper-large-v3',
        whisperInstalled: true,
        nanoInstalled: false,
        onChange: fn(),
        onOpenModelSettings: fn(),
    },
} satisfies Meta<typeof WriterSpeechModelPicker>;
export default meta;
type Story = StoryObj<typeof meta>;

export const WhisperOnly: Story = {
    name: 'Whisper만 준비됨',
    decorators: [Story => <div className="writer-panel max-w-[19rem]"><Story /></div>],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('Whisper large-v3', { exact: true })).toBeVisible();
        await expect(canvas.queryByRole('combobox')).not.toBeInTheDocument();
        await expect(canvas.queryByRole('button')).not.toBeInTheDocument();
    },
};

export const BothInstalled: Story = {
    name: '두 모델 준비됨',
    args: { nanoInstalled: true },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await userEvent.selectOptions(canvas.getByRole('combobox', { name: '음성 인식 모델' }), 'cohere-transcribe-2.0-nano');
        await expect(args.onChange).toHaveBeenCalledWith('cohere-transcribe-2.0-nano');
    },
};

export const ResumingNano: Story = {
    name: 'Nano 이어하기',
    args: { value: 'cohere-transcribe-2.0-nano', nanoInstalled: true, disabled: true },
};

export const MissingResumeModel: Story = {
    name: '이어하기 모델 미설치',
    args: { value: 'cohere-transcribe-2.0-nano', disabled: true },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await userEvent.click(canvas.getByRole('button', { name: '모델 설정' }));
        await expect(args.onOpenModelSettings).toHaveBeenCalledOnce();
    },
};
