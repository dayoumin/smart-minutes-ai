import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { append, report } from '../scripts/structure-review.mjs';

function fixture(t) {
    mkdirSync('.tmp', { recursive: true });
    const root = mkdtempSync('.tmp/check-handoff-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

const a = { period: 'weekly', due: '2026-12-08', reviewed: '2026-12-08', target: 'base',
    scope: '삭제 복구', items: [{ key: 'delete-retry', status: '해소', evidence: 'A' }] };
const b = { ...a, reviewed: '2026-12-14', items: [{ ...a.items[0], status: '재발', evidence: 'B' }] };

test('order, reimport, conflicts, separate periods and late evidence', t => {
    const left = fixture(t), right = fixture(t);
    const late = { ...a, period: 'monthly' };
    for (const run of [a, b, a, late]) append(left, run);
    for (const run of [late, b, a, b]) append(right, run);
    const text = report(left);
    assert.equal(report(right), text);
    assert.match(text, /weekly \/ 2 \/ 1 \/ 1/);
    assert.match(text, /monthly \/ 1 \/ 1 \/ 0/);
    assert.match(text, /delete-retry — 미확인/);
    assert.match(text, /재발 · B/);
    assert.match(text, /해소 · A/);
    assert.throws(() => append(left, { ...a, items: [...a.items, ...a.items] }));
});

test('target mismatch and lost or corrupt originals never pass', t => {
    const dir = fixture(t);
    const name = append(dir, a);
    append(dir, { ...a, target: 'other' });
    assert.match(report(dir), /delete-retry — 미확인/);
    assert.throws(() => report(dir, ['missing.json']));
    writeFileSync(join(dir, name), JSON.stringify(b));
    assert.throws(() => report(dir));
    assert.throws(() => append(dir, a));
});

test('a review with no findings retains its period and scope', t => {
    const dir = fixture(t);
    append(dir, { ...a, items: [] });
    assert.match(report(dir), /weekly \/ 1 \/ 0 \/ 0/);
    assert.match(report(dir), /삭제 복구/);
});

function commands(cwd) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const run = (program, args, success = true, input) => {
        const r = spawnSync(program, args, { cwd, env, input, encoding: 'utf8', windowsHide: true });
        assert.ifError(r.error);
        assert.equal(r.status === 0, success, r.error?.message ?? r.stderr);
        return r.stdout + r.stderr;
    };
    const git = (...args) => run('git', ['-c', 'user.name=Review', '-c', 'user.email=test@example.invalid',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.githooks', ...args]);
    const cli = 'scripts/structure-review.mjs';
    git('init', '-q', '-b', 'main');
    git('commit', '--allow-empty', '-qm', 'base');
    return { git, run, cli };
}

test('scheduled reviews persist verified originals, including empty or incomplete periods, without staging', t => {
    const cwd = fixture(t);
    const { git, run, cli } = commands(cwd);
    mkdirSync(join(cwd, 'scripts'));
    copyFileSync(cli, join(cwd, cli));
    const dir = join(cwd, 'docs/structure-reviews');
    const scheduled = (record, success = true) => run(process.execPath, [cli, 'scheduled'], success, JSON.stringify(record));
    const weekly = { ...a, outcome: 'complete' };
    const manual = { ...a, period: 'manual' };
    const original = append(dir, manual);
    const weeklyFile = scheduled(weekly).match(/docs\/structure-reviews\/[a-f0-9]{64}\.json/)[0];
    scheduled(weekly);
    const output = join(cwd, '.tmp/structure-review/report.md');
    const before = readFileSync(output, 'utf8');
    rmSync(join(cwd, weeklyFile));
    const monthly = { ...weekly, period: 'monthly', outcome: 'partial', items: [] };
    assert.match(scheduled(monthly, false), /원본 누락/);
    assert.equal(readFileSync(output, 'utf8'), before);
    run(process.execPath, [cli, 'check'], false);
    scheduled(weekly);
    scheduled(monthly);
    scheduled({ ...weekly, period: 'quarterly', outcome: 'failed', items: [] });
    scheduled(a, false);
    scheduled({ ...weekly, period: 'manual' }, false);
    scheduled({ ...weekly, scope: 'C:/Users/fixture' }, false);
    scheduled({ ...weekly, items: [{ ...a.items[0], evidence: 'token=example' }] }, false);
    assert.equal(readdirSync(dir).length, 4);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, original), 'utf8')), manual);
    const text = report(dir);
    for (const value of ['complete', 'partial', 'failed', '삭제 복구']) assert.ok(text.includes(value));
    run(process.execPath, [cli, 'check']);
    assert.equal(git('diff', '--cached', '--name-only'), '');
    const damaged = join(dir, 'damaged.json');
    writeFileSync(damaged, '{');
    const retry = { ...weekly, due: '2026-12-01' };
    scheduled(retry, false);
    rmSync(damaged);
    scheduled(retry);
    assert.equal(readdirSync(dir).length, 5);
    run(process.execPath, [cli, 'check']);
});

test('a first merge builds the report, a subsequent failed refresh keeps the merge and can recover', t => {
    const cwd = fixture(t);
    const { git, run, cli } = commands(cwd);
    git('switch', '-qc', 'other');
    for (const file of [cli, '.githooks/post-merge']) {
        mkdirSync(join(cwd, file.split('/')[0]));
        copyFileSync(file, join(cwd, file));
    }
    const dir = join(cwd, 'docs/structure-reviews');
    append(dir, a);
    git('add', '.');
    git('update-index', '--chmod=+x', '.githooks/post-merge');
    git('commit', '-qm', 'first');
    git('switch', '-q', 'main');
    git('merge', '--ff-only', 'other');
    run(process.execPath, [cli, 'check']);
    const output = join(cwd, '.tmp/structure-review/report.md');
    const initial = readFileSync(output, 'utf8');
    git('switch', '-q', 'other');
    const second = append(dir, b);
    git('add', 'docs');
    git('commit', '-qm', 'second');
    git('switch', '-q', 'main');
    const damaged = join(dir, 'damaged.json');
    writeFileSync(damaged, '{');
    assert.match(git('merge', '--ff-only', 'other'), /Review handoff unverified/);
    assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'other'));
    assert.equal(readFileSync(output, 'utf8'), initial);
    run(process.execPath, [cli, 'check'], false);
    rmSync(damaged);
    run(process.execPath, [cli, 'check'], false);
    run(process.execPath, [cli, 'refresh']);
    run(process.execPath, [cli, 'check']);
    assert.match(readFileSync(output, 'utf8'), /delete-retry — 미확인/);

    git('rm', 'docs/structure-reviews/' + second);
    assert.match(run(process.execPath, [cli, 'refresh'], false), /원본 누락/);
    append(dir, b);
    git('add', 'docs');
    git('switch', '-qc', 'late');
    const late = { ...a, period: 'monthly', items: [] };
    append(dir, late);
    git('add', 'docs');
    git('commit', '-qm', 'late review');
    git('switch', '-q', 'main');
    assert.match(git('merge', '-s', 'ours', '--no-ff', '-m', 'dropped side', 'late'), /Review handoff unverified/);
    assert.match(run(process.execPath, [cli, 'check'], false), /원본 누락/);
    append(dir, late);
    run(process.execPath, [cli, 'refresh']);
    run(process.execPath, [cli, 'check']);
    assert.match(readFileSync(output, 'utf8'), /monthly \/ 1 \/ 0 \/ 0/);
});
