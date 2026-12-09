import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalEngineClient } from '../src/localEngineClientCore.ts';
import { LocalEngineConnectionCoordinator } from '../src/localEngineConnectionCoordinator.ts';
import { LocalEngineBrowserCredentialStore } from '../src/localEngineBrowserCredential.ts';
import { LocalEngineSessionCredentialStore, parseLocalEnginePairingStart, parseLocalEngineSessionCredential } from '../src/localEngineSession.ts';

const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });
const grant = () => ({ session_token: 'test-short-session-token-long-enough', expires_at: 300, capabilities: ['analysis'] });
const challenge = () => ({ pairing_id: 'test-browser-connection-challenge', expires_in_seconds: 120, mode: 'browser-connection' });
const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};
const storage = () => {
    const data = new Map();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
};
const fixture = (respond, saved = storage(), probe = { pairing_available: true }) => {
    const calls = [];
    const states = [];
    const credentials = new LocalEngineSessionCredentialStore(() => 100);
    const browser = new LocalEngineBrowserCredentialStore(() => saved);
    const client = createLocalEngineClient({
        resolveBaseUrl: async () => 'http://127.0.0.1:17863',
        resolveRequestHeaders: async () => credentials.requestHeaders(),
        captureAuthorizationRecovery: authorization => coordinator.captureAuthorizationRecovery(authorization),
        fetch: async (input, init) => {
            const path = new URL(input).pathname;
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ path, body, authorization: new Headers(init.headers).get('Authorization'), signal: init.signal });
            if (path === '/api/probe') return typeof probe === 'function' ? probe() : reply(probe);
            if (path === '/api/pair/forget') return reply({ revoked: true });
            return respond(path, body, new Headers(init.headers).get('Authorization'));
        },
    });
    const coordinator = new LocalEngineConnectionCoordinator(client, credentials, {
        onProbe: () => {}, onTransport: () => {}, onAuthorization: value => states.push(value),
        onPairingState: value => states.push(value.phase),
    }, { probe: value => ({ api_contract_version: 1, update_required: false, ...value }),
        pairingStart: parseLocalEnginePairingStart, sessionCredential: parseLocalEngineSessionCredential }, undefined, browser);
    return { client, coordinator, credentials, browser, calls, states, saved };
};

test('a required update blocks automatic pairing even when the engine advertises it', async () => {
    for (const requirement of [{ update_required: true }, { api_contract_version: 999 }]) {
        let probe = { pairing_available: true, pairing_mode: 'browser-connection', ...requirement };
        const f = fixture(path => path === '/api/pair/start' ? reply(challenge()) : reply(grant()), storage(), () => reply(probe));
        await f.coordinator.probe();
        assert.deepEqual(f.calls.map(request => request.path), ['/api/probe']);
        assert.equal(f.coordinator.shouldReconnectBrowser(), true);
        probe = { pairing_available: true, pairing_mode: 'browser-connection' };
        await f.coordinator.probe();
        assert.ok(f.credentials.current(), 'the compatible engine can complete automatic pairing');
    }
});

const requestTimeouts = context => {
    let now = Date.now();
    let nextId = 0;
    const timers = new Map();
    context.mock.method(Date, 'now', () => now);
    context.mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) => {
        const id = ++nextId;
        timers.set(id, { callback: () => callback(...args), milliseconds });
        return id;
    });
    context.mock.method(globalThis, 'clearTimeout', id => { timers.delete(id); });
    return {
        expireOnly(milliseconds) {
            assert.equal(timers.size, 1, 'only the outstanding request owns a timeout');
            const [id, timer] = timers.entries().next().value;
            assert.equal(timer.milliseconds, milliseconds);
            timers.delete(id);
            now += milliseconds;
            timer.callback();
        },
        pending: () => timers.size,
    };
};

test('native approval has no numeric step and a returning browser restores without another approval', async () => {
    const first = fixture(path => path === '/api/pair/start' ? reply(challenge()) : reply(grant()));
    await first.coordinator.startBrowserApproval();
    assert.ok(first.states.includes('awaiting-approval'));
    assert.ok(!first.states.includes('awaiting-code'));
    assert.match(first.browser.current(), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(first.calls[0].body.browser_token, first.browser.current());
    assert.equal(first.credentials.current().capabilities[0], 'analysis');
    const second = fixture(path => {
        assert.equal(path, '/api/pair/restore');
        return reply(grant());
    }, first.saved);
    await second.coordinator.probe();
    assert.ok(second.states.includes('authenticated'));
    assert.ok(!second.calls.some(call => call.path === '/api/pair/start'));
    for (const call of first.calls.concat(second.calls)) assert.equal(call.authorization, null);
});

test('the installed engine connects on discovery without a code or native confirmation', async () => {
    const f = fixture(path => path === '/api/pair/start' ? reply(challenge()) : reply(grant()), storage(), {
        pairing_available: true, pairing_mode: 'browser-connection',
    });
    await f.coordinator.probe();
    assert.ok(f.credentials.current());
    assert.ok(!f.states.includes('awaiting-code'));
    await f.coordinator.revokeSession();
    const starts = f.calls.filter(call => call.path === '/api/pair/start').length;
    await f.coordinator.probe();
    assert.equal(f.calls.filter(call => call.path === '/api/pair/start').length, starts);
    assert.equal(f.credentials.current(), null, 'explicit disconnect is respected');
});

test('waiting polls stay pending until Windows consent arrives', async () => {
    let polls = 0;
    const f = fixture(path => path === '/api/pair/start' ? reply(challenge()) : ++polls === 1 ? reply({ pending: true }, 202) : reply(grant()));
    await f.coordinator.startBrowserApproval();
    assert.equal(polls, 2);
    assert.ok(f.browser.current());
});

test('denial leaves no remembered browser and clears the pending request', async () => {
    const f = fixture(path => path === '/api/pair/start' ? reply(challenge()) : reply({}, 403));
    await assert.rejects(f.coordinator.startBrowserApproval(), /연결/);
    assert.equal(f.browser.current(), null);
    assert.equal(f.credentials.current(), null);
    assert.equal(f.calls.at(-1).path, '/api/pair/forget');
});

test('old engines produce an update instruction instead of a code input flow', async () => {
    const f = fixture(() => reply({ pairing_id: 'old-engine-challenge-id', expires_in_seconds: 120 }));
    await assert.rejects(f.coordinator.startBrowserApproval(), /업데이트/);
    assert.ok(!f.states.includes('awaiting-code'));
});

test('a temporary outage preserves approval and does not open another native prompt', async () => {
    const f = fixture(() => reply({}, 503));
    f.browser.replace('b'.repeat(43));
    await assert.rejects(f.coordinator.startBrowserApproval());
    assert.equal(f.browser.current(), 'b'.repeat(43));
    assert.ok(!f.calls.some(call => call.path === '/api/pair/start'));
});

test('disconnect forgets durable approval even with no unexpired API session', async () => {
    const f = fixture(() => assert.fail('Unexpected route'));
    f.browser.replace('b'.repeat(43));
    assert.equal(await f.coordinator.revokeSession(), true);
    assert.equal(f.browser.current(), null);
    assert.equal(f.coordinator.shouldRestoreBrowser(), false);
    assert.ok(f.states.includes('revoked'));
});

test('blocked storage keeps the current connection revocable after renewal', async () => {
    const f = fixture(path => path === '/api/pair/start' ? reply(challenge()) : reply(grant()), {
        getItem: () => null, setItem: () => { throw new Error('Storage blocked'); }, removeItem: () => { throw new Error('Storage blocked'); },
    });
    await f.coordinator.startBrowserApproval();
    const token = f.browser.current();
    assert.ok(token);
    await f.coordinator.renewSession();
    await f.coordinator.revokeSession();
    assert.equal(f.calls.at(-1).path, '/api/pair/forget');
    assert.equal(f.calls.at(-1).body.browser_token, token);
    assert.equal(f.browser.current(), null);
    assert.equal(f.coordinator.shouldReconnectBrowser(), false);
});

test('engine restart recovers an invalid short session using remembered approval', async () => {
    const f = fixture(path => path === '/api/session/renew' ? reply({}, 401) : reply(grant()));
    f.browser.replace('b'.repeat(43));
    f.credentials.replace(grant());
    assert.equal(await f.coordinator.renewSession(), true);
    assert.ok(f.states.includes('authenticated'));
    assert.ok(!f.calls.some(call => call.path === '/api/pair/start'));
});

test('overlapping discovery and session-expiry checks restore remembered approval only once', async () => {
    const restoring = deferred();
    const release = deferred();
    const f = fixture(async path => {
        assert.equal(path, '/api/pair/restore');
        restoring.resolve();
        await release.promise;
        return reply(grant());
    });
    f.browser.replace('b'.repeat(43));
    const first = f.coordinator.restoreRememberedBrowser();
    await restoring.promise;
    const second = f.coordinator.restoreRememberedBrowser();
    release.resolve();

    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(f.calls.filter(call => call.path === '/api/pair/restore').length, 1);
    assert.equal(f.states.at(-1), 'connected');
});

test('requests can join a renewal while remembered approval is being restored', async () => {
    const restoring = deferred();
    const release = deferred();
    const restoredToken = 'restored-session-token-long-enough';
    const f = fixture(async (path, _body, authorization) => {
        if (path === '/api/session/renew') return reply({}, 401);
        if (path === '/api/pair/restore') {
            restoring.resolve();
            await release.promise;
            return reply({ ...grant(), session_token: restoredToken });
        }
        assert.equal(path, '/api/health');
        return authorization === `Bearer ${restoredToken}` ? reply({ ok: true })
            : new Response('{}', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
    });
    f.browser.replace('b'.repeat(43));
    f.credentials.replace(grant());
    const first = f.client.request('/api/health');
    await restoring.promise;
    const second = f.client.request('/api/health');
    const backgroundRestore = f.coordinator.restoreRememberedBrowser();
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();

    assert.deepEqual((await Promise.all([first, second])).map(response => response.status), [200, 200]);
    assert.equal(await backgroundRestore, true);
    assert.equal(f.calls.filter(call => call.path === '/api/session/renew').length, 1);
    assert.equal(f.calls.filter(call => call.path === '/api/pair/restore').length, 1);
    assert.equal(f.states.at(-1), 'connected');
});

test('a late renewal restore cannot undo explicit disconnect state', async () => {
    const restoring = deferred();
    const release = deferred();
    const f = fixture(async path => {
        if (path === '/api/session/renew') return reply({}, 401);
        assert.equal(path, '/api/pair/restore');
        restoring.resolve();
        await release.promise;
        return reply({}, 401);
    });
    f.browser.replace('b'.repeat(43));
    f.credentials.replace(grant());
    const renewal = f.coordinator.renewSession();
    await restoring.promise;
    assert.equal(await f.coordinator.revokeSession(), true);
    release.resolve();

    assert.equal(await renewal, false);
    assert.equal(f.states.at(-1), 'revoked');
    assert.equal(f.credentials.current(), null);
    assert.equal(f.browser.current(), null);
});

test('disconnect during approval prevents a late response from reconnecting and cancels its server grant', async () => {
    let completeResponse;
    let started;
    const pending = new Promise(resolve => { started = resolve; });
    const f = fixture(path => {
        if (path === '/api/pair/start') return reply(challenge());
        started();
        return new Promise(resolve => { completeResponse = resolve; });
    });
    const operation = f.coordinator.startBrowserApproval();
    await pending;
    await f.coordinator.revokeSession();
    completeResponse(reply(grant()));
    await operation;
    assert.equal(f.browser.current(), null);
    assert.equal(f.credentials.current(), null);
    const cancelled = f.calls.find(call => call.path === '/api/pair/forget');
    assert.equal(cancelled.body.browser_token, f.calls[0].body.browser_token);
});

for (const { stage, expiresIn, timeoutMs } of [
    { stage: 'restore', expiresIn: 120, timeoutMs: 15000 },
    { stage: 'start', expiresIn: 120, timeoutMs: 15000 },
    { stage: 'complete', expiresIn: 120, timeoutMs: 15000 },
    { stage: 'complete', expiresIn: 2, timeoutMs: 2000 },
]) {
    test(`an unanswered ${stage} request expires after ${timeoutMs}ms and can reconnect`, async context => {
        const timeouts = requestTimeouts(context);
        let stall = true;
        let requestStarted;
        const outstanding = new Promise(resolve => { requestStarted = resolve; });
        const pathToStall = `/api/pair/${stage}`;
        const f = fixture(path => {
            if (stall && path === pathToStall) {
                requestStarted();
                // The real client must cancel even when fetch never settles itself.
                return new Promise(() => {});
            }
            return path === '/api/pair/start'
                ? reply({ ...challenge(), expires_in_seconds: expiresIn })
                : reply(grant());
        }, storage(), { pairing_available: true, pairing_mode: 'browser-connection' });
        if (stage === 'restore') f.browser.replace('b'.repeat(43));
        const operation = f.coordinator.startBrowserApproval();
        const rejected = assert.rejects(operation, error => error instanceof DOMException && error.name === 'AbortError');
        await outstanding;
        assert.equal(f.coordinator.shouldReconnectBrowser(), false, 'the approval owns the pending intent');
        const stalledRequest = f.calls.find(call => call.path === pathToStall);
        assert.equal(stalledRequest.signal.aborted, false);
        timeouts.expireOnly(timeoutMs);
        await rejected;

        assert.equal(stalledRequest.signal.aborted, true, 'the timeout cancels the actual fetch signal');
        assert.equal(f.credentials.current(), null);
        assert.equal(f.coordinator.shouldReconnectBrowser(), true, 'finally releases the pending intent');
        assert.equal(timeouts.pending(), 0, 'request and cleanup timers are released');
        if (stage === 'restore') {
            assert.equal(f.browser.current(), 'b'.repeat(43), 'temporary failure preserves existing approval');
            assert.ok(!f.calls.some(call => call.path === '/api/pair/start' || call.path === '/api/pair/forget'));
        } else {
            const started = f.calls.find(call => call.path === '/api/pair/start');
            const forgotten = f.calls.find(call => call.path === '/api/pair/forget');
            assert.equal(forgotten.body.browser_token, started.body.browser_token, 'the abandoned browser grant is revoked');
            assert.equal(f.browser.current(), null);
        }

        stall = false;
        await f.coordinator.probe();
        assert.ok(f.credentials.current(), 'a later discovery completes the connection');
        assert.ok(f.browser.current());
        assert.equal(f.coordinator.shouldReconnectBrowser(), false);
        assert.equal(timeouts.pending(), 0);
    });
}

for (const { stage, expiresIn, timeoutMs } of [
    { stage: 'probe', expiresIn: 120, timeoutMs: 15000 },
    { stage: 'restore', expiresIn: 120, timeoutMs: 15000 },
    { stage: 'start', expiresIn: 120, timeoutMs: 15000 },
    { stage: 'complete', expiresIn: 120, timeoutMs: 15000 },
    { stage: 'complete', expiresIn: 2, timeoutMs: 2000 },
]) {
    test(`an unfinished ${stage} JSON body expires after ${timeoutMs}ms and can reconnect`, async context => {
        const timeouts = requestTimeouts(context);
        let stall = true;
        let bodyRead;
        const reading = new Promise(resolve => { bodyRead = resolve; });
        let cancelled = false;
        const stalledReply = () => new Response(new ReadableStream({
            pull(controller) {
                controller.enqueue(new TextEncoder().encode('{'));
                bodyRead();
                return new Promise(() => {});
            },
            cancel() { cancelled = true; },
        }, { highWaterMark: 0 }));
        const probe = () => stall && stage === 'probe' ? stalledReply()
            : reply({ pairing_available: true, pairing_mode: 'browser-connection' });
        const f = fixture(path => {
            if (stall && path === `/api/pair/${stage}`) return stalledReply();
            return path === '/api/pair/start'
                ? reply({ ...challenge(), expires_in_seconds: expiresIn }) : reply(grant());
        }, storage(), probe);
        if (stage === 'restore') f.browser.replace('b'.repeat(43));
        const operation = stage === 'probe' ? f.coordinator.probe() : f.coordinator.startBrowserApproval();
        const rejected = assert.rejects(operation);
        await reading;
        timeouts.expireOnly(timeoutMs);
        await rejected;
        assert.equal(cancelled, true, 'a timed out JSON read cancels its response body');
        assert.equal(f.credentials.current(), null);
        assert.equal(f.coordinator.shouldReconnectBrowser(), true);
        assert.equal(timeouts.pending(), 0);
        if (stage === 'restore') assert.equal(f.browser.current(), 'b'.repeat(43));
        stall = false;
        await f.coordinator.probe();
        assert.ok(f.credentials.current(), 'a later attempt completes the connection');
        assert.equal(timeouts.pending(), 0);
    });
}

test('probe may wait for a permission prompt but bounds its body after headers', async context => {
    const timeouts = requestTimeouts(context);
    let sendHeaders;
    let bodyRead;
    const reading = new Promise(resolve => { bodyRead = resolve; });
    const client = createLocalEngineClient({
        resolveBaseUrl: async () => 'http://127.0.0.1:17863', resolveRequestHeaders: async () => ({}),
        fetch: async () => new Promise(resolve => { sendHeaders = resolve; }),
    });
    const pending = client.probe({ userInitiated: true });
    const rejected = assert.rejects(pending, error => error.name === 'AbortError');
    while (!sendHeaders) await Promise.resolve();
    assert.equal(timeouts.pending(), 0, 'the browser permission prompt has no request deadline');
    sendHeaders(new Response(new ReadableStream({
        pull() { bodyRead(); return new Promise(() => {}); },
    }, { highWaterMark: 0 })));
    await reading;
    timeouts.expireOnly(15000);
    await rejected;
    assert.equal(timeouts.pending(), 0);
});

test('caller cancellation stops a handshake body without limiting ordinary SSE reads', async () => {
    let cancelled = false;
    const client = createLocalEngineClient({
        resolveBaseUrl: async () => 'http://127.0.0.1:17863', resolveRequestHeaders: async () => ({}),
        fetch: async () => new Response(new ReadableStream({
            cancel() { cancelled = true; },
        }, { highWaterMark: 0 })),
    });
    const controller = new AbortController();
    const pending = client.pair('/api/pair/restore', { signal: controller.signal, timeoutMs: 15000 });
    const rejected = assert.rejects(pending, error => error.name === 'AbortError');
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await rejected;
    assert.equal(cancelled, true);
    cancelled = false;
    const response = await client.stream('/api/analyze', { method: 'POST' });
    assert.equal(response.status, 200, 'an ordinary SSE response returns without waiting for its body');
    assert.equal(cancelled, false);
    await response.body.cancel();
});
