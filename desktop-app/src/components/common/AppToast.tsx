import React from 'react';
import { X } from 'lucide-react';

export type AppToastTone = 'warning' | 'neutral' | 'error' | 'success';

export interface AppToastMessage {
    id: number;
    message: string;
    tone: AppToastTone;
    /** Repeats a failure that stays on its own line or note: closes on its own and is announced politely. */
    echo?: boolean;
}

interface AppToastProps {
    message: string;
    tone?: AppToastTone;
    actionLabel?: string;
    actionDisabled?: boolean;
    onAction?: () => void;
    closeLabel?: string;
    /** Defaults to `alert` for an error and `status` otherwise. Pass `status` when the same failure is already an alert on its own line. */
    announce?: 'alert' | 'status';
    onClose?: () => void;
}

export const AppToast: React.FC<AppToastProps> = ({
    message,
    tone = 'neutral',
    actionLabel,
    actionDisabled,
    onAction,
    closeLabel = '알림 닫기',
    announce = tone === 'error' ? 'alert' : 'status',
    onClose,
}) => (
    // A failed action interrupts (alert); every other result waits its turn (status), like StatusBanner.
    <div
        className={`operation-toast status-${tone}`}
        role={announce}
        aria-live={announce === 'alert' ? 'assertive' : 'polite'}
    >
        <span className="font-semibold">{message}</span>
        {actionLabel && onAction && (
            <button
                type="button"
                className="operation-toast-action"
                aria-disabled={actionDisabled || undefined}
                onClick={actionDisabled ? undefined : onAction}
            >
                {actionLabel}
            </button>
        )}
        {onClose && (
            <button
                type="button"
                className="operation-toast-close"
                aria-label={closeLabel}
                onClick={onClose}
            >
                <X size={14} />
            </button>
        )}
    </div>
);
