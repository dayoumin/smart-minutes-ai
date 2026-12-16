import { localEngineClient } from './localEngineClient';
import { requestFiniteEngineJson } from './localEngineClientCore';

export interface SummaryModelOption {
    model?: string;
    label?: string;
    description?: string;
    size?: string;
    url?: string;
    command?: string;
    source?: 'recommended' | 'user' | 'installed' | 'configured';
    managed_by_app?: boolean;
}

export interface ModelStatus {
    removable?: boolean;
    key: string;
    label: string;
    repo_id: string | null;
    path: string;
    configured_model?: string;
    installed_model?: string;
    installed_models?: string[];
    inventory_checked?: boolean;
    ollama_available?: boolean;
    installed: boolean;
    required: boolean;
    gated: boolean;
    requires_token: boolean;
    token_available: boolean;
    license_name: string;
    license_url: string;
    manual_note: string;
    install_url?: string;
    install_command?: string;
    install_options?: SummaryModelOption[];
    downloadable: boolean;
}

export interface OllamaRuntimeDownloadStatus {
    key: string;
    available: boolean;
    active: boolean;
    status: 'idle' | 'starting' | 'running' | 'extracting' | 'installing' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'update_required';
    message: string;
    target_path?: string;
    executable_path?: string;
    download_url?: string;
    started_at?: string;
    updated_at?: string;
    error?: string;
    error_code?: string;
    downloaded_bytes?: number;
    expected_bytes?: number;
    progress_percent?: number | null;
    eta_seconds?: number | null;
    cancel_requested?: boolean;
    update_required?: boolean;
    can_resume?: boolean;
}

interface OllamaConnectionStatus {
    status?: 'missing' | 'managed_ready' | 'managed_stopped' | 'managed_starting' | 'system_ready' | 'system_stopped';
    source?: 'none' | 'managed' | 'system';
    executable_available?: boolean;
    server_ready?: boolean;
    can_auto_start?: boolean;
    managed_runtime_available?: boolean;
    executable_path?: string;
}

export interface ModelsPayload {
    ready: boolean;
    full_stt_ready?: boolean;
    nano_stt_ready?: boolean;
    models: ModelStatus[];
    errors?: string[];
    selected_stt_device?: 'auto' | 'cpu' | 'cuda';
    stt_hotwords_supported?: boolean;
    /** The engine offers /api/analyze/stt-hotwords/check, so terms can be checked before uploading. */
    stt_hotwords_check_supported?: boolean;
    stt_device_status?: {
        selected_device_allowed?: string[];
        recommended_device?: 'cpu' | 'cuda';
        gpu_detected?: boolean;
        gpu_usable?: boolean;
        gpu_reason?: string;
    };
    diarization_generate_during_analysis?: boolean;
    ollama_runtime_status?: OllamaRuntimeDownloadStatus;
    ollama_connection?: OllamaConnectionStatus;
    summary_ready?: boolean;
    summary_reason?: string;
    summary_message?: string;
    system_profile?: {
        memory_gb?: number | null;
    };
    summary_model_recommendation?: {
        model: string;
        basis?: string;
        message?: string;
    };
}

const MODEL_STATUS_PATH = '/api/models/status';

export const requestModelStatus = async (
    timeoutMs: number,
    options: { signal?: AbortSignal; readErrorBody?: boolean } = {},
): Promise<Response> => {
    const { signal, readErrorBody } = options;
    if (readErrorBody) return requestFiniteEngineJson(localEngineClient, MODEL_STATUS_PATH, { signal }, timeoutMs);
    const response = await localEngineClient.request(MODEL_STATUS_PATH, { signal, timeoutMs, bufferJson: true });
    if (!response.ok) void response.body?.cancel().catch(() => {});
    return response;
};

export const readModelStatus = async (response: Response): Promise<ModelsPayload> => {
    const payload = await response.json() as Partial<ModelsPayload>;
    return { ...payload, ready: payload.ready === true, models: payload.models ?? [] };
};

// Preferences have their own signal. Inventory and runtime changes can be observed independently.
const modelAvailabilityKey = (payload: ModelsPayload): string => JSON.stringify([
    payload.models.map(model => model.key === 'llm'
        ? [model.key, model.inventory_checked, [...(model.installed_models ?? [])].sort()] as const
        : [model.key, model.installed, model.downloadable] as const
    ).sort(([left], [right]) => left.localeCompare(right)),
    payload.stt_hotwords_supported,
    payload.stt_hotwords_check_supported,
    payload.stt_device_status?.gpu_usable,
    payload.stt_device_status?.gpu_reason,
    payload.ollama_connection?.status,
    payload.ollama_connection?.can_auto_start,
    payload.ollama_connection?.managed_runtime_available,
]);

const summaryAvailabilityKey = (payload: ModelsPayload): string =>
    JSON.stringify([payload.summary_ready, payload.summary_reason, payload.summary_message]);

export const isModelStatusInspectionFailure = (payload: ModelsPayload): boolean =>
    !payload.ready && payload.models.length === 0 && Boolean(payload.errors?.some(Boolean));

export function createModelAvailabilityObserver() {
    let baseline: ModelsPayload | null = null;
    let readFailed = false;
    return {
        summaryOptions() {
            return baseline?.models.find(model => model.key === 'llm')?.install_options;
        },
        seed(payload: ModelsPayload) {
            if (!baseline && payload.models.length > 0) baseline = payload;
        },
        engineRestarted() {
            readFailed = false;
            notifyModelAvailabilityUpdated();
        },
        observe(payload: ModelsPayload | null) {
            // The engine can return an empty inventory when its inspection failed.
            if (!payload || isModelStatusInspectionFailure(payload)) {
                readFailed = true;
                return;
            }
            if (payload.models.length === 0) return;
            const previous = baseline;
            baseline = payload;
            if (readFailed) {
                readFailed = false;
                notifyModelAvailabilityUpdated();
                return;
            }
            if (!previous) return;
            const sameSummarySelection = previous.models.find(model => model.key === 'llm')?.configured_model
                === payload.models.find(model => model.key === 'llm')?.configured_model;
            if (modelAvailabilityKey(previous) !== modelAvailabilityKey(payload)
                || (sameSummarySelection && summaryAvailabilityKey(previous) !== summaryAvailabilityKey(payload))) {
                notifyModelAvailabilityUpdated();
            }
        },
    };
}

export const ANALYSIS_SETTINGS_UPDATED = 'analysis:settings-updated';
export const MODEL_AVAILABILITY_UPDATED = 'analysis:model-availability-updated';

export const notifyAnalysisSettingsUpdated = (): void => {
    window.dispatchEvent(new Event(ANALYSIS_SETTINGS_UPDATED));
};

export const notifyModelAvailabilityUpdated = (): void => {
    window.dispatchEvent(new Event(MODEL_AVAILABILITY_UPDATED));
};

export const subscribeToModelStatusChanges = (refresh: () => void): (() => void) => {
    window.addEventListener(ANALYSIS_SETTINGS_UPDATED, refresh);
    window.addEventListener(MODEL_AVAILABILITY_UPDATED, refresh);
    return () => {
        window.removeEventListener(ANALYSIS_SETTINGS_UPDATED, refresh);
        window.removeEventListener(MODEL_AVAILABILITY_UPDATED, refresh);
    };
};
