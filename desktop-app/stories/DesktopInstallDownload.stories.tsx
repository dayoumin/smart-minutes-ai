import type { Meta, StoryObj } from '@storybook/react-vite';
import { DesktopInstallDownload } from '../src/DesktopInstallDownload';

const meta = {
    title: 'Screens/데스크톱 앱 받기',
    component: DesktopInstallDownload,
} satisfies Meta<typeof DesktopInstallDownload>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Available: Story = {
    name: 'Windows용 ZIP 공개',
    args: {
        loadRelease: async () => ({
            status: 'available',
            release: {
                commit: 'a'.repeat(40), generatedAt: '2026-12-09T00:00:00Z',
                downloadUrl: 'data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==',
                bytes: 463106588, sha256: 'b'.repeat(64),
            },
        }),
    },
};

export const Unavailable: Story = {
    name: '다운로드 정보 오류',
    args: { loadRelease: async () => ({ status: 'error' }) },
};
