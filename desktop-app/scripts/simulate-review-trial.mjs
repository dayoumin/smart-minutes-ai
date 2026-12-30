import './playwrightBrowsers.mjs';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import tailwind from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { assertNoDialogScroll } from './dialogLayout.mjs';

// Bundle the actual component in memory. No server, remote release or executable.
const entry = resolve('review-fixture.jsx').replaceAll('\\', '/');
const pagesOrigin = 'https://nifs-lmo.pages.dev';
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
        const available = {status:'available',reviewTrial:true,reviewTrialBytes:4,release:{commit:'a'.repeat(40),generatedAt:'2026-12-08T16:00:00Z',version:'0.4.0',sha256:'b'.repeat(64),bytes:4,downloadUrl:'/downloads/lmo_audio_install_fixture.zip'}};
        const loadRelease = signal => new Promise(resolve => {
          const mode = window.lookupModes.shift() ?? 'available';
          const finish = result => { if (!signal.aborted) resolve(result); };
          if (mode === 'delayed') window.finishLookup = () => finish(available);
          else if (mode === 'large') finish({...available,reviewTrialBytes:235000000,release:{...available.release,sha256:'c'.repeat(64),bytes:518000000}});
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
          loadRelease={location.origin === ${JSON.stringify(pagesOrigin)} ? undefined : loadRelease} zipRequest={zipRequest} />);
      `;
    },
  }],
  build: { write: false, minify: false, rolldownOptions: { input: entry } },
});
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    window.stopCues = 0;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      if (this.classList.contains('download-stop-symbol')) window.stopCues++;
      return animate.apply(this, args);
    };
  });
  const origin = 'https://fixture.invalid/';
  let scenario = 'wrong';
  let requests = 0;
  let pagesLookups = 0;
  let pagesVersion;
  let pagesReviewVersion;
  let pagesReviewBuiltAt = '2026-12-28T22:15:00Z';
  let windows = 0;
  context.on('page', () => windows++);
  await context.route('**/*', async route => {
    const req = route.request();
    if (req.url() === origin || req.url() === pagesOrigin + '/') return route.fulfill({ contentType: 'text/html', body: '<title>LMO Review fixture</title><div id="root"></div>' });
    if (req.url() === pagesOrigin + '/downloads/desktop-install-beta.json') {
      assert.equal(req.method(), 'GET');
      pagesLookups++;
      const commit = 'a'.repeat(40);
      return route.fulfill({ json: { schemaVersion:1, type:'portable-install', commit, generatedAt:'2026-12-15T13:11:42Z', version:pagesVersion,
        origin:'https://barorok.ecomarin.workers.dev', downloadPath:`/downloads/lmo_audio_install_${commit}.zip`, bytes:518000000, sha256:'b'.repeat(64) },
        headers: { 'X-Review-Trial':'available', 'X-Review-Trial-Bytes':'231000000',
          ...(pagesReviewVersion ? { 'X-Review-Trial-Version':pagesReviewVersion, 'X-Review-Trial-Built-At':pagesReviewBuiltAt } : {}) } });
    }
    if (req.url() === pagesOrigin + '/downloads/review-test') {
      assert.equal(req.method(), 'POST');
      assert.equal(req.postData(), 'password=fixture');
      pagesReviewBuiltAt = '2026-12-29T22:15:00Z';
      return route.fulfill({ body: 'mock', headers: {
        'content-type': 'application/octet-stream', 'content-length': '4',
        'content-disposition': 'attachment; filename="LMO_Review_0.3.7_x64-setup.exe"',
        'X-Review-Trial-Version': '0.3.7', 'X-Review-Trial-Built-At': pagesReviewBuiltAt,
      } });
    }
    if ([origin, pagesOrigin + '/'].some(site => req.url() === site + 'fonts/pretendard/PretendardVariable.woff2')) return route.fulfill({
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
      'content-disposition': 'attachment; filename="LMO_Review_0.3.3_x64-setup.exe"',
    } });
    return route.fulfill({ status: scenario === 'wrong' ? 403 : scenario === 'html' ? 200 : 404, body: 'mock' });
  });
  await context.addCookies([{ url: origin, name: 'fixture', value: 'must-not-send' }]);
  await page.goto(origin);
  assert.equal(await page.title(), 'LMO Review fixture');
  const mountFixture = async () => {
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
  };
  await mountFixture();
  const button = name => page.getByRole('button', { name, exact: true });
  const open = page.getByRole('button', { name: /^LMO 심사지원 PC앱 (다운로드|다시 받기)$/ });
  const input = page.getByLabel('다운로드 비밀번호');
  const submit = button('다운로드');
  const dialog = page.getByRole('dialog');
  const zipSection = dialog.locator('section').filter({ has: page.getByRole('heading', { name: '회의록 PC앱', exact: true }) });
  const reviewSection = dialog.locator('section').filter({ has: page.getByRole('heading', { name: 'LMO 심사지원 PC앱', exact: true }) });
  const zip = dialog.getByRole('button', { name: /^회의록 PC앱 ZIP (다운로드|다시 받기)$/ });
  const zipProgress = dialog.getByRole('progressbar', { name: '회의록 PC앱 ZIP 다운로드 진행률' });
  const zipStop = dialog.getByRole('button', { name: '회의록 PC앱 ZIP 다운로드 중지' });
  const progress = page.getByRole('progressbar', { name: 'LMO 심사지원 PC앱 다운로드 진행률' });
  const stop = button('LMO 심사지원 PC앱 다운로드 중지');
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
  assert.equal(await dialog.getByText('다운로드 완료', { exact: true }).count(), 0);
  const size = await dialog.boundingBox();
  assert.deepEqual(size, loadingSize, 'loading both rows does not move or resize the dialog');
  await zipSection.getByText('1 MB', { exact: true }).waitFor();
  const zipVersion = zipSection.getByText('버전 0.4.0', { exact: true });
  const zipBuildDate = zipSection.locator('time');
  await zipVersion.waitFor();
  assert.equal(await zipBuildDate.innerText(), '2026. 12. 9.', 'the build date is shown in Korean time');
  assert.equal(await zipBuildDate.getAttribute('datetime'), '2026-12-08T16:00:00Z');
  await reviewSection.getByText('1 MB', { exact: true }).waitFor();
  const reviewHelp = reviewSection.locator('.pc-download-controls p');
  assert.equal(await reviewHelp.innerText(), '받은 설치 파일을 실행하세요 / 비밀번호 필요');
  assert.equal(await reviewSection.locator('.pc-download-notice').innerText(), '');
  assert.equal(await dialog.getByText(/64비트/).count(), 0);
  assert.equal(await dialog.getByText('시험용', { exact: true }).count(), 0);
  assert.equal(await dialog.getByText(/웹 회의록은 자동으로/).count(), 0);
  assert.equal(await dialog.getAttribute('aria-describedby'), null);
  const initialButton = await open.boundingBox();
  const initialHeading = await dialog.getByRole('heading', { name: 'LMO 심사지원 PC앱', exact: true }).boundingBox();
  const assertStable = async () => {
    assert.deepEqual(await dialog.boundingBox(), size, 'dialog dimensions and position remain stable');
    assert.deepEqual(await dialog.getByRole('heading', { name: 'LMO 심사지원 PC앱', exact: true }).boundingBox(), initialHeading);
    await assertNoDialogScroll(dialog);
  };
  const assertHeadingLine = async section => {
    const title = await section.locator('.pc-download-heading h4').boundingBox();
    const metadata = await section.locator('.pc-download-heading > span').boundingBox();
    assert.ok(title && metadata && metadata.x >= title.x + title.width
      && metadata.y < title.y + title.height && metadata.y + metadata.height > title.y,
    'app name and size share the first line');
  };
  const assertCompletionLine = async section => {
    await assertHeadingLine(section);
    const status = section.locator('.pc-download-status');
    const [complete, guidance] = await status.locator(':scope > span').evaluateAll(elements => elements.map(element => {
      const {x,y,width,height} = element.getBoundingClientRect();
      return {x,y,width,height};
    }));
    assert.ok(complete && guidance && guidance.x >= complete.x + complete.width
      && Math.abs(complete.y + complete.height / 2 - guidance.y - guidance.height / 2) <= 1,
    'completion and next action share a vertically aligned line');
  };
  await assertHeadingLine(zipSection);
  await assertHeadingLine(reviewSection);
  await screenshot('review-ready');
  await zip.click();
  await zipProgress.waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="회의록 PC앱 ZIP 다운로드 진행률"]')?.getAttribute('aria-valuenow') === '50');
  await assertStable();
  await screenshot('desktop-progress');
  await zipStop.click();
  await zip.waitFor();
  assert.equal(await zipSection.getByText('다운로드 완료', { exact: true }).count(), 0);
  await zipSection.getByText('다운로드를 중지했습니다.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.zipCancelled), 1);
  assert.equal(await page.evaluate(() => window.saves.length), 0);
  await zip.click();
  await zipProgress.waitFor();
  await open.click();
  await input.fill('fixture');
  await page.evaluate(() => window.finishZipBody());
  await zip.waitFor();
  await zipSection.getByText('다운로드 완료', { exact: true }).waitFor();
  assert.equal(await zip.innerText(), '다시 받기');
  assert.match(await zipSection.getByRole('status', { name: '회의록 PC앱 다운로드 상태' }).innerText(), /다운로드 완료\s*· 다운로드 목록을 확인하세요\./);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await input.evaluate(el => el === document.activeElement), true, 'ZIP completion keeps Review password focus');
  assert.equal(await input.inputValue(), 'fixture');
  await button('취소').click();
  assert.deepEqual(await page.evaluate(() => window.saves), [['LMO_PC_aaaaaaaa.zip','blob:']]);
  await assertStable();
  await screenshot('desktop-complete');
  await page.evaluate(() => { window.saves = []; });
  for (const [mode, text] of [['offline','연결을 확인하고 다시 시도해 주세요.'],['wrong-response','지금은 다운로드할 수 없습니다.'],['short','파일을 다시 받아 주세요.'],['failure','연결을 확인하고 다시 시도해 주세요.']]) {
    await page.evaluate(mode => { window.zipMode = mode; }, mode);
    await zip.click();
    assert.equal(await zipSection.getByText('다운로드 완료', { exact: true }).count(), 0, 'a new ZIP attempt clears the previous completion');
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
    assert.equal(await input.getAttribute('aria-describedby'), 'review-error');
    assert.equal(await page.locator('#review-error').getAttribute('aria-label'), null, 'the accessible error description retains its actual message');
    assert.equal(await page.locator('#review-error').innerText(), message);
    assert.equal(await input.inputValue(), '');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '다운로드 비밀번호');
    await assertStable();
    if (mode === 'wrong') await screenshot('review-error');
  }
  assert.deepEqual(await page.evaluate(() => window.saves), []);
  await zip.click();
  await zipProgress.waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="회의록 PC앱 ZIP 다운로드 진행률"]')?.getAttribute('aria-valuenow') === '50');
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
    await reviewSection.getByText('다운로드 완료', { exact: true }).waitFor();
    await reviewSection.getByText('1 MB', { exact: true }).waitFor();
    assert.equal(await reviewSection.getByText(/비밀번호 필요/).count(), 0, 'installation guidance no longer suggests a password after the transfer');
    assert.equal(await open.innerText(), '다시 받기');
    assert.deepEqual(await page.evaluate(() => window.saves), Array(mode === 'unknown' ? 2 : 1).fill(['LMO_Review_0.3.3_x64-setup.exe','blob:']));
    await assertStable();
  }
  await screenshot('review-complete');
  // The two independent downloads may complete at different times in one dialog.
  await zip.click();
  await zipProgress.waitFor();
  assert.equal(await reviewSection.getByText('다운로드 완료', { exact: true }).count(), 1);
  await page.evaluate(() => window.finishZipBody());
  await zipSection.getByText('다운로드 완료', { exact: true }).waitFor();
  assert.equal(await dialog.getByText('다운로드 완료', { exact: true }).count(), 2);
  await assertCompletionLine(zipSection);
  await assertCompletionLine(reviewSection);
  await assertStable();
  await screenshot('both-complete');
  await button('PC 버전 안내 닫기').click();
  await button('PC 버전 받기').click();
  await zip.waitFor();
  await open.waitFor();
  assert.equal(await dialog.getByText('다운로드 완료', { exact: true }).count(), 2, 'completion survives reopening the dialog within this page');
  await assertStable();
  await screenshot('both-complete-reopened');
  await open.click();
  await button('취소').click();
  assert.equal(await reviewSection.getByText('다운로드 완료', { exact: true }).count(), 1, 'canceling password entry before a retry preserves the completed transfer');
  for (const mode of ['short', 'failure']) {
    await open.click();
    await setBody(mode);
    await input.fill('fixture');
    await submit.click();
    await progress.waitFor();
    assert.equal(await reviewSection.getByText('다운로드 완료', { exact: true }).count(), 0, 'retry clears the old review completion');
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
  assert.equal(await page.evaluate(() => window.saves.length), 3);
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
  assert.equal(await page.evaluate(() => window.saves.length), 3);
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
  for (const width of [1100, 860]) {
    const reducedMotion = width === 860;
    await page.emulateMedia({ reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
    const initialCueCount = await page.evaluate(() => window.stopCues);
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
    await page.waitForFunction(() => document.querySelector('[aria-label="회의록 PC앱 ZIP 다운로드 진행률"]')?.getAttribute('aria-valuenow') === '50');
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
    for (const [bar, control] of [[zipProgress, zipStop], [progress, stop]]) {
      const [track, action] = await Promise.all([bar.boundingBox(), control.boundingBox()]);
      assert.ok(track.x + track.width <= action.x && track.y >= action.y && track.y + track.height <= action.y + action.height,
        `progress and stop stay side by side at ${width}px`);
      assert.equal(await control.evaluate(node => node.classList.contains('btn-ghost') && getComputedStyle(node).borderTopWidth === '0px'), true);
    }
    assert.equal(await page.evaluate(() => window.stopCues), initialCueCount + (reducedMotion ? 0 : 2));
    await screenshot(`both-progress-${width}`);
    await zipStop.click();
    assert.equal(await progress.isVisible(), true, 'stopping ZIP does not stop Review');
    await stop.click();
    await open.waitFor();
    assert.deepEqual(await dialog.boundingBox(), narrowSize);
    await button('PC 버전 안내 닫기').click();
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // The completed copy must also fit at the narrowest supported size.
  await button('PC 버전 받기').click();
  await zip.and(page.locator(':enabled')).waitFor();
  await open.waitFor();
  const narrowCompleteSize = await dialog.boundingBox();
  await zip.click();
  await zipProgress.waitFor();
  await page.evaluate(() => window.finishZipBody());
  await zipSection.getByText('다운로드 완료', { exact: true }).waitFor();
  await open.click();
  await setBody('known');
  await input.fill('fixture');
  await submit.click();
  await progress.waitFor();
  await finishBody();
  await reviewSection.getByText('다운로드 완료', { exact: true }).waitFor();
  await assertCompletionLine(zipSection);
  await assertCompletionLine(reviewSection);
  assert.deepEqual(await dialog.boundingBox(), narrowCompleteSize);
  await assertNoDialogScroll(dialog);
  await screenshot('both-complete-860');
  await button('PC 버전 안내 닫기').click();
  await page.evaluate(() => { window.lookupModes = ['large']; });
  await button('PC 버전 받기').click();
  await zipSection.getByText('518 MB', { exact: true }).waitFor();
  await zipVersion.waitFor();
  assert.equal(await zipBuildDate.innerText(), '2026. 12. 9.');
  await reviewSection.getByText('235 MB', { exact: true }).waitFor();
  await assertHeadingLine(zipSection);
  await assertHeadingLine(reviewSection);
  await assertNoDialogScroll(dialog);
  await screenshot('ready-large-files-860');
  await button('PC 버전 안내 닫기').click();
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
      assert.equal(await zipVersion.count(), 0, 'unconfirmed release information is not displayed');
      assert.equal(await zipBuildDate.count(), 0);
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
  assert.equal(await page.evaluate(() => window.zipRequests), 11);
  await page.evaluate(() => { window.lookupModes = ['available']; window.zipMode = 'known'; });
  await button('PC 버전 받기').click();
  await zip.and(page.locator(':enabled')).waitFor();
  await zip.click();
  await zipProgress.waitFor();
  await page.evaluate(() => window.finishZipBody());
  await zipSection.getByText('다운로드 완료', { exact: true }).waitFor();
  await page.reload();
  await mountFixture();
  await button('PC 버전 받기').click();
  await zipSection.getByText('다운로드 정보 확인 중', { exact: true }).waitFor();
  await page.evaluate(() => window.finishLookup());
  await zip.and(page.locator(':enabled')).waitFor();
  assert.equal(await dialog.getByText('다운로드 완료', { exact: true }).count(), 0, 'refresh resets page-only completion');
  assert.equal(windows, 0);
  assert.equal(page.url(), origin);
  // The catch-all fixture route blocks cross-origin Worker requests.
  await page.goto(pagesOrigin);
  await mountFixture();
  await button('PC 버전 받기').click();
  await open.and(page.locator(':enabled')).waitFor();
  await zipBuildDate.waitFor();
  assert.equal(await zipBuildDate.innerText(), '2026. 12. 15.');
  assert.equal(await zipSection.getByText(/^버전 /).count(), 0, 'old releases show the date alone');
  const buildRows = dialog.locator('.pc-download-build-details');
  assert.equal(await buildRows.nth(1).innerText(), '', 'an older Review grant does not invent a version or a date');
  await page.evaluate(() => document.fonts.ready);
  const unversionedDialogSize = await dialog.boundingBox();
  await screenshot('desktop-app-build-date-only');
  await open.click();
  await input.waitFor({ state: 'visible' });
  pagesReviewVersion = '0.3.7';
  const newInstaller = reviewSection.locator('h4 sup').filter({ hasText: /^NEW$/ });
  const updateStatus = reviewSection.getByRole('status').filter({ hasText: /^새 심사지원 설치 파일$/ });
  const reviewComplete = reviewSection.getByText('다운로드 완료', { exact: true });
  await input.fill('fixture');
  await submit.click();
  await newInstaller.waitFor();
  const pulse = await newInstaller.evaluate(marker => {
    const animation = marker.getAnimations()[0];
    const { duration, iterations } = animation.effect.getTiming();
    animation.pause();
    animation.currentTime = duration / 2;
    const dimmed = Number(getComputedStyle(marker).opacity);
    animation.currentTime = duration * iterations;
    const settled = Number(getComputedStyle(marker).opacity);
    return { duration, iterations, dimmed, settled };
  });
  assert.deepEqual(pulse, { duration: 1600, iterations: 3, dimmed: 0.82, settled: 1 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await newInstaller.evaluate(marker => [marker.getAnimations().length, getComputedStyle(marker).opacity]), [0, '1']);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await buildRows.nth(1).getByText('버전 0.3.7', { exact: true }).waitFor();
  assert.equal(await updateStatus.count(), 1, 'the update has a screen-reader status');
  assert.equal(await reviewSection.locator('.pc-download-notice').innerText(), '', 'only the superscript announces the update visually');
  await screenshot('review-legacy-installer-replaced');
  await open.and(page.locator(':focus')).waitFor();
  assert.deepEqual(await page.evaluate(() => window.saves), []);
  const replacementViewport = page.viewportSize();
  for (const width of [1280, 1100, 860]) {
    await page.setViewportSize({ ...replacementViewport, width });
    await assertNoDialogScroll(dialog);
    assert.equal(await newInstaller.isVisible(), true);
  }
  await page.setViewportSize(replacementViewport);
  await open.click();
  await input.waitFor();
  await button('취소').click();
  await newInstaller.waitFor();
  await button('PC 버전 안내 닫기').click();
  await button('PC 버전 받기').click();
  await newInstaller.waitFor();
  await open.click();
  await input.fill('fixture');
  await submit.click();
  await reviewComplete.waitFor();
  assert.equal(await newInstaller.count(), 0, 'a successful download clears the update marker');
  assert.equal(await updateStatus.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.saves), [['LMO_Review_0.3.7_x64-setup.exe', 'blob:']]);

  pagesVersion = '0.4.0';
  pagesReviewBuiltAt = '2026-12-28T22:15:00Z';
  await page.reload();
  await mountFixture();
  await button('PC 버전 받기').click();
  await zipVersion.waitFor();
  await buildRows.nth(1).getByText('버전 0.3.7', { exact: true }).waitFor();
  assert.equal(await newInstaller.count(), 0, 'an ordinary metadata lookup does not mark the installer new');
  const reviewDate = buildRows.nth(1).locator('time');
  assert.equal(await reviewDate.innerText(), '2026. 12. 29.');
  assert.equal(await reviewDate.getAttribute('datetime'), '2026-12-28T22:15:00Z');
  await page.evaluate(() => document.fonts.ready);
  assert.deepEqual(await dialog.boundingBox(), unversionedDialogSize, 'version and date metadata do not resize the dialog');
  const headingOffsets = await buildRows.evaluateAll(rows => rows.map(row => {
    const details = row.getBoundingClientRect();
    const heading = row.previousElementSibling.getBoundingClientRect();
    return [details.x, details.y - heading.bottom];
  }));
  assert.deepEqual(headingOffsets[0], headingOffsets[1], 'both build rows sit at the same offset under the title');
  const readyViewport = page.viewportSize();
  for (const width of [1280, 1100, 860]) {
    await page.setViewportSize({ ...readyViewport, width });
    const reviewLines = await reviewSection.evaluate(section => {
      const selectors = ['.pc-download-heading', '.pc-download-build-details', '.pc-download-controls p'];
      return selectors.map(selector => {
        const walker = document.createTreeWalker(section.querySelector(selector), NodeFilter.SHOW_TEXT);
        const fragments = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          fragments.push(...Array.from(range.getClientRects()).filter(rect => rect.width > 0));
        }
        return fragments.length > 0
          && Math.max(...fragments.map(rect => rect.top)) < Math.min(...fragments.map(rect => rect.bottom));
      });
    });
    assert.deepEqual(reviewLines, [true, true, true], `each of the three Review lines fits at ${width}px`);
  }
  await page.setViewportSize(readyViewport);
  assert.equal(await reviewSection.locator('.pc-download-notice').innerText(), '');
  await screenshot('both-pc-apps-with-example-build-details');
  await open.click();
  await input.fill('fixture');
  await submit.click();
  await newInstaller.waitFor();
  await buildRows.nth(1).getByText('2026. 12. 30.', { exact: true }).waitFor();
  await open.and(page.locator(':focus')).waitFor();
  assert.deepEqual(await page.evaluate(() => window.saves), [], 'same-version rebuild refreshes details without saving the replacement');
  assert.equal(pagesLookups, 5);
  console.log('PC app download passed: stable 1280/1100/860px PC layout, both completion states, reopening/refresh, inline errors, streamed and indeterminate progress, retry, stop, cancel, close, no popup, both build details and legacy metadata on the same-origin Pages feed');
} finally {
  await browser.close();
}
