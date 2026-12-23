import './playwrightBrowsers.mjs';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import tailwind from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { assertNoDialogScroll } from './dialogLayout.mjs';

// Bundle the actual component in memory. No server, remote release or executable.
const entry = resolve('review-fixture.jsx').replaceAll('\\', '/');
const { output } = await build({
  configFile: false, publicDir: false, logLevel: 'error',
  plugins: [tailwind(), {
    name: 'review-fixture',
    resolveId(id) { if (id === entry) return entry; },
    load(id) {
      if (id === entry) return `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { DesktopDownloadButton } from './src/DesktopInstallDownload';
        import './src/index.css';
        const available = {status:'available',reviewTrial:true,reviewTrialBytes:4,release:{commit:'a'.repeat(40),bytes:4,downloadUrl:'/downloads/lmo_audio_install_fixture.zip'}};
        const loadRelease = signal => new Promise(resolve => {
          const mode = window.lookupModes.shift() ?? 'available';
          const finish = result => { if (!signal.aborted) resolve(result); };
          if (mode === 'delayed') window.finishLookup = () => finish(available);
          else if (mode === 'available-no-review') finish({...available,reviewTrial:false});
          else finish(mode === 'available' ? available : {status:mode});
        });
        const zipRequest = async () => {
          window.zipRequests++;
          const mode = window.zipMode;
          if (mode === 'offline') throw new Error('fixture offline');
          if (mode === 'wrong-response') return new Response('bad', { status:503 });
          const body = new ReadableStream({start(controller) {
            controller.enqueue(new Uint8Array([1,2]));
            window.finishZipBody = () => {
              if (mode === 'failure') controller.error(new Error('interrupted'));
              else { if (mode !== 'short') controller.enqueue(new Uint8Array([3,4])); controller.close(); }
            };
          }, cancel() { window.zipCancelled++; }});
          return new Response(body,{headers:{'content-type':'application/octet-stream','content-length':'4','content-disposition':'attachment; filename="fixture.zip"'}});
        };
        createRoot(document.getElementById('root')).render(<DesktopDownloadButton platform="Windows"
          loadRelease={loadRelease} zipRequest={zipRequest} />);
      `;
    },
  }],
  build: { write: false, minify: false, rolldownOptions: { input: entry } },
});
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const origin = 'https://fixture.invalid/';
  let scenario = 'wrong';
  let requests = 0;
  let windows = 0;
  context.on('page', () => windows++);
  await context.route('**/*', async route => {
    const req = route.request();
    if (req.url() === origin) return route.fulfill({ contentType: 'text/html', body: '<title>LMO Review fixture</title><div id="root"></div>' });
    if (req.url() === origin + 'fonts/pretendard/PretendardVariable.woff2') return route.fulfill({
      path: resolve('public/fonts/pretendard/PretendardVariable.woff2'), contentType: 'font/woff2',
    });
    if (req.url() !== origin + 'downloads/review-test') return route.abort();
    assert.equal(req.method(), 'POST');
    assert.equal(req.headers().origin, 'https://fixture.invalid');
    const headers = await req.allHeaders();
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
    assert.equal(req.postData(), 'password=fixture');
    assert.match(req.headers()['content-type'], /^application\/x-www-form-urlencoded/);
    requests++;
    if (scenario === 'offline') return route.abort();
    if (scenario === 'pending') return;
    if (scenario === 'success') return route.fulfill({ body: 'fake', headers: {
      'content-type': 'application/octet-stream', 'content-length': '4',
      'content-disposition': 'attachment; filename="LMO_Review_Test_x64.exe"',
    } });
    return route.fulfill({ status: scenario === 'wrong' ? 403 : scenario === 'html' ? 200 : 404, body: 'mock' });
  });
  await context.addCookies([{ url: origin, name: 'fixture', value: 'must-not-send' }]);
  await page.goto(origin);
  assert.equal(await page.title(), 'LMO Review fixture');
  await page.evaluate(() => {
    window.saves = [];
    window.zipRequests = 0;
    window.zipCancelled = 0;
    window.zipMode = 'known';
    window.lookupModes = ['delayed'];
    HTMLAnchorElement.prototype.click = function () { window.saves.push([this.download, this.protocol]); };
    const originalFetch = window.fetch.bind(window);
    window.trialBodyMode = 'immediate';
    window.cancelledBodies = 0;
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (response.status !== 200 || response.headers.get('content-type') !== 'application/octet-stream'
          || window.trialBodyMode === 'immediate') return response;
      const data = new Uint8Array(await response.arrayBuffer());
      const headers = new Headers(response.headers);
      const mode = window.trialBodyMode;
      if (mode === 'unknown') headers.delete('content-length');
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(data.slice(0, 2));
          window.finishTrialBody = () => {
            if (mode === 'failure') controller.error(new Error('fixture interrupted'));
            else {
              if (mode !== 'short') controller.enqueue(data.slice(2));
              controller.close();
            }
          };
        },
        cancel() { window.cancelledBodies++; },
      });
      return new Response(body, { headers, status: response.status });
    };
  });
  for (const asset of output) {
    if (asset.fileName.endsWith('.css')) await page.addStyleTag({ content: asset.source });
    if (asset.type === 'chunk' && asset.isEntry) await page.addScriptTag({ type: 'module', content: asset.code });
  }
  const button = name => page.getByRole('button', { name, exact: true });
  const open = button('LMO 심사 지원 시스템 다운로드');
  const input = page.getByLabel('다운로드 비밀번호');
  const submit = button('다운로드');
  const dialog = page.getByRole('dialog');
  const zipSection = dialog.locator('section').filter({ has: page.getByRole('heading', { name: '회의록 데스크톱 앱' }) });
  const reviewSection = dialog.locator('section').filter({ has: page.getByRole('heading', { name: 'LMO 심사 지원 시스템' }) });
  const zip = dialog.getByRole('button', { name: '회의록 데스크톱 앱 ZIP 다운로드', exact: true });
  const zipProgress = dialog.getByRole('progressbar', { name: '회의록 ZIP 다운로드 진행률' });
  const zipStop = dialog.getByRole('button', { name: '회의록 ZIP 다운로드 중지' });
  const progress = page.getByRole('progressbar', { name: 'LMO Review 다운로드 진행률' });
  const stop = button('다운로드 중지');
  const setBody = mode => page.evaluate(mode => { window.trialBodyMode = mode; }, mode);
  const finishBody = () => page.evaluate(() => window.finishTrialBody());
  const screenshot = async name => {
    if (process.env.QA_OUTPUT_DIR) {
      await page.mouse.move(0,0);
      await dialog.screenshot({ path: resolve(process.env.QA_OUTPUT_DIR, `${name}.png`), animations: 'disabled' });
    }
  };
  await button('PC 버전 받기').click();
  await zipSection.getByText('다운로드 정보 확인 중', { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  const loadingSize = await dialog.boundingBox();
  assert.equal(await open.isDisabled(), true);
  await screenshot('desktop-loading');
  await page.evaluate(() => window.finishLookup());
  await zip.and(page.locator(':enabled')).waitFor();
  await open.waitFor();
  const size = await dialog.boundingBox();
  assert.deepEqual(size, loadingSize, 'loading both rows does not move or resize the dialog');
  await zipSection.getByText('ZIP · 1 MB', { exact: true }).waitFor();
  await reviewSection.getByText('EXE · 1 MB · 비밀번호 필요', { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/64비트/).count(), 0);
  assert.equal(await dialog.getByText('시험용', { exact: true }).count(), 0);
  assert.equal(await dialog.getByText(/웹 회의록은 자동으로/).count(), 0);
  assert.equal(await dialog.getAttribute('aria-describedby'), null);
  const initialButton = await open.boundingBox();
  const initialHeading = await dialog.getByRole('heading', { name: 'LMO 심사 지원 시스템' }).boundingBox();
  const assertStable = async () => {
    assert.deepEqual(await dialog.boundingBox(), size, 'dialog dimensions and position remain stable');
    assert.deepEqual(await dialog.getByRole('heading', { name: 'LMO 심사 지원 시스템' }).boundingBox(), initialHeading);
    await assertNoDialogScroll(dialog);
  };
  await screenshot('review-ready');
  await zip.click();
  await zipProgress.waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="회의록 ZIP 다운로드 진행률"]')?.getAttribute('aria-valuenow') === '50');
  await assertStable();
  await screenshot('desktop-progress');
  await zipStop.click();
  await zip.waitFor();
  assert.equal(await page.evaluate(() => window.zipCancelled), 1);
  assert.equal(await page.evaluate(() => window.saves.length), 0);
  await zip.click();
  await zipProgress.waitFor();
  await open.click();
  await input.fill('fixture');
  await page.evaluate(() => window.finishZipBody());
  await zip.waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await input.evaluate(el => el === document.activeElement), true, 'ZIP completion keeps Review password focus');
  assert.equal(await input.inputValue(), 'fixture');
  await button('취소').click();
  assert.deepEqual(await page.evaluate(() => window.saves), [['LMO_PC_aaaaaaaa.zip','blob:']]);
  await page.evaluate(() => { window.saves = []; });
  for (const [mode, text] of [['offline','연결을 확인하고 다시 시도해 주세요.'],['wrong-response','지금은 다운로드할 수 없습니다.'],['short','파일을 다시 받아 주세요.'],['failure','연결을 확인하고 다시 시도해 주세요.']]) {
    await page.evaluate(mode => { window.zipMode = mode; }, mode);
    await zip.click();
    if (mode === 'short' || mode === 'failure') {
      await zipProgress.waitFor();
      await page.evaluate(() => window.finishZipBody());
    }
    await dialog.getByText(text, { exact:true }).waitFor();
    await zip.waitFor();
    await assertStable();
  }
  await page.evaluate(() => { window.zipMode = 'known'; });
  await open.click();
  assert.ok(await input.evaluate(field => field.classList.contains('input-field') && field === document.activeElement));
  await assertStable();
  assert.deepEqual(await submit.boundingBox(), initialButton, 'download button stays in place');
  assert.equal(await submit.isVisible(), true);
  await screenshot('review-password');
  for (const [mode, message] of [['wrong','비밀번호가 맞지 않습니다.'], ['missing','지금은 다운로드할 수 없습니다.'],
    ['html','지금은 다운로드할 수 없습니다.'], ['offline','연결을 확인하고 다시 시도해 주세요.']]) {
    scenario = mode;
    await input.fill('fixture');
    if (mode === 'wrong') await input.press('Enter');
    else await submit.click();
    await reviewSection.getByText(message, { exact: true }).waitFor();
    assert.equal(await input.inputValue(), '');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '다운로드 비밀번호');
    await assertStable();
    if (mode === 'wrong') await screenshot('review-error');
  }
  assert.deepEqual(await page.evaluate(() => window.saves), []);
  await zip.click();
  await zipProgress.waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="회의록 ZIP 다운로드 진행률"]')?.getAttribute('aria-valuenow') === '50');
  scenario = 'success';
  for (const mode of ['known', 'unknown']) {
    if (mode === 'unknown') {
      await open.click();
    }
    await setBody(mode);
    await input.fill('fixture');
    await submit.click();
    await progress.waitFor();
    assert.equal(await input.count(), 0, 'verified download hides the password field');
    await stop.waitFor();
    assert.equal(await progress.getAttribute('aria-valuenow'), mode === 'known' ? '50' : null);
    await assertStable();
    await screenshot(`review-progress-${mode}`);
    if (mode === 'known') {
      const stopStyle = locator => locator.evaluate(el => {
        const css = getComputedStyle(el);
        return {width:el.offsetWidth,height:el.offsetHeight,background:css.backgroundColor,color:css.color,border:css.borderColor,radius:css.borderRadius,icon:el.querySelector('svg')?.getAttribute('class'),text:el.textContent.trim()};
      });
      await page.mouse.move(0,0);
      await page.waitForTimeout(200);
      assert.deepEqual(await stopStyle(zipStop),await stopStyle(stop),'both stop buttons use the same normal style');
      await zipStop.hover();
      await page.waitForTimeout(200);
      const zipHover = await stopStyle(zipStop);
      await stop.hover();
      await page.waitForTimeout(200);
      assert.deepEqual(zipHover,await stopStyle(stop),'both stop buttons use the same hover style');
      await screenshot('both-progress-1280');
      await zipStop.click();
      assert.equal(await progress.isVisible(), true);
    }
    await finishBody();
    await open.waitFor();
    assert.deepEqual(await page.evaluate(() => window.saves), Array(mode === 'unknown' ? 2 : 1).fill(['LMO_Review_Test_x64.exe','blob:']));
    await assertStable();
  }
  await screenshot('review-complete');
  for (const mode of ['short', 'failure']) {
    await open.click();
    await setBody(mode);
    await input.fill('fixture');
    await submit.click();
    await progress.waitFor();
    await finishBody();
    await input.waitFor();
    await reviewSection.getByText(mode === 'short' ? '파일을 다시 받아 주세요.' : '연결을 확인하고 다시 시도해 주세요.', { exact: true }).waitFor();
    await assertStable();
    await button('취소').click();
  }
  await open.click();
  await setBody('known');
  await input.fill('fixture');
  await submit.click();
  await progress.waitFor();
  await stop.click();
  await open.waitFor();
  await reviewSection.getByText('다운로드를 중지했습니다.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.cancelledBodies), 1);
  assert.equal(await page.evaluate(() => window.saves.length), 2);
  await assertStable();
  await screenshot('review-stopped');
  await open.click();
  await setBody('known');
  await input.fill('fixture');
  await submit.click();
  await progress.waitFor();
  await button('PC 버전 안내 닫기').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.cancelledBodies), 2, 'closing during a download cancels the body');
  assert.equal(await page.evaluate(() => window.saves.length), 2);
  await button('PC 버전 받기').click();
  await open.waitFor();
  scenario = 'pending';
  for (const action of ['취소','PC 버전 안내 닫기']) {
    await open.click();
    await input.fill('fixture');
    const sent = page.waitForRequest(origin + 'downloads/review-test');
    await submit.click();
    await sent;
    assert.ok(await button('확인 중…').isDisabled());
    const aborted = page.waitForEvent('requestfailed', r => r.url().endsWith('/review-test'));
    await button(action).click();
    await aborted;
  }
  assert.equal(requests, 12);
  // A narrow viewport must reserve the same space across all three stages as well.
  for (const width of [600, 390, 360]) {
    await page.setViewportSize({ width, height: 680 });
    await button('PC 버전 받기').click();
    await zip.and(page.locator(':enabled')).waitFor();
    await open.waitFor();
    const narrowSize = await dialog.boundingBox();
    const narrowButton = await open.boundingBox();
    const zipButton = await zip.boundingBox();
    assert.equal(zipButton.x + zipButton.width, narrowButton.x + narrowButton.width, 'download buttons share the right alignment');
    await zip.click();
    await zipProgress.waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="회의록 ZIP 다운로드 진행률"]')?.getAttribute('aria-valuenow') === '50');
    assert.deepEqual(await dialog.boundingBox(), narrowSize);
    await screenshot(`desktop-progress-${width}`);
    await open.click();
    assert.deepEqual(await dialog.boundingBox(), narrowSize);
    assert.deepEqual(await submit.boundingBox(), narrowButton);
    await input.fill('fixture');
    scenario = 'success';
    await setBody('known');
    await submit.click();
    await progress.waitFor();
    assert.deepEqual(await dialog.boundingBox(), narrowSize);
    await assertNoDialogScroll(dialog);
    await screenshot(`both-progress-${width}`);
    await zipStop.click();
    assert.equal(await progress.isVisible(), true, 'stopping ZIP does not stop Review');
    await stop.click();
    await open.waitFor();
    assert.deepEqual(await dialog.boundingBox(), narrowSize);
    await button('PC 버전 안내 닫기').click();
  }
  for (const mode of ['error', 'unpublished', 'available-no-review']) {
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.evaluate(mode => { window.lookupModes = [mode, 'delayed']; }, mode);
    await button('PC 버전 받기').click();
    if (mode === 'available-no-review') {
      await zip.and(page.locator(':enabled')).waitFor();
      assert.equal(await open.isDisabled(), true, 'unavailable trial is visible with its action disabled');
      await screenshot('desktop-no-review');
    } else {
      const retry = dialog.getByRole('button', { name: '다시 확인', exact: true });
      await retry.waitFor();
      assert.deepEqual(await dialog.boundingBox(), size, 'unavailable ZIP preserves both rows and dialog size');
      assert.equal(await open.isDisabled(), true);
      await screenshot(`desktop-${mode}`);
      await retry.click();
      await zipSection.getByText('다운로드 정보 확인 중', { exact: true }).waitFor();
      assert.deepEqual(await dialog.boundingBox(), size);
      await page.evaluate(() => window.finishLookup());
      await zip.and(page.locator(':enabled')).waitFor();
      assert.deepEqual(await dialog.boundingBox(), size);
      assert.equal(await open.isDisabled(), false);
    }
    await button('PC 버전 안내 닫기').click();
  }
  assert.equal(await page.evaluate(() => window.zipRequests), 10);
  assert.equal(windows, 0);
  assert.equal(page.url(), origin);
  console.log('Review trial passed: stable 1280/600/390/360px layout, inline errors, streamed and indeterminate progress, retry, stop, cancel, close, no popup');
} finally {
  await browser.close();
}
