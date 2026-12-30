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
    actionIcon?: React.ReactNode;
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
    actionIcon,
    actionDisabled,
    onAction,
    closeLabel = '알림 닫기',
    announce = tone === 'error' ? 'alert' : 'status',
    onClose,
}) => {
    const root = React.useRef<HTMLDivElement>(null);
    const previousFocus = React.useRef<HTMLElement | null>(null);
    React.useLayoutEffect(() => {
        const toast = root.current;
        return () => {
            if (toast?.contains(document.activeElement) && previousFocus.current?.isConnected) {
                previousFocus.current.focus({ preventScroll: true });
            }
        };
    }, []);

    return (
        // A failed action interrupts (alert); every other result waits its turn (status), like StatusBanner.
        <div
            ref={root}
            onFocusCapture={event => {
                if (event.currentTarget.contains(event.relatedTarget)) return;
                previousFocus.current = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
            }}
            onKeyDown={event => {
                if (!onClose || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }}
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
                    {actionIcon}{actionLabel}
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
};
