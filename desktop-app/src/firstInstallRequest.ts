// Remembers that the connection program was requested in this browser, so a reload or a reopened tab
// continues with 받은 파일을 실행하세요 and, once the browser allows it, connects by itself. Cleared once the engine answers.
const STORAGE_KEY = 'localEngineInstallRequest';
const REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export const wasFirstInstallRequested = (now: number = Date.now()): boolean => {
    try {
        const at = (JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? 'null') as { at?: unknown } | null)?.at;
        return typeof at === 'number' && at <= now && now - at <= REQUEST_WINDOW_MS;
    } catch {
        return false;
    }
};

// Without storage the flow still works until the page is reloaded.
export const rememberFirstInstallRequest = (now: number = Date.now()): void => {
    try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify({ at: now })); } catch { /* see above */ }
};

export const forgetFirstInstallRequest = (): void => {
    try { globalThis.localStorage?.removeItem(STORAGE_KEY); } catch { /* see above */ }
};
