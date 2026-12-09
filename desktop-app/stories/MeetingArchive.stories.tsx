import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { MeetingArchive } from '../src/MeetingArchive';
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
    title: 'Meetings/기록 찾기',
    component: MeetingArchive,
    args: { active: true, onOpenMeeting: () => undefined, readMeetings: async () => records, backupActions },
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

export const Backup: Story = {
    name: '회의록 백업 · 가져오기 결과',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await userEvent.click(canvas.getByText('회의록 백업', { exact: true }));
        await expect(canvas.getByRole('button', { name: '내보내기' })).toBeEnabled();
        await expect(canvas.getByRole('button', { name: '가져오기' })).toBeEnabled();
        await userEvent.upload(canvas.getByLabelText('회의록 백업 파일'), new File(['{}'], 'backup.json', { type: 'application/json' }));
        await expect(await canvas.findByRole('status')).toHaveTextContent('회의록 1건과 폴더 1개를 가져왔습니다.');
    },
};
