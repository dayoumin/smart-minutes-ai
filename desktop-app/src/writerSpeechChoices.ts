import { useSyncExternalStore } from 'react';
import type { AnalysisResumeDraft } from './analysisResumeDrafts';

export type SpeechModel = NonNullable<AnalysisResumeDraft['sttModel']>;
export type Choice<T extends string> = { id: T; label: string; fullName: string };

type SpeechChoice = Choice<SpeechModel> & {
    /** Model key in the engine's status and download APIs. */
    engineKey: string;
    description: string;
    size: string;
};

/**
 * The one place for the name, description, size and order of every speech model on screen.
 * Descriptions follow the comparisons in docs/audio-performance-improvement-log.md.
 * Adding, replacing or removing a model: follow docs/speech-model-change.md.
 */
export const speechChoices = [
    { id: 'cohere-transcribe-2.0-nano', engineKey: 'stt_cohere_nano', label: 'Nano', fullName: 'Transcribe 2 Nano', description: '빠르게 받아쓰기', size: '0.9 GB' },
    { id: 'faster-whisper-large-v3', engineKey: 'stt_faster_whisper', label: 'Whisper', fullName: 'Whisper large-v3', description: '정확하게 받아쓰기', size: '3.1 GB' },
    { id: 'cohere-transcribe-2.0', engineKey: 'stt_cohere_full', label: 'Transcribe 2', fullName: 'Cohere Transcribe 2', description: 'Nano보다 느리고 정확함', size: '4.3 GB' },
] as const satisfies readonly SpeechChoice[];

export type SpeechModelKey = typeof speechChoices[number]['engineKey'];
const whisperChoice = speechChoices.find(choice => choice.id === 'faster-whisper-large-v3')!;
/** An id this version does not know is shown as Whisper. */
export const getSpeechChoice = (id: string) => speechChoices.find(choice => choice.id === id) ?? whisperChoice;
export const findSpeechChoice = (engineKey: string) => speechChoices.find(choice => choice.engineKey === engineKey);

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

export function getDefaultSpeechModel({ nanoInstalled, whisperInstalled, fullInstalled, nanoDownloadable, whisperDownloadable, preferred }: {
    nanoInstalled: boolean;
    whisperInstalled: boolean;
    fullInstalled: boolean;
    nanoDownloadable?: boolean;
    whisperDownloadable?: boolean;
    preferred?: SpeechModel | null;
}): SpeechModel {
    if ((preferred === 'cohere-transcribe-2.0-nano' && nanoInstalled)
        || (preferred === 'faster-whisper-large-v3' && whisperInstalled)
        || (preferred === 'cohere-transcribe-2.0' && fullInstalled)) return preferred;
    if (nanoInstalled || (!whisperInstalled && !fullInstalled && !whisperDownloadable && nanoDownloadable)) return 'cohere-transcribe-2.0-nano';
    return fullInstalled ? 'cohere-transcribe-2.0' : 'faster-whisper-large-v3';
}
