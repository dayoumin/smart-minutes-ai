import { createRemoteJWKSet, jwtVerify } from 'jose';
import { audience, desktopInstallFile, desktopInstallKind, issuer, limits, partSize, sessionPattern, sha256Pattern } from './contract.mjs';
import { installerName } from './promotion-contract.mjs';
import { parseDesktopReleaseIdentity } from '../../../desktop-app/src/desktopRelease.ts';

const repository = 'dayoumin/smart-minutes-ai';
const repositoryId = '1221304062';
const ownerId = '66450859';
const branch = 'refs/heads/main';
const subjects = new Set([
    `repo:${repository}:ref:${branch}`,
    `repo:dayoumin@${ownerId}/smart-minutes-ai@${repositoryId}:ref:${branch}`,
]);
const workflowRef = `${repository}/.github/workflows/cloudflare-release-handoff.yml@${branch}`;
const builderPath = `${repository}/.github/workflows/cloud-build-jobs.yml`;
const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`));
const shaPattern = /^[a-f0-9]{40}$/;
const counterPattern = /^[1-9][0-9]{0,19}$/;
const maxCompletionBytes = 24 * 1024;

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function runIdentity(request, keySet) {
    const auth = request.headers.get('authorization') ?? '';
    if (!/^Bearer [\w.-]{1,8192}$/.test(auth)) throw new HttpError(401, 'GitHub identity required');

    let claims;
    try {
        ({ payload: claims } = await jwtVerify(auth.slice(7), keySet, {
            issuer, audience, algorithms: ['RS256'], requiredClaims: ['iat', 'exp', 'sub'],
            maxTokenAge: '5 minutes', clockTolerance: 15,
        }));
    } catch {
        throw new HttpError(401, 'Invalid GitHub identity');
    }
    const allowedBuilder = claims.job_workflow_ref === `${builderPath}@${branch}` ||
        claims.job_workflow_ref === `${builderPath}@${claims.sha}`;
    if (claims.repository !== repository || claims.repository_id !== repositoryId ||
        claims.repository_owner_id !== ownerId || !subjects.has(claims.sub) ||
        claims.ref !== branch || claims.event_name !== 'workflow_dispatch' ||
        claims.workflow_ref !== workflowRef || !allowedBuilder || claims.job_workflow_sha !== claims.sha ||
        claims.runner_environment !== 'github-hosted' || !shaPattern.test(claims.sha ?? '') ||
        !counterPattern.test(claims.run_id ?? '') || !counterPattern.test(claims.run_attempt ?? '')) {
        throw new HttpError(403, 'Workflow is outside the release handoff policy');
    }
    return `${claims.sha}/${claims.run_id}/${claims.run_attempt}`;
}

function manifestFor(request, kind, commit) {
    const size = Number(request.headers.get('x-release-size'));
    const sha256 = request.headers.get('x-release-sha256') ?? '';
    const name = request.headers.get('x-release-name');
    const generatedAt = request.headers.get('x-release-generated-at');
    if (!Number.isSafeInteger(size) || size < 1 || size > limits.get(kind) || !sha256Pattern.test(sha256)) {
        throw new HttpError(400, 'Invalid build size or SHA-256');
    }
    if (kind === desktopInstallKind) {
        if (name !== desktopInstallFile(commit) || !parseDesktopReleaseIdentity({ commit, generatedAt })) {
            throw new HttpError(400, 'Invalid desktop build identity');
        }
    } else if (generatedAt !== null || (name !== null && (kind !== 'engine.exe' || name.length > 100 || !installerName.test(name)))) {
        throw new HttpError(400, 'Invalid installer name');
    }
    return { size, sha256, name, generatedAt };
}

function json(value, status = 200) {
    return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}

async function completionParts(request, expectedParts) {
    const length = Number(request.headers.get('content-length'));
    if (!Number.isSafeInteger(length) || length < 1 || length > maxCompletionBytes || !request.body) {
        throw new HttpError(400, 'Invalid multipart completion length');
    }
    const reader = request.body.getReader();
    const buffer = new Uint8Array(length);
    let offset = 0;
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.length > length) {
            await reader.cancel();
            throw new HttpError(400, 'Invalid multipart completion length');
        }
        buffer.set(value, offset);
        offset += value.length;
    }
    let parts;
    try {
        parts = JSON.parse(new TextDecoder().decode(buffer));
    } catch {
        throw new HttpError(400, 'Invalid multipart completion body');
    }
    if (offset !== length || !Array.isArray(parts) || parts.length !== expectedParts ||
        parts.some((part, index) => part?.partNumber !== index + 1 ||
            typeof part.etag !== 'string' || !part.etag || part.etag.length > 128)) {
        throw new HttpError(400, 'Invalid multipart completion parts');
    }
    return parts.map(({ partNumber, etag }) => ({ partNumber, etag }));
}

export function handoffWorker(keySet = jwks) {
    return {
        async fetch(request, { STAGING: bucket }) {
            try {
                const segments = new URL(request.url).pathname.split('/');
                const [, version, kind, session, action, number] = segments;
                if (version !== 'v1' || !limits.has(kind) || segments.length > 6) {
                    throw new HttpError(404, 'Unknown handoff route');
                }
                const run = await runIdentity(request, keySet);
                const commit = run.split('/')[0];
                const reservationKey = `${run}/${kind}.reservation`;
                if (request.method === 'POST' && session === 'start' && segments.length === 4) {
                    const { size, sha256, name, generatedAt } = manifestFor(request, kind, commit);
                    const id = crypto.randomUUID();
                    const reserved = await bucket.put(reservationKey, JSON.stringify({ session: id, size, sha256, name, generatedAt }), {
                        onlyIf: new Headers({ 'if-none-match': '*' }),
                    });
                    if (!reserved) throw new HttpError(409, 'A candidate of this type was already started for this attempt');
                    const key = `${run}/${id}/${kind}`;
                    const upload = await bucket.createMultipartUpload(key, {
                        customMetadata: { size: String(size), sha256, ...(name ? { name } : {}), ...(generatedAt ? { generatedAt } : {}) },
                    });
                    return json({ session: id, uploadId: upload.uploadId, key }, 201);
                }
                if (!sessionPattern.test(session ?? '')) throw new HttpError(404, 'Unknown handoff session');
                const reservation = await bucket.get(reservationKey);
                const expected = reservation && await reservation.json();
                if (!expected || expected.session !== session) throw new HttpError(404, 'Unknown handoff session');
                const key = `${run}/${session}/${kind}`;
                if (request.method === 'GET' && segments.length === 4) {
                    const object = await bucket.get(key);
                    if (object?.size !== expected.size || object.customMetadata?.sha256 !== expected.sha256) {
                        throw new HttpError(404, 'Completed object not found');
                    }
                    return new Response(object.body, { headers: {
                        'content-length': String(object.size), 'x-release-sha256': object.customMetadata.sha256,
                        'content-type': 'application/octet-stream', 'cache-control': 'no-store',
                    } });
                }
                const uploadId = request.headers.get('x-upload-id');
                if (!uploadId || uploadId.length > 4096) throw new HttpError(400, 'Missing multipart upload ID');
                const upload = bucket.resumeMultipartUpload(key, uploadId);
                if (request.method === 'DELETE' && segments.length === 4) {
                    await upload.abort();
                    return new Response(null, { status: 204 });
                }

                const { size, sha256, name, generatedAt } = manifestFor(request, kind, commit);
                if (size !== expected.size || sha256 !== expected.sha256 || name !== (expected.name ?? null) ||
                    generatedAt !== (expected.generatedAt ?? null)) {
                    throw new HttpError(409, 'Transfer manifest differs from the reservation');
                }
                const expectedParts = Math.ceil(size / partSize);
                if (request.method === 'PUT' && action === 'parts' && segments.length === 6) {
                    const part = Number(number);
                    const length = Math.min(partSize, size - (part - 1) * partSize);
                    if (!Number.isSafeInteger(part) || part < 1 || part > expectedParts ||
                        Number(request.headers.get('content-length')) !== length || !request.body) {
                        throw new HttpError(400, 'Invalid multipart upload size');
                    }
                    const bytes = await request.arrayBuffer();
                    if (bytes.byteLength !== length) throw new HttpError(400, 'Invalid multipart upload size');
                    return json(await upload.uploadPart(part, bytes));
                }
                if (request.method === 'POST' && action === 'complete' && segments.length === 5) {
                    const parts = await completionParts(request, expectedParts);
                    const object = await upload.complete(parts);
                    const stored = await bucket.head(key);
                    if (object.size !== size || stored?.size !== size || stored.customMetadata?.sha256 !== sha256) {
                        throw new HttpError(409, 'Staged object does not match the manifest');
                    }
                    return json({ key, size, sha256 });
                }
                throw new HttpError(405, 'Unsupported handoff operation');
            } catch (error) {
                if (error instanceof HttpError) return json({ error: error.message }, error.status);
                return json({ error: 'Cloudflare R2 handoff failed' }, 502);
            }
        },
    };
}

export default handoffWorker();
