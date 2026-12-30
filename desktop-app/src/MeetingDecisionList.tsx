import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Move, Search, X } from 'lucide-react';
import { IconButton } from './components/common';

export interface DecisionExcerpt {
    before: string;
    match: string;
    after: string;
    original?: string;
    time: string;
    speaker?: string;
}

interface Position { left: number; top: number; maxHeight?: number }

const viewportMargin = 12;

const clampPosition = (position: Position, { width, height }: Pick<DOMRect, 'width' | 'height'>): Position => ({
    ...position,
    left: Math.max(viewportMargin, Math.min(position.left, document.documentElement.clientWidth - width - viewportMargin)),
    top: Math.max(viewportMargin, Math.min(position.top, document.documentElement.clientHeight - height - viewportMargin)),
});

const initialPosition = (anchor: HTMLButtonElement, panel: DOMRect): Position => {
    const row = anchor.closest('li');
    const anchorBounds = (row ?? anchor).getBoundingClientRect();
    const context = [row?.previousElementSibling, row?.nextElementSibling]
        .flatMap(element => element ? [element.getBoundingClientRect()] : []);
    const neighbors = [anchorBounds, ...context];
    const leftEdge = Math.min(...neighbors.map(bounds => bounds.left));
    const rightEdge = Math.max(...neighbors.map(bounds => bounds.right));
    const topEdge = Math.min(...neighbors.map(bounds => bounds.top));
    const bottomEdge = Math.max(...neighbors.map(bounds => bounds.bottom));
    const candidates = [
        { left: anchorBounds.left, top: bottomEdge + viewportMargin },
        { left: anchorBounds.left, top: topEdge - panel.height - viewportMargin },
        { left: rightEdge + viewportMargin, top: anchorBounds.top },
        { left: leftEdge - panel.width - viewportMargin, top: anchorBounds.top },
    ].map(candidate => clampPosition(candidate, panel));
    const overlap = ({ left, top }: Position, bounds: DOMRect) => (
        Math.max(0, Math.min(left + panel.width, bounds.right) - Math.max(left, bounds.left))
        * Math.max(0, Math.min(top + panel.height, bounds.bottom) - Math.max(top, bounds.top))
    );
    const coveredArea = (candidate: Position) => overlap(candidate, anchorBounds) * 3
        + context.reduce((area, bounds) => area + overlap(candidate, bounds), 0);
    const best = candidates.reduce((current, candidate) => coveredArea(candidate) < coveredArea(current) ? candidate : current);
    if (!coveredArea(best)) return best;

    const below = Math.max(viewportMargin, bottomEdge + viewportMargin);
    const above = Math.min(document.documentElement.clientHeight - viewportMargin, topEdge - viewportMargin);
    const belowSpace = document.documentElement.clientHeight - viewportMargin - below;
    const aboveSpace = above - viewportMargin;
    const availableHeight = Math.max(belowSpace, aboveSpace);
    // Keep the controls and a readable part of the quote visible. The quote scrolls inside the panel.
    if (availableHeight < 96) return best;
    const height = Math.min(panel.height, availableHeight);
    return clampPosition({ left: anchorBounds.left, top: belowSpace >= aboveSpace ? below : above - height,
        maxHeight: height }, { width: panel.width, height });
};

const moveDirection: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

function ExcerptPopup({ id, anchor, excerpt, onClose }: {
    id: string;
    anchor: HTMLButtonElement;
    excerpt: DecisionExcerpt;
    onClose: () => void;
}) {
    const panel = useRef<HTMLElement>(null);
    const moveButton = useRef<HTMLButtonElement>(null);
    const quote = useRef<HTMLDivElement>(null);
    const highlight = useRef<HTMLElement>(null);
    const drag = useRef<{ id: number; clientX: number; clientY: number; origin: Position } | null>(null);
    const [position, setPosition] = useState<Position>({ left: 0, top: 0 });

    useLayoutEffect(() => {
        const element = panel.current;
        if (!element) return;
        setPosition(initialPosition(anchor, element.getBoundingClientRect()));
        moveButton.current?.focus({ preventScroll: true });
        const clampToViewport = () => setPosition(current => {
            const next = clampPosition(current, element.getBoundingClientRect());
            return next.left === current.left && next.top === current.top ? current : next;
        });
        const observer = new ResizeObserver(clampToViewport);
        observer.observe(element);
        window.addEventListener('resize', clampToViewport);
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', clampToViewport);
        };
    }, [anchor]);

    useLayoutEffect(() => {
        const container = quote.current;
        if (!container || !highlight.current) return;
        const bounds = container.getBoundingClientRect();
        const match = highlight.current.getBoundingClientRect();
        if (match.top < bounds.top || match.bottom > bounds.bottom) {
            container.scrollTop += match.top - bounds.top - 8;
        }
    }, [excerpt, position.maxHeight]);

    useEffect(() => {
        const dismissOutside = (event: globalThis.PointerEvent) => {
            const target = event.target;
            if (target instanceof Node && !panel.current?.contains(target) && !anchor.contains(target)) onClose();
        };
        document.addEventListener('pointerdown', dismissOutside, true);
        return () => document.removeEventListener('pointerdown', dismissOutside, true);
    }, [anchor, onClose]);

    const closeWithFocus = () => {
        onClose();
        if (anchor.isConnected) anchor.focus({ preventScroll: true });
    };

    const beginDrag = (event: PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0 || !event.isPrimary) return;
        drag.current = { id: event.pointerId, clientX: event.clientX, clientY: event.clientY, origin: position };
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    return createPortal(
        <section ref={panel} id={id} role="dialog" aria-labelledby={`${id}-title`} className="floating-panel detail-excerpt-popup"
            style={{ ...position, maxHeight: position.maxHeight ? `min(${position.maxHeight}px, calc(100dvh - 24px))` : undefined }}
            onBlur={event => {
                if (event.relatedTarget !== anchor && !event.currentTarget.contains(event.relatedTarget)) onClose();
            }} onKeyDown={event => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                closeWithFocus();
            }}>
            <header className="detail-excerpt-header">
                <button ref={moveButton} type="button" className="detail-excerpt-move"
                    aria-labelledby={`${id}-title ${id}-move-label`} aria-describedby={`${id}-move-help`} title="팝업 이동"
                    onPointerDown={beginDrag}
                    onPointerMove={event => {
                        const current = drag.current;
                        const bounds = panel.current?.getBoundingClientRect();
                        if (!current || current.id !== event.pointerId || !bounds) return;
                        setPosition(clampPosition({
                            ...current.origin,
                            left: current.origin.left + event.clientX - current.clientX,
                            top: current.origin.top + event.clientY - current.clientY,
                        }, bounds));
                    }}
                    onLostPointerCapture={() => { drag.current = null; }}
                    onKeyDown={event => {
                        const direction = moveDirection[event.key];
                        const bounds = panel.current?.getBoundingClientRect();
                        if (!Array.isArray(direction) || !bounds) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const step = event.shiftKey ? 48 : 16;
                        setPosition(current => clampPosition({
                            ...current,
                            left: current.left + direction[0] * step,
                            top: current.top + direction[1] * step,
                        }, bounds));
                    }}>
                    <Move size={16} aria-hidden="true" />
                    <span id={`${id}-title`}>대화록에서 찾은 문구</span>
                    <span id={`${id}-move-label`} className="sr-only">팝업 이동</span>
                </button>
                <span id={`${id}-move-help`} className="sr-only">방향키로 팝업을 옮길 수 있습니다.</span>
                <IconButton variant="ghost" className="h-8 w-8 shrink-0" icon={<X size={16} aria-hidden="true" />}
                    aria-label="팝업 닫기" title="팝업 닫기" onClick={closeWithFocus} />
            </header>
            <div className="detail-excerpt-meta">
                <span>{excerpt.time}</span>
                {excerpt.speaker && <span>{excerpt.speaker}</span>}
            </div>
            <div ref={quote} className="detail-excerpt-content" tabIndex={0} role="region" aria-label="대화록 인용">
                <blockquote>
                    {excerpt.before}
                    <strong ref={highlight} className="underline underline-offset-2" title={excerpt.original ? `원문: ${excerpt.original}` : undefined}>{excerpt.match}</strong>
                    {excerpt.after}
                </blockquote>
            </div>
        </section>, document.body,
    );
}

export function MeetingDecisionList({ decisions, excerpts, renderDecision }: {
    decisions: string[];
    excerpts: Map<string, DecisionExcerpt>;
    renderDecision: (decision: string) => ReactNode;
}) {
    const id = useId();
    const [active, setActive] = useState<{ index: number; decision: string; anchor: HTMLButtonElement } | null>(null);
    const activeExcerpt = active && decisions[active.index] === active.decision ? excerpts.get(active.decision) : undefined;
    return (
        <>
            <ul className="detail-list">
                {decisions.map((decision, index) => (
                    <li key={`${decision}-${index}`}>
                        {renderDecision(decision)}
                        {excerpts.has(decision) && (
                            <button type="button" className="detail-excerpt-trigger" aria-haspopup="dialog"
                                aria-expanded={Boolean(activeExcerpt && active?.index === index)}
                                aria-controls={activeExcerpt && active?.index === index ? id : undefined}
                                onKeyDown={event => {
                                    if (event.key !== 'Escape' || !activeExcerpt || active?.index !== index) return;
                                    event.stopPropagation();
                                    setActive(null);
                                }}
                                onClick={event => setActive(activeExcerpt && active?.index === index
                                    ? null : { index, decision, anchor: event.currentTarget })}>
                                <Search size={15} aria-hidden="true" />대화록에서 같은 문구 보기
                            </button>
                        )}
                    </li>
                ))}
            </ul>
            {active && activeExcerpt && <ExcerptPopup key={active.index} id={id} anchor={active.anchor}
                excerpt={activeExcerpt} onClose={() => setActive(null)} />}
        </>
    );
}
