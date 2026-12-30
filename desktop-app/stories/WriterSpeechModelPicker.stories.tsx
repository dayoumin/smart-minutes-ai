import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { useState } from 'react';
import { SpeechModelOptions, WriterSpeechModelPicker } from '../src/WriterSpeechModelPicker';
import { speechChoices } from '../src/writerSpeechChoices';

const meta = {
    id: 'writer-speech-model',
    title: 'Writer/음성 인식 모델 선택',
    component: WriterSpeechModelPicker,
    decorators: [Story => <div className="writer-panel max-w-[390px] pt-10"><Story /></div>],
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
    play: async ({ canvasElement, args }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByText('Whisper', { exact: true })).toBeVisible();
        await expect(canvasElement.querySelector('.writer-model-select-check')).toBeVisible();
        await expect(canvas.queryByRole('radio')).not.toBeInTheDocument();
        await userEvent.selectOptions(canvas.getByRole('combobox'), 'settings');
        await expect(args.onOpenModelSettings).toHaveBeenCalledOnce();
        await expect(args.onChange).not.toHaveBeenCalled();
    },
};

export const NanoOnly: Story = {
    name: 'Nano만 준비됨',
    args: { value: 'cohere-transcribe-2.0-nano', nanoInstalled: true, whisperInstalled: false },
};

export const UnconfirmedSelection: Story = {
    name: '모델 상태 미확인 · 이전 선택 유지',
    args: { ...NanoOnly.args, modelStatusConfirmed: false },
    play: async ({ canvasElement }) => {
        const select = await within(canvasElement).findByRole('combobox', { name: '음성 인식 모델' });
        await expect(select).toHaveValue('cohere-transcribe-2.0-nano');
        await expect(select).toHaveAccessibleDescription('Transcribe 2 Nano · 설치 상태 확인 필요 · 빠르게 받아쓰기');
        await expect(canvasElement.querySelector('.writer-model-select-check')).not.toBeInTheDocument();
    },
};

const exampleChoices = [
    ...speechChoices.slice(0, 2),
    { id: 'example-c', label: '모델 C', fullName: '예시 음성 인식 모델 C' },
    { id: 'example-d', label: '모델 D', fullName: '예시 음성 인식 모델 D' },
];

function ExamplePicker({ count }: { count: number }) {
    const [value, setValue] = useState<string>(speechChoices[0].id);
    return <SpeechModelOptions choices={exampleChoices.slice(0, count)} value={value} onChange={setValue} />;
}

export const ThreeInstalled: Story = {
    name: '3개 설치 · 예시 모델 포함',
    render: () => <ExamplePicker count={3} />,
};

export const FourInstalled: Story = {
    name: '4개 설치 · 예시 모델 포함',
    render: () => <ExamplePicker count={4} />,
};

export const BothInstalled: Story = {
    name: '두 모델 준비됨',
    args: { value: 'cohere-transcribe-2.0-nano', nanoInstalled: true },
    render: function Interactive(args) {
        const [value, setValue] = useState(args.value);
        return <WriterSpeechModelPicker {...args} value={value} onChange={model => {
            args.onChange(model);
            setValue(model);
        }} />;
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const select = canvas.getByRole('combobox', { name: '음성 인식 모델' });
        await userEvent.hover(select);
        const help = await canvas.findByRole('tooltip');
        await expect(help).toHaveTextContent('Nano · 빠르게 받아쓰기');
        await expect(help).toHaveTextContent('Whisper · 정확하게 받아쓰기');
        await userEvent.unhover(select);
        await userEvent.tab();
        await expect(select).toHaveFocus();
        await expect(canvas.getByRole('tooltip')).toBeVisible();
        await userEvent.keyboard('{Escape}');
        await expect(canvas.queryByRole('tooltip')).not.toBeInTheDocument();
        await expect(select).toHaveValue('cohere-transcribe-2.0-nano');
    },
};

export const WithTranscribe: Story = {
    ...BothInstalled,
    args: { ...BothInstalled.args, fullInstalled: true, onOpenModelSettings: undefined },
};

export const SelectedModelUnavailable: Story = {
    name: '선택한 모델 제거됨',
    args: { value: 'cohere-transcribe-2.0-nano' },
    play: async ({ args, canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.queryByRole('radio', { checked: true })).not.toBeInTheDocument();
        await expect(canvas.queryByRole('radio', { name: 'Transcribe 2 Nano' })).not.toBeInTheDocument();
        await expect(canvasElement.querySelector('.writer-model-select-check')).not.toBeInTheDocument();
        await userEvent.selectOptions(canvas.getByRole('combobox'), 'faster-whisper-large-v3');
        await expect(args.onChange).toHaveBeenCalledWith('faster-whisper-large-v3');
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
