/** 기본 버튼: primary/secondary/outline/ghost 및 반복 실행용 run */
export { Button } from './Button';
export type { ButtonProps } from './Button';
export { DownloadStopIcon } from './DownloadStopIcon';

/** 아이콘만 있는 버튼: aria-label 필수 (파일 제거, 메뉴 열기, 닫기) */
export { IconButton } from './IconButton';
export type { IconButtonProps } from './IconButton';

/** 아이콘 조작: hover·키보드 초점 설명, Escape 닫기, 표시 이름 필수 */
export { TooltipIconButton } from './TooltipIconButton';
/** 툴팁을 열고 닫는 규칙 하나: 마우스는 떠나면 닫고 키보드 초점은 유지 (TooltipIconButton, SettingsHint, WriterSpeechModelPicker). React만 필요해 다른 프로젝트에도 옮길 수 있다. */
export { useTooltip } from './useTooltip';
// 목록 선택 모드의 삭제·취소 아이콘 버튼
export { SelectionActions } from './SelectionActions';
export type { TooltipIconButtonProps } from './TooltipIconButton';

/** 텍스트 입력: input-field 스타일 (회의 정보, 이름 변경, 연결 코드) */
export { Input } from './Input';
export type { InputProps } from './Input';

/** 상태 배너: info/warning/error/success/neutral 톤의 지속 안내 (모델 준비, 오류 복구) */
export { StatusBanner } from './StatusBanner';
export type { StatusBannerProps } from './StatusBanner';

/** 진행 막대: 분석·다운로드 진행률 (분석 진행 카드, 사이드바 분석 중 카드, 모델 받기) */
export { ProgressBar } from './ProgressBar';
export type { ProgressBarProps } from './ProgressBar';

/** 토스트: 저장·중지 같은 일시 알림, 화면을 밀지 않음 (새 회의록, 회의 상세) */
export { AppToast } from './AppToast';
export type { AppToastMessage, AppToastTone } from './AppToast';
/** 화면 수준 토스트가 함께 쌓이는 하나의 고정 묶음 (사이드바, 회의 상세, 새 회의록, 기록 정리) */
export { getAppToastHost } from './appToastHost';

/** 앱 확인·이름 입력 창: window.confirm/prompt 대신 쓰는 모달, 포커스 가둠·복귀 (삭제, 되돌리기, 이름 변경, 이동 확인) */
export { AppDialogProvider } from './AppDialog';
export { useAppDialog } from './appDialogContext';
export type { AppChoice, AppChoiceOptions, AppConfirmOptions, AppDialogApi, AppPromptOptions } from './appDialogContext';
