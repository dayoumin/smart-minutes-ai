import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';

/** Optional explanation without moving the settings layout or toggling its label. */
export const SettingsHint: React.FC<{ label: string; text: string; keepInDialog?: boolean }> = ({ label, text, keepInDialog }) => {
    const id = useId();
    const [anchor, setAnchor] = useState<{ left: number; top: number; bottom: number; width: number; height: number } | null>(null);
    const triggerRef = useRef<HTMLElement | null>(null);
    const show = useCallback((target: HTMLElement) => {
        triggerRef.current = target;
        const rect = target.getBoundingClientRect();
        setAnchor({ left: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom, width: window.innerWidth, height: window.innerHeight });
    }, []);
    useEffect(() => {
        if (!anchor) return;
        const hide = () => setAnchor(null);
        const scroll = () => {
            const target = triggerRef.current;
            const bounds = target?.closest('.settings-content')?.getBoundingClientRect();
            const rect = target?.getBoundingClientRect();
            if (target && document.activeElement === target && rect && bounds && rect.top >= bounds.top && rect.bottom <= bounds.bottom) show(target);
            else hide();
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            hide();
        };
        const resize = () => { if (window.innerWidth !== anchor.width || window.innerHeight !== anchor.height) hide(); };
        window.addEventListener('keydown', escape, true);
        window.addEventListener('scroll', scroll, true);
        window.addEventListener('resize', resize);
        return () => {
            window.removeEventListener('keydown', escape, true);
            window.removeEventListener('scroll', scroll, true);
            window.removeEventListener('resize', resize);
        };
    }, [anchor, show]);
    return <>
        <span role="img" tabIndex={0} className="settings-hint-trigger" aria-label={label + ' 도움말'}
            aria-describedby={anchor ? id : undefined}
            onMouseEnter={event => show(event.currentTarget)} onMouseLeave={event => { if (document.activeElement !== event.currentTarget) setAnchor(null); }}
            onFocus={event => show(event.currentTarget)} onBlur={event => { if (!event.currentTarget.matches(':hover')) setAnchor(null); }}
            onClick={event => { event.preventDefault(); show(event.currentTarget); }}
            onKeyDown={event => {
                if (event.key === 'Escape' && anchor) { event.preventDefault(); event.stopPropagation(); setAnchor(null); }
            }}>
            <Info size={14} aria-hidden="true" />
        </span>
        {anchor && createPortal(<span id={id} role="tooltip" className="settings-hint-tooltip"
            style={{ left: 0, top: 0 }}
            ref={node => {
                if (!node) return;
                const space = node.offsetHeight + 16;
                const dialog = keepInDialog ? triggerRef.current?.closest('.settings-dialog')?.getBoundingClientRect() : undefined;
                const below = anchor.top < space || (anchor.top - (dialog?.top ?? 0) < space &&
                    (dialog?.bottom ?? anchor.height) - anchor.bottom >= space);
                node.dataset.below = String(below);
                node.style.top = (below ? anchor.bottom + 8 : anchor.top - node.offsetHeight - 8) + 'px';
                const inset = dialog && dialog.width >= node.offsetWidth + 16 ? dialog : { left: 0, right: anchor.width };
                const left = Math.max(inset.left + 8, Math.min(anchor.left - node.offsetWidth / 2, inset.right - node.offsetWidth - 8));
                node.style.left = left + 'px';
                node.style.setProperty('--hint-tip', (anchor.left - left - 1) + 'px');
            }}>{text}</span>, document.body)}
    </>;
};
