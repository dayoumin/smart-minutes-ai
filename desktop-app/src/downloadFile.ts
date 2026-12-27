/** Feed the browser's Blob builder while reporting the bytes actually received. */
export async function readDownloadFile(response: Response, expectedBytes: number | null, signal: AbortSignal,
    onProgress: (received: number) => void): Promise<Blob | null> {
    if (!response.body) return null;
    let received = 0;
    let lastReported = -1;
    let overflow = false;
    const progressStream = new TransformStream<Uint8Array, Uint8Array>({
        transform(value, controller) {
            received += value.byteLength;
            if (expectedBytes !== null && received > expectedBytes) {
                overflow = true;
                controller.error(new Error('Download exceeds expected size.'));
                return;
            }
            controller.enqueue(value);
            const reported = expectedBytes === null ? Math.floor(received / 1_000_000) : Math.floor(received * 100 / expectedBytes);
            if (reported !== lastReported) {
                lastReported = reported;
                onProgress(received);
            }
        },
    });
    try {
        signal.throwIfAborted();
        const body = response.body.pipeThrough(progressStream, { signal });
        const file = await new Response(body, { headers: { 'content-type': 'application/octet-stream' } }).blob();
        signal.throwIfAborted();
        if (!received || (expectedBytes !== null && received !== expectedBytes) || file.size !== received) return null;
        onProgress(received);
        return file;
    } catch (error) {
        if (overflow) return null;
        throw error;
    }
}

export function saveDownloadedFile(file: Blob, filename: string): void {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = filename;
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    link.click();
}
