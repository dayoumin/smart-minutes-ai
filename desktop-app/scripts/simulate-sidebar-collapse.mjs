import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { BRAND_NAME } from '../src/brand.ts';

let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/';
const shouldStartServer = !process.env.APP_URL;

const waitForApp = async (url, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Retry until the dedicated Vite server is ready.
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

const startServer = async () => {
  if (!shouldStartServer) {
    await waitForApp(APP_URL);
    return null;
  }
  const url = new URL(APP_URL);
  url.port = String(await getAvailablePort(url.hostname));
  APP_URL = url.toString();
  const child = spawn(
    process.env.ComSpec ?? 'cmd.exe',
    ['/d', '/s', '/c', `corepack pnpm exec vite --host ${url.hostname} --port ${url.port} --strictPort --configLoader runner`],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, BROWSER: 'none' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  await waitForApp(APP_URL);
  return child;
};

const stopServer = async child => {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const killer = spawn(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', `taskkill /pid ${child.pid} /t /f`],
      { stdio: 'ignore', windowsHide: true },
    );
    killer.on('exit', resolve);
    killer.on('error', resolve);
  });
};

const json = body => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

const installBaseRoutes = async page => {
  await page.route('**/api/**', route => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/health', route => route.fulfill(json({ ok: true })));
  await page.route('**/api/settings', route => route.fulfill(json({ diarization: { enabled: true, generate_during_analysis: true } })));
  await page.route('**/api/models/status', route => route.fulfill(json({ ready: true, models: [] })));
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill(json({ drafts: [] })));
};

const putMeetings = async (page, meetings) => page.evaluate(values => new Promise((resolve, reject) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  request.onerror = () => reject(request.error);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('meetings')) db.createObjectStore('meetings', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
  };
  request.onsuccess = () => {
    const db = request.result;
    const transaction = db.transaction('meetings', 'readwrite');
    const store = transaction.objectStore('meetings');
    values.forEach(value => store.put(value));
    transaction.oncomplete = () => {
      db.close();
      window.dispatchEvent(new Event('meetings:updated'));
      resolve();
    };
    transaction.onerror = () => reject(transaction.error);
  };
}), meetings);

const sidebar = page => page.locator('.barorok-navigation');
const mode = async (page, value) => {
  await page.locator(`.barorok-navigation[data-mode="${value}"]`).waitFor();
  if (value === 'overlay') await page.waitForFunction(() => document.querySelector('.barorok-navigation[data-mode=overlay]')?.contains(document.activeElement));
};
const click = (page, name) => sidebar(page).getByRole('button', { name, exact: true }).click();
const select = async (page, title) => {
  if (await sidebar(page).getAttribute('data-mode') === 'rail') await click(page, '메뉴');
  await sidebar(page).getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
};
const capture = async (page, name) => {
  if (process.env.SIDEBAR_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SIDEBAR_SCREENSHOT_DIR}/${name}.png` });
};
const records = [
  { id: 'sidebar-a', title: '하반기 연구 회의', date: '2026-10-22', summary: '', participants: '', analysisStatus: 'completed', jobId: 'sidebar-a', diarizationApplied: true,
    segments: Array.from({ length: 50 }, (_, i) => ({ start: `00:00:${String(i).padStart(2, '0')}`, end: `00:00:${String(i + 1).padStart(2, '0')}`, speaker: 'SPEAKER_00', text: `${i + 1}번째 조사 결과와 장비 점검 일정을 확인합니다.` })) },
  { id: 'sidebar-b', title: '장비 점검 회의', date: '2026-10-22', summary: '', participants: '', segments: [], analysisStatus: 'completed' },
];
const run = async (browser, { width, deniedStorage = false }) => {
  const context = await browser.newContext({ viewport: { width, height: 768 } });
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('localProcessingIntroSeen', '1'));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await installBaseRoutes(page);
  const audio = Buffer.alloc(44 + 8000 * 2 * 30);
  audio.write('RIFF', 0); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(audio.length - 44, 40);
  const audioToken = 'sidebar-audio-test-session-long-enough';
  const audioHeaders = [];
  await page.route('**/api/outputs/*/audio', route => {
    const common = { 'Access-Control-Allow-Origin': new URL(APP_URL).origin, 'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...common, 'Access-Control-Allow-Headers': 'Authorization, Range', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' } });
    if (route.request().method() === 'GET') audioHeaders.push(route.request().headers().authorization);
    const range = route.request().headers().range;
    const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = match ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(Number(match[2]), audio.length - 1) : audio.length - 1;
    const headers = { ...common, 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1) };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${audio.length}`;
    return route.fulfill({ status: range ? 206 : 200, headers, body: route.request().method() === 'HEAD' ? '' : audio.subarray(start, end + 1) });
  });
  if (deniedStorage) await page.addInitScript(() => {
    const get = Storage.prototype.getItem;
    const set = Storage.prototype.setItem;
    Storage.prototype.getItem = function(key) { if (key === 'sidebarCollapsed') throw new DOMException('Denied', 'SecurityError'); return get.call(this, key); };
    Storage.prototype.setItem = function(key, value) { if (key === 'sidebarCollapsed') throw new DOMException('Denied', 'SecurityError'); return set.call(this, key, value); };
  });
  else await page.addInitScript(() => localStorage.setItem('sidebarCollapsed', '1'));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.title(), BRAND_NAME);
    await page.getByRole('button', { name: `${BRAND_NAME} 첫 화면`, exact: true }).first().waitFor();
    await putMeetings(page, records);
    await page.evaluate(async token => {
      const { localEngineSessionCredentials } = await import('/src/localEngineClient.ts');
      localEngineSessionCredentials.replace({
        session_token: token,
        expires_at: Date.now() / 1000 + 300,
        capabilities: ['analysis', 'export'],
      });
    }, audioToken);
    const narrow = width < 1200;
    await mode(page, narrow ? 'rail' : 'expanded');
    assert.equal(Math.round((await sidebar(page).boundingBox()).width), narrow ? width : 208);
    const [wordmarkHeading, ...wordmarkDepartment] = BRAND_NAME.split(' ');
    const wordmark = sidebar(page).locator('.sidebar-brand .app-brand-copy');
    assert.equal(await wordmark.locator('strong').innerText(), wordmarkHeading);
    assert.equal(await wordmark.locator(':scope > span').innerText(), wordmarkDepartment.join(' '));
    const wordmarkLayout = await wordmark.evaluate(node => {
      const heading = node.querySelector('strong');
      const department = node.querySelector(':scope > span');
      return {
        lineOrder: heading.getBoundingClientRect().bottom <= department.getBoundingClientRect().top,
        headingColor: getComputedStyle(heading).color,
        ruleWidth: getComputedStyle(node).borderLeftWidth,
        fits: node.scrollWidth <= node.clientWidth,
      };
    });
    assert.deepEqual(wordmarkLayout, { lineOrder: true, headingColor: 'rgb(16, 40, 87)', ruleWidth: '2px', fits: true });
    assert.equal(await page.getByRole('button', { name: '메뉴 접기', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '메뉴 펼치기', exact: true }).count(), 0);
    if (narrow) {
      assert.equal(Math.round((await sidebar(page).boundingBox()).height), 64);
      const menu = await sidebar(page).getByRole('button', { name: '메뉴', exact: true }).boundingBox();
      const brand = await sidebar(page).getByRole('button', { name: `${BRAND_NAME} 첫 화면`, exact: true }).boundingBox();
      assert.ok(menu.x < brand.x, 'the narrow menu comes before the brand on the left');
    }
    if (deniedStorage) {
      await click(page, '설정');
      await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await mode(page, 'expanded');
      assert.deepEqual(errors, []);
      console.log('ok - denied sidebar storage keeps expanded navigation usable');
      return;
    }
    await select(page, records[0].title);
    await page.locator('.meeting-audio-player').waitFor();
    await page.waitForFunction(() => document.querySelector('audio')?.readyState >= 1);
    assert.ok(audioHeaders.length > 0 && audioHeaders.every(header => header === `Bearer ${audioToken}`),
      'sidebar playback uses authenticated audio requests');
    await page.evaluate(() => {
      window.__sidebarMain = document.querySelector('main');
      window.__sidebarAudio = document.querySelector('audio');
      window.__sidebarAudio.currentTime = 3;
      document.querySelector('main').scrollTop = 250;
    });
    await page.waitForFunction(() => Math.abs(document.querySelector('audio').currentTime - 3) < 0.1);
    if (!narrow) {
      await capture(page, 'wide-expanded');
      assert.equal(Math.round((await page.locator('main').boundingBox()).x), 208);
      assert.equal(await page.getByRole('button', { name: '메뉴', exact: true }).count(), 0);
      await page.reload({ waitUntil: 'domcontentloaded' }); await mode(page, 'expanded');
      assert.equal(Math.round((await sidebar(page).boundingBox()).width), 208);
      assert.equal(await page.evaluate(() => localStorage.getItem('sidebarCollapsed')), '1');
      console.log('ok - wide navigation stays expanded and ignores the legacy collapsed choice');
    } else {
      const menuBox = await page.getByRole('button', { name: '메뉴', exact: true }).boundingBox();
      assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= 64, 'menu action stays inside the top header');
      assert.equal(await sidebar(page).getByRole('button', { name: '새 회의록', exact: true }).count(), 0);
      assert.equal(await sidebar(page).getByRole('button', { name: '회의록 목록', exact: true }).count(), 0);
      await page.evaluate(async () => {
        const { upsertAnalysisResumeDraft } = await import('/src/analysisResumeDrafts.ts');
        upsertAnalysisResumeDraft({ jobId: 'sidebar-resume', title: '이어서 할 회의', date: '2026-10-22', participants: '', sourceFilename: 'sample.wav', sourceSize: 100, sourceLastModified: 0, status: 'stopped', resumeEligible: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      });
      await page.waitForFunction(() => {
        const button = document.querySelector('.sidebar-rail-expand');
        return button?.getAttribute('aria-describedby')?.split(/\s+/).some(id => document.getElementById(id)?.textContent === '이어서 할 분석 있음');
      });
      await page.evaluate(async () => (await import('/src/analysisResumeDrafts.ts')).removeAnalysisResumeDraft('sidebar-resume'));
      const columns = await page.evaluate(() => ({
        infoRight: document.querySelector('.meeting-detail-info').getBoundingClientRect().right,
        tabsLeft: document.querySelector('.detail-main-nav').getBoundingClientRect().left,
      }));
      assert.ok(columns.infoRight <= columns.tabsLeft, '1024px keeps meeting information beside the tabs');
      const before = await page.locator('main').evaluate(e => ({ left: e.getBoundingClientRect().left, width: e.clientWidth, top: e.scrollTop }));
      await capture(page, 'narrow-rail');
      const open = sidebar(page).getByRole('button', { name: '메뉴', exact: true });
      assert.equal((await open.innerText()).trim(), '', 'narrow navigation uses an icon for opening the menu');
      await click(page, '메뉴'); await mode(page, 'overlay');
      assert.equal(Math.round((await sidebar(page).boundingBox()).width), 240);
      const close = sidebar(page).getByRole('button', { name: '메뉴 닫기', exact: true });
      assert.equal((await close.innerText()).trim(), '', 'the overlay header uses an icon for closing the menu');
      assert.deepEqual(await page.locator('main').evaluate(e => ({ left: e.getBoundingClientRect().left, width: e.clientWidth, top: e.scrollTop })), before, 'overlay does not push or scroll the document');
      assert.equal(await page.locator('main').getAttribute('inert'), '');
      const buttons = sidebar(page).getByRole('button');
      await buttons.last().focus(); await page.keyboard.press('Tab');
      assert.ok(await buttons.first().evaluate(e => e === document.activeElement), 'Tab wraps inside the overlay');
      await page.keyboard.press('Shift+Tab');
      assert.ok(await buttons.last().evaluate(e => e === document.activeElement), 'Shift+Tab wraps inside the overlay');
      await capture(page, 'narrow-overlay');
      await close.focus();
      await page.getByRole('tooltip', { name: '메뉴 닫기', exact: true }).waitFor();
      await page.keyboard.press('Escape'); await mode(page, 'rail');
      await page.waitForFunction(() => document.activeElement?.classList.contains('sidebar-rail-expand'));
      assert.ok(await page.evaluate(() => window.__sidebarMain === document.querySelector('main') && window.__sidebarAudio === document.querySelector('audio')), 'menu transitions preserve main and audio DOM nodes');
      const playbackTime = await page.locator('audio').evaluate(e => e.currentTime);
      assert.ok(Math.abs(playbackTime - 3) < 0.1, `playback position is retained: ${playbackTime}`);
      await page.locator('audio').evaluate(e => e.play());
      const playingTime = await page.locator('audio').evaluate(e => e.currentTime);
      await click(page, '메뉴'); await mode(page, 'overlay');
      await page.keyboard.press('Escape'); await mode(page, 'rail');
      await page.waitForFunction(t => !document.querySelector('audio').paused && document.querySelector('audio').currentTime > t, playingTime);
      await page.locator('audio').evaluate(e => e.pause());
      await click(page, '메뉴'); await mode(page, 'overlay');
      await click(page, '설정'); await mode(page, 'rail');
      await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await page.waitForFunction(() => document.activeElement === document.querySelector('.barorok-navigation[data-mode="rail"] button[aria-label="설정"]'));
      await click(page, '설정');
      await page.getByRole('button', { name: '설정 닫기', exact: true }).waitFor();
      await page.setViewportSize({ width: 1280, height: 768 }); await mode(page, 'expanded');
      await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
      assert.ok(await sidebar(page).getByRole('button', { name: '설정', exact: true }).evaluate(e => e === document.activeElement), 'settings focus follows a resize into expanded navigation');
      await click(page, '설정');
      await page.getByRole('button', { name: '설정 닫기', exact: true }).waitFor();
      await page.setViewportSize({ width, height: 768 }); await mode(page, 'rail');
      await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
      assert.ok(await sidebar(page).getByRole('button', { name: '설정', exact: true }).evaluate(e => e === document.activeElement), 'settings focus follows a resize into the top header');
      await page.getByRole('button', { name: '회의 정보 수정', exact: true }).click();
      const draftTitle = page.locator('.meeting-detail-shell').getByLabel('회의 제목', { exact: true });
      await draftTitle.fill('아직 저장하지 않은 회의 제목');
      await click(page, '메뉴'); await mode(page, 'overlay');
      await page.keyboard.press('Escape'); await mode(page, 'rail');
      assert.equal(await draftTitle.inputValue(), '아직 저장하지 않은 회의 제목', 'opening and closing navigation preserves unsaved edits');
      await page.getByRole('button', { name: '수정 취소', exact: true }).click();
      await click(page, '메뉴'); await mode(page, 'overlay');
      await sidebar(page).getByRole('button', { name: '메뉴 닫기', exact: true }).click();
      await mode(page, 'rail');
      await click(page, '메뉴'); await mode(page, 'overlay');
      await page.getByRole('button', { name: '메뉴 밖 닫기', exact: true }).click({ position: { x: 600, y: 400 } });
      await mode(page, 'rail');
      await select(page, records[1].title); await mode(page, 'rail');
      await click(page, '메뉴'); await mode(page, 'overlay');
      await page.setViewportSize({ width: 1280, height: 768 }); await mode(page, 'expanded');
      assert.equal(await sidebar(page).count(), 1);
      assert.equal(await page.locator('.sidebar-rail-spacer').count(), 0);
      assert.equal(Math.round((await sidebar(page).boundingBox()).width), 208);
      await page.setViewportSize({ width: 1024, height: 768 }); await mode(page, 'rail');
      await click(page, '메뉴'); await mode(page, 'overlay');
      await page.setViewportSize({ width: 1280, height: 768 }); await mode(page, 'expanded');
      assert.equal(await page.locator('.sidebar-scrim').count(), 0, 'wide resize dismisses the menu overlay');
      await page.setViewportSize({ width, height: 768 }); await mode(page, 'rail');
      await click(page, '메뉴'); await mode(page, 'overlay');
      await click(page, '새 회의록');
      await page.getByRole('heading', { name: '새 회의록', exact: true }).waitFor();
      console.log('ok - narrow header/overlay, focus, record selection, resize and audio continuity');
    }
    assert.deepEqual(errors, []);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no document overflow');
  } catch (error) {
    await capture(page, `failure-${width}`);
    console.error((await page.locator('body').innerText()).slice(0, 1600));
    throw error;
  } finally { await context.close(); }
};
const server = await startServer();
const browser = await chromium.launch({ headless: true });
try {
  if (!process.argv.includes('narrow')) await run(browser, { width: 1280 });
  await run(browser, { width: 1024 });
  if (!process.argv.includes('narrow')) await run(browser, { width: 1280, deniedStorage: true });
} finally { await browser.close(); await stopServer(server); }
