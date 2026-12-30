import { useId, useRef, useState } from 'react';
import { ArrowLeft, Check, History, X } from 'lucide-react';
import { Button, IconButton, TooltipIconButton } from './components/common';
import type { SummaryRevision } from './meetingRepository';

export interface SummaryChoice {
    id: string;
    ai: boolean;
    label: string;
    revision: SummaryRevision;
}

function savedTime(iso?: string) {
    if (!iso || !Number.isFinite(Date.parse(iso))) return '';
    return new Date(iso).toLocaleString('ko-KR', {
        month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
}

export function SummaryHistory({ choices, selected, onSelect, disabled }: {
    choices: SummaryChoice[];
    selected: SummaryChoice;
    onSelect: (id: string) => void;
    disabled: boolean;
}) {
    const panel = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const id = useId();
    const [open, setOpen] = useState(false);
    const close = () => {
        panel.current?.hidePopover();
        trigger.current?.focus();
    };
    const select = (value: string) => {
        onSelect(value);
        close();
    };
    return <div className="flex items-center gap-2 pb-2 text-sm">
        <div className="min-w-0 flex-1">
            <strong>{selected.label}</strong>
            {selected.id !== 'current' && <span className="ml-2">미리보기 {savedTime(selected.revision.savedAt)}</span>}
            {selected.ai && <p className="mt-1 text-sm">로컬 AI가 내용을 빠뜨리거나 잘못 요약할 수 있습니다. 대화록과 대조해 주세요.</p>}
        </div>
        {selected.id !== 'current' && <Button variant="ghost" disabled={disabled} onClick={() => select('current')}><ArrowLeft size={16} aria-hidden="true" />현재로 돌아가기</Button>}
        <TooltipIconButton ref={trigger} aria-label="요약 이력" tooltip="요약 이력" icon={<History size={17} />}
            disabled={disabled} popoverTarget={id} onClick={event => {
                const node = panel.current;
                if (!node) return;
                const rect = event.currentTarget.getBoundingClientRect();
                node.style.right = Math.max(12, window.innerWidth - rect.right) + 'px';
                node.style.top = Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 420)) + 'px';
            }} />
        <div ref={panel} id={id} popover="auto" role="dialog" aria-label="요약 이력" className="summary-history"
            onToggle={event => setOpen(event.currentTarget.matches(':popover-open'))}>
            <div className="flex items-center justify-between px-3 pt-2">
                <strong>요약 이력</strong>
                <IconButton aria-label="이력 닫기" icon={<X size={16} />} onClick={close} />
            </div>
            <p className="px-3 pb-2 text-xs">AI와 사용자별로 이전 10개까지 보관합니다.</p>
            <div className="overflow-y-auto px-1 pb-1">
                {open && choices.map(choice => <button key={choice.id} type="button"
                    className="summary-history-item" aria-pressed={selected.id === choice.id}
                    disabled={disabled} onClick={() => select(choice.id)}>
                    <span className="flex items-center gap-2">
                        <strong>{choice.label}</strong>
                        {choice.id === 'current' && <span>현재</span>}
                        <span className="ml-auto text-xs">{savedTime(choice.revision.savedAt)}</span>
                        {choice.id === selected.id && <Check size={14} />}
                    </span>
                    <span className="block truncate text-xs">{choice.revision.summary}</span>
                </button>)}
            </div>
        </div>
    </div>;
}
