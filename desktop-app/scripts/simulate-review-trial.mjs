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
        createRoot(document.getElementById('root')).render(<DesktopDownloadButton platform="Windows"
          loadRelease={async () => ({status:'available',reviewTrial:true,release:{bytes:123,downloadUrl:'#'}})} />);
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
    HTMLAnchorElement.prototype.click = function () { window.saves.push([this.download, this.protocol]); };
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
  await button('PC 버전 받기').click();
  await open.waitFor();
  const size = await dialog.boundingBox();
  assert.equal(await dialog.getByText('시험용', { exact: true }).count(), 0);
  assert.equal(await dialog.getByText(/웹 회의록은 자동으로/).count(), 0);
  assert.equal(await dialog.getAttribute('aria-describedby'), null);
  if (process.env.QA_OUTPUT_DIR) await dialog.screenshot({ path: resolve(process.env.QA_OUTPUT_DIR, 'review-ready.png') });
  await open.click();
  assert.ok(await input.evaluate(field => field.classList.contains('input-field') && field === document.activeElement));
  assert.deepEqual(await dialog.boundingBox(), size);
  assert.equal(await submit.isVisible(), true);
  for (const [mode, message] of [['wrong','비밀번호가 맞지 않습니다.'], ['missing','지금은 다운로드할 수 없습니다.'],
    ['html','지금은 다운로드할 수 없습니다.'], ['offline','연결을 확인하고 다시 시도해 주세요.']]) {
    scenario = mode;
    await input.fill('fixture');
    if (mode === 'wrong') await input.press('Enter');
    else await submit.click();
    await dialog.getByText(message, { exact: true }).waitFor();
    assert.equal(await input.inputValue(), '');
    assert.ok(await input.evaluate(el => el === document.activeElement));
    assert.deepEqual(await dialog.boundingBox(), size);
    await assertNoDialogScroll(dialog);
    if (mode === 'wrong' && process.env.QA_OUTPUT_DIR) await dialog.screenshot({ path: resolve(process.env.QA_OUTPUT_DIR, 'review-error.png') });
  }
  assert.deepEqual(await page.evaluate(() => window.saves), []);
  scenario = 'success';
  for (const streamed of [false, true]) {
    if (streamed) {
      await open.click();
      await page.evaluate(() => {
        const fetchResponse = window.fetch;
        window.fetch = async (...args) => {
          const response = await fetchResponse(...args);
          const headers = new Headers(response.headers);
          headers.delete('content-length');
          return new Response(response.body, { headers, status: response.status });
        };
      });
    }
    await input.fill('fixture');
    await submit.click();
    await open.waitFor();
    assert.deepEqual(await page.evaluate(() => window.saves), Array(streamed ? 2 : 1).fill(['LMO_Review_Test_x64.exe','blob:']));
  }
  scenario = 'pending';
  for (const action of ['취소','PC 버전 안내 닫기']) {
    await open.click();
    await input.fill('fixture');
    const sent = page.waitForRequest(origin + 'downloads/review-test');
    await submit.click();
    await sent;
    assert.ok(await button('받는 중…').isDisabled());
    const aborted = page.waitForEvent('requestfailed', r => r.url().endsWith('/review-test'));
    await button(action).click();
    await aborted;
  }
  assert.equal(requests, 8);
  assert.equal(windows, 0);
  assert.equal(page.url(), origin);
  console.log('Review trial passed: inline errors, retry, mock save, cancel, close, no popup');
} finally {
  await browser.close();
}
