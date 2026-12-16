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
