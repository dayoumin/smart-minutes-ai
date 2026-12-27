import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconButton, type IconButtonProps } from './IconButton';
import { useTooltip } from './useTooltip';

export interface TooltipIconButtonProps extends IconButtonProps {
    'aria-label': string;
    tooltip: string;
    tooltipSide?: 'bottom' | 'left' | 'top';
    /** Let Escape also close the surrounding menu or dialog. */
    allowEscapeThrough?: boolean;
}

/** An icon action with the same explanation on hover and keyboard focus. */
export const TooltipIconButton = React.forwardRef<HTMLButtonElement, TooltipIconButtonProps>(({
    tooltip, tooltipSide = 'bottom', allowEscapeThrough = false, onClick, 'aria-describedby': describedBy, ...props
}, ref) => {
    const id = useId();
    const bubble = useRef<HTMLSpanElement>(null);
    const { anchor: trigger, close, triggerEvents, bubbleEvents } = useTooltip({ hideDelay: 150, allowEscapeThrough });
    const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

    useLayoutEffect(() => {
        if (!trigger || !bubble.current) return;
        const reset = () => setPosition(null);
        const anchor = trigger.getBoundingClientRect();
        const width = bubble.current.offsetWidth;
        const height = bubble.current.offsetHeight;
        const below = anchor.bottom + 8;
        const above = anchor.top - height - 8;
        const placeAbove = (tooltipSide === 'top' && above >= 8) || below + height > window.innerHeight - 8;
        if (tooltipSide === 'left' && anchor.left >= width + 16) {
            setPosition({ left: anchor.left - width - 8, top: Math.max(8, Math.min(anchor.top + (anchor.height - height) / 2, window.innerHeight - height - 8)) });
            return reset;
        }
        setPosition({
            left: Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8)),
            top: Math.max(8, placeAbove ? above : below),
        });
        return reset;
    }, [trigger, tooltip, tooltipSide]);

    return <span className="action-tooltip-trigger" {...triggerEvents}>
        <IconButton {...props} ref={ref}
            data-tooltip-allow-escape={allowEscapeThrough || undefined}
            aria-describedby={[describedBy, trigger ? id : ''].filter(Boolean).join(' ') || undefined}
            onClick={event => { close(); onClick?.(event); }} />
        {trigger && createPortal(<span ref={bubble} id={id} role="tooltip" className="action-tooltip" {...bubbleEvents}
            style={position ?? { visibility: 'hidden' }}>{tooltip}</span>, trigger.closest('dialog[open]') ?? document.body)}
    </span>;
});
TooltipIconButton.displayName = 'TooltipIconButton';
