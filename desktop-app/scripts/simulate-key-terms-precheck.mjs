import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { installAppDialogs } from './appDialogHarness.mjs';

// N3-WR-1: key terms over the engine's token budget are reported on the term field before any upload,
// with the engine's own sentence, and never become a failed analysis whose 다시 시도 repeats the rejection.
let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/?view=minutes';
const shouldStartServer = !process.env.APP_URL;
const OVER_BUDGET = '주요 용어가 너무 깁니다. 지금 목록은 음성 인식에 넣을 수 있는 양의 121%입니다. 용어 수나 길이를 줄여 주세요.';

const waitForApp = async (url, timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Retry until the dev server answers.
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${url}`);
};

const getAvailablePort = host => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, host, () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const startServer = async () => {
  if (!shouldStartServer) {
    await waitForApp(APP_URL);
    return null;
  }
  const url = new URL(APP_URL);
  url.port = String(await getAvailablePort(url.hostname));
  APP_URL = url.toString();
  const command = `corepack pnpm exec vite --host ${url.hostname} --port ${url.port} --strictPort --configLoader runner`;
  const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', command], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, BROWSER: 'none' },
    stdio: 'ignore',
    windowsHide: true,
  });
  await waitForApp(APP_URL);
  return child;
};

const stopServer = async child => {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const killer = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `taskkill /pid ${child.pid} /t /f`], { stdio: 'ignore', windowsHide: true });
    killer.on('exit', resolve);
    killer.on('error', resolve);
  });
};

const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

const installRoutes = async (page, { checkSupported, checkAnswer, analyzeAnswer }) => {
  const calls = { check: [], analyze: 0 };
  await page.route('**/api/**', route => route.fulfill(json(404, { detail: 'not mocked' })));
  await page.route('**/api/health', route => route.fulfill(json(200, { ok: true })));
  await page.route('**/api/settings', route => route.fulfill(json(200, { privacy: { preserve_extracted_audio: false } })));
  await page.route('**/api/models/status', route => route.fulfill(json(200, {
    ready: true,
    stt_hotwords_supported: true,
    ...(checkSupported ? { stt_hotwords_check_supported: true } : {}),
    models: [{ key: 'stt_faster_whisper', label: '음성 인식 기본 모델', installed: true, required: true }],
  })));
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill(json(200, { recommended_job_id: null, candidates: [] })));
  await page.route('**/api/analyze/preflight', route => route.fulfill(json(200, {
    ok: true, level: 'ok', reason: 'enough_storage', required_bytes: 1024, available_bytes: 1024 * 1024, message: '저장 공간을 확인했습니다.',
  })));
  await page.route('**/api/analyze/stt-hotwords/check', route => {
    calls.check.push(route.request().postDataJSON().stt_hotwords);
    return route.fulfill(checkAnswer());
  });
  await page.route('**/api/analyze', route => {
    calls.analyze += 1;
    return route.fulfill(analyzeAnswer());
  });
  return calls;
};

const fillWriter = async (page, fixturePath, terms) => {
  await page.getByLabel('회의 목적', { exact: true }).fill('주요 용어 사전 확인');
  await page.getByRole('button', { name: '참석자·주요 용어 (선택)' }).click();
  const termInput = page.getByLabel('주요 용어 (선택)');
  for (const term of terms) {
    await termInput.fill(term);
    await termInput.press('Enter');
  }
  await page.setInputFiles('#meeting-file-input', fixturePath);
  return termInput;
};

const assertTermFieldIssue = async (page, termInput, label) => {
  const issue = page.locator('#meeting-key-terms-error');
  await issue.waitFor({ timeout: 10000 });
  assert.equal((await issue.innerText()).trim(), OVER_BUDGET, `${label}: the engine's own sentence is on the term field`);
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '주요 용어 (선택)'
    || document.activeElement?.id === 'meeting-key-terms');
  assert.equal(await termInput.getAttribute('aria-invalid'), 'true', `${label}: the term field is marked invalid`);
  assert.equal(await page.getByRole('button', { name: '다시 시도', exact: true }).count(), 0, `${label}: no failure card with 다시 시도`);
  assert.equal(await page.locator('.writer-analysis-panel').count(), 0, `${label}: no analysis panel`);
};

const run = async (browser, fixturePath, scenario) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  await installAppDialogs(page);
  try {
    if (scenario === 'precheck') {
      let overBudget = true;
      const calls = await installRoutes(page, {
        checkSupported: true,
        checkAnswer: () => (overBudget
          ? json(422, { detail: { code: 'invalid_stt_hotwords', message: OVER_BUDGET } })
          : json(200, { ok: true, stt_hotwords: [] })),
        analyzeAnswer: () => json(409, { detail: { code: 'analysis_source_active', message: '같은 파일의 분석이 이미 진행 중입니다.' } }),
      });
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
      const termInput = await fillWriter(page, fixturePath, ['연근해 자원조사', '수산과학원']);
      await page.getByRole('button', { name: '분석 시작', exact: true }).click();
      await assertTermFieldIssue(page, termInput, 'pre-check');
      assert.deepEqual(calls.check, [['연근해 자원조사', '수산과학원']], 'the terms are checked once');
      assert.equal(calls.analyze, 0, 'nothing is uploaded after a pre-check rejection');

      // Starting again with the same terms asks the engine again (the cause may have been fixed elsewhere) and,
      // still over budget, lands on the field again without uploading.
      await page.getByRole('button', { name: '분석 시작', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('#meeting-key-terms-error') !== null);
      await assertTermFieldIssue(page, termInput, 'repeated start');
      assert.equal(calls.check.length, 2, 'the same terms are checked again on the next start');
      assert.equal(calls.analyze, 0);

      // Changing the terms clears the engine's sentence; the next start asks again and then uploads.
      await page.locator('.writer-term-chip button').last().click();
      await page.locator('#meeting-key-terms-error').waitFor({ state: 'detached', timeout: 5000 });
      overBudget = false;
      const analyzeRequest = page.waitForResponse(response => new URL(response.url()).pathname === '/api/analyze', { timeout: 15000 });
      await page.getByRole('button', { name: '분석 시작', exact: true }).click();
      await analyzeRequest;
      assert.deepEqual(calls.check.at(-1), ['연근해 자원조사'], 'the changed terms are checked');
      assert.equal(calls.analyze, 1, 'accepted terms continue to the upload');
      console.log('ok - key terms over budget are reported on the term field before any upload');
    } else {
      const calls = await installRoutes(page, {
        checkSupported: false,
        checkAnswer: () => json(500, {}),
        analyzeAnswer: () => json(422, { detail: { code: 'invalid_stt_hotwords', message: OVER_BUDGET } }),
      });
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
      const termInput = await fillWriter(page, fixturePath, ['연근해 자원조사']);
      await page.getByRole('button', { name: '분석 시작', exact: true }).click();
      await assertTermFieldIssue(page, termInput, 'admission rejection');
      assert.equal(calls.check.length, 0, 'an engine without the pre-check is not asked');
      assert.equal(calls.analyze, 1);
      console.log('ok - an older engine\'s admission rejection also lands on the term field, not a failure card');
    }
  } finally {
    await context.close();
  }
};

const server = await startServer();
const dir = await mkdtemp(join(tmpdir(), 'key-terms-precheck-'));
const fixturePath = join(dir, '주요용어_확인_회의.mp4');
await writeFile(fixturePath, Buffer.alloc(128, 4));
const browser = await chromium.launch();
try {
  await run(browser, fixturePath, 'precheck');
  await run(browser, fixturePath, 'admission');
} finally {
  await browser.close();
  await stopServer(server);
}
