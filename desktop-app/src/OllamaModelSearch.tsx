import React from 'react';
import { Loader2, Search } from 'lucide-react';
import { TooltipIconButton } from './components/common';

interface OllamaModelSearchProps {
    value: string;
    inputRef: React.Ref<HTMLInputElement>;
    onChange: (value: string) => void;
    onSearch: () => void;
    searching: boolean;
}

/** Search only. Registration, downloads and selection belong to their own steps. */
export const OllamaModelSearch: React.FC<OllamaModelSearchProps> = ({ value, inputRef, onChange, onSearch, searching }) => (
    <form className="settings-model-search" onSubmit={event => { event.preventDefault(); onSearch(); }}>
        <input ref={inputRef} aria-label="요약 모델 검색" value={value}
            onChange={event => onChange(event.target.value)} placeholder="모델 검색"
            maxLength={128} className="input-field" />
        <TooltipIconButton type="submit" tooltipSide="left" variant="outline" className="h-9 w-9"
            disabled={!value.trim() || searching} aria-label="검색" tooltip="요약 모델 검색"
            icon={searching ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Search size={16} aria-hidden="true" />} />
    </form>
);
