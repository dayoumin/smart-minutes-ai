// The trial grant is separate from the local analysis engine and its credentials.
export function requestTrial(password: string, signal: AbortSignal): Promise<Response> {
    return fetch('/downloads/review-test', {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'origin',
        body: new URLSearchParams({ password }),
        signal: signal,
    });
}

/** Save under the name the Worker built from the grant version, never an unexpected one. */
export function reviewTrialFilename(contentDisposition: string | null): string {
    return /^attachment; filename="(LMO_Review_\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?_x64-setup\.exe)"$/.exec(contentDisposition ?? '')?.[1]
        ?? 'LMO_Review_x64-setup.exe';
}
