import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { LOCAL_ENGINE_NAME, withJosa } from '../src/brand.ts';
import { installAppDialogs } from './appDialogHarness.mjs';

let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/?view=minutes&localEngineConnection=1';
const shouldStartServer = !process.env.APP_URL;
const SCENARIO = process.argv[2] ?? process.env.LOCAL_ENGINE_UI_SCENARIO;
const scenarios = ['whisper-first-visit', 'automatic', 'permission-prompt', 'browser-blocked', 'writer-guidance', 'summary-readiness', 'missing-models', 'no-response', 'development-timeout', 'first-visit', 'input-stage', 'connection-flow', 'on-demand-launch', 'launch-recovery'];
assert.ok(SCENARIO === undefined || scenarios.includes(SCENARIO), `Unknown local engine UI scenario: ${SCENARIO}`);
const PAGE_GOTO_TIMEOUT_MS = 60_000;

// Simulated tests must never open an installed Windows application via the real URI.
const interceptExternalEngineLaunch = () => {
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.href === 'lmo-meeting://start') {
      void window.simulateEngineLaunch?.();
      return;
    }
    return click.call(this);
  };
};
// The development server offers the published installer; a scenario that needs one sets its own answer.
const withoutInstaller = target => target.route('**/downloads/engine-beta.json', route => route.fulfill({ status: 404, body: '' }));
const newTestPage = async (browser, options) => {
  const page = await browser.newPage(options);
  await page.addInitScript(interceptExternalEngineLaunch);
  await withoutInstaller(page);
  return page;
};
const newTestContext = async (browser, options) => {
  const context = await browser.newContext(options);
  await context.addInitScript(interceptExternalEngineLaunch);
  await withoutInstaller(context);
  return context;
};

const waitForApp = async (url, timeoutMs = 30_000) => {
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

const getAvailablePort = async host => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, host, () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close(() => reject(new Error('Could not allocate a local test port.')));
      return;
    }
    server.close(() => resolve(address.port));
  });
});

const stopServer = async child => {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    let killer = null;
    await Promise.race([
      new Promise(resolve => {
        killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('exit', resolve);
        killer.on('error', resolve);
      }),
      sleep(3000),
    ]);
    if (killer?.exitCode === null) {
      killer.kill();
      killer.unref();
    }
    if (child.exitCode === null) {
      child.kill();
      child.unref();
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    return;
  }
  child.kill('SIGTERM');
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(2000)]);
};

const startServer = async () => {
  if (!shouldStartServer) {
    await waitForApp(APP_URL);
    return null;
  }
  const url = new URL(APP_URL);
  url.port = String(await getAvailablePort(url.hostname));
  APP_URL = url.toString();
  const args = ['pnpm', 'exec', 'vite', '--host', url.hostname, '--port', url.port, '--strictPort', '--configLoader', 'runner'];
  const child = spawn('corepack', args, {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, BROWSER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: process.platform === 'win32',
  });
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

// The web connection build's status row (design.md 동작 줄 v2) and its live region.
const statusRowOf = page => page.locator('.writer-action-row');
const statusOf = page => page.locator('#writer-local-engine-requirement');
const rowState = page => statusRowOf(page).getAttribute('data-state');
const isAriaDisabled = async locator => (await locator.getAttribute('aria-disabled')) === 'true';
const whisperSetupAction = page => page.getByRole('button', { name: 'Whisper 음성 인식 모델 받기', exact: true });
const assertWebWriterFirstScreen = async page => {
  const header = page.locator('.writer-header');
  await page.locator('.writer-privacy').getByRole('button', { name: /처리·보관 방식 자세히$/ }).waitFor();
  await page.locator('#meeting-purpose + p').getByText('* 필수 입력', { exact: true }).waitFor();
  assert.equal(await header.getByRole('button', { name: 'PC 버전 받기', exact: true }).count(), 0);
  assert.equal(await header.getByRole('link', { name: 'PC 버전 받기', exact: true }).count(), 0);
  assert.deepEqual(await page.locator('.writer-panel sup.writer-required-mark').allTextContents(), ['*', '*', '*', '*']);
  assert.equal(await page.locator('#meeting-participants, #meeting-key-terms').count(), 0);
  assert.equal(await page.getByRole('button', { name: /참석자·주요 용어/ }).count(), 0);
  assert.equal(await page.locator('.barorok-navigation').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(247, 247, 245)');
  assert.equal(await page.locator('[data-update-entry]').count(), 0, 'there is no competing sidebar download button on the web writer');
};
// A first visit starts on the writer itself: nothing has to be closed before the first step.
const expectNoFirstVisitDialog = async page => {
  await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, 'a first visit opens no dialog');
};
const captureWhisperFirstVisit = async (page, action, modelState) => {
  const screenshots = process.env.LOCAL_PROCESSING_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const originalViewport = page.viewportSize();
  try {
    for (const viewport of [originalViewport, { width: 860, height: 720 }]) {
      await page.setViewportSize(viewport);
      if (viewport !== originalViewport) await action.scrollIntoViewIfNeeded();
      const bounds = await action.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width
        && bounds.y >= 0 && bounds.y + bounds.height <= viewport.height,
      `the first action is fully visible with the Whisper model ${modelState} at ${viewport.width}px`);
      assert.equal(await action.evaluate(element => getComputedStyle(
        element.closest('.writer-action-row-model-setup, .file-drop-zone') ?? element,
      ).backgroundColor), 'rgb(255, 255, 255)', 'model setup and file selection use the same white surface');
      if (screenshots) await page.screenshot({ path: join(screenshots, `whisper-${modelState}-${viewport.width}.png`), animations: 'disabled' });
    }
  } finally {
    await page.setViewportSize(originalViewport);
  }
};
const expectQuietReady = async (page, timeout = 15000) => {
  await page.waitForFunction(() => document.querySelector('.writer-action-row')?.dataset.state === 'ready', null, { timeout });
  assert.equal(await statusOf(page).getByText('이 PC와 연결됨', { exact: true }).count(), 0, 'normal readiness needs no connection notice');
  assert.equal(await statusOf(page).locator('.writer-status-title, .writer-status-icon').count(), 0, 'normal readiness is quiet without success text or an icon');
};

const verifyDefaultWriterGuidance = async browser => {
  const url = new URL(APP_URL);
  url.searchParams.delete('localEngineConnection');
  for (const scenario of ['anonymous', 'authorization', 'outage-recovery']) {
    const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
    const token = 'writer-guidance-test-token';
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let healthUp = scenario !== 'outage-recovery';
    let modelReady = true;
    let probeCount = 0;
    let pairStartCount = 0;
    let healthCount = 0;
    let heldModelCount = 0;
    let holdAuthenticatedModels = scenario === 'authorization';
    let releaseModels;
    const modelGate = new Promise(resolve => { releaseModels = resolve; });
    const models = () => ({ ready: modelReady, models: [{
      key: 'stt_faster_whisper', label: '음성 인식 모델', required: true,
      installed: modelReady, downloadable: true,
    }], errors: [] });
    try {
      if (scenario === 'outage-recovery') await page.clock.install();
      await page.route('**/api/**', async route => {
        const path = new URL(route.request().url()).pathname;
        const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (path === '/api/health') {
          healthCount += 1;
          return healthUp ? json({ ok: true }) : route.abort('connectionrefused');
        }
        if (path === '/api/models/status') {
          const authorized = route.request().headers().authorization === `Bearer ${token}`;
          if (scenario === 'authorization' && !authorized) return json({ detail: 'authorization required' }, 401);
          if (authorized && holdAuthenticatedModels) {
            heldModelCount += 1;
            await modelGate;
          }
          return json(models());
        }
        if (path === '/api/probe') {
          probeCount += 1;
          if (!healthUp) return route.abort('connectionrefused');
          return json({ product_id: 'barorok-local-engine', engine_version: 'test', api_contract_version: 1,
            capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'],
            auth_state: 'pairing-required', pairing_available: scenario !== 'outage-recovery', update_required: false });
        }
        if (path === '/api/pair/start') {
          pairStartCount += 1;
          assert.equal(scenario, 'authorization', 'anonymous development recovery must not require pairing');
          return json({ mode: 'browser-connection', pairing_id: 'writer-guidance-pairing', expires_in_seconds: 120 });
        }
        if (path === '/api/pair/complete') {
          assert.deepEqual(route.request().postDataJSON(), { mode: 'browser-connection', pairing_id: 'writer-guidance-pairing' });
          return json({ session_token: token, expires_at: Math.floor(Date.now() / 1000) + 300,
            capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] });
        }
        if (path === '/api/analyze') throw new Error('Guidance must not start analysis');
        if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
        if (path === '/api/settings') return json({});
        return json({ detail: 'not used by writer guidance' }, 404);
      });
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
      await page.getByLabel('회의 제목', { exact: true }).fill(`안내 상태 ${scenario}`);
      assert.equal(await page.getByRole('dialog', { name: '회의 파일과 대화록은 이 PC 밖으로 나가지 않습니다' }).count(), 0, 'the first-visit notice is only for the connection build');
      await page.getByLabel('회의 목적', { exact: true }).fill('입력과 파일을 보존하며 다음 동작 확인');
      await page.setInputFiles('#meeting-file-input', { name: 'guidance.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('guidance fixture') });
      const analyze = page.locator('.writer-start-button');
      const rowText = async () => ({
        state: await rowState(page),
        title: (await statusOf(page).locator('.writer-status-title').allInnerTexts())[0] ?? '',
        message: (await statusOf(page).locator('.writer-status-message:not(.sr-only)').allInnerTexts())[0] ?? null,
        buttons: await statusRowOf(page).locator('.writer-status-actions > :is(button, a)').allInnerTexts(),
      });
      // Normal readiness uses the same compact status with or without connection setup.
      const emptyReadyRow = { state: 'ready', title: '', message: null, buttons: [] };
      if (scenario === 'anonymous') {
        await page.waitForFunction(() => {
          const button = document.querySelector('.writer-start-button');
          return Boolean(button && button.getAttribute('aria-disabled') !== 'true');
        });
        assert.equal(await analyze.isEnabled(), true);
        // The provider's background reconnect may probe; the writer must not start connecting.
        assert.equal(pairStartCount, 0, 'a working anonymous development API keeps its existing flow');
        assert.deepEqual(await rowText(), emptyReadyRow);
        await expectQuietReady(page);
        assert.equal(await analyze.getAttribute('aria-describedby'), 'writer-local-engine-requirement');
      } else {
        if (scenario === 'outage-recovery') {
          await page.locator('.writer-action-row[data-state="readiness-checking"]').waitFor();
          assert.equal((await rowText()).title, '분석 준비 확인 중');
          assert.ok(healthCount > 0);
          await page.clock.runFor(47_000);
          // A timeout offers recovery while automatic checks continue.
          await page.locator('.writer-action-row[data-state="no-response"]').waitFor();
          assert.deepEqual(await rowText(), {
            state: 'no-response',
            title: `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 응답하지 않습니다`,
            message: null,
            buttons: ['문제해결'],
          });
          assert.equal(await statusRowOf(page).getByRole('button', { name: '문제 해결 도움말' }).count(), 0);
        } else {
          await page.locator('.writer-action-row[data-state="connection-check-required"]').waitFor();
          assert.deepEqual(await rowText(), {
            state: 'connection-check-required', title: '연결 상태를 확인해야 합니다', message: null, buttons: ['문제해결'],
          });
          assert.equal(await page.locator('.writer-action-row [data-speech-model-action]').count(), 0);
        }
        assert.equal(await page.locator('.status-banner, .writer-action-bar').count(), 0, 'no banner or old action bar');
        assert.equal(await page.getByRole('button', { name: '준비 필요', exact: true }).count(), 0);
        assert.equal(await analyze.count(), 0, 'blocked readiness offers its recovery action without a start button');
        await statusRowOf(page).getByRole('button', { name: '문제해결', exact: true }).click();
        // Recovery hands the row to the connection status line until the anonymous API answers again.
        const rail = statusRowOf(page);
        if (scenario === 'outage-recovery') {
          await page.getByRole('heading', { name: '연결 문제 해결', exact: true }).waitFor();
          await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
          healthUp = true;
          await page.clock.runFor(6_000);
          // Back to the development UI's own row once the anonymous API answers.
          await page.waitForFunction(() => document.querySelector('.writer-action-row')?.getAttribute('data-state') === 'ready');
          await expectQuietReady(page);
          assert.deepEqual(await rowText(), emptyReadyRow);
          assert.equal(await analyze.isEnabled(), true, 'a recovered anonymous API is usable without reloading');
        } else {
          await rail.getByRole('button', { name: '문제해결', exact: true }).click();
          assert.equal(await page.getByLabel('연결 코드', { exact: true }).count(), 0);
          await statusOf(page).getByText('분석 준비 확인 중', { exact: true }).waitFor();
          assert.equal(await page.getByText('분석 준비 완료', { exact: true }).count(), 0);
          assert.equal(await analyze.count(), 0, 'model readiness must complete before start appears');
          const deadline = Date.now() + 10_000;
          while (!heldModelCount && Date.now() < deadline) await sleep(50);
          assert.ok(heldModelCount > 0);
          modelReady = false;
          holdAuthenticatedModels = false;
          releaseModels();
          await whisperSetupAction(page).waitFor();
          assert.equal(await analyze.count(), 0, 'missing models expose only the model preparation action');
          assert.equal(await page.getByRole('button', { name: '준비 필요', exact: true }).count(), 0);
          modelReady = true;
          await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
          await expectQuietReady(page);
          assert.equal(await analyze.isEnabled(), true);
        }
        assert.ok(probeCount > 0);
      }
      assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), `안내 상태 ${scenario}`);
      assert.equal(await page.getByLabel('회의 목적', { exact: true }).inputValue(), '입력과 파일을 보존하며 다음 동작 확인');
      assert.equal(await page.locator('#meeting-file-input').evaluate(input => input.files[0]?.name), 'guidance.mp3');
      assert.deepEqual(errors, []);
      console.log(`ok - default writer guidance: ${scenario}`);
    } finally {
      releaseModels();
      await page.close();
    }
  }
};

const verifySummaryReadinessAfterPairing = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  const sessionToken = 'summary-readiness-ui-test-session-token';
  const record = {
    id: 'summary-readiness-after-pairing',
    jobId: 'summary-readiness-after-pairing',
    title: '연결 후 요약 준비 상태',
    date: '2026-10-18 09:00',
    meetingPurpose: '연결 성공 뒤 저장한 대화록 정리',
    summary: '요약 프로그램이 중지되어 정리를 건너뛰었습니다.',
    generationStatus: { summary: 'skipped' },
    segments: [{ start: '00:00', end: '00:05', speaker: 'SPEAKER_00', text: '연결한 뒤 이 대화록을 정리합니다.' }],
    diarizationApplied: true,
    analysisStatus: 'completed',
  };
  let rejectedModelRequests = 0;
  let summaryRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/generate-summary')) summaryRequests++;
  });
  let authenticatedModelRequests = 0;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = (payload, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (path === '/api/models/status') {
      if (route.request().headers().authorization !== `Bearer ${sessionToken}`) {
        rejectedModelRequests += 1;
        return json({ detail: 'local engine authorization required' }, 401);
      }
      authenticatedModelRequests += 1;
      return json({
        ready: true, models: [{ key: 'stt_faster_whisper', installed: true, required: true }], errors: [], summary_ready: false,
        summary_message: '요약 프로그램이 중지되어 모델 상태를 확인하지 못했습니다.',
        ollama_connection: { status: 'managed_stopped', can_auto_start: true, managed_runtime_available: true },
      });
    }
    if (path === '/api/probe') return json({
      product_id: 'barorok-local-engine', engine_version: '0.1.0-test', api_contract_version: 1,
      capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'],
      auth_state: 'pairing-required', pairing_available: true, update_required: false,
    });
    if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'summary-readiness-pairing', expires_in_seconds: 120 });
    if (path === '/api/pair/complete') {
      assert.deepEqual(route.request().postDataJSON(), { mode: 'browser-connection', pairing_id: 'summary-readiness-pairing' });
      return json({ session_token: sessionToken, expires_at: Math.floor(Date.now() / 1000) + 300,
        capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] });
    }
    if (path === '/api/settings') return json({});
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    return json({ detail: 'not used by readiness regression' }, 404);
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });
    const firstStatusDeadline = Date.now() + 10000;
    while (rejectedModelRequests === 0 && Date.now() < firstStatusDeadline) await sleep(100);
    assert.ok(rejectedModelRequests > 0, 'the mounted history must first encounter an unauthenticated model-status response');
    await page.evaluate(async record => {
      const { addMeeting } = await import('/src/meetingRepository.ts');
      await addMeeting(record);
      window.dispatchEvent(new Event('meetings:updated'));
      window.__readinessInteractions = { focus: 0, settings: 0 };
      window.addEventListener('focus', () => { window.__readinessInteractions.focus += 1; });
      window.addEventListener('analysis:settings-updated', () => { window.__readinessInteractions.settings += 1; });
    }, record);
    const row = page.locator('.sidebar-record-row').filter({ hasText: record.title });
    await row.locator('button[title]').filter({ hasText: record.title }).click();
    const detail = page.locator('.meeting-detail-shell');
    await detail.getByRole('heading', { name: record.title, exact: true }).waitFor();
    await detail.getByRole('tab', { name: '기록 정리', exact: true }).click();
    const summaryButton = detail.getByRole('button', { name: '전체 요약 정리', exact: true });
    await summaryButton.click();
    const settings = page.getByRole('dialog', { name: '설정', exact: true });
    await settings.waitFor();
    await settings.getByRole('button', { name: '설정 닫기' }).click();
    await settings.waitFor({ state: 'hidden' });
    assert.equal(summaryRequests, 0, 'the unauthenticated shortcut opens settings without generating a summary');
    await page.getByRole('button', { name: '새 회의록', exact: true }).click();
    const rail = statusRowOf(page);
    await rail.getByRole('button', { name: '문제해결', exact: true }).click();
    assert.equal(await page.getByLabel('연결 코드', { exact: true }).count(), 0);
    await page.waitForFunction(() => document.querySelector('.writer-action-row')?.dataset.state === 'ready');
    await expectQuietReady(page);
    await row.locator('button[title]').filter({ hasText: record.title }).click();
    await detail.getByRole('tab', { name: '기록 정리', exact: true }).click();
    await page.waitForFunction(() => {
      const button = document.querySelector('[aria-label="전체 요약 정리"]');
      return button && !button.disabled;
    }, null, { timeout: 10000 });
    assert.ok(authenticatedModelRequests > 0, 'successful pairing must refresh model readiness with the new session');
    assert.equal(await summaryButton.isEnabled(), true, 'an automatically startable managed runtime must unlock the skipped summary');
    await summaryButton.click();
    const deadline = Date.now() + 5000;
    while (!summaryRequests && Date.now() < deadline) await sleep(50);
    assert.equal(summaryRequests, 1, 'after pairing the same shortcut must request generation once');
    assert.deepEqual(await page.evaluate(() => window.__readinessInteractions), { focus: 0, settings: 0 },
      'readiness recovery must not require focus or settings changes');
    assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    console.log('ok - pairing refreshes skipped-summary readiness without settings or focus');
  } catch (error) {
    console.error('summary readiness body:', (await page.locator('body').innerText()).slice(0, 2000));
    throw error;
  } finally {
    await page.close();
  }
};

// A confirmed missing Whisper model offers its setup action in the upload area on a fresh visit.
const verifyMissingModelsAfterPairing = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  const sessionToken = 'missing-models-ui-test-session-token';
  const insufficientSpace = '저장 공간이 부족합니다. 모델을 받으려면 약 3.0GB가 필요하고, 현재 여유 공간은 약 1.0GB입니다.';
  let modelInstalled = false;
  let downloadState = 'idle';
  let downloadRequests = 0;
  let stopRequests = 0;
  let allowStatus;
  const recoveredStatus = new Promise(resolve => { allowStatus = resolve; });
  const downloadStatus = () => ({ key: 'stt_faster_whisper', status: modelInstalled ? 'completed' : downloadState,
    active: !modelInstalled && ['running', 'cancelling'].includes(downloadState),
    message: downloadState === 'failed' ? insufficientSpace : '', can_resume: false,
    progress_percent: ['running', 'cancelled'].includes(downloadState) ? 42 : null });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const json = (payload, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    const authorized = route.request().headers().authorization === `Bearer ${sessionToken}`;
    if (path === '/api/models/status') {
      if (!authorized) return json({ detail: 'local engine authorization required' }, 401);
      return json({
        ready: modelInstalled,
        errors: [],
        models: [{ key: 'stt_faster_whisper', label: 'faster-whisper', installed: modelInstalled, required: true, downloadable: true }],
        summary_ready: false,
      });
    }
    if (path === '/api/probe') return json({
      product_id: 'barorok-local-engine', engine_version: '0.1.0-test', api_contract_version: 1,
      capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'],
      auth_state: 'pairing-required', pairing_available: true, pairing_mode: 'browser-connection', update_required: false,
    });
    if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'missing-models-pairing', expires_in_seconds: 120 });
    if (path === '/api/pair/complete') {
      return json({ session_token: sessionToken, expires_at: Math.floor(Date.now() / 1000) + 300,
        capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] });
    }
    if (path === '/api/settings') return json({});
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    if (path === '/api/models/download-status') {
      if (downloadState === 'running') await recoveredStatus;
      return json(downloadStatus());
    }
    if (path === '/api/models/download') {
      downloadRequests += 1;
      assert.deepEqual(route.request().postDataJSON(), { key: 'stt_faster_whisper' });
      downloadState = downloadRequests === 1 ? 'failed' : 'running';
      return downloadRequests === 2 ? route.abort('failed') : json(downloadStatus());
    }
    if (path === '/api/models/download/stop') {
      stopRequests += 1;
      downloadState = stopRequests === 1 ? 'cancelling' : 'failed';
      return route.abort('failed');
    }
    return json({ detail: 'not used by missing-model regression' }, 404);
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await expectNoFirstVisitDialog(page);
    const rail = statusRowOf(page);
    assert.equal(await page.getByLabel('연결 코드', { exact: true }).count(), 0);
    const upload = page.locator('.writer-upload-section');
    const action = whisperSetupAction(upload);
    const picker = upload.locator('#meeting-file-drop');
    await action.waitFor();
    assert.equal(await rowState(page), 'models-missing');
    await upload.getByText('음성 인식 모델 받기', { exact: true }).waitFor();
    await rail.getByText('음성을 텍스트로 바꿉니다.', { exact: true }).waitFor();
    assert.equal(await action.innerText(), '모델 받기');
    assert.match(await action.getAttribute('class'), /btn-primary/, 'the model is the next step');
    assert.ok(await action.evaluate(button => {
      const icon = button.querySelector('svg')?.getBoundingClientRect();
      const row = button.closest('.writer-issue-row');
      const center = el => { const box = el.getBoundingClientRect(); return box.left + box.width / 2; };
      return icon?.width >= 15 && Math.abs(center(button) - center(row)) <= 1
        && row.querySelector('.writer-status-title').getBoundingClientRect().bottom <= button.getBoundingClientRect().top;
    }), 'download icon and centered button sit below the explanation');
    assert.equal(await whisperSetupAction(page).count(), 1, 'there is one setup action');
    await picker.waitFor();
    assert.equal(await page.getByText('분석 준비 완료', { exact: true }).count(), 0, 'connected is not ready while a required model is missing');
    assert.equal(await rail.getByRole('button', { name: '문제해결', exact: true }).count(), 0, 'the specific action replaces generic recovery');
    const start = rail.getByRole('button', { name: '분석 시작', exact: true });
    assert.equal(await start.count(), 0, 'missing models expose their recovery action without a start button');
    assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0);
    await assertWebWriterFirstScreen(page);
    assert.equal(await action.evaluate(el => getComputedStyle(el).animationName), 'writer-model-cue');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await action.evaluate(el => getComputedStyle(el).animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await captureWhisperFirstVisit(page, action, 'missing');
    assert.equal(downloadRequests, 0, 'visiting the writer never starts a download');
    await action.click();
    await rail.getByText(insufficientSpace, { exact: true }).waitFor();
    const retry = rail.getByRole('button', { name: '음성 인식 모델 다시 받기', exact: true });
    await retry.waitFor();
    if (process.env.LOCAL_PROCESSING_SCREENSHOTS) await page.screenshot({ path: join(process.env.LOCAL_PROCESSING_SCREENSHOTS, 'whisper-retry.png') });
    await retry.click();
    const requestError = rail.getByText('받기 요청을 확인하지 못했어요. 다시 시도해 주세요.', { exact: true });
    await requestError.waitFor();
    allowStatus();
    const progress = rail.getByRole('progressbar', { name: '음성 인식 모델 받기 진행률' });
    await progress.waitFor();
    await requestError.waitFor({ state: 'hidden' });
    assert.equal(await progress.getAttribute('aria-valuenow'), '42');
    assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0, 'the writer keeps progress on the current screen');
    assert.equal(await rail.getByRole('button', { name: '음성 인식 모델 중지' }).evaluate(button => button === document.activeElement),
      true, 'the action keeps keyboard focus while the model downloads');
    assert.equal(await rail.getByRole('button', { name: '다시 확인', exact: true }).count(), 0, 'a missing model has a download destination, not a retry');
    const stop = rail.getByRole('button', { name: '음성 인식 모델 중지', exact: true });
    assert.equal(await stop.locator('svg.lucide-square').count(), 1);
    assert.equal(await stop.evaluate(button => getComputedStyle(button).borderWidth), '0px');
    // The stop button took the focus from the button that was clicked. That must not hold its explanation open.
    const stopHint = page.getByRole('tooltip', { name: '받기 중지', exact: true });
    assert.equal(await stopHint.count(), 0, 'taking over the focus does not open an explanation');
    await stop.hover();
    await stopHint.waitFor();
    await page.mouse.move(0, 0);
    await stopHint.waitFor({ state: 'hidden', timeout: 2000 });
    assert.equal(await stop.evaluate(button => button === document.activeElement), true, 'leaving with the mouse keeps the focus');
    await stop.click();
    await rail.getByText('중지 중', { exact: true }).waitFor();
    assert.equal(await rail.getByText('중지 요청을 확인하지 못했어요. 다시 시도해 주세요.', { exact: true }).count(), 0);
    assert.equal(await isAriaDisabled(stop), true);
    downloadState = 'cancelled';
    await rail.getByText('42%에서 중지됨', { exact: true }).waitFor();
    assert.equal(await retry.evaluate(button => button === document.activeElement), true);
    await retry.click();
    await progress.waitFor();
    await stop.click();
    await rail.getByText(insufficientSpace, { exact: true }).waitFor();
    assert.equal(await rail.getByText('중지 요청을 확인하지 못했어요. 다시 시도해 주세요.', { exact: true }).count(), 0,
      'a failure reported by the engine takes over from a lost stop response');
    await retry.click();
    await progress.waitFor();
    modelInstalled = true;
    downloadState = 'idle';
    await expectQuietReady(page);
    await picker.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'meeting-file-drop');
    // The setup card is gone; the focus checked above reports the next step.
    assert.equal(await page.locator('[id="writer-local-engine-requirement"]').count(), 1, 'one status region reports the step');
    assert.equal(await action.count(), 0, 'confirmed installation clears the setup action');
    assert.equal(downloadRequests, 4, 'only explicit start and retry clicks send requests');
    assert.equal(stopRequests, 2);
    assert.equal(await start.count(), 0, 'readiness alone does not expose start before selecting a file');

    // A model can disappear while the file picker is still available and focused.
    modelInstalled = false;
    await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
    await action.waitFor();
    assert.equal(await picker.evaluate(node => node === document.activeElement), true);
    await page.setInputFiles('#meeting-file-input', { name: 'prepared.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('model readiness fixture') });
    await page.getByText('prepared.mp3', { exact: true }).waitFor();
    assert.equal(await start.count(), 0, 'selecting a file still cannot start analysis without a speech model');
    modelInstalled = true;
    await expectQuietReady(page);
    await start.waitFor({ state: 'visible' });
    assert.equal(await isAriaDisabled(start), false, 'a completed model installation is detected without a retry or focus event');
    assert.deepEqual(errors, []);
    console.log('ok - first-visit Whisper, disk-space retry, lost start/stop responses, stopped progress, and ready focus');
  } catch (error) {
    console.error('missing models body:', (await page.locator('body').innerText()).slice(0, 2000));
    throw error;
  } finally {
    allowStatus();
    await page.close();
  }
};

const waitUntil = async (condition, message, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${message}`);
    await sleep(50);
  }
};

// Connected, then the engine stops answering the readiness check (design.md 동작 줄 v2 응답 없음):
// 45s of checking offers recovery while automatic readiness checks continue.
const verifyReadinessNoResponse = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    // '기기에 있는 앱' already allowed: no prompt can hold the user's check, so it has a time limit.
    // (Headless Chromium otherwise reports the permission as undecided.)
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => descriptor?.name === 'loopback-network'
      ? Promise.resolve({ state: 'granted' })
      : query(descriptor);
  });
  await page.clock.install();
  const grant = { session_token: 'no-response-ui-test-session-token',
    // The page clock runs minutes ahead of this process once the test fast-forwards it.
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  // answer: the engine answers. silent: nothing answers (the page gives up on readiness requests after 15s).
  // models-silent: health answers, model status never does. models-failing: model status answers 503.
  // gone: the engine is not running.
  let engine = 'answer';
  let probes = 0;
  let healthRequests = 0;
  let modelRequests = 0;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/settings') return json({});
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    if (path === '/api/probe') probes += 1;
    if (path === '/api/health') healthRequests += 1;
    if (path === '/api/models/status') modelRequests += 1;
    if (engine === 'gone') return route.abort('connectionrefused');
    if (engine === 'silent' || (engine === 'models-silent' && path === '/api/models/status')) return undefined;
    if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: 'test',
      api_contract_version: 1, capabilities: grant.capabilities, auth_state: 'pairing-required',
      pairing_available: true, pairing_mode: 'browser-connection', update_required: false });
    if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'no-response-challenge', expires_in_seconds: 120 });
    if (path === '/api/pair/complete') return json(grant);
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/models/status' && engine === 'models-failing') return json({ detail: 'model status failed' }, 503);
    if (path === '/api/models/status') return route.request().headers().authorization === `Bearer ${grant.session_token}`
      ? json({ ready: true, models: [{ key: 'stt_faster_whisper', installed: true, required: true }], errors: [] }) : json({}, 401);
    return json({}, 404);
  });
  const rail = statusRowOf(page);
  const status = statusOf(page);
  const start = rail.getByRole('button', { name: '분석 시작', exact: true });
  const waitForRowState = state => page.locator(`.writer-action-row[data-state="${state}"]`).waitFor();
  const noResponseTitle = `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 응답하지 않습니다`;
  const warningShown = () => status.getByText(noResponseTitle, { exact: true }).count();
  // The count starts once the row shows the check: 43s later it still checks, 47s later it warns.
  // The page clock also runs in real time, so each side keeps a 2s margin for a busy machine.
  const expectWarningAfter45s = async () => {
    await page.clock.runFor(43_000);
    assert.equal(await rowState(page), 'readiness-checking', '43s of checking is still a check');
    assert.equal(await warningShown(), 0);
    await page.clock.runFor(4_000);
    await waitForRowState('no-response');
    assert.equal(await status.getByText('분석 준비 확인 중', { exact: true }).count(), 0);
  };
  try {
    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });
    await waitForRowState('ready');
    await expectQuietReady(page);
    assert.equal(await start.count(), 0, 'a ready connection still asks for a file first');
    await page.setInputFiles('#meeting-file-input', { name: 'recovery.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('recovery fixture') });
    await start.waitFor({ state: 'visible' });
    assert.equal(await isAriaDisabled(start), false);

    for (const mode of ['silent', 'models-silent']) {
      await start.focus();
      engine = mode;
      const requestsBefore = mode === 'silent' ? healthRequests : modelRequests;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await waitUntil(() => (mode === 'silent' ? healthRequests : modelRequests) > requestsBefore, 'focus asks for readiness');
      await page.clock.runFor(15_000);
      await waitForRowState('readiness-checking');
      assert.equal(await start.count(), 0, 'a pending failed check removes the unavailable start action');
      await page.waitForFunction(() => document.activeElement?.id === 'writer-local-engine-requirement');
      await expectWarningAfter45s();
      assert.equal(await status.locator('.writer-status-message').count(), 0, 'timeout details are available in troubleshooting');
      assert.equal(await rail.getByRole('button', { name: '다시 확인', exact: true }).count(), 0);
      assert.equal(await start.count(), 0, 'an outage exposes only its recovery action');
      await rail.getByRole('button', { name: '문제해결', exact: true }).click();
      await page.getByRole('heading', { name: '연결 문제 해결', exact: true }).waitFor();
      await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
      engine = 'answer';
      await waitUntil(async () => {
        await page.clock.runFor(5_000);
        return (await rowState(page)) === 'ready';
      }, 'automatic readiness recovers without a retry or reload', 30_000);
      await expectQuietReady(page);
      assert.equal(await isAriaDisabled(start), false);
    }
    engine = 'models-failing';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    for (let step = 0; step < 60 && (await rowState(page)) !== 'readiness-error'; step += 1) {
      await sleep(50);
      await page.clock.runFor(1_000);
    }
    await waitForRowState('readiness-error');
    assert.equal(await status.locator('.writer-status-title').innerText(), '분석 준비 상태를 확인하지 못했습니다');
    assert.equal(await rail.getByRole('button', { name: '다시 확인', exact: true }).count(), 0);
    assert.equal(await start.count(), 0, 'a model-status failure exposes only its recovery destination');
    assert.deepEqual(await rail.locator('.writer-hint-action').allInnerTexts(), ['문제해결']);
    // The general settings page and the troubleshooting entry expose different controls for the same 503.
    await page.locator('.barorok-navigation').getByRole('button', { name: '설정', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '설정', exact: true });
    const warning = settings.locator('.settings-toast-slot').filter({ hasText: '모델 상태를 확인하지 못했습니다' });
    await warning.getByRole('button', { name: '연결 경고 닫기', exact: true }).click();
    await warning.waitFor({ state: 'hidden' });
    assert.equal(await settings.isVisible(), true, 'dismissing the warning keeps Settings open');
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    await rail.getByRole('button', { name: '문제해결', exact: true }).click();
    const recovery = settings.locator('#settings-troubleshooting');
    const retry = recovery.getByRole('button', { name: '설정 다시 불러오기', exact: true });
    await retry.waitFor();
    assert.equal(await warning.count(), 0, 'troubleshooting presents the retry inline');
    await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === '/api/settings'),
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/models/status' && response.status() === 503),
      retry.click(),
    ]);
    await retry.and(page.locator(':enabled')).waitFor();
    await recovery.getByText('설정을 확인하지 못했습니다', { exact: true }).waitFor();
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    engine = 'answer';
    await waitUntil(async () => {
      await page.clock.runFor(5_000);
      return (await rowState(page)) === 'ready';
    }, 'a transient model-status error recovers automatically', 30_000);
    await expectQuietReady(page);
    assert.equal(await isAriaDisabled(start), false);
    assert.deepEqual(errors, []);
    console.log('ok - readiness timeouts and model-status errors offer recovery and reconnect automatically');
  } catch (error) {
    console.error('no-response body:', (await page.locator('body').innerText()).slice(0, 2000));
    throw error;
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.close();
  }
};

const verifyDevelopmentProbeTimeout = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { value: false });
      navigator.permissions.query = async () => ({ state: 'denied' });
    });
    await page.clock.install();
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(APP_URL).origin ? route.continue() : route.abort());
    await withoutInstaller(page);
    await page.route('**/api/**', route => route.abort('connectionrefused'));
    let silent = false;
    let silentProbes = 0;
    await page.route('**/api/probe', route => {
      if (!silent) return route.abort('connectionrefused');
      silentProbes += 1;
      return undefined;
    });
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    const rail = statusRowOf(page);
    const retry = rail.getByRole('button', { name: '다시 시도', exact: true });
    await retry.waitFor();
    silent = true;
    await retry.click();
    await waitUntil(() => silentProbes > 0, 'retry starts the silent local probe');
    await page.clock.runFor(16_000);
    await retry.waitFor({ timeout: 5000 });
    await retry.click();
    await waitUntil(() => silentProbes > 1, 'a timed-out probe no longer holds later retries');
    console.log('ok - local development retry times out without waiting for a permission prompt');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.close();
  }
};

const verifyBrowserBlockedConnection = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    // Stand-in for Chrome's '기기에 있는 앱' setting; the test flips it like a user would.
    window.__loopbackPermission = 'denied';
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => descriptor?.name === 'loopback-network'
      ? Promise.resolve({ state: window.__loopbackPermission })
      : query(descriptor);
  });
  let probes = 0;
  let engineAnswersOpaque = false;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/probe') probes += 1;
    // An extension that rewrites Origin lets no-cors requests through but fails every CORS read.
    // A no-cors GET carries no Origin header, which is how this stand-in tells the two apart.
    const headers = await route.request().allHeaders();
    if (engineAnswersOpaque && path === '/api/probe' && !headers.origin) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    // Both a browser block and a stopped engine look like a refused request to the page.
    return route.abort('connectionrefused');
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });
    const rail = statusRowOf(page);
    const status = statusOf(page);
    await status.getByText('브라우저가 연결을 막고 있습니다', { exact: true }).waitFor();
    assert.equal(await rowState(page), 'browser-blocked', 'the automatic check reports the block before any click');
    await status.getByText('주소창 왼쪽 아이콘에서 ‘기기에 있는 앱’을 허용하세요.', { exact: true }).waitFor();
    assert.ok(!(await rail.innerText()).includes(`${withJosa(LOCAL_ENGINE_NAME, '을/를')} 실행`), 'a browser block is not explained as a stopped engine');
    assert.equal(await rail.getByRole('link').count(), 0, 'reinstalling is not offered for a denied permission');
    assert.deepEqual(await rail.getByRole('button').allInnerTexts(), ['다시 확인']);
    assert.ok(probes >= 1);
    const settings = page.getByRole('dialog', { name: '설정', exact: true });
    await page.evaluate(() => { window.__loopbackPermission = 'granted'; });
    let before = probes;
    engineAnswersOpaque = true;
    await rail.getByRole('button', { name: '다시 확인', exact: true }).click();
    await waitUntil(() => probes > before, 'the card checks again after the permission changes');
    await rail.getByRole('button', { name: '문제해결', exact: true }).click();
    engineAnswersOpaque = false;
    before = probes;
    await settings.locator('#settings-troubleshooting').getByRole('button', { name: '연결 다시 확인', exact: true }).click();
    await waitUntil(() => probes > before, 'recovery checks the connection after permissions change');
    await settings.locator('#settings-troubleshooting').getByText(/시작 메뉴에서/).waitFor();
    assert.equal(await settings.getByText('이미 설치했다면', { exact: true }).count(), 0, 'run instructions are not repeated in a second row');
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await rail.getByText('설치 파일을 불러오지 못했습니다', { exact: true }).waitFor();
    engineAnswersOpaque = true;
    await rail.getByRole('button', { name: '다시 시도', exact: true }).click();
    await rail.getByRole('button', { name: '문제해결', exact: true }).click();
    await settings.locator('#settings-troubleshooting').getByRole('button', { name: '연결 다시 확인', exact: true }).click();
    await settings.getByText(/다시 설치해 주세요/).waitFor();
    await settings.getByText(/로컬 AI 도우미 같은 확장 프로그램을 끈 뒤/).waitFor();
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    assert.equal(await status.locator('.writer-status-message').count(), 0, 'extension details are shown in the recovery destination');
    assert.doesNotMatch(await rail.innerText(), /기기에 있는 앱|실행한 뒤/);
    assert.equal(await rail.getByRole('button', { name: '문제해결', exact: true }).evaluate(el => el === document.activeElement), true);
    console.log('ok - browser permission and extension blocks open cause-specific recovery');
  } finally { await page.close(); }
};

// Serves the dev app from a public-looking HTTPS origin, where Chrome would ask before the
// page may reach 127.0.0.1. The prompt itself is stood in for by a permissions/fetch stub.
const PUBLIC_TEST_ORIGIN = 'https://barorok.test';
const verifyPermissionPromptWaitsForUser = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  await page.route(`${PUBLIC_TEST_ORIGIN}/**`, async route => {
    const requested = new URL(route.request().url());
    const response = await route.fetch({ url: new URL(`${requested.pathname}${requested.search}`, APP_URL).toString(), timeout: PAGE_GOTO_TIMEOUT_MS });
    return route.fulfill({ response });
  });
  await page.addInitScript(() => {
    window.__loopbackPermission = 'prompt';
    window.__allowWhenAsked = false;
    window.__promptsShown = 0;
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => descriptor?.name === 'loopback-network'
      ? Promise.resolve({ state: window.__loopbackPermission })
      : query(descriptor);
    // Chrome asks on the first request to this PC while undecided; the test answers for the user.
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('http://127.0.0.1') && window.__loopbackPermission === 'prompt') {
        window.__promptsShown += 1;
        if (!window.__allowWhenAsked && window.__promptsShown === 1) {
          return new Promise((_, reject) => {
            window.__dismissPermissionPrompt = () => reject(new TypeError('Failed to fetch'));
          });
        }
        if (!window.__allowWhenAsked) return Promise.reject(new TypeError('Failed to fetch'));
        window.__loopbackPermission = 'granted';
      }
      return originalFetch(input, init);
    };
  });
  const engineRequests = [];
  const grant = { session_token: 'permission-prompt-test-session-token',
    expires_at: Math.floor(Date.now() / 1000) + 300,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  await page.route('http://127.0.0.1:17863/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    engineRequests.push(path);
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': PUBLIC_TEST_ORIGIN }, body: JSON.stringify(body) });
    if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: 'test',
      api_contract_version: 1, capabilities: grant.capabilities, auth_state: 'pairing-required',
      pairing_available: true, pairing_mode: 'browser-connection', update_required: false });
    if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'permission-prompt-challenge', expires_in_seconds: 120 });
    if (path === '/api/pair/complete' || path === '/api/pair/restore') return json(grant);
    if (path === '/api/models/status') return json({ ready: true, models: [{ key: 'stt_faster_whisper', installed: true, required: true }], errors: [] });
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/settings') return json({});
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    return json({}, 404);
  });
  try {
    const url = new URL(APP_URL);
    await page.goto(`${PUBLIC_TEST_ORIGIN}${url.pathname}${url.search}`, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    const rail = statusRowOf(page);
    const status = statusOf(page);
    // domcontentloaded returns before a cold Vite has served the app's modules through the route.
    // This origin serves no installer, so the card says so and offers a retry.
    await status.getByText('설치 파일을 불러오지 못했습니다', { exact: true }).waitFor({ timeout: PAGE_GOTO_TIMEOUT_MS });
    assert.equal(await rowState(page), 'intro', 'an undecided permission is not shown as a failure');
    assert.equal(await whisperSetupAction(page).count(), 0, 'connection permission pending is not a confirmed missing model');
    assert.doesNotMatch(await rail.innerText(), /자동/, 'the first visit does not promise an automatic connection');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(2500);
    assert.deepEqual(engineRequests, [], 'nothing reaches this PC, so Chrome has no reason to ask yet');
    assert.equal(await page.evaluate(() => window.__promptsShown), 0, 'no prompt before the user acts');

    // The user clicks, Chrome asks, and the user closes the prompt. The page cannot tell this
    // from an engine that never answered, so it keeps the install guidance and adds the hint.
    await rail.getByRole('button', { name: '다시 시도', exact: true }).click();
    await status.getByText('브라우저가 물으면 ‘허용’을 누르세요.', { exact: true }).waitFor();
    assert.equal(await rowState(page), 'checking');
    await page.waitForFunction(() => typeof window.__dismissPermissionPrompt === 'function');
    // Reading and closing the prompt takes longer than a stopped engine's refusal.
    await sleep(2700);
    await page.evaluate(() => window.__dismissPermissionPrompt());
    await page.waitForFunction(() => document.querySelector('.writer-action-row')?.dataset.state === 'unreachable');
    await status.getByText(/브라우저가 물으면 ‘허용’/).waitFor();
    assert.equal(await page.evaluate(() => window.__promptsShown), 1);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(1500);
    assert.equal(await page.evaluate(() => window.__promptsShown), 1, 'a background re-check does not raise the prompt again');
    assert.deepEqual(engineRequests, []);

    // The user clicks again and allows this time.
    await page.evaluate(() => { window.__allowWhenAsked = true; });
    await rail.getByRole('button', { name: '연결하기', exact: true }).click();
    assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0);
    await expectQuietReady(page);
    assert.equal(await page.evaluate(() => window.__promptsShown), 2);
    assert.equal(engineRequests[0], '/api/probe', 'the first request to this PC is the user\'s own check');
    assert.ok(engineRequests.includes('/api/pair/start'));
    console.log('ok - an undecided browser permission waits for the button and explains the prompt');
  } finally {
    // A proxied module still in route.fetch would otherwise fail the run with TargetClosedError and hide the real error.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.close();
  }
};

// One button: it connects a running engine, otherwise downloads the installer. Chrome asks at that press,
// even when no engine runs (measured on Chrome 159). Once allowed, the page connects by itself; until then
// only a press may ask again, because repeated prompts would get the site blocked.
const verifyInstallConnectsAutomatically = async (browser, closePrompt, alreadyRunning = false) => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(20000);
  const version = '0.1.22-beta-20261215';
  const downloadPath = `/downloads/Barorok-Local-Engine-Setup-${version}.exe`;
  await page.route(`${PUBLIC_TEST_ORIGIN}/**`, async route => {
    const requested = new URL(route.request().url());
    if (requested.pathname === '/downloads/engine-beta.json') return route.fulfill({ json: { engineVersion: version,
      origin: PUBLIC_TEST_ORIGIN, downloadPath, bytes: 442841356, signed: false, testRelease: true,
      sha256: 'dca637330e3f010d346b9d60ea426e50fb59cab304266c3ef026b776a9979f6b' } });
    if (requested.pathname.startsWith('/downloads/')) return route.abort();
    const response = await route.fetch({ url: new URL(`${requested.pathname}${requested.search}`, APP_URL).toString(), timeout: PAGE_GOTO_TIMEOUT_MS });
    return route.fulfill({ response });
  });
  await page.addInitScript(() => {
    Object.assign(window, { __permission: 'prompt', __engineRunning: false, __requests: 0, __prompts: 0, __downloads: 0, __refusalMs: 2000 });
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => descriptor?.name === 'loopback-network'
      ? Promise.resolve({ state: window.__permission }) : query(descriptor);
    document.addEventListener('click', event => {
      if (event.target instanceof HTMLAnchorElement && event.target.pathname.startsWith('/downloads/')) {
        event.preventDefault(); window.__downloads += 1;
      }
    }, true);
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input instanceof Request ? input.url : input).startsWith('http://127.0.0.1')) return originalFetch(input, init);
      window.__requests += 1;
      if (!window.__engineRunning) {
        // Chrome 159 leaves its prompt up although the request to a closed port has already failed.
        if (window.__permission === 'prompt') window.__prompts += 1;
        window.__allowPrompt = () => { window.__permission = 'granted'; };
        // Windows retries a closed port for about 2s in Edge 145; Chrome 159 fails at once.
        return new Promise((_, reject) => setTimeout(() => reject(new TypeError('Failed to fetch')), window.__refusalMs));
      }
      if (window.__permission === 'granted') return originalFetch(input, init);
      window.__prompts += 1;
      return new Promise((resolvePrompt, reject) => {
        window.__closePrompt = () => reject(new TypeError('Failed to fetch'));
        window.__allowPrompt = () => {
          window.__permission = 'granted';
          if (window.__probeReplyMs) setTimeout(() => resolvePrompt(originalFetch(input, init)), window.__probeReplyMs);
          else resolvePrompt(originalFetch(input, init));
        };
      });
    };
  });
  const grant = { session_token: 'install-auto-connect-session-token', expires_at: Math.floor(Date.now() / 1000) + 300,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  await page.route('http://127.0.0.1:17863/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': PUBLIC_TEST_ORIGIN }, body: JSON.stringify(body) });
    if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: version,
      api_contract_version: 1, capabilities: grant.capabilities, auth_state: 'pairing-required',
      pairing_available: true, pairing_mode: 'browser-connection', update_required: false });
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'install-auto-connect', expires_in_seconds: 120 });
    if (path === '/api/pair/complete' || path === '/api/pair/restore') return json(grant);
    if (path === '/api/models/status') return json({ ready: true, models: [{ key: 'stt_faster_whisper', installed: true, required: true }], errors: [] });
    if (path === '/api/settings') return json({});
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    return json({}, 404);
  });
  const recheck = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  try {
    const url = new URL(APP_URL);
    await page.goto(`${PUBLIC_TEST_ORIGIN}${url.pathname}${url.search}`, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    const rail = statusRowOf(page);
    await rail.getByRole('button', { name: '연결 프로그램 받기', exact: true }).waitFor({ timeout: PAGE_GOTO_TIMEOUT_MS });
    assert.deepEqual((await rail.getByRole('button').allTextContents()).map(text => text.trim()), ['연결 프로그램 받기', '이미 설치했다면 실행']);
    await rail.getByText(/^처음 한 번만 설치합니다\./).waitFor();
    const assertSetupCard = async () => {
      const card = await page.evaluate(() => {
        const connection = document.querySelector('.writer-connection');
        const files = document.querySelector('.writer-file-panel .file-drop-zone');
        return { height: connection.offsetHeight, files: files.offsetHeight,
          beside: connection.getBoundingClientRect().left >= files.getBoundingClientRect().right,
          background: getComputedStyle(connection).backgroundColor };
      });
      assert.equal(card.background, 'rgb(255, 255, 255)', 'the setup card is white like the file area');
      if (card.beside) assert.ok(Math.abs(card.height - card.files) <= 1, `the setup card keeps the file area height: ${JSON.stringify(card)}`);
    };
    await assertSetupCard();
    await recheck();
    await sleep(500);
    assert.equal(await page.evaluate(() => window.__requests), 0, 'nothing reaches this PC before the installer is requested');
    if (alreadyRunning) await page.evaluate(() => { window.__engineRunning = true; });
    await rail.getByRole('button', { name: '연결 프로그램 받기', exact: true }).click();
    if (alreadyRunning) {
      await rail.getByText('브라우저가 물으면 ‘허용’을 누르세요.', { exact: true }).waitFor();
      await rail.getByRole('button', { name: '연결 확인 중', exact: true }).click({ force: true });
    } else {
      await rail.getByText('받은 파일을 실행하세요', { exact: true }).waitFor();
      await rail.getByText('브라우저가 물으면 ‘허용’을 누르세요.', { exact: true }).waitFor();
      await assertSetupCard();
      assert.equal(await page.evaluate(() => window.__downloads), 1);
      assert.deepEqual((await rail.getByRole('button').allTextContents()).map(text => text.trim()), ['설치가 안 되나요?'], 'running the file is the only step now');
      if (!closePrompt) await page.evaluate(() => window.__allowPrompt());
    }
    assert.equal(await page.getByRole('dialog').count(), 0);
    const reloaded = !alreadyRunning && !closePrompt;
    if (reloaded) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
      await rail.getByText('설치가 끝났나요?', { exact: true }).waitFor({ timeout: PAGE_GOTO_TIMEOUT_MS });
      await rail.getByRole('button', { name: '연결하기', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.__prompts), 0, 'a reload does not ask by itself');
      await page.evaluate(() => { window.__permission = 'granted'; });
    }
    if (!alreadyRunning) {
      await recheck();
      await sleep(2200);
      assert.equal(await page.evaluate(() => window.__prompts), reloaded ? 0 : 1, 'waiting for the engine does not ask again');
      await page.evaluate(() => { window.__engineRunning = true; });
      // Without focus the 10s check has to find the engine by itself.
      if (closePrompt) await recheck();
    }
    if (alreadyRunning) await page.waitForFunction(() => window.__prompts === 1);
    if (closePrompt) {
      if (alreadyRunning) {
        await sleep(2700);
        await page.evaluate(() => window.__closePrompt());
      }
      const connectButton = rail.getByRole('button', { name: '연결하기', exact: true });
      let allow = alreadyRunning ? rail.getByRole('button', { name: '연결하기', exact: true }) : connectButton;
      if (!alreadyRunning) {
        assert.equal(await allow.count(), 0, 'connecting is not offered before the user has been to the installer');
        const visit = milliseconds => page.evaluate(async wait => {
          window.dispatchEvent(new Event('blur'));
          await new Promise(done => setTimeout(done, wait));
          window.dispatchEvent(new Event('focus'));
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
          return [...document.querySelectorAll('.writer-action-row button')].filter(button => button.checkVisibility()).map(button => button.innerText.trim());
        }, milliseconds);
        await visit(300);
        await sleep(200);
        assert.equal(await allow.count(), 0, 'closing the prompt itself is not a visit to the installer');
        assert.deepEqual(await visit(3100), ['설치가 안 되나요?'], 'the card does not change under the click that brings the window back');
        const help = rail.getByRole('button', { name: '설치가 안 되나요?', exact: true });
        await help.click();
        await sleep(700);
        assert.equal(await allow.count(), 0, 'the card waits while the help is open');
        await page.keyboard.press('Escape');
      }
      await allow.waitFor();
      assert.match(await allow.getAttribute('class'), /btn-primary/, 'allowing is now the next step');
      await rail.getByRole('button', { name: alreadyRunning ? '연결 프로그램 받기' : '설치가 안 되나요?', exact: true }).waitFor();
      await recheck();
      await sleep(500);
      assert.equal(await page.evaluate(() => window.__prompts), 1, 'a closed prompt is not raised again by itself');
      if (alreadyRunning) {
        // Taking the file anyway and reloading must not raise the closed prompt by itself.
        await rail.getByRole('button', { name: '연결 프로그램 받기', exact: true }).click();
        await page.waitForFunction(() => window.__downloads === 1);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
        await page.evaluate(() => { window.__engineRunning = true; });
        allow = connectButton;
        await allow.waitFor({ timeout: PAGE_GOTO_TIMEOUT_MS });
        await recheck();
        await sleep(500);
        assert.equal(await page.evaluate(() => window.__prompts), 0, 'a reload does not raise a closed prompt again');
      }
      const promptsBefore = await page.evaluate(() => window.__prompts);
      await allow.click();
      await page.waitForFunction(before => window.__prompts === before + 1, promptsBefore);
      if (!alreadyRunning) {
        // The engine runs by now: closing the prompt again is about allowing, not about installing.
        await sleep(2700);
        await page.evaluate(() => window.__closePrompt());
        await rail.getByText('연결을 허용해 주세요', { exact: true }).waitFor();
        await page.setViewportSize({ width: 860, height: 390 });
        await rail.getByRole('button', { name: '설치가 안 되나요?', exact: true }).click();
        const installationHelp = rail.getByRole('dialog', { name: '설치 도움말' });
        await installationHelp.getByText('파일은 브라우저 다운로드 목록에 있습니다.', { exact: true }).waitFor();
        await installationHelp.evaluate(el => {
          el.scrollTop = el.scrollHeight;
          el.dispatchEvent(new Event('scroll'));
        });
        assert.equal(await installationHelp.isVisible(), true, 'scrolling inside the short-window help keeps it open');
        const downloadsBeforeRetry = await page.evaluate(() => window.__downloads);
        await installationHelp.getByRole('button', { name: '다시 받기', exact: true }).click();
        await installationHelp.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => window.__downloads), downloadsBeforeRetry + 1, 'the closed-prompt help still requests the installer on an explicit retry');
        await page.setViewportSize({ width: 1280, height: 900 });
        await allow.click();
        await page.waitForFunction(before => window.__prompts === before + 2, promptsBefore);
        await rail.getByText('허용을 기다리고 있습니다', { exact: true }).waitFor({ timeout: 15_000 });
      }
    } else if (alreadyRunning) {
      // The prompt can stay open for a while; further checks must not stack another one.
      await recheck();
      await sleep(500);
      assert.equal(await page.evaluate(() => window.__prompts), 1);
    }
    if (alreadyRunning && !closePrompt) {
      await page.evaluate(() => { window.__probeReplyMs = 11_000; window.__allowPrompt(); });
      await rail.getByText('연결을 확인하고 있습니다.', { exact: true }).waitFor();
      await sleep(10_000);
      assert.equal(await rail.getByRole('button', { name: '설치 파일 받기', exact: true }).count(), 0, 'the answered prompt cannot offer a download during a slow engine response');
      assert.equal(await rail.getByText('허용을 기다리고 있습니다', { exact: true }).count(), 0);
    } else if (closePrompt || alreadyRunning) await page.evaluate(() => window.__allowPrompt());
    await expectQuietReady(page);
    assert.equal(await page.evaluate(() => window.__downloads), alreadyRunning || reloaded ? 0 : closePrompt ? 2 : 1, 'only explicit installation requests download the file');
    assert.equal(await page.evaluate(() => localStorage.getItem('localEngineInstallRequest')), null, 'a connected engine ends the installation');
    if (!reloaded) assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY', 'connecting by itself keeps the keyboard position');
    console.log(`ok - first install: engine ${alreadyRunning ? 'already running' : 'installed after the download'}, prompt ${closePrompt ? 'closed, then allowed' : 'allowed'}`);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.close();
  }
};

// The connection program is a Windows build: elsewhere the page says so and offers nothing to download.
const verifyOtherDevice = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
    Object.defineProperty(navigator, 'userAgentData', { get: () => undefined });
  });
  await page.route('**/downloads/engine-beta.json', route => route.fulfill({ json: { engineVersion: '0.1.22-beta-20261215',
    origin: new URL(APP_URL).origin, downloadPath: '/downloads/Barorok-Local-Engine-Setup-0.1.22-beta-20261215.exe', bytes: 442841356,
    signed: false, testRelease: true, sha256: 'dca637330e3f010d346b9d60ea426e50fb59cab304266c3ef026b776a9979f6b' } }));
  await page.route('**/api/**', route => route.abort('connectionrefused'));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    const rail = statusRowOf(page);
    await rail.getByText('Windows PC에서 이용해 주세요', { exact: true }).waitFor({ timeout: PAGE_GOTO_TIMEOUT_MS });
    await sleep(2500);
    assert.equal(await rowState(page), 'unsupported-platform');
    assert.equal(await rail.getByRole('button').count(), 0);
    console.log('ok - a Mac gets guidance instead of a Windows installer');
  } finally { await page.close(); }
};

const verifyOnDemandLaunch = async browser => {
  const context = await newTestContext(browser, { viewport: { width: 1280, height: 900 }, acceptDownloads: false });
  await context.grantPermissions(['local-network-access'], { origin: new URL(APP_URL).origin });
  await context.addInitScript(() => {
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => ['local-network-access', 'loopback-network'].includes(descriptor.name)
      ? Promise.resolve({ state: 'granted' }) : query(descriptor);
  });
  const version = '0.1.25-beta-20261224';
  const origin = new URL(APP_URL).origin;
  const grant = { session_token: 'on-demand-launch-session-token-long-enough', expires_at: Math.floor(Date.now() / 1000) + 24 * 3600,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  let engineRunning = false;
  let allowLaunch = false;
  let launches = 0;
  let presence = 0;
  const presenceReports = [];
  let restored = 0;
  let downloaded = 0;
  let rejectPresenceOnce = false;
  let browserToken;
  const screenshots = process.env.LOCAL_PROCESSING_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.clock.install();
  const capture = async name => {
    if (screenshots) await page.screenshot({ path: join(screenshots, `${name}.png`), animations: 'disabled' });
  };
  await page.exposeFunction('simulateEngineLaunch', () => {
    launches++;
    if (allowLaunch) setTimeout(() => { engineRunning = true; }, 2000);
  });
  await context.route('**/downloads/**', route => {
    if (new URL(route.request().url()).pathname === '/downloads/engine-beta.json') return route.fulfill({ json: {
      engineVersion: version, origin, downloadPath: `/downloads/Barorok-Local-Engine-Setup-${version}.exe`, bytes: 500000000, sha256: 'a'.repeat(64),
    } });
    downloaded++;
    return route.abort();
  });
  await context.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (!engineRunning) return route.abort('connectionrefused');
    if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: version,
      api_contract_version: 1, capabilities: grant.capabilities, auth_state: 'pairing-required', pairing_available: true,
      pairing_mode: 'browser-connection', update_required: false });
    if (path === '/api/pair/start') {
      browserToken = route.request().postDataJSON().browser_token;
      return json({ mode: 'browser-connection', pairing_id: 'on-demand-launch-challenge', expires_in_seconds: 120 });
    }
    if (path === '/api/pair/complete') return json(grant);
    if (path === '/api/pair/restore') {
      assert.equal(route.request().postDataJSON().browser_token, browserToken);
      restored++;
      return json(grant);
    }
    if (path === '/api/session/presence') {
      assert.equal(route.request().method(), 'POST');
      assert.equal(route.request().headers().authorization, `Bearer ${grant.session_token}`);
      const report = route.request().postDataJSON();
      assert.match(report.tab_id, /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(typeof report.visible, 'boolean');
      assert.equal(typeof report.playing, 'boolean');
      assert.ok(Number.isFinite(report.idle_seconds) && report.idle_seconds >= 0 && report.idle_seconds <= 3600);
      presenceReports.push(report);
      if (rejectPresenceOnce) {
        rejectPresenceOnce = false;
        return json({}, 401);
      }
      presence++;
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/session/renew') return json({}, 401);
    if (path === '/api/models/status') return json({ ready: true, models: [{ key: 'stt_faster_whisper', label: 'faster-whisper', required: true, installed: true, downloadable: true }], errors: [] });
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/settings') return json({});
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    return json({}, 404);
  });
  try {
    const rail = statusRowOf(page);
    const load = () => page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await load();
    await expectNoFirstVisitDialog(page);
    await rail.getByRole('button', { name: '연결 프로그램 받기', exact: true }).waitFor();
    const alreadyInstalled = rail.getByRole('button', { name: '이미 설치했다면 실행', exact: true });
    await alreadyInstalled.waitFor();
    assert.equal(launches, 0, 'a first-time browser never starts an unknown program automatically');
    const menuLook = name => page.getByRole('button', { name, exact: true }).evaluate(el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
    assert.deepEqual(await menuLook('새 회의록'), await menuLook('폴더 만들기'), '새 회의록 looks like the other menu rows');
    await capture('02-first-visit-install');
    allowLaunch = true;
    await alreadyInstalled.click();
    await rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor();
    await capture('03-manual-launch');
    await expectQuietReady(page, 30000);
    await waitUntil(() => presence > 0, 'authenticated visible tab sends presence');
    await capture('04-connected');
    assert.equal(launches, 1);
    const firstTab = presenceReports.at(-1).tab_id;
    assert.equal(presenceReports.at(-1).visible, true);
    // A visible tab's periodic report does not reset actual inactivity.
    const beforeIdle = presenceReports.length;
    await page.clock.fastForward(59 * 60_000);
    await waitUntil(() => presenceReports.length > beforeIdle && presenceReports.at(-1).idle_seconds >= 59 * 60 - 2,
      'visible heartbeat reports 59 minutes without user input');
    await capture('04a-visible-idle-59m');
    await page.getByLabel('회의 제목', { exact: true }).click();
    await page.clock.fastForward(30_000);
    await waitUntil(() => presenceReports.at(-1).idle_seconds <= 31, 'actual user input resets visible inactivity');
    // An explicit hidden transition reports the state once. Media playback keeps the engine alive.
    const beforeHidden = presenceReports.length;
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitUntil(() => presenceReports.length > beforeHidden && !presenceReports.at(-1).visible && !presenceReports.at(-1).playing,
      'tab switch reports hidden inactivity');
    const afterHidden = presenceReports.length;
    await page.clock.fastForward(9 * 60_000);
    await sleep(300);
    assert.equal(presenceReports.length, afterHidden, 'passive hidden timers do not prolong the ten-minute limit');
    await page.evaluate(() => {
      const media = document.createElement('audio');
      media.id = 'presence-audio-fixture';
      Object.defineProperty(media, 'paused', { get: () => false });
      document.body.append(media);
      media.dispatchEvent(new Event('play'));
    });
    await waitUntil(() => presenceReports.length > afterHidden && presenceReports.at(-1).playing && !presenceReports.at(-1).visible,
      'hidden tab with active recording playback sends protected presence');
    await page.evaluate(() => {
      document.querySelector('#presence-audio-fixture').remove();
      delete document.visibilityState;
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitUntil(() => presenceReports.at(-1).visible && !presenceReports.at(-1).playing, 'returning to the tab reports visible state');
    const otherPage = await context.newPage();
    try {
      await otherPage.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
      await expectQuietReady(otherPage, 30000);
      await waitUntil(() => presenceReports.some(report => report.tab_id !== firstTab && report.visible), 'second tab reports independently');
    } finally {
      await otherPage.close();
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectQuietReady(page, 30000);
    assert.equal(launches, 1, 'a running engine is not started again');
    engineRunning = false;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor();
    await capture('05-automatic-launch');
    await expectQuietReady(page, 30000);
    assert.equal(launches, 2, 'returning browser starts a stopped engine only once');
    engineRunning = false;
    allowLaunch = false;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor();
    const retry = rail.getByRole('button', { name: '연결 프로그램 실행', exact: true });
    await retry.waitFor({ timeout: 30000 });
    await rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor({ state: 'hidden' });
    await capture('06-launch-blocked-or-uninstalled');
    assert.equal(launches, 3);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(1000);
    assert.equal(launches, 3, 'failed launch is not retried on focus');
    await page.setViewportSize({ width: 860, height: 720 });
    await retry.scrollIntoViewIfNeeded();
    await capture('07-narrow-recovery');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    await page.setViewportSize({ width: 1280, height: 900 });
    allowLaunch = true;
    await retry.click();
    await expectQuietReady(page, 30000);
    assert.equal(launches, 4);
    // The user returns after simulated hidden idle termination. This is still the original tab.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitUntil(() => !presenceReports.at(-1).visible && !presenceReports.at(-1).playing, 'idle tab has gone hidden');
    await page.clock.fastForward(10 * 60_000);
    engineRunning = false;
    rejectPresenceOnce = true;
    const priorRestores = restored;
    await page.evaluate(() => {
      delete document.visibilityState;
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor({ timeout: 30000 });
    await capture('08-return-after-idle');
    await expectQuietReady(page, 30000);
    assert.equal(launches, 5);
    await waitUntil(() => restored > priorRestores, 'stale session is restored after on-demand restart');
    await capture('09-reconnected-after-idle');
    // The visible 60-minute cutoff likewise cannot relaunch from a passive heartbeat.
    engineRunning = false;
    await page.clock.fastForward(60 * 60_000);
    await retry.waitFor({ timeout: 30000 });
    assert.equal(launches, 5, 'passive polling does not restart a fully idle engine');
    await page.getByRole('button', { name: '새 회의록', exact: true }).click();
    await rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor({ timeout: 30000 });
    await expectQuietReady(page, 30000);
    assert.equal(launches, 6, 'ordinary user button after visible inactivity restarts once');
    await capture('10-return-after-visible-idle');
    assert.equal(downloaded, 0, 'no installer or model downloads in any launch path');
    console.log('ok - first visit, manual/automatic launch, denied launch/retry, 59m visible inactivity, interaction, 9/10m hidden, playback, two tabs, 60m visible recovery, narrow viewport');
  } finally {
    await context.close();
  }
};

// Pressing 실행 while the browser has not decided yet, without an installed program, or on a PC where it starts slowly.
const verifyLaunchRecovery = async browser => {
  const version = '0.1.26-beta-20261224';
  const grant = { session_token: 'launch-recovery-session-token-long-enough', expires_at: Math.floor(Date.now() / 1000) + 24 * 3600,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  const screenshots = process.env.LOCAL_PROCESSING_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const open = async ({ permission, running, installerAvailable = true, incompatible = false }) => {
    const context = await newTestContext(browser, { viewport: { width: 1280, height: 900 }, acceptDownloads: false });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    await page.clock.install();
    let launches = 0;
    await page.exposeFunction('simulateEngineLaunch', () => { launches += 1; });
    await page.route(`${PUBLIC_TEST_ORIGIN}/**`, async route => {
      const requested = new URL(route.request().url());
      if (requested.pathname === '/downloads/engine-beta.json' && !installerAvailable) return route.fulfill({ status: 404, body: '' });
      if (requested.pathname === '/downloads/engine-beta.json') return route.fulfill({ json: { engineVersion: version,
        origin: PUBLIC_TEST_ORIGIN, downloadPath: `/downloads/Barorok-Local-Engine-Setup-${version}.exe`, bytes: 500000000, sha256: 'a'.repeat(64) } });
      if (requested.pathname.startsWith('/downloads/')) return route.abort();
      const response = await route.fetch({ url: new URL(`${requested.pathname}${requested.search}`, APP_URL).toString(), timeout: PAGE_GOTO_TIMEOUT_MS });
      return route.fulfill({ response });
    });
    await page.addInitScript(state => {
      Object.assign(window, { __permission: state.permission, __running: state.running, __prompts: 0 });
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = descriptor => ['loopback-network', 'local-network-access'].includes(descriptor?.name)
        ? Promise.resolve({ state: window.__permission }) : query(descriptor);
      const originalFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (!String(input instanceof Request ? input.url : input).startsWith('http://127.0.0.1')) return originalFetch(input, init);
        if (window.__permission === 'prompt') window.__prompts += 1;
        // Chrome refuses a closed port at once although its question stays up.
        if (!window.__running) return Promise.reject(new TypeError('Failed to fetch'));
        if (window.__permission === 'granted') return originalFetch(input, init);
        return new Promise((_, reject) => { window.__closePrompt = () => reject(new TypeError('Failed to fetch')); });
      };
    }, { permission, running });
    await page.route('http://127.0.0.1:17863/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': PUBLIC_TEST_ORIGIN, 'Access-Control-Allow-Headers': '*' }, body: JSON.stringify(body) });
      if (route.request().method() === 'OPTIONS') return json({});
      if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: incompatible ? '0.1.9-beta-20261020' : version,
        api_contract_version: incompatible ? 999 : 1, capabilities: grant.capabilities, auth_state: 'pairing-required',
        pairing_available: true, pairing_mode: 'browser-connection', update_required: false });
      if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'launch-recovery', expires_in_seconds: 120 });
      if (path === '/api/pair/complete' || path === '/api/pair/restore') return json(grant);
      if (path === '/api/session/presence') return json({});
      if (path === '/api/health') return json({ ok: true });
      if (path === '/api/models/status') return json({ ready: true, models: [{ key: 'stt_faster_whisper', installed: true, required: true }], errors: [] });
      if (path === '/api/settings') return json({});
      if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
      return json({}, 404);
    });
    const url = new URL(APP_URL);
    await page.goto(`${PUBLIC_TEST_ORIGIN}${url.pathname}${url.search}`, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    const rail = statusRowOf(page);
    return { context, page, rail, launches: () => launches,
      buttons: async () => (await rail.getByRole('button').allTextContents()).map(text => text.trim()),
      capture: async name => { if (screenshots) await page.screenshot({ path: join(screenshots, `${name}.png`), animations: 'disabled' }); } };
  };
  const allowHint = '브라우저가 물으면 ‘열기’와 ‘허용’을 누르세요.';

  // The engine runs and the browser's question stays open longer than the launch wait.
  const waiting = await open({ permission: 'prompt', running: true });
  try {
    await waiting.rail.getByRole('button', { name: '이미 설치했다면 실행', exact: true }).click({ timeout: PAGE_GOTO_TIMEOUT_MS });
    await waiting.page.waitForFunction(() => typeof window.__closePrompt === 'function');
    await waiting.page.clock.fastForward(20_000);
    await waiting.rail.getByText('허용을 기다리고 있습니다', { exact: true }).waitFor();
    await sleep(1500);
    assert.deepEqual(await waiting.buttons(), [], 'an open question is not replaced by another launch');
    await waiting.capture('1-question-open');
    await waiting.page.evaluate(() => window.__closePrompt());
    await waiting.rail.getByRole('button', { name: '연결하기', exact: true }).waitFor();
    await waiting.capture('2-question-closed');
    assert.deepEqual(await waiting.buttons(), ['연결하기', '연결 프로그램 받기'], 'a running engine needs no launch button');
    assert.equal(waiting.launches(), 1);
    assert.equal(await waiting.page.evaluate(() => window.__prompts), 1);
  } finally { await waiting.context.close(); }

  // Nothing is installed: the launch cannot work, and the installer leads to running the received file.
  const missing = await open({ permission: 'prompt', running: false });
  try {
    await missing.rail.getByRole('button', { name: '이미 설치했다면 실행', exact: true }).click({ timeout: PAGE_GOTO_TIMEOUT_MS });
    await missing.rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor();
    await missing.rail.getByText(allowHint, { exact: true }).waitFor();
    await missing.capture('3-launching');
    await missing.page.clock.fastForward(16_000);
    await missing.rail.getByText('연결되지 않았습니다', { exact: true }).waitFor();
    await missing.rail.getByText('설치하지 않았다면 먼저 받으세요.', { exact: true }).waitFor();
    await missing.capture('4-launch-failed');
    await missing.rail.getByRole('button', { name: '연결 프로그램 받기', exact: true }).click();
    await missing.rail.getByText('받은 파일을 실행하세요', { exact: true }).waitFor();
    assert.deepEqual(await missing.buttons(), ['설치가 안 되나요?'], 'running the received file is the only step');
    await missing.capture('5-installer-received');
    await missing.rail.getByRole('button', { name: '설치가 안 되나요?', exact: true }).click();
    const help = missing.page.getByRole('dialog', { name: '설치 도움말', exact: true });
    await help.getByRole('button', { name: '다시 받기', exact: true }).waitFor();
    await missing.capture('6-install-help');
    await help.getByRole('button', { name: '설치했다면 실행', exact: true }).click();
    await missing.rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor();
    assert.equal(missing.launches(), 2);
  } finally { await missing.context.close(); }

  // A connected tab whose engine stopped and comes back only after the launch wait.
  const slow = await open({ permission: 'granted', running: true });
  try {
    await expectQuietReady(slow.page, PAGE_GOTO_TIMEOUT_MS);
    await slow.page.evaluate(() => { window.__running = false; });
    await slow.page.clock.fastForward(61 * 60_000);
    await slow.rail.getByRole('button', { name: '연결 프로그램 실행', exact: true }).click();
    await slow.rail.getByText('연결 프로그램 실행 중', { exact: true }).waitFor();
    await slow.page.clock.fastForward(16_000);
    await slow.rail.getByRole('button', { name: '연결 프로그램 실행', exact: true }).waitFor();
    const launched = slow.launches();
    await slow.page.evaluate(() => { window.__running = true; });
    await slow.page.clock.fastForward(11_000);
    await expectQuietReady(slow.page, 20000);
    assert.equal(slow.launches(), launched, 'waiting for a slow engine does not open the program again');
    // The program may be gone from this PC: the same row also leads to the installer.
    await slow.page.evaluate(() => { window.__running = false; });
    await slow.page.clock.fastForward(61 * 60_000);
    await slow.rail.getByRole('button', { name: '연결 프로그램 실행', exact: true }).waitFor();
    await slow.rail.getByRole('button', { name: '다시 받기', exact: true }).click();
    const guide = slow.page.getByRole('dialog', { name: '연결 프로그램 설치', exact: true });
    await guide.getByRole('button', { name: '설치 안내 닫기', exact: true }).click();
    await guide.waitFor({ state: 'hidden' });
  } finally { await slow.context.close(); }
  // Without an installer a returning user can still launch through Settings. The context intercepts the URI.
  const recovery = await open({ permission: 'granted', running: true, installerAvailable: false });
  try {
    await expectQuietReady(recovery.page, PAGE_GOTO_TIMEOUT_MS);
    await recovery.page.evaluate(() => { window.__running = false; });
    await recovery.page.clock.fastForward(61 * 60_000);
    await recovery.rail.getByRole('button', { name: '연결 문제 해결', exact: true }).click();
    const settings = recovery.page.getByRole('dialog', { name: '설정', exact: true });
    const launch = settings.getByRole('button', { name: '연결 프로그램 실행', exact: true });
    await launch.waitFor();
    assert.equal(recovery.launches(), 0, 'opening recovery alone never launches the program');
    await launch.click();
    await waitUntil(() => recovery.launches() === 1, 'Settings requests the intercepted protocol once');
    await recovery.page.evaluate(() => { window.__running = true; });
    await recovery.page.clock.fastForward(11_000);
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await expectQuietReady(recovery.page, 20000);
    assert.equal(recovery.launches(), 1, 'returning to the writer does not launch twice');
  } finally { await recovery.context.close(); }
  const outdated = await open({ permission: 'granted', running: true, incompatible: true });
  try {
    await outdated.page.evaluate(() => {
      window.__installerClicks = [];
      document.addEventListener('click', event => {
        if (event.target instanceof HTMLAnchorElement && event.target.hasAttribute('download')) {
          event.preventDefault();
          window.__installerClicks.push(event.target.href);
        }
      }, true);
    });
    const installerClicks = () => outdated.page.evaluate(() => window.__installerClicks);
    await outdated.rail.getByRole('button', { name: '문제해결', exact: true }).click({ timeout: PAGE_GOTO_TIMEOUT_MS });
    const settings = outdated.page.getByRole('dialog', { name: '설정', exact: true });
    const showUpdate = settings.getByRole('button', { name: '업데이트 안내', exact: true });
    const guide = outdated.page.getByRole('dialog', { name: `${LOCAL_ENGINE_NAME} 업데이트`, exact: true });
    const receive = guide.getByRole('button', { name: '설치 파일 받기', exact: true });
    const consent = guide.getByRole('checkbox');
    await showUpdate.click();
    await guide.getByText('새 분석을 시작하려면 업데이트가 필요합니다.', { exact: true }).waitFor();
    await consent.check();
    await waitUntil(() => receive.isEnabled(), 'manual confirmation enables the update');
    await guide.getByRole('button', { name: '업데이트 안내 닫기', exact: true }).click();
    await showUpdate.and(outdated.page.locator(':focus')).waitFor();
    await showUpdate.click();
    await consent.waitFor();
    assert.equal(await consent.isChecked(), false, 'a new guide does not inherit earlier confirmation');
    assert.equal(await receive.isDisabled(), true);
    assert.deepEqual(await installerClicks(), [], 'opening, confirming and closing do not download');
    await consent.check();
    await receive.click();
    const expectedInstaller = `${PUBLIC_TEST_ORIGIN}/downloads/Barorok-Local-Engine-Setup-${version}.exe`;
    const retry = guide.getByRole('button', { name: '다시 받기', exact: true });
    await retry.waitFor();
    assert.deepEqual(await installerClicks(), [expectedInstaller]);
    await retry.click();
    await waitUntil(async () => (await installerClicks()).length === 2, 'retry requests another installer');
    assert.deepEqual(await installerClicks(), [expectedInstaller, expectedInstaller]);
    await outdated.page.keyboard.press('Escape');
    await guide.waitFor({ state: 'hidden' });
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await outdated.rail.getByRole('button', { name: '문제해결', exact: true }).waitFor();
    assert.equal(outdated.launches(), 0);
  } finally { await outdated.context.close(); }
  console.log('ok - Settings launches once and the nested update guide resets consent when reopened');
  console.log('ok - an open question keeps the launch waiting, a received installer comes first, and a slow engine connects by itself');
};

const verifyAutomaticEngineConnection = async browser => {
  const page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  let starts = 0;
  let restores = 0;
  let browserToken;
  let engineStopped = false;
  const grant = { session_token: 'automatic-connection-test-session-token',
    expires_at: Math.floor(Date.now() / 1000) + 300,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (engineStopped) return route.abort('connectionrefused');
    if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: 'test',
      api_contract_version: 1, capabilities: grant.capabilities, auth_state: 'pairing-required',
      pairing_available: true, pairing_mode: 'browser-connection', update_required: false });
    if (path === '/api/pair/start') {
      starts += 1;
      const payload = route.request().postDataJSON();
      assert.equal(payload.mode, 'browser-connection');
      browserToken = payload.browser_token;
      return json({ mode: 'browser-connection', pairing_id: 'automatic-connection-challenge', expires_in_seconds: 120 });
    }
    if (path === '/api/pair/complete') return json(grant);
    if (path === '/api/pair/restore') {
      restores += 1;
      assert.equal(route.request().postDataJSON().browser_token, browserToken);
      return json(grant);
    }
    if (path === '/api/models/status') return route.request().headers().authorization === `Bearer ${grant.session_token}`
      ? json({ ready: true, models: [{ key: 'stt_faster_whisper', label: 'faster-whisper', required: true, installed: true, downloadable: true }], errors: [] })
      : json({}, 401);
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/settings') return json({});
    if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
    return json({}, 404);
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await expectNoFirstVisitDialog(page);
    await expectQuietReady(page);
    const picker = page.locator('#meeting-file-drop');
    await picker.waitFor();
    assert.equal(await whisperSetupAction(page).count(), 0, 'a confirmed installed model needs no setup action on the first visit');
    assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0);
    await assertWebWriterFirstScreen(page);
    await captureWhisperFirstVisit(page, picker, 'installed');
    assert.equal(starts, 1);
    assert.equal(await page.getByLabel('연결 코드', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('dialog', { name: '이 브라우저 연결' }).count(), 0);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await expectQuietReady(page);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY', 'a connection the page made itself does not move focus');
    assert.equal(starts, 1, 'reload restores the same browser instead of creating another connection');
    assert.ok(restores > 0);
    const previousRestores = restores;
    // A stopped engine and a pending browser permission have different recovery paths.
    await page.context().grantPermissions(['local-network-access'], { origin: new URL(APP_URL).origin });
    engineStopped = true;
    await page.reload({ waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    const returning = statusRowOf(page);
    await returning.getByText(/시작 메뉴/).waitFor({ timeout: 30000 }).catch(async error => {
      throw new Error(`Expected restart guidance, got: ${await returning.innerText()}`, { cause: error });
    });
    assert.equal(await returning.getByRole('button', { name: '연결 프로그램 설치' }).count(), 0);
    engineStopped = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectQuietReady(page);
    assert.ok(restores > previousRestores, 'restarting the engine restores the saved browser');
    assert.equal(starts, 1, 'restarting does not create another approval');
    await page.setInputFiles('#meeting-file-input', { name: 'first-visit.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('installed model fixture') });
    const start = statusRowOf(page).getByRole('button', { name: '분석 시작', exact: true });
    await start.waitFor();
    assert.equal(await isAriaDisabled(start), false);
    console.log('ok - a fresh visit with installed Whisper connects automatically and can start after file selection');
  } finally { await page.close(); }
};

// Connected and ready: the form's own blocks take the status row in order (design.md 동작 줄 v2 ③) —
// required fields, file length, another analysis, the same file running, and the resume states.
const verifyInputStage = async browser => {
  const context = await newTestContext(browser, { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  page.setDefaultTimeout(15000);
  const fixtureDir = await mkdtemp(join(tmpdir(), 'lmo-input-stage-'));
  const samePath = join(fixtureDir, 'same-file.mp4');
  await writeFile(samePath, Buffer.alloc(32, 7));
  const sameFile = { name: 'same-file.mp4', size: 32, lastModified: Math.trunc((await stat(samePath)).mtimeMs) };
  const okFile = { name: 'ok.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('input stage fixture') };
  const jobId = 'input-stage-job';
  const errors = [];
  const analyzeRequests = [];
  let statusRequests = 0;
  let remoteDraft = { job_id: jobId, status: 'active', stage: 'transcribing', resume_supported: true, completed_chunk_count: 1 };
  let holdStatuses = null;
  let failStatuses = false;
  page.on('pageerror', error => errors.push(error.message));
  appDialogs.on(dialog => dialog.accept());
  await page.addInitScript(() => {
    // Only over.wav reports a length past the 2-hour limit; other files keep the browser's own metadata.
    const names = new Map();
    const createObjectUrl = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = createObjectUrl(blob);
      names.set(url, blob.name);
      return url;
    };
    const createElement = document.createElement.bind(document);
    document.createElement = (tag, options) => {
      const element = createElement(tag, options);
      if (tag === 'audio' || tag === 'video') {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
        Object.defineProperty(element, 'src', {
          set(url) {
            if (names.get(url) !== 'over.wav') return descriptor.set.call(element, url);
            Object.defineProperty(element, 'duration', { configurable: true, value: 7200.001 });
            queueMicrotask(() => element.dispatchEvent(new Event('loadedmetadata')));
          },
          get() { return descriptor.get.call(element); },
        });
      }
      return element;
    };
  });
  const grant = { session_token: 'input-stage-test-session-token',
    expires_at: Math.floor(Date.now() / 1000) + 300,
    capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: 'test',
      api_contract_version: 1, capabilities: grant.capabilities, auth_state: 'pairing-required',
      pairing_available: true, pairing_mode: 'browser-connection', update_required: false });
    if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'input-stage-challenge', expires_in_seconds: 120 });
    if (path === '/api/pair/complete' || path === '/api/pair/restore') return json(grant);
    if (path === '/api/models/status') return json({ ready: true, models: [{ key: 'stt_faster_whisper', installed: true, required: true }], errors: [] });
    if (path === '/api/health') return json({ ok: true });
    if (path === '/api/settings') return json({});
    if (path === '/api/analyze/draft-statuses') {
      statusRequests += 1;
      if (holdStatuses) await holdStatuses.promise;
      if (failStatuses) return json({ detail: 'draft status check failed' }, 500);
      const requested = route.request().postDataJSON()?.job_ids ?? [];
      return json({ drafts: requested.includes(jobId) ? [remoteDraft] : [] });
    }
    if (path.startsWith('/api/analyze')) {
      analyzeRequests.push(path);
      return json({ detail: 'the input step must not start an analysis' }, 500);
    }
    return json({}, 404);
  });
  const rail = statusRowOf(page);
  const status = statusOf(page);
  const start = rail.locator('.writer-start-button');
  const waitState = state => page.waitForFunction(
    expected => document.querySelector('.writer-action-row')?.dataset.state === expected, state,
  );
  const expectRow = async (state, title) => {
    await waitState(state);
    assert.equal(await status.locator('.writer-status-title').innerText(), title, `${state}: title`);
    assert.equal(await status.locator('.writer-status-message').count(), 0, `${state}: one sentence, no second line`);
    assert.equal(await rail.locator('.writer-status-help-toggle, #writer-status-help').count(), 0, `${state}: details live at the recovery destination`);
    if (state === 'required-fields') {
      assert.equal(await page.locator('#writer-form-error').textContent(), title, 'missing fields remain available to field descriptions');
      await page.locator('#writer-form-error').waitFor({ state: 'visible' });
    }
  };
  const fixButtons = () => rail.locator('.writer-hint-action').allInnerTexts();
  const activeId = () => page.evaluate(() => document.activeElement?.id ?? '');
  const expectBlockedStartAbsent = async state => {
    assert.equal(await start.count(), 0, `${state}: only the applicable recovery controls are exposed`);
  };
  const expectNoOldSurfaces = async state => {
    assert.equal(await page.locator('.status-banner').count(), 0, `${state}: no banner under the form`);
    assert.equal(await page.locator('[id="writer-form-error"]').count(), state === 'required-fields' ? 1 : 0, `${state}: one list id at most`);
    assert.equal(await page.locator('#writer-resume-note, #writer-same-file-note, .writer-analysis-blocked-note').count(), 0,
      `${state}: nothing said again under the upload area or below the form`);
    if (await start.count()) {
      assert.equal(await start.getAttribute('aria-describedby'), 'writer-local-engine-requirement', `${state}: one description`);
      assert.doesNotMatch(await start.innerText(), /준비 필요|이어하기 불가/);
    }
  };
  // The reserved action area and the whole status line fit without scrolling, including when start is absent.
  const expectFirstScreen = async state => {
    await page.setViewportSize({ width: 1280, height: 720 });
    try {
      const box = await page.evaluate(() => {
        document.querySelector('.barorok-workspace')?.scrollTo(0, 0);
        window.scrollTo(0, 0);
        const bottom = selector => Math.round(document.querySelector(selector)?.getBoundingClientRect().bottom ?? Infinity);
        return { actions: bottom('.writer-action-buttons'), status: bottom('#writer-local-engine-requirement') };
      });
      assert.ok(box.actions <= 720 && box.status <= 720, `${state}: actions and the status line fit 1280x720 (${JSON.stringify(box)})`);
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  };
  const setDrafts = drafts => page.evaluate(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify(value));
    window.dispatchEvent(new Event('analysis-resume-drafts:updated'));
  }, drafts);
  try {
    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });
    await expectQuietReady(page);
    await waitState('ready');
    assert.equal(await page.locator('#writer-form-error').count(), 0, 'before 분석 시작 nothing is listed');
    assert.equal(await start.count(), 0, 'file selection is the only initial primary action');
    await expectFirstScreen('ready');
    await page.setInputFiles('#meeting-file-input', okFile);
    await start.waitFor({ state: 'visible' });
    // Selecting a file may derive its title; clear it to exercise both missing metadata fields.
    await page.locator('#meeting-title').fill('');
    // In page coordinates: moving focus to a field may scroll the window, which is not the row moving.
    const actionBox = () => rail.locator('.writer-action-buttons').evaluate(element => {
      const box = element.getBoundingClientRect();
      return { x: box.x + window.scrollX, y: box.y + window.scrollY, width: box.width, height: box.height };
    });
    const readyBox = await actionBox();
    assert.ok((await actionBox()).height >= 40, 'the action area reserves at least a 40px button height');

    // Required fields: 분석 시작 stays available, lists what is left in screen order and goes to the first empty field.
    await start.click();
    await expectRow('required-fields', '회의 제목, 회의 목적을 입력하세요');
    assert.equal(await activeId(), 'meeting-title', 'focus moves to the first empty field on screen');
    assert.equal(await start.getAttribute('aria-disabled'), null, 'empty fields alone do not block 분석 시작');
    assert.equal(await page.locator('#writer-form-error').count(), 1);
    assert.equal(await page.locator('#meeting-file-drop').count(), 0, 'the chosen file is retained while metadata is corrected');
    assert.equal(await page.locator('#meeting-title').getAttribute('aria-describedby'), 'writer-form-error');
    assert.equal(await page.locator('#meeting-date').getAttribute('aria-describedby'), null, 'a filled field is not described as missing');
    assert.equal(await page.getByText('필수 항목을 확인해 주세요', { exact: false }).count(), 0, 'the old error sentence is gone');
    await expectNoOldSurfaces('required-fields');
    assert.deepEqual(await actionBox(), readyBox, 'the guidance does not move the button that was just pressed');
    await page.locator('#meeting-title').fill('입력 단계 확인');
    await expectRow('required-fields', '회의 목적을 입력하세요');
    assert.equal(await page.locator('#meeting-title').getAttribute('aria-describedby'), null);
    assert.deepEqual(await fixButtons(), [], 'the sentence already says what to do');
    await start.click();
    assert.equal(await activeId(), 'meeting-purpose', '분석 시작 goes to the next missing field');
    await page.locator('#meeting-purpose').fill('막힌 첫 단계만 말하는지 확인');
    await waitState('ready');
    assert.equal(await page.locator('#writer-form-error').count(), 0, 'the list disappears once everything is filled');
    assert.equal(await page.locator('#meeting-purpose').getAttribute('aria-describedby'), null);
    await page.locator('#meeting-title').fill('');
    await expectRow('required-fields', '회의 제목을 입력하세요');
    await start.click();
    assert.equal(await activeId(), 'meeting-title', 'with a file chosen, the first empty field is the title');
    await page.locator('#meeting-title').fill('입력 단계 확인');
    await waitState('ready');

    // A file over 2 hours: expose 다른 파일 선택 as the recovery without an unusable start.
    await page.setInputFiles('#meeting-file-input', { name: 'over.wav', mimeType: 'audio/wav', buffer: Buffer.alloc(64) });
    await expectRow('file-too-long', '파일이 2시간을 넘습니다', '2시간 이하의 음성·영상 파일을 선택해 주세요.');
    assert.equal(await rail.locator('.writer-status-line').getAttribute('class'), 'writer-status-line writer-status-warning');
    assert.deepEqual(await fixButtons(), ['문제해결']);
    assert.equal(await page.getByText('선택한 파일은 약', { exact: false }).count(), 0, 'no banner repeats the length');
    await expectNoOldSurfaces('file-too-long');
    await expectBlockedStartAbsent('file-too-long');
    assert.ok((await actionBox()).height >= 40, 'the recovery area keeps the reserved button height');
    const chooser = page.waitForEvent('filechooser');
    await rail.getByRole('button', { name: '문제해결', exact: true }).focus();
    await page.keyboard.press('Enter');
    await (await chooser).setFiles(okFile);
    await waitState('ready');
    assert.equal(await start.getAttribute('aria-disabled'), null);
    assert.equal(await start.evaluate(element => element === document.activeElement), true, 'the pressed fix went away; focus follows to the next step, not the page');

    // Another run holds the engine (the sidebar's 분석 중 card leads there, so no button).
    const draft = {
      jobId, title: '다른 실행의 회의', date: '2026-10-20T09:30', meetingPurpose: '같은 파일 확인', participants: '',
      sourceFilename: sameFile.name, sourceSize: sameFile.size, sourceLastModified: sameFile.lastModified,
      status: 'active', stage: 'transcribing', createdAt: '2026-10-20T09:30:00.000Z', updatedAt: '2026-10-20T09:31:00.000Z',
      resumeEligible: true, completedChunkCount: 1,
    };
    await setDrafts([draft]);
    await expectRow('other-analysis', '진행 중인 분석이 있습니다', '끝나면 새 회의록을 분석할 수 있습니다.');
    assert.equal(await rail.locator('.writer-status-line').getAttribute('class'), 'writer-status-line writer-status-info');
    assert.deepEqual(await fixButtons(), []);
    assert.equal(await page.locator('#writer-analysis-start-blocked.sr-only').count(), 1, 'the reason stays only for the recovery card');
    await expectNoOldSurfaces('other-analysis');
    await expectBlockedStartAbsent('other-analysis');

    // The same file is already running: 상태 확인 asks the engine again.
    await page.setInputFiles('#meeting-file-input', samePath);
    await expectRow('same-file-running', '같은 파일 분석이 이미 진행 중입니다', '먼저 상태를 확인해 주세요.');
    assert.deepEqual(await fixButtons(), ['문제해결']);
    await expectNoOldSurfaces('same-file-running');
    await expectBlockedStartAbsent('same-file-running');
    // Hold the answer so the check 상태 확인 asked for can be seen: it spins and keeps its focus.
    let releaseCheck;
    holdStatuses = { promise: new Promise(resolve => { releaseCheck = resolve; }) };
    const requestsBefore = statusRequests;
    remoteDraft = { job_id: jobId, status: 'stopped', stage: 'stopped', resume_supported: true, completed_chunk_count: 2 };
    const statusCheck = rail.getByRole('button', { name: '문제해결', exact: true });
    assert.equal(await statusCheck.locator('svg.animate-spin').count(), 0, 'no spinner before it is pressed');
    await statusCheck.focus();
    await page.keyboard.press('Enter');
    await waitUntil(() => statusRequests > requestsBefore, '상태 확인 asks the engine', 3000);
    await statusCheck.locator('svg.animate-spin').waitFor();
    assert.equal(await statusCheck.isEnabled(), true, 'a repeated press only queues one more check');
    assert.equal(await rowState(page), 'same-file-running', 'still running until the engine answers');
    holdStatuses = null;
    releaseCheck();
    await waitState('ready');
    assert.equal(await start.getAttribute('aria-disabled'), null, 'a stopped run no longer blocks the same file');
    // The answer arrives through the draft store, so the focus effect may run just after the row paints.
    await page.waitForFunction(() => document.activeElement?.classList.contains('writer-start-button'), null, { timeout: 3000 });

    // Resume: choose the matching file before the 이어하기 action appears.
    await page.locator('.writer-recovery').getByRole('button', { name: '이어서 분석', exact: true }).click();
    await page.getByRole('heading', { name: '이어하기', exact: true }).waitFor();
    await expectRow('resume-choose-file', '이어서 분석할 파일을 선택해 주세요', sameFile.name);
    assert.deepEqual(await fixButtons(), ['문제해결']);
    // No sentence above the form repeats the row; 새 분석 and 삭제 sit on the heading line, so the form keeps its place.
    assert.equal(await page.getByText('이전 분석 기록을 이어서 진행합니다', { exact: false }).count(), 0);
    assert.deepEqual(await page.locator('.writer-resume-actions').getByRole('button').allInnerTexts(), ['새 분석', '삭제']);
    await expectFirstScreen('resume-choose-file');
    assert.equal(await start.count(), 0, 'resume requires selecting its file first');
    await expectNoOldSurfaces('resume-choose-file');
    await expectBlockedStartAbsent('resume-choose-file');
    await page.setInputFiles('#meeting-file-input', okFile);
    await expectRow('resume-other-file', '선택한 파일이 다릅니다', `${sameFile.name} 파일을 다시 선택해 주세요.`);
    assert.deepEqual(await fixButtons(), ['문제해결']);
    assert.equal(await start.count(), 0, 'a mismatched file offers only its replacement action');
    await expectNoOldSurfaces('resume-other-file');
    await expectBlockedStartAbsent('resume-other-file');
    await page.setInputFiles('#meeting-file-input', samePath);
    await waitState('ready');
    assert.equal(await start.innerText(), '이어하기');
    assert.equal(await start.getAttribute('aria-disabled'), null);
    assert.equal(await page.getByText('같은 파일을 확인했습니다', { exact: false }).count(), 0, 'no sentence under the upload area');

    // A background re-check keeps the last answer instead of flashing 이어하기 불가.
    let release;
    holdStatuses = { promise: new Promise(resolve => { release = resolve; }) };
    const heldBefore = statusRequests;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await waitUntil(() => statusRequests > heldBefore, 'a background draft check');
    await sleep(300);
    assert.equal(await rowState(page), 'ready', 'still 연결됨 while the drafts are being checked');
    assert.equal(await start.getAttribute('aria-disabled'), null);
    holdStatuses = null;
    release();

    // A failed check is an answer too: the next background check does not flip it to 연결됨 while it runs.
    failStatuses = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectRow('resume-unavailable', '이전 분석을 이어서 진행할 수 없습니다', '새 분석으로 시작할 수 있습니다.');
    failStatuses = false;
    holdStatuses = { promise: new Promise(resolve => { release = resolve; }) };
    const afterFailure = statusRequests;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await waitUntil(() => statusRequests > afterFailure, 'a background draft check after a failed one');
    await sleep(300);
    assert.equal(await rowState(page), 'resume-unavailable', 'the failed answer holds while the next check runs');
    holdStatuses = null;
    release();
    await waitState('ready');

    // The run turns out to be going elsewhere (another window started it), then to have nothing left to reuse.
    remoteDraft = { job_id: jobId, status: 'active', stage: 'transcribing', resume_supported: true, completed_chunk_count: 2 };
    await setDrafts([{ ...draft, status: 'active', completedChunkCount: 2 }]);
    await expectRow('resume-unavailable', '이전 분석을 이어서 진행할 수 없습니다', '진행이 끝나거나 중단된 뒤 이어갈 수 있습니다.');
    assert.equal(await rail.locator('.writer-status-line').getAttribute('class'), 'writer-status-line writer-status-error');
    assert.deepEqual(await fixButtons(), [], 'the selected run outranks another analysis and the same file');
    assert.equal(await start.count(), 0, 'an unavailable resume does not expose an unusable continuation action');
    await expectNoOldSurfaces('resume-unavailable');
    await expectBlockedStartAbsent('resume-unavailable');
    // It finished there and its meeting is saved: nothing to resume, and no hint to analyze it again.
    await setDrafts([{ ...draft, status: 'completed', stage: 'completed', resumeEligible: false, resumeUnavailableReason: 'completed' }]);
    await expectRow('resume-completed', '이 분석은 이미 끝났습니다', '결과는 회의록에서 확인해 주세요.');
    assert.equal(await rail.locator('.writer-status-line').getAttribute('class'), 'writer-status-line writer-status-info');
    assert.equal(await page.getByText('새 분석으로 시작할 수 있습니다.', { exact: true }).count(), 0);
    assert.deepEqual(await fixButtons(), []);
    await expectNoOldSurfaces('resume-completed');
    await expectBlockedStartAbsent('resume-completed');
    remoteDraft = { job_id: jobId, status: 'stopped', stage: 'stopped', resume_supported: false, completed_chunk_count: 0 };
    await setDrafts([{ ...draft, status: 'stopped', stage: 'stopped', resumeEligible: false, completedChunkCount: 0 }]);
    await waitState('resume-unavailable');
    assert.equal(await status.locator('.writer-status-message').count(), 0, 'unavailable resume details are not repeated below its title');
    assert.equal(await rowState(page), 'resume-unavailable');
    assert.equal(await page.getByText('이전 분석 기록을 이어서 진행할 수 없습니다', { exact: false }).count(), 0, 'no banner repeats it');
    await expectNoOldSurfaces('resume-unavailable');

    assert.deepEqual(analyzeRequests, [], 'nothing in the input step starts an analysis');
    assert.deepEqual(errors, []);
    console.log('ok - the input step speaks in the status row: required fields, file length, other runs and resume');
  } catch (error) {
    console.error('input stage body:', (await page.locator('body').innerText()).slice(0, 2000));
    throw error;
  } finally {
    await context.close();
    await rm(fixtureDir, { recursive: true, force: true });
  }
};

const verifyFirstVisit = async browser => {
  // The promise about the files is on the screen itself; its button opens the full explanation.
  const context = await newTestContext(browser, { viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.route('**/api/**', route => route.abort('connectionrefused'));
  const help = page.getByRole('dialog', { name: '처리·보관 방식', exact: true });
  const open = page.locator('.writer-privacy').getByRole('button', { name: /처리·보관 방식 자세히$/ });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    await expectNoFirstVisitDialog(page);
    assert.equal((await open.innerText()).trim(), '파일은 이 PC 밖으로 나가지 않습니다', 'the promise is readable without opening anything');
    // The same card in the same place as for a browser that connected before.
    const setup = page.locator('.writer-upload-section > .writer-connection');
    await setup.waitFor();
    assert.ok((await setup.boundingBox()).x >= (await page.locator('#meeting-file-drop').evaluate(element => element.getBoundingClientRect().right)), 'the setup card sits beside the file area');
    const screenshots = process.env.LOCAL_PROCESSING_SCREENSHOTS;
    if (screenshots) await mkdir(screenshots, { recursive: true });
    for (const [width, height] of [[1280, 720], [760, 720], [760, 420]]) {
      await page.setViewportSize({ width, height });
      await open.click();
      await help.getByRole('region', { name: '처리 방식 안내 내용', exact: true }).and(page.locator(':focus')).waitFor();
      assert.deepEqual(await help.locator('dt').allTextContents(), ['처리', '인터넷', '보관']);
      const geometry = await help.evaluate(element => {
        const content = element.querySelector('.local-processing-content');
        const box = element.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, close: element.querySelector('.local-processing-close button').getBoundingClientRect().top,
          overflowX: content.scrollWidth - content.clientWidth, overflowY: content.scrollHeight - content.clientHeight };
      });
      assert.ok(geometry.top >= 16 && geometry.bottom <= height - 15, 'the dialog fits the viewport');
      assert.ok(geometry.close >= geometry.top, 'the close button stays visible');
      assert.equal(geometry.overflowX, 0, 'no horizontal scrolling');
      if (height === 720) assert.ok(geometry.overflowY <= 1, 'all details fit the supported desktop height');
      if (screenshots) await page.screenshot({ path: join(screenshots, `help-${width}x${height}.png`) });
      if (height === 420) {
        await page.keyboard.press('End');
        await page.waitForFunction(() => {
          const element = document.querySelector('.local-processing-content');
          return element.scrollHeight - element.clientHeight - element.scrollTop < 2;
        });
      }
      await page.keyboard.press('Escape');
      await help.waitFor({ state: 'hidden' });
      await open.and(page.locator(':focus')).waitFor();
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await open.click();
    // Focus that left the dialog comes back on Tab.
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Tab');
    assert.equal(await help.evaluate(element => element.contains(document.activeElement)), true, 'Tab from outside returns to the dialog');
    await help.getByRole('heading', { name: '처리·보관 방식' }).click();
    assert.equal(await help.isVisible(), true, 'a click inside keeps it open');
    await page.mouse.click(8, 8);
    await help.waitFor({ state: 'hidden' });
    console.log('ok - a first visit starts on the writer, and the processing help opens and closes from there');
  } finally {
    await context.close();
  }
};

const run = async () => {
  let server = null;
  let browser = null;
  let page = null;
  let probeMode = 'unreachable';
  let pairingStartCount = 0;
  let nativeDecision = 'pending';
  let rememberedBrowserToken;
  let authRecoveryMode = 'off';
  let probeRequests = 0;
  let presenceBlocked = false;
  let renewalRequests = 0;
  let recoveryApiRequests = 0;

  try {
    server = await startServer();
    browser = await chromium.launch({ headless: true });
    if (SCENARIO === 'on-demand-launch') {
      await verifyOnDemandLaunch(browser);
      return;
    }
    if (SCENARIO === 'whisper-first-visit') {
      await verifyMissingModelsAfterPairing(browser);
      await verifyAutomaticEngineConnection(browser);
      return;
    }
    if (SCENARIO === 'launch-recovery') {
      await verifyLaunchRecovery(browser);
      return;
    }
    if (SCENARIO === 'automatic') {
      await verifyAutomaticEngineConnection(browser);
      return;
    }
    if (SCENARIO === 'permission-prompt') {
      await verifyPermissionPromptWaitsForUser(browser);
      // The public-origin proxy can overwhelm Vite while two new profiles load modules together.
      await verifyOtherDevice(browser);
      await verifyInstallConnectsAutomatically(browser, false);
      await verifyInstallConnectsAutomatically(browser, true);
      await verifyInstallConnectsAutomatically(browser, false, true);
      await verifyInstallConnectsAutomatically(browser, true, true);
      return;
    }
    if (SCENARIO === 'browser-blocked') {
      await verifyBrowserBlockedConnection(browser);
      return;
    }
    if (SCENARIO === 'writer-guidance') {
      await verifyDefaultWriterGuidance(browser);
      return;
    }
    if (SCENARIO === 'summary-readiness') {
      await verifySummaryReadinessAfterPairing(browser);
      return;
    }
    if (SCENARIO === 'missing-models') {
      await verifyMissingModelsAfterPairing(browser);
      return;
    }
    if (SCENARIO === 'no-response') {
      await verifyReadinessNoResponse(browser);
      return;
    }
    if (SCENARIO === 'development-timeout') {
      await verifyDevelopmentProbeTimeout(browser);
      return;
    }
    if (SCENARIO === 'first-visit') {
      await verifyFirstVisit(browser);
      return;
    }
    if (SCENARIO === 'input-stage') {
      await verifyInputStage(browser);
      return;
    }
    page = await newTestPage(browser, { viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);

    await page.route('**/api/probe', route => {
      probeRequests += 1;
      if (probeMode === 'unreachable') {
        return sleep(150).then(() => route.abort('connectionrefused'));
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          product_id: 'barorok-local-engine',
          engine_version: '0.1.0-test',
          api_contract_version: 1,
          capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'],
          auth_state: 'pairing-required',
          pairing_available: true,
          update_required: false,
        }),
      });
    });
    await page.route('**/api/pair/start', route => {
      pairingStartCount += 1;
      const payload = route.request().postDataJSON();
      assert.equal(payload.mode, 'browser-connection');
      assert.match(payload.browser_token, /^[A-Za-z0-9_-]{43}$/);
      rememberedBrowserToken = payload.browser_token;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ mode: 'browser-connection', pairing_id: `pairing-id-for-ui-test-${pairingStartCount}`, expires_in_seconds: 120 }),
      });
    });
    await page.route('**/api/pair/complete', async route => {
      const payload = route.request().postDataJSON();
      assert.equal(payload.mode, 'browser-connection');
      assert.equal(payload.code, undefined);
      if (nativeDecision !== 'approved') {
        return route.fulfill({
          status: nativeDecision === 'pending' ? 202 : 403,
          contentType: 'application/json',
          body: JSON.stringify({ status: nativeDecision }),
        });
      }
      assert.equal(payload.pairing_id, `pairing-id-for-ui-test-${pairingStartCount}`);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          session_token: 'session-token-for-ui-test-long-enough',
          expires_at: Math.floor(Date.now() / 1000) + 300,
          capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'],
        }),
      });
    });
    await page.route('**/api/pair/forget', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ revoked: true }),
    }));
    await page.route('**/api/pair/restore', route => {
      assert.equal(route.request().postDataJSON().browser_token, rememberedBrowserToken);
      return route.fulfill({
        status: authRecoveryMode === 'expired' ? 401 : 200,
        contentType: 'application/json',
        body: JSON.stringify({ session_token: 'restored-session-token-for-ui-test-long-enough',
          expires_at: Math.floor(Date.now() / 1000) + 300,
          capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] }),
      });
    });
    const authRejection = route => route.fulfill({
      status: 401,
      contentType: 'application/json',
      headers: {
        'WWW-Authenticate': 'Bearer',
        'Access-Control-Expose-Headers': 'WWW-Authenticate',
        'Access-Control-Allow-Origin': new URL(APP_URL).origin,
      },
      body: JSON.stringify({ detail: 'local engine authorization required' }),
    });
    await page.route('**/api/session/presence', route => presenceBlocked ? route.abort('failed') : route.fulfill({
      status: 204, headers: { 'Access-Control-Allow-Origin': new URL(APP_URL).origin },
    }));
    await page.route('**/api/session/renew', route => {
      renewalRequests += 1;
      if (authRecoveryMode === 'expired') return authRejection(route);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          session_token: 'renewed-session-token-for-ui-test-long-enough',
          expires_at: Math.floor(Date.now() / 1000) + 300,
          capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'],
        }),
      });
    });
    await page.route('**/api/outputs/ui-auth-recovery-probe/json', route => {
      recoveryApiRequests += 1;
      if (authRecoveryMode === 'expired' || recoveryApiRequests === 1) return authRejection(route);
      assert.equal(route.request().headers().authorization, 'Bearer renewed-session-token-for-ui-test-long-enough');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await page.route('**/api/health', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }),
    }));
    await page.route('**/api/models/status', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ready: true, models: [{ key: 'stt_faster_whisper', installed: true, required: true }], errors: [] }),
    }));

    await page.goto(APP_URL, { waitUntil: 'networkidle', timeout: PAGE_GOTO_TIMEOUT_MS });
    await expectNoFirstVisitDialog(page);
    const rail = statusRowOf(page);
    const status = statusOf(page);
    await status.getByText('설치 파일을 불러오지 못했습니다', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await status.locator('.writer-status-message').innerText(), '잠시 뒤 다시 시도하세요.', 'a missing installer has one clear next step');
    const analyzeButton = page.getByRole('button', { name: '분석 시작', exact: true });
    assert.equal(await analyzeButton.count(), 0, 'first connection setup exposes only the next applicable action');
    assert.deepEqual(await status.evaluate(element => ({
      role: element.getAttribute('role'), atomic: element.getAttribute('aria-atomic'),
    })), { role: 'status', atomic: 'true' });
    assert.equal(await page.locator('.writer-action-row [aria-live], .writer-action-bar').count(), 0, 'no live region over the whole row');
    assert.equal(await rail.getByRole('button', { name: '문제 해결 도움말' }).count(), 0, 'the first visit has no ?');
    await page.locator('.writer-file-heading .writer-privacy').waitFor();
    assert.equal(await rail.getByText('이 PC 밖으로', { exact: false }).count(), 0);
    assert.equal(await rail.getByRole('button', { name: '로컬 분석 안내' }).count(), 0);

    await page.getByLabel('회의 제목', { exact: true }).fill('연결 상태 보존 회의');
    await page.getByLabel('회의 목적', { exact: true }).fill('연결 전 입력 보존 확인');
    await page.setInputFiles('#meeting-file-input', {
      name: '연결 확인.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.from('connection ui fixture'),
    });
    await page.getByText('연결 확인.mp3').waitFor({ state: 'visible' });
    const connectionButtonRight = button => button.evaluate(el => Math.round(el.getBoundingClientRect().right));
    const connectionRight = await connectionButtonRight(rail.getByRole('button', { name: '다시 시도', exact: true }));
    assert.equal(await analyzeButton.count(), 0, 'choosing a file cannot bypass connection setup');

    await rail.getByRole('button', { name: '다시 시도', exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.id === 'writer-local-engine-requirement');
    await status.getByText('설치 파일을 불러오지 못했습니다').waitFor({ state: 'visible' });
    assert.equal(await rowState(page), 'intro');
    assert.equal(await rail.getByRole('button', { name: '설치 파일 준비 중', exact: true }).count(), 0);
    assert.equal(await connectionButtonRight(rail.getByRole('button', { name: '다시 시도', exact: true })), connectionRight);
    assert.equal(await analyzeButton.count(), 0, 'connection errors expose their recovery action without start');

    // The status and its recovery controls fit inside the file panel at a narrow viewport.
    await page.setViewportSize({ width: 760, height: 900 });
    const narrow = await page.evaluate(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const line = box('.writer-status-line');
      const buttons = box('.writer-status-actions');
      const row = box('.writer-action-row');
      const recovery = box('.writer-status-actions .btn');
      return { separated: buttons.top >= line.bottom || buttons.left >= line.right, fits: buttons.right <= row.right && buttons.left >= row.left, recoveryWidth: recovery.width, areaWidth: row.width, actionHeight: buttons.height };
    });
    assert.ok(narrow.separated && narrow.fits, 'recovery controls fit without covering the status');
    assert.ok(narrow.recoveryWidth < narrow.areaWidth, 'the recovery action is not stretched');
    assert.ok(narrow.actionHeight >= 40, 'the action area retains its reserved button height');
    await page.setViewportSize({ width: 1280, height: 900 });

    probeMode = 'reachable';
    await rail.getByRole('button', { name: '다시 시도', exact: true }).click();
    await status.getByText('이 브라우저를 연결해 주세요').waitFor({ state: 'visible' });
    await rail.getByRole('button', { name: '문제해결', exact: true }).click();

    await status.getByText('연결 확인 중', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('연결 코드', { exact: true }).count(), 0);
    nativeDecision = 'denied';
    await status.getByText('연결을 완료하지 못했습니다').waitFor({ state: 'visible' });
    // Decide before the click: the fresh request's first poll can arrive before the click resolves.
    nativeDecision = 'approved';
    await rail.getByRole('button', { name: '문제해결', exact: true }).click();

    await expectQuietReady(page);
    assert.equal(await rowState(page), 'ready');
    // The engine answers the tab's report with an empty 204. Reading that as a lost connection restarts the check forever.
    const settledProbes = probeRequests;
    const startSwitches = await page.evaluate(() => new Promise(resolve => {
      const state = () => document.querySelector('.writer-start-button')?.getAttribute('aria-disabled') ?? 'enabled';
      let last = state();
      let switches = 0;
      const observer = new MutationObserver(() => { const now = state(); if (now !== last) switches += 1; last = now; });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true });
      setTimeout(() => { observer.disconnect(); resolve(switches); }, 700);
    }));
    assert.equal(startSwitches, 0, '분석 시작 stays available; a press while it is briefly off is ignored without a word');
    assert.equal(probeRequests, settledProbes, 'an accepted report does not check the connection again');
    presenceBlocked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(1200);
    assert.equal(probeRequests, settledProbes + 1, 'a report that keeps failing checks the connection once, not in a loop');
    presenceBlocked = false;
    assert.equal(await rowState(page), 'ready');
    assert.equal(await page.getByText('분석 준비 완료', { exact: true }).count(), 0, 'the old ready sentence is gone');
    assert.equal(await rail.locator('.writer-hint-action').count(), 0, 'nothing to fix, so no buttons besides 분석 시작');
    assert.equal(pairingStartCount, 2, 'a rejected request must be replaced with a fresh connection');
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '연결 상태 보존 회의');
    assert.equal(await page.getByLabel('회의 목적', { exact: true }).inputValue(), '연결 전 입력 보존 확인');
    await page.getByText('연결 확인.mp3').waitFor({ state: 'visible' });
    await analyzeButton.waitFor({ state: 'visible' });
    assert.equal(await analyzeButton.isEnabled(), true, 'a verified connection must unlock analysis');
    assert.equal(await analyzeButton.getAttribute('aria-disabled'), null);
    assert.equal(await rail.locator('.writer-status-actions button').count(), 0, 'connection recovery controls clear once ready');

    for (const width of [760, 1100, 1536]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => ({
        body: document.body.scrollWidth - document.body.clientWidth,
        root: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
      assert.equal(Math.max(overflow.body, overflow.root), 0, `connection UI must not overflow at ${width}px`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    authRecoveryMode = 'recover';
    const recoveredStatus = await page.evaluate(async () => {
      const { localEngineClient } = await import('/src/localEngineClient.ts');
      return (await localEngineClient.request('/api/outputs/ui-auth-recovery-probe/json')).status;
    });
    assert.equal(recoveredStatus, 200, 'the mounted provider must register request recovery');
    assert.equal(renewalRequests, 1);
    assert.equal(recoveryApiRequests, 2);
    await expectQuietReady(page);

    authRecoveryMode = 'expired';
    recoveryApiRequests = 0;
    const expiredStatus = await page.evaluate(async () => {
      const { localEngineClient } = await import('/src/localEngineClient.ts');
      return (await localEngineClient.request('/api/outputs/ui-auth-recovery-probe/json')).status;
    });
    assert.equal(expiredStatus, 401);
    assert.equal(renewalRequests, 2, 'failed renewal must not loop');
    assert.equal(recoveryApiRequests, 1, 'failed renewal must not replay the API request');
    await status.getByText('연결이 만료되었습니다').waitFor({ state: 'visible' });
    assert.deepEqual(await rail.locator('.writer-status-actions').getByRole('button').allInnerTexts(), ['문제해결']);
    assert.equal(await analyzeButton.count(), 0, 'expired authorization offers only connection recovery');
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '연결 상태 보존 회의');
    assert.equal(await page.getByLabel('회의 목적', { exact: true }).inputValue(), '연결 전 입력 보존 확인');
    await page.getByText('연결 확인.mp3').waitFor({ state: 'visible' });
    authRecoveryMode = 'recover';
    const pairingCountBeforeRecovery = pairingStartCount;
    await rail.locator('.writer-status-actions').getByRole('button', { name: '문제해결', exact: true }).click();
    await expectQuietReady(page);
    assert.ok(pairingStartCount > pairingCountBeforeRecovery, 'expired connection recovery starts a fresh pairing');
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '연결 상태 보존 회의');
    assert.equal(await page.getByLabel('회의 목적', { exact: true }).inputValue(), '연결 전 입력 보존 확인');
    await page.getByText('연결 확인.mp3').waitFor({ state: 'visible' });
    if (SCENARIO === 'connection-flow') {
      console.log('ok - connection recovery destination preserves input, native approval and session expiry');
      return;
    }
    await verifySummaryReadinessAfterPairing(browser);
    await verifyMissingModelsAfterPairing(browser);
    await verifyReadinessNoResponse(browser);
    await verifyDevelopmentProbeTimeout(browser);
    await verifyAutomaticEngineConnection(browser);
    await verifyFirstVisit(browser);
    await verifyInputStage(browser);
    console.log('ok - local engine connection UI and auth recovery simulation');
  } catch (error) {
    console.error(error);
    if (page) console.error('body:', (await page.locator('body').innerText()).slice(0, 3000));
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    await stopServer(server);
  }
};

await run();
