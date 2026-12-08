import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { AppToast, StatusBanner, Button } from '../src/components/common';

const meta = {
    id: 'common-feedback',
    title: 'Common/안내 선택',
    decorators: [Story => <div className="story-feedback"><Story /></div>],
    parameters: { docs: { description: { component: '표시를 생략할지 먼저 판단합니다. 일시 결과는 맥락 가까이에, 복구가 필요한 오류는 해당 항목에 유지합니다. AppToast는 모양만 제공하며 인접 배치·수명·초점 처리는 포함하지 않습니다. 실제 인접 동작은 Settings의 음량 보정 예제를 확인합니다.' } } },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const Transient: Story = {
    name: '짧은 결과 · 모양만 확인',
    render: () => <AppToast message="복사했습니다." onClose={fn()} />,
};
export const FailedAction: Story = {
    name: '동작 실패 · 닫을 때까지 유지',
    parameters: { docs: { description: { story: '알림으로만 전하는 실패는 닫을 때까지 두고 `alert`로 알립니다. 수명은 화면이 맡으며, 여기서는 모양과 역할만 확인합니다.' } } },
    render: () => <AppToast tone="error" message="저장 폴더를 열지 못했습니다." onClose={fn()} />,
};
export const TemplateRestoreFailure: Story = {
    name: '양식 복원 실패 · 다시 시도',
    render: () => (
        <AppToast
            tone="error"
            message="“이사회 보고” 복원에 실패했습니다."
            actionLabel="다시 시도"
            onAction={fn()}
            closeLabel="복원 알림 닫기"
            onClose={fn()}
        />
    ),
};
export const TemplateRestoring: Story = {
    name: '양식 복원 중',
    render: () => (
        <AppToast message="“이사회 보고” 복원 중입니다." actionLabel="복원 중" actionDisabled onAction={fn()} />
    ),
};
export const RepeatedFailure: Story = {
    name: '줄에 남는 실패 · 한 번만 알림',
    parameters: { docs: { description: { story: '같은 실패가 탭의 상태 줄이나 처리 상태에 계속 보이면 알림은 한 번만 띄우고 스스로 닫습니다. 그 줄이 이미 `alert`이므로 알림은 `status`로 둡니다.' } } },
    render: () => <AppToast tone="error" announce="status" message="참석자 구분을 마치지 못했습니다." onClose={fn()} />,
};
export const Recovery: Story = {
    name: '지속 오류 · 다음 행동',
    render: () => <StatusBanner tone="error" action={<Button variant="outline" onClick={fn()}>다시 시도</Button>}>받지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.</StatusBanner>,
};
export const Connection: Story = {
    name: '공통 문제 · 연결 상태',
    render: () => <StatusBanner tone="warning">음성 분석 연결이 끊겼습니다. 연결 상태를 확인해 주세요.</StatusBanner>,
};
