import { useSyncExternalStore } from 'react';
import type { AnalysisResumeDraft } from './analysisResumeDrafts';

export type SpeechModel = NonNullable<AnalysisResumeDraft['sttModel']>;
export type Choice<T extends string> = { id: T; label: string; fullName: string };

export const speechChoices = [
    { id: 'cohere-transcribe-2.0-nano', label: 'Nano', fullName: 'Transcribe 2 Nano' },
    { id: 'faster-whisper-large-v3', label: 'Whisper', fullName: 'Whisper large-v3' },
    { id: 'cohere-transcribe-2.0', label: 'Transcribe 2', fullName: 'Cohere Transcribe 2' },
] as const satisfies readonly Choice<SpeechModel>[];

const speechModelStorageKey = 'smart-minutes-default-speech-model';
const speechModelChangeEvent = `${speechModelStorageKey}:changed`;
const noSpeechModelPreference = () => null;

function readSpeechModelPreference(): SpeechModel | null {
    try {
        const value = window.localStorage.getItem(speechModelStorageKey);
        return speechChoices.find(choice => choice.id === value)?.id ?? null;
    } catch {
        return null;
    }
}

function subscribeToSpeechModelPreference(notify: () => void) {
    const onStorage = (event: StorageEvent) => {
        if (event.key === speechModelStorageKey || event.key === null) notify();
    };
    window.addEventListener(speechModelChangeEvent, notify);
    window.addEventListener('storage', onStorage);
    return () => {
        window.removeEventListener(speechModelChangeEvent, notify);
        window.removeEventListener('storage', onStorage);
    };
}

export const useSpeechModelPreference = () => useSyncExternalStore(
    subscribeToSpeechModelPreference, readSpeechModelPreference, noSpeechModelPreference,
);

export function saveSpeechModelPreference(model: SpeechModel | null) {
    if (model === null) window.localStorage.removeItem(speechModelStorageKey);
    else window.localStorage.setItem(speechModelStorageKey, model);
    window.dispatchEvent(new Event(speechModelChangeEvent));
}

export function getDefaultSpeechModel({ nanoInstalled, whisperInstalled, fullInstalled, nanoDownloadable, preferred }: {
    nanoInstalled: boolean;
    whisperInstalled: boolean;
    fullInstalled: boolean;
    nanoDownloadable?: boolean;
    preferred?: SpeechModel | null;
}): SpeechModel {
    if ((preferred === 'cohere-transcribe-2.0-nano' && nanoInstalled)
        || (preferred === 'faster-whisper-large-v3' && whisperInstalled)
        || (preferred === 'cohere-transcribe-2.0' && fullInstalled)) return preferred;
    if (nanoInstalled || (!whisperInstalled && !fullInstalled && nanoDownloadable)) return 'cohere-transcribe-2.0-nano';
    return fullInstalled ? 'cohere-transcribe-2.0' : 'faster-whisper-large-v3';
}
