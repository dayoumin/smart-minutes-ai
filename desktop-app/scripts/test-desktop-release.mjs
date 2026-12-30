import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DESKTOP_RELEASE_ORIGIN, fetchDesktopRelease, fetchDesktopInstallRelease, isNewerDesktopRelease, parseDesktopRelease, parseDesktopInstallRelease, parseDesktopReleaseIdentity } from '../src/desktopRelease.ts';
import { parseDesktopInstallRelease as parseWorkerDesktopInstallRelease } from '../../deploy/cloudflare/src/desktopInstallRelease.ts';
import { requestDesktopInstallArchive } from '../src/publicDesktopArchive.ts';
import { reviewTrialFilename } from '../src/reviewTrialDownload.ts';

const current = { commit: 'a'.repeat(40), generatedAt: '2026-10-25T09:12:34.1234567+09:00' };
const metadata = {
    schemaVersion: 1, type: 'portable-update', origin: DESKTOP_RELEASE_ORIGIN,
    commit: 'b'.repeat(40), generatedAt: '2026-10-26T09:12:34.1234567+09:00',
    downloadPath: `/downloads/lmo_audio_update_${'b'.repeat(40)}.zip`, bytes: 12345, sha256: 'c'.repeat(64),
};

test('desktop identities use portable build timestamps and commits independently of the product version', () => {
    assert.deepEqual(parseDesktopReleaseIdentity(current), current);
    assert.equal(isNewerDesktopRelease(metadata, current), true);
    for (const installed of [null, {}, { commit: '0.1.0', generatedAt: current.generatedAt }, { ...current, generatedAt: 'unknown' }]) {
        assert.equal(isNewerDesktopRelease(metadata, installed), false);
    }
    assert.equal(isNewerDesktopRelease(metadata, metadata), false);
    assert.equal(isNewerDesktopRelease({ ...metadata, commit: current.commit }, current), false);
    assert.equal(isNewerDesktopRelease({ ...metadata, generatedAt: current.generatedAt }, current), false);
    assert.equal(isNewerDesktopRelease(current, metadata), false);
    assert.equal(isNewerDesktopRelease({ ...metadata, generatedAt: '2026-10-25T00:12:34.123Z' }, current), false);
    for (const generatedAt of ['2026-02-30T00:00:00Z', '2026-10-26', '2026-10-26T24:00:00Z', '2026-10-26T00:00:00', 'junk']) {
        assert.equal(parseDesktopReleaseIdentity({ ...current, generatedAt }), null);
    }
});

test('desktop update links require the fixed public origin and full-commit ZIP contract', () => {
    assert.deepEqual(parseDesktopRelease(metadata), {
        commit: metadata.commit, generatedAt: metadata.generatedAt, bytes: metadata.bytes, sha256: metadata.sha256,
        downloadUrl: DESKTOP_RELEASE_ORIGIN + metadata.downloadPath,
    });
    for (const change of [
        { type: 'engine' }, { schemaVersion: 2 }, { origin: 'https://other.example' },
        { downloadPath: '/downloads/setup.exe' }, { downloadPath: `/downloads/lmo_audio_update_${'a'.repeat(40)}.zip` },
        { downloadPath: metadata.downloadPath + '?token=x' }, { downloadPath: '//other.example/update.zip' },
        { bytes: 0 }, { bytes: Number.MAX_SAFE_INTEGER + 1 }, { sha256: 'invalid' }, { commit: 'b'.repeat(7) },
    ]) assert.equal(parseDesktopRelease({ ...metadata, ...change }), null);
});

test('desktop metadata requests are anonymous, cancellable and fail quietly when unpublished or offline', async t => {
    const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(String(url), `${DESKTOP_RELEASE_ORIGIN}/downloads/desktop-beta.json`);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.cache, 'no-store');
        assert.equal(init.redirect, 'error');
        assert.equal(init.referrerPolicy, 'no-referrer');
        return Response.json(metadata);
    });
    assert.deepEqual(await fetchDesktopRelease(), parseDesktopRelease(metadata));
    for (const status of [404, 503]) {
        mock.mock.mockImplementation(async () => new Response('unpublished', { status }));
        assert.equal(await fetchDesktopRelease(), null);
    }
    mock.mock.mockImplementation(async () => new Response('<html>not metadata</html>'));
    assert.equal(await fetchDesktopRelease(), null);
    mock.mock.mockImplementation(async () => { throw new TypeError('offline'); });
    assert.equal(await fetchDesktopRelease(), null);
    mock.mock.mockImplementation(async (_url, { signal }) => {
        signal.throwIfAborted();
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const controller = new AbortController();
    const pending = fetchDesktopRelease(controller.signal);
    controller.abort();
    assert.equal(await pending, null);
    assert.equal(await fetchDesktopRelease(controller.signal), null);
});

const installMetadata = { ...metadata, type: 'portable-install', downloadPath: `/downloads/lmo_audio_install_${metadata.commit}.zip` };

test('ZIP transfer requests only the verified public install URL without credentials', async t => {
    const release = parseDesktopInstallRelease(installMetadata);
    const controller = new AbortController();
    const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, release.downloadUrl);
        assert.deepEqual(init, { method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal });
        return new Response('fixture');
    });
    await requestDesktopInstallArchive(release, controller.signal);
    await assert.rejects(requestDesktopInstallArchive({ ...release, downloadUrl: 'https://example.invalid/installer.zip' }, controller.signal));
    assert.equal(mock.mock.callCount(), 1);
});

test('new-install and update ZIPs stay separate and the frontend matches the public Worker contract', () => {
    assert.equal(parseDesktopInstallRelease(metadata), null);
    assert.equal(parseDesktopRelease(installMetadata), null);
    assert.deepEqual(parseDesktopInstallRelease(installMetadata), parseWorkerDesktopInstallRelease(installMetadata));
    assert.equal(parseDesktopInstallRelease(installMetadata)?.downloadUrl, DESKTOP_RELEASE_ORIGIN + installMetadata.downloadPath);
    for (const change of [
        { schemaVersion: 2 }, { type: 'portable-update' }, { origin: 'https://other.example' },
        { downloadPath: `/downloads/lmo_audio_update_${metadata.commit}.zip` },
        { downloadPath: `/downloads/lmo_audio_install_${'a'.repeat(40)}.zip` },
        { downloadPath: installMetadata.downloadPath + '?token=secret' }, { bytes: 0 }, { bytes: 1.5 },
        { sha256: 'invalid' }, { commit: 'short' }, { generatedAt: '2026-02-30T00:00:00Z' },
    ]) {
        const payload = { ...installMetadata, ...change };
        assert.equal(parseDesktopInstallRelease(payload), null);
        assert.deepEqual(parseDesktopInstallRelease(payload), parseWorkerDesktopInstallRelease(payload));
    }
});

test('desktop install displays an explicit product version only when it has a release version format', () => {
    const release = parseDesktopInstallRelease(installMetadata);
    assert.equal(release.version, undefined);
    assert.deepEqual(parseDesktopInstallRelease({ ...installMetadata, version: '0.4.0' }), { ...release, version: '0.4.0' });
    for (const version of [installMetadata.commit, installMetadata.commit.slice(0, 8), '01.2.3', '1.2', 3, null]) {
        assert.deepEqual(parseDesktopInstallRelease({ ...installMetadata, version }), release);
    }
});

test('review installer is saved under the versioned name sent by the Worker', () => {
    const header = name => `attachment; filename="${name}"`;
    for (const version of ['0.3.3', '0.4.0', '1.0.0-rc.1']) {
        assert.equal(reviewTrialFilename(header(`LMO_Review_${version}_x64-setup.exe`)), `LMO_Review_${version}_x64-setup.exe`);
    }
    for (const value of [null, '', 'attachment', header('LMO_Review_x64-setup.exe'), header('LMO_Review_Test_x64.exe'),
        header('../LMO_Review_0.3.3_x64-setup.exe'), header('LMO_Review_0.3.3_x64-setup.exe.bat'), header('other.exe')]) {
        assert.equal(reviewTrialFilename(value), 'LMO_Review_x64-setup.exe');
    }
});

test('install lookup requests only anonymous metadata and separates unpublished from failure', async t => {
    const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(String(url), `${DESKTOP_RELEASE_ORIGIN}/downloads/desktop-install-beta.json`);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        assert.equal(init.referrerPolicy, 'no-referrer');
        assert.equal(init.cache, 'no-store');
        assert.equal(init.headers, undefined);
        return Response.json(installMetadata);
    });
    assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'available', release: parseDesktopInstallRelease(installMetadata) });
    mock.mock.mockImplementation(async () => Response.json(installMetadata, { headers: { 'X-Review-Trial': 'available', 'X-Review-Trial-Bytes': '234567890' } }));
    assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'available', release: parseDesktopInstallRelease(installMetadata), reviewTrial: true, reviewTrialBytes: 234567890 });
    mock.mock.mockImplementation(async () => Response.json({ ...installMetadata, version: '0.4.0' }, { headers: {
        'X-Review-Trial': 'available', 'X-Review-Trial-Bytes': '234567890',
        'X-Review-Trial-Version': '0.3.7', 'X-Review-Trial-Built-At': '2026-12-28T22:15:00Z',
    } }));
    assert.deepEqual(await fetchDesktopInstallRelease(), {
        status: 'available', release: parseDesktopInstallRelease({ ...installMetadata, version: '0.4.0' }),
        reviewTrial: true, reviewTrialBytes: 234567890, reviewTrialVersion: '0.3.7', reviewTrialGeneratedAt: '2026-12-28T22:15:00Z',
    });
    mock.mock.mockImplementation(async () => Response.json(installMetadata, { headers: {
        'X-Review-Trial': 'available', 'X-Review-Trial-Version': 'abcdef12', 'X-Review-Trial-Built-At': '2026-02-30T00:00:00Z',
    } }));
    assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'available', release: parseDesktopInstallRelease(installMetadata), reviewTrial: true });
    for (const bytes of ['0', 'invalid', '3.5', '99999999999999999']) {
        mock.mock.mockImplementation(async () => Response.json(installMetadata, { headers: { 'X-Review-Trial': 'available', 'X-Review-Trial-Bytes': bytes } }));
        assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'available', release: parseDesktopInstallRelease(installMetadata), reviewTrial: true });
    }
    mock.mock.mockImplementation(async () => new Response('not published', { status: 404 }));
    assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'unpublished' });
    for (const body of [Response.json(metadata), new Response('unavailable', { status: 503 }), new Response('<html>')]) {
        mock.mock.mockImplementation(async () => body);
        assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'error' });
    }
    mock.mock.mockImplementation(async (_url, { signal }) => {
        signal.throwIfAborted();
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const controller = new AbortController();
    const pending = fetchDesktopInstallRelease(controller.signal);
    controller.abort();
    assert.deepEqual(await pending, { status: 'error' });
    assert.deepEqual(await fetchDesktopInstallRelease(controller.signal), { status: 'error' });
});

test('install lookup recovers review availability after the first request times out', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const mock = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        if (mock.mock.callCount() === 0) {
            return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
        assert.equal(signal.aborted, false);
        return Response.json(installMetadata, { headers: { 'X-Review-Trial': 'available' } });
    });
    const pending = fetchDesktopInstallRelease();
    t.mock.timers.tick(5000);
    assert.deepEqual(await pending, { status: 'available', release: parseDesktopInstallRelease(installMetadata), reviewTrial: true });
    assert.equal(mock.mock.callCount(), 2);
});

test('install lookup uses the same-origin Pages endpoint when the separate Worker address is unreachable', async t => {
    const pagesOrigin = 'https://nifs-lmo.pages.dev';
    const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: pagesOrigin } });
    t.after(() => {
        if (locationDescriptor) Object.defineProperty(globalThis, 'location', locationDescriptor);
        else Reflect.deleteProperty(globalThis, 'location');
    });
    const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (new URL(url).origin === DESKTOP_RELEASE_ORIGIN) throw new TypeError('fixture blocks the Worker origin');
        assert.equal(String(url), `${pagesOrigin}/downloads/desktop-install-beta.json`);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        return Response.json(installMetadata, { headers: { 'X-Review-Trial': 'available', 'X-Review-Trial-Bytes': '234567890' } });
    });
    assert.deepEqual(await fetchDesktopInstallRelease(), {
        status: 'available', release: parseDesktopInstallRelease(installMetadata), reviewTrial: true, reviewTrialBytes: 234567890,
    });
    assert.equal(mock.mock.callCount(), 1);

    mock.mock.mockImplementation(async url => {
        assert.equal(String(url), `${DESKTOP_RELEASE_ORIGIN}/downloads/desktop-install-beta.json`);
        return Response.json(installMetadata);
    });
    for (const origin of ['http://nifs-lmo.pages.dev', 'https://preview.nifs-lmo.pages.dev', 'https://nifs-lmo.pages.dev.example.invalid']) {
        Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin } });
        assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'available', release: parseDesktopInstallRelease(installMetadata) });
    }
    assert.equal(mock.mock.callCount(), 4);
});

test('install lookup retries one temporary server error and stops if the caller cancels', async t => {
    const mock = t.mock.method(globalThis, 'fetch', async () => new Response('unavailable', { status: 503 }));
    assert.deepEqual(await fetchDesktopInstallRelease(), { status: 'error' });
    assert.equal(mock.mock.callCount(), 2);

    const controller = new AbortController();
    mock.mock.mockImplementation(async () => {
        controller.abort();
        throw new TypeError('fixture connection failed');
    });
    assert.deepEqual(await fetchDesktopInstallRelease(controller.signal), { status: 'error' });
    assert.equal(mock.mock.callCount(), 3);
});
