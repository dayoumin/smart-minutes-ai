import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { requireUnchangedDesktopPublication } from './check-published-desktop.mjs';
import { promote, unpackWeb } from './promote-worker.mjs';
import { activateProductionCandidate, candidateWorkerSource, captureDesktopRollback, combineFreshWebEnginePublication,
    engineWebBaseline, parseEngineWorkerOption, parseFreshWebEngineOption, requireDesktopArchives, requireEngineDescriptorUpgrade,
    requireProductionBaseline, requireSlowPcUpgrade, requireStandaloneEngine, requireStandaloneWeb, verifyProductionDesktopFeeds } from './promote.mjs';
import { requireLiveEngine } from './require-live-engine.mjs';
import trialApp from './trial-desktop.mjs';
import { desktopInstallFile, desktopInstallKind, desktopUpdateFile, desktopUpdateKind } from './contract.mjs';
import { approvedWebArchiveKey, approvedWebVersionKey, combineDesktopPublication, combineEnginePublication,
    desktopDescriptor, engineHandoffInstallerName, verifyDesktopPair } from './promotion-contract.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const secret = '1'.repeat(64);
const ticket = '2'.repeat(32);
const web = zipSync({ './index.html': strToU8('<!doctype html>'), './assets/app.js': strToU8('test();') });
const installer = strToU8('installer fixture');

test('engine-only production can use a separate reviewed GitHub Worker attempt', () => {
    assert.equal(parseEngineWorkerOption('production-candidate', true, []), null);
    assert.deepEqual(parseEngineWorkerOption('production-candidate', true, ['--worker-run', '123', '1']), { id: '123', attempt: '1' });
    for (const [mode, paired, extra] of [
        ['trial', true, ['--worker-run', '123', '1']],
        ['production-candidate', false, ['--worker-run', '123', '1']],
        ['production-candidate', true, ['--worker-run', '123']],
        ['production-candidate', true, ['--worker-run', '0', '1']],
        ['production-candidate', true, ['--worker-run', '123', '1', 'extra']],
    ]) assert.throws(() => parseEngineWorkerOption(mode, paired, extra), /production engine-only/);
});
const prefix = `${'3'.repeat(40)}/100/1/11111111-1111-1111-1111-111111111111`;
const webRecord = { key: `${prefix}/web.zip`, size: web.length, sha256: digest(web) };
const engineRecord = { key: `${prefix}/engine.exe`, name: 'Barorok-Local-Engine-Setup-0.0.0-handoff-check.exe',
    size: installer.length, sha256: digest(installer) };

const previousVersion = '11111111-1111-1111-1111-111111111111';
const candidateVersion = '22222222-2222-2222-2222-222222222222';
const interveningVersion = '33333333-3333-3333-3333-333333333333';

async function activationFixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'barorok-activation-test-'));
    const lockPath = join(dir, 'activation.lock');
    t.after(async () => {
        await rm(lockPath, { force: true });
        await rmdir(dir);
    });
    return { lockPath };
}

function productionDeployment(initial, { deployResult = candidateVersion } = {}) {
    let active = initial;
    const deployments = [];
    const cf = async (path, options) => {
        if (path === '/workers/scripts/barorok/deployments?per_page=1') {
            return Response.json({ result: { deployments: [{ versions: [
                { version_id: active, percentage: 100 }, { version_id: candidateVersion, percentage: 0 },
            ] }] } });
        }
        assert.equal(path, '/workers/scripts/barorok/deployments');
        assert.equal(options.method, 'POST');
        deployments.push(JSON.parse(options.body));
        active = deployResult;
        return Response.json({ success: true });
    };
    return { cf, deployments, setActive: version => { active = version; } };
}

test('production preparation captures the active baseline and detects a change when rechecking it', async () => {
    const { cf, setActive } = productionDeployment(previousVersion);
    const baseline = await requireProductionBaseline(cf);
    assert.equal(baseline, previousVersion);
    assert.equal(await requireProductionBaseline(cf, baseline), baseline);
    setActive(interveningVersion);
    await assert.rejects(requireProductionBaseline(cf, baseline), /active Worker version changed/);
});

test('production activation cannot switch a stale candidate or replay a completed activation', async (t) => {
    const lock = await activationFixture(t);
    const candidate = { worker: 'barorok', version: candidateVersion, previousWorkerVersion: previousVersion };
    const { cf, deployments, setActive } = productionDeployment(interveningVersion);
    await assert.rejects(activateProductionCandidate(cf, candidate, lock), /active Worker version changed/);
    await assert.rejects(activateProductionCandidate(cf, { ...candidate, worker: 'trial' }, lock), /production-candidate/);
    assert.deepEqual(deployments, []);
    setActive(previousVersion);
    assert.equal((await activateProductionCandidate(cf, candidate, lock)).alreadyActive, false);
    assert.equal((await activateProductionCandidate(cf, candidate, lock)).alreadyActive, true);
    assert.deepEqual(deployments, [{ strategy: 'percentage', versions: [{ version_id: candidateVersion, percentage: 100 }] }]);
});

test('production activation holds the lock when the candidate is not confirmed after the request', async (t) => {
    const lock = await activationFixture(t);
    const candidate = { worker: 'barorok', version: candidateVersion, previousWorkerVersion: previousVersion };
    const { cf, deployments } = productionDeployment(previousVersion, { deployResult: interveningVersion });
    await assert.rejects(activateProductionCandidate(cf, candidate, lock), /not confirmed at 100%/);
    assert.equal(JSON.parse(await readFile(lock.lockPath, 'utf8')).version, candidateVersion);
    await assert.rejects(activateProductionCandidate(cf, candidate, lock), /running or needs reconciliation/);
    assert.equal(deployments.length, 1);
});

test('an optional slow PC trace must prove a successful upgrade of the engine candidate', () => {
    const web = { worker: 'barorok', version: candidateVersion, previousWorkerVersion: previousVersion };
    const engine = { ...web, installer: { key: 'Barorok-Local-Engine-Setup-0.1.27-beta-1.exe', size: 1, sha256: 'a'.repeat(64) } };
    const unexpected = () => assert.fail('No trace may be judged');
    assert.equal(requireSlowPcUpgrade(web, [], unexpected), null);
    assert.equal(requireSlowPcUpgrade(engine, [], unexpected), null);
    assert.throws(() => requireSlowPcUpgrade(web, ['--slow-pc-trace', 'trace.txt'], unexpected), /only to a candidate with an engine/);
    for (const options of [['--slow-pc-trace'], ['--slow-pc-trace', ''], ['trace.txt'], ['--slow-pc-trace', 'a.txt', 'b.txt']]) {
        assert.throws(() => requireSlowPcUpgrade(engine, options, unexpected), /Use --slow-pc-trace/);
    }
    for (const broken of [{ ...web, engineSource: 'b'.repeat(40) }, { ...web, installer: {} }, { ...web, installer: { key: 'other.exe' } }]) {
        assert.throws(() => requireSlowPcUpgrade(broken, [], unexpected), /no valid engine installer name/);
        assert.throws(() => requireSlowPcUpgrade(broken, ['--slow-pc-trace', 'trace.txt'], unexpected), /no valid engine installer name/);
    }
    const judged = [];
    const judge = accepted => (path, version) => { judged.push([path, version]); return { accepted, report: 'step times' }; };
    assert.equal(requireSlowPcUpgrade(engine, ['--slow-pc-trace', 'trace.txt'], judge(true)), 'step times');
    assert.throws(() => requireSlowPcUpgrade(engine, ['--slow-pc-trace', 'trace.txt'], judge(false)), /does not prove an upgrade to 0\.1\.27-beta-1:\nstep times/);
    assert.deepEqual(judged, Array(2).fill([resolve('trace.txt'), '0.1.27-beta-1']));
});

test('the direct deploy command cannot publish another engine', async () => {
    const release = JSON.parse(await readFile(new URL('../release.json', import.meta.url), 'utf8'));
    const answer = (body, status = 200) => async url => {
        assert.equal(url, 'https://barorok.ecomarin.workers.dev/downloads/engine-beta.json');
        return Response.json(body, { status });
    };
    // Other descriptor fields, such as retained old links, may still be edited.
    await requireLiveEngine({ ...release, previousDownloadPaths: [] }, answer(release));
    for (const change of [{ engineVersion: '9.9.9' }, { sha256: 'f'.repeat(64) }, { bytes: 1 }, { downloadPath: '/downloads/other.exe' }]) {
        await assert.rejects(requireLiveEngine({ ...release, ...change }, answer(release)), /would change the public engine/);
    }
    await assert.rejects(requireLiveEngine(release, answer({})), /would change the public engine/);
    await assert.rejects(requireLiveEngine(release, answer({}, 503)), /HTTP 503/);
    const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.ok(scripts.deploy.startsWith('node handoff/require-live-engine.mjs && '));
});

test('the slow PC trace is judged by the real step time check', { skip: process.platform !== 'win32' }, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'slow-pc-trace-'));
    t.after(() => rm(folder, { recursive: true }));
    const path = join(folder, 'LMO-engine-install-fixture.txt');
    const engine = { installer: { key: 'Barorok-Local-Engine-Setup-0.1.27.exe' } };
    const write = async (version, helperMs) => {
        let elapsed = 0;
        const lines = [];
        const add = (entry, ms) => lines.push(`time local=10:00:00 elapsed_ms=${elapsed += ms} delta_ms=${ms}`, entry);
        add(`installer.begin version=${version}`, 0);
        for (const [pid, stage] of ['preflight', 'stage.validate', 'program.validate', 'engine.stop.check', 'engine.start.probe', 'program.cleanup'].entries()) {
            add(`process.begin stage=${stage} pid=${pid} limit_ms=120000`, 10);
            add(`process.end stage=${stage} pid=${pid} result=0 win32=0 tree=empty`, helperMs);
        }
        add('installer.success', 10);
        await writeFile(path, `${lines.join('\r\n')}\r\n`);
    };
    const options = ['--slow-pc-trace', path];
    await write('0.1.27', 41_000);
    assert.match(requireSlowPcUpgrade(engine, options), /Every step finished within half of its limit/);
    await write('0.1.27', 61_000);
    assert.throws(() => requireSlowPcUpgrade(engine, options), /does not prove an upgrade to 0\.1\.27/);
    await write('0.1.26', 41_000);
    assert.throws(() => requireSlowPcUpgrade(engine, options), /does not prove an upgrade to 0\.1\.27/);
});

test('two activation attempts on one PC cannot both reach the Cloudflare API', async (t) => {
    const lock = await activationFixture(t);
    const candidate = { worker: 'barorok', version: candidateVersion, previousWorkerVersion: previousVersion };
    const { cf, deployments } = productionDeployment(previousVersion);
    const posted = Promise.withResolvers();
    const release = Promise.withResolvers();
    const first = activateProductionCandidate(async (path, options) => {
        if (options?.method === 'POST') {
            posted.resolve();
            await release.promise;
        }
        return cf(path, options);
    }, candidate, lock);
    try {
        await Promise.race([posted.promise, first]);
        const secondApi = () => assert.fail('A competing attempt must not read or change the active deployment');
        await assert.rejects(activateProductionCandidate(secondApi, { ...candidate, version: interveningVersion }, lock), /running or needs reconciliation/);
    } finally {
        release.resolve();
        await first;
    }
    assert.equal(deployments.length, 1);
    await assert.rejects(activateProductionCandidate(cf, { ...candidate, version: interveningVersion }, lock), /active Worker version changed/);
});

function request(action, token = secret, payload) {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    return new Request(`https://trial.example/v1/promotion/${ticket}/${action}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`,
            ...(body ? { 'content-length': Buffer.byteLength(body).toString() } : {}) }, body,
    });
}

test('production candidates preserve unrelated public desktop feeds', async () => {
    const installation = { release: { sha256: 'existing-installation' } };
    const update = { release: { sha256: 'existing-update' } };
    const readPublication = async file => file === 'desktop-install-release.json' ? installation : update;
    const liveFeeds = {
        'desktop-install-beta.json': installation.release,
        'desktop-beta.json': update.release,
    };
    const request = async url => {
        const feed = new URL(url).pathname.split('/').at(-1);
        return liveFeeds[feed] === null ? new Response(null, { status: 404 }) : Response.json(liveFeeds[feed]);
    };

    await verifyProductionDesktopFeeds({}, readPublication, request);
    liveFeeds['desktop-install-beta.json'] = null;
    await assert.rejects(verifyProductionDesktopFeeds({}, readPublication, request), /desktop-install-beta.json/);
    installation.release = null;
    await verifyProductionDesktopFeeds({}, readPublication, request);
    liveFeeds['desktop-beta.json'] = { sha256: 'newer-update' };
    await assert.rejects(verifyProductionDesktopFeeds({}, readPublication, request), /desktop-beta.json/);
    await assert.rejects(verifyProductionDesktopFeeds({ desktopBaseline: { release: {} } }, readPublication, request), /approved baseline/);
});

test('only an explicit unpublished descriptor permits HTTP 404', async () => {
    const feed = '/downloads/desktop-install-beta.json';
    await assert.rejects(requireUnchangedDesktopPublication(feed, {}, async () => new Response(null, { status: 404 })), /HTTP 404/);
    await assert.rejects(requireUnchangedDesktopPublication(feed, { release: null }, async () => new Response(null, { status: 503 })), /HTTP 503/);
    await assert.rejects(requireUnchangedDesktopPublication(feed, { release: null }, async () => Response.json({
        sha256: 'published-zip',
    })), /would change/);
});

function privateArchiveStore() {
    const objects = new Map();
    return {
        objects,
        head: async key => objects.get(key) ?? null,
        get: async key => {
            const object = objects.get(key);
            if (!object) return null;
            const response = new Response(object.bytes);
            return { ...object, body: response.body, text: () => response.text(), arrayBuffer: () => response.arrayBuffer() };
        },
        put: async (key, value, options) => {
            assert.equal(options.onlyIf.get('if-none-match'), '*');
            if (objects.has(key)) return null;
            const bytes = Buffer.from(value);
            if (options.sha256) assert.equal(digest(bytes), options.sha256);
            const object = { bytes, size: bytes.length, customMetadata: options.customMetadata,
                checksums: { sha256: Buffer.from(digest(bytes), 'hex') } };
            objects.set(key, object);
            return object;
        },
    };
}

const activeVersion = 'a0b1c2d3-1234-1234-1234-123456789abc';
const newVersion = 'b0b1c2d3-1234-1234-1234-123456789abc';

function mockCloudflare(output, versions = [{ version_id: activeVersion, percentage: 100 }],
    annotations = { 'workers/message': 'GitHub Actions 100', 'workers/tag': prefix.split('/')[0] }) {
    return async path => {
        if (path === '/workers/scripts/barorok/deployments?per_page=1') {
            return Response.json({ result: { deployments: [{ versions }] } });
        }
        if (path === `/workers/workers/barorok/versions/${activeVersion}`) {
            return Response.json({ result: { id: activeVersion, annotations } });
        }
        assert.match(path, /^\/r2\/buckets\/barorok-releases\/objects\/approved-web-versions\//);
        const key = path.split('/objects/')[1];
        const object = output.objects.get(key);
        return object ? new Response(object.bytes) : Response.json({ errors: [{ code: 10007 }] }, { status: 404 });
    };
}

test('an engine-only candidate keeps the exact active web archive after staging expires', async (t) => {
    const output = privateArchiveStore();
    const production = { ...env({ keepWeb: true }), TRIAL: 'false', OUTPUT: output };
    const stagedManifest = await promote(request('approved-web-manifest'), production);
    assert.equal(stagedManifest.status, 200);
    const manifest = await stagedManifest.json();
    assert.deepEqual([...output.objects.keys()], [approvedWebArchiveKey(webRecord)]);
    // A verified candidate ZIP is insufficient until the echoed version receipt
    // belongs to the active deployment.
    const cloud = mockCloudflare(output);
    const readStaging = t.mock.fn(async () => { throw new Error('staging expired'); });
    await assert.rejects(engineWebBaseline(cloud, '100', '1', readStaging), /staging expired/);
    const record = request('web-version', secret, { version: activeVersion });
    assert.deepEqual(await (await promote(record, production)).json(), webRecord);
    const baseline = await engineWebBaseline(cloud, '100', '1', readStaging);
    assert.deepEqual(baseline, { source: prefix.split('/')[0], web: webRecord, activeVersion, reuseApprovedWeb: true });
    assert.equal(readStaging.mock.callCount(), 1);
    await assert.rejects(engineWebBaseline(cloud, '100', '2', readStaging), /run and attempt differ/);
    await assert.rejects(engineWebBaseline(mockCloudflare(output, [
        { version_id: activeVersion, percentage: 80 }, { version_id: newVersion, percentage: 20 },
    ]), '100', '1', readStaging), /single active Worker/);

    const rerun = { ...env({ keepWeb: true, reuseApprovedWeb: true }), TRIAL: 'false', OUTPUT: output,
        STAGING: { get: async () => assert.fail('Archived web bytes must not use staging') } };
    assert.deepEqual(await (await promote(request('approved-web-manifest'), rerun)).json(), manifest);
    t.mock.method(globalThis, 'fetch', async (url) => {
        assert.match(url, /api\.cloudflare\.com.*\/workers\/assets\/upload/);
        return Response.json({ result: { jwt: 'complete' } });
    });
    const uploaded = await promote(request('assets', secret, {
        jwt: 'session', buckets: [[manifest['/assets/app.js'].hash]],
    }), rerun);
    assert.deepEqual(await uploaded.json(), { jwt: 'complete' });
    const next = await promote(request('web-version', secret, { version: newVersion }), rerun);
    assert.deepEqual(await next.json(), webRecord);
    assert.deepEqual(await engineWebBaseline(mockCloudflare(output, [{ version_id: newVersion, percentage: 100 }]), '100', '1'), {
        ...baseline, activeVersion: newVersion,
    });

    const archive = output.objects.get(approvedWebArchiveKey(webRecord));
    archive.bytes = Buffer.alloc(archive.size); // Same size and metadata, wrong bytes.
    assert.equal((await promote(request('approved-web-manifest'), rerun)).status, 409);
    output.objects.delete(approvedWebArchiveKey(webRecord));
    assert.equal((await promote(request('approved-web-manifest'), rerun)).status, 409);
});

test('legacy adoption verifies each live asset before retaining a staged archive', async () => {
    const output = privateArchiveStore();
    const production = { ...env({ keepWeb: true, activeVersion }), TRIAL: 'false', OUTPUT: output };
    const staged = async () => ({ source: prefix.split('/')[0], web: webRecord, engine: engineRecord });
    assert.deepEqual(await engineWebBaseline(mockCloudflare(output), '100', '1', staged), {
        source: prefix.split('/')[0], web: webRecord, activeVersion, desktop: undefined,
    });
    await assert.rejects(engineWebBaseline(mockCloudflare(output), '101', '1', staged), /active Worker version annotations/);
    await assert.rejects(engineWebBaseline(mockCloudflare(output, undefined, {
        'workers/message': 'GitHub Actions 100', 'workers/tag': '4'.repeat(40),
    }), '100', '1', staged), /active Worker source/);
    assert.equal((await promote(request('approved-web-manifest'), production)).status, 503);
    let script = 'bad();';
    production.PUBLIC_WEB = { fetch: async ({ url, method, redirect }) => {
        assert.equal(method, 'GET');
        assert.equal(redirect, 'error');
        if (url === 'https://barorok.ecomarin.workers.dev/') return new Response('<!doctype html>');
        assert.equal(url, 'https://barorok.ecomarin.workers.dev/assets/app.js');
        return new Response(script);
    } };
    assert.equal((await promote(request('approved-web-manifest'), production)).status, 409);
    assert.equal(output.objects.size, 0);
    script = 'test(); extra bytes';
    assert.equal((await promote(request('approved-web-manifest'), production)).status, 409);
    assert.equal(output.objects.size, 0);
    script = 'test();';
    assert.equal((await promote(request('approved-web-manifest'), production)).status, 200);
    assert.equal(output.objects.size, 1);
});

test('retention rejects trial, forged approval, and conflicting immutable records', async () => {
    const output = privateArchiveStore();
    const trial = { ...env({ keepWeb: true }), OUTPUT: output };
    assert.equal((await promote(request('approved-web-manifest'), trial)).status, 404);
    assert.equal((await promote(request('web-version', secret, { version: activeVersion }), trial)).status, 404);
    const production = { ...trial, TRIAL: 'false' };
    assert.equal((await promote(request('approved-web-manifest', '4'.repeat(64)), production)).status, 401);
    assert.equal(output.objects.size, 0);
    assert.equal((await promote(request('web-version', secret, { version: activeVersion }), production)).status, 409);
    const versionKey = approvedWebVersionKey(activeVersion);
    output.objects.set(versionKey, { bytes: Buffer.from('conflicting receipt') });
    assert.equal((await promote(request('approved-web-manifest'), production)).status, 200);
    assert.equal((await promote(request('web-version', secret, { version: activeVersion }), production)).status, 409);
    assert.equal(output.objects.get(versionKey).bytes.toString(), 'conflicting receipt');
    const archive = output.objects.get(approvedWebArchiveKey(webRecord));
    archive.checksums = {};
    assert.equal((await promote(request('approved-web-manifest'), production)).status, 409);
});

function env(overrides = {}) {
    const approval = { web: webRecord, engine: engineRecord, secretHash: digest(secret), expires: Date.now() + 60_000,
        ...overrides };
    return {
        TRIAL: 'true',
        APPROVALS: { get: async () => ({ json: async () => approval }) },
        STAGING: { get: async key => {
            const body = key === webRecord.key ? web : installer;
            const response = new Response(body);
            return { size: body.length, customMetadata: { sha256: digest(body) },
                body: response.body, arrayBuffer: () => response.arrayBuffer() };
        } },
        OUTPUT: {},
    };
}

test('Cloudflare manifest hashes the original web bytes plus extension', async () => {
    const { manifest, bodies } = await unpackWeb(web);
    const expected = digest(`${Buffer.from('test();').toString('base64')}js`).slice(0, 32);
    assert.equal(manifest['/assets/app.js'].hash, expected);
    assert.equal(manifest['/assets/app.js'].size, 7);
    assert.equal(bodies.get(expected).type, 'text/javascript; charset=utf-8');
    assert.ok(manifest['/index.html']);
    await assert.rejects(unpackWeb(zipSync({ '../index.html': strToU8('unsafe') })), /Unsupported/);
    await assert.rejects(unpackWeb(zipSync({ 'downloads/private.exe': strToU8('reserved') })), /Unsupported/);
    await assert.rejects(unpackWeb(zipSync({ assets: { 'app.js': strToU8('test();') } })), /must contain index/);
});

test('private approvals govern which archive may be used', async () => {
    assert.equal((await promote(request('manifest', '4'.repeat(64)), env())).status, 401);
    assert.equal((await promote(request('manifest'), env({ expires: 1 }))).status, 401);
    assert.equal((await promote(request('manifest'), env({ web: { ...webRecord, sha256: '5'.repeat(64) } }))).status, 409);
    const result = await promote(request('manifest'), env());
    assert.equal(result.status, 200);
    assert.ok((await result.json())['/index.html']);
});

test('trial copies the verified installer conditionally to a private trial key', async () => {
    const previous = globalThis.FixedLengthStream;
    globalThis.FixedLengthStream = class {
        constructor() { return new TransformStream(); }
    };
    try {
        const environment = env();
        const key = `trial-downloads/${engineRecord.name}`;
        let object;
        let writes = 0;
        environment.OUTPUT = {
            head: async candidate => candidate === key ? object : null,
            put: async (destination, stream, options) => {
                assert.equal(destination, key);
                assert.equal(options.onlyIf.get('if-none-match'), '*');
                const body = Buffer.from(await new Response(stream).arrayBuffer());
                assert.equal(options.sha256, digest(body));
                object = { size: body.length, customMetadata: options.customMetadata,
                    checksums: { sha256: Buffer.from(options.sha256, 'hex') } };
                writes++;
            },
        };
        assert.equal((await promote(request('installer'), environment)).status, 200);
        assert.equal((await promote(request('installer'), environment)).status, 200);
        assert.equal(writes, 1);
        object.size = 1;
        assert.equal((await promote(request('installer'), environment)).status, 409);
    } finally {
        globalThis.FixedLengthStream = previous;
    }
});

test('desktop promotion derives the exact publication and verifies the copied ZIP without overwriting', async (t) => {
    const previous = globalThis.FixedLengthStream;
    globalThis.FixedLengthStream = class {
        constructor() { return new TransformStream(); }
    };
    t.after(() => { globalThis.FixedLengthStream = previous; });
    const commit = prefix.split('/')[0];
    const file = desktopInstallFile(commit);
    const bytes = zipSync({ 'lmo_audio/START_HERE.txt': strToU8('test only') });
    const record = { key: `${prefix}/${desktopInstallKind}`, size: bytes.length, sha256: digest(bytes),
        name: file, generatedAt: '2026-12-09T12:00:00Z' };
    assert.deepEqual(desktopDescriptor(record).release, {
        schemaVersion: 1, type: 'portable-install', origin: 'https://barorok.ecomarin.workers.dev',
        commit, generatedAt: record.generatedAt, downloadPath: `/downloads/${file}`, bytes: record.size, sha256: record.sha256,
    });
    assert.throws(() => desktopDescriptor({ ...record, name: desktopInstallFile('b'.repeat(40)) }), /Invalid desktop ZIP/);
    assert.equal(desktopDescriptor({ ...record, version: '0.1.0' }).release.version, '0.1.0');
    assert.throws(() => desktopDescriptor({ ...record, version: commit }), /Invalid desktop ZIP/);

    const environment = env({ desktop: record });
    environment.TRIAL = 'false';
    environment.STAGING = { get: async key => {
        assert.equal(key, record.key);
        return { size: bytes.length, body: new Response(bytes).body, customMetadata: {
            name: file, sha256: record.sha256, generatedAt: record.generatedAt,
        } };
    } };
    let published;
    let writes = 0;
    environment.OUTPUT = {
        head: async key => { assert.equal(key, file); return published; },
        put: async (key, stream, options) => {
            assert.equal(key, file);
            assert.equal(options.onlyIf.get('if-none-match'), '*');
            assert.equal(options.httpMetadata.contentType, 'application/zip');
            const uploaded = Buffer.from(await new Response(stream).arrayBuffer());
            assert.equal(digest(uploaded), options.sha256);
            published = { size: uploaded.length, customMetadata: options.customMetadata,
                checksums: { sha256: Buffer.from(options.sha256, 'hex') } };
            writes++;
        },
    };
    assert.equal((await promote(request('desktop-install'), environment)).status, 200);
    assert.equal((await promote(request('desktop-install'), environment)).status, 200);
    assert.equal(writes, 1);
    published.checksums = {};
    assert.equal((await promote(request('desktop-install'), environment)).status, 409);
});

test('a fresh web-only build can publish an existing independently verified desktop ZIP', () => {
    const webCommit = prefix.split('/')[0];
    const oldCommit = '4'.repeat(40);
    const desktop = { key: `${prefix.replace(webCommit, oldCommit)}/${desktopInstallKind}`,
        name: desktopInstallFile(oldCommit), generatedAt: '2026-12-09T12:00:00Z', size: 17, sha256: '5'.repeat(64) };
    const webOnly = { source: webCommit, web: webRecord };
    const combined = combineDesktopPublication(webOnly, { source: oldCommit, desktop });
    assert.deepEqual(combined, { ...webOnly, desktopSource: oldCommit, desktop });
    assert.equal(candidateWorkerSource(combined, false, null), webCommit);
    assert.equal(candidateWorkerSource(combined, true, null), null);
    assert.throws(() => combineDesktopPublication(webOnly, { source: webCommit, desktop }), /verified desktop/);
    assert.throws(() => combineDesktopPublication({ ...webOnly, engine: engineRecord }, { source: oldCommit, desktop }), /web-only/);
});

test('desktop update promotion preserves the existing ZIP and checks the matching install attempt', async (t) => {
    const previous = globalThis.FixedLengthStream;
    globalThis.FixedLengthStream = class { constructor() { return new TransformStream(); } };
    t.after(() => { globalThis.FixedLengthStream = previous; });
    const commit = prefix.split('/')[0];
    const file = desktopUpdateFile(commit);
    const bytes = zipSync({ 'payload/release-manifest.json': strToU8('{}') });
    const generatedAt = '2026-12-09T12:00:00Z';
    const desktop = { key: `${prefix}/${desktopInstallKind}`, size: 12, sha256: '4'.repeat(64), name: desktopInstallFile(commit), generatedAt };
    const desktopUpdate = { key: `${prefix}/${desktopUpdateKind}`, size: bytes.length, sha256: digest(bytes), name: file, generatedAt };
    verifyDesktopPair(desktop, desktopUpdate);
    verifyDesktopPair({ ...desktop, version: '0.1.0' }, { ...desktopUpdate, version: '0.1.0' });
    assert.throws(() => verifyDesktopPair({ ...desktop, version: '0.1.0' }, desktopUpdate), /product version/);
    assert.throws(() => verifyDesktopPair(desktop, { ...desktopUpdate, key: desktopUpdate.key.replace('/100/1/', '/100/2/') }), /run attempt/);
    assert.throws(() => desktopDescriptor({ ...desktopUpdate, name: desktop.name }, desktopUpdateKind), /Invalid desktop ZIP/);
    const read = async manifest => manifest === 'desktop-release.json'
        ? desktopDescriptor(desktopUpdate, desktopUpdateKind) : desktopDescriptor(desktop);
    await verifyProductionDesktopFeeds({ desktop, desktopUpdate }, read, () => assert.fail('No unchanged feed in this pair'));
    await assert.rejects(verifyProductionDesktopFeeds({ desktop, desktopUpdate }, async () => desktopDescriptor(desktop)), /update descriptor/);

    const environment = env({ desktop, desktopUpdate });
    environment.TRIAL = 'false';
    environment.STAGING = { get: async key => {
        assert.equal(key, desktopUpdate.key);
        return { size: bytes.length, body: new Response(bytes).body,
            customMetadata: { name: file, sha256: desktopUpdate.sha256, generatedAt } };
    } };
    const oldFile = desktopUpdateFile('a'.repeat(40));
    const old = { size: 17, customMetadata: { sha256: 'a'.repeat(64) } };
    const objects = new Map([[oldFile, old]]);
    environment.OUTPUT = {
        head: async key => objects.get(key),
        put: async (key, stream, options) => {
            assert.equal(key, file);
            assert.equal(options.onlyIf.get('if-none-match'), '*');
            assert.equal(digest(Buffer.from(await new Response(stream).arrayBuffer())), desktopUpdate.sha256);
            objects.set(key, { size: bytes.length, customMetadata: options.customMetadata,
                checksums: { sha256: Buffer.from(options.sha256, 'hex') } });
        },
    };
    assert.equal((await promote(request('desktop-update'), environment)).status, 200);
    assert.equal(objects.get(oldFile), old);
    assert.equal(objects.size, 2);
});

test('a missing staged update cannot turn a paired handoff into an install-only release', async () => {
    const run = { head_sha: prefix.split('/')[0], display_title: 'Handoff desktop' };
    const workflow = await readFile(new URL('../../../.github/workflows/cloud-build-jobs.yml', import.meta.url), 'utf8');
    const receipt = { desktop: {} };
    assert.throws(() => requireDesktopArchives(run, {}, () => workflow), /Missing desktop installation/);
    assert.throws(() => requireDesktopArchives(run, receipt, () => workflow), /Missing desktop update/);
    assert.throws(() => requireDesktopArchives(run, receipt, () => ''), /Missing desktop update/);
    requireDesktopArchives(run, receipt, sha => {
        assert.equal(sha, run.head_sha);
        return 'node ./deploy/cloudflare/handoff/send.mjs desktop-install.zip path';
    });
    requireDesktopArchives({ display_title: 'Handoff web' }, {}, () => assert.fail());
});

test('private trial serves both candidate ZIPs and rejects corrupted bytes even on copy reuse', async () => {
    const commit = prefix.split('/')[0];
    for (const profile of ['install', 'update']) {
        const install = profile === 'install';
        const kind = install ? desktopInstallKind : desktopUpdateKind;
        const name = install ? desktopInstallFile(commit) : desktopUpdateFile(commit);
        const bytes = zipSync({ 'fixture.txt': strToU8(profile) });
        const record = { key: `${prefix}/${kind}`, name, size: bytes.length, sha256: digest(bytes), generatedAt: '2026-12-09T12:00:00Z' };
        const publication = desktopDescriptor(record, kind);
        const environment = env(install ? { desktop: record } : { desktopUpdate: record });
        const object = { size: record.size, customMetadata: { sha256: record.sha256 },
            checksums: { sha256: Buffer.from(record.sha256, 'hex') } };
        const key = `trial-downloads/${name}`;
        let served = bytes;
        environment.OUTPUT = {
            head: async path => { assert.equal(path, key); return object; },
            get: async path => { assert.equal(path, key); return { ...object, body: new Response(served).body }; },
        };
        const trial = { RELEASES: environment.OUTPUT, TRIAL_DESKTOP: JSON.stringify({ [profile]: publication }) };
        const read = path => trialApp.fetch(new Request(`https://trial.invalid/downloads/${path}`), trial);
        assert.deepEqual(await (await read(install ? 'desktop-install-beta.json' : 'desktop-beta.json')).json(), publication.release);
        assert.equal(digest(Buffer.from(await (await read(name)).arrayBuffer())), record.sha256);
        assert.equal((await read(name.replace(commit, 'a'.repeat(40)))).status, 404);
        const action = `desktop-${profile}`;
        assert.equal((await (await promote(request(action), environment)).json()).verifiedDownload, record.sha256);
        served = new Uint8Array(bytes.length);
        assert.equal((await promote(request(action), environment)).status, 409);
    }
});

test('desktop rollback receipt records both verified ZIPs and refuses a checksum mismatch', async () => {
    const commit = 'b'.repeat(40);
    const workerVersion = '11111111-1111-1111-1111-111111111111';
    const feeds = new Map([
        ['desktop-install-beta.json', { type: 'portable-install', file: desktopInstallFile(commit) }],
        ['desktop-beta.json', { type: 'portable-update', file: desktopUpdateFile(commit) }],
    ]);
    const sha256 = 'a'.repeat(64);
    const generatedAt = '2026-12-09T12:00:00Z';
    const candidateCommit = prefix.split('/')[0];
    const candidate = { key: `${prefix}/${desktopUpdateKind}`, name: desktopUpdateFile(candidateCommit),
        size: 1357, sha256: 'c'.repeat(64), generatedAt: '2026-12-10T12:00:00Z' };
    let match = true;
    const requestRollback = (url, options) => {
        const path = new URL(url).pathname.split('/').at(-1);
        if (options.method === 'HEAD') return new Response(null, { headers: {
            'content-length': '1234', etag: `"sha256-${match ? sha256 : 'b'.repeat(64)}"`,
        } });
        const { type, file } = feeds.get(path);
        return Response.json({ schemaVersion: 1, type, commit, bytes: 1234, sha256,
            origin: 'https://barorok.ecomarin.workers.dev', downloadPath: `/downloads/${file}`, generatedAt });
    };
    const receipt = await captureDesktopRollback(workerVersion, candidate, requestRollback);
    assert.deepEqual(receipt, { workerVersion,
        install: { key: desktopInstallFile(commit), commit, generatedAt, bytes: 1234, sha256 },
        update: { key: desktopUpdateFile(commit), commit, generatedAt, bytes: 1234, sha256 } });
    await assert.rejects(captureDesktopRollback(workerVersion, { ...candidate, generatedAt }, requestRollback), /newer than both/);
    match = false;
    await assert.rejects(captureDesktopRollback(workerVersion, candidate, requestRollback), /rollback ZIP/);
});

test('an engine-only candidate keeps the operating web and desktop identities separate', () => {
    const webSource = prefix.split('/')[0];
    const engineSource = '4'.repeat(40);
    const desktop = { key: `${prefix}/${desktopInstallKind}`, name: desktopInstallFile(webSource),
        generatedAt: '2026-12-09T12:00:00Z', size: 17, sha256: '5'.repeat(64) };
    const engine = { ...engineRecord, key: engineRecord.key.replace(webSource, engineSource) };
    const existing = { source: webSource, web: webRecord, desktop };
    assert.deepEqual(combineEnginePublication(existing, { source: engineSource, engine }), {
        source: webSource, web: webRecord, engine, engineSource, desktopBaseline: desktopDescriptor(desktop),
    });
    assert.throws(() => combineEnginePublication(existing, { source: webSource, engine }), /engine-only/);
    assert.throws(() => combineEnginePublication(existing, { source: engineSource, engine, web: webRecord }), /engine-only/);
});

test('combined production uses a fresh web-only Worker with an engine-only build from the reviewed parent', () => {
    const webSource = prefix.split('/')[0];
    const engineSource = '4'.repeat(40);
    const engine = { ...engineRecord, key: engineRecord.key.replace(webSource, engineSource) };
    const webOnly = { source: webSource, web: webRecord };
    const engineOnly = { source: engineSource, engine };
    const version = '0.0.0-handoff-check';
    requireStandaloneWeb('Handoff web', webOnly);
    requireStandaloneEngine(`Handoff engine ${version}`, engineOnly);
    assert.throws(() => requireStandaloneEngine(`Handoff both ${version}`, engineOnly), /engine-only/);
    assert.throws(() => requireStandaloneEngine('Handoff engine invalid', { ...engineOnly, engine: { ...engine, name: undefined } }), /engine-only/);
    assert.throws(() => requireStandaloneEngine(`Handoff engine ${version}`, { ...engineOnly, web: webRecord }), /engine-only/);
    assert.throws(() => requireStandaloneWeb('Handoff both', webOnly), /web-only/);
    assert.equal(parseFreshWebEngineOption('production-candidate', '--with-engine-run', version), true);
    assert.equal(parseFreshWebEngineOption('production-candidate', '--engine-run', version), false);
    assert.throws(() => parseFreshWebEngineOption('trial', '--with-engine-run', version), /production candidate/);
    assert.throws(() => parseFreshWebEngineOption('production-candidate', '--with-engine-run', undefined), /valid engine version/);
    assert.throws(() => parseEngineWorkerOption('production-candidate', false, ['--worker-run', '123', '1']), /production engine-only/);

    const reviewed = (parents = `${webSource} ${engineSource}`, changes = 'deploy/cloudflare/release.json\0') => (name, args) => {
        assert.equal(name, 'git');
        if (args[0] === 'rev-list') {
            assert.deepEqual(args, ['rev-list', '--parents', '-n', '1', webSource]);
            return `${parents}\n`;
        }
        assert.deepEqual(args, ['diff', '--name-only', '--no-renames', '-z', engineSource, webSource, '--']);
        return changes;
    };
    const combined = combineFreshWebEnginePublication(webOnly, engineOnly, reviewed());
    assert.deepEqual(combined, { ...webOnly, engine, engineSource, publishNewWeb: true });
    assert.equal(candidateWorkerSource(combined, false, null), webSource);
    assert.equal(candidateWorkerSource(webOnly, false, null), webSource);
    assert.equal(candidateWorkerSource(combineEnginePublication(webOnly, engineOnly), false, null), null);
    assert.equal(candidateWorkerSource(combineEnginePublication(webOnly, engineOnly), false, { source: webSource }), webSource);
    assert.equal(candidateWorkerSource(combined, true, null), null);
    assert.throws(() => combineFreshWebEnginePublication(webOnly, engineOnly, reviewed(`${webSource} ${'5'.repeat(40)}`)), /only the verified release.json/);
    assert.throws(() => combineFreshWebEnginePublication(webOnly, engineOnly, reviewed(undefined, 'deploy/cloudflare/release.json\0backend/main.py\0')), /only the verified release.json/);
    assert.throws(() => combineFreshWebEnginePublication({ ...webOnly, activeVersion }, engineOnly, reviewed()), /new web-only/);
});

test('combined descriptor preserves the operating installer origin and historical download links', () => {
    const previous = { origin: 'https://barorok.ecomarin.workers.dev', downloadPath: '/downloads/latest.exe',
        previousDownloadPath: '/downloads/initial.exe', previousDownloadPaths: ['/downloads/old.exe'] };
    const next = { ...previous, version: '1.2.3', engineVersion: '1.2.3', downloadPath: '/downloads/new.exe',
        previousDownloadPaths: [...previous.previousDownloadPaths, previous.downloadPath] };
    requireEngineDescriptorUpgrade(previous, next);
    for (const changed of [{ origin: 'https://other.example' }, { version: '1.2.4' }, { downloadPath: previous.downloadPath },
        { previousDownloadPaths: ['/downloads/old.exe'] }, { previousDownloadPaths: [...next.previousDownloadPaths, next.downloadPath] }]) {
        assert.throws(() => requireEngineDescriptorUpgrade(previous, { ...next, ...changed }), /preserve the operating origin/);
    }
});

test('the production relay retains a new web archive and installer from separate verified attempts', async (t) => {
    const webSource = prefix.split('/')[0];
    const engineSource = '4'.repeat(40);
    const engine = { ...engineRecord, key: engineRecord.key.replace(`${webSource}/100/1/`, `${engineSource}/200/2/`) };
    const output = privateArchiveStore();
    const store = output.put;
    output.put = async (key, value, options) => store(key, value instanceof ReadableStream
        ? Buffer.from(await new Response(value).arrayBuffer()) : value, options);
    const previous = globalThis.FixedLengthStream;
    globalThis.FixedLengthStream = class { constructor() { return new TransformStream(); } };
    t.after(() => { globalThis.FixedLengthStream = previous; });
    const reads = [];
    const environment = { ...env({ source: webSource, engineSource, web: webRecord, engine, publishNewWeb: true, keepWeb: true }),
        TRIAL: 'false', OUTPUT: output, STAGING: { get: async key => {
            reads.push(key);
            const bytes = new Map([[webRecord.key, web], [engine.key, installer]]).get(key);
            assert.ok(bytes);
            const response = new Response(bytes);
            return { size: bytes.length, customMetadata: { sha256: digest(bytes) }, body: response.body,
                arrayBuffer: () => response.arrayBuffer() };
        } } };
    const manifest = await promote(request('approved-web-manifest'), environment);
    assert.equal(manifest.status, 200);
    assert.ok((await manifest.json())['/index.html']);
    const published = await promote(request('installer'), environment);
    assert.equal(published.status, 200);
    assert.deepEqual(await published.json(), { key: engine.name, size: engine.size, sha256: engine.sha256 });
    assert.deepEqual(await (await promote(request('web-version', secret, { version: newVersion }), environment)).json(), webRecord);
    assert.deepEqual(reads, [webRecord.key, engine.key]);
    assert.equal(digest(output.objects.get(engine.name).bytes), engine.sha256);
    assert.equal(digest(output.objects.get(approvedWebArchiveKey(webRecord)).bytes), webRecord.sha256);
});

test('unnamed R2 engine objects use the installer version of the successful handoff', () => {
    assert.equal(engineHandoffInstallerName('Handoff engine 0.1.19-beta-20261209'),
        'Barorok-Local-Engine-Setup-0.1.19-beta-20261209.exe');
    assert.equal(engineHandoffInstallerName('Handoff both 0.1.19'), 'Barorok-Local-Engine-Setup-0.1.19.exe');
    assert.equal(engineHandoffInstallerName('Handoff desktop 0.1.19'), undefined);
    assert.equal(engineHandoffInstallerName('Handoff engine ../1.2.3'), undefined);
});
