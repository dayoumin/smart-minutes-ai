import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fireEvent, userEvent, waitFor, within } from 'storybook/test';
import { Settings, type SettingsSection } from '../src/Settings';
import { LOCAL_ENGINE_NAME } from '../src/brand';
import { LOCAL_ENGINE_DATA_FOLDER } from '../src/localEngineRemoval';
import { AppDialogProvider, Button } from '../src/components/common';

function SettingsPreview({ initialSection, webVersion }: { initialSection?: SettingsSection; webVersion?: string }) {
    const [open, setOpen] = useState(true);
    return <AppDialogProvider>
        <Button onClick={() => setOpen(true)}>설정 열기</Button>
        {open && <Settings onClose={() => setOpen(false)} initialSection={initialSection} webVersion={webVersion} />}
    </AppDialogProvider>;
}

const meta = {
    id: 'settings-screen',
    title: 'Settings/실제 설정 화면',
    component: SettingsPreview,
    parameters: {
        layout: 'fullscreen', settingsScenario: 'ready',
        docs: {
            story: { inline: false, height: '940px' },
            description: { component: '실제 Settings.tsx와 제품 CSS를 사용합니다. API는 모의 응답이며 실제 모델·설정·파일에 접근하지 않습니다. 외부 설치 링크도 열지 않습니다. 진행률은0.3%입니다. 음성 인식 중지 예제는 설정을 열 때 이전 상태를 복원합니다. 요약 모델 중지와 받기 실패 예제는 약 2초 뒤 진행 상태에서 전환합니다. 넓은 창과 좁은 데스크톱 창에서 함께 확인합니다.' },
        },
    },
} satisfies Meta<typeof SettingsPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {
    name: '준비 완료 · 요약 모델 선택 및 삭제 제한',
    args: { webVersion: '247.1' },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByText('웹 버전 247.1', { exact: true })).toBeVisible();
        const backup = within(await canvas.findByRole('group', { name: '회의록 백업' }));
        await expect(backup.getByRole('button', { name: '회의록 백업 내보내기' })).toBeEnabled();
        await expect(backup.getByRole('button', { name: '회의록 백업 가져오기' })).toBeEnabled();
        await expect(await canvas.findByRole('checkbox', { name: '음량 자동 보정' })).toBeChecked();
        await waitFor(() => expect(canvas.getByRole('checkbox', { name: '음량 자동 보정' })).toBeEnabled());
        await expect(canvas.queryByText('음량을 보정하지 않고 분석합니다.')).not.toBeInTheDocument();
        await expect(await canvas.findByRole('button', { name: '요약 모델 선택' })).toHaveTextContent('gemma4:e2b');
        const speechReady = await canvas.findByRole('status', { name: '음성 인식 모델 있음' });
        await expect(speechReady).toBeVisible();
        await expect(speechReady).toHaveTextContent(/^$/);
        await expect(canvas.getByRole('button', { name: '음성 인식 모델 선택' })).toHaveAccessibleDescription('Whisper large-v3 음성 인식 모델 있음');
        await expect(canvas.queryByText(/Ollama 연결/)).not.toBeInTheDocument();
    },
};

export const MultipleSpeechModels: Story = {
    name: '음성 인식 모델 · 한 목록에서 선택과 받기',
    parameters: { settingsScenario: 'multiple-speech' },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const picker = await canvas.findByRole('button', { name: '음성 인식 모델 선택' });
        await expect(picker).toHaveTextContent('Transcribe 2 Nano');
        await expect(picker).toHaveAttribute('aria-expanded', 'false');
        await expect(canvas.queryByRole('button', { name: /^모델 관리$/ })).not.toBeInTheDocument();
    },
};

export const SpeechRemoval: Story = {
    name: '음성 인식 모델 · 삭제 전 취소에 초점',
    parameters: { settingsScenario: 'multiple-speech' },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const picker = await canvas.findByRole('button', { name: '음성 인식 모델 선택' });
        await waitFor(() => expect(picker).toHaveTextContent('Transcribe 2 Nano'));
        await userEvent.click(picker);
        await userEvent.click(await canvas.findByRole('button', { name: 'Whisper large-v3 삭제' }));
        const confirmation = within(await canvas.findByRole('group', { name: 'Whisper large-v3 삭제 확인' }));
        await expect(confirmation.getByRole('button', { name: '취소' })).toHaveFocus();
    },
};

export const SlowSelection: Story = {
    name: '모델 선택 저장 중 닫기와 다시 열기',
    parameters: { settingsScenario: 'slow-selection' },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await userEvent.click(await canvas.findByRole('button', { name: '요약 모델 선택' }));
        const choice = () => canvas.getByRole('radio', { name: 'gemma4:e4b 요약 모델로 선택' });
        await waitFor(() => expect(choice()).toBeEnabled());
        await userEvent.click(choice());
        await userEvent.click(canvas.getByRole('button', { name: '설정 닫기' }));
        await userEvent.click(canvas.getByRole('button', { name: '설정 열기' }));
        await userEvent.click(await canvas.findByRole('button', { name: '요약 모델 선택' }));
        await waitFor(() => {
            expect(choice()).toBeEnabled();
            expect(choice()).toBeChecked();
        }, { timeout: 5000 });
    },
};
const showModelSearch = (query: string, message: string): NonNullable<Story['play']> => async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const normalization = await canvas.findByRole('checkbox', { name: '음량 자동 보정' });
    await waitFor(() => expect(normalization).toBeEnabled());
    await userEvent.click(await canvas.findByRole('button', { name: '요약 모델 선택' }));
    const input = await canvas.findByRole('textbox', { name: '요약 모델 검색' });
    await fireEvent.change(input, { target: { value: query } });
    await expect(input).toHaveValue(query);
    const submit = canvas.getByRole('button', { name: '검색' });
    await expect(submit).toBeEnabled();
    await userEvent.click(submit);
    const results = within(await canvas.findByRole('region', { name: '요약 모델 검색 결과' }));
    await expect(await results.findByText(message, { exact: true })).toBeVisible();
    await expect(results.getByRole('status')).toHaveTextContent(message);
    await expect(results.queryByRole('alert')).not.toBeInTheDocument();
};

export const ModelSearchEmpty: Story = {
    name: '요약 모델 검색 · 결과 없음',
    play: showModelSearch('missing-model', '검색 결과가 없습니다.'),
};

export const ModelSearchUnavailable: Story = {
    name: '요약 모델 검색 · 조회 실패',
    play: showModelSearch('unavailable-catalog', '모델 검색을 불러오지 못했습니다.'),
};

export const ModelSearchNeedsUpdate: Story = {
    name: '요약 모델 검색 · 연결 프로그램 업데이트 필요',
    play: showModelSearch('unsupported-catalog', `모델 검색을 사용하려면 ${LOCAL_ENGINE_NAME} 프로그램을 업데이트해 주세요.`),
};

export const Missing: Story = { name: '처음 받기', parameters: { settingsScenario: 'missing' } };
export const StaleInventory: Story = {
    name: '화면 복귀 · 음성 모델 상태 확인 실패',
    parameters: { settingsScenario: 'stale-inventory' },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('button', { name: '음성 인식 모델 받기' })).toBeVisible();
        canvasElement.ownerDocument.dispatchEvent(new Event('visibilitychange'));
        const cell = within(canvasElement.querySelector<HTMLElement>('#settings-analysis-models')!);
        await expect(await cell.findByRole('button', { name: '다시 확인' })).toBeVisible();
        await expect(cell.queryByRole('button', { name: '음성 인식 모델 받기' })).not.toBeInTheDocument();
    },
};
export const Nano: Story = {
    name: '음성 인식 · Nano 받기',
    args: { initialSection: 'nano-model' },
    parameters: { settingsScenario: 'nano' },
};
export const RequestedSummaryDownload: Story = {
    name: '설치 안내에서 선택한 요약 모델 받기',
    args: { initialSection: 'summary-model-download' },
    parameters: { settingsScenario: 'missing' },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('button', { name: 'gemma4:e2b 중지' })).toBeVisible();
    },
};
export const Downloading: Story = { name: '음성 인식 모델 행 · 받는 중 0.3%', parameters: { settingsScenario: 'downloading' } };
export const Paused: Story = {
    name: '중지됨 · 이어받기',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('button', { name: '음성 인식 모델 이어받기' })).toBeVisible();
        await expect(await canvas.findByRole('progressbar', { name: '음성 인식 모델 받기 진행률' })).toBeVisible();
    },
    parameters: {
        settingsScenario: 'paused',
        docs: { description: { story: '음성·요약 모델의 받기·중지·이어받기는 테두리 없는 같은 32px 아이콘 버튼을 유지합니다. 이어받기는 재개 아이콘과 마우스·키보드 도움말로 구분합니다. 중지 요청 후에는 실제 엔진처럼 중지 중 단계를 거치며, 반복 요청을 막고 키보드 선택 위치를 유지합니다.' } },
    },
};
export const Failed: Story = { name: '실패 · 복구 안내', parameters: { settingsScenario: 'failed' } };
export const SettingsRetry: Story = { name: '설정 조회 실패 · 재확인과 해결 방법', parameters: { settingsScenario: 'settings-retry' } };
export const RuntimeMissing: Story = { name: '실행 도구 준비 필요', parameters: { settingsScenario: 'runtime-missing' } };
export const Loading: Story = {
    name: '상태 확인 중 · 요약 모델 먼저 표시',
    parameters: { settingsScenario: 'loading' },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('status', { name: '요약 모델 확인 중' })).toBeVisible();
        await userEvent.click(canvas.getByRole('button', { name: '요약 모델 선택' }));
        await expect(canvas.getByText('gemma4:e2b')).toBeVisible();
        await expect(canvas.getByRole('radio', { name: 'gemma4:e2b 요약 모델로 선택' })).toBeDisabled();
    },
};
export const EngineRemovalGuide: Story = {
    name: '연결 프로그램 제거 방법 · 펼침',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const folder = await canvas.findByText(LOCAL_ENGINE_DATA_FOLDER);
        await expect(folder).not.toBeVisible();
        await userEvent.click(canvas.getByText('연결 프로그램 제거 방법'));
        await expect(folder).toBeVisible();
    },
};
export const Paginated: Story = { name: '모델 여러 개 · 목록 스크롤', parameters: { settingsScenario: 'many-models' } };
export const NormalizationOff: Story = {
    name: '음량 보정 끄기 · 인접 안내',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const toggle = await canvas.findByRole('checkbox', { name: '음량 자동 보정' });
        await waitFor(() => expect(toggle).toBeEnabled());
        await userEvent.click(toggle);
        await expect(await canvas.findByText('음량을 보정하지 않고 분석합니다.')).toBeVisible();
        await expect(toggle).not.toBeChecked();
        await userEvent.click(canvas.getByRole('button', { name: '음량 보정 안내 닫기' }));
        await expect(toggle).toHaveFocus();
    },
};
