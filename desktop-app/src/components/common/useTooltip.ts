import { useCallback, useEffect, useRef, useState, type FocusEvent, type MouseEvent } from 'react';

export interface TooltipOptions<Measured> {
    /** Read the geometry the bubble needs. Runs when it opens and when a scroll keeps it open. */
    measure?: (anchor: HTMLElement) => Measured;
    /** Time for the mouse to reach the bubble. Leave at 0 when the bubble does not take the mouse. */
    hideDelay?: number;
    /** A click also opens the explanation and keeps it until the focus moves on. */
    pinOnClick?: boolean;
    /** Let Escape also close the surrounding menu or dialog. */
    allowEscapeThrough?: boolean;
    /** Return true to follow the anchor instead of closing on a scroll. */
    keepOnScroll?: (anchor: HTMLElement) => boolean;
}

interface OpenTooltip<Measured> { anchor: HTMLElement; measured: Measured | undefined; width: number; height: number }

const reachedByKeyboard = (anchor: HTMLElement) => anchor.matches(':focus-visible') || anchor.querySelector(':focus-visible') !== null;

// A pointer can reach a new hint while keyboard focus stays on the previous action.
let dismissActiveTooltip: (() => void) | undefined;

/**
 * When an explanation opens and closes, for one trigger or for a group that shows one at a time.
 * The mouse opens it and takes it away again; keyboard focus, or a click with pinOnClick, holds it open.
 * It depends on React only. The caller draws and places the bubble.
 */
export function useTooltip<Measured = undefined>({
    measure, hideDelay = 0, pinOnClick = false, allowEscapeThrough = false, keepOnScroll,
}: TooltipOptions<Measured> = {}) {
    const [current, setCurrent] = useState<OpenTooltip<Measured> | null>(null);
    // Asking the browser again on leave is not enough: any key pressed after a click, such as Escape,
    // turns the clicked button into a keyboard-focused one.
    const heldBy = useRef<HTMLElement | null>(null);
    // Enter and leave can both arrive before React draws again, so closing cannot rely on the drawn state.
    const openFor = useRef<HTMLElement | null>(null);
    const hideTimer = useRef<number | null>(null);
    const cancelHide = useCallback(() => {
        if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
        hideTimer.current = null;
    }, []);
    const close = useCallback(function dismiss() {
        if (dismissActiveTooltip === dismiss) dismissActiveTooltip = undefined;
        cancelHide();
        heldBy.current = null;
        openFor.current = null;
        setCurrent(null);
    }, [cancelHide]);
    useEffect(() => () => {
        cancelHide();
        if (dismissActiveTooltip === close) dismissActiveTooltip = undefined;
    }, [cancelHide, close]);

    const show = (anchor: HTMLElement) => {
        if (dismissActiveTooltip !== close) dismissActiveTooltip?.();
        dismissActiveTooltip = close;
        cancelHide();
        openFor.current = anchor;
        setCurrent({ anchor, measured: measure?.(anchor), width: window.innerWidth, height: window.innerHeight });
    };
    const hold = (anchor: HTMLElement) => { heldBy.current = anchor; show(anchor); };
    const leave = (anchor: HTMLElement) => {
        if (heldBy.current === anchor || openFor.current !== anchor) return;
        cancelHide();
        if (hideDelay) hideTimer.current = window.setTimeout(close, hideDelay);
        else close();
    };

    useEffect(() => {
        if (!current) return;
        const { anchor } = current;
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            const focusedActionAllowsEscape = event.target instanceof Element && event.target.closest('[data-tooltip-allow-escape]');
            // A help explanation takes Escape even when focus is still on a dialog's close button.
            if (!allowEscapeThrough && (pinOnClick || !focusedActionAllowsEscape)) {
                event.preventDefault();
                event.stopPropagation();
            }
            close();
        };
        const scroll = () => {
            if (keepOnScroll?.(anchor)) setCurrent({ ...current, measured: measure?.(anchor) });
            else close();
        };
        const resize = () => { if (window.innerWidth !== current.width || window.innerHeight !== current.height) close(); };
        // A focused button that becomes disabled never reports that it lost the focus.
        const press = (event: PointerEvent) => {
            if (event.target instanceof Element && !anchor.contains(event.target) && !event.target.closest('[role="tooltip"]')) close();
        };
        window.addEventListener('keydown', escape, true);
        window.addEventListener('scroll', scroll, true);
        window.addEventListener('resize', resize);
        window.addEventListener('pointerdown', press, true);
        return () => {
            window.removeEventListener('keydown', escape, true);
            window.removeEventListener('scroll', scroll, true);
            window.removeEventListener('resize', resize);
            window.removeEventListener('pointerdown', press, true);
        };
    }, [current, allowEscapeThrough, pinOnClick, keepOnScroll, measure, close]);

    return {
        /** The element being explained, or null while closed. */
        anchor: current?.anchor ?? null,
        measured: current?.measured,
        close,
        /** Spread on the element that is explained, or on a wrapper around it. */
        triggerEvents: {
            onMouseEnter: (event: MouseEvent<HTMLElement>) => show(event.currentTarget),
            onMouseLeave: (event: MouseEvent<HTMLElement>) => leave(event.currentTarget),
            onFocus: (event: FocusEvent<HTMLElement>) => { if (reachedByKeyboard(event.currentTarget)) hold(event.currentTarget); },
            onBlur: (event: FocusEvent<HTMLElement>) => { if (openFor.current === event.currentTarget) close(); },
            ...(pinOnClick && { onClick: (event: MouseEvent<HTMLElement>) => { event.preventDefault(); hold(event.currentTarget); } }),
        },
        /** Spread on a bubble that stays while the mouse is on it. Needs hideDelay. */
        bubbleEvents: {
            onMouseEnter: cancelHide,
            onMouseLeave: () => { if (openFor.current) leave(openFor.current); },
        },
    };
}
