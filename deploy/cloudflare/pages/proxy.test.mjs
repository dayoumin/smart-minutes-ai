import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import proxy from './public/_worker.js';

const origin = 'https://nifs-lmo.pages.dev';

test('binds the new Pages project to the existing production Worker', () => {
    const config = JSON.parse(readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));
    const worker = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
    assert.equal(config.name, new URL(origin).hostname.split('.')[0]);
    assert.equal(config.account_id, worker.account_id);
    assert.deepEqual(config.services, [{ binding: 'BAROROK', service: 'barorok' }]);
});

test('forwards the original request and streaming response unchanged', async () => {
    for (const [path, init, status] of [
        ['/', {}, 200],
        ['/assets/index.js', {}, 200],
        ['/downloads/engine-beta.json', {}, 200],
        ['/downloads/setup.exe', { method: 'HEAD' }, 200],
        ['/downloads/setup.exe', { headers: { Range: 'bytes=0-19' } }, 206],
        ['/downloads/review-test', { method: 'POST', headers: { Origin: origin }, body: 'password=test' }, 200],
        ['/downloads/old.exe', {}, 307],
    ]) {
        const request = new Request(origin + path, init);
        const response = new Response(init.method === 'HEAD' ? null : 'content', { status });
        const result = await proxy.fetch(request, {
            BAROROK: { fetch: forwarded => {
                assert.equal(forwarded, request);
                return response;
            } },
        });
        assert.equal(result, response);
    }
});

test('blocks preview and unrelated origins before invoking production', async () => {
    for (const url of ['https://branch.nifs-lmo.pages.dev/', 'https://example.com/', 'http://nifs-lmo.pages.dev/']) {
        const result = await proxy.fetch(new Request(url), {
            BAROROK: { fetch: () => assert.fail('Unexpected production call') },
        });
        assert.equal(result.status, 404);
    }
});
