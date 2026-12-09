import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { ReplaceMeetingFileButton } from '../src/ReplaceMeetingFileButton';

const meta = {
    id: 'replace-meeting-file',
    title: 'Writer/파일 바꾸기',
    component: ReplaceMeetingFileButton,
    args: { onReplace: fn() },
} satisfies Meta<typeof ReplaceMeetingFileButton>;
export default meta;
type Story = StoryObj<typeof meta>;

export const SelectedFile: Story = {
    name: '선택한 음성·영상 파일 바꾸기',
    play: async ({ args, canvasElement }) => {
        const button = within(canvasElement).getByRole('button', { name: '파일 바꾸기' });
        await expect(button.textContent?.trim()).toBe('');
        await expect(button.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
        await userEvent.tab();
        await expect(button).toHaveFocus();
        await expect(await within(canvasElement.ownerDocument.body).findByRole('tooltip')).toHaveTextContent('파일 바꾸기');
        await userEvent.keyboard('{Enter}');
        await expect(args.onReplace).toHaveBeenCalledTimes(1);
    },
};

export const Disabled: Story = {
    name: '처리 중 파일 교체 불가',
    args: { disabled: true },
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByRole('button', { name: '파일 바꾸기' })).toBeDisabled();
    },
};
