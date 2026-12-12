import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconButton, type IconButtonProps } from './IconButton';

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
    const trigger = useRef<HTMLSpanElement>(null);
    const bubble = useRef<HTMLSpanElement>(null);
    const hideTimer = useRef<number | null>(null);
    const [open, setOpen] = useState(false);
    const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
    const cancelHide = () => { if (hideTimer.current !== null) window.clearTimeout(hideTimer.current); hideTimer.current = null; };
    const close = () => { cancelHide(); setOpen(false); setPosition(null); };
    const show = () => { cancelHide(); setOpen(true); };
    const leave = () => {
        if (trigger.current?.contains(document.activeElement)) return;
        cancelHide();
        hideTimer.current = window.setTimeout(close, 150);
    };
    useEffect(() => () => { if (hideTimer.current !== null) window.clearTimeout(hideTimer.current); }, []);

    useLayoutEffect(() => {
        if (!open || !trigger.current || !bubble.current) return;
        const anchor = trigger.current.getBoundingClientRect();
        const width = bubble.current.offsetWidth;
        const height = bubble.current.offsetHeight;
        const below = anchor.bottom + 8;
        const above = anchor.top - height - 8;
        const placeAbove = (tooltipSide === 'top' && above >= 8) || below + height > window.innerHeight - 8;
        if (tooltipSide === 'left' && anchor.left >= width + 16) {
            setPosition({ left: anchor.left - width - 8, top: Math.max(8, Math.min(anchor.top + (anchor.height - height) / 2, window.innerHeight - height - 8)) });
            return;
        }
        setPosition({
            left: Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8)),
            top: Math.max(8, placeAbove ? above : below),
        });
    }, [open, tooltip, tooltipSide]);
    useEffect(() => {
        if (!open) return;
        const hide = () => { setOpen(false); setPosition(null); };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            const focusedActionAllowsEscape = event.target instanceof Element && event.target.closest('[data-tooltip-allow-escape]');
            if (!allowEscapeThrough && !focusedActionAllowsEscape) {
                event.preventDefault();
                event.stopPropagation();
            }
            hide();
        };
        window.addEventListener('scroll', hide, true);
        window.addEventListener('resize', hide);
        window.addEventListener('keydown', escape, true);
        return () => {
            window.removeEventListener('scroll', hide, true);
            window.removeEventListener('resize', hide);
            window.removeEventListener('keydown', escape, true);
        };
    }, [open, allowEscapeThrough]);

    return <span ref={trigger} className="action-tooltip-trigger"
        onMouseEnter={show} onMouseLeave={leave}
        onFocus={show} onBlur={close}>
        <IconButton {...props} ref={ref}
            data-tooltip-allow-escape={allowEscapeThrough || undefined}
            aria-describedby={[describedBy, open ? id : ''].filter(Boolean).join(' ') || undefined}
            onClick={event => { close(); onClick?.(event); }} />
        {open && createPortal(<span ref={bubble} id={id} role="tooltip" className="action-tooltip"
            onMouseEnter={show} onMouseLeave={leave}
            style={position ?? { visibility: 'hidden' }}>{tooltip}</span>, trigger.current?.closest('dialog[open]') ?? document.body)}
    </span>;
});
TooltipIconButton.displayName = 'TooltipIconButton';
