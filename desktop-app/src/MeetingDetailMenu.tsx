import { ChevronDown, ChevronLeft, Check, Settings2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from './components/common';

type Choice<T extends string> = { value: T; label: string };
type ManagementAction = { label: string; icon: ReactNode; onSelect: () => void; disabled?: boolean; danger?: boolean };

interface Props<T extends string> {
    id: string;
    label: string;
    choices: Choice<T>[];
    value: T;
    onSelect: (value: T) => void;
    disabled?: boolean;
    management?: { actions: ManagementAction[]; note?: string };
}

function fitMenu(anchor: HTMLElement, menu: HTMLElement) {
    const anchorBounds = anchor.getBoundingClientRect();
    const workspace = anchor.closest('.barorok-workspace')?.getBoundingClientRect();
    const gap = 6;
    const edge = 8;
    const visibleTop = Math.max(0, workspace?.top ?? 0);
    const visibleBottom = Math.min(window.innerHeight, workspace?.bottom ?? window.innerHeight);
    if (anchorBounds.bottom <= visibleTop || anchorBounds.top >= visibleBottom) return false;
    const above = anchorBounds.top - visibleTop - gap - edge;
    const below = visibleBottom - anchorBounds.bottom - gap - edge;
    const preferredHeight = Math.min(320, menu.scrollHeight + menu.offsetHeight - menu.clientHeight);
    const opensAbove = below < preferredHeight && above > below;
    menu.dataset.placement = opensAbove ? 'above' : 'below';
    menu.style.maxHeight = `${Math.max(0, Math.min(320, opensAbove ? above : below))}px`;
    return true;
}

export function MeetingDetailMenu<T extends string>({ id, label, choices, value, onSelect, disabled, management }: Props<T>) {
    const [page, setPage] = useState<'choices' | 'management' | null>(null);
    const wrapper = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const firstFocus = useRef<'current' | 'last' | 'manage'>('current');
    const expanded = page !== null && !disabled;
    const managementOnly = management && choices.length === 1;
    const rootPage = managementOnly ? 'management' : 'choices';
    const currentLabel = managementOnly ? '양식 관리' : choices.find(choice => choice.value === value)?.label ?? label;
    const availableItems = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);

    const dismiss = (returnFocus = false) => {
        setPage(null);
        if (returnFocus) trigger.current?.focus();
    };

    useLayoutEffect(() => {
        const anchor = trigger.current;
        const popup = menu.current;
        if (!expanded || !anchor || !popup) return;
        const updatePlacement = (event?: Event) => {
            if (event?.type === 'scroll' && event.target instanceof Node && popup.contains(event.target)) return true;
            const anchorVisible = fitMenu(anchor, popup);
            if (!anchorVisible) setPage(null);
            return anchorVisible;
        };
        if (!updatePlacement()) return;
        const items = Array.from(popup.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const destination = firstFocus.current === 'last' ? items.at(-1)
            : firstFocus.current === 'manage' ? items.find(item => item.hasAttribute('data-menu-management'))
                : items.find(item => item.getAttribute('aria-checked') === 'true' || item.hasAttribute('data-menu-first-action'));
        (destination ?? items[0])?.focus();
        window.addEventListener('resize', updatePlacement);
        window.addEventListener('scroll', updatePlacement, true);
        return () => {
            window.removeEventListener('resize', updatePlacement);
            window.removeEventListener('scroll', updatePlacement, true);
        };
    }, [expanded, page]);

    useEffect(() => {
        if (disabled) setPage(null);
    }, [disabled]);

    useEffect(() => {
        if (!expanded) return;
        const outsidePointer = (event: PointerEvent) => {
            if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setPage(null);
        };
        document.addEventListener('pointerdown', outsidePointer, true);
        return () => document.removeEventListener('pointerdown', outsidePointer, true);
    }, [expanded]);

    const handleMenuKeys = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
            }
            dismiss(true);
            return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const items = availableItems();
        if (!items.length) return;
        event.preventDefault();
        const focused = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === 'Home') items[0].focus();
        else if (event.key === 'End') items.at(-1)?.focus();
        else if (event.key === 'ArrowUp') items[focused <= 0 ? items.length - 1 : focused - 1].focus();
        else items[(focused + 1) % items.length].focus();
    };

    return (
        <div className="detail-context-menu-wrap detail-choice-menu" ref={wrapper}
            onBlur={event => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) dismiss();
            }}>
            <Button ref={trigger} type="button" id={id} variant="outline" className="detail-context-button detail-choice-trigger"
                aria-label={currentLabel === label ? label : `${label} · ${currentLabel}`}
                title={currentLabel}
                aria-haspopup="menu" aria-expanded={expanded} aria-controls={expanded ? `${id}-menu` : undefined}
                disabled={disabled}
                onClick={() => {
                    firstFocus.current = 'current';
                    setPage(current => current ? null : rootPage);
                }} onKeyDown={event => {
                    if (expanded || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
                    event.preventDefault();
                    firstFocus.current = event.key === 'ArrowUp' ? 'last' : 'current';
                    setPage(rootPage);
                }}>
                {managementOnly && <Settings2 size={15} aria-hidden="true" />}
                <span className="truncate">{currentLabel}</span>
                {!managementOnly && <ChevronDown size={15} aria-hidden="true" className="shrink-0" />}
            </Button>
            {expanded && (
                <div ref={menu} id={`${id}-menu`} className="detail-context-menu detail-choice-options" role="menu"
                    aria-label={page === 'management' ? '양식 관리' : label} onKeyDown={handleMenuKeys}>
                    {page === 'management' && management ? (
                        <>
                            {!managementOnly && <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
                                firstFocus.current = 'manage';
                                setPage('choices');
                            }}><ChevronLeft size={15} aria-hidden="true" /> 양식 목록</button>}
                            {!managementOnly && <div className="detail-choice-divider" role="separator" />}
                            {management.actions.map((action, index) => (
                                <button key={action.label} type="button" role="menuitem" tabIndex={-1}
                                    data-menu-first-action={index === 0 ? '' : undefined} disabled={action.disabled}
                                    className={action.danger ? 'detail-context-menu-danger' : undefined}
                                    onClick={() => { dismiss(true); action.onSelect(); }}>
                                    {action.icon}{action.label}
                                </button>
                            ))}
                            {management.note && <div className="detail-context-menu-note" role="presentation">{management.note}</div>}
                        </>
                    ) : (
                        <>
                            {choices.map(choice => (
                                <button key={choice.value} type="button" role="menuitemradio" aria-checked={choice.value === value}
                                    tabIndex={-1} onClick={() => { dismiss(true); if (choice.value !== value) onSelect(choice.value); }}>
                                    <span className="min-w-0 flex-1 truncate" title={choice.label}>{choice.label}</span>
                                    {choice.value === value && <Check className="text-primary" size={15} aria-hidden="true" />}
                                </button>
                            ))}
                            {management && (
                                <>
                                    <div className="detail-choice-divider" role="separator" />
                                    <button type="button" role="menuitem" tabIndex={-1} data-menu-management onClick={() => {
                                        firstFocus.current = 'current';
                                        setPage('management');
                                    }}><Settings2 size={15} aria-hidden="true" /> 양식 관리</button>
                                </>
                            )}
                        </>
                    )}
                </div>
            )}
        </div>
    );
}
