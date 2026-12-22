import { ArrowLeftRight } from 'lucide-react';
import { TooltipIconButton } from './components/common';

interface ReplaceMeetingFileButtonProps {
    disabled?: boolean;
    onReplace: () => void;
}

export function ReplaceMeetingFileButton({ disabled, onReplace }: ReplaceMeetingFileButtonProps) {
    return <TooltipIconButton
        variant="ghost"
        icon={<ArrowLeftRight size={16} aria-hidden="true" />}
        aria-label="파일 바꾸기"
        tooltip="파일 바꾸기"
        disabled={disabled}
        onClick={onReplace}
    />;
}
