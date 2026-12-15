import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startCandidate } from './start.mjs';

const source = 'a'.repeat(40);
const webTransfer = 'Transfer and verify web assets in Cloudflare R2 staging';
const desktopTransfer = 'Transfer and verify the desktop ZIP in Cloudflare R2 staging';
const updateTransfer = 'Transfer and verify the desktop update ZIP in Cloudflare R2 staging';

function fixture({ remote = source, dirty = '', steps = [], status = 'completed', conclusion = 'success',
    completedAt = new Date().toISOString() } = {}) {
    const calls = [];
    const run = { headSha: source, databaseId: 12, attempt: 2, displayTitle: 'Handoff desktop', status, conclusion };
    const command = (name, args) => {
        calls.push([name, ...args]);
        if (name === 'git') return args[0] === 'status' ? dirty : source;
        if (args[0] === 'api' && args[1].endsWith('/heads/main')) return remote;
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
