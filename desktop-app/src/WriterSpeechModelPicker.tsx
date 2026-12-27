import { useEffect, useId, useState } from 'react';
import { Check } from 'lucide-react';
import { getSpeechChoice, speechChoices, type Choice, type SpeechModel } from './writerSpeechChoices';

function useModelHint() {
    const [active, setActive] = useState<{ key: string; offset: number; below: boolean }>();
    const show = (key: string, element: HTMLElement) => {
        const anchor = element.getBoundingClientRect();
        const grid = element.closest('.writer-model-options')?.getBoundingClientRect() ?? anchor;
        const below = grid.top < 48 || (anchor.top > grid.top + 8 && grid.bottom + 48 < window.innerHeight);
        const offset = below ? grid.bottom - anchor.top : anchor.bottom - grid.top;
        setActive({ key, offset, below });
    };
    const hide = (key: string) => setActive(current => current?.key === key ? undefined : current);
    useEffect(() => {
        if (!active) return;
        const dismiss = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setActive(undefined);
        };
        const close = () => setActive(undefined);
        window.addEventListener('keydown', dismiss);
        window.addEventListener('resize', close);
        window.addEventListener('scroll', close, true);
        return () => {
            window.removeEventListener('keydown', dismiss);
            window.removeEventListener('resize', close);
            window.removeEventListener('scroll', close, true);
        };
    }, [active]);
    return {
        events: (key: string) => ({
            onMouseEnter: (event: React.MouseEvent<HTMLElement>) => show(key, event.currentTarget),
            onMouseLeave: () => hide(key),
            onFocus: (event: React.FocusEvent<HTMLElement>) => show(key, event.currentTarget),
            onBlur: () => hide(key),
        }),
        bubble: (choice: Choice<string>) => active?.key === choice.id &&
            <span role="tooltip" className="action-tooltip writer-model-hint"
                style={active.below ? { top: active.offset } : { bottom: active.offset }}>{choice.fullName}</span>,
    };
}

export function SpeechModelOptions<T extends string>({ choices, value, onChange }: {
    choices: readonly Choice<T>[];
    value: T;
    onChange: (model: T) => void;
}) {
    const groupName = useId();
    const hint = useModelHint();
    return (
        <fieldset className="writer-model-picker">
            <legend>음성 인식 모델</legend>
            {!choices.some(item => item.id === value) && <span className="text-xs text-muted-foreground">모델을 다시 선택해 주세요.</span>}
            <div className="writer-model-options">
                {choices.map(choice => (
                    <label key={choice.id} className="writer-model-option" {...hint.events(choice.id)}>
                        <input type="radio" name={groupName} value={choice.id} checked={value === choice.id}
                            aria-label={choice.fullName} data-settings-focus-fallback onChange={() => onChange(choice.id)} />
                        <Check size={16} strokeWidth={2.5} aria-hidden="true" />
                        {choice.label}
                        {hint.bubble(choice)}
                    </label>
                ))}
            </div>
        </fieldset>
    );
}

interface WriterSpeechModelPickerProps {
    value: SpeechModel;
    whisperInstalled: boolean;
    nanoInstalled: boolean;
    fullInstalled?: boolean;
    modelStatusConfirmed?: boolean;
    disabled?: boolean;
    onChange: (model: SpeechModel) => void;
    onOpenModelSettings?: () => void;
}

export function WriterSpeechModelPicker({
    value, whisperInstalled, nanoInstalled, fullInstalled, modelStatusConfirmed = true, disabled, onChange, onOpenModelSettings,
}: WriterSpeechModelPickerProps) {
    const hint = useModelHint();
    const statusDescriptionId = useId();
    const installed: Record<SpeechModel, boolean | undefined> = {
        'cohere-transcribe-2.0-nano': nanoInstalled,
        'faster-whisper-large-v3': whisperInstalled,
        'cohere-transcribe-2.0': fullInstalled,
    };
    const selected = getSpeechChoice(value);
    const choices = speechChoices.filter(item => installed[item.id]);
    const selectedInstalled = choices.includes(selected);
    const showSelectedCheck = selectedInstalled && modelStatusConfirmed;
    // The writer's download row owns initial setup. A draft still needs its original model.
    if (!choices.length && !disabled) return null;
    if (disabled) {
        return (
            <fieldset className="writer-model-picker">
                <legend>음성 인식 모델</legend>
                <div className="writer-model-options">
                    <span key={value} className="writer-model-option writer-model-current" data-installed={selectedInstalled} tabIndex={0} role="group"
                        aria-label={selectedInstalled ? selected.fullName + (modelStatusConfirmed ? '' : ' · 설치 확인 필요') : selected.fullName + ' · 미설치'} {...hint.events(value)}>
                        {showSelectedCheck && <Check size={16} strokeWidth={2.5} aria-hidden="true" />}
                        <span>{selected.label}{!selectedInstalled && ' · 미설치'}</span>
                        {hint.bubble(selected)}
                    </span>
                    {!selectedInstalled && onOpenModelSettings && (
                        <button type="button" className="writer-model-option" data-settings-focus-fallback
                            onClick={onOpenModelSettings}>
                            모델 설정
                        </button>
                    )}
                </div>
            </fieldset>
        );
    }

    return <label className="writer-model-select">
        <span className="writer-model-select-label">음성 인식</span>
        <span className="writer-model-select-value">
            {showSelectedCheck && <Check size={16} aria-hidden="true" className="writer-model-select-check" />}
            <select aria-label="음성 인식 모델" data-settings-focus-fallback data-selected-installed={selectedInstalled}
                aria-describedby={selectedInstalled ? statusDescriptionId : undefined}
                value={selectedInstalled ? value : ''} title={selectedInstalled ? selected.fullName : undefined}
                onChange={event => {
                    const choice = choices.find(item => item.id === event.target.value);
                    if (choice) onChange(choice.id);
                    else if (event.target.value === 'settings') onOpenModelSettings?.();
                }}>
                {!selectedInstalled && <option value="" disabled>다시 선택</option>}
                {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                {onOpenModelSettings && <option value="settings">모델 추가…</option>}
            </select>
            {selectedInstalled && <span id={statusDescriptionId} className="sr-only">{selected.fullName} · {modelStatusConfirmed ? '설치된 모델' : '설치 상태 확인 필요'}</span>}
        </span>
    </label>;
}
