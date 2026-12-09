import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { promote, unpackWeb } from './promote-worker.mjs';
import { desktopInstallFile, desktopInstallKind } from './contract.mjs';
import { combineDesktopPublication, combineEnginePublication, desktopDescriptor, engineHandoffInstallerName } from './promotion-contract.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const secret = '1'.repeat(64);
const ticket = '2'.repeat(32);
const web = zipSync({ './index.html': strToU8('<!doctype html>'), './assets/app.js': strToU8('test();') });
const installer = strToU8('installer fixture');
const prefix = `${'3'.repeat(40)}/100/1/11111111-1111-1111-1111-111111111111`;
const webRecord = { key: `${prefix}/web.zip`, size: web.length, sha256: digest(web) };
const engineRecord = { key: `${prefix}/engine.exe`, name: 'Barorok-Local-Engine-Setup-0.0.0-handoff-check.exe',
    size: installer.length, sha256: digest(installer) };

function request(action, token = secret) {
    return new Request(`https://trial.example/v1/promotion/${ticket}/${action}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}` },
    });
}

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
    assert.deepEqual(combineDesktopPublication(webOnly, { source: oldCommit, desktop }), { ...webOnly, desktop });
    assert.throws(() => combineDesktopPublication(webOnly, { source: webCommit, desktop }), /verified desktop/);
    assert.throws(() => combineDesktopPublication({ ...webOnly, engine: engineRecord }, { source: oldCommit, desktop }), /web-only/);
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

test('unnamed R2 engine objects use the installer version of the successful handoff', () => {
    assert.equal(engineHandoffInstallerName('Handoff engine 0.1.19-beta-20261209'),
        'Barorok-Local-Engine-Setup-0.1.19-beta-20261209.exe');
    assert.equal(engineHandoffInstallerName('Handoff both 0.1.19'), 'Barorok-Local-Engine-Setup-0.1.19.exe');
    assert.equal(engineHandoffInstallerName('Handoff desktop 0.1.19'), undefined);
    assert.equal(engineHandoffInstallerName('Handoff engine ../1.2.3'), undefined);
});
