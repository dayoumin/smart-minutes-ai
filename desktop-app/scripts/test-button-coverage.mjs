import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('a press on one model does not cover a different model shown in the same dialog', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lmo-button-coverage-'));
    const fixture = join(directory, 'controls.json');
    const item = (event, label, place = '본문') => ({ event, label, place, kind: 'button' });
    const baseline = Array.from({ length: 101 }, (_, index) => `모의 항목 ${index} 추가`)
        .flatMap(label => [item('shown', label), item('pressed', label)]);
    const first = 'Qwen3 4B 받기';
    const second = 'Gemma 3 4B 받기';
    const whisper = 'Whisper 음성 인식 모델 받기';
    const nano = 'Nano 음성 인식 모델 받기';
    const entries = [...baseline, item('shown', first, '설정'), item('pressed', first, '설정'), item('shown', second, '설정'),
        item('shown', whisper), item('pressed', whisper), item('shown', nano)];
    const report = fileURLToPath(new URL('./report-button-coverage.mjs', import.meta.url));
    const run = () => {
        writeFileSync(fixture, JSON.stringify({ script: 'fixture', entries }));
        const result = spawnSync(process.execPath, [report, directory], { encoding: 'utf8', timeout: 30_000 });
        if (result.error) throw result.error;
        return result;
    };
    try {
        const missing = run();
        assert.equal(missing.status, 1, missing.stderr);
        assert.match(missing.stdout, /NOT PRESSED 설정 › Gemma 3 4B 받기/);
        assert.match(missing.stdout, /NOT PRESSED Nano 음성 인식 모델 받기/);
        entries.push(item('pressed', second, '설정'), item('pressed', nano));
        const complete = run();
        assert.equal(complete.status, 0, complete.stdout + complete.stderr);
    } finally {
        unlinkSync(fixture);
        rmdirSync(directory);
    }
});
