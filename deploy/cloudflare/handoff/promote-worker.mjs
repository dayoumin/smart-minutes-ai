import { unzipSync } from 'fflate';
import { createHash } from 'node:crypto';
import { trialDownload } from './trial-desktop.mjs';
import { DESKTOP_RELEASE_ORIGIN } from '../../../desktop-app/src/desktopRelease.ts';
import { desktopInstallKind, desktopUpdateKind, isDesktopArchive } from './contract.mjs';
import { apiRoot, approvalPrefix, approvedWebArchiveKey, approvedWebReceipt, approvedWebVersionKey, desktopDescriptor,
    hex, installerName, sha, validateCandidate, workerVersionId } from './promotion-contract.mjs';

const maxExpandedBytes = 32 * 1024 * 1024;
const maxFiles = 256;
const types = {
    html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
    svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', webp: 'image/webp', json: 'application/json',
    woff2: 'font/woff2', woff: 'font/woff', wasm: 'application/wasm', txt: 'text/plain; charset=utf-8',
};
const noOverwrite = new Headers({ 'if-none-match': '*' });

class Rejected extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function digest(bytes) {
    return hex(await crypto.subtle.digest('SHA-256', bytes));
}

async function webAssetHash(content, extension) {
    const base64 = Buffer.from(content).toString('base64');
    return { base64, hash: (await digest(new TextEncoder().encode(base64 + extension))).slice(0, 32) };
}

function assetExtension(path) {
    return path.split('/').at(-1).split('.').slice(1).at(-1) ?? '';
}

export async function unpackWeb(bytes, includeBodies = true) {
    let size = 0;
    const entries = new Set();
    const files = unzipSync(bytes, { filter({ name, originalSize }) {
        const path = name.replace(/^\.\//, '');
        if (!path || path.endsWith('/')) return false;
        const safePath = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path) &&
            !path.split('/').some(segment => segment === '.' || segment === '..' || segment === '__proto__');
        size += originalSize;
        if (!safePath || entries.has(path) || ['_headers', '_redirects', '.assetsignore', 'downloads'].includes(path) ||
            path.startsWith('downloads/') ||
            entries.size >= maxFiles || originalSize > 25 * 1024 * 1024 || size > maxExpandedBytes) {
            throw new Rejected(422, 'Unsupported or oversized web asset archive');
        }
        entries.add(path);
        return true;
    } });
    const manifest = Object.create(null);
    const bodies = new Map();
    for (const [name, content] of Object.entries(files)) {
        const path = name.replace(/^\.\//, '');
        const extension = assetExtension(path);
        const { base64, hash } = await webAssetHash(content, extension);
        manifest[`/${path}`] = { hash, size: content.byteLength };
        if (includeBodies) bodies.set(hash, { base64, type: types[extension] ?? 'application/octet-stream' });
    }
    if (!manifest['/index.html'] || Object.keys(manifest).length !== entries.size) {
        throw new Rejected(422, 'Web archive must contain index.html and each listed file exactly once');
    }
    return { manifest, bodies };
}

async function readExactAsset(response, size) {
    if (response.status !== 200 || !response.body) throw new Rejected(409, 'An operating web asset could not be verified');
    const content = new Uint8Array(size);
    let offset = 0;
    for await (const chunk of response.body) {
        if (chunk.byteLength > size - offset) {
            throw new Rejected(409, 'The staged archive differs from the operating web asset size');
        }
        content.set(chunk, offset);
        offset += chunk.byteLength;
    }
    if (offset !== size) throw new Rejected(409, 'The staged archive differs from the operating web asset size');
    return content;
}

async function verifyLegacyWeb(publicWeb, manifest) {
    if (!publicWeb) throw new Rejected(503, 'The operating web service binding is required');
    // Legacy deployments have no version receipt. Compare their files on
    // Cloudflare before adopting an archive, including files outside the index.
    for (const [path, expected] of Object.entries(manifest)) {
        const publicPath = path === '/index.html' ? '/' : path;
        const response = await publicWeb.fetch(new Request(DESKTOP_RELEASE_ORIGIN + publicPath, {
            redirect: 'error', signal: AbortSignal.timeout(15_000),
        }));
        const content = await readExactAsset(response, expected.size);
        if ((await webAssetHash(content, assetExtension(path))).hash !== expected.hash) {
            throw new Rejected(409, 'The staged archive differs from the operating web assets');
        }
    }
}

async function staged(bucket, record, kind) {
    validateCandidate(record, kind);
    const file = await bucket.get(record.key);
    if (!file?.body || file.size !== record.size || file.customMetadata?.sha256 !== record.sha256 ||
        (isDesktopArchive(kind) && (file.customMetadata?.name !== record.name || file.customMetadata?.generatedAt !== record.generatedAt))) {
        throw new Rejected(409, 'Staging object does not match the approved receipt');
    }
    return file;
}

function matchingDownload(object, record) {
    return object?.size === record.size && object.customMetadata?.sha256 === record.sha256 &&
        object.checksums?.sha256 && hex(object.checksums.sha256) === record.sha256;
}

async function readWebArchive(env, data, retained) {
    const file = retained
        ? await env.OUTPUT.get(approvedWebArchiveKey(data.web))
        : await staged(env.STAGING, data.web, 'web.zip');
    if (!file?.body || (retained && !matchingDownload(file, data.web))) {
        throw new Rejected(409, 'The approved web archive is missing or has invalid metadata');
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== data.web.size || await digest(bytes) !== data.web.sha256) {
        throw new Rejected(409, 'Web archive failed SHA-256');
    }
    return bytes;
}

async function retainWebArchive(env, record, bytes) {
    const key = approvedWebArchiveKey(record);
    const existing = await env.OUTPUT.head(key);
    if (!existing) {
        await env.OUTPUT.put(key, bytes, { onlyIf: noOverwrite, sha256: record.sha256,
            customMetadata: { sha256: record.sha256 }, httpMetadata: { contentType: 'application/zip' } });
    }
    if (!matchingDownload(existing ?? await env.OUTPUT.head(key), record)) {
        throw new Rejected(409, 'Approved archive storage differs from the web receipt');
    }
}

async function recordWebVersion(env, approval, request) {
    const length = Number(request.headers.get('content-length'));
    if (!Number.isSafeInteger(length) || length < 1 || length > 128) throw new Rejected(400, 'Invalid Worker version receipt size');
    const { version } = await request.json();
    if (typeof version !== 'string' || !workerVersionId.test(version)) throw new Rejected(400, 'Invalid Worker version ID');
    const key = approvedWebVersionKey(version);
    const record = approvedWebReceipt(approval.web);
    if (!matchingDownload(await env.OUTPUT.head(approvedWebArchiveKey(record)), record)) {
        throw new Rejected(409, 'A verified web archive is required for the Worker version');
    }
    const body = JSON.stringify(record);
    const stored = await env.OUTPUT.put(key, body, { onlyIf: noOverwrite,
        httpMetadata: { contentType: 'application/json' } });
    if (!stored) {
        const existing = await env.OUTPUT.get(key);
        if (await existing?.text() !== body) {
            throw new Rejected(409, 'This Worker version already has a different approved web archive');
        }
    }
    return record;
}

async function verifyTrialDownload(bucket, record, kind) {
    const publication = desktopDescriptor(record, kind);
    const profile = kind === desktopInstallKind ? 'install' : 'update';
    const read = path => trialDownload(new Request(`https://trial.invalid/downloads/${path}`), bucket, publication, profile);
    const feed = await read(profile === 'install' ? 'desktop-install-beta.json' : 'desktop-beta.json');
    if (!feed.ok || (await feed.json()).downloadPath !== publication.release.downloadPath) {
        throw new Rejected(409, 'Trial desktop feed does not match the approved ZIP');
    }
    const download = await read(record.name);
    if (download.status !== 200 || !download.body) throw new Rejected(409, 'Trial desktop download is unavailable');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of download.body) {
        bytes += chunk.byteLength;
        hash.update(chunk);
    }
    if (bytes !== record.size || hash.digest('hex') !== record.sha256) {
        throw new Rejected(409, 'Trial desktop download checksum mismatch');
    }
    return record.sha256;
}

async function copyDownload(env, record, kind) {
    if (isDesktopArchive(kind)) {
        desktopDescriptor(record, kind);
    } else if (typeof record?.name !== 'string' || !installerName.test(record.name)) {
        throw new Rejected(400, 'Invalid installer file name');
    }
    validateCandidate(record, kind);
    const key = env.TRIAL === 'true' ? `trial-downloads/${record.name}` : record.name;
    const existing = await env.OUTPUT.head(key);
    const receipt = async () => ({ key, size: record.size, sha256: record.sha256,
        ...(env.TRIAL === 'true' && isDesktopArchive(kind)
            ? { verifiedDownload: await verifyTrialDownload(env.OUTPUT, record, kind) } : {}) });
    if (matchingDownload(existing, record)) return receipt();
    if (existing) throw new Rejected(409, 'A different download already uses this name');
    const file = await staged(env.STAGING, record, kind);
    const stream = new FixedLengthStream(record.size);
    await Promise.all([
        file.body.pipeTo(stream.writable),
        env.OUTPUT.put(key, stream.readable, {
            onlyIf: noOverwrite,
            sha256: record.sha256,
            httpMetadata: { contentType: isDesktopArchive(kind) ? 'application/zip' : 'application/octet-stream' },
            customMetadata: { sha256: record.sha256 },
        }),
    ]);
    if (!matchingDownload(await env.OUTPUT.head(key), record)) {
        throw new Rejected(409, 'Destination failed the full download checksum');
    }
    return receipt();
}

async function uploadAssets(bodies, upload) {
    const { jwt, buckets } = upload;
    if (typeof jwt !== 'string' || !/^[\w.-]{1,8192}$/.test(jwt) || !Array.isArray(buckets) || !buckets.length ||
        buckets.length > maxFiles || buckets.some(bucket => !Array.isArray(bucket) || !bucket.length ||
            bucket.length > maxFiles || bucket.some(hash => !bodies.has(hash)))) {
        throw new Rejected(400, 'Invalid static asset upload session');
    }
    let completion;
    for (const bucket of buckets) {
        const form = new FormData();
        for (const hash of bucket) {
            const asset = bodies.get(hash);
            form.set(hash, new Blob([asset.base64], { type: asset.type }), hash);
        }
        let response;
        try {
            response = await fetch(`${apiRoot}/workers/assets/upload?base64=true`, {
                method: 'POST', headers: { authorization: `Bearer ${jwt}` }, body: form, redirect: 'manual',
            });
        } catch (error) {
            const name = /^[A-Za-z]+$/.test(error?.name ?? '') ? error.name : 'Error';
            throw new Rejected(502, `Cloudflare asset transport failed (${name})`);
        }
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload || payload.success === false) {
            const code = payload?.errors?.[0]?.code;
            throw new Rejected(502, `Cloudflare asset upload HTTP ${response.status}${Number.isInteger(code) ? ` (code ${code})` : ''}`);
        }
        completion = payload.result?.jwt ?? completion;
    }
    if (!completion) throw new Rejected(502, 'Cloudflare did not complete the asset upload');
    return { jwt: completion };
}

export async function promote(request, env) {
    try {
        const route = new URL(request.url).pathname.match(/^\/v1\/promotion\/([a-f0-9]{32})\/(manifest|approved-web-manifest|web-version|assets|installer|desktop-install|desktop-update)$/);
        if (!route || request.method !== 'POST' || !env.APPROVALS || !env.OUTPUT) {
            throw new Rejected(404, 'Unknown promotion route');
        }
        const secret = (request.headers.get('authorization') ?? '').match(/^Bearer ([a-f0-9]{64})$/)?.[1];
        const [, id, action] = route;
        if (!secret) throw new Rejected(401, 'Release approval required');
        const approval = await env.APPROVALS.get(approvalPrefix + id);
        const data = approval && await approval.json();
        if (!data || !Number.isSafeInteger(data.expires) || Date.now() >= data.expires ||
            !sha.test(data.secretHash ?? '') || await digest(new TextEncoder().encode(secret)) !== data.secretHash) {
            throw new Rejected(401, 'Release approval expired or invalid');
        }
        const durable = env.TRIAL !== 'true' && data.keepWeb === true;
        if ((action === 'approved-web-manifest' || action === 'web-version') && !durable) {
            throw new Rejected(404, 'Approved web storage is available only for production');
        }
        let result;
        if (action === 'installer') {
            result = await copyDownload(env, data.engine, 'engine.exe');
        } else if (action === 'desktop-install') {
            result = await copyDownload(env, data.desktop, desktopInstallKind);
        } else if (action === 'desktop-update') {
            result = await copyDownload(env, data.desktopUpdate, desktopUpdateKind);
        } else if (action === 'web-version') {
            result = await recordWebVersion(env, data, request);
        } else {
            const retained = durable && (action === 'assets' || data.reuseApprovedWeb === true);
            const bytes = await readWebArchive(env, data, retained);
            const { manifest, bodies } = await unpackWeb(bytes, action === 'assets');
            if (action === 'approved-web-manifest') {
                if (!retained) {
                    if (data.activeVersion) await verifyLegacyWeb(env.PUBLIC_WEB, manifest);
                    await retainWebArchive(env, data.web, bytes);
                }
                result = manifest;
            } else if (action === 'manifest') {
                result = manifest;
            } else {
                const length = Number(request.headers.get('content-length'));
                if (!Number.isSafeInteger(length) || length < 1 || length > 65536) {
                    throw new Rejected(400, 'Invalid asset session size');
                }
                result = await uploadAssets(bodies, await request.json());
            }
        }
        return Response.json(result, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
        return Response.json({ error: error instanceof Rejected ? error.message : 'Cloud release promotion failed' }, {
            status: error instanceof Rejected ? error.status : 502, headers: { 'cache-control': 'no-store' },
        });
    }
}

export default { fetch: promote };
