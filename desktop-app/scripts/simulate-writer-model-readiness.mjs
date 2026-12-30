import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { LOCAL_ENGINE_NAME } from '../src/brand.ts';

// The development UI's action row: recovery actions while blocked; analysis only after a file is selected.
const rowOf = page => page.locator('.writer-action-row');
const statusOf = page => page.locator('#writer-local-engine-requirement');
const waitForRowState = (page, state, timeout = 10000) => page.waitForFunction(
  expected => document.querySelector('.writer-action-row')?.getAttribute('data-state') === expected, state, { timeout },
);
const readRow = async page => ({
  state: await rowOf(page).getAttribute('data-state'),
  title: (await statusOf(page).locator('.writer-status-title').allInnerTexts())[0] ?? '',
  message: (await statusOf(page).locator('.writer-status-message:not(.sr-only)').allInnerTexts())[0] ?? null,
  buttons: (await rowOf(page).locator('.writer-status-actions > :is(button, a)').allInnerTexts()).map(text => text.trim()),
});
const startButtonOf = page => page.locator('.writer-start-button');
const isStartBlocked = async page => (await startButtonOf(page).getAttribute('aria-disabled')) === 'true';
const refreshModelsOnFocus = async page => {
  const isModelStatus = request => new URL(request.url()).pathname === '/api/models/status';
  await Promise.all([
    page.waitForRequest(isModelStatus),
    page.waitForResponse(response => isModelStatus(response.request())),
    page.evaluate(() => window.dispatchEvent(new Event('focus'))),
  ]);
  assert.equal(await page.getByRole('button', { name: '모델 준비 상태 다시 확인', exact: true }).count(), 0, 'normal model settings do not offer a manual refresh');
};
// None of the old surfaces: no 준비 필요 label, no readiness or form banner, no second hint line.
const assertNoOldSurfaces = async page => {
  assert.equal(await page.getByRole('button', { name: '준비 필요', exact: true }).count(), 0, 'no 준비 필요 label');
  assert.equal(await page.locator('.status-banner').count(), 0, 'no banner under the form');
  assert.equal(await page.locator('#writer-readiness-hint, #writer-engine-checking, .writer-action-bar').count(), 0, 'no old action bar lines');
  if (await startButtonOf(page).count()) {
    assert.equal(await startButtonOf(page).getAttribute('aria-describedby'), 'writer-local-engine-requirement', 'the status line is the only description');
  }
};

let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/?view=minutes';
const shouldStartServer = !process.env.APP_URL;
const PAGE_GOTO_TIMEOUT_MS = 60000;

const waitForApp = async (url, timeoutMs = 90000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Retry until Vite is ready.
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${url}`);
};

const getAvailablePort = async (host) => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, host, () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close(() => reject(new Error('Could not allocate a local test port.')));
      return;
    }
    const { port } = address;
    server.close(() => resolve(port));
  });
});

const stopServer = async (child) => {
  if (!child || child.exitCode !== null) return;

  if (process.platform === 'win32') {
    await new Promise(resolve => {
      const killer = spawn(
        'taskkill.exe',
        ['/pid', String(child.pid), '/t', '/f'],
        { stdio: 'ignore', windowsHide: true },
      );
      const timeout = setTimeout(() => {
        killer.kill();
        resolve();
      }, 5000);
      const finish = () => {
        clearTimeout(timeout);
        resolve();
      };
      killer.on('exit', finish);
      killer.on('error', finish);
    });
    let childExited = child.exitCode !== null || await Promise.race([
      new Promise(resolve => child.once('exit', () => resolve(true))),
      sleep(1500).then(() => false),
    ]);
    if (!childExited) {
      child.kill('SIGKILL');
      childExited = child.exitCode !== null || await Promise.race([
        new Promise(resolve => child.once('exit', () => resolve(true))),
        sleep(1500).then(() => false),
      ]);
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (!childExited) throw new Error(`Failed to stop Vite process ${child.pid}`);
    return;
  }

  child.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    sleep(2000),
  ]);
};

const startServer = async () => {
  if (!shouldStartServer) {
    await waitForApp(APP_URL);
    return null;
  }

  const url = new URL(APP_URL);
  const port = await getAvailablePort(url.hostname);
  url.port = String(port);
  APP_URL = url.toString();
  const command = `corepack pnpm exec vite --host ${url.hostname} --port ${url.port} --strictPort --configLoader runner`;
  const child = process.platform === 'win32'
    ? spawn(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', command],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, BROWSER: 'none' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    : spawn(
      'corepack',
      ['pnpm', 'exec', 'vite', '--host', url.hostname, '--port', url.port, '--strictPort', '--configLoader', 'runner'],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, BROWSER: 'none' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

  child.stdout.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stdout.write(data);
  });
  child.stderr.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stderr.write(data);
  });

  try {
    await waitForApp(APP_URL);
    return child;
  } catch (error) {
    await stopServer(child);
    throw error;
  }
};

const isolateModelTestPage = async (page) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(APP_URL).origin ? route.continue() : route.abort());
  await page.route('**/downloads/**', route => route.abort());
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: { detail: 'Not used by this scenario' } }));
};

const installRoutes = async (page, state = {
  ready: false, downloadable: true, downloading: false, paused: false, starts: 0, stops: 0, extraSpeech: false, extraInstalled: false,
  // The summary program (Ollama): unset means the engine says nothing about it.
  ollama: undefined, runtimeStarts: 0, runtimeReply: 'running', nano: false, refuseStart: false, speechPercent: 42, runtimePercent: 0.5,
  runtimeWorkerStarts: 0, runtimeClaims: new Set(),
}) => {
  await isolateModelTestPage(page);
  await page.route('**/api/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));

  await page.route('**/api/models/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ready: state.ready,
      ...(state.nano && { nano_stt_ready: state.ready, selected_stt_device: 'cpu', stt_device_status: { gpu_usable: false } }),
      models: [
        ...(state.nano || state.nanoOffered ? [{ key: 'stt_cohere_nano', label: 'Transcribe 2 Nano', required: false, installed: state.nano && state.ready, downloadable: true }] : []),
        {
          key: 'stt_faster_whisper',
          label: 'Faster Whisper Large v3',
          required: true,
          installed: state.ready && !state.nano,
          downloadable: state.downloadable,
          manual_note: '설정에서 음성 인식 모델을 받을 수 있습니다.',
        },
        ...(state.extraSpeech ? [{ key: 'stt_cohere_full', label: 'Cohere Transcribe 2', required: false, installed: state.extraInstalled, downloadable: true }] : []),
      ],
      errors: [],
      ...(state.ollama && {
        ollama_connection: { status: state.ollama, executable_available: state.ollama !== 'missing' },
        ollama_runtime_status: { key: 'ollama_runtime', available: false, active: state.ollama === 'missing' && state.runtimeActive === true,
          status: state.runtimeActive ? 'running' : 'idle', message: '', expected_bytes: 1_600_000_000, progress_percent: state.runtimePercent },
      }),
    }),
  }));
  const runtimeStatus = () => ({ key: 'ollama_runtime', available: false, active: Boolean(state.runtimeActive),
    status: state.runtimeActive ? 'running' : state.runtimeReply, progress_percent: state.runtimePercent, message: '저장 공간이 부족합니다.' });
  await page.route('**/api/models/ollama/runtime-status', route => route.fulfill({ json: runtimeStatus() }));
  await page.route('**/api/models/ollama/runtime/download*', async route => {
    assert.equal(route.request().method(), 'POST');
    state.runtimeStarts += 1;
    if (state.runtimeReply === 'unavailable') return route.fulfill({ status: 503, json: { detail: 'engine restarting' } });
    const speechId = new URL(route.request().url()).searchParams.get('speech_download_id');
    if (speechId) {
      assert.equal(speechId, state.downloadId, 'the retry belongs to the same completed speech download');
      if (state.runtimeClaims.has(speechId)) return route.fulfill({ json: runtimeStatus() });
      state.runtimeClaims.add(speechId);
    }
    if (state.runtimeReply === 'running' && !state.runtimeActive) state.runtimeWorkerStarts += 1;
    state.runtimeActive = state.runtimeReply === 'running';
    if (state.runtimeReplyHold) {
      state.runtimeReplyHold.arrived();
      await state.runtimeReplyHold.release;
      return route.fulfill({ status: 503, json: { detail: 'the reply was lost after admission' } });
    }
    return route.fulfill({ json: runtimeStatus() });
  });
  await page.route('**/api/models/ollama/runtime/stop', route => {
    assert.equal(route.request().method(), 'POST');
    state.runtimeActive = false;
    state.runtimeReply = 'cancelled';
    return route.fulfill({ json: { ...runtimeStatus(), can_resume: true } });
  });

  const speechKey = () => state.nano ? 'stt_cohere_nano' : 'stt_faster_whisper';
  const speechActive = () => state.downloading && (!state.ready || state.holdSpeechCompletion);
  const downloadStatus = () => ({ key: speechKey(),
    status: state.downloading ? (speechActive() ? 'running' : 'completed') : state.paused ? 'cancelled' : 'idle',
    active: speechActive(), message: '', started_at: state.downloading || state.paused ? state.startedAt : '',
    ...(state.downloading && !state.legacyEngine && { download_id: state.downloadId }),
    progress_percent: state.downloading || state.paused ? state.speechPercent : null,
    // The engine restarts a partial speech model, so it never offers 이어받기 for one.
    can_resume: false, ...(state.ollama && { expected_bytes: 3_090_839_274 }) });
  await page.route('**/api/models/download-status?*', route => {
    if (state.nanoOffered && new URL(route.request().url()).searchParams.get('key') === 'stt_cohere_nano') {
      state.priorNanoChecks = (state.priorNanoChecks ?? 0) + 1;
      if (state.priorNanoRunning && state.priorNanoChecks === 1) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { key: 'stt_cohere_nano', status: state.priorNanoRunning ? 'running' : 'idle',
        active: Boolean(state.priorNanoRunning), progress_percent: state.priorNanoRunning ? 35 : null } });
    }
    return state.speechStatusUnavailable ? route.abort() : route.fulfill({ json: downloadStatus() });
  });
  await page.route('**/api/models/download', route => {
    assert.deepEqual(route.request().postDataJSON(), { key: speechKey() });
    if (state.refuseStart) return route.fulfill({ status: 503, json: { detail: 'engine busy' } });
    state.downloading = true;
    state.paused = false;
    state.starts += 1;
    state.downloadId = 'download-' + state.starts;
    state.startedAt = new Date(Date.UTC(2026, 11, 28, 0, 0, state.starts)).toISOString();
    if (state.legacyStartTransition) return route.fulfill({ json: { ...downloadStatus(), status: 'starting', started_at: 'legacy-preparing' } });
    return route.fulfill({ json: downloadStatus() });
  });
  await page.route('**/api/models/download/stop', route => {
    if (state.priorNanoRunning) {
      assert.deepEqual(route.request().postDataJSON(), { key: 'stt_cohere_nano' });
      state.priorNanoRunning = false;
      state.stops += 1;
      return route.fulfill({ json: { key: 'stt_cohere_nano', status: 'cancelled', active: false } });
    }
    assert.deepEqual(route.request().postDataJSON(), { key: speechKey() });
    state.downloading = false;
    state.paused = true;
    state.stops += 1;
    return route.fulfill({ json: downloadStatus() });
  });

  await page.route('**/api/settings', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({}),
  }));

  return state;
};

const verifySpeechModelButtons = async browser => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    const state = await installRoutes(page);
    const capture = async name => {
      if (!process.env.WRITER_READINESS_SCREENSHOTS) return;
      await mkdir(process.env.WRITER_READINESS_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: `${process.env.WRITER_READINESS_SCREENSHOTS}/${name}.png`, animations: 'disabled' });
    };
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await waitForRowState(page, 'models-missing', 30000);
    const receive = rowOf(page).getByRole('button', { name: 'Whisper 음성 인식 모델 받기', exact: true });
    await receive.waitFor();
    await capture('speech-model-missing');
    await receive.click();
    const progress = rowOf(page).getByRole('progressbar', { name: '음성 인식 모델 받기 진행률' });
    await progress.waitFor();
    assert.equal(state.starts, 1);
    await capture('speech-model-downloading');
    await rowOf(page).getByRole('button', { name: '음성 인식 모델 중지', exact: true }).click();
    const resume = rowOf(page).getByRole('button', { name: '음성 인식 모델 다시 받기', exact: true });
    await resume.waitFor();
    assert.equal(state.stops, 1);
    await capture('speech-model-paused');
    await resume.click();
    await progress.waitFor();
    assert.equal(state.starts, 2);
    state.ready = true;
    await waitForRowState(page, 'ready', 15000);
    state.extraSpeech = true;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await page.setInputFiles('#meeting-file-input', { name: '모의 회의.wav', mimeType: 'audio/wav', buffer: Buffer.from('fixture') });
    const picker = page.getByRole('combobox', { name: '음성 인식 모델' });
    await picker.locator('option[value="settings"]').waitFor({ state: 'attached' });
    await picker.selectOption('settings');
    const dialog = page.getByRole('dialog', { name: '설정', exact: true });
    await dialog.waitFor();
    await capture('speech-model-add-settings');
    await dialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await picker.inputValue(), 'faster-whisper-large-v3');
    await picker.selectOption('settings');
    await dialog.waitFor();
    const extraRequests = [];
    await page.route('**/api/models/download', route => {
      const body = route.request().postDataJSON();
      extraRequests.push(body);
      state.extraInstalled = body.key === 'stt_cohere_full';
      return route.fulfill({ json: { key: body.key, status: 'completed', installed: state.extraInstalled, active: false } });
    });
    const extra = dialog.getByRole('button', { name: 'Cohere Transcribe 2 받기', exact: true });
    await extra.click();
    await extra.waitFor({ state: 'hidden' });
    assert.deepEqual(extraRequests, [{ key: 'stt_cohere_full' }]);
    await dialog.getByRole('button', { name: 'Cohere Transcribe 2', exact: true }).click();
    await dialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    // The additional model explicitly chosen in Settings is used on return.
    await picker.locator('option[value="cohere-transcribe-2.0"]').waitFor({ state: 'attached' });
    assert.equal(await picker.inputValue(), 'cohere-transcribe-2.0');
    assert.equal(state.runtimeStarts, 0, 'an engine that says nothing about Ollama is not asked for it');
    console.log('ok - mocked speech model receive, stop, resume, completion and add-model settings');
  } finally {
    await page.close();
  }
};

// One 모델 받기 on the first screen also receives the summary program (Ollama), once the speech model is in place.
const verifySummaryProgramFollowUp = async browser => {
  const withPage = async (name, ollama, scenario, setup) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    try {
      const state = await installRoutes(page);
      state.ollama = ollama;
      await setup?.({ page, state });
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
      await waitForRowState(page, 'models-missing', 30000);
      const action = label => rowOf(page).getByRole('button', { name: label, exact: true });
      const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
      await scenario({
        page, state, action, refresh,
        receive: () => action('Whisper 음성 인식 모델 받기').click(),
        progress: () => rowOf(page).getByRole('progressbar').waitFor(),
        finish: async () => { state.ready = true; await refresh(); await waitForRowState(page, 'ready', 15000); },
        capture: async file => {
          if (!process.env.WRITER_READINESS_SCREENSHOTS) return;
          await mkdir(process.env.WRITER_READINESS_SCREENSHOTS, { recursive: true });
          await page.screenshot({ path: `${process.env.WRITER_READINESS_SCREENSHOTS}/${file}.png`, animations: 'disabled' });
        },
      });
      console.log(`ok - summary program: ${name}`);
    } finally {
      await context.close();
    }
  };
  // A request that must not come gets two more status answers to show itself.
  const assertNotRequested = async ({ page, state, refresh }, count, message) => {
    for (let turn = 0; turn < 2; turn += 1) {
      const answered = page.waitForResponse(response => response.url().endsWith('/api/models/status'));
      await refresh();
      await answered;
    }
    await page.waitForTimeout(300);
    assert.equal(state.runtimeStarts, count, message);
  };
  const started = '이어서 요약 프로그램을 받습니다. 요약 모델은 설정에서 받으세요.';
  const failed = '요약 프로그램을 받지 못했습니다. 설정에서 다시 받아 주세요.';
  const runtimeDownload = response => new URL(response.url()).pathname === '/api/models/ollama/runtime/download';

  await withPage('reopening after a temporary runtime failure retries the same request', 'missing', async run => {
    const { page, state } = run;
    state.runtimeReply = 'unavailable';
    await run.receive();
    await run.progress();
    await page.evaluate(() => {
      // Keep the retry delay open even if the CI runner is slow to navigate away.
      const schedule = window.setTimeout.bind(window);
      window.setTimeout = (handler, delay, ...args) => schedule(handler, delay === 1000 ? 30000 : delay, ...args);
    });
    const firstReply = page.waitForResponse(response => runtimeDownload(response) && response.status() === 503);
    await run.finish();
    await firstReply;
    await page.goto('about:blank');
    assert.equal(state.runtimeStarts, 1, 'the user left before the same-page retry');

    state.runtimeReply = 'running';
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await waitForRowState(page, 'ready', 30000);
    const notice = page.getByText(started, { exact: true });
    const resumed = await notice.waitFor({ timeout: 5000 }).then(() => true, error => {
      if (error.name !== 'TimeoutError') throw error;
      return false;
    });
    await run.capture('summary-program-reopened-after-503');
    assert.ok(resumed, 'the reopened page resumes the saved runtime request');
    assert.deepEqual([...state.runtimeClaims], [state.downloadId]);
    assert.equal(state.runtimeWorkerStarts, 1);
    await assertNotRequested(run, 2, 'later status answers do not repeat the resumed request');
  });

  await Promise.all([
    withPage('follows the speech model once', 'missing', async run => {
      const { page, state } = run;
      await rowOf(page).getByText('요약 프로그램까지 약 4.7GB를 받습니다.', { exact: true }).waitFor();
      await run.capture('summary-program-offer');
      state.speechPercent = 0.5;
      await run.receive();
      const speechProgress = rowOf(page).getByRole('progressbar', { name: '음성 인식 모델 받기 진행률' });
      await speechProgress.and(page.locator('[aria-valuenow="0.5"]')).waitFor();
      state.speechPercent = 1;
      await speechProgress.and(page.locator('[aria-valuenow="1"]')).waitFor();
      assert.equal(state.runtimeStarts, 0, 'the speech model is received first');
      await run.finish();
      await page.getByText(started, { exact: true }).waitFor();
      await run.capture('summary-program-started');
      await page.getByRole('button', { name: '설정', exact: true }).click();
      const settings = page.getByRole('dialog', { name: '설정' });
      const runtimeProgress = settings.getByRole('progressbar', { name: '요약 프로그램 받기 진행률' });
      await runtimeProgress.and(page.locator('[aria-valuenow="0.5"]')).waitFor();
      state.runtimePercent = 1;
      await runtimeProgress.and(page.locator('[aria-valuenow="1"]')).waitFor();
      await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await assertNotRequested(run, 1, 'later status answers do not ask again');
    }),
    withPage('stopping stops both, resuming brings both back', 'missing', async run => {
      const { page, state } = run;
      await run.receive();
      await run.progress();
      await run.action('음성 인식 모델 중지').click();
      const resume = run.action('음성 인식 모델 다시 받기');
      await resume.waitFor();
      await rowOf(page).getByText('다시 받으면 요약 프로그램도 받습니다.', { exact: true }).waitFor();
      await run.capture('summary-program-stopped');
      await run.finish();
      await assertNotRequested(run, 0, 'a stopped download is not followed by another one');
      state.ready = false;
      await run.refresh();
      await waitForRowState(page, 'models-missing');
      await resume.click();
      await run.progress();
      await run.finish();
      await page.getByText(started, { exact: true }).waitFor();
      assert.equal(state.runtimeStarts, 1);
    }),
  ]);
  await withPage('two tabs share one runtime download', 'missing', async run => {
    const { page, state } = run;
    const other = await page.context().newPage();
    let releaseChecks;
    const checks = new Promise(resolve => { releaseChecks = resolve; });
    const checkedTabs = new Set();
    try {
      await installRoutes(other, state);
      await other.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
      await waitForRowState(other, 'models-missing', 30000);
      await run.receive();
      await run.progress();
      await Promise.all([page, other].map(tab => tab.route('**/api/models/download-status?*', async route => {
        if (state.ready) {
          checkedTabs.add(tab);
          if (checkedTabs.size === 2) releaseChecks();
          await checks;
        }
        return route.fallback();
      })));
      const received = Promise.any([page, other].map(tab => tab.waitForResponse(runtimeDownload)));
      state.ready = true;
      await Promise.all([run.refresh(), other.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')))]);
      await received;
      await Promise.all([waitForRowState(page, 'ready'), waitForRowState(other, 'ready')]);
      assert.equal(checkedTabs.size, 2);
      assert.deepEqual([...state.runtimeClaims], [state.downloadId]);
      assert.equal(state.runtimeWorkerStarts, 1);
    } finally {
      releaseChecks();
      await other.close();
    }
  });
  await withPage('a lost reply cannot restart Ollama after Stop', 'missing', async run => {
    const { page, state } = run;
    let arrived;
    let release;
    const accepted = new Promise(resolve => { arrived = resolve; });
    state.runtimeReplyHold = { arrived, release: new Promise(resolve => { release = resolve; }) };
    try {
      await run.receive();
      await run.progress();
      const requestSent = page.waitForRequest(request => runtimeDownload(request));
      await run.finish();
      await requestSent;
      await accepted;
      await page.getByRole('button', { name: '설정', exact: true }).click();
      const settings = page.getByRole('dialog', { name: '설정' });
      const stopped = page.waitForResponse(response => response.url().endsWith('/api/models/ollama/runtime/stop'));
      await settings.getByRole('button', { name: '요약 프로그램 받기 중지', exact: true }).click();
      assert.equal((await (await stopped).json()).status, 'cancelled');
      const replayed = page.waitForResponse(async response => runtimeDownload(response) && response.ok()
        && (await response.json()).status === 'cancelled');
      release();
      await replayed;
      assert.equal(state.runtimeStarts, 2, 'the first reply was lost and the retry observed Stop');
      assert.equal(state.runtimeWorkerStarts, 1, 'the retry did not restart a worker');
      await settings.getByRole('button', { name: '설정 닫기' }).click();
      assert.equal(await page.getByText(started, { exact: true }).count(), 0);
      await assertNotRequested(run, 2, 'a completed stop ends automatic retries');
    } finally {
      release();
    }
  });
  await Promise.all([
    withPage('continues after the page was closed', 'missing', async run => {
      const { page, state } = run;
      state.legacyStartTransition = true;
      await run.receive();
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('summaryRuntimeAfterSpeechModel'))?.identity === 'job:download-1');
      await page.goto('about:blank');
      state.ready = true;
      state.holdSpeechCompletion = true;
      const checked = page.waitForResponse(response => response.url().includes('/api/models/download-status?'));
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
      await waitForRowState(page, 'ready', 15000);
      assert.equal((await (await checked).json()).status, 'running');
      assert.equal(state.runtimeStarts, 0);
      state.holdSpeechCompletion = false;
      await page.getByText(started, { exact: true }).waitFor({ timeout: 30000 });
      assert.equal(state.runtimeStarts, 1);
    }),
    withPage('an Ollama that is already installed is left alone', 'system_stopped', async run => {
      await rowOf(run.page).getByText('음성을 텍스트로 바꿉니다. 약 3.1GB', { exact: true }).waitFor();
      await run.capture('ollama-installed-offer');
      await run.receive();
      await run.progress();
      await run.finish();
      await assertNotRequested(run, 0, 'an installed Ollama is not received again');
    }),
  ]);
  await Promise.all([
    withPage('a refusal does not block the analysis', 'missing', async run => {
      const { page, state } = run;
      state.runtimeReply = 'failed';
      await run.receive();
      await run.progress();
      await run.finish();
      await page.getByText(failed, { exact: true }).waitFor();
      await run.capture('summary-program-failed');
      await page.setInputFiles('#meeting-file-input', { name: '모의 회의.wav', mimeType: 'audio/wav', buffer: Buffer.from('fixture') });
      await startButtonOf(page).waitFor();
      assert.equal(await isStartBlocked(page), false, 'the analysis does not need the summary program');
      await assertNotRequested(run, 1, 'a refused download is not repeated by itself');
    }),
    withPage('an engine that did not answer is asked again', 'missing', async run => {
      const { page, state } = run;
      state.runtimeReply = 'unavailable';
      await run.receive();
      await run.progress();
      await run.finish();
      await page.waitForTimeout(500);
      assert.ok(state.runtimeStarts >= 1);
      assert.equal(await page.getByText(failed, { exact: true }).count(), 0, 'a passing outage is not reported as a failure');
      state.runtimeReply = 'running';
      await page.getByText(started, { exact: true }).waitFor();
      assert.equal(state.runtimeStarts, 2, 'no status refresh is needed to retry');
    }),
  ]);
  // A press answers only for its own download. What is installed later must not bring 1.6GB nobody asked for.
  await Promise.all([
    withPage('a start the engine refused is over', 'missing', async run => {
      const { page, state } = run;
      state.refuseStart = true;
      state.speechStatusUnavailable = true;
      await run.receive();
      await rowOf(page).getByText('모델 받기 실패', { exact: true }).waitFor();
      await page.goto('about:blank');
      Object.assign(state, { ready: true, downloading: true, downloadId: 'other-download', speechStatusUnavailable: false });
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await waitForRowState(page, 'ready', 15000);
      await assertNotRequested(run, 0, 'a refused start is not followed by the summary program');
    }),
    withPage('a different installation does not use the earlier consent', 'missing', async run => {
      const { page, state } = run;
      await run.receive();
      await run.progress();
      await page.goto('about:blank');
      Object.assign(state, { ready: true, downloadId: 'other-download' });
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await waitForRowState(page, 'ready', 15000);
      await assertNotRequested(run, 0, 'installed inventory alone does not prove the authorized download finished');
    }),
    withPage('a legacy start without its own identity is not linked to a later download', 'missing', async run => {
      const { page, state } = run;
      Object.assign(state, { legacyEngine: true, legacyStartTransition: true });
      await run.receive();
      await page.getByText('요약 프로그램은 설정에서 받아 주세요.', { exact: true }).waitFor();
      Object.assign(state, { ready: true, startedAt: 'other-download' });
      await run.finish();
      await assertNotRequested(run, 0, 'a later legacy download cannot inherit the earlier consent');
    }),
    withPage('an engine that restarted has dropped the download', 'missing', async run => {
      const { page, state } = run;
      await run.receive();
      await run.progress();
      state.downloading = false;
      await page.waitForFunction(() => window.localStorage.getItem('summaryRuntimeAfterSpeechModel') === null);
      await run.finish();
      await assertNotRequested(run, 0, 'a dropped download is not followed by the summary program');
    }),
  ]);
  await Promise.all([
    withPage('first setup prefers Whisper when both speech downloads are available', 'missing', async run => {
      const { page, state } = run;
      assert.equal(state.starts, 0, 'opening the writer does not start a download');
      await run.action('Whisper 음성 인식 모델 받기').click();
      await run.progress();
      await run.finish();
      await page.getByText(started, { exact: true }).waitFor();
      assert.equal(state.runtimeStarts, 1);
    }, ({ state }) => { state.nanoOffered = true; }),
    withPage('first setup offers Nano when Whisper cannot be downloaded', 'missing', async run => {
      const { page, state } = run;
      await run.action('Nano 음성 인식 모델 받기').click();
      await run.progress();
      await run.finish();
      await page.getByText(started, { exact: true }).waitFor();
      assert.equal(state.runtimeStarts, 1);
    }, ({ state }) => { state.nano = true; state.downloadable = false; }),
    withPage('an ongoing Nano download takes precedence over the new default', 'missing', async run => {
      const { page, state } = run;
      await rowOf(page).getByText('이전에 받던 파일이 있는지 확인 중입니다.').waitFor();
      assert.equal(await run.action('Whisper 음성 인식 모델 받기').getAttribute('aria-disabled'), 'true');
      await run.progress();
      assert.equal(await rowOf(page).getByRole('progressbar').getAttribute('aria-valuenow'), '35');
      await run.action('음성 인식 모델 중지').click();
      await run.action('Whisper 음성 인식 모델 받기').waitFor();
      assert.equal(state.stops, 1);
      assert.ok(state.priorNanoChecks >= 2);
      assert.equal(state.starts, 0, 'no new model starts while the existing download is shown or stopped');
    }, ({ state }) => { state.nanoOffered = true; state.priorNanoRunning = true; }),
    withPage('an old request and an engine that stays silent both end', 'missing', async run => {
      const { page, state } = run;
      await page.evaluate(() => window.localStorage.setItem('summaryRuntimeAfterSpeechModel',
        JSON.stringify({ key: 'stt_faster_whisper', identity: 'job:old-download', at: Date.now() - 25 * 60 * 60 * 1000 })));
      await run.finish();
      await assertNotRequested(run, 0, 'yesterday\'s press is not acted on');
      state.ready = false;
      await run.refresh();
      await waitForRowState(page, 'models-missing');
      state.runtimeReply = 'unavailable';
      await run.receive();
      await run.progress();
      await run.finish();
      await page.getByText(failed, { exact: true }).waitFor();
      await assertNotRequested(run, 3, 'it stops after three attempts');
    }),
  ]);
};

// The web app has no 재시작: a failed settings load points at the connection program and offers 다시 확인 (SB-2).
const verifyWebSettingsRecovery = async (browser) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  let settingsUp = false;
  let holdSettings = null;
  let releaseSettings;
  let markRetryStarted;
  try {
    await page.clock.install();
    await page.route('**/api/health', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
    await page.route('**/api/models/status', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ready: true, models: [], errors: [] }),
    }));
    await page.route('**/api/settings', async route => {
      if (holdSettings) {
        markRetryStarted();
        await holdSettings;
      }
      return settingsUp
        ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) })
        : route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'settings unavailable' }) });
    });
    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });

    await page.getByRole('complementary').getByRole('button', { name: '설정' }).click();
    const dialog = page.getByRole('dialog', { name: '설정' });
    const failure = dialog.getByText('설정을 다시 확인하는 중입니다.', { exact: true });
    await failure.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await dialog.getByText('재시작', { exact: false }).count(), 0, 'the web app must not point at the desktop-only 재시작');
    const generalPanel = dialog.locator('#settings-general-panel');
    const bodyY = (await generalPanel.boundingBox()).y;
    const retryStarted = new Promise(resolve => { markRetryStarted = resolve; });
    holdSettings = new Promise(resolve => { releaseSettings = resolve; });
    await page.clock.runFor(5100);
    await retryStarted;
    assert.equal(await failure.isVisible(), true, 'a pending automatic retry keeps the existing settings error visible');
    assert.equal((await generalPanel.boundingBox()).y, bodyY, 'a pending retry does not move the settings body by removing its error banner');
    settingsUp = true;
    releaseSettings();
    holdSettings = null;
    await failure.waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(await dialog.getByRole('img', { name: '불러오지 못함', exact: true }).count(), 0, 'settings load after the automatic retry succeeds');
    console.log('ok - web settings status stays visible during the automatic retry and clears after recovery');
  } finally {
    releaseSettings?.();
    await page.close();
  }
};

// GPU selected but unusable, models present: the way forward is 분석 장치 (CPU), not a restart or a model download.
const verifyGpuUnavailable = async (browser, { width = 1280, reducedMotion = false, verifyHighlight = false } = {}) => {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
  const gpu = { selected: 'cuda' };
  try {
    await page.route('**/api/health', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
    await page.route('**/api/models/status', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ready: gpu.selected !== 'cuda',
        models: [{ key: 'stt_faster_whisper', label: 'Faster Whisper Large v3', required: true, installed: true, downloadable: true }],
        selected_stt_device: gpu.selected,
        stt_device_status: { gpu_detected: true, gpu_usable: false, gpu_reason: 'CUDA 런타임이 준비되지 않았습니다.' },
        errors: gpu.selected === 'cuda' ? ['CUDA 런타임이 준비되지 않았습니다.'] : [],
      }),
    }));
    await page.route('**/api/settings', route => {
      if (route.request().method() === 'PATCH') {
        const device = route.request().postDataJSON()?.stt?.device;
        if (device) gpu.selected = device;
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stt: { device: gpu.selected } }) });
    });
    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });

    await waitForRowState(page, 'gpu-unavailable');
    assert.deepEqual(await readRow(page), {
      state: 'gpu-unavailable', title: 'GPU를 쓸 수 없습니다', message: null, buttons: ['문제해결'],
    });
    assert.equal(await page.locator('.writer-action-row [data-speech-model-action]').count(), 0, 'a GPU problem is not a missing model');
    assert.equal(await page.getByText(/CUDA|DLL/).count(), 0, 'the GPU guidance does not show implementation terms');
    await assertNoOldSurfaces(page);
    await rowOf(page).getByRole('button', { name: '문제해결', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '설정' });
    await dialog.waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForFunction(() => document.activeElement?.closest('#settings-analysis-device') !== null, undefined, { timeout: 10000 });
    if (verifyHighlight) {
      const target = page.locator('#settings-analysis-device');
      await page.locator('#settings-analysis-device[data-settings-highlighted="true"]').waitFor();
      const before = await target.boundingBox();
      const appearance = await target.evaluate(element => ({ animation: getComputedStyle(element).animationName, overflow: element.scrollWidth - element.clientWidth }));
      assert.equal(appearance.animation, reducedMotion ? 'none' : 'settings-target-highlight', 'reduced motion uses a static highlight');
      assert.equal(appearance.overflow, 0, 'the compact target keeps its control visible');
      if (process.env.SETTINGS_TARGET_SCREENSHOTS) {
        await mkdir(process.env.SETTINGS_TARGET_SCREENSHOTS, { recursive: true });
        await dialog.screenshot({ path: `${process.env.SETTINGS_TARGET_SCREENSHOTS}/device-${width}${reducedMotion ? '-reduced' : ''}.png` });
      }
      await page.waitForFunction(() => document.querySelector('#settings-analysis-device')?.getAttribute('data-settings-highlighted') === 'false');
      assert.deepEqual(await target.boundingBox(), before, 'the highlight starts and ends without moving the setting');
      assert.equal(await page.locator('#settings-analysis-device select').evaluate(element => element === document.activeElement), true, 'highlight expiry preserves keyboard focus');
    }
    await page.locator('#settings-analysis-device select').selectOption('cpu');
    for (let attempt = 0; attempt < 40 && gpu.selected !== 'cpu'; attempt += 1) {
      await page.waitForTimeout(100);
    }
    assert.equal(gpu.selected, 'cpu', 'switching 분석 장치 should save CPU');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await waitForRowState(page, 'ready', 15000);
    assert.deepEqual(await readRow(page), { state: 'ready', title: '', message: null, buttons: [] }, 'normal readiness leaves guidance empty');
    console.log('ok - an unusable GPU points at 분석 장치 and clears after switching to CPU');
  } finally {
    await page.close();
  }
};

// Only the diarization model is missing, and only because 참석자 구분까지 이어서 실행 is on: turning it off is the way.
const verifyDiarizationSettingShortcut = async (browser) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const settings = { duringAnalysis: true, diarizationInstalled: false, nanoInstalled: false };
  const analysisRequests = [];
  try {
    await isolateModelTestPage(page);
    await page.route('**/api/health', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
    await page.route('**/api/models/status', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ready: !settings.duringAnalysis || settings.diarizationInstalled,
        nano_stt_ready: settings.nanoInstalled && (!settings.duringAnalysis || settings.diarizationInstalled),
        models: [
          { key: 'stt_faster_whisper', label: 'Faster Whisper Large v3', required: true, installed: true, downloadable: true },
          ...(settings.nanoInstalled ? [{ key: 'stt_cohere_nano', label: 'Transcribe 2 Nano', required: false, installed: true, downloadable: true }] : []),
          { key: 'diarization', label: 'pyannote', required: settings.duringAnalysis, installed: settings.diarizationInstalled, downloadable: false },
        ],
        diarization_generate_during_analysis: settings.duringAnalysis,
        errors: [],
      }),
    }));
    await page.route('**/api/settings', route => {
      if (route.request().method() === 'PATCH') {
        const during = route.request().postDataJSON()?.diarization?.generate_during_analysis;
        if (typeof during === 'boolean') settings.duringAnalysis = during;
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ diarization: { generate_during_analysis: settings.duringAnalysis } }) });
    });
    await page.route('**/api/analyze/draft-statuses', route => route.fulfill({ json: { drafts: [] } }));
    await page.route('**/api/analyze/resume-candidates', route => route.fulfill({ json: { candidates: [] } }));
    await page.route('**/api/analyze/preflight', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/analyze', route => {
      const body = route.request().postData();
      analysisRequests.push(body);
      const jobId = /name="job_id"\r\n\r\n([^\r]+)/.exec(body)?.[1];
      assert(jobId);
      const result = {
        status: 'completed', outputs: { job_id: jobId, json: `/api/outputs/${jobId}/json`, audio: null },
        segments: [{ start: '00:00:00', end: '00:00:01', text: '모의 참석자 구분 결과', speaker: 'SPEAKER_00' }],
        diarization_skipped: false,
      };
      return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(result)}\n\n` });
    });
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });

    await waitForRowState(page, 'diarization-model-missing', 30000);
    assert.deepEqual(await readRow(page), {
      state: 'diarization-model-missing', title: '참석자 구분 모델이 없습니다', message: null, buttons: ['문제해결'],
    });
    assert.equal(await page.getByText('다시 설치', { exact: false }).count(), 0, 'turning one setting off beats reinstalling');
    if (process.env.WRITER_READINESS_SCREENSHOTS) {
      await mkdir(process.env.WRITER_READINESS_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: `${process.env.WRITER_READINESS_SCREENSHOTS}/web-diarization-missing.png`, animations: 'disabled' });
    }
    settings.diarizationInstalled = true;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await waitForRowState(page, 'ready', 15000);
    assert.equal(settings.duringAnalysis, true, 'the bundled model should keep automatic speaker separation enabled');
    assert.equal(await rowOf(page).getByText('참석자 구분 모델이 없습니다', { exact: true }).count(), 0);
    if (process.env.WRITER_READINESS_SCREENSHOTS) {
      await page.screenshot({ path: `${process.env.WRITER_READINESS_SCREENSHOTS}/web-diarization-ready.png`, animations: 'disabled' });
    }
    assert.equal(await startButtonOf(page).count(), 0, 'analysis starts only after file selection');
    await page.getByLabel('회의 제목', { exact: true }).fill('업무 계획 회의');
    await page.getByLabel('회의 목적', { exact: true }).fill('다음 주 업무 일정 확인');
    const wav = Buffer.alloc(44 + 16_000 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    const chooseFile = async (button, name) => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
      await chooser.setFiles({ name, mimeType: 'audio/wav', buffer: wav });
      await page.locator('.selected-file-card').getByText(name, { exact: true }).waitFor();
    };
    const fileButton = page.getByRole('button', { name: '필수: 영상 또는 음성 파일 선택' });
    await chooseFile(fileButton, '업무 계획 회의.wav');
    const speechPicker = page.getByRole('combobox', { name: '음성 인식 모델', exact: true });
    await speechPicker.waitFor();
    assert.equal(await speechPicker.inputValue(), 'faster-whisper-large-v3');
    await startButtonOf(page).waitFor();
    await page.waitForFunction(() => document.querySelector('.writer-start-button')?.getAttribute('aria-disabled') !== 'true');
    assert.equal(settings.duringAnalysis, true, 'speaker separation stays enabled after file selection');
    if (process.env.WRITER_READINESS_SCREENSHOTS) {
      await page.screenshot({ path: `${process.env.WRITER_READINESS_SCREENSHOTS}/web-diarization-ready-file-selected.png`, animations: 'disabled' });
    }
    await chooseFile(page.getByRole('button', { name: '파일 바꾸기' }), '교체한 회의.wav');
    await page.getByRole('button', { name: '교체한 회의.wav 제거', exact: true }).click();
    await fileButton.waitFor();
    assert.equal(await startButtonOf(page).count(), 0);
    await chooseFile(fileButton, '업무 계획 회의.wav');
    settings.nanoInstalled = true;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await speechPicker.locator('option[value="cohere-transcribe-2.0-nano"]').waitFor({ state: 'attached' });
    await speechPicker.selectOption('cohere-transcribe-2.0-nano');
    assert.equal(await speechPicker.inputValue(), 'cohere-transcribe-2.0-nano');
    await speechPicker.selectOption('faster-whisper-large-v3');
    assert.equal(await speechPicker.inputValue(), 'faster-whisper-large-v3');
    console.log('ok - file selection, replacement, removal and installed speech model selection');
    settings.diarizationInstalled = false;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await waitForRowState(page, 'diarization-model-missing', 15000);
    await assertNoOldSurfaces(page);
    await rowOf(page).getByRole('button', { name: '문제해결', exact: true }).click();
    await page.getByRole('dialog', { name: '설정' }).waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForFunction(() => document.activeElement?.closest('#settings-analysis-diarization') !== null, undefined, { timeout: 10000 });
    await page.locator('#settings-analysis-diarization input').uncheck();
    for (let attempt = 0; attempt < 40 && settings.duringAnalysis; attempt += 1) {
      await page.waitForTimeout(100);
    }
    assert.equal(settings.duringAnalysis, false, 'the setting should be saved off');
    await page.keyboard.press('Escape');
    await waitForRowState(page, 'ready', 15000);
    assert.equal(analysisRequests.length, 0, 'file and settings changes do not submit analysis');
    settings.diarizationInstalled = true;
    await page.getByRole('complementary').getByRole('button', { name: '설정', exact: true }).click();
    await page.locator('#settings-analysis-diarization input').check();
    for (let attempt = 0; attempt < 40 && !settings.duringAnalysis; attempt += 1) await page.waitForTimeout(100);
    assert.equal(settings.duringAnalysis, true);
    await page.keyboard.press('Escape');
    await waitForRowState(page, 'ready', 15000);
    const analyze = page.waitForResponse(response => new URL(response.url()).pathname === '/api/analyze');
    await startButtonOf(page).click();
    await analyze;
    assert.equal(analysisRequests.length, 1);
    assert.match(analysisRequests[0], /name="diarization_during_analysis"\r\n\r\ntrue/);
    await page.getByText('모의 참석자 구분 결과', { exact: true }).waitFor();
    console.log('ok - a missing diarization model points at the one setting that unblocks analysis');
  } finally {
    await page.close();
  }
};

// The desktop app names its engine 분석 기능, exposes one recovery action, and leaves normal guidance empty.
const installTauriMock = () => {
  window.__unexpectedTauriCommands = [];
  window.__TAURI__ = {
    core: {
      invoke: async (command) => {
        if (command === 'get_backend_base_url') return 'http://127.0.0.1:17863';
        if (command === 'get_desktop_action_token') return 'desktop-test-token';
        // A packaged portable build reads this from release-manifest.json beside the executable.
        if (command === 'get_desktop_release_identity') return { commit: 'a'.repeat(40), generatedAt: '2026-10-25T01:00:00Z' };
        if (command === 'set_close_guard_active' || command === 'write_frontend_log') return undefined;
        // The update check reads the build identity on start and focus; development builds have none.
        if (command === 'get_desktop_release_identity') return null;
        window.__unexpectedTauriCommands.push(command);
        return undefined;
      },
    },
  };
};

const verifyDesktopDiarizationFallback = async browser => {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  try {
    await page.addInitScript(installTauriMock);
    const speech = await installRoutes(page);
    let diarizationInstalled = false;
    let summaryPreparing = false;
    let originalAvailable = true;
    let modelStatusFailed = false;
    let delayedModelStatus = null;
    let detailCheck = null;
    const manualReply = Promise.withResolvers();
    const analysisRequests = [];
    const sourceRequests = [];
    await page.route('**/downloads/desktop-beta.json', route => route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' } }));
    await page.route('**/api/models/status', async route => {
      if (detailCheck) await detailCheck.promise;
      if (modelStatusFailed) return route.fulfill({ status: 503, json: { detail: 'model status temporarily unavailable' } });
      const payload = {
        ready: speech.ready,
        models: [
          { key: 'stt_faster_whisper', required: true, installed: speech.ready, downloadable: true },
          { key: 'diarization', required: false, installed: diarizationInstalled },
        ],
        diarization_generate_during_analysis: true,
        summary_ready: !summaryPreparing,
        summary_reason: summaryPreparing ? 'runtime_preparing' : undefined,
      };
      const delay = delayedModelStatus;
      if (delay) {
        delayedModelStatus = null;
        await delay.promise;
      }
      return route.fulfill({ json: payload, headers: delay ? { 'x-simulation-delayed': 'true' } : undefined });
    });
    await page.route('**/api/settings', route => route.fulfill({ json: { diarization: { generate_during_analysis: true } } }));
    await page.route('**/api/analyze/draft-statuses', route => route.fulfill({ json: { drafts: [] } }));
    await page.route('**/api/analyze/resume-candidates', route => route.fulfill({ json: { candidates: [] } }));
    await page.route('**/api/analyze/preflight', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/outputs/*/audio', route => route.fulfill({ status: 404 }));
    await page.route('**/api/outputs/*/generation-diarization-source', route => {
      sourceRequests.push(route.request().postDataJSON());
      if (originalAvailable === 'unsupported') return route.fulfill({ status: 404, json: { detail: 'Not Found' } });
      return route.fulfill({ json: { available: originalAvailable } });
    });
    let diarizationRequests = 0;
    await page.route('**/api/outputs/*/generate-diarization', async route => {
      diarizationRequests += 1;
      await manualReply.promise;
      return route.fulfill({ status: 409, json: { detail: 'diarization_model_not_ready' } });
    });
    await page.route('**/api/analyze', route => {
      const body = route.request().postData();
      analysisRequests.push(body);
      const jobId = /name="job_id"\r\n\r\n([^\r]+)/.exec(body)?.[1];
      assert(jobId);
      detailCheck = Promise.withResolvers();
      const result = {
        status: 'completed', outputs: { job_id: jobId, json: `/api/outputs/${jobId}/json`, audio: null },
        segments: [{ start: '00:00:00', end: '00:00:01', text: '참석자 구분 없이 저장된 대화록', speaker: 'SPEAKER_00' }],
        diarization_skipped: true, diarization_skip_reason: 'model_not_ready',
      };
      return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(result)}\n\n` });
    });
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await waitForRowState(page, 'models-missing', 25000);
    await page.locator('#meeting-file-drop').waitFor();
    await page.getByLabel('회의 목적', { exact: true }).fill('모델 누락 상태 검사');
    await page.setInputFiles('#meeting-file-input', {
      name: '회의.wav', mimeType: 'audio/wav', buffer: Buffer.from('readiness fixture'),
    });
    assert.equal(await startButtonOf(page).count(), 0, 'a selected file cannot start without a speech model');
    await rowOf(page).getByRole('button', { name: 'Whisper 음성 인식 모델 받기' }).waitFor();
    assert.equal(speech.downloading, false, 'selecting a file does not start a model download');
    assert.equal(analysisRequests.length, 0, 'selecting a file does not submit it');

    speech.ready = true;
    await refreshModelsOnFocus(page);
    await waitForRowState(page, 'ready-without-diarization');
    assert.equal(await isStartBlocked(page), false);
    await rowOf(page).getByText('참석자 구분 모델이 없습니다', { exact: true }).waitFor();

    diarizationInstalled = true;
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: '파일 바꾸기' }).click()]);
    await chooser.setFiles({ name: '회의 영상.mp4', mimeType: 'video/mp4', buffer: Buffer.from('readiness fixture') });
    await page.locator('.selected-file-card').getByText('회의 영상.mp4', { exact: true }).waitFor();
    assert.equal((await page.getByRole('button', { name: '파일 바꾸기' }).textContent()).trim(), '');
    await waitForRowState(page, 'ready');
    assert.equal(await isStartBlocked(page), false);

    diarizationInstalled = false;
    await refreshModelsOnFocus(page);
    await waitForRowState(page, 'ready-without-diarization');
    const replaceWithoutFocus = name => page.evaluate(name => {
      const input = document.querySelector('#meeting-file-input');
      const selection = new DataTransfer();
      selection.items.add(new File(['readiness fixture'], name, { type: 'audio/wav' }));
      input.files = selection.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, name);
    const oldModelStatus = Promise.withResolvers();
    delayedModelStatus = oldModelStatus;
    const oldRequest = page.waitForRequest('**/api/models/status');
    await replaceWithoutFocus('교체 대기.wav');
    await oldRequest;
    diarizationInstalled = true;
    await replaceWithoutFocus('교체 완료.wav');
    await waitForRowState(page, 'ready');
    const delayedResponse = page.waitForResponse(response => response.headers()['x-simulation-delayed'] === 'true');
    oldModelStatus.resolve();
    await (await delayedResponse).finished();
    await page.waitForTimeout(100);
    assert.equal(await rowOf(page).getAttribute('data-state'), 'ready', 'an old missing-model response cannot undo a newer file selection');

    diarizationInstalled = false;
    await refreshModelsOnFocus(page);
    await waitForRowState(page, 'ready-without-diarization');
    summaryPreparing = true;
    await page.getByLabel('회의 제목', { exact: true }).fill('모델 복구 뒤 다시 열 회의');
    const analyze = page.waitForResponse(response => new URL(response.url()).pathname === '/api/analyze');
    await startButtonOf(page).click();
    await analyze;
    assert.equal(analysisRequests.length, 1);
    assert.match(analysisRequests[0], /name="diarization_during_analysis"\r\n\r\ntrue/);
    await page.getByText('참석자 구분 없이 저장된 대화록', { exact: true }).waitFor();
    const runDiarization = page.getByRole('button', { name: '참석자 구분 실행', exact: true });
    await runDiarization.waitFor();
    assert.equal(sourceRequests.at(-1)?.sourceFile, '교체 완료.wav');
    await page.getByText('참석자 구분 모델을 다시 확인하고 있습니다.', { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await runDiarization.isDisabled(), true, 'the new meeting waits for its own status');
    detailCheck.resolve();
    detailCheck = null;
    await page.locator('.meeting-diarization-guidance').getByText(/참석자 구분 모델이 없습니다/).waitFor();
    await page.waitForFunction(() => document.querySelector('button[aria-label="참석자 구분 실행"]')?.disabled === true, undefined, { timeout: 5000 });
    assert.equal(await runDiarization.isDisabled(), true);
    const describedBy = await runDiarization.getAttribute('aria-describedby');
    assert.match(await page.locator(`[id="${describedBy}"]`).innerText(), /참석자 구분 모델이 없습니다/);
    const prepareModel = page.locator('.meeting-diarization-guidance').getByRole('button', { name: '참석자 구분 모델 준비', exact: true });
    assert.equal(await prepareModel.innerText(), '');
    await prepareModel.hover();
    await page.getByRole('tooltip', { name: '참석자 구분 모델 준비' }).waitFor({ timeout: 3000 });
    await prepareModel.click();
    const modelSettings = page.getByRole('dialog', { name: '설정' });
    await modelSettings.waitFor();
    await modelSettings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await modelSettings.waitFor({ state: 'hidden' });
    assert.equal(diarizationRequests, 0, 'preparing the model opens Settings and runs nothing');
    diarizationInstalled = true;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:model-availability-updated')));
    await page.waitForFunction(() => document.querySelector('button[aria-label="참석자 구분 실행"]')?.disabled === false);
    summaryPreparing = false;
    const manualRequest = page.waitForRequest('**/api/outputs/*/generate-diarization');
    await runDiarization.click();
    await manualRequest;
    await refreshModelsOnFocus(page);
    modelStatusFailed = true;
    manualReply.resolve();
    await page.getByText('참석자 구분 모델을 확인하지 못했습니다.', { exact: true }).waitFor();
    assert.equal(await runDiarization.isDisabled(), true);
    modelStatusFailed = false;
    await page.locator('.meeting-diarization-guidance').getByRole('button', { name: '다시 확인' }).click();
    await page.waitForFunction(() => document.querySelector('button[aria-label="참석자 구분 실행"]')?.disabled === false);
    await runDiarization.waitFor();
    assert.equal(await runDiarization.isDisabled(), false, 'an older execution failure does not relock a restored model');

    // A later background failure must not leave the previous positive result actionable.
    modelStatusFailed = true;
    await refreshModelsOnFocus(page);
    await page.getByText('참석자 구분 모델을 확인하지 못했습니다.', { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await runDiarization.isDisabled(), true);
    await prepareModel.waitFor({ timeout: 5000 });
    assert.equal(diarizationRequests, 1);
    modelStatusFailed = false;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:model-availability-updated')));
    await page.waitForFunction(() => document.querySelector('button[aria-label="참석자 구분 실행"]')?.disabled === false);
    assert.equal(await prepareModel.count(), 0);

    originalAvailable = false;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('모델 복구 뒤 다시 열 회의', { exact: true }).first().click();
    await page.getByText('저장된 음성 파일이 없어 참석자 구분을 다시 실행할 수 없습니다. 원본 음성으로 다시 분석해 주세요.', { exact: true }).waitFor();
    assert.equal(await runDiarization.count(), 0);
    assert.equal(await page.locator('.meeting-diarization-guidance').getByRole('button', { name: '모델 준비' }).count(), 0);

    originalAvailable = 'unsupported';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByText('이 엔진에서 보관된 원본 음성을 확인할 수 없습니다. 원본 음성으로 다시 분석해 주세요.', { exact: true }).waitFor();
    assert.equal(await runDiarization.count(), 0);

    originalAvailable = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await runDiarization.waitFor();
    assert.equal(await runDiarization.isDisabled(), false, 'restoring an original can recover diarization without a playback WAV');

    originalAvailable = false;
    await page.evaluate(async () => {
      const { getAllMeetings, modifyMeeting } = await import('/src/meetingRepository.ts');
      const [meeting] = await getAllMeetings();
      await modifyMeeting(meeting.id, record => ({ ...record, diarizationSkipped: false, diarizationSkipReason: '', diarizationDeferred: true }));
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('모델 복구 뒤 다시 열 회의', { exact: true }).first().click();
    await page.getByText('저장된 음성 파일이 없어 참석자 구분을 다시 실행할 수 없습니다. 원본 음성으로 다시 분석해 주세요.', { exact: true }).waitFor();
    assert.equal(await runDiarization.count(), 0);
    originalAvailable = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await runDiarization.waitFor();
    assert.equal(await runDiarization.isDisabled(), false, 'a deferred recording can also use its preserved original');
    console.log('ok - desktop keeps auto diarization on and reports or guides missing models independently of file selection');
  } finally {
    await page.close();
  }
};

const verifyDesktopStatusRow = async (browser) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const engine = { up: false, models: 'missing' };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.clock.install();
    // Installed time keeps flowing, so a slow cold load would eat the 2s between the 43s and 45s checks below.
    // Pause until the warning appears; the replayed pause also holds on the app page.
    await page.clock.pauseAt(Date.now() + 1_000);
    await page.addInitScript(installTauriMock);
    // Keep the desktop update check off the public release origin; no published update is the neutral answer.
    await page.route('**/downloads/desktop-beta.json', route => route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' }));
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/health') return engine.up ? json({ ok: true }) : route.abort('connectionrefused');
      if (path === '/api/models/status') {
        if (engine.models === 'error') return json({ detail: 'models unavailable' }, 500);
        const installed = engine.models === 'ready';
        return json({
          ready: installed,
          models: [{ key: 'stt_faster_whisper', label: 'Faster Whisper Large v3', required: true, installed, downloadable: engine.models === 'missing' }],
          errors: [],
        });
      }
      if (path === '/api/settings') return json({});
      if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
      return json({ detail: 'not used by this scenario' }, 404);
    });
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await page.getByRole('heading', { name: '새 회의록', exact: true }).waitFor();
    const assertDesktopSurfaces = async () => {
      await assertNoOldSurfaces(page);
      assert.equal(await rowOf(page).getByRole('button', { name: '문제 해결 도움말' }).count(), 0, 'the desktop app has no ?');
      assert.equal(await page.locator('#writer-status-help').count(), 0);
    };

    // Right after the app opens: the engine is still starting.
    await waitForRowState(page, 'readiness-checking');
    assert.deepEqual(await readRow(page), { state: 'readiness-checking', title: '분석 기능 준비 중', message: null, buttons: [] });
    assert.equal(await rowOf(page).locator('.writer-status-busy').count(), 1, 'a grey spinner, not a warning');
    assert.equal(await startButtonOf(page).count(), 0, 'preparing analysis shows no start action');
    await assertDesktopSurfaces();
    // 45s after the app opens without an answer: still starting at 43s, then a warning with one recovery action.
    await page.clock.runFor(43_000);
    assert.equal(await rowOf(page).getAttribute('data-state'), 'readiness-checking', 'no warning before 45s');
    await page.clock.runFor(4_000);
    await waitForRowState(page, 'no-response');
    await page.clock.resume();
    assert.deepEqual(await readRow(page), {
      state: 'no-response', title: '분석 기능이 아직 준비되지 않았습니다', message: null, buttons: ['문제해결'],
    });
    assert.equal(await page.getByText(LOCAL_ENGINE_NAME, { exact: false }).count(), 0, 'the desktop app does not name the web connection program');
    assert.equal(await startButtonOf(page).count(), 0, 'an unavailable engine offers only its recovery action');
    await assertDesktopSurfaces();
    await rowOf(page).getByRole('button', { name: '문제해결', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '설정' });
    await settings.waitFor({ state: 'visible', timeout: 10000 });
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });

    // The engine answers on the slow check: models it can download come first.
    engine.up = true;
    await page.clock.runFor(11_000);
    await waitForRowState(page, 'models-missing');
    assert.deepEqual(await readRow(page), {
      state: 'models-missing', title: '음성 인식 모델 받기', message: '음성을 텍스트로 바꿉니다.', buttons: ['모델 받기'],
    });
    await assertDesktopSurfaces();

    // A model Settings cannot download still offers the runtime's troubleshooting destination.
    engine.models = 'reinstall';
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await waitForRowState(page, 'models-reinstall');
    assert.deepEqual(await readRow(page), {
      state: 'models-reinstall', title: '필요한 모델이 없어 분석을 시작할 수 없습니다', message: null, buttons: ['문제해결'],
    });
    await assertDesktopSurfaces();

    // Readiness cannot be confirmed: offer desktop recovery actions without an unusable analysis action.
    engine.models = 'error';
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await waitForRowState(page, 'readiness-checking');
    await page.clock.runFor(46_000);
    await waitForRowState(page, 'readiness-error');
    assert.deepEqual(await readRow(page), {
      state: 'readiness-error', title: '분석 준비 상태를 확인하지 못했습니다', message: null, buttons: ['문제해결'],
    });
    const errorGeometry = await rowOf(page).evaluate(row => {
      const main = row.closest('.writer-upload-main').getBoundingClientRect();
      const controls = [...row.querySelectorAll('button, a')].map(el => {
        const rect = el.getBoundingClientRect();
        return { label: el.textContent.trim(), left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom), inside: rect.left >= main.left - 1 && rect.right <= main.right + 1 && rect.top >= 0 && rect.bottom <= innerHeight };
      });
      return {
        mainWidth: Math.round(main.width), controls,
        textOverflow: [...row.querySelectorAll('.writer-status-title, .writer-status-message')].map(el => el.scrollWidth - el.clientWidth),
        rowOverflow: row.scrollWidth - row.clientWidth,
        documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    console.log(`desktop readiness-error layout: ${JSON.stringify(errorGeometry)}`);
    if (process.env.WRITER_READINESS_SCREENSHOTS) {
      await mkdir(process.env.WRITER_READINESS_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: `${process.env.WRITER_READINESS_SCREENSHOTS}/desktop-readiness-error-1440.png`, animations: 'disabled' });
    }
    assert.ok(errorGeometry.controls.every(control => control.inside) && errorGeometry.textOverflow.every(overflow => overflow <= 1)
      && errorGeometry.rowOverflow <= 1 && errorGeometry.documentOverflow <= 0,
    `recovery controls and status must fit the wide upload column: ${JSON.stringify(errorGeometry)}`);
    await assertDesktopSurfaces();
    // The single desktop recovery action opens the restart section, rather than rechecking from the writer.
    engine.up = false;
    await page.evaluate(() => {
      window.__readinessEvents = 0;
      window.addEventListener('focus', () => { window.__readinessEvents += 1; });
      window.addEventListener('analysis:settings-updated', () => { window.__readinessEvents += 1; });
    });
    await rowOf(page).getByRole('button', { name: '문제해결', exact: true }).click();
    await settings.waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForFunction(() => document.activeElement?.closest('#settings-troubleshooting') !== null);
    engine.up = true;
    engine.models = 'ready';
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await page.clock.runFor(3_000);

    // Nothing blocked, but no file yet: reserve the action area without showing analysis start.
    await waitForRowState(page, 'ready');
    assert.equal(await page.evaluate(() => window.__readinessEvents), 1, 'the settings update starts the readiness check without a writer retry button');
    assert.deepEqual(await readRow(page), { state: 'ready', title: '', message: null, buttons: [] });
    assert.equal((await statusOf(page).innerText()).trim(), '');
    assert.equal(await statusOf(page).locator('.writer-status-icon').count(), 0);
    assert.equal(Math.round((await rowOf(page).locator('.writer-action-buttons').boundingBox()).height), 40, 'empty actions retain their reserved height');
    assert.equal(await statusOf(page).getByText('이 PC와 연결됨', { exact: true }).count(), 0);
    assert.equal(await startButtonOf(page).count(), 0, 'readiness alone does not show analysis start');
    await assertDesktopSurfaces();

    // With a file selected, missing meeting details remain recoverable through the available analysis action.
    await page.setInputFiles('#meeting-file-input', {
      name: 'desktop-readiness.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.from('desktop readiness fixture'),
    });
    await page.locator('#meeting-title').fill('');
    await page.getByLabel('회의 목적', { exact: true }).fill('');
    assert.equal(await isStartBlocked(page), false);
    await startButtonOf(page).click();
    await waitForRowState(page, 'required-fields');
    assert.deepEqual(await readRow(page), {
      state: 'required-fields', title: '회의 제목, 회의 목적을 입력하세요', message: null, buttons: [],
    });
    await page.waitForFunction(() => document.activeElement?.id === 'meeting-title');
    assert.equal(await page.locator('#writer-form-error').count(), 1, 'one list, in the status line');
    assert.equal(await page.locator('#writer-form-error').textContent(), '회의 제목, 회의 목적을 입력하세요');
    await page.locator('#writer-form-error').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#meeting-title').getAttribute('aria-describedby'), 'writer-form-error');
    await page.locator('#meeting-title').fill('데스크톱 상태 줄');
    await page.waitForFunction(() => document.querySelector('#writer-form-error')?.textContent === '회의 목적을 입력하세요');
    assert.equal(await page.locator('#meeting-title').getAttribute('aria-describedby'), null);
    await startButtonOf(page).click();
    await page.waitForFunction(() => document.activeElement?.id === 'meeting-purpose');
    await assertDesktopSurfaces();
    assert.deepEqual(await page.evaluate(() => window.__unexpectedTauriCommands), []);
    assert.deepEqual(errors, []);
    console.log('ok - desktop status row: preparation, one recovery action, models, reinstall, readiness error, empty when ready, required-field focus');
  } finally {
    await context.close();
  }
};

const verifyConnectedReinstall = async browser => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  let modelInstalled = false;
  let failModelStatus = false;
  let modelRecoveryGate = null;
  let releaseModelRecovery;
  await page.addInitScript(() => {
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = value => value?.name === 'loopback-network'
      ? Promise.resolve({ state: 'granted' }) : query(value);
  });
  const grant = { session_token: 'connected-reinstall-regression-token', expires_at: Math.floor(Date.now() / 1000) + 3600,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: 'test', api_contract_version: 1,
      capabilities: grant.capabilities, auth_state: 'pairing-required', pairing_available: true, pairing_mode: 'browser-connection', update_required: false });
    if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'repair-challenge', expires_in_seconds: 120 });
    if (path === '/api/pair/complete' || path === '/api/pair/restore') return json(grant);
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/models/status') {
      if (route.request().headers().authorization !== `Bearer ${grant.session_token}`) return json({}, 401);
      if (failModelStatus) {
        return json({ detail: 'temporary model status failure' }, 503);
      }
      if (modelRecoveryGate) await modelRecoveryGate;
      return json({ ready: modelInstalled, models: [{ key: 'stt_faster_whisper', required: true, installed: modelInstalled, downloadable: false }], errors: [] });
    }
    if (path === '/api/settings') return json({});
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    return json({}, 404);
  });
  try {
    const url = new URL(APP_URL);
    url.searchParams.set('localEngineConnection', '1');
    await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
    await waitForRowState(page, 'models-reinstall');
    await rowOf(page).getByRole('button', { name: '문제해결', exact: true }).click();
    const recovery = page.locator('#settings-troubleshooting');
    const dialog = page.getByRole('dialog', { name: '설정', exact: true });
    assert.equal(await dialog.getByRole('heading', { name: '연결 문제 해결', exact: true }).count(), 1, 'the recovery page has one heading');
    await recovery.getByText('필수 모델 파일 복구', { exact: true }).waitFor();
    assert.match(await recovery.innerText(), /다시 설치해 주세요/);
    assert.equal(await recovery.getByRole('button', { name: '모델 설정 열기' }).count(), 0, 'a non-downloadable missing model must not loop back to model settings');
    assert.equal(await recovery.getByRole('link').count(), 0, 'this repair fixture requires no configured installer or update URL');
    assert.equal(await recovery.getByRole('button', { name: '설치 파일 문의' }).count(), 0);
    await dialog.getByRole('button', { name: '문의 연락처 보기', exact: true }).click();
    await dialog.getByText('문의사항은 아래 이메일로 연락주세요.', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: '문의 연락처 보기', exact: true }).getAttribute('aria-expanded'), 'true', 'repair support opens the existing contact panel');
    assert.equal(await dialog.locator('a[href^="mailto:"]').count(), 1, 'installation support exposes the real contact email action');
    const mail = dialog.locator('a[href^="mailto:"]');
    const address = (await mail.innerText()).trim();
    assert.match(address, /^[^\s@]+@[^\s@]+\.[^\s@]+$/);
    await mail.evaluate(link => link.addEventListener('click', event => {
      event.preventDefault();
      link.dataset.clickedHref = link.href;
    }, { once: true }));
    await mail.click();
    assert.equal(await mail.getAttribute('data-clicked-href'), `mailto:${address}`);
    await dialog.getByRole('button', { name: '문의 연락처 닫기', exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '문의 연락처 보기');
    assert.equal(await rowOf(page).locator('.writer-status-message, .writer-status-help-toggle').count(), 0);
    modelRecoveryGate = new Promise(resolve => { releaseModelRecovery = resolve; });
    failModelStatus = true;
    await refreshModelsOnFocus(page);
    await dialog.locator('#settings-analysis-models').getByRole('img', { name: '불러오지 못함', exact: true }).waitFor();
    failModelStatus = false;
    await recovery.getByText('필수 모델 파일 복구', { exact: true }).waitFor();
    assert.match(await recovery.innerText(), /다시 설치해 주세요/, 'a temporary model-status failure must retain the last confirmed repair guidance');
    assert.equal(await recovery.getByRole('button', { name: '모델 설정 열기' }).count(), 0, 'a failed refresh must not revive the model-settings loop');
    await dialog.getByRole('button', { name: '문의 연락처 보기', exact: true }).click();
    await dialog.getByRole('button', { name: '문의 연락처 닫기', exact: true }).waitFor();
    modelInstalled = true;
    modelRecoveryGate = null;
    releaseModelRecovery();
    await waitForRowState(page, 'ready', 20000);
    await recovery.getByText('연결이 확인되었습니다', { exact: true }).waitFor({ timeout: 15000 });
    assert.equal(await recovery.getByText('필수 모델 파일 복구', { exact: true }).count(), 0, 'a successful installed-model response clears the repair requirement');
    assert.equal(await recovery.getByRole('button', { name: '설치 파일 문의', exact: true }).count(), 0, 'the recovery card has no duplicate mail action');
    await dialog.getByRole('button', { name: '문의 연락처 닫기', exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '문의 연락처 보기');
    assert.equal(await dialog.getByRole('button', { name: '문의 연락처 보기', exact: true }).getAttribute('aria-expanded'), 'false', 'closing contact restores focus to the persistent header button');
    await recovery.getByRole('button', { name: '작성 화면으로 돌아가기', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await startButtonOf(page).count(), 0, 'returning without a selected file does not expose analysis start');
    console.log('ok - authenticated engine retains reinstall guidance through a failed model check and clears it after verified repair');
  } finally { releaseModelRecovery?.(); await page.close(); }
};

// A connected engine can still need a model or device fix; recovery must reflect actual analysis readiness.
const verifyRecoveryCompletion = async browser => {
  for (const scenario of ['gpu', 'diarization', 'downloadable', 'other', 'ready', 'update']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const state = { mode: scenario === 'update' ? 'ready' : 'reinstall', device: scenario === 'gpu' ? 'cuda' : 'cpu',
      diarizationDuringAnalysis: scenario === 'diarization', deviceUpdates: 0, diarizationUpdates: 0, analysisRequests: 0 };
    const errors = [];
    let modelRefreshGate = null;
    let releaseModelRefresh;
    let markModelRefreshHeld;
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = value => value?.name === 'loopback-network'
        ? Promise.resolve({ state: 'granted' }) : query(value);
    });
    const grant = { session_token: `recovery-completion-${scenario}-session-token`, expires_at: Math.floor(Date.now() / 1000) + 3600,
      capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: 'test', api_contract_version: 1,
        capabilities: grant.capabilities, auth_state: 'pairing-required', pairing_available: true, pairing_mode: 'browser-connection', update_required: scenario === 'update' });
      if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: `recovery-${scenario}-challenge`, expires_in_seconds: 120 });
      if (path === '/api/pair/complete' || path === '/api/pair/restore') return json(grant);
      if (path === '/api/health') return json({ ok: true });
      if (path === '/api/settings') {
        if (route.request().method() === 'PATCH') {
          const device = route.request().postDataJSON()?.stt?.device;
          if (device) { state.device = device; state.deviceUpdates += 1; }
          const diarization = route.request().postDataJSON()?.diarization?.generate_during_analysis;
          if (typeof diarization === 'boolean') { state.diarizationDuringAnalysis = diarization; state.diarizationUpdates += 1; }
        }
        return json({ stt: { device: state.device }, diarization: { generate_during_analysis: state.diarizationDuringAnalysis } });
      }
      if (path === '/api/models/status') {
        if (scenario !== 'update' && route.request().headers().authorization !== `Bearer ${grant.session_token}`) return json({}, 401);
        if (modelRefreshGate && state.mode === 'diarization' && !state.diarizationDuringAnalysis) {
          markModelRefreshHeld();
          await modelRefreshGate;
        }
        const installed = !['reinstall', 'downloadable'].includes(state.mode);
        const gpuUnavailable = state.mode === 'gpu' && state.device === 'cuda';
        return json({
          ready: installed && !gpuUnavailable && state.mode !== 'other' && !(state.mode === 'diarization' && state.diarizationDuringAnalysis),
          models: [{ key: 'stt_faster_whisper', required: true, installed, downloadable: state.mode === 'downloadable' },
            ...(state.mode === 'diarization' ? [{ key: 'diarization', required: state.diarizationDuringAnalysis, installed: false, downloadable: false }] : [])],
          diarization_generate_during_analysis: state.diarizationDuringAnalysis,
          selected_stt_device: state.device,
          stt_device_status: { gpu_usable: !gpuUnavailable },
          errors: gpuUnavailable ? ['GPU unavailable'] : state.mode === 'other' ? ['분석 환경 점검이 필요합니다.'] : [],
        });
      }
      if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
      if (path === '/api/analyze') { state.analysisRequests += 1; return json({ detail: 'recovery must not start analysis' }, 500); }
      return json({}, 404);
    });
    try {
      const url = new URL(APP_URL);
      url.searchParams.set('localEngineConnection', '1');
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
      await waitForRowState(page, scenario === 'update' ? 'update-required' : 'models-reinstall');
      await rowOf(page).getByRole('button', { name: '문제해결', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '설정', exact: true });
      const recovery = dialog.locator('#settings-troubleshooting');
      await recovery.waitFor();
      if (scenario === 'update') {
        assert.equal(await recovery.getByRole('link').count(), 0, 'this update fixture requires no configured installer or update URL');
        await dialog.getByRole('button', { name: '문의 연락처 보기', exact: true }).click();
        await dialog.getByText('문의사항은 아래 이메일로 연락주세요.', { exact: true }).waitFor();
        assert.equal(await dialog.getByRole('button', { name: '문의 연락처 보기', exact: true }).getAttribute('aria-expanded'), 'true', 'missing update URLs lead to the existing contact panel');
        assert.equal(await dialog.locator('a[href^="mailto:"]').count(), 1, 'missing update URLs expose a real contact email action');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '문의 연락처 보기');
        assert.equal(await dialog.isVisible(), true, 'Escape closes contact without leaving the recovery page');
      } else {
        await recovery.getByText('필수 모델 파일 복구', { exact: true }).waitFor();
        state.mode = scenario;
        await refreshModelsOnFocus(page);
        await waitForRowState(page, scenario === 'gpu' ? 'gpu-unavailable' : scenario === 'diarization' ? 'diarization-model-missing' : scenario === 'downloadable' ? 'models-missing' : scenario === 'other' ? 'readiness-blocked' : 'ready');
        if (scenario === 'gpu') {
          await recovery.getByText('분석 장치를 변경해 주세요', { exact: true }).waitFor();
          assert.equal(await recovery.getByText('연결이 확인되었습니다', { exact: true }).count(), 0, 'connection alone does not claim analysis is ready while the GPU is unusable');
          await recovery.getByRole('button', { name: '분석 장치 설정', exact: true }).click();
          await dialog.locator('#settings-analysis-device[data-settings-highlighted="true"]').waitFor();
          await page.waitForFunction(() => document.activeElement?.closest('#settings-analysis-device') !== null);
          const cpuHelp = dialog.getByText('GPU 가속을 사용할 수 없습니다. CPU를 선택해 주세요.', { exact: true });
          await cpuHelp.waitFor();
          await dialog.getByRole('combobox', { name: '분석 장치', exact: true }).selectOption('cpu');
          await cpuHelp.waitFor({ state: 'hidden' });
          await waitForRowState(page, 'ready', 15000);
          assert.equal(state.device, 'cpu');
          assert.ok(state.deviceUpdates > 0, 'the recovery control saves the CPU setting');
        } else if (scenario === 'diarization') {
          await recovery.getByText('참석자 구분 설정을 변경해 주세요', { exact: true }).waitFor();
          await recovery.getByRole('button', { name: '참석자 구분 설정', exact: true }).click();
          await dialog.locator('#settings-analysis-diarization[data-settings-highlighted="true"]').waitFor();
          await page.waitForFunction(() => document.activeElement?.closest('#settings-analysis-diarization') !== null);
          const refreshHeld = new Promise(resolve => { markModelRefreshHeld = resolve; });
          modelRefreshGate = new Promise(resolve => { releaseModelRefresh = resolve; });
          await dialog.locator('#settings-analysis-diarization input[type="checkbox"]').uncheck();
          await refreshHeld;
          assert.equal(state.diarizationDuringAnalysis, false, 'the setting is saved before updated model status arrives');
          assert.equal(await recovery.getByText('필수 모델 파일 복구', { exact: true }).count(), 0, 'stale required diarization metadata does not show reinstall guidance after follow-up diarization is disabled');
          assert.equal(await recovery.getByRole('button', { name: '설치 파일 문의', exact: true }).count(), 0, 'the pending model refresh must not revive installation support for a skipped model');
          modelRefreshGate = null;
          releaseModelRefresh();
          await waitForRowState(page, 'ready', 15000);
          assert.equal(state.diarizationDuringAnalysis, false);
          assert.ok(state.diarizationUpdates > 0, 'the recovery control saves disabling follow-up diarization');
        } else if (scenario === 'downloadable' || scenario === 'other') {
          await recovery.getByText(scenario === 'downloadable' ? '분석 모델을 준비해 주세요' : '분석 준비를 확인해 주세요', { exact: true }).waitFor();
          assert.equal(await recovery.getByText('연결이 확인되었습니다', { exact: true }).count(), 0, 'remaining readiness problems are not presented as complete recovery');
          await recovery.getByRole('button', { name: '모델 설정 열기', exact: true }).click();
          await dialog.locator('#settings-analysis-models[data-settings-highlighted="true"]').waitFor();
          if (scenario === 'downloadable') {
            const download = dialog.getByRole('button', { name: '음성 인식 모델 받기', exact: true });
            await download.waitFor();
            assert.ok(await download.isEnabled(), 'recovery exposes the download action without another click');
          }
          assert.ok(await dialog.locator('#settings-general-panel').isVisible(), 'model recovery opens in general settings');
          await dialog.locator('#settings-general-panel').waitFor();
          await page.waitForFunction(() => document.activeElement?.closest('#settings-analysis-models') !== null);
          state.mode = 'ready';
          await refreshModelsOnFocus(page);
          await waitForRowState(page, 'ready');
        }
        await recovery.getByText('연결이 확인되었습니다', { exact: true }).waitFor();
        await recovery.getByRole('button', { name: '작성 화면으로 돌아가기', exact: true }).click();
        await dialog.waitFor({ state: 'detached' });
        assert.equal(await startButtonOf(page).count(), 0, 'returning without a file keeps analysis start hidden');
      }
      assert.equal(state.analysisRequests, 0, `${scenario}: recovery does not submit analysis`);
      assert.deepEqual(errors, [], `${scenario}: no uncaught UI errors`);
      console.log(`ok - recovery completion: ${scenario}`);
    } finally { releaseModelRefresh?.(); await page.close(); }
  }
};

// Web failures open a recovery destination and reconnect automatically.
const verifyDevelopmentReadinessError = async (browser, viewport = { width: 1280, height: 900 }) => {
  const page = await browser.newPage({ viewport });
  let modelsUp = false;
  try {
    await page.clock.install();
    await page.route('**/api/health', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
    await page.route('**/api/models/status', route => (modelsUp
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ready: true, models: [], errors: [] }) })
      : route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'models unavailable' }) })));
    await page.route('**/api/settings', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await waitForRowState(page, 'readiness-checking');
    await page.clock.runFor(46_000);
    await waitForRowState(page, 'readiness-error');
    assert.deepEqual(await readRow(page), {
      state: 'readiness-error', title: '분석 준비 상태를 확인하지 못했습니다', message: null, buttons: ['문제해결'],
    });
    assert.equal(await rowOf(page).getByRole('button', { name: '다시 확인', exact: true }).count(), 0);
    await page.clock.runFor(6_000);
    await waitForRowState(page, 'readiness-error');
    assert.equal(await rowOf(page).getByRole('button', { name: '문제해결', exact: true }).count(), 1, 'a persistent error keeps its recovery action during automatic checks');
    assert.equal(await startButtonOf(page).count(), 0, 'readiness errors show recovery instead of analysis start');
    // design.md layout stability: title, upload and the local processing notice (saved meetings live in the sidebar).
    const anchors = () => page.evaluate(() => Object.fromEntries(['.writer-header', '.writer-upload-section', '.writer-action-buttons', '.writer-privacy'].map(selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return [selector, { x: box.x, y: box.y, width: box.width, height: box.height }];
    })));
    const before = await anchors();
    const recovery = rowOf(page).getByRole('button', { name: '문제해결', exact: true });
    await recovery.click();
    const settings = page.getByRole('dialog', { name: '설정', exact: true });
    await settings.getByRole('heading', { name: '연결 문제 해결', exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'settings-troubleshooting');
    assert.deepEqual(await anchors(), before, 'opening the recovery destination does not move the work surface');
    await settings.getByRole('button', { name: '설치 안내', exact: true }).click();
    const installGuide = page.getByRole('dialog', { name: '연결 프로그램 설치', exact: true });
    await installGuide.getByRole('button', { name: '설치 안내 닫기', exact: true }).click();
    await installGuide.waitFor({ state: 'detached' });
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).press('Escape');
    await settings.waitFor({ state: 'hidden' });
    assert.equal(await recovery.evaluate(el => el === document.activeElement), true, 'recovery returns focus to its opener');
    modelsUp = true;
    await page.clock.runFor(6_000);
    await waitForRowState(page, 'ready');
    assert.deepEqual(await readRow(page), { state: 'ready', title: '', message: null, buttons: [] });
    assert.equal(await startButtonOf(page).count(), 0, 'automatic recovery without a selected file does not show analysis start');
    const after = await anchors();
    assert.equal(await rowOf(page).locator('.writer-issue-row').evaluate(el => el.offsetHeight), 0,
      'automatic recovery collapses the previous error');
    assert.deepEqual(after['.writer-header'], before['.writer-header']);
    assert.deepEqual(after['.writer-privacy'], before['.writer-privacy']);
    const upload = after['.writer-upload-section'];
    const previous = before['.writer-upload-section'];
    assert.deepEqual(upload, { ...previous, height: upload.height }, 'upload stays anchored');
    assert.equal((await page.locator('.file-drop-zone').boundingBox()).width, upload.width,
      'after recovery the empty file picker uses the full width');
    await assertNoOldSurfaces(page);
    console.log('ok - recovery opens actionable Settings and failed readiness recovers automatically');
  } finally {
    await page.close();
  }
};

const run = async () => {
  let server = null;
  let browser = null;
  let page = null;

  try {
    server = await startServer();
    browser = await chromium.launch({ headless: true });
    if (process.env.WRITER_READINESS_SCENARIO === 'settings-targets') {
      await verifyGpuUnavailable(browser, { width: 1440, verifyHighlight: true });
      await verifyGpuUnavailable(browser, { width: 860, verifyHighlight: true });
      await verifyGpuUnavailable(browser, { width: 860, reducedMotion: true, verifyHighlight: true });
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'recovery-completion') {
      await verifyRecoveryCompletion(browser);
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'reinstall') {
      await verifyConnectedReinstall(browser);
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'help-stability') {
      for (const width of [1440, 1024, 860]) await verifyDevelopmentReadinessError(browser, { width, height: 900 });
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'desktop') {
      await verifyDesktopStatusRow(browser);
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'final-diarization') {
      await verifyDiarizationSettingShortcut(browser);
      await verifyDesktopDiarizationFallback(browser);
      await verifySpeechModelButtons(browser);
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'summary-program') {
      await verifySummaryProgramFollowUp(browser);
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'speech-buttons') {
      await verifySpeechModelButtons(browser);
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'web-diarization') {
      await verifyDiarizationSettingShortcut(browser);
      return;
    }
    if (process.env.WRITER_READINESS_SCENARIO === 'desktop-diarization' || process.argv.includes('--desktop-diarization')) {
      await verifyDesktopDiarizationFallback(browser);
      return;
    }
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const state = await installRoutes(page);
    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });

    // The direct speech-model action opens model preparation without an unusable analysis action.
    await waitForRowState(page, 'models-missing');
    assert.deepEqual(await readRow(page), {
      state: 'models-missing', title: '음성 인식 모델 받기', message: '음성을 텍스트로 바꿉니다.', buttons: ['모델 받기'],
    });
    const speechModelAction = rowOf(page).getByRole('button', { name: 'Whisper 음성 인식 모델 받기', exact: true });
    assert.equal(await speechModelAction.count(), 1);
    assert.equal(await page.getByRole('button', { name: '모델 준비', exact: true }).count(), 0);
    assert.equal(await page.getByText('models 폴더', { exact: false }).count(), 0, 'the writer should not mention the models folder');
    assert.equal(await startButtonOf(page).count(), 0, 'missing models show only their recovery action');
    await assertNoOldSurfaces(page);

    await page.getByLabel('회의 목적', { exact: true }).fill('모델 미준비 상태에서 시작 차단 확인');
    await page.setInputFiles('#meeting-file-input', {
      name: '준비 상태 확인.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.from('readiness fixture'),
    });
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '준비 상태 확인');
    assert.equal(await startButtonOf(page).count(), 0, 'analysis cannot start until a model is installed even with a selected file');
    await speechModelAction.waitFor();
    assert.equal(state.downloading, false);
    await assertNoOldSurfaces(page);

    const prepareModel = async () => {
      await speechModelAction.click();
      await rowOf(page).getByRole('progressbar', { name: '음성 인식 모델 받기 진행률' }).waitFor();
      assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0, 'model preparation stays in the writer');
      state.ready = true;
      await waitForRowState(page, 'ready');
      state.downloading = false;
    };
    await prepareModel();
    await page.waitForFunction(() => document.activeElement?.classList.contains('writer-start-button'));
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '준비 상태 확인');
    assert.equal(await page.getByLabel('회의 목적', { exact: true }).inputValue(), '모델 미준비 상태에서 시작 차단 확인');
    assert.equal(await page.locator('#meeting-file-input').evaluate(input => input.files?.[0]?.name), '준비 상태 확인.mp3');
    // Ready: normal guidance stays empty beside the enabled start action.
    assert.deepEqual(await readRow(page), { state: 'ready', title: '', message: null, buttons: [] });
    assert.equal(await statusOf(page).locator('.writer-status-icon').count(), 0, 'normal readiness has no decorative status icon');
    assert.equal(Math.round((await rowOf(page).locator('.writer-action-buttons').boundingBox()).height), 40, 'normal readiness retains the reserved action height');
    assert.equal(await isStartBlocked(page), false);
    assert.equal(await statusOf(page).getAttribute('role'), 'status');

    await page.getByRole('button', { name: '준비 상태 확인.mp3 제거', exact: true }).click();
    assert.equal(await startButtonOf(page).count(), 0, 'removing the file removes analysis start');
    state.ready = false;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await waitForRowState(page, 'models-missing');
    assert.equal(await startButtonOf(page).count(), 0, 'model recovery without a file still has no analysis action');
    await prepareModel();
    await page.waitForFunction(() => document.activeElement?.classList.contains('file-drop-zone'));

    // A download that finishes while Settings is closed clears the line on the writer's own slow check: no focus or
    // settings event is sent, and the line clears within one slow interval.
    state.ready = false;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await speechModelAction.waitFor({ timeout: 10000 });
    await page.evaluate(() => {
      window.__readinessEvents = 0;
      window.addEventListener('focus', () => { window.__readinessEvents += 1; });
      window.addEventListener('analysis:settings-updated', () => { window.__readinessEvents += 1; });
    });
    state.ready = true;
    await waitForRowState(page, 'ready', 20000);
    assert.equal(await page.evaluate(() => window.__readinessEvents), 0, 'the slow check cleared the line without any event');

    // If Settings cannot download a model, the same recovery label opens connection/install guidance.
    state.ready = false;
    state.downloadable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await waitForRowState(page, 'models-reinstall');
    assert.deepEqual(await readRow(page), {
      state: 'models-reinstall',
      title: '필요한 모델이 없어 분석을 시작할 수 없습니다',
      message: null,
      buttons: ['문제해결'],
    }, 're-checking cannot install a model Settings cannot download');
    assert.equal(await page.locator('.writer-action-row [data-speech-model-action]').count(), 0, 'no 모델 받기 for a model Settings cannot download');
    assert.equal(await page.getByText('모델 받기를 누르면', { exact: false }).count(), 0);
    await assertNoOldSurfaces(page);

    await verifySpeechModelButtons(browser);
    await verifySummaryProgramFollowUp(browser);
    await verifyWebSettingsRecovery(browser);
    await verifyGpuUnavailable(browser);
    await verifyDiarizationSettingShortcut(browser);
    await verifyRecoveryCompletion(browser);
    await verifyConnectedReinstall(browser);
    await verifyDevelopmentReadinessError(browser);
    await verifyDesktopStatusRow(browser);
    console.log('ok - writer model readiness simulation');
  } catch (error) {
    console.error(error);
    if (page) {
      console.error('body:', (await page.locator('body').innerText()).slice(0, 3000));
    }
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    await stopServer(server);
  }
};

await run();
