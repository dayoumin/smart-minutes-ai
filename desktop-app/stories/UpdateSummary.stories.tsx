import type { Meta, StoryObj } from '@storybook/react-vite';
import { UpdateSummary } from '../src/UpdateSummary';

const meta = {
    title: 'Updates/버전 안내',
    component: UpdateSummary,
    decorators: [Story => <div className="max-w-md p-5 text-sm leading-6"><Story /></div>],
    args: { installed: '0.1.8-beta-20261018', latest: '0.1.12-beta-20261026' },
} satisfies Meta<typeof UpdateSummary>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Available: Story = { name: '새 버전', args: { state: 'available' } };
export const Required: Story = { name: '필수 업데이트', args: { state: 'required' } };
export const Current: Story = { name: '최신 상태', args: { state: 'current' } };
export const Unknown: Story = { name: '확인 불가', args: { state: 'unknown' } };
export const Checking: Story = { name: '확인 중', args: { state: 'checking' } };
export const Finished: Story = { name: '완료', args: { state: 'finished' } };
