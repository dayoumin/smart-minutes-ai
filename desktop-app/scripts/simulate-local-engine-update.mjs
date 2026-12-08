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
  for (const scenario of ['old', 'old-unpaired', 'latest', 'newer', 'metadata-unavailable', 'engine-off', 'browser-blocked']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => report.errors.push(error.message));
    let engineVersion = scenario === 'latest' ? latestVersion : scenario === 'newer' ? '0.1.11-beta-20261022' : '0.1.9-beta-20261020';
    let engineOff = scenario === 'engine-off';
    let modelsReady = true;
    let engineProbes = 0;
    let manifestRequests = 0;
    const origin = new URL(appUrl).origin;
    await page.addInitScript(({ blocked, downloadPath }) => {
      localStorage.setItem('localProcessingIntroSeen', '1');
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = descriptor => descriptor?.name === 'loopback-network'
        ? Promise.resolve({ state: blocked ? 'denied' : 'granted' }) : query(descriptor);
      // Assert the integration targets its own installer without downloading an EXE here.
      window.simulatedInstallerClicks = [];
      document.addEventListener('click', event => {
        if (event.target instanceof HTMLAnchorElement && event.target.pathname === downloadPath) {
          event.preventDefault();
          window.simulatedInstallerClicks.push(event.target.href);
        }
      }, true);
    }, { blocked: scenario === 'browser-blocked', downloadPath });
    await page.route('**/downloads/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/downloads/engine-beta.json') {
        manifestRequests += 1;
        assert.equal(request.headers().authorization, undefined, 'no engine credential goes to the website');
        return route.fulfill({ status: scenario === 'metadata-unavailable' ? 503 : 200, contentType: 'application/json',
          body: JSON.stringify({ engineVersion: latestVersion, origin, downloadPath, bytes: 442841356, signed: false, testRelease: true,
            sha256: 'dca637330e3f010d346b9d60ea426e50fb59cab304266c3ef026b776a9979f6b' }) });
      }
      return route.abort();
    });
    const grant = { session_token: 'engine-update-simulation-token', expires_at: Math.floor(Date.now() / 1000) + 300,
      capabilities: ['analysis', 'model-management', 'meeting-storage', 'export'] };
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/probe') engineProbes += 1;
      if (engineOff || scenario === 'browser-blocked') return route.abort('connectionrefused');
      if (path === '/api/probe') return json({ product_id: 'barorok-local-engine', engine_version: engineVersion,
        api_contract_version: 1, capabilities: grant.capabilities, auth_state: 'pairing-required', pairing_available: true,
        ...(scenario === 'old-unpaired' ? {} : { pairing_mode: 'browser-connection' }), update_required: false });
      if (path === '/api/pair/start') return json({ mode: 'browser-connection', pairing_id: 'update-simulation', expires_in_seconds: 120 });
      if (path === '/api/pair/complete' || path === '/api/session/renew') return json(grant);
      if (path === '/api/models/status') return json({ ready: modelsReady, models: [{ key: 'stt_faster_whisper',
        label: '음성 인식', required: true, installed: modelsReady, downloadable: true }], errors: [] });
      if (path === '/api/analyze/draft-statuses') return json({ drafts: [] });
      if (path === '/api/settings') return json({ diarization_generate_during_analysis: false });
      if (path === '/api/update-activity') return json({ busy: false });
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
      : scenario === 'engine-off' ? 'intro' : 'ready';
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
      await guide.getByText(`설치 버전 ${engineVersion} → 새 버전 ${latestVersion}`, { exact: true }).waitFor();
      await installerWarning.waitFor();
      assert.deepEqual(await installerClicks(), [], 'opening the guide never starts a download');
      await page.screenshot({ path: join(outputDir, 'update-guide-1280.png'), fullPage: true });
      await receive.click();
      await guide.getByRole('button', { name: '다운로드 요청됨', exact: true }).waitFor();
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
      if (scenario === 'engine-off') {
        const install = row.getByRole('button', { name: '설치', exact: true });
        const verify = row.getByRole('button', { name: '설치 완료', exact: true });
        assert.doesNotMatch(await row.innerText(), /Windows 보안 경고/, 'the file warning belongs with the download action');
        await install.click();
        await guide.getByText(/웹으로 돌아와 ‘설치 완료’를 누르세요\./).waitFor();
        await installerWarning.waitFor();
        await page.screenshot({ path: join(outputDir, 'first-install-guide-1280.png') });
        await page.keyboard.press('Escape');
        await guide.waitFor({ state: 'hidden' });
        assert.deepEqual(await installerClicks(), []);
        assert.equal(await page.locator('#meeting-file-drop').isVisible(), true, 'the upload area remains present while setup is pending');
        const probesBeforeClick = engineProbes;
        engineOff = false;
        engineVersion = latestVersion;
        await verify.click();
        await waitState('ready');
        assert.ok(engineProbes > probesBeforeClick, '설치 완료 checks the engine before reporting readiness');
        assert.equal(await verify.count(), 0);
        assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '주간 업무 회의');
      }
    }
    report.scenarios.push(result);
    await context.close();
  }
  assert.deepEqual(report.errors, []);
  console.log('ok - seven engine-update UI scenarios, explicit installer action, model priority, install confirmation and 1280/760 layout');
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
