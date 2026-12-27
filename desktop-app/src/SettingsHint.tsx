import React, { useId } from 'react';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';
import { useTooltip } from './components/common';

const measure = (target: HTMLElement) => {
    const rect = target.getBoundingClientRect();
    return { left: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom, width: window.innerWidth, height: window.innerHeight };
};
// Reading on by keyboard may scroll the settings; the explanation follows while its control is in view.
const keepOnScroll = (target: HTMLElement) => {
    const bounds = target.closest('.settings-content')?.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    return document.activeElement === target && !!bounds && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
};

/** Optional explanation without moving the settings layout or toggling its label. */
export const SettingsHint: React.FC<{ label: string; text: string; keepInDialog?: boolean }> = ({ label, text, keepInDialog }) => {
    const id = useId();
    const { anchor: trigger, measured: anchor, triggerEvents } = useTooltip({ measure, keepOnScroll, pinOnClick: true });
    return <>
        <span role="img" tabIndex={0} className="settings-hint-trigger" aria-label={label + ' 도움말'}
            aria-describedby={anchor ? id : undefined}
            {...triggerEvents}>
            <Info size={14} aria-hidden="true" />
        </span>
        {anchor && createPortal(<span id={id} role="tooltip" className="settings-hint-tooltip"
            style={{ left: 0, top: 0 }}
            ref={node => {
                if (!node) return;
                const space = node.offsetHeight + 16;
                const dialog = keepInDialog ? trigger?.closest('.settings-dialog')?.getBoundingClientRect() : undefined;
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
