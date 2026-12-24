import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import '../../desktop-app/scripts/playwrightBrowsers.mjs';

const origin = 'https://barorok.ecomarin.workers.dev';
const [version = 'live', expectedWebIndex, ...extra] = process.argv.slice(2);
assert(!extra.length && (version === 'live' || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(version)),
    'Pass live or a Cloudflare Worker version ID.');
assert(expectedWebIndex ? /^[0-9a-f]{32}$/.test(expectedWebIndex) : version === 'live',
    'Pass webIndexHash from the promotion result when checking a Worker version.');
const override = version === 'live' ? {} : { 'cloudflare-workers-version-overrides': `barorok="${version}"` };
const loadJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

const engine = await loadJson('./release.json');
const install = (await loadJson('./desktop-install-release.json')).release;
const update = (await loadJson('./desktop-release.json')).release;
const layout = await loadJson('../../scripts/portable_model_layout.json');

async function request(path, init = {}) {
    assert(path.startsWith('/') && new URL(path, origin).origin === origin, 'Expected a same-origin release path.');
    return fetch(new URL(path, origin), {
        ...init, headers: { ...override, ...init.headers }, redirect: 'error', cache: 'no-store',
        signal: AbortSignal.timeout(20000),
    });
}

async function checkFeed(path, expected) {
    const response = await request(path);
    if (expected === null) {
        await response.body?.cancel();
        assert.equal(response.status, 404, path);
        return;
    }
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), expected, path);
}

async function readRange(release, from, to) {
    const length = to - from + 1;
    assert(from >= 0 && to < release.bytes && length > 0 && length <= 2 * 1024 * 1024,
        'Refusing an out-of-bounds or oversized download check.');
    const response = await request(release.downloadPath, { headers: { range: `bytes=${from}-${to}` } });
    if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${from}-${to}/${release.bytes}`
        || Number(response.headers.get('content-length')) !== length) {
        await response.body?.cancel();
        throw new Error(`Unexpected range response HTTP ${response.status} for ${release.downloadPath}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, length);
    return bytes;
}

async function checkDownload(release, signature, expectedFilename) {
    if (release === null) return;
    const head = await request(release.downloadPath, { method: 'HEAD' });
    assert.equal(head.status, 200, release.downloadPath);
    assert.equal(Number(head.headers.get('content-length')), release.bytes);
    assert.equal(head.headers.get('etag'), `"sha256-${release.sha256}"`);
    const filename = expectedFilename ?? (release.type === 'portable-install'
        ? `LMO_PC_${release.commit.slice(0, 8)}.zip` : release.downloadPath.split('/').at(-1));
    assert.equal(head.headers.get('content-disposition'), `attachment; filename="${filename}"`);
    const first = await readRange(release, 0, signature.length - 1);
    assert.deepEqual(first, signature, release.downloadPath);
}

async function checkBundledDiarization(release) {
    const model = layout.models.find(entry => entry.key === 'diarization');
    assert(model?.requiredMarkers.length, 'Diarization has no required markers in the portable model layout.');

    // The Windows portable ZIP is classic ZIP. Fetch its directory, never the model payload.
    const tailStart = Math.max(0, release.bytes - (65535 + 22));
    const tail = await readRange(release, tailStart, release.bytes - 1);
    let footer = tail.length - 22;
    while (footer >= 0 && (tail.readUInt32LE(footer) !== 0x06054b50
        || footer + 22 + tail.readUInt16LE(footer + 20) !== tail.length)) footer--;
    assert(footer >= 0, 'The ZIP end-of-central-directory record is missing.');
    assert.equal(tail.readUInt16LE(footer + 4), 0, 'Multi-disk ZIP is unsupported.');
    assert.equal(tail.readUInt16LE(footer + 6), 0, 'Multi-disk ZIP is unsupported.');
    const count = tail.readUInt16LE(footer + 10);
    const size = tail.readUInt32LE(footer + 12);
    const start = tail.readUInt32LE(footer + 16);
    assert(count > 0 && tail.readUInt16LE(footer + 8) === count && start + size === tailStart + footer,
        'The ZIP central directory has an invalid size or entry count.');
    const directory = start >= tailStart ? tail.subarray(start - tailStart, footer) : await readRange(release, start, start + size - 1);
    const prefix = `lmo_audio/${layout.canonical}/${model.portableDir}/`;
    const entries = new Set();
    let offset = 0;
    for (let index = 0; index < count; index++) {
        assert(offset + 46 <= directory.length && directory.readUInt32LE(offset) === 0x02014b50,
            'The ZIP central directory entry is invalid.');
        const nameLength = directory.readUInt16LE(offset + 28);
        const nameEnd = offset + 46 + nameLength;
        const next = nameEnd + directory.readUInt16LE(offset + 30) + directory.readUInt16LE(offset + 32);
        assert(next <= directory.length, 'The ZIP central directory entry is truncated.');
        if (directory.readUInt32LE(offset + 24) > 0) {
            entries.add(directory.toString('utf8', offset + 46, nameEnd).replaceAll('\\', '/'));
        }
        offset = next;
    }
    assert.equal(offset, directory.length);
    for (const marker of model.requiredMarkers) assert(entries.has(prefix + marker), `Missing ZIP model file: ${marker}`);
    return { modelFiles: model.requiredMarkers.length, directoryBytes: tail.length + (start < tailStart ? directory.length : 0) };
}

async function checkBrowser() {
    const require = createRequire(new URL('../../desktop-app/package.json', import.meta.url));
    const { chromium } = require('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
        // Exercise the supported desktop download even on a non-Windows test host.
        await context.addInitScript(() => {
            Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Windows' }, configurable: true });
        });
        await context.route(/^https?:\/\/(127\.0\.0\.1|localhost)(?=[:/])/, route => route.abort());
        let reviewAvailable = false;
        await context.route(`${origin}/**`, async route => {
            const path = new URL(route.request().url()).pathname;
            if (path.startsWith('/downloads/') && /\.(zip|exe)$/i.test(path)) return route.abort();
            if (path === '/downloads/desktop-install-beta.json' && expectedWebIndex) {
                const response = await route.fetch({ headers: { ...route.request().headers(), ...override }, maxRedirects: 0 });
                reviewAvailable = response.headers()['x-review-trial'] === 'available';
                return route.fulfill({ response });
            }
            return route.continue({ headers: { ...route.request().headers(), ...override } });
        });
        let rejected = 0;
        await context.route(origin + '/downloads/review-test', route => {
            if (route.request().method() === 'POST') rejected++;
            return route.fulfill({ status: 403, body: 'mock' });
        });
        const page = await context.newPage();
        const response = await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 25000 });
        assert.equal(response?.status(), 200, 'The public web page did not load.');
        // Cloudflare Assets uses SHA-256 of the base64 body plus the extension,
        // truncated to 32 digits. Compare the HTML the browser actually loaded.
        const base64 = (await response.body()).toString('base64');
        const indexHash = createHash('sha256').update(base64 + 'html').digest('hex').slice(0, 32);
        if (expectedWebIndex) assert.equal(indexHash, expectedWebIndex, 'The browser loaded a different web index.');
        const header = page.locator('.writer-header');
        await header.waitFor();
        if (await page.locator('.local-processing-dialog').isVisible()) await page.keyboard.press('Escape');
        await page.locator('#meeting-purpose + p').getByText('* 필수 입력', { exact: true }).waitFor();
        assert.equal(await header.getByText('* 필수 입력', { exact: true }).count(), 0);
        await page.getByRole('button', { name: 'PC 버전 받기', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'PC 버전 받기' });
        if (install) {
            // A rollback or engine-only handoff may still use the prior web assets.
            const zipName = /^회의록 (?:PC앱|데스크톱 앱) ZIP 다운로드$/;
            const link = dialog.getByRole('link', { name: zipName });
            const button = dialog.getByRole('button', { name: zipName });
            await link.or(button.and(page.locator(':enabled'))).waitFor();
            if (await link.isVisible()) {
                assert.equal(await link.getAttribute('href'), origin + install.downloadPath);
            } else {
                // The popup's streamed transfer must target the expected ZIP; the route above aborts the body.
                const request = page.waitForRequest(origin + install.downloadPath);
                await button.click();
                assert.equal((await request).method(), 'GET');
                await button.and(page.locator(':enabled')).waitFor();
            }
            if (reviewAvailable) {
                assert.equal(await dialog.getByText('시험용', { exact: true }).count(), 0);
                await dialog.getByRole('button', { name: /^LMO (?:심사지원 PC앱|심사 지원 시스템) 다운로드$/ }).click();
                await dialog.getByLabel('다운로드 비밀번호', { exact: true }).fill('fixture');
                await dialog.locator('form button[type="submit"]').click();
                await dialog.getByText('비밀번호가 맞지 않습니다.', { exact: true }).waitFor();
                assert.equal(rejected, 1);
                assert.equal(context.pages().length, 1);
            }
        } else {
            await dialog.getByText('아직 다운로드가 공개되지 않았습니다', { exact: true }).waitFor();
        }
        const script = await page.locator('script[type="module"][src^="/assets/"]').first().getAttribute('src');
        assert(script, 'The public web build script was not found.');
        return { version, indexHash, entryAsset: script, identityVerified: Boolean(expectedWebIndex) };
    } finally {
        await browser.close();
    }
}

const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
await Promise.all([
    checkFeed('/downloads/engine-beta.json', engine),
    checkFeed('/downloads/desktop-install-beta.json', install),
    checkFeed('/downloads/desktop-beta.json', update),
]);
await Promise.all([
    checkDownload(engine, Buffer.from('MZ'), `LMO-Audio-Connection-Setup-${engine.engineVersion}.exe`),
    checkDownload(install, zip),
    checkDownload(update, zip),
]);
const diarization = install ? await checkBundledDiarization(install) : null;
const web = await checkBrowser();
console.log(JSON.stringify({
    web,
    desktopInstall: install && { commit: install.commit, bytes: install.bytes, sha256: install.sha256, diarization },
    desktopUpdate: update && { commit: update.commit, sha256: update.sha256 },
    engine: { version: engine.engineVersion, signed: engine.signed, sha256: engine.sha256 },
}, null, 2));
