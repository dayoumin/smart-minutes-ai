import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { audience, desktopInstallFile, desktopInstallKind, desktopUpdateFile, desktopUpdateKind, issuer, partSize } from './contract.mjs';
import { uploadCandidate } from './send.mjs';
import { handoffWorker } from './worker.mjs';

const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
const worker = handoffWorker(createLocalJWKSet({ keys: [await exportJWK(publicKey)] }));
const repository = 'dayoumin/smart-minutes-ai';
const branch = 'refs/heads/main';
const claims = {
    repository, repository_id: '1221304062', repository_owner_id: '66450859',
    sub: `repo:${repository}:ref:${branch}`, ref: branch, event_name: 'workflow_dispatch',
    workflow_ref: `${repository}/.github/workflows/cloudflare-release-handoff.yml@${branch}`,
    job_workflow_ref: `${repository}/.github/workflows/cloud-build-jobs.yml@${branch}`,
    runner_environment: 'github-hosted', sha: 'a'.repeat(40), job_workflow_sha: 'a'.repeat(40),
    run_id: '21', run_attempt: '1',
};

async function token(overrides = {}, options = {}) {
    return new SignJWT({ ...claims, ...overrides })
        .setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer).setAudience(options.aud ?? audience)
        .setIssuedAt().setExpirationTime(options.exp ?? '3 minutes').sign(privateKey);
}

function sender(bucket, identity, onRequest) {
    return async (route, options = {}) => {
        const headers = new Headers(options.headers);
        if (options.body) headers.set('content-length', Buffer.byteLength(options.body));
        if (identity) headers.set('authorization', `Bearer ${identity}`);
        onRequest?.(route, options);
        return worker.fetch(new Request(new URL(route, audience), { ...options, headers }), { STAGING: bucket });
    };
}

function bucketFixture({ corrupt = false } = {}) {
    const pending = new Map();
    const objects = new Map();
    const reservations = new Map();
    return {
        pending, objects,
        async put(key, body, { onlyIf }) {
            assert.equal(onlyIf.get('if-none-match'), '*');
            if (reservations.has(key)) return null;
            const value = { json: async () => JSON.parse(body) };
            reservations.set(key, value);
            return value;
        },
        async createMultipartUpload(key, { customMetadata }) {
            const uploadId = crypto.randomUUID();
            pending.set(uploadId, { key, customMetadata, parts: new Map() });
            return { uploadId };
        },
        resumeMultipartUpload(key, uploadId) {
            const upload = pending.get(uploadId);
            assert.equal(upload?.key, key);
            return {
                async uploadPart(partNumber, stream) {
                    const bytes = Buffer.from(await new Response(stream).arrayBuffer());
                    const etag = createHash('md5').update(bytes).digest('hex');
                    upload.parts.set(partNumber, { bytes, etag });
                    return { partNumber, etag };
                },
                async complete(parts) {
                    const content = Buffer.concat(parts.map(({ partNumber, etag }) => {
                        const part = upload.parts.get(partNumber);
                        assert.equal(part.etag, etag);
                        return part.bytes;
                    }));
                    const object = { size: content.length, customMetadata: upload.customMetadata };
                    if (corrupt) content[0] ^= 1;
                    objects.set(key, { ...object, body: content });
                    pending.delete(uploadId);
                    return object;
                },
                async abort() { pending.delete(uploadId); },
            };
        },
        async head(key) { return objects.get(key) ?? null; },
        async get(key) { return reservations.get(key) ?? objects.get(key) ?? null; },
    };
}

test('only a main-branch handoff workflow identity can stage a candidate', async () => {
    const bucket = bucketFixture();
    const headers = { 'x-release-size': '10', 'x-release-sha256': 'f'.repeat(64) };
    const start = async (identity) => sender(bucket, identity)('/v1/web.zip/start', { method: 'POST', headers });
    assert.equal((await start()).status, 401);
    assert.equal((await start(await token({}, { aud: 'https://other.example' }))).status, 401);
    assert.equal((await start(await token({}, { exp: '1 minute ago' }))).status, 401);
    for (const override of [
        { workflow_ref: `${repository}/.github/workflows/manual-cloud-build.yml@${branch}` },
        { job_workflow_ref: `${repository}/.github/workflows/other.yml@${branch}` },
        { job_workflow_sha: 'b'.repeat(40) },
        { repository_id: '1' }, { ref: 'refs/heads/feature' }, { event_name: 'pull_request' },
    ]) assert.equal((await start(await token(override))).status, 403);
    assert.equal(bucket.pending.size, 0);
    assert.equal((await start(await token())).status, 201);
    assert.equal((await start(await token())).status, 409);
    assert.equal(bucket.pending.size, 1);
});

test('desktop ZIP transfer binds the file name to the workflow SHA and persists its build timestamp', async (t) => {
    for (const [kind, fileName, otherFileName] of [
        [desktopInstallKind, desktopInstallFile, desktopUpdateFile],
        [desktopUpdateKind, desktopUpdateFile, desktopInstallFile],
    ]) {
        await t.test(kind, async (subtest) => {
            const dir = await mkdtemp(join(tmpdir(), 'desktop-handoff-'));
            subtest.after(() => rm(dir, { recursive: true, force: true }));
            const content = Buffer.from('portable ZIP fixture');
            const sha256 = createHash('sha256').update(content).digest('hex');
            const file = fileName(claims.sha);
            const path = join(dir, file);
            const generatedAt = '2026-12-09T12:00:00.1234567+00:00';
            await writeFile(path, content);
            const bucket = bucketFixture();
            const send = sender(bucket, await token());
            const headers = { 'x-release-size': String(content.length), 'x-release-sha256': sha256, 'x-release-generated-at': generatedAt };
            for (const name of [fileName('b'.repeat(40)), otherFileName(claims.sha)]) {
                assert.equal((await send(`/v1/${kind}/start`, { method: 'POST', headers: { ...headers, 'x-release-name': name } })).status, 400);
            }
            assert.equal((await send(`/v1/${kind}/start`, { method: 'POST', headers: {
                ...headers, 'x-release-name': file, 'x-release-generated-at': '2026-02-30T12:00:00Z',
            } })).status, 400);
            assert.equal(bucket.pending.size, 0);

            const result = await uploadCandidate(kind, path, send, { file, bytes: content.length, sha256, generatedAt });
            assert.deepEqual(bucket.objects.get(result.key).customMetadata, { size: String(content.length), sha256, name: file, generatedAt });
            assert.equal(result.sha256, sha256);
            assert.ok(result.key.endsWith(`/${kind}`));
        });
    }
});

test('two-part installer transfer checks the full SHA-256 and isolates the run', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'handoff-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const name = 'Barorok-Local-Engine-Setup-0.0.0-handoff-check.exe';
    const path = join(dir, name);
    const content = Buffer.alloc(partSize + 9, 0xab);
    await writeFile(path, content);
    const bucket = bucketFixture();
    const send = sender(bucket, await token());
    const expected = { file: name, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
    await assert.rejects(uploadCandidate('engine.exe', path, send, { ...expected, sha256: '0'.repeat(64) }),
        /differs from the build manifest/);
    assert.equal(bucket.pending.size, 0);
    const transfer = await uploadCandidate('engine.exe', path, send, expected);
    assert.equal(transfer.size, content.length);
    assert.equal(transfer.sha256, expected.sha256);
    assert.equal(bucket.objects.get(transfer.key).customMetadata.name, name);
    assert.ok(transfer.key.startsWith(`${claims.sha}/21/1/`));
    const session = transfer.key.split('/')[3];
    assert.equal((await sender(bucket)(`/v1/engine.exe/${session}`)).status, 401);
    assert.equal((await sender(bucket, await token({ run_id: '22' }))(`/v1/engine.exe/${session}`)).status, 404);
    assert.equal(bucket.pending.size, 0);
});

test('invalid part length aborts and corrupted read-back cannot pass', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'handoff-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'fixture.zip');
    await writeFile(path, 'web asset fixture');
    const identity = await token();
    const bucket = bucketFixture();
    const send = sender(bucket, identity);
    const truncated = (route, options) => send(route,
        options?.method === 'PUT' ? { ...options, body: Buffer.from('x') } : options);
    await assert.rejects(uploadCandidate('web.zip', path, truncated), /Upload part failed with HTTP 400/);
    assert.equal(bucket.pending.size, 0);
    assert.equal(bucket.objects.size, 0);
    await assert.rejects(uploadCandidate('web.zip', path, sender(bucketFixture({ corrupt: true }), identity)),
        /failed the full size and SHA-256 check/);
});

test('transient part and read-back failures reuse the same transfer and file', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'handoff-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'web.zip');
    const content = 'verified web fixture';
    await writeFile(path, content);
    const send = sender(bucketFixture(), await token());
    const requests = [];
    const delays = [];
    const result = await uploadCandidate('web.zip', path, async (route, options) => {
        const method = options?.method ?? 'GET';
        requests.push(method);
        if (method === 'PUT' && requests.filter(value => value === method).length === 1) {
            return new Response(null, { status: 524 });
        }
        if (method === 'GET' && requests.filter(value => value === method).length === 1) {
            return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('read interrupted')); } }));
        }
        return send(route, options);
    }, undefined, async ms => { delays.push(ms); });
    assert.deepEqual(requests, ['POST', 'PUT', 'PUT', 'POST', 'GET', 'GET']);
    assert.deepEqual(delays, [1000, 1000]);
    assert.equal(result.sha256, createHash('sha256').update(content).digest('hex'));
});

test('a lost completion response checks the reserved object without replaying completion', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'handoff-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'web.zip');
    const content = 'verified web fixture';
    await writeFile(path, content);
    const identity = await token();
    for (const completed of [true, false]) {
        const send = sender(bucketFixture(), identity);
        const requests = [];
        const transfer = uploadCandidate('web.zip', path, async (route, options) => {
            const method = options?.method ?? 'GET';
            requests.push(method);
            if (route.endsWith('/complete')) {
                if (completed) await (await send(route, options)).body.cancel();
                throw new TypeError('completion timed out');
            }
            return send(route, options);
        }, undefined, async () => {});
        if (completed) {
            assert.equal((await transfer).size, Buffer.byteLength(content));
            assert.deepEqual(requests, ['POST', 'PUT', 'POST', 'GET']);
        } else {
            await assert.rejects(transfer, /Read back staged object failed with HTTP 404/);
            assert.deepEqual(requests, ['POST', 'PUT', 'POST', 'GET', 'GET', 'GET', 'DELETE']);
        }
    }
});
