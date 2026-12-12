import { Loader2, Trash2, X } from 'lucide-react';
import { TooltipIconButton } from './TooltipIconButton';

interface SelectionActionsProps {
    target: string;
    hasSelection: boolean;
    busy?: boolean;
    deleting?: boolean;
    onDelete: () => void;
    onCancel?: () => void;
}

/** Selection counts belong beside the list. Deletion must still be confirmed. */
export function SelectionActions({ target, hasSelection, busy, deleting, onDelete, onCancel }: SelectionActionsProps) {
    return (
        <div className="flex items-center gap-2" role="group" aria-label={`${target} 선택 작업`}>
            <TooltipIconButton aria-label={`선택한 ${target} 삭제`} tooltip="삭제" tooltipSide={onCancel ? 'top' : 'bottom'}
                className="selection-delete" disabled={!hasSelection || busy || deleting} aria-busy={deleting}
                onClick={onDelete} icon={deleting
                    ? <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                    : <Trash2 size={16} aria-hidden="true" />} />
            {onCancel && <TooltipIconButton variant="ghost" tooltipSide="top" aria-label="선택 취소" tooltip="취소" disabled={busy || deleting}
                onClick={onCancel} icon={<X size={16} aria-hidden="true" />} />}
        </div>
    );
}
