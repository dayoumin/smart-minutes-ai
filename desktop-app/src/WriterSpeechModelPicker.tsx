import { useId } from 'react';
import { Check } from 'lucide-react';
import type { AnalysisResumeDraft } from './analysisResumeDrafts';
import { Button } from './components/common';

type SpeechModel = NonNullable<AnalysisResumeDraft['sttModel']>;

interface WriterSpeechModelPickerProps {
    value: SpeechModel;
    whisperInstalled: boolean;
    nanoInstalled: boolean;
    disabled?: boolean;
    onChange: (model: SpeechModel) => void;
    onOpenModelSettings?: () => void;
}

export function WriterSpeechModelPicker({
    value, whisperInstalled, nanoInstalled, disabled, onChange, onOpenModelSettings,
}: WriterSpeechModelPickerProps) {
    const groupName = useId();
    const selectedInstalled = value === 'cohere-transcribe-2.0-nano' ? nanoInstalled : whisperInstalled;
    const selectedName = value === 'cohere-transcribe-2.0-nano' ? 'Transcribe 2 Nano' : 'Whisper large-v3';
    const canChoose = !disabled && (whisperInstalled || nanoInstalled) && (!selectedInstalled || (whisperInstalled && nanoInstalled));
    if (!canChoose) {
        return (
            <div className="writer-model-picker">
                <span>음성 인식 모델</span>
                <span className="writer-model-current">{selectedInstalled ? selectedName : `${selectedName} · 미설치`}</span>
                {(!selectedInstalled || !disabled) && onOpenModelSettings && (
                    <Button variant="outline" className="h-9 shrink-0 px-3" data-settings-focus-fallback
                        onClick={onOpenModelSettings}>
                        {selectedInstalled ? (nanoInstalled ? 'Whisper 설정' : 'Nano 설정') : '모델 설정'}
                    </Button>
                )}
            </div>
        );
    }

    return (
        <fieldset className="writer-model-picker">
            <legend>음성 인식 모델</legend>
            {!selectedInstalled && <span className="text-xs text-muted-foreground">모델을 다시 선택해 주세요.</span>}
            <div className="writer-model-options">
                {([
                    ['cohere-transcribe-2.0-nano', 'Transcribe 2 Nano', nanoInstalled],
                    ['faster-whisper-large-v3', 'Whisper large-v3', whisperInstalled],
                ] as const).map(([model, label, installed]) => installed && (
                    <label key={model} className="writer-model-option">
                        <input type="radio" name={groupName} value={model} checked={value === model}
                            data-settings-focus-fallback onChange={() => onChange(model)} />
                        <Check size={16} strokeWidth={2.5} aria-hidden="true" />
                        {label}
                    </label>
                ))}
            </div>
        </fieldset>
    );
}
