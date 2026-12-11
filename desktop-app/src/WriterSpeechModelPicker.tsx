import { useId } from 'react';
import { ChevronDown } from 'lucide-react';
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
    const selectId = useId();
    const selectedInstalled = value === 'cohere-transcribe-2.0-nano' ? nanoInstalled : whisperInstalled;
    const selectedName = value === 'cohere-transcribe-2.0-nano' ? 'Transcribe 2 Nano' : 'Whisper large-v3';
    const canChoose = !disabled && (whisperInstalled || nanoInstalled) && (!selectedInstalled || (whisperInstalled && nanoInstalled));
    if (!canChoose) {
        return (
            <div className="writer-model-picker">
                <span>음성 인식 모델</span>
                <span className="writer-model-current">{selectedInstalled ? selectedName : `${selectedName} · 미설치`}</span>
                {!selectedInstalled && onOpenModelSettings && (
                    <Button variant="outline" className="h-9 shrink-0 px-3" data-settings-focus-fallback
                        onClick={onOpenModelSettings}>
                        모델 설정
                    </Button>
                )}
            </div>
        );
    }

    return (
        <div className="writer-model-picker">
            <label htmlFor={selectId}>음성 인식 모델</label>
            <div className="writer-model-select">
                <select id={selectId} value={selectedInstalled ? value : ''} data-settings-focus-fallback
                    onChange={event => {
                        const model = event.target.value;
                        if (model === 'faster-whisper-large-v3' && whisperInstalled) onChange(model);
                        if (model === 'cohere-transcribe-2.0-nano' && nanoInstalled) onChange(model);
                    }}>
                    {!selectedInstalled && <option value="" disabled>선택한 모델을 쓸 수 없음</option>}
                    {whisperInstalled && <option value="faster-whisper-large-v3">Whisper large-v3</option>}
                    {nanoInstalled && <option value="cohere-transcribe-2.0-nano">Transcribe 2 Nano</option>}
                </select>
                <ChevronDown size={16} aria-hidden="true" />
            </div>
        </div>
    );
}
