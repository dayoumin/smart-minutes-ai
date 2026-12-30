import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { DesktopDownloadButton, ProcessingInfoButton } from '../src/DesktopInstallDownload';
import { getMeetingStorageNotice } from '../src/meetingStorageNotice';

const meta = {
    id: 'writer-help',
    title: 'Writer/데스크톱 다운로드와 처리 안내',
    component: DesktopDownloadButton,
    args: { platform: 'Windows' },
    render: args => <>
        <DesktopDownloadButton {...args} />
        <ProcessingInfoButton storageMessage={getMeetingStorageNotice({ preserve_extracted_audio: true, auto_save_hwpx_copy: true })} />
    </>,
} satisfies Meta<typeof DesktopDownloadButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Available: Story = {
    name: '회의록 앱 ZIP 공개',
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
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await userEvent.click(canvas.getByRole('button', { name: /처리·보관 방식 자세히$/ }));
        const dialog = within(document.body).getByRole('dialog', { name: '처리·보관 방식' });
        await expect(dialog).toHaveAccessibleDescription('음성 인식, 참석자 구분, 요약까지 모두 이 PC에서 합니다.');
        await expect(within(dialog).getByText(/다운로드 폴더에 회의 요약 HWPX 사본/)).toBeVisible();
        await expect(within(dialog).queryByText('삭제', { exact: true })).not.toBeInTheDocument();
        await userEvent.click(within(dialog).getByRole('button', { name: '처리·보관 방식 닫기' }));
        await expect(canvas.getByRole('button', { name: 'PC 버전 받기' })).toBeVisible();
    },
};

export const WithTrial: Story = {
    name: '심사지원 PC앱 함께 표시',
    args: { trialRequest: async () => new Response(null, { status: 403 }), loadRelease: async () => ({
        status: 'available', reviewTrial: true, reviewTrialBytes: 234567890,
        reviewTrialVersion: '0.3.7', reviewTrialGeneratedAt: '2026-12-28T22:15:00Z',
        release: {
            commit: 'a'.repeat(40), generatedAt: '2026-12-09T00:00:00Z', version: '0.4.0',
            downloadUrl: 'data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==',
            bytes: 463106588, sha256: 'b'.repeat(64),
        },
    }) },
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByRole('button', { name: 'PC 버전 받기' }));
        const dialog = within(document.body).getByRole('dialog', { name: 'PC 버전 받기' });
        await expect(within(dialog).findByText('버전 0.4.0', { exact: true })).resolves.toBeVisible();
        await expect(within(dialog).getByText('2026. 12. 9.', { exact: true })).toHaveAttribute('datetime', '2026-12-09T00:00:00Z');
        await expect(within(dialog).getByText('버전 0.3.7', { exact: true })).toBeVisible();
        await expect(within(dialog).getByText('2026. 12. 29.', { exact: true })).toHaveAttribute('datetime', '2026-12-28T22:15:00Z');
    },
};

export const ZipDownloadRequested: Story = {
    name: '회의록 ZIP 다운로드 중 · 중지',
    args: { ...WithTrial.args, loadRelease: async () => ({ status: 'available', reviewTrial: true, reviewTrialBytes: 234567890,
        release: { commit: 'a'.repeat(40), generatedAt: '2026-12-09T00:00:00Z', downloadUrl: '#', bytes: 4, sha256: 'b'.repeat(64) },
    }), zipRequest: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1, 2])); },
    }), { headers: { 'content-type': 'application/octet-stream', 'content-length': '4', 'content-disposition': 'attachment; filename="fixture.zip"' } }) },
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByRole('button', { name: 'PC 버전 받기' }));
        const dialog = within(await within(document.body).findByRole('dialog'));
        const zip = await dialog.findByRole('button', { name: '회의록 PC앱 ZIP 다운로드' });
        await userEvent.click(zip);
        await expect(await dialog.findByText('50%')).toBeVisible();
        await userEvent.click(dialog.getByRole('button', { name: '회의록 PC앱 ZIP 다운로드 중지' }));
        await expect(await dialog.findByText('다운로드를 중지했습니다.')).toBeVisible();
    },
};

export const WrongPassword: Story = {
    args: WithTrial.args,
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByRole('button', { name: 'PC 버전 받기' }));
        const dialog = within(await within(document.body).findByRole('dialog'));
        await userEvent.click(await dialog.findByRole('button', { name: 'LMO 심사지원 PC앱 다운로드' }));
        await userEvent.type(dialog.getByLabelText('다운로드 비밀번호'), 'fixture{Enter}');
        await expect(await dialog.findByText('비밀번호가 맞지 않습니다.')).toBeVisible();
        await expect(dialog.getByLabelText('다운로드 비밀번호')).toHaveAccessibleDescription('비밀번호가 맞지 않습니다.');
    },
};

export const TrialDownloading: Story = {
    name: '심사지원 PC앱 다운로드 중 · 중지',
    args: { ...WithTrial.args, trialRequest: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1, 2])); },
    }), { headers: {
        'content-type': 'application/octet-stream', 'content-length': '4',
        'content-disposition': 'attachment; filename="LMO_Review_0.3.7_x64-setup.exe"',
        'X-Review-Trial-Version': '0.3.7', 'X-Review-Trial-Built-At': '2026-12-28T22:15:00Z',
    } }) },
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByRole('button', { name: 'PC 버전 받기' }));
        const dialog = within(await within(document.body).findByRole('dialog'));
        await userEvent.click(await dialog.findByRole('button', { name: 'LMO 심사지원 PC앱 다운로드' }));
        await userEvent.type(dialog.getByLabelText('다운로드 비밀번호'), 'fixture{Enter}');
        await expect(await dialog.findByText('50%')).toBeVisible();
        await expect(dialog.queryByLabelText('다운로드 비밀번호')).not.toBeInTheDocument();
        await userEvent.click(dialog.getByRole('button', { name: 'LMO 심사지원 PC앱 다운로드 중지' }));
        await expect(await dialog.findByText('다운로드를 중지했습니다.')).toBeVisible();
    },
};

export const BothDownloadsCompleted: Story = {
    name: '두 PC앱 다운로드 완료 · 다시 받기',
    args: {
        ...WithTrial.args,
        loadRelease: async () => ({ status: 'available', reviewTrial: true, reviewTrialBytes: 4,
            release: { commit: 'a'.repeat(40), generatedAt: '2026-12-09T00:00:00Z', downloadUrl: '#', bytes: 4, sha256: 'b'.repeat(64) },
        }),
        zipRequest: async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: {
            'content-type': 'application/octet-stream', 'content-length': '4', 'content-disposition': 'attachment; filename="fixture.zip"',
        } }),
        trialRequest: async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: {
            'content-type': 'application/octet-stream', 'content-length': '4', 'content-disposition': 'attachment; filename="fixture.exe"',
        } }),
    },
    play: async ({ canvasElement }) => {
        const click = HTMLAnchorElement.prototype.click;
        const saved: string[] = [];
        HTMLAnchorElement.prototype.click = function () {
            if (this.protocol === 'blob:' && this.download) saved.push(this.download);
            else click.call(this);
        };
        try {
            const canvas = within(canvasElement);
            await userEvent.click(canvas.getByRole('button', { name: 'PC 버전 받기' }));
            const dialog = within(await within(document.body).findByRole('dialog'));
            await userEvent.click(await dialog.findByRole('button', { name: '회의록 PC앱 ZIP 다운로드' }));
            await expect(await within(dialog.getByRole('status', { name: '회의록 PC앱 다운로드 상태' })).findByText('다운로드 완료', { exact: true })).toBeVisible();
            await userEvent.click(await dialog.findByRole('button', { name: 'LMO 심사지원 PC앱 다운로드' }));
            await userEvent.type(dialog.getByLabelText('다운로드 비밀번호'), 'fixture{Enter}');
            await expect(await within(dialog.getByRole('status', { name: 'LMO 심사지원 PC앱 다운로드 상태' })).findByText('다운로드 완료', { exact: true })).toBeVisible();
            await expect(dialog.getAllByText('다운로드 완료', { exact: true })).toHaveLength(2);
            await expect(dialog.getByRole('button', { name: '회의록 PC앱 ZIP 다시 받기' })).toBeVisible();
            await expect(dialog.getByRole('button', { name: 'LMO 심사지원 PC앱 다시 받기' })).toBeVisible();
            await expect(saved).toHaveLength(2);
        } finally {
            HTMLAnchorElement.prototype.click = click;
        }
    },
};

export const Incompatible: Story = {
    name: '지원하지 않는 운영체제',
    args: { ...WithTrial.args, platform: 'macOS' },
};

export const CloseActions: Story = {
    name: '안내 창 닫기와 초점 복귀',
    args: Available.args,
};

export const Unavailable: Story = {
    name: '다운로드 정보 오류',
    args: { loadRelease: async () => ({ status: 'error' }) },
};
