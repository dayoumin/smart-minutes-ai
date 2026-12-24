import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startCandidate } from './start.mjs';
import { githubWorker } from './github-worker.mjs';
import { requireStandaloneWeb } from './promote.mjs';
import { createHash } from 'node:crypto';
import { zipSync } from 'fflate';

const source = 'a'.repeat(40);
const webTransfer = 'Transfer and verify web assets in Cloudflare R2 staging';
const desktopTransfer = 'Transfer and verify the desktop ZIP in Cloudflare R2 staging';
const updateTransfer = 'Transfer and verify the desktop update ZIP in Cloudflare R2 staging';

function fixture({ remote = source, dirty = '', target = 'desktop', deleted = false, pagesDeleted = false, steps = [], status = 'completed', conclusion = 'success',
    completedAt = new Date().toISOString() } = {}) {
    const calls = [];
    const run = { headSha: source, databaseId: 12, attempt: 2, displayTitle: 'Handoff ' + target, status, conclusion };
    const command = (name, args) => {
        calls.push([name, ...args]);
        if (name === 'git') return args[0] === 'status' ? dirty : source;
        if (args[0] === 'api' && args[1].endsWith('/heads/main')) return remote;
        if (args[0] === 'api' && args[1].endsWith('/artifacts?name=barorok-worker-2')) {
            return JSON.stringify({ artifacts: deleted ? [] : [{ name: 'barorok-worker-2', expired: false }] });
        }
        if (args[0] === 'api' && args[1].endsWith('/artifacts?name=nifs-lmo-pages-proxy-2')) {
            return JSON.stringify({ artifacts: pagesDeleted ? [] : [{ name: 'nifs-lmo-pages-proxy-2', expired: false }] });
        }
        if (args[0] === 'api' && args[1].endsWith('/attempts/2/jobs')) {
            return JSON.stringify({ jobs: [{
                conclusion: 'success',
                steps: steps.map(name => ({ name, conclusion: 'success', completed_at: completedAt })),
            }] });
        }
        if (args[0] === 'run') return JSON.stringify([run]);
        if (args[0] === 'workflow') return '';
        assert.fail(`Unexpected command: ${name} ${args.join(' ')}`);
    };
    return { command, calls };
}

test('web-only registration rejects partial combined and mixed handoffs', () => {
    requireStandaloneWeb('Handoff web ', { web: {} });
    assert.throws(() => requireStandaloneWeb('Handoff both 1.2.3', { web: {} }));
    for (const kind of ['engine', 'desktop', 'desktopUpdate']) {
        assert.throws(() => requireStandaloneWeb('Handoff web', { web: {}, [kind]: {} }));
    }
});

test('web reuse requires both Worker and Pages proxy from the same attempt', () => {
    const complete = [webTransfer, 'Retain verified web Worker', 'Retain verified Pages proxy'];
    const missing = fixture({ target: 'web', deleted: true, steps: complete });
    assert.equal(startCandidate(['web', source], missing.command).action, 'dispatched');
    const missingPages = fixture({ target: 'web', pagesDeleted: true, steps: complete });
    assert.equal(startCandidate(['web', source], missingPages.command).action, 'dispatched');
    for (const [steps, action] of [[[webTransfer], 'dispatched'], [[webTransfer, 'Retain verified web Worker'], 'dispatched'], [complete, 'reuse']]) {
        const { command } = fixture({ target: 'web', steps });
        assert.equal(startCandidate(['web', source], command).action, action);
    }
});

test('only the named GitHub module from the reviewed run is forwarded in memory', () => {
    const body = Buffer.from('export default {}');
    const files = { 'barorok-worker.js': body };
    const archive = zipSync(files);
    const load = (changes = {}, bytes = archive, main = source) => githubWorker(source, '12', '2', path => {
        if (path === '/git/ref/heads/main') return JSON.stringify({ object: { sha: main } });
        if (path === '/actions/artifacts/9/zip') return bytes;
        assert.equal(path, '/actions/runs/12/artifacts?name=barorok-worker-2');
        return JSON.stringify({ total_count: 1, artifacts: [{
            id: 9, name: 'barorok-worker-2', expired: false, size_in_bytes: bytes.length,
            digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
            workflow_run: { id: 12, head_sha: source, head_branch: 'main' }, ...changes,
        }] });
    });
    assert.deepEqual(Buffer.from(load().contents), body);
    for (const changes of [{ expired: true }, { name: 'barorok-worker-1' }, { workflow_run: {} },
        { digest: 'wrong' }, { size_in_bytes: 1 }]) assert.throws(() => load(changes));
    assert.throws(() => load({}, archive, 'b'.repeat(40)), /main/);
    for (const bad of [{ ...files, 'extra.js': body }, { 'barorok-worker.js': new Uint8Array(524289) }, {}]) {
        assert.throws(() => load({}, zipSync(bad)));
    }
});

test('refuses dirty source and moved main before dispatching', () => {
    for (const options of [{ remote: 'b'.repeat(40) }, { dirty: ' M local.ts' }]) {
        const { command, calls } = fixture(options);
        assert.throws(() => startCandidate(['desktop', source], command), /clean worktree|main has moved/);
        assert(!calls.some(([, verb]) => ['run', 'workflow'].includes(verb)));
    }
});

test('reuses the matching attempt only if every requested target was transferred', () => {
    const { command, calls } = fixture({ steps: [webTransfer, desktopTransfer, updateTransfer] });
    const result = startCandidate(['desktop', source], command);
    assert.equal(result.action, 'reuse');
    assert.equal(result.attempt, 2);
    assert(!calls.some(([, verb]) => verb === 'workflow'));
});

test('dispatches the pinned SHA when a successful partial run is missing a transfer', () => {
    for (const steps of [[desktopTransfer, updateTransfer], [webTransfer, desktopTransfer]]) {
        const { command, calls } = fixture({ steps });
        assert.equal(startCandidate(['desktop', source], command).action, 'dispatched');
        assert.deepEqual(calls.at(-1).slice(-4), ['-f', 'target=desktop', '-f', `expected_sha=${source}`]);
    }
});

test('reuses a matching pending run without attempting to read completed transfers', () => {
    const { command, calls } = fixture({ status: 'pending', conclusion: '' });
    assert.equal(startCandidate(['desktop', source], command).action, 'reuse');
    assert(!calls.some(([, verb, path]) => verb === 'workflow' || path?.endsWith('/jobs')));
});

test('does not reuse a successful run after its staging retention period', () => {
    const { command, calls } = fixture({ steps: [webTransfer, desktopTransfer, updateTransfer], completedAt: '2020-01-01T00:00:00Z' });
    assert.equal(startCandidate(['desktop', source], command).action, 'dispatched');
    assert.equal(calls.at(-1)[1], 'workflow');
});
