import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const records = 'docs/structure-reviews';
const digest = text => createHash('sha256').update(text).digest('hex');
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const line = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f|]/.test(value);
const statuses = ['신규', '미해결', '해소', '재발', '예방 개선', '기록 불일치', '검증 대기', '미확인'];
const outcomes = ['complete', 'partial', 'failed'];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// The same evidence must have the same identity across machines and Git line endings.
export function encode(input) {
    const { period, due, reviewed, target, scope, items, outcome } = input;
    // Keep the identity of older handoff files without a recorded execution outcome.
    const result = outcome === undefined ? {} : { outcome };
    if (!['manual', 'weekly', 'monthly', 'quarterly'].includes(period)
        || !date(due) || !date(reviewed) || reviewed < due || !line(target)
        || !line(scope) || !Array.isArray(items) || Object.keys(input).length !== 6 + Object.keys(result).length
        || (outcome !== undefined && !outcomes.includes(outcome)))
        throw Error('점검 회차·대상·범위 또는 항목을 확인하세요.');
    const keys = new Set();
    const sorted = items.map(item => {
        const { key, status, evidence } = item;
        if (typeof key !== 'string' || !/^[a-z][a-z0-9-]+$/.test(key) || keys.has(key)
            || !statuses.includes(status) || !line(evidence) || Object.keys(item).length !== 3)
            throw Error('중복 키 또는 잘못된 점검 항목');
        keys.add(key);
        return { key, status, evidence };
    }).sort((a, b) => compare(a.key, b.key));
    const body = JSON.stringify({ period, due, reviewed, target, scope, ...result, items: sorted }, null, 2) + '\n';
    return { name: digest(body) + '.json', body };
}

function scheduledInput() {
    const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
    if (input.period === 'manual' || !outcomes.includes(input.outcome))
        throw Error('예약 회차와 실행 결과를 확인하세요.');
    const { target, scope, items } = JSON.parse(encode(input).body);
    if ([target, scope, ...items.map(item => item.evidence)].some(value =>
        /[a-z]:[\\/]|\\\\|\/(?:Users|home)\/|https?:\/\/|Bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]/i.test(value)))
        throw Error('예약 기록에서 절대 경로, URL 또는 인증 정보를 제거하세요.');
    return input;
}

function read(path) {
    if (!lstatSync(path).isFile()) throw Error('일반 파일만 읽을 수 있습니다.');
    return encode(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')));
}

export function append(dir, input) {
    const { name, body } = encode(input);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    try {
        writeFileSync(path, body, { flag: 'wx' });
    } catch (error) {
        if (error.code !== 'EEXIST' || read(path).name !== name) throw error;
    }
    return name;
}

export function report(dir, required = []) {
    const names = existsSync(dir) ? readdirSync(dir).sort() : [];
    if (!names.length || required.some(name => !names.includes(name))) throw Error('점검 원본 누락');
    const rounds = new Map();
    for (const name of names) {
        const record = read(join(dir, name));
        if (record.name !== name) throw Error('점검 원본 이름 또는 내용 불일치');
        const data = JSON.parse(record.body);
        const round = data.due + ' ' + data.period;
        if (!rounds.has(round)) rounds.set(round, []);
        rounds.get(round).push({ ...data, name });
    }
    const summary = ['# 구조·이력 점검 인계', '', '예정일 · 주기 / 원본 수 / 항목 수 / 미확인 수', ''];
    const details = [];
    for (const round of [...rounds.keys()].sort().reverse()) {
        const runs = rounds.get(round);
        const keys = new Set(runs.flatMap(run => run.items.map(item => item.key)));
        const targets = new Set(runs.map(run => run.target));
        let unknown = 0;
        details.push('## ' + round, '');
        if (targets.size > 1) details.push('대상 불일치 — 미확인', '');
        for (const key of [...keys].sort()) {
            const findings = runs.flatMap(run => run.items.filter(item => item.key === key));
            const verdicts = new Set(findings.map(item => item.status));
            const status = targets.size === 1 && verdicts.size === 1 ? findings[0].status : '미확인';
            if (status === '미확인') unknown++;
            details.push('- ' + key + ' — ' + status);
            for (const item of findings) details.push('  - ' + item.status + ' · ' + item.evidence);
        }
        details.push('');
        for (const run of runs) details.push('- ' + [run.reviewed, run.target, run.outcome ?? '실행 상태 미기록', run.scope, run.name].join(' · '));
        details.push('');
        summary.push('- ' + [round, runs.length, keys.size, unknown].join(' / '));
    }
    return [...summary, '', ...details].join('\n');
}

function main([mode, source, ...extra]) {
    const dir = join(root, records);
    const out = join(root, '.tmp', 'structure-review');
    const path = join(out, 'report.md');
    if (extra.length || !(mode === 'add' && source || ['scheduled', 'refresh', 'check'].includes(mode) && !source))
        throw Error('node scripts/structure-review.mjs add <file> / scheduled / refresh / check');
    for (const parent of [join(root, 'docs'), dir, join(root, '.tmp'), out]) {
        if (existsSync(parent) && !lstatSync(parent).isDirectory()) throw Error('점검 폴더 경로 확인 필요');
    }
    const input = mode === 'scheduled' ? scheduledInput() : mode === 'add' ? JSON.parse(read(resolve(source)).body) : null;
    const added = input && append(dir, input);
    if (added) console.log(records + '/' + added);
    // Check for missing tracked originals even when enough files remain to build a report.
    const gitPaths = args => execFileSync('git', [...args, '--', records], { cwd: root, encoding: 'utf8' })
        .split(/\r?\n/).filter(Boolean).map(p => p.slice(records.length + 1));
    // The index omits staged deletions. A merge can discard an entire side without
    // recording a normal deletion, so retain additions reachable through either parent.
    // Scheduled records may still be untracked when the next period is saved.
    if (existsSync(path) && !lstatSync(path).isFile()) throw Error('보고서 경로 확인 필요');
    const previous = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const required = [...new Set([
        ...Array.from(previous.matchAll(/^- \d{4}-\d{2}-\d{2} · .* · ([a-f0-9]{64}\.json)\r?$/gm), match => match[1]),
        ...(added ? [added] : []),
        ...gitPaths(['ls-files']),
        ...gitPaths(['ls-tree', '-r', '--name-only', 'HEAD']),
        ...gitPaths(['log', '-m', '--full-history', '--no-renames', '--diff-filter=A', '--format=', '--name-only']),
    ])];
    const text = report(dir, required);
    if (mode !== 'check') {
        mkdirSync(out, { recursive: true });
        const tmp = join(out, randomUUID() + '.tmp');
        try {
            writeFileSync(tmp, text, { flag: 'wx' });
            renameSync(tmp, path);
        } finally {
            rmSync(tmp, { force: true });
        }
    }
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) throw Error('로컬 보고서 갱신 필요');
    console.log('구조 점검 원본과 보고서 일치 · .tmp/structure-review/report.md');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { main(process.argv.slice(2)); }
    catch (error) {
        console.error('점검 인계 미확인 · 기존 보고서를 최신으로 사용하지 마세요.', error.message);
        process.exitCode = 1;
    }
}
