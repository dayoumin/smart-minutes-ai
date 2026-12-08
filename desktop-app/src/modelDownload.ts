import { localEngineClient } from './localEngineClient';
import { requestFiniteEngineJson } from './localEngineClientCore';

export interface ModelDownloadStatus {
    key: string;
    active: boolean;
    status: 'idle' | 'starting' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
    message: string;
    target_path?: string;
    started_at?: string;
    updated_at?: string;
    error?: string;
    downloaded_bytes?: number;
    expected_bytes?: number;
    progress_percent?: number | null;
    eta_seconds?: number | null;
    cancel_requested?: boolean;
    can_resume?: boolean;
}

export const getModelDownloadStatus = (key: string, signal?: AbortSignal) =>
    requestFiniteEngineJson(localEngineClient, `/api/models/download-status?key=${encodeURIComponent(key)}`, { signal }, 20_000);

export const requestModelDownload = (key: string, stop = false, signal?: AbortSignal) =>
    requestFiniteEngineJson(localEngineClient, stop ? '/api/models/download/stop' : '/api/models/download', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }), signal,
    }, 20_000);
