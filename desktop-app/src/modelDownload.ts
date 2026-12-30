import { localEngineClient } from './localEngineClient';
import { requestFiniteEngineJson } from './localEngineClientCore';

export interface ModelDownloadStatus {
    key: string;
    active: boolean;
    status: 'idle' | 'starting' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
    message: string;
    target_path?: string;
    started_at?: string;
    download_id?: string;
    updated_at?: string;
    error?: string;
    downloaded_bytes?: number;
    expected_bytes?: number;
    progress_percent?: number | null;
    eta_seconds?: number | null;
    cancel_requested?: boolean;
    can_resume?: boolean;
}

export interface SpeechModelDownload {
    checkingPreviousDownload?: boolean;
    status: ModelDownloadStatus | null;
    /** The engine's latest answer, also when it is about a model that is no longer selected. */
    lastStatus: ModelDownloadStatus | null;
    lastStatusCheckedAt: number;
    pending: boolean;
    error: string;
    toggle: (stop?: boolean, onStartAccepted?: (status: ModelDownloadStatus) => void) => Promise<void>;
}

export const isLocalSummaryModel = (model?: string): boolean => {
    const value = (model || '').trim();
    return Boolean(value && (
        value.startsWith('.') || value.includes('\\') || /^[A-Za-z]:/.test(value)
        || value.endsWith('.gguf') || value.endsWith('.bin')
    ));
};

export const isOllamaSummaryModel = (model?: string): boolean => Boolean(model && !isLocalSummaryModel(model));

export const getSpeechModelDownloadControls = (download?: Pick<SpeechModelDownload, 'status' | 'pending' | 'error'>) => {
    const status = download?.status;
    const active = Boolean(status?.active);
    const pending = Boolean(download?.pending || status?.status === 'cancelling');
    const failed = Boolean(download?.error || status?.status === 'failed');
    const label = active ? '중지' : status?.can_resume ? '이어받기' : failed || status?.status === 'cancelled' ? '다시 받기' : '모델 받기';
    return { active, pending, failed, label };
};

export const getModelDownloadStatus = (key: string, signal?: AbortSignal) =>
    requestFiniteEngineJson(localEngineClient, `/api/models/download-status?key=${encodeURIComponent(key)}`, { signal }, 20_000);

export const requestModelDownload = (key: string, stop = false, signal?: AbortSignal) =>
    requestFiniteEngineJson(localEngineClient, stop ? '/api/models/download/stop' : '/api/models/download', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }), signal,
    }, 20_000);

export const requestSummaryRuntimeDownload = (signal: AbortSignal, speechDownloadId?: string) =>
    requestFiniteEngineJson(localEngineClient, `/api/models/ollama/runtime/download${speechDownloadId
        ? `?speech_download_id=${encodeURIComponent(speechDownloadId)}` : ''}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    }, 20_000);
