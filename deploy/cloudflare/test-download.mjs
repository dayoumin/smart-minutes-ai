import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import release from './release.json' with { type: 'json' };
import desktopPublication from './desktop-release.json' with { type: 'json' };
import desktopInstallPublication from './desktop-install-release.json' with { type: 'json' };
import handler, { parseByteRange, serveDesktopDownload, serveDesktopInstallDownload } from './src/index.ts';
import { parseDesktopRelease } from '../../desktop-app/src/desktopRelease.ts';
import { parseDesktopInstallRelease } from './src/desktopInstallRelease.ts';
import pagesProxy from './pages/public/_worker.js';

const productionConfig = JSON.parse(readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));
assert.equal(productionConfig.workers_dev, true, 'Keep the public workers.dev address available');
assert.equal(productionConfig.preview_urls, false, 'Keep version previews disabled across Wrangler deployments');

assert.deepEqual(parseByteRange('bytes=0-7', 32), { offset: 0, length: 8 });
assert.deepEqual(parseByteRange('bytes=8-', 32), { offset: 8, length: 24 });
assert.deepEqual(parseByteRange('bytes=-8', 32), { offset: 24, length: 8 });
assert.deepEqual(parseByteRange('bytes=0-999', 32), { offset: 0, length: 32 });
for (const value of ['bytes=32-', 'bytes=-0', 'bytes=9-2', 'bytes=0-1,4-5', 'bytes=-', 'bytes=9007199254740992-', 'other=0-1']) {
    assert.equal(parseByteRange(value, 32), null);
}
assert.equal(parseByteRange('bytes=-8', 0), null);

// Exercise HTTP behavior with a real stream and a small R2 response fixture.
release.bytes = 32;
release.sha256 = 'a'.repeat(64);
const data = Buffer.alloc(32, 7);
const engineDisposition = `attachment; filename="LMO-Audio-Connection-Setup-${release.engineVersion}.exe"`;
const engineKey = release.downloadPath.slice('/downloads/'.length);
let calls = 0;
const metadata = { size: data.length, customMetadata: { sha256: release.sha256 } };
const env = {
    ASSETS: { fetch: async () => new Response('app') },
    RELEASES: {
        head: async key => { calls++; if (key.endsWith('.exe')) assert.equal(key, engineKey); return metadata; },
        get: async (key, options) => {
            calls++;
            if (key.endsWith('.exe')) assert.equal(key, engineKey);
            const range = options?.range;
            return { ...metadata, body: new Response(range ? data.subarray(range.offset, range.offset + range.length) : data).body };
        },
    },
};
const call = (path, init) => handler.fetch(new Request(`https://barorok.ecomarin.workers.dev${path}`, init), env);
assert.equal(await (await call('/')).text(), 'app');
assert.equal((await call('/downloads/unknown.exe')).status, 404);
assert.equal((await call(release.downloadPath, { method: 'POST' })).status, 405);
assert.equal(calls, 0);
for (const previous of new Set([release.previousDownloadPath, ...release.previousDownloadPaths])) {
    for (const method of ['GET', 'HEAD']) {
        const redirect = await call(previous, { method });
        assert.equal(redirect.status, 307);
        assert.equal(redirect.headers.get('location'), release.downloadPath);
        assert.equal(redirect.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await call(previous, { method: 'PUT', body: 'denied' })).status, 405);
}
assert.equal(calls, 0);
const full = await call(release.downloadPath);
assert.equal(full.status, 200);
assert.equal(full.headers.get('content-length'), '32');
assert.equal(full.headers.get('content-disposition'), engineDisposition);
assert.deepEqual(Buffer.from(await full.arrayBuffer()), data);
const partial = await call(release.downloadPath, { headers: { Range: 'bytes=8-15' } });
assert.equal(partial.status, 206);
assert.equal(partial.headers.get('content-range'), 'bytes 8-15/32');
assert.equal(partial.headers.get('content-disposition'), engineDisposition);
assert.deepEqual(Buffer.from(await partial.arrayBuffer()), data.subarray(8, 16));
const unsatisfiable = await call(release.downloadPath, { headers: { Range: 'bytes=32-' } });
assert.equal(unsatisfiable.status, 416);
assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */32');
assert.equal((await call(release.downloadPath, { headers: { Range: 'bytes=8-', 'If-Range': 'old' } })).status, 200);
const head = await call(release.downloadPath, { method: 'HEAD', headers: { Range: 'bytes=8-' } });
assert.equal(head.status, 200);
assert.equal(await head.text(), '');
assert.equal(head.headers.get('content-length'), '32');
assert.equal(head.headers.get('content-disposition'), engineDisposition);
assert.equal((await call(release.downloadPath, { headers: { 'If-None-Match': full.headers.get('etag') } })).status, 304);
assert.deepEqual(await (await call('/downloads/engine-beta.json')).json(), release);
const aliasOrigin = 'https://nifs-lmo.pages.dev';
const aliasCall = (path, init, upstream = env) => pagesProxy.fetch(new Request(aliasOrigin + path, init), {
    BAROROK: { fetch: request => handler.fetch(request, upstream) },
});
assert.equal(await (await aliasCall('/')).text(), 'app');
assert.deepEqual(await (await aliasCall('/downloads/engine-beta.json')).json(), await (await call('/downloads/engine-beta.json')).json());
const aliasPartial = await aliasCall(release.downloadPath, { headers: { Range: 'bytes=8-15' } });
assert.equal(aliasPartial.status, 206);
assert.equal(aliasPartial.headers.get('content-range'), 'bytes 8-15/32');
assert.equal(aliasPartial.headers.get('content-disposition'), engineDisposition);
assert.deepEqual(Buffer.from(await aliasPartial.arrayBuffer()), data.subarray(8, 16));
assert.equal((await aliasCall(release.previousDownloadPath)).headers.get('location'), release.downloadPath);
metadata.customMetadata.sha256 = 'b'.repeat(64);
assert.equal((await call(release.downloadPath)).status, 503);

// Desktop release metadata is a separate contract. Unpublished/missing objects never become links.
const canonicalStatus = (publication, parse) => {
    if (publication.release === null) return 404;
    assert.ok(parse(publication.release), 'A published canonical descriptor must satisfy its release schema');
    return 503; // The shared engine fixture does not match a published desktop artifact.
};
assert.equal((await call('/downloads/desktop-beta.json')).status, canonicalStatus(desktopPublication, parseDesktopRelease));
assert.equal((await call('/downloads/desktop-beta.json')).headers.get('access-control-allow-origin'), '*');
assert.equal((await call('/downloads/lmo_audio_update_unknown.zip')).status, 404);
const desktopPayload = {
    schemaVersion: 1, type: 'portable-update', origin: 'https://barorok.ecomarin.workers.dev',
    commit: 'd'.repeat(40), generatedAt: '2026-10-26T09:12:34.1234567+09:00',
    downloadPath: `/downloads/lmo_audio_update_${'d'.repeat(40)}.zip`, bytes: 32, sha256: 'e'.repeat(64),
};
const desktopCall = (path, init, publication = { release: desktopPayload }) => serveDesktopDownload(
    new Request(`https://barorok.ecomarin.workers.dev${path}`, init), env, publication,
);
const feedPath = '/downloads/desktop-beta.json';
assert.equal((await desktopCall(feedPath, undefined, { release: null })).status, 404, 'explicit unpublished update contract');
assert.equal((await desktopCall(feedPath)).status, 503, 'object hash must match before advertising a release');
assert.equal((await desktopCall(feedPath)).headers.get('access-control-allow-origin'), '*');
assert.equal((await desktopCall(feedPath, { method: 'POST' })).status, 405);
metadata.customMetadata.sha256 = desktopPayload.sha256;
const desktopFeed = await desktopCall(feedPath);
assert.equal(desktopFeed.status, 200);
assert.equal(desktopFeed.headers.get('cache-control'), 'no-store');
assert.equal(desktopFeed.headers.get('access-control-allow-origin'), '*');
assert.deepEqual(await desktopFeed.json(), desktopPayload);
assert.equal(await (await desktopCall(feedPath, { method: 'HEAD' })).text(), '');
assert.equal((await desktopCall('/downloads/wrong.zip')).status, 404);
assert.equal((await desktopCall(feedPath, undefined, { release: { ...desktopPayload, downloadPath: '/downloads/setup.exe' } })).status, 503);
const desktopFull = await desktopCall(desktopPayload.downloadPath);
assert.equal(desktopFull.status, 200);
assert.match(desktopFull.headers.get('content-disposition'), /\.zip/);
assert.deepEqual(Buffer.from(await desktopFull.arrayBuffer()), data);
const desktopPartial = await desktopCall(desktopPayload.downloadPath, { headers: { Range: 'bytes=8-15' } });
assert.equal(desktopPartial.status, 206);
assert.equal(desktopPartial.headers.get('content-range'), 'bytes 8-15/32');
assert.deepEqual(Buffer.from(await desktopPartial.arrayBuffer()), data.subarray(8, 16));
assert.equal((await desktopCall(desktopPayload.downloadPath, { method: 'HEAD' })).headers.get('content-length'), '32');
metadata.size = 31;
assert.equal((await desktopCall(feedPath)).status, 503);
assert.equal((await desktopCall(desktopPayload.downloadPath)).status, 503);
env.RELEASES.head = async () => null;
assert.equal((await desktopCall(feedPath)).status, 503);
env.RELEASES.head = async () => { throw new Error('R2 unavailable'); };
assert.equal((await desktopCall(feedPath)).status, 503);
// First installs are published independently and cannot be confused with an update.
const installFeedPath = '/downloads/desktop-install-beta.json';
assert.equal((await call(installFeedPath)).status, canonicalStatus(desktopInstallPublication, parseDesktopInstallRelease));
assert.equal((await call('/downloads/lmo_audio_install_unknown.zip')).status, 404);
assert.equal((await call('/downloads/approved-web/private/web.zip')).status, 404);
assert.equal((await call('/downloads/approved-web-versions/a0b1c2d3-1234-1234-1234-123456789abc.json')).status, 404);
const installPayload = {
    ...desktopPayload, type: 'portable-install',
    downloadPath: `/downloads/lmo_audio_install_${desktopPayload.commit}.zip`, sha256: 'f'.repeat(64),
};
let installObject = { size: 32, customMetadata: { sha256: installPayload.sha256 } };
const installKey = installPayload.downloadPath.slice('/downloads/'.length);
const installEnv = {
    ...env,
    RELEASES: {
        head: async key => { assert.equal(key, installKey); return installObject; },
        get: async (key, options) => {
            assert.equal(key, installKey);
            if (!installObject) return null;
            const range = options?.range;
            return { ...installObject, body: new Response(range ? data.subarray(range.offset, range.offset + range.length) : data).body };
        },
    },
};
const installCall = (path, init, publication = { release: installPayload }) => serveDesktopInstallDownload(
    new Request(`https://barorok.ecomarin.workers.dev${path}`, init), installEnv, publication,
);
assert.equal((await installCall(installFeedPath, undefined, { release: null })).status, 404, 'explicit unpublished install contract');
for (const invalid of [desktopPayload, { ...installPayload, origin: 'https://wrong.example' },
    { ...installPayload, downloadPath: '/downloads/unlisted.zip' }, { ...installPayload, bytes: 0 },
    { ...installPayload, sha256: 'invalid' }]) {
    assert.equal((await installCall(installFeedPath, undefined, { release: invalid })).status, 503);
}
assert.equal((await desktopCall(feedPath, undefined, { release: installPayload })).status, 503);
assert.equal((await installCall(installPayload.downloadPath, { method: 'POST' })).status, 405);
assert.equal((await installCall(desktopPayload.downloadPath)).status, 404);
const installFeed = await installCall(installFeedPath);
assert.equal(installFeed.status, 200);
assert.equal(installFeed.headers.get('access-control-allow-origin'), '*');
assert.equal(installFeed.headers.get('cache-control'), 'no-store');
assert.deepEqual(await installFeed.json(), installPayload);
assert.equal(await (await installCall(installFeedPath, { method: 'HEAD' })).text(), '');
const installFull = await installCall(installPayload.downloadPath);
assert.equal(installFull.status, 200);
assert.equal(installFull.headers.get('content-disposition'), 'attachment; filename="LMO_PC_dddddddd.zip"');
assert.deepEqual(Buffer.from(await installFull.arrayBuffer()), data);
const installRange = await installCall(installPayload.downloadPath, { headers: { Range: 'bytes=8-15' } });
assert.equal(installRange.status, 206);
assert.equal(installRange.headers.get('content-range'), 'bytes 8-15/32');
assert.deepEqual(Buffer.from(await installRange.arrayBuffer()), data.subarray(8, 16));
assert.equal((await installCall(installPayload.downloadPath, { headers: { Range: 'bytes=32-' } })).status, 416);
assert.equal((await installCall(installPayload.downloadPath, { method: 'HEAD' })).headers.get('content-length'), '32');
installObject.customMetadata.sha256 = '0'.repeat(64);
assert.equal((await installCall(installFeedPath)).status, 503);
assert.equal((await installCall(installPayload.downloadPath)).status, 503);
installObject.customMetadata.sha256 = installPayload.sha256;
installObject.size = 31;
assert.equal((await installCall(installFeedPath)).status, 503);
installObject = null;
assert.equal((await installCall(installPayload.downloadPath)).status, 503);

// Check the actual canonical route wiring with matching R2 metadata as well as
// the independent, explicit unpublished contracts above. No large fixture body is needed.
for (const [kind, publication, parse, path] of [
    ['update', desktopPublication, parseDesktopRelease, feedPath],
    ['install', desktopInstallPublication, parseDesktopInstallRelease, installFeedPath],
]) {
    if (publication.release === null) continue;
    const parsed = parse(publication.release);
    assert.ok(parsed, 'Canonical published release must parse before an R2 success fixture is accepted');
    const key = new URL(parsed.downloadUrl).pathname.slice('/downloads/'.length);
    const canonicalEnv = { ...env, RELEASES: {
        head: async requestedKey => {
            assert.equal(requestedKey, key);
            return { size: parsed.bytes, customMetadata: { sha256: parsed.sha256 } };
        },
        get: async () => assert.fail('A metadata feed must not read the archive body'),
    } };
    const response = await handler.fetch(new Request(`https://barorok.ecomarin.workers.dev${path}`), canonicalEnv);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await response.json(), publication.release);

    const points = [];
    const zipUrl = `${parsed.downloadUrl}?example=not-recorded`;
    const object = { size: parsed.bytes, customMetadata: { sha256: parsed.sha256 } };
    const metricEnv = {
        ...canonicalEnv,
        DESKTOP_DOWNLOADS: { writeDataPoint: point => points.push(point) },
        RELEASES: { ...canonicalEnv.RELEASES, get: async () => ({ ...object, body: new Response('z').body }) },
    };
    const head = await handler.fetch(new Request(zipUrl, { method: 'HEAD' }), metricEnv);
    assert.equal(head.status, 200);
    if (kind === 'install') {
        assert.equal(head.headers.get('Access-Control-Allow-Origin'), '*');
        assert.equal(head.headers.get('Access-Control-Expose-Headers'), 'Content-Disposition, Content-Length');
    }
    const partial = new Request(zipUrl, { headers: { Range: 'bytes=0-0' } });
    const partialResponse = await handler.fetch(partial, metricEnv);
    assert.equal(partialResponse.status, 206);
    if (kind === 'install') assert.equal(partialResponse.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal((await handler.fetch(partial, { ...metricEnv, RELEASES: { head: async () => null } })).status, 503);
    assert.equal((await handler.fetch(new Request(`https://barorok.ecomarin.workers.dev${path}`), metricEnv)).status, 200);
    assert.deepEqual(points, [['HEAD', 200], ['GET', 206], ['GET', 503]].map(([method, status]) => ({
        indexes: [kind], blobs: [method, publication.release.commit], doubles: [status],
    })));
    assert.equal((await handler.fetch(partial, {
        ...metricEnv,
        DESKTOP_DOWNLOADS: { writeDataPoint() { throw new Error('Analytics unavailable'); } },
    })).status, 206);
}
console.log('Download HTTP/range/metadata checks passed (engine, desktop update and first install)');

// The trial is separate from all public feeds. A failed request never reads the EXE.
const trialUrl = 'https://barorok.ecomarin.workers.dev/downloads/review-test';
const pass = 'example-only-not-a-token';
const trialGrant = {
    sha256: 'a'.repeat(64), bytes: 4, etag: 'f'.repeat(32),
    passwordHash: Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pass))).toString('hex'),
};
const reads = [];
const trialEnv = { RELEASES: { async head() { return { size: 4, etag: 'f'.repeat(32) }; }, async get(key) {
    reads.push(key);
    if (key === 'private/review-test/grant.json') return { size: 210, json: async () => trialGrant };
    assert.equal(key, 'private/review-test/' + trialGrant.sha256 + '.exe');
    return { body: new Response('test').body, size: 4, etag: 'f'.repeat(32) };
} } };
function trialPost(password, origin = new URL(trialUrl).origin) {
    const body = new URLSearchParams({password}).toString();
    return new Request(trialUrl, { method: 'POST', body,
        headers: { origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(body.length) } });
}
assert.equal((await handler.fetch(new Request(trialUrl), trialEnv)).status, 404);
const trialHead = await handler.fetch(new Request(trialUrl, {method:'HEAD'}), trialEnv);
assert.equal(trialHead.status, 204);
assert.equal(trialHead.headers.get('X-Review-Trial-Bytes'), '4');
assert.equal(trialHead.headers.get('X-Review-Trial-Version'), null);
assert.equal(trialHead.headers.get('X-Review-Trial-Built-At'), null);
trialGrant.version = '0.3.7';
trialGrant.generatedAt = '2026-12-28T22:15:00Z';
if (desktopInstallPublication.release) {
    const install = parseDesktopInstallRelease(desktopInstallPublication.release);
    const installKey = new URL(install.downloadUrl).pathname.slice('/downloads/'.length);
    const feed = await handler.fetch(new Request('https://barorok.ecomarin.workers.dev/downloads/desktop-install-beta.json'), {
        RELEASES: {
            head: async key => key === installKey ? { size: install.bytes, customMetadata: { sha256: install.sha256 } }
                : trialEnv.RELEASES.head(key),
            get: async key => {
                assert.equal(key, 'private/review-test/grant.json', 'size lookup never reads the private EXE body');
                return trialEnv.RELEASES.get(key);
            },
        },
    });
    assert.equal(feed.status, 200);
    assert.equal(feed.headers.get('X-Review-Trial'), 'available');
    assert.equal(feed.headers.get('X-Review-Trial-Bytes'), '4');
    for (const [name, value] of [['X-Review-Trial-Bytes', '4'], ['X-Review-Trial-Version', '0.3.7'], ['X-Review-Trial-Built-At', trialGrant.generatedAt]]) {
        assert.equal(feed.headers.get(name), value);
        assert.ok(feed.headers.get('Access-Control-Expose-Headers').split(', ').includes(name));
    }
}
trialGrant.generatedAt = '2026-02-30T00:00:00Z';
const invalidDateHead = await handler.fetch(new Request(trialUrl, { method: 'HEAD' }), trialEnv);
assert.equal(invalidDateHead.status, 204);
assert.equal(invalidDateHead.headers.get('X-Review-Trial-Version'), '0.3.7');
assert.equal(invalidDateHead.headers.get('X-Review-Trial-Built-At'), null);
delete trialGrant.version;
delete trialGrant.generatedAt;
assert.equal((await handler.fetch(trialPost(pass, 'https://example.org'), trialEnv)).status, 404);
assert.equal((await handler.fetch(trialPost('wrong'), trialEnv)).status, 403);
assert.equal((await handler.fetch(trialPost(pass), {RELEASES:{get:async()=>null}})).status, 404);
assert.ok(reads.every(key => key.endsWith('grant.json')));
const trialResult = await handler.fetch(trialPost(pass), trialEnv);
assert.equal(trialResult.status, 200);
assert.equal(trialResult.headers.get('cache-control'), 'private, no-store');
assert.equal(trialResult.headers.get('content-disposition'), 'attachment; filename="LMO_Review_x64-setup.exe"', 'a grant without a version still downloads');
assert.equal(await trialResult.text(), 'test');
for (const version of ['0.3.3', '0.4.0', '1.0.0-rc.1']) {
    trialGrant.version = version;
    const named = await handler.fetch(trialPost(pass), trialEnv);
    assert.equal(named.status, 200);
    assert.equal(named.headers.get('content-disposition'), `attachment; filename="LMO_Review_${version}_x64-setup.exe"`);
    assert.equal(await named.text(), 'test');
}
for (const version of ['', 'v0.3.3', '0.3', '0.3.3"; x="', '0.3.3\r\nX-Test: 1', '../0.3.3', '0.3.3-' + 'a'.repeat(40), 33, null]) {
    trialGrant.version = version;
    assert.equal((await handler.fetch(new Request(trialUrl, {method:'HEAD'}), trialEnv)).status, 404, `rejects grant version ${JSON.stringify(version)}`);
    assert.equal((await handler.fetch(trialPost(pass), trialEnv)).status, 404);
}
delete trialGrant.version;
const trialBody = new URLSearchParams({ password: pass }).toString();
const aliasTrialPost = origin => aliasCall('/downloads/review-test', { method: 'POST', body: trialBody,
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(trialBody.length) } }, trialEnv);
assert.equal((await aliasTrialPost(new URL(trialUrl).origin)).status, 404);
const aliasTrial = await aliasTrialPost(aliasOrigin);
assert.equal(aliasTrial.status, 200);
assert.equal(aliasTrial.headers.get('cache-control'), 'private, no-store');
assert.equal(await aliasTrial.text(), 'test');
const originalHash = trialGrant.passwordHash;
for (const [value, status] of [['abc1234', 200], ['x'.repeat(64), 200], ['short6', 403], ['x'.repeat(65), 403], ['invalid!', 403]]) {
    trialGrant.passwordHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).toString('hex');
    reads.length = 0;
    const response = await handler.fetch(trialPost(value), trialEnv);
    assert.equal(response.status, status);
    if (status === 403) {
        assert.ok(reads.every(key => key.endsWith('grant.json')));
        assert.doesNotMatch(await response.text(), /탭을 닫/);
    }
}
trialGrant.passwordHash = originalHash;
trialGrant.etag = 'e'.repeat(32);
const unavailableTrial = await handler.fetch(new Request(trialUrl, {method:'HEAD'}), trialEnv);
assert.equal(unavailableTrial.status, 404);
assert.equal(unavailableTrial.headers.get('X-Review-Trial-Bytes'), null);
assert.equal((await handler.fetch(trialPost(pass), trialEnv)).status, 404);
trialGrant.etag = 'f'.repeat(32);
trialGrant.bytes++;
assert.equal((await handler.fetch(trialPost(pass), trialEnv)).status, 404);
console.log('Password-protected review download passed');
