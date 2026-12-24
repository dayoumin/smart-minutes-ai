import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, open, readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { audience, isDesktopArchive, limits, partSize, sessionPattern } from './contract.mjs';

async function digest(stream) {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of stream) {
        hash.update(chunk);
        size += chunk.length;
    }
    return { size, sha256: hash.digest('hex') };
}

function githubSender(env) {
    const credential = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    if (!credential || !env.ACTIONS_ID_TOKEN_REQUEST_URL) throw new Error('GitHub OIDC is required');
    const identityUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    identityUrl.searchParams.set('audience', audience);
    let identity;
    let refreshAt = 0;
    return async (route, options = {}) => {
        if (Date.now() >= refreshAt) {
            const result = await fetch(identityUrl, {
                headers: { authorization: `Bearer ${credential}` }, redirect: 'error',
                signal: AbortSignal.timeout(30_000),
            });
            if (!result.ok) throw new Error(`GitHub OIDC returned HTTP ${result.status}`);
            ({ value: identity } = await result.json());
            if (!identity || typeof identity !== 'string') throw new Error('GitHub did not return an OIDC token');
            refreshAt = Date.now() + 120_000;
        }
        return fetch(new URL(route, audience), {
            ...options, headers: { ...options.headers, authorization: `Bearer ${identity}` },
            redirect: 'error', signal: AbortSignal.timeout(180_000),
        });
    };
}

class HandoffHttpError extends Error {
    constructor(operation, status) {
        super(`${operation} failed with HTTP ${status}`);
        this.status = status;
    }
}

async function check(response, operation) {
    if (response.ok) return response;
    await response.body?.cancel().catch(() => undefined);
    throw new HandoffHttpError(operation, response.status);
}

function isTransient(error) {
    if (error instanceof HandoffHttpError) return error.status === 408 || error.status === 429 || error.status >= 500;
    return error instanceof TypeError || error?.name === 'TimeoutError';
}

async function retryTransfer(operation, action, wait, { retryNotFound = false } = {}) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await action();
        } catch (error) {
            const waitingForCompletion = retryNotFound && error instanceof HandoffHttpError && error.status === 404;
            if (attempt === 3 || (!isTransient(error) && !waitingForCompletion)) throw error;
            const reason = error instanceof HandoffHttpError ? `HTTP ${error.status}` : error.name;
            console.warn(`${operation}: ${reason}, retry ${attempt}/2 using the same candidate`);
        }
        await wait(attempt * 1000);
    }
}

export async function uploadCandidate(kind, path, send, expected, wait = delay) {
    const file = await stat(path);
    if (!limits.has(kind) || !file.isFile() || file.size < 1 || file.size > limits.get(kind)) {
        throw new Error('Invalid handoff candidate type or file size');
    }
    const { size, sha256 } = await digest(createReadStream(path));
    if (size !== file.size) throw new Error('Candidate file size changed during hashing');
    if (expected && (expected.bytes !== size || expected.sha256 !== sha256 || expected.file !== basename(path))) {
        throw new Error('Candidate differs from the build manifest before transfer');
    }

    const manifest = { 'x-release-size': String(size), 'x-release-sha256': sha256 };
    if (expected) manifest['x-release-name'] = expected.file;
    if (isDesktopArchive(kind)) {
        if (typeof expected?.generatedAt !== 'string') throw new Error('Desktop build timestamp is required');
        manifest['x-release-generated-at'] = expected.generatedAt;
    }
    const started = await check(await send(`/v1/${kind}/start`, { method: 'POST', headers: manifest }), 'Start upload');
    const { session, uploadId, key } = await started.json();
    if (!sessionPattern.test(session ?? '') || typeof uploadId !== 'string' || typeof key !== 'string') {
        throw new Error('Invalid handoff session response');
    }
    const route = `/v1/${kind}/${session}`;
    const headers = { ...manifest, 'x-upload-id': uploadId };
    const verifyStoredObject = (retryNotFound = false) => retryTransfer('Read back staged object', async () => {
        const remote = await check(await send(route), 'Read back staged object');
        const readBack = await digest(remote.body);
        if (readBack.size !== size || readBack.sha256 !== sha256 || remote.headers.get('x-release-sha256') !== sha256) {
            throw new Error('Staged object failed the full size and SHA-256 check');
        }
    }, wait, { retryNotFound });
    let completed = false;
    try {
        const parts = [];
        const handle = await open(path, 'r');
        try {
            for (let position = 0; position < size; position += partSize) {
                const buffer = Buffer.allocUnsafe(Math.min(partSize, size - position));
                let offset = 0;
                while (offset < buffer.length) {
                    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
                    if (!bytesRead) throw new Error('Candidate file ended during upload');
                    offset += bytesRead;
                }
                const partRoute = `${route}/parts/${parts.length + 1}`;
                parts.push(await retryTransfer('Upload part', async () => (
                    await check(await send(partRoute, { method: 'PUT', headers, body: buffer }), 'Upload part')
                ).json(), wait));
            }
        } finally {
            await handle.close();
        }
        let staged;
        try {
            const receipt = await check(await send(`${route}/complete`, {
                method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(parts),
            }), 'Complete upload');
            completed = true;
            staged = await receipt.json();
        } catch (error) {
            if (!isTransient(error)) throw error;
            // A lost response does not prove completion failed. Read back this
            // session's object before accepting it. Do not replay the POST.
            console.warn('Completion response unavailable; verifying the existing staged object');
            await verifyStoredObject(true);
            completed = true;
            return { key, size, sha256 };
        }
        if (staged.key !== key || staged.size !== size || staged.sha256 !== sha256) {
            throw new Error('Cloudflare receipt differs from the transferred candidate');
        }

        await verifyStoredObject();
        return { key, size, sha256 };
    } finally {
        if (!completed) {
            try {
                const aborted = await send(route, { method: 'DELETE', headers });
                await aborted.body?.cancel();
            } catch {
                // R2 expires unfinished uploads even if the runner cannot send an abort.
            }
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const [, , kind, path, manifestPath] = process.argv;
        let expected;
        if (kind === 'engine.exe' || isDesktopArchive(kind)) {
            const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
            expected = kind === 'engine.exe' ? manifest?.installer : manifest;
            if (!expected) throw new Error('Candidate build manifest is required');
        }
        const { key, size, sha256 } = await uploadCandidate(kind, path, githubSender(process.env), expected);
        const { GITHUB_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
        if (!key.startsWith(`${GITHUB_SHA}/${GITHUB_RUN_ID}/${GITHUB_RUN_ATTEMPT}/`)) {
            throw new Error('Cloudflare receipt does not identify this GitHub run');
        }
        const summary = `## Cloudflare handoff\n\n- R2 staging key: \`${key}\`\n- Bytes: ${size}\n- SHA-256 after full read-back: \`${sha256}\`\n`;
        await appendFile(process.env.GITHUB_STEP_SUMMARY, summary, 'utf8');
    } catch (error) {
        console.error(`Cloudflare handoff failed: ${error.message}`);
        process.exitCode = 1;
    }
}
