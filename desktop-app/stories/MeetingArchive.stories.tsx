import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { MeetingArchive } from '../src/MeetingArchive';
import { MeetingBackupControls } from '../src/MeetingBackupControls';
import { MeetingCleanupPanel } from '../src/MeetingCleanupPanel';
import { AppDialogProvider } from '../src/components/common';
import type { MeetingRecord } from '../src/meetingRepository';
import type { MeetingBackupActions } from '../src/meetingBackup';

const records: MeetingRecord[] = Array.from({ length: 101 }, (_, index) => ({
    id: `meeting-${index + 1}`,
    title: index === 0 ? '처음 작성한 회의록' : `운영 회의 ${index + 1}`,
    date: new Date(Date.UTC(2026, 5, index + 1, 9)).toISOString(),
    participants: '',
    summary: index === 0 ? '' : '다음 회의 일정을 확인했습니다.',
    decisions: index === 0 ? [] : ['다음 달에 장비를 점검합니다.'],
}));

const backupActions: MeetingBackupActions = {
    exportFile: async () => ({ file: new Blob([JSON.stringify({ meetings: [] })], { type: 'application/json' }), filename: '백업-미리보기.json', meetings: 0, folders: 0, meetingsSkipped: 0 }),
    importFile: async () => ({ meetingsAdded: 1, meetingsSkipped: 1, foldersAdded: 1 }),
};

const meta = {
    id: 'meeting-archive',
    title: 'Meetings/회의록 검색',
    component: MeetingArchive,
    decorators: [Story => <AppDialogProvider><Story /></AppDialogProvider>],
    args: { onClose: () => undefined, onOpenMeeting: () => undefined, readMeetings: async () => records },
} satisfies Meta<typeof MeetingArchive>;
export default meta;
type Story = StoryObj<typeof meta>;

export const FullArchive: Story = {
    name: '101건 · 결정이 없는 오래된 기록 검색',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const list = within(await canvas.findByRole('list', { name: '회의록 검색 결과' }));
        await expect(list.getAllByRole('listitem')).toHaveLength(50);
        await userEvent.type(canvas.getByRole('searchbox'), '처음 작성한');
        await expect(await canvas.findByRole('button', { name: /처음 작성한 회의록/ })).toBeVisible();
    },
};

export const ReadFailure: Story = {
    name: '저장소 조회 실패',
    args: { readMeetings: async () => { throw new Error('Isolated fixture'); } },
};

export const Empty: Story = {
    name: '저장된 회의록 없음',
    args: { readMeetings: async () => [] },
};

export const MeetingManagement: Story = {
    name: 'PC에서 회의록 복구 · 복구할 파일 없음',
    render: () => <MeetingCleanupPanel onClose={() => undefined} />,
    args: { readMeetings: async () => [] },
    parameters: { settingsScenario: 'ready' },
    play: async ({ canvasElement }) => {
        const dialog = within(await within(canvasElement.ownerDocument.body).findByRole('dialog', { name: 'PC에서 회의록 복구' }));
        await expect(await dialog.findByText('연결되지 않은 분석 파일이 없습니다.')).toBeVisible();
        await expect(dialog.queryByRole('combobox', { name: '기간' })).toBeNull();
    },
};

export const NoResults: Story = {
    name: '검색 결과 없음',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await userEvent.type(await canvas.findByRole('searchbox'), '없는 제목');
        await expect(await canvas.findByRole('button', { name: '검색 초기화' })).toBeVisible();
    },
};

const retryRead = fn<() => Promise<MeetingRecord[]>>();
export const Retry: Story = {
    name: '조회 실패 후 다시 확인',
    args: { readMeetings: retryRead },
    beforeEach: () => {
        retryRead.mockRejectedValue(new Error('Isolated fixture'));
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const retry = await canvas.findByRole('button', { name: '다시 확인' });
        retryRead.mockResolvedValue(records.slice(0, 1));
        await userEvent.click(retry);
        await expect(await canvas.findByRole('button', { name: /처음 작성한 회의록/ })).toBeVisible();
    },
};

export const Backup: Story = {
    name: '회의록 백업 · 가져오기 결과',
    parameters: { settingsScenario: 'ready' },
    render: () => <MeetingBackupControls actions={backupActions} recovering={false} onRecover={() => undefined} onBusyChange={() => undefined} />,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByRole('button', { name: '회의록 백업 내보내기' })).toBeEnabled();
        await expect(canvas.getByRole('button', { name: '회의록 백업 가져오기' })).toBeEnabled();
        await userEvent.upload(canvas.getByLabelText('회의록 백업 파일'), new File(['{}'], 'backup.json', { type: 'application/json' }));
        await expect(await canvas.findByRole('status')).toHaveTextContent('회의록 1건과 폴더 1개를 가져왔습니다.');
    },
};

export const Selection: Story = {
    name: '검색 결과 선택',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const select = await canvas.findByRole('button', { name: '선택' });
        await expect(canvas.queryByRole('group', { name: '회의록 백업' })).toBeNull();
        await expect(select).toHaveClass('btn-ghost');
        await expect(canvas.queryByRole('group', { name: '기록 종류' })).toBeNull();
        const first = canvas.getAllByRole('listitem')[0];
        const top = first.getBoundingClientRect().top;
        await userEvent.click(select);
        await expect(first.getBoundingClientRect().top).toBe(top);
        await userEvent.click(canvas.getByRole('checkbox', { name: /모두 선택/ }));
        await expect(canvas.getByRole('button', { name: '선택한 회의록 삭제' })).toBeEnabled();
        await expect(canvas.getByText('101개 중 101개 선택')).toBeVisible();
        await userEvent.type(canvas.getByRole('searchbox'), '처음');
        await expect(canvas.getByRole('button', { name: '선택한 회의록 삭제' })).toBeDisabled();
    },
};
