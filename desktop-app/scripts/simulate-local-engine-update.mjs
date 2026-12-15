import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';

const outputDir = resolve(process.env.EVIDENCE_DIR ?? '../.tmp/engine-update-20261021/evidence');
await mkdir(outputDir, { recursive: true });
let server;
let browser;
let appUrl = process.env.APP_URL;
const report = { scenarios: [], errors: [] };
const latestVersion = '0.1.10-beta-20261021';
const downloadPath = `/downloads/Barorok-Local-Engine-Setup-${latestVersion}.exe`;
const fallbackUrl = process.env.VITE_LOCAL_ENGINE_UPDATE_URL?.trim()
  ? new URL(process.env.VITE_LOCAL_ENGINE_UPDATE_URL.trim()).href : undefined;

try {
  if (!appUrl) {
    const port = await new Promise((resolvePort, reject) => {
      const listener = net.createServer();
      listener.on('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        const address = listener.address();
        listener.close(() => resolvePort(address.port));
      });
    });
    appUrl = `http://127.0.0.1:${port}/?view=minutes&localEngineConnection=1`;
    const args = ['pnpm', 'exec', 'vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--configLoader', 'runner'];
    server = spawn('corepack', args, { cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, BROWSER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32' });
    report.server = { command: `corepack ${args.join(' ')}`, cwd: fileURLToPath(new URL('..', import.meta.url)), port, pid: server.pid };
    let logs = '';
    server.stdout.on('data', data => { logs += data; });
    server.stderr.on('data', data => { logs += data; });
    const deadline = Date.now() + 30000;
    let ready = false;
    while (Date.now() < deadline) {
      try { if ((await fetch(appUrl, { signal: AbortSignal.timeout(5000) })).ok) { ready = true; break; } } catch { /* startup */ }
      if (server.exitCode !== null) break;
      await sleep(300);
    }
    assert.ok(ready, `Simulation Vite server did not become ready: ${logs}`);
  }
  report.appUrl = appUrl;
  browser = await chromium.launch({ headless: true });
  for (const scenario of ['old', 'old-unpaired', 'latest', 'newer', 'metadata-unavailable', 'engine-off', 'first-install-models', 'first-install-models-resume', 'first-install-models-running', 'first-install-models-retry', 'incompatible', 'browser-blocked']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => report.errors.push(error.message));
    let engineVersion = scenario === 'latest' ? latestVersion : scenario === 'newer' ? '0.1.11-beta-20261022' : '0.1.9-beta-20261020';
    const resumeSpeechDownload = scenario === 'first-install-models-resume';
    const activeSpeechDownload = scenario === 'first-install-models-running';
    const retrySpeechDownload = scenario === 'first-install-models-retry';
    const modelSetup = scenario === 'first-install-models' || resumeSpeechDownload || activeSpeechDownload || retrySpeechDownload;
    const captureSpeechFlow = scenario === 'first-install-models';
    const firstInstall = scenario === 'engine-off' || modelSetup;
    let engineOff = firstInstall;
    let apiContractVersion = scenario === 'incompatible' ? 999 : 1;
    let modelsReady = !modelSetup;
    let gpuUnavailable = false;
    let modelInventoryUnavailable = false;
    let summaryInstalled = false;
    const speechModelKey = 'stt_faster_whisper';
    let speechDownloadRequests = 0;
    let speechStopRequests = 0;
    let speechStatusUnavailable = false;
    let speechProgressPercent = 42;
    let speechDownloadStatus = activeSpeechDownload ? 'running' : resumeSpeechDownload ? 'cancelled' : 'idle';
    const speechDownload = () => ({
      key: speechModelKey, status: speechDownloadStatus, active: speechDownloadStatus === 'running',
      can_resume: speechDownloadStatus === 'cancelled',
      progress_percent: speechDownloadStatus === 'completed' ? 100 : speechDownloadStatus !== 'idle' ? speechProgressPercent : null,
      downloaded_bytes: speechDownloadStatus === 'completed' ? 3_000_000_000 : speechDownloadStatus !== 'idle' ? 1_260_000_000 : 0,
      expected_bytes: 3_000_000_000, eta_seconds: speechDownloadStatus === 'running' ? 90 : null,
      message: speechDownloadStatus === 'failed' ? '모델을 받지 못했습니다. 인터넷 연결을 확인해 주세요.' : '',
    });
    let engineProbes = 0;
    let manifestRequests = 0;
    let activityRequests = 0;
    let pairingStarts = 0;
    let probeGate;
    const origin = new URL(appUrl).origin;
    await page.addInitScript(({ blocked, downloadPath, fallbackUrl }) => {
      localStorage.setItem('localProcessingIntroSeen', '1');
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = descriptor => descriptor?.name === 'loopback-network'
        ? Promise.resolve({ state: blocked ? 'denied' : 'granted' }) : query(descriptor);
      // Assert the integration targets its own installer without downloading an EXE here.
      window.simulatedInstallerClicks = [];
      document.addEventListener('click', event => {
        if (event.target instanceof HTMLAnchorElement && (event.target.pathname === downloadPath || event.target.href === fallbackUrl)) {
          event.preventDefault();
          window.simulatedInstallerClicks.push(event.target.href);
        }
      }, true);
    }, { blocked: scenario === 'browser-blocked', downloadPath, fallbackUrl });
    await page.route('**/downloads/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/downloads/engine-beta.json') {
        manifestRequests += 1;
        assert.equal(request.headers().authorization, undefined, 'no engine credential goes to the website');
        return route.fulfill({ status: ['metadata-unavailable', 'incompatible'].includes(scenario) ? 503 : 200, contentType: 'application/json',
          body: JSON.stringify({ engineVersion: latestVersion, origin, downloadPath, bytes: 442841356, signed: false, testRelease: true,
            sha256: 'dca637330e3f010d346b9d60ea426e50fb59cab304266c3ef026b776a9979f6b' }) });
      }
      return route.abort();
    });
    const grant = { session_token: 'engine-update-simulation-token', expires_at: Math.floor(Date.now() / 1000) + 300,
      capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/probe') engineProbes += 1;
      if (engineOff || scenario === 'browser-blocked') return route.abort('connectionrefused');
      if (path === '/api/probe') {
        if (probeGate) await probeGate;
        return json({ product_id: 'barorok-local-engine', engine_version: engineVersion,
          api_contract_version: apiContractVersion, capabilities: grant.capabilities, auth_state: 'pairing-required', pairing_available: true,
          ...(scenario === 'old-unpaired' ? {} : { pairing_mode: 'browser-connection' }), update_required: false });
      }
      if (path === '/api/pair/start') {
        pairingStarts += 1;
        return json({ mode: 'browser-connection', pairing_id: 'update-simulation', expires_in_seconds: 120 });
      }
      if (path === '/api/pair/complete' || path === '/api/session/renew') return json(grant);
      if (path === '/api/models/status') {
        if (modelInventoryUnavailable) return route.fulfill({ status: 503, json: { detail: 'model inventory unavailable' } });
        return json({ ready: modelsReady, models: [
          { key: speechModelKey, label: '음성 인식', required: true, installed: modelsReady || gpuUnavailable, downloadable: true },
          { key: 'llm', configured_model: 'gemma4:e2b', installed: summaryInstalled, inventory_checked: true },
        ], errors: [], ...(gpuUnavailable ? { selected_stt_device: 'cuda', stt_device_status: { gpu_usable: false } } : {}) });
      }
      if (path === '/api/models/download-status') {
        if (speechStatusUnavailable) {
          return route.fulfill({ status: 503, json: { detail: 'temporary status failure' } });
        }
        return json(speechDownload());
      }
      if (path === '/api/models/download' && modelSetup) {
        assert.deepEqual(route.request().postDataJSON(), { key: speechModelKey });
        speechDownloadRequests += 1;
        speechDownloadStatus = 'running';
        return json(speechDownload());
      }
      if (path === '/api/models/download/stop' && modelSetup) {
        assert.deepEqual(route.request().postDataJSON(), { key: speechModelKey });
        speechStopRequests += 1;
        speechDownloadStatus = 'cancelled';
        return json(speechDownload());
      }
      if (path === '/api/models/ollama/pull' && modelSetup) throw new Error('Unexpected optional summary download');
      if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
      if (path === '/api/settings') return json({ diarization_generate_during_analysis: false });
      if (path === '/api/update-activity') {
        activityRequests += 1;
        return json({ busy: modelSetup });
      }
      if (path === '/api/analyze') throw new Error('This simulation must never submit audio for analysis');
      return json({ ok: true });
    });
    const row = page.locator('.writer-action-row');
    const start = page.locator('.writer-start-button');
    const update = page.getByRole('button', { name: '새 업데이트 안내', exact: true });
    const guide = page.getByRole('dialog');
    const receive = guide.getByRole('button', { name: '설치 파일 받기', exact: true });
    const installerWarning = guide.getByText('서명되지 않은 시험용 설치 파일입니다. Windows 보안 경고가 나올 수 있습니다.', { exact: true });
    const installerClicks = () => page.evaluate(() => window.simulatedInstallerClicks);
    const startPosition = () => start.evaluate(element => {
      const box = element.getBoundingClientRect();
      const section = element.closest('.writer-upload-section').getBoundingClientRect();
      return { x: box.x - section.x, y: box.y - section.y, width: box.width, height: box.height };
    });
    const setLayout = async width => {
      await page.setViewportSize({ width, height: 900 });
      const mode = width >= 1200 ? 'expanded' : 'rail';
      await page.locator(`.barorok-navigation[data-mode="${mode}"]`).waitFor();
      await page.evaluate(() => document.fonts.ready);
    };
    const waitState = async state => { await page.locator(`.writer-action-row[data-state="${state}"]`).waitFor(); };
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    assert.ok((await page.title()).includes('회의록'), 'the intended project page is loaded');
    const expected = scenario === 'old' || scenario === 'old-unpaired' ? 'update-available' : scenario === 'browser-blocked' ? 'browser-blocked'
      : scenario === 'incompatible' ? 'update-required' : firstInstall ? 'intro' : 'ready';
    await waitState(expected);
    assert.ok(manifestRequests >= 1, 'visiting the website checks its current release');
    const result = { scenario, state: await row.getAttribute('data-state'), text: await row.innerText(), manifestRequests };
    await page.getByLabel('회의 제목', { exact: true }).fill('주간 업무 회의');
    await page.getByLabel('회의 목적', { exact: true }).fill('진행 현황과 다음 주 업무 확인');
    if (scenario === 'old') {
      await page.setInputFiles('#meeting-file-input', { name: 'update-check.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('isolated audio selection') });
      await start.waitFor();
      assert.equal(await update.count(), 1, 'the writer has one update entry across the page');
      assert.equal(await start.getAttribute('aria-disabled'), null, 'compatible old versions remain usable');
      const boxes = {};
      for (const width of [1280, 760]) {
        await setLayout(width);
        await row.scrollIntoViewIfNeeded();
        const startBox = await start.boundingBox();
        const updateBox = await update.boundingBox();
        const dimensions = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
        assert.equal(dimensions.scroll, dimensions.client, `${width}px has no horizontal overflow`);
        assert.ok(updateBox.x + updateBox.width <= startBox.x + 1, 'update and start controls do not overlap');
        boxes[width] = await startPosition();
        await page.screenshot({ path: join(outputDir, `update-available-${width}.png`), fullPage: true });
      }
      await setLayout(1280);
      await update.click();
      await guide.getByText(engineVersion, { exact: true }).waitFor();
      await guide.getByText(latestVersion, { exact: true }).waitFor();
      await installerWarning.waitFor();
      assert.deepEqual(await installerClicks(), [], 'opening the guide never starts a download');
      await page.screenshot({ path: join(outputDir, 'update-guide-1280.png'), fullPage: true });
      await receive.click();
      const downloadAgain = guide.getByRole('button', { name: '다시 받기', exact: true });
      await downloadAgain.waitFor();
      assert.equal(await downloadAgain.isEnabled(), true, 'a completed request can be repeated explicitly');
      assert.deepEqual(await installerClicks(), [origin + downloadPath]);
      await page.keyboard.press('Escape');
      await guide.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '새 업데이트 안내');
      result.download = downloadPath;
      modelsReady = false;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await waitState('models-missing');
      assert.equal(await update.count(), 0, 'a required model problem has priority');
      modelsReady = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await waitState('update-available');
      await update.click();
      await guide.waitFor();
      engineVersion = latestVersion;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await waitState('ready');
      await page.keyboard.press('Escape');
      await guide.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.classList.contains('writer-start-button'));
      assert.equal(await update.count(), 0, 'the installed latest version has no update action');
      assert.equal(await row.getByRole('link').count(), 0, 'the notice disappears after installation is detected');
      assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '주간 업무 회의');
      for (const width of [1280, 760]) {
        await setLayout(width);
        const readyBox = await startPosition();
        assert.deepEqual(readyBox, boxes[width], `${width}px keeps 분석 시작 in place after updating`);
      }
      await setLayout(1280);
      await page.screenshot({ path: join(outputDir, 'updated-1280.png'), fullPage: true });
      result.afterUpdate = await row.innerText();
    } else {
      assert.equal(await update.count(), 0, 'the writer hides the optional update icon until needed and ready');
      if (scenario === 'old-unpaired') {
        await row.getByRole('button', { name: '업데이트 안내', exact: true }).click();
        await guide.getByRole('checkbox').waitFor();
        assert.equal(await receive.isDisabled(), true, 'an unconfirmed engine cannot skip manual confirmation');
        assert.deepEqual(await installerClicks(), []);
      }
      if (modelSetup) {
        await row.getByRole('button', { name: '연결 프로그램 설치', exact: true }).click();
        const connect = guide.getByRole('button', { name: '연결 확인', exact: true });
        await connect.waitFor();
        engineOff = false;
        engineVersion = latestVersion;
        await connect.click();
        await waitState('models-missing');
        const fileDownloadWarning = guide.getByText('작업이 끝난 뒤 다운로드할 수 있습니다', { exact: true });
        const required = guide.getByRole('group', { name: '음성 인식 모델', exact: true });
        const optional = guide.getByRole('group', { name: '기록 정리 모델', exact: true });
        const completeSetup = required.getByRole('button', { name: '완료', exact: true });
        const footerClose = guide.getByRole('button', { name: '닫기', exact: true });
        await required.getByText('필수', { exact: true }).waitFor();
        await optional.getByText('선택', { exact: true }).waitFor();
        assert.equal(await footerClose.count(), 0);
        assert.equal(await completeSetup.count(), 0, 'completion action waits for readiness');
        const initialAction = activeSpeechDownload ? '중지' : resumeSpeechDownload ? '이어받기' : '받기';
        await required.getByRole('button', { name: '음성 인식 모델 ' + initialAction, exact: true }).waitFor();
        assert.ok(await optional.getByRole('button', { name: '기록 정리 모델 받기' }).isEnabled());
        assert.equal(await fileDownloadWarning.count(), 0, 'busy work must not block the model setup step');
        assert.equal(await receive.count(), 0, 'the guide hides the installer when the model step begins');
        assert.equal(await guide.getByRole('button', { name: /^(파일 받기|다시 받기)$/ }).count(), 0);
        assert.equal(activityRequests, 0, 'model preparation does not poll installer activity');
        assert.deepEqual(await installerClicks(), []);
        if (captureSpeechFlow) {
          for (const width of [1280, 760]) {
            await setLayout(width);
            assert.ok(await guide.evaluate(element => element.scrollWidth <= element.clientWidth));
            await guide.screenshot({ path: join(outputDir, 'first-install-c-' + width + '.png'), animations: 'disabled' });
          }
        }

        await setLayout(1280);
        const speechProgress = required.getByRole('progressbar', { name: '음성 인식 모델 받기 진행률', exact: true });
        assert.equal(speechDownloadRequests, 0);
        assert.equal(speechStopRequests, 0, 'opening the checklist does not stop a running download');
        const settings = page.getByRole('dialog', { name: '설정', exact: true });
        if (captureSpeechFlow) await guide.screenshot({ path: join(outputDir, 'speech-guide-01-start.png'), animations: 'disabled' });

        if (activeSpeechDownload) {
          await speechProgress.waitFor();
          await required.getByRole('button', { name: '음성 인식 모델 중지', exact: true }).click();
          assert.equal(speechStopRequests, 1);
        }
        const receiveLabel = resumeSpeechDownload || activeSpeechDownload ? '이어받기' : '받기';
        await required.getByRole('button', { name: '음성 인식 모델 ' + receiveLabel, exact: true }).click();
        await speechProgress.waitFor();
        assert.equal(await speechProgress.getAttribute('aria-valuenow'), '42');
        assert.equal(await footerClose.count(), 0);
        assert.equal(await completeSetup.count(), 0);
        assert.equal(await fileDownloadWarning.count(), 0, 'installation-file warnings do not belong beside an active model transfer');
        assert.equal(await settings.count(), 0, 'receiving the model keeps the installation guide open');
        assert.equal(await start.count(), 0);
        if (captureSpeechFlow) await guide.screenshot({ path: join(outputDir, 'speech-guide-02-downloading.png'), animations: 'disabled' });

        if (retrySpeechDownload) {
          speechDownloadStatus = 'failed';
          const retry = required.getByRole('button', { name: '음성 인식 모델 다시 받기', exact: true });
          await retry.waitFor();
          await required.getByText('모델을 받지 못했습니다. 인터넷 연결을 확인해 주세요.', { exact: true }).waitFor();
          assert.equal(await speechProgress.count(), 0);
          assert.equal(await required.getByText('완료', { exact: true }).count(), 0);
          await guide.screenshot({ path: join(outputDir, 'speech-guide-retry.png'), animations: 'disabled' });
          await retry.click();
          await speechProgress.waitFor();
        }

        const statusFailure = page.waitForResponse(response => response.url().includes('/api/models/download-status') && response.status() === 503);
        speechStatusUnavailable = true;
        await statusFailure;
        assert.equal(await speechProgress.getAttribute('aria-valuenow'), '42', 'keep confirmed progress during a temporary status outage');
        speechStatusUnavailable = false;
        if (captureSpeechFlow) {
          speechProgressPercent = 99.9;
          await required.getByText('받는 중 · 99%', { exact: true }).waitFor();
          assert.equal(await speechProgress.getAttribute('aria-valuenow'), '99.9');
        }
        if (activeSpeechDownload) {
          modelsReady = true;
          await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
          await waitState('ready');
          assert.ok(await speechProgress.isVisible());
          assert.equal(await guide.getByText('준비가 끝났습니다', { exact: true }).count(), 0);
        }
        speechDownloadStatus = 'completed';
        if (captureSpeechFlow) {
          await required.getByText('모델을 받았습니다. 분석 준비 상태를 확인하고 있습니다.', { exact: true }).waitFor();
          assert.equal(await guide.getByText('준비가 끝났습니다', { exact: true }).count(), 0);
          assert.equal(await required.getByText('완료', { exact: true }).count(), 0);
          assert.equal(await speechProgress.count(), 0);
          assert.ok(await guide.evaluate(element => element.contains(document.activeElement)));

          gpuUnavailable = true;
          await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
          await required.getByText('완료', { exact: true }).waitFor();
          assert.ok(await required.locator('svg[aria-hidden="true"]').isVisible());
          assert.equal(await required.getByRole('button').count(), 0, 'the model is installed but the whole setup cannot finish');
          await guide.getByRole('button', { name: '분석 장치 설정', exact: true }).waitFor();
          assert.doesNotMatch(await guide.innerText(), /GPU를 쓸 수 없습니다|CPU로 바꿔 주세요/);
          await guide.screenshot({ path: join(outputDir, 'speech-installed-device-blocked.png'), animations: 'disabled' });

          summaryInstalled = true;
          await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
          await optional.getByText('완료', { exact: true }).waitFor();
          modelInventoryUnavailable = true;
          await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
          await optional.getByText('확인 중', { exact: true }).waitFor();
          assert.equal(await required.getByText('완료', { exact: true }).count(), 0, 'failed inventory reads never display a cached completion');
          modelInventoryUnavailable = false;
          summaryInstalled = false;
          gpuUnavailable = false;
        }
        if (resumeSpeechDownload) {
          const retry = required.getByRole('button', { name: '음성 인식 모델 다시 받기', exact: true });
          assert.equal(await retry.count(), 0, 'give automatic readiness verification time to finish');
          await retry.click();
          await speechProgress.waitFor();
          speechDownloadStatus = 'completed';
        }
        modelsReady = true;
        await required.getByText('준비가 끝났습니다', { exact: true }).waitFor();
        await completeSetup.waitFor();
        assert.equal(await required.getByRole('button', { name: /음성 인식 모델 .*받기/ }).count(), 0);
        assert.equal(await footerClose.count(), 0);
        assert.equal(await fileDownloadWarning.count(), 0, 'stale busy activity must not warn after preparation completes');
        assert.equal(await speechProgress.count(), 0);
        assert.equal(await settings.count(), 0);
        await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '완료');
        if (captureSpeechFlow) {
          await optional.getByRole('button', { name: '기록 정리 모델 받기', exact: true }).focus();
          summaryInstalled = true;
          // A different client completed the download while the guide stayed open.
          await optional.getByText('완료', { exact: true }).waitFor();
          assert.ok(await optional.locator('svg[aria-hidden="true"]').isVisible());
          assert.equal(await optional.getByRole('button').count(), 0, 'installed inventory replaces the optional model receive action');
          await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '완료');
          await guide.screenshot({ path: join(outputDir, 'setup-models-installed.png'), animations: 'disabled' });
          await guide.screenshot({ path: join(outputDir, 'speech-guide-03-ready.png'), animations: 'disabled' });
          await setLayout(760);
          assert.ok(await guide.evaluate(element => element.scrollWidth <= element.clientWidth));
          assert.ok(await completeSetup.isVisible());
          await guide.screenshot({ path: join(outputDir, 'speech-guide-03-ready-760.png'), animations: 'disabled' });
        }

        await page.keyboard.press('Enter');
        await guide.waitFor({ state: 'hidden' });
        await waitState('ready');
        assert.ok(await page.locator('#meeting-file-drop').isVisible());
        assert.equal(speechDownloadRequests, resumeSpeechDownload || retrySpeechDownload ? 2 : 1);
        console.log('ok - ' + scenario + ' downloads and completes in the guide');
      }
      if (scenario === 'engine-off') {
        const install = row.getByRole('button', { name: '연결 프로그램 설치', exact: true });
        const verify = row.getByRole('button', { name: '연결 확인', exact: true });
        assert.doesNotMatch(await row.innerText(), /Windows 보안 경고/, 'the file warning belongs with the download action');
        await install.click();
        await guide.getByText('이미 설치했나요?', { exact: true }).waitFor();
        const firstStep = guide.getByRole('region', { name: '설치 파일을 받아 실행해 주세요' });
        await firstStep.getByRole('button', { name: '파일 받기', exact: true }).waitFor();
        await firstStep.getByText('서명되지 않은 시험용 설치 파일입니다. Windows 보안 경고가 나올 수 있습니다.', { exact: true }).waitFor();
        await page.screenshot({ path: join(outputDir, 'first-install-guide-1280.png') });
        await page.keyboard.press('Escape');
        await guide.waitFor({ state: 'hidden' });
        assert.deepEqual(await installerClicks(), []);
        assert.equal(await page.locator('#meeting-file-drop').isVisible(), true, 'the upload area remains present while setup is pending');
        const probesBeforeClick = engineProbes;
        await verify.click();
        await waitState('unreachable');
        await row.getByRole('button', { name: '설치 안내', exact: true }).click();
        await firstStep.getByRole('button', { name: '파일 받기', exact: true }).waitFor();
        assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0,
          'the first failed check can open installation help on the writer');
        assert.deepEqual(await installerClicks(), [], 'opening help never downloads a file');
        await page.keyboard.press('Escape');
        await guide.waitFor({ state: 'hidden' });
        engineOff = false;
        engineVersion = latestVersion;
        await row.getByRole('button', { name: '다시 확인', exact: true }).click();
        await waitState('ready');
        assert.ok(engineProbes > probesBeforeClick, '연결 확인 checks the engine before reporting readiness');
        assert.equal(await verify.count(), 0);
        assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '주간 업무 회의');
      }
      if (scenario === 'incompatible') {
        await row.getByRole('button', { name: '문제해결', exact: true }).click();
        const settings = page.getByRole('dialog', { name: '설정', exact: true });
        assert.equal(pairingStarts, 0, 'the browser does not attempt automatic pairing on an incompatible engine');
        if (fallbackUrl) {
          const openUpdate = settings.getByRole('button', { name: '업데이트 안내', exact: true });
          const updateGuide = page.getByRole('dialog', { name: /연결 업데이트$/ });
          const confirm = updateGuide.getByRole('checkbox');
          const getInstaller = updateGuide.getByRole('button', { name: '설치 파일 받기', exact: true });
          await openUpdate.click();
          await updateGuide.getByText('새 분석을 시작하려면 업데이트가 필요합니다.', { exact: true }).waitFor();
          await confirm.check();
          await page.keyboard.press('Escape');
          await updateGuide.waitFor({ state: 'hidden' });
          await openUpdate.click();
          await confirm.waitFor();
          assert.equal(await confirm.isChecked(), false, 'reopening does not reuse consent');
          assert.equal(await getInstaller.isDisabled(), true);
          assert.deepEqual(await installerClicks(), []);
          await confirm.check();
          const probeRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/probe');
          let releaseProbe;
          probeGate = new Promise(resolve => { releaseProbe = resolve; });
          try {
            await page.evaluate(() => window.dispatchEvent(new Event('focus')));
            await probeRequest;
            assert.equal(await confirm.isChecked(), true, 'a background probe preserves confirmed work status for the same installer');
            await getInstaller.click();
          } finally {
            probeGate = undefined;
            releaseProbe();
          }
          await updateGuide.getByRole('button', { name: '다시 받기', exact: true }).waitFor();
          assert.deepEqual(await installerClicks(), [fallbackUrl], 'metadata failure only offers the configured installer');
          assert.equal(activityRequests, 0, 'an unauthenticated guide uses explicit confirmation without contacting the engine');
          await page.screenshot({ path: join(outputDir, 'required-update-fallback-1280.png') });
          await page.keyboard.press('Escape');
          await updateGuide.waitFor({ state: 'hidden' });
        } else {
          await settings.getByRole('button', { name: '문의 연락처 보기', exact: true }).waitFor();
          assert.equal(await settings.getByRole('button', { name: '설치 파일 문의' }).count(), 0);
          assert.equal(await settings.getByRole('button', { name: '업데이트 안내', exact: true }).count(), 0);
          assert.deepEqual(await installerClicks(), []);
        }
        await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
        assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '주간 업무 회의');
        apiContractVersion = 1;
        engineVersion = latestVersion;
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await waitState('ready');
      }
    }
    report.scenarios.push(result);
    await context.close();
  }
  assert.deepEqual(report.errors, []);
  console.log('ok - engine-update UI, mandatory update fallback, consent reset, first-install model steps and 1280/760 layout');
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    console.log(`Closing this simulation's Vite server PID ${server.pid}; no persistent dev server to restore.`);
    const cleanupExit = await new Promise(resolveExit => {
      const killer = spawn('taskkill.exe', ['/pid', String(server.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      killer.on('exit', resolveExit);
      killer.on('error', () => resolveExit(-1));
    });
    report.server.cleanupExit = cleanupExit;
    if (cleanupExit !== 0) console.error(`Vite cleanup needs permission for this simulation's PID ${server.pid}.`);
    server.stdout.destroy();
    server.stderr.destroy();
    server.unref();
  }
  await writeFile(join(outputDir, 'simulation-report.json'), JSON.stringify(report, null, 2));
}
