import type { AnalysisResumeDraft } from './analysisResumeDrafts';

export type SpeechModel = NonNullable<AnalysisResumeDraft['sttModel']>;
export type Choice<T extends string> = { id: T; label: string; fullName: string };

export const speechChoices = [
    { id: 'cohere-transcribe-2.0-nano', label: 'Nano', fullName: 'Transcribe 2 Nano' },
    { id: 'faster-whisper-large-v3', label: 'Whisper', fullName: 'Whisper large-v3' },
    { id: 'cohere-transcribe-2.0', label: 'Transcribe 2', fullName: 'Cohere Transcribe 2' },
] as const satisfies readonly Choice<SpeechModel>[];
