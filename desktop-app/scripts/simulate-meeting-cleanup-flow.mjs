import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { LOCAL_ENGINE_NAME, withJosa } from '../src/brand.ts';
import { installAppDialogs } from './appDialogHarness.mjs';


let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/';
const shouldStartServer = !process.env.APP_URL;
const DAY_MS = 24 * 60 * 60 * 1000;

const waitForApp = async (url, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Retry until ready.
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
  const command = `corepack pnpm exec vite --host ${url.hostname} --port ${url.port} --strictPort --configLoader runner`;
  const child = spawn(
    process.env.ComSpec ?? 'cmd.exe',
    ['/d', '/s', '/c', command],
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

const stopServer = async (child) => {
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

const putMeeting = async (page, meeting) => page.evaluate(value => new Promise((resolve, reject) => {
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
    transaction.objectStore('meetings').put(value);
    transaction.oncomplete = () => {
      db.close();
      window.dispatchEvent(new Event('meetings:updated'));
      resolve();
    };
    transaction.onerror = () => reject(transaction.error);
  };
}), meeting);

const readMeetingIds = async page => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const read = db.transaction('meetings', 'readonly').objectStore('meetings').getAllKeys();
    read.onsuccess = () => {
      db.close();
      resolve(read.result.map(String).sort());
    };
    read.onerror = () => reject(read.error);
  };
}));

const meetingAt = (id, title, time, meetingPurpose = '') => {
  const iso = new Date(time).toISOString();
  return {
    id,
    title,
    date: iso,
    participants: '',
    meetingPurpose,
    summary: '',
    segments: [],
    displaySegments: [],
    speakerLabels: {},
    createdAt: iso,
    updatedAt: iso,
  };
};

const monthsAgo = months => {
  const date = new Date();
  date.setMonth(date.getMonth() - months);
  return date.getTime();
};

// One engine for the whole scene: `mode` switches it between answering, off and an older build.
const installEngine = async page => {
  page.setDefaultNavigationTimeout(60000);
  const engine = {
    mode: 'up',
    silentDeletes: false,
    deleted: [],
    recoveries: new Map(),
    legacy: new Map(),
    readRecoveries: [],
    stored: [
      { job_id: 'cleanup-old-job', completed_at: '2025-12-01T00:00:00+00:00', size_bytes: 1024 * 1024 },
      { job_id: 'cleanup-recent-job', completed_at: '2026-10-19T00:00:00+00:00', size_bytes: 1024 * 1024 },
      { job_id: 'orphan-one', completed_at: '2025-11-01T00:00:00+00:00', size_bytes: 3 * 1024 * 1024 },
      { job_id: 'orphan-two', completed_at: '2025-10-01T00:00:00+00:00', size_bytes: 2 * 1024 * 1024 },
      { job_id: 'draft-job', completed_at: '2026-01-01T00:00:00+00:00', size_bytes: 1024 * 1024 },
    ],
  };
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (engine.mode === 'down') return route.abort('connectionrefused');
    if (pathname === '/api/stored-analyses') {
      if (engine.mode === 'outdated') return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ detail: 'forbidden' }) });
      const analyses = engine.stored.filter(item => !engine.deleted.includes(item.job_id));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ analyses }) });
    }
    const recoveryMatch = pathname.match(/^\/api\/analyze\/([^/]+)\/recoverable-result$/);
    if (recoveryMatch) {
      const jobId = decodeURIComponent(recoveryMatch[1]);
      const reply = engine.recoveries.get(jobId);
      if (reply === 'offline') return route.abort('connectionrefused');
      if (!reply) return route.fulfill({ status: 404, json: { detail: 'Not found' } });
      return route.fulfill({ json: reply });
    }
    const legacyMatch = pathname.match(/^\/api\/outputs\/([^/]+)\/json$/);
    if (request.method() === 'GET' && legacyMatch) {
      const jobId = decodeURIComponent(legacyMatch[1]);
      engine.readRecoveries.push(jobId);
      const reply = engine.legacy.get(jobId) ?? engine.recoveries.get(jobId);
      if (reply === 'offline') return route.abort('connectionrefused');
      return reply ? route.fulfill({ json: reply }) : route.fulfill({ status: 404, json: { detail: 'Not found' } });
    }
    if (request.method() === 'DELETE' && pathname.startsWith('/api/outputs/')) {
      // Leave the request pending to exercise the client's timeout while health and listing still answer.
      if (engine.silentDeletes) return undefined;
      // Only the answering engine deletes, so the queued retry cannot race the listing checks below.
      if (engine.mode !== 'up') return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: 'busy' }) });
      const jobId = decodeURIComponent(pathname.slice('/api/outputs/'.length));
      if (jobId === 'cleanup-active-job') {
        return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ detail: 'analysis_job_active' }) });
      }
      engine.deleted.push(jobId);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ job_id: jobId, deleted: [] }) });
    }
    if (pathname === '/api/health') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    if (pathname === '/api/settings') return route.fulfill({ json: { diarization: { enabled: true, generate_during_analysis: true } } });
    if (pathname === '/api/models/status') return route.fulfill({ json: { ready: true, models: [] } });
    if (pathname === '/api/analyze/draft-statuses') return route.fulfill({ json: { drafts: [] } });
    return route.abort('connectionrefused');
  });
  return engine;
};

const pendingCleanups = page => page.evaluate(async () => {
  const { listMeetingDeletionIntents } = await import('/src/meetingDeletionIntents.ts');
  return [...JSON.parse(window.localStorage.getItem('pendingMeetingOutputCleanups') ?? '[]'),
    ...listMeetingDeletionIntents().map(intent => intent.jobId)];
});

const recoveryDialog = page => page.getByRole('dialog', { name: 'PC에서 회의록 복구', exact: true });
const recoveryTrigger = page => page.getByRole('button', { name: 'PC에서 회의록 복구', exact: true });
const openSettings = async page => {
  await page.getByRole('button', { name: '설정', exact: true }).first().click();
  const backup = page.getByRole('group', { name: '회의록 백업' });
  await backup.getByRole('button', { name: '회의록 백업 내보내기', exact: true }).waitFor();
  await backup.getByRole('button', { name: '회의록 백업 가져오기', exact: true }).waitFor();
};
const closeSettings = page => page.getByRole('button', { name: '설정 닫기', exact: true }).click();
const assertNoRecovery = async page => {
  await page.getByRole('group', { name: '회의록 백업' }).and(page.locator('[aria-busy="false"]')).waitFor();
  assert.equal(await recoveryTrigger(page).count(), 0);
};
const openPcRecovery = async page => {
  await recoveryTrigger(page).click();
  await recoveryDialog(page).getByRole('button', { name: '복구 창 닫기' }).and(page.locator(':focus')).waitFor();
};

const runCleanupScene = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    if (window.localStorage.getItem('cleanup-seeded')) return;
    window.localStorage.setItem('cleanup-seeded', '1');
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([{
      jobId: 'draft-job', title: '이어갈 분석', date: '2026-01-01T09:00', participants: '',
      sourceFilename: 'draft.wav', sourceSize: 10, sourceLastModified: 1, status: 'stopped',
      createdAt: '2026-01-01T09:00:00.000Z', updatedAt: '2026-01-01T09:05:00.000Z', resumeEligible: true, completedChunkCount: 1,
    }]));
  });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  const engine = await installEngine(page);
  const dialogs = [];
  let cancelled;
  const firstConfirmation = new Promise(resolve => { cancelled = resolve; });
  appDialogs.on(dialog => {
    dialogs.push({ type: dialog.type(), message: dialog.message() });
    if (dialogs.length === 1) {
      void dialog.dismiss();
      cancelled();
      return;
    }
    void dialog.accept();
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
    await putMeeting(page, { ...meetingAt('cleanup-recent', '이번 주 운영 회의', Date.now() - DAY_MS), jobId: 'cleanup-recent-job' });
    await putMeeting(page, { ...meetingAt('cleanup-old-1', '작년 기획 회의', monthsAgo(8), '운영 점검'), jobId: 'cleanup-old-job' });
    await putMeeting(page, meetingAt('cleanup-old-2', '오래된 메모 회의', monthsAgo(10), '운영 점검'));
    await putMeeting(page, { ...meetingAt('cleanup-active', '분석 중인 회의', monthsAgo(7), '운영 점검'), jobId: 'cleanup-active-job' });
    assert.deepEqual(await readMeetingIds(page), ['cleanup-active', 'cleanup-old-1', 'cleanup-old-2', 'cleanup-recent']);

    await openSettings(page);
    const recovery = recoveryDialog(page);
    const closeRecovery = recovery.getByRole('button', { name: '복구 창 닫기' });
    // Leftovers exclude analyses a record or a resumable draft of this browser still uses.
    await openPcRecovery(page);
    await recovery.getByText('연결되지 않은 분석 결과 2개 · 5 MB', { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await recovery.locator('.meeting-cleanup-card').count(), 0, 'no duplicate meeting list in PC recovery');
    await page.keyboard.press('Escape');
    await recoveryTrigger(page).and(page.locator(':focus')).waitFor();
    await closeSettings(page);
    await page.getByRole('button', { name: '회의록 검색', exact: true }).click();
    const archive = page.getByRole('dialog', { name: '회의록 검색', exact: true });
    const firstRow = archive.locator('.meeting-archive-timeline li').first();
    await firstRow.waitFor();
    if (process.env.SETTINGS_SCREENSHOT_DIR) await archive.screenshot({ path: process.env.SETTINGS_SCREENSHOT_DIR + '/records.png' });

    const select = archive.getByRole('button', { name: '선택', exact: true });
    const cancel = archive.getByRole('button', { name: '선택 취소', exact: true });
    const rows = archive.locator('.meeting-archive-timeline li');
    const period = archive.locator('.meeting-archive-period-field select');
    const search = archive.getByRole('searchbox');
    const head = archive.locator('.meeting-cleanup-row-head input');
    const deleteSelected = archive.getByRole('button', { name: '선택한 회의록 삭제', exact: true });
    const rowBox = title => rows.filter({ hasText: title }).getByRole('checkbox');
    const before = await rows.first().boundingBox();
    const titleBefore = await firstRow.locator('strong').boundingBox();
    await select.click();
    assert.equal(await page.getByRole('dialog').count(), 1);
    assert.equal((await rows.first().boundingBox()).y, before.y, 'selection preserves list position');
    assert.deepEqual(await firstRow.locator('strong').boundingBox(), titleBefore, 'selection keeps the title in place');
    assert.equal(await rows.count(), 4);
    assert.deepEqual(await rows.locator('strong').allTextContents(),
      ['이번 주 운영 회의', '분석 중인 회의', '작년 기획 회의', '오래된 메모 회의'], 'newest recorded first');
    assert.equal(await deleteSelected.isDisabled(), true, 'nothing selected, nothing to delete');
    for (const [width, height] of [[1360, 900], [760, 615], [860, 720]]) {
      await page.setViewportSize({ width, height });
      for (const region of ['.meeting-archive-header', '.meeting-archive-controls']) {
        assert.ok(await archive.locator(region).evaluate(el => el.scrollWidth <= el.clientWidth), `${region} overflow at ${width}px`);
      }
    }
    await head.check();
    await period.selectOption('30');
    assert.equal(await rows.count(), 1);
    assert.ok(await deleteSelected.isDisabled(), 'period changes clear selections');
    await search.fill('운영 점검');
    await archive.getByText('검색 결과가 없습니다.').waitFor();
    assert.ok(await head.isDisabled());
    await period.selectOption('');
    assert.equal(await rows.count(), 3);
    assert.ok(await deleteSelected.isDisabled(), 'period changes clear selections');
    await head.check();
    await search.fill('기획');
    assert.equal(await rows.count(), 1);
    assert.ok(await deleteSelected.isDisabled(), 'search changes clear selections');
    await head.check();
    await archive.getByText('1개 중 1개 선택', { exact: true }).waitFor();
    await cancel.click();
    await select.click();
    assert.ok(await deleteSelected.isDisabled(), 'cancel clears selections');
    await search.fill('운영 점검');
    const initialRow = await rows.first().boundingBox();
    const initialDelete = await deleteSelected.boundingBox();
    const initialCancel = await cancel.boundingBox();
    assert.equal(initialDelete.y, initialCancel.y);
    assert.equal(await cancel.innerText(), '');
    await head.check();
    await rowBox('오래된 메모 회의').uncheck();
    assert.equal(await head.evaluate(input => input.indeterminate), true, 'a partial selection shows as mixed');
    assert.equal(await head.isChecked(), false);
    await rowBox('오래된 메모 회의').check();
    assert.equal(await head.evaluate(input => input.indeterminate), false);
    await archive.getByText('3개 중 3개 선택', { exact: true }).waitFor();
    assert.equal(await deleteSelected.innerText(), '');
    assert.deepEqual(await deleteSelected.boundingBox(), initialDelete);
    assert.deepEqual(await cancel.boundingBox(), initialCancel);
    assert.deepEqual(await rows.first().boundingBox(), initialRow, 'count changes preserve list position');
    if (process.env.SETTINGS_SCREENSHOT_DIR) await archive.screenshot({ path: process.env.SETTINGS_SCREENSHOT_DIR + '/selected.png' });
    await page.setViewportSize({ width: 760, height: 615 });
    assert.ok(await deleteSelected.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight));
    if (process.env.SETTINGS_SCREENSHOT_DIR) await archive.screenshot({ path: process.env.SETTINGS_SCREENSHOT_DIR + '/selected-narrow.png' });
    await deleteSelected.click();
    await firstConfirmation;
    await page.locator('.app-dialog-title').waitFor({ state: 'hidden' });
    assert.match(dialogs[0].message, /같은 분석 결과를 쓰는 마지막 회의록을 삭제하면.*분석 파일도 지웁니다.*다운로드한 파일은 남습니다/);
    assert.ok(await head.isChecked());
    assert.equal((await readMeetingIds(page)).length, 4);
    assert.deepEqual(engine.deleted, []);

    await deleteSelected.click();
    await archive.getByRole('alert').waitFor({ timeout: 10000 });
    assert.equal(dialogs.length, 2);
    assert.match(dialogs[1].message, /^회의록 3개를 삭제할까요\?/);
    assert.equal(await archive.getByRole('alert').textContent(),
      '2개를 삭제했습니다. 작업이 진행 중인 1개는 남겼습니다. 작업이 끝난 뒤 다시 삭제해 주세요.');
    assert.deepEqual(await readMeetingIds(page), ['cleanup-active', 'cleanup-recent']);
    assert.deepEqual(engine.deleted, ['cleanup-old-job'], 'only the deleted record with an analysis asked the engine');
    assert.equal(await rows.count(), 1, 'the kept record stays listed');
    assert.equal(await rowBox('분석 중인 회의').isChecked(), true, 'and stays selected to retry');
    assert.equal(await page.locator('.barorok-navigation [data-sidebar-record-menu-trigger][aria-label^="작년 기획 회의,"]').count(), 0, 'the sidebar follows');

    // With the engine off, records still go now and their PC copies wait in the queue.
    engine.mode = 'down';
    await search.fill('');
    await rowBox('이번 주 운영 회의').check();
    await deleteSelected.click();
    const toast = page.locator('.operation-toast');
    await toast.getByText(`회의록 1개를 삭제했습니다. 이 PC의 분석 파일은 ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행되면 지웁니다.`, { exact: true }).waitFor({ timeout: 10000 });
    assert.deepEqual(await readMeetingIds(page), ['cleanup-active']);
    assert.deepEqual(await pendingCleanups(page), ['cleanup-recent-job']);
    if (await cancel.isVisible()) await cancel.click();
    await archive.getByRole('button', { name: '회의록 검색 닫기' }).click();
    await page.setViewportSize({ width: 1280, height: 720 });
    for (const mode of ['down', 'outdated']) {
      engine.mode = mode;
      await openSettings(page);
      await assertNoRecovery(page);
      await closeSettings(page);
    }
    engine.mode = 'up';
    await openSettings(page);
    await openPcRecovery(page);
    await recovery.getByText('연결되지 않은 분석 결과 2개 · 5 MB', { exact: true }).waitFor({ timeout: 10000 });
    await recovery.getByText('삭제할 분석 파일 선택', { exact: true }).click();
    const pcFiles = recovery.getByRole('list', { name: '연결되지 않은 분석 파일' });
    assert.equal(await recovery.getByRole('button', { name: '선택한 분석 파일 삭제' }).isDisabled(), true);
    await pcFiles.getByRole('checkbox', { name: /orphan-one/ }).check();
    await pcFiles.getByRole('checkbox', { name: /orphan-two/ }).check();
    const pcDelete = recovery.getByRole('button', { name: '선택한 분석 파일 삭제', exact: true });
    assert.equal(await pcDelete.innerText(), '');
    if (process.env.SETTINGS_SCREENSHOT_DIR) await recovery.screenshot({ path: process.env.SETTINGS_SCREENSHOT_DIR + '/pc-files.png' });
    await pcDelete.click();
    await recovery.getByText('연결되지 않은 분석 파일이 없습니다.', { exact: true }).waitFor({ timeout: 10000 });
    assert.match(dialogs.at(-1).message, /^선택한 분석 결과 2개를 삭제할까요\?/);
    assert.match(dialogs.at(-1).message, /다른 브라우저/);
    assert.ok(['cleanup-old-job', 'orphan-one', 'orphan-two'].every(jobId => engine.deleted.includes(jobId)));
    assert.ok(!engine.deleted.includes('draft-job'), 'a resumable draft keeps its analysis');
    assert.ok(!engine.deleted.includes('cleanup-active-job'));
    await page.locator('.operation-toast').getByText('이 PC의 분석 결과 2개를 삭제했습니다.', { exact: true }).waitFor({ timeout: 10000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `recovery overflowed by ${overflow}px`);

    // If this browser's records cannot be read, nothing on this PC may be offered as a leftover.
    engine.deleted.length = 0;
    engine.stored.push({ job_id: 'cleanup-active-job', completed_at: '2026-03-01T00:00:00+00:00', size_bytes: 1024 });
    await page.evaluate(() => {
      IDBObjectStore.prototype.getAll = function blockedGetAll() { throw new DOMException('blocked', 'InvalidStateError'); };
    });
    await closeRecovery.click();
    await assertNoRecovery(page);
    assert.deepEqual(engine.deleted, []);
    console.log('ok - archive selects filtered meetings, protects active jobs and separates PC recovery');
  } finally {
    await context.close();
  }
};

const runUnresponsiveDeleteScenes = async browser => {
  for (const target of ['record', 'pc-files']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const appDialogs = await installAppDialogs(page);
    const engine = await installEngine(page);
    engine.stored = [
      { job_id: 'cleanup-timeout-job', completed_at: '2026-10-19T00:00:00+00:00', size_bytes: 1024 },
      { job_id: 'cleanup-timeout-orphan', completed_at: '2026-10-19T00:00:00+00:00', size_bytes: 1024 },
    ];
    appDialogs.on(dialog => { void dialog.accept(); });
    try {
      await page.clock.install();
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
      await putMeeting(page, {
        ...meetingAt('cleanup-timeout', '응답 없는 엔진의 회의', Date.now() - DAY_MS),
        jobId: 'cleanup-timeout-job',
      });
      await page.getByRole('button', { name: target === 'record' ? '회의록 검색' : '설정', exact: true }).click();
      const archive = page.locator('.meeting-archive');
      const recovery = recoveryDialog(page);
      if (target === 'record') {
        await archive.getByRole('button', { name: '선택', exact: true }).click();
      } else {
        await openPcRecovery(page);
        await recovery.getByText('연결되지 않은 분석 결과 1개 · 1 KB', { exact: true }).waitFor({ timeout: 10000 });
      }
      engine.silentDeletes = true;
      const close = target === 'record' ? archive.getByRole('button', { name: '선택 취소', exact: true })
        : recovery.getByRole('button', { name: '복구 창 닫기', exact: true });
      const jobId = target === 'record' ? 'cleanup-timeout-job' : 'cleanup-timeout-orphan';
      const requestStarted = page.waitForRequest(request => request.method() === 'DELETE'
        && new URL(request.url()).pathname === `/api/outputs/${jobId}`);
      if (target === 'record') {
        // Fail the refresh after deletion has committed, not the deletion itself.
        await page.evaluate(() => window.addEventListener('meetings:updated', () => {
          IDBObjectStore.prototype.getAll = () => { throw new DOMException('blocked', 'InvalidStateError'); };
        }, { once: true }));
        await archive.locator('.meeting-archive-timeline li input').check();
        await archive.getByRole('button', { name: '선택한 회의록 삭제', exact: true }).click();
      } else {
        await recovery.getByText('삭제할 분석 파일 선택', { exact: true }).click();
        await recovery.getByRole('checkbox', { name: /cleanup-timeout-orphan/ }).check();
        await recovery.getByRole('button', { name: '선택한 분석 파일 삭제', exact: true }).click();
      }
      await requestStarted;
      // Keep two seconds of margin around the 15s deadline for a loaded Windows machine.
      await page.clock.runFor(13_000);
      assert.equal(await close.isDisabled(), true);
      await page.keyboard.press('Escape');
      assert.equal(await close.isDisabled(), true, 'Escape cannot interrupt deletion');
      await page.clock.runFor(4_000);
      if (target === 'record') {
        await archive.getByRole('alert').filter({ hasText: '저장된 회의 기록을 불러오지 못했습니다.' }).waitFor({ timeout: 5000 });
        assert.deepEqual(await readMeetingIds(page), [], 'the record is deleted after remembering its PC copy');
        assert.equal(await archive.locator('.meeting-archive-timeline li input').count(), 0, 'failed refresh hides stale deletion targets');
        assert.equal(await archive.getByRole('button', { name: '선택', exact: true }).count(), 0);
        assert.ok(await archive.getByRole('button', { name: '다시 확인' }).isEnabled());
        assert.deepEqual(await pendingCleanups(page), ['cleanup-timeout-job']);
        await page.locator('.operation-toast').getByText(
          `회의록 1개를 삭제했습니다. 이 PC의 분석 파일은 ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행되면 지웁니다.`,
          { exact: true },
        ).waitFor({ timeout: 5000 });
      } else {
        await close.and(page.locator(':enabled')).waitFor({ timeout: 5000 });
        assert.deepEqual(await readMeetingIds(page), ['cleanup-timeout']);
        assert.deepEqual(await pendingCleanups(page), [], 'PC-only cleanup does not delete or queue browser records');
        await recovery.getByText(`${withJosa(LOCAL_ENGINE_NAME, '이/가')} 응답하지 않아 나머지는 지우지 못했습니다.`,
          { exact: true }).waitFor({ timeout: 5000 });
        const selection = recovery.locator('.meeting-cleanup-pc-delete summary');
        if (!await recovery.getByRole('checkbox', { name: /cleanup-timeout-orphan/ }).isVisible()) await selection.click();
        await recovery.getByRole('checkbox', { name: /cleanup-timeout-orphan/ }).check();
        assert.equal(await recovery.getByRole('button', { name: '선택한 분석 파일 삭제', exact: true }).isEnabled(), true, 'PC cleanup can be retried');
      }
      assert.deepEqual(engine.deleted, [], 'a timeout is not reported as an engine-side deletion');
      if (target === 'pc-files') {
        await close.click();
        await recovery.waitFor({ state: 'hidden', timeout: 5000 });
      }
      console.log(`ok - unresponsive ${target} deletion finishes after its timeout and releases controls`);
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
    }
  }
};

const runCleanupEntryScene = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  await installAppDialogs(page);
  await installEngine(page);
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '설정', exact: true }).first().click();
    const settings = page.getByRole('dialog', { name: '설정' });
    await settings.waitFor({ timeout: 10000 });
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await settings.getByRole('tab').count(), 0);
    const recovery = page.getByRole('button', { name: 'PC에서 회의록 복구' });
    await page.keyboard.press('Tab');
    await recovery.focus();
    await page.getByRole('tooltip', { name: 'PC에서 회의록 복구' }).waitFor();
    assert.equal(await recovery.innerText(), '');
    await recovery.click();
    const dialog = page.getByRole('dialog', { name: 'PC에서 회의록 복구' });
    const restore = dialog.getByRole('button', { name: '회의록 복구', exact: true });
    assert.equal((await restore.innerText()).trim(), '복구');
    assert.ok(await restore.locator('svg').isVisible());
    assert.equal(await dialog.locator('.meeting-cleanup-card').count(), 0);
    assert.equal(await settings.count(), 0);
    await page.keyboard.press('Escape');
    await recovery.and(page.locator(':focus')).waitFor();
    console.log('ok - settings opens PC recovery and restores focus');
  } finally {
    await context.close();
  }
};

const runRecoveryFromNewProfile = async browser => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 720 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  const engine = await installEngine(page);
  const jobs = Array.from({ length: 103 }, (_, index) => `recovery-${String(index).padStart(3, '0')}`);
  const completedAt = '2026-11-30T10:00:00Z';
  const reply = jobId => ({
    job_id: jobId, partial: false, source_file: `${jobId}.wav`, summary: '복구 확인용 요약',
    segments: [{ start: '00:00:00', end: '00:00:01', speaker: 'SPEAKER_00', text: `복구 대화록 ${jobId}` }],
    generation_status: { summary: 'generating' },
    outputs: { json: `/api/outputs/${jobId}/json`, audio: `/api/outputs/${jobId}/audio` },
    recovery_metadata: { title: `복구 회의 ${jobId}`, date: '2026-11-29T09:00:00Z', participants: '기록 담당', speaker_labels: {} },
  });
  engine.stored = jobs.map(jobId => ({ job_id: jobId, completed_at: completedAt, size_bytes: 1024 }));
  for (const jobId of jobs) engine.recoveries.set(jobId, reply(jobId));
  const [legacyId, concurrentId] = jobs;
  const legacyReply = reply(legacyId);
  delete legacyReply.recovery_metadata;
  engine.recoveries.set(legacyId, legacyReply);
  engine.legacy.set(legacyId, {
    job_id: legacyId, created_at: '2026-11-29T09:00:00Z', summary: { title: '구형 엔진의 복구 기록' },
    speaker_labels: { SPEAKER_00: '담당자' }, meeting_report: { templateId: 'standard-minutes', generatedAt: completedAt, content: '보고서 보존' },
  });
  const editedId = jobs[2];
  const editedReply = reply(editedId);
  editedReply.display_segments = [{ ...editedReply.segments[0], text: '수정 본문' }];
  editedReply.recovery_metadata.original_display_segments = [{ ...editedReply.segments[0], text: '원래 본문' }];
  editedReply.recovery_metadata.transcript_edit_meta = { edited: true, summaryOutdated: true };
  delete editedReply.recovery_metadata.speaker_labels;
  engine.recoveries.set(editedId, editedReply);
  engine.recoveries.set(jobs[100], { ...reply(jobs[100]), partial: true });
  engine.recoveries.set(jobs[101], reply('wrong-job'));
  engine.recoveries.set(jobs[102], 'offline');
  let confirmations = 0;
  let reportDismissal;
  const dismissed = new Promise(resolve => { reportDismissal = resolve; });
  appDialogs.on(async dialog => {
    if (++confirmations === 1) {
      await dialog.dismiss();
      reportDismissal();
      return;
    }
    if (confirmations === 2) {
      await putMeeting(page, { ...meetingAt('concurrent-record', '복구하는 사이 저장한 원본', Date.now()), jobId: concurrentId });
    }
    await dialog.accept();
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor();
    assert.deepEqual(await readMeetingIds(page), []);
    await openSettings(page);
    await page.getByRole('button', { name: 'PC에서 회의록 복구', exact: true }).click();
    const recovery = recoveryDialog(page);
    await recovery.getByText(/^연결되지 않은 분석 결과 103개/).waitFor();
    await recovery.getByRole('button', { name: '복구 창 닫기' }).and(page.locator(':focus')).waitFor();
    assert.equal(await recovery.getByRole('button', { name: /선택한 분석 파일.*삭제/ }).count(), 0);
    await recovery.getByRole('button', { name: '회의록 복구', exact: true }).click();
    await dismissed;
    await page.locator('.app-dialog-title').waitFor({ state: 'hidden' });
    assert.deepEqual(await readMeetingIds(page), [], 'cancelled restore leaves the browser empty');
    assert.deepEqual(engine.readRecoveries, [], 'cancelled restore reads no files');
    assert.deepEqual(engine.deleted, []);
    await recovery.getByRole('button', { name: '회의록 복구', exact: true }).click();
    await recovery.getByRole('alert').filter({ hasText: '99개를 복구했습니다. 2개를 복구하지 못했습니다. 연결이 끊겨 1개는 시도하지 못했습니다.' })
      .waitFor({ timeout: 45000 });
    assert.equal((await readMeetingIds(page)).length, 100);
    assert.ok(!(await readMeetingIds(page)).includes(concurrentId), 'never overwrite or duplicate a legacy alias saved after confirmation opened');
    assert.equal(engine.readRecoveries.length, 103);
    assert.deepEqual(engine.deleted, []);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor();
    assert.equal((await readMeetingIds(page)).length, 100);
    const legacy = await page.evaluate(async jobId => (await import('/src/meetingRepository.ts')).getMeetingById(jobId), legacyId);
    assert.equal(legacy.title, '구형 엔진의 복구 기록');
    assert.equal(legacy.speakerLabels.SPEAKER_00, '담당자');
    assert.equal(legacy.meetingReport.content, '보고서 보존');
    assert.equal(legacy.generationStatus.summary, 'failed');
    assert.equal(legacy.outputFiles.audio, `/api/outputs/${legacyId}/audio`);
    const edited = await page.evaluate(async jobId => (await import('/src/meetingRepository.ts')).getMeetingById(jobId), editedId);
    assert.equal(edited.speakerLabels, undefined);
    assert.equal(edited.displaySegments[0].text, '원래 본문');
    assert.equal(edited.editedDisplaySegments[0].text, '수정 본문');
    assert.equal(edited.transcriptEditMeta.summaryOutdated, true);

    for (const jobId of jobs.slice(100)) engine.recoveries.set(jobId, reply(jobId));
    await openSettings(page);
    await openPcRecovery(page);
    await recovery.getByText(/^연결되지 않은 분석 결과 3개/).waitFor();
    await recovery.getByRole('button', { name: '회의록 복구', exact: true }).click();
    await recovery.getByText('연결되지 않은 분석 파일이 없습니다.', { exact: true }).waitFor({ timeout: 20000 });
    assert.equal((await readMeetingIds(page)).length, 103);
    assert.deepEqual(engine.deleted, []);
    console.log('ok - empty profile restores 100 records, keeps a concurrent alias, retries partial/mismatched/offline results and never deletes engine files');
  } finally {
    await context.close();
  }
};

const runPcCleanupRechecksLink = async browser => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 720 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  const engine = await installEngine(page);
  engine.stored = [{ job_id: 'orphan-one', completed_at: '2026-10-01T00:00:00Z', size_bytes: 1024 }];
  appDialogs.on(async dialog => {
    await putMeeting(page, { ...meetingAt('newly-linked', '다른 탭에서 연결된 회의', Date.now()), jobId: 'orphan-one' });
    await dialog.accept();
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor();
    await openSettings(page);
    const recovery = recoveryDialog(page);
    const openCleanup = page.getByRole('button', { name: 'PC에서 회의록 복구', exact: true });
    await openCleanup.click();
    await recovery.getByText('삭제할 분석 파일 선택', { exact: true }).click();
    await recovery.getByRole('checkbox', { name: /orphan-one/ }).check();
    await recovery.getByRole('button', { name: '선택한 분석 파일 삭제', exact: true }).click();
    await recovery.getByText('연결 상태를 다시 확인해야 하는 1개는 남겼습니다.', { exact: true }).waitFor();
    assert.deepEqual(engine.deleted, [], 'eligibility is checked again after the confirmation');
    assert.deepEqual(await readMeetingIds(page), ['newly-linked']);
    // Discovery, recovery and direct cleanup must agree even with stale selections.
    await putMeeting(page, { ...meetingAt('legacy-only', '이전 기록', Date.now()), jobId: undefined, restoredFromBackup: true });
    const protectedJobs = ['orphan-one', 'newly-linked', 'legacy-only'];
    engine.stored = [...protectedJobs, 'free-job'].map(job_id =>
      ({ job_id, completed_at: '2026-10-01T00:00:00Z', size_bytes: 1024 }));
    for (const job_id of protectedJobs) {
      engine.recoveries.set(job_id, { job_id, partial: false, summary: '복구본',
        segments: [{ start: '00:00:00', end: '00:00:01', speaker: 'SPEAKER_00', text: '복구할 발언' }] });
    }
    const check = await page.evaluate(async linked => {
      const { readPcFiles, restoreStoredAnalyses } = await import('/src/meetingRecovery.ts');
      const { deleteStoredAnalyses } = await import('/src/meetingDeletion.ts');
      const files = await readPcFiles();
      const restored = await restoreStoredAnalyses(linked.map(jobId =>
        ({ jobId, completedAt: '2026-10-01T00:00:00Z', sizeBytes: 1024 })), () => {});
      const deletion = await deleteStoredAnalyses(linked);
      return { unlinked: files.unlinked.map(file => file.jobId), existing: restored.existing, protectedCount: deletion.protectedCount };
    }, protectedJobs);
    assert.deepEqual(check, { unlinked: ['free-job'], existing: 3, protectedCount: 3 });
    assert.deepEqual((await readMeetingIds(page)).sort(), ['legacy-only', 'newly-linked']);
    assert.deepEqual(engine.deleted, []);
    console.log('ok - PC file cleanup preserves a link created while the confirmation was open');
  } finally {
    await context.close();
  }
};

const runScaledDeletion = async browser => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 720 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  const engine = await installEngine(page);
  engine.stored = [];
  appDialogs.on(dialog => { void dialog.accept(); });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor();
    const startDate = Date.now() - (120 * DAY_MS);
    const meetings = Array.from({ length: 101 }, (_, index) => ({
      ...meetingAt(`cleanup-scale-${index}`, `일괄 삭제 검증 회의 ${index + 1}`, startDate + index * DAY_MS),
      jobId: index === 50 ? 'cleanup-active-job' : `cleanup-scale-job-${index}`,
    }));
    await page.evaluate(async meetings => {
      const { addMeeting } = await import('/src/meetingRepository.ts');
      for (const meeting of meetings) await addMeeting(meeting);
    }, meetings);
    await page.getByRole('button', { name: '회의록 검색', exact: true }).click();
    const archive = page.locator('.meeting-archive');
    await archive.getByRole('button', { name: '선택', exact: true }).click();
    const list = archive.locator('.meeting-archive-timeline');
    assert.equal(await list.locator('li').count(), 50);
    await archive.locator('.meeting-cleanup-row-head input').check();
    const remove = archive.getByRole('button', { name: '선택한 회의록 삭제', exact: true });
    await archive.getByText('101개 중 101개 선택', { exact: true }).waitFor();
    await remove.waitFor();
    await archive.getByRole('button', { name: '검색 결과 더 보기' }).click();
    assert.equal(await list.locator('li').count(), 100);
    assert.ok(await list.locator('li').last().getByRole('checkbox').isChecked(), 'all matching records include later pages');
    await remove.click();
    await archive.getByText(/100개를 삭제했습니다\. 작업이 진행 중인 1개는 남겼습니다/).waitFor({ timeout: 60000 });
    await list.getByText('일괄 삭제 검증 회의 51', { exact: true }).waitFor();
    assert.equal(await list.locator('li').count(), 1);
    assert.deepEqual(await readMeetingIds(page), ['cleanup-scale-50']);
    assert.deepEqual(new Set(engine.deleted), new Set(meetings.filter(meeting => meeting.jobId !== 'cleanup-active-job').map(meeting => meeting.jobId)));
    console.log('ok - 101-record deletion completes 100 and preserves a refused active analysis');
  } finally {
    await context.close();
  }
};

const runQueuedCleanupPreservesRecoveredRecord = async browser => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await installEngine(page);
  const deletedJobs = [];
  let finishFirstDelete;
  const firstDeleteResponse = new Promise(resolve => { finishFirstDelete = resolve; });
  await page.route('**/api/outputs/*', async route => {
    const request = route.request();
    if (request.method() !== 'DELETE') return route.fallback();
    const jobId = new URL(request.url()).pathname.split('/').at(-1);
    deletedJobs.push(jobId);
    if (jobId === 'first-cleanup') await firstDeleteResponse;
    return route.fulfill({ status: 200, json: { job_id: jobId, deleted: [] } });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    const firstDelete = page.waitForRequest(request => request.method() === 'DELETE'
      && new URL(request.url()).pathname === '/api/outputs/first-cleanup');
    const cleanup = page.evaluate(async () => {
      const { queuePendingMeetingOutputCleanup, flushPendingMeetingOutputCleanups } = await import('/src/meetingDeletion.ts');
      queuePendingMeetingOutputCleanup('first-cleanup');
      queuePendingMeetingOutputCleanup('recovered-cleanup');
      queuePendingMeetingOutputCleanup('recovered-meeting');
      await flushPendingMeetingOutputCleanups();
    });
    await firstDelete;
    await putMeeting(page, { ...meetingAt('recovered-meeting', '복구된 회의', Date.now()), jobId: 'recovered-cleanup' });
    finishFirstDelete();
    await cleanup;
    assert.deepEqual(deletedJobs, ['first-cleanup'], 'A queued cleanup must recheck references after an earlier deletion waits.');
    assert.deepEqual(await readMeetingIds(page), ['recovered-meeting']);
    assert.deepEqual(await pendingCleanups(page), []);
    console.log('ok - queued cleanup preserves an analysis used by a newly recovered record');

    await putMeeting(page, { ...meetingAt('finished-meeting', '완료된 회의', Date.now()), jobId: 'finished-job' });
    const removed = await page.evaluate(async () => {
      const { deleteMeetingWithAnalysis, flushPendingMeetingOutputCleanups } = await import('/src/meetingDeletion.ts');
      const { getAnalysisResumeDraft } = await import('/src/analysisResumeDrafts.ts');
      const completedAt = new Date().toISOString();
      localStorage.setItem('analysisResumeDrafts', JSON.stringify([{
        jobId: 'finished-job', title: '완료된 회의', date: completedAt, participants: '', status: 'completed',
        sourceFilename: 'finished.wav', sourceSize: 1000, sourceLastModified: 123,
        createdAt: completedAt, updatedAt: completedAt,
      }]));
      const result = await deleteMeetingWithAnalysis({ id: 'finished-meeting', jobId: 'finished-job' }, { engineUnreachable: true });
      await flushPendingMeetingOutputCleanups();
      return { result, draftStillExists: Boolean(getAnalysisResumeDraft('finished-job')) };
    });
    assert.deepEqual(removed, { result: 'deleted-engine-later', draftStillExists: false });
    assert.deepEqual(await readMeetingIds(page), ['recovered-meeting']);
    assert.deepEqual(deletedJobs, ['first-cleanup', 'finished-job'], 'An old completed draft must not leave a deleted meeting’s engine copy behind.');
    assert.deepEqual(await pendingCleanups(page), []);
    console.log('ok - deleting a completed meeting offline removes the old draft and retries its engine cleanup');
  } finally {
    finishFirstDelete();
    await context.close();
  }
};

const runDeletionAcrossReload = async (browser, loseEngineResponse) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await installEngine(page);
  const id = 'meeting-to-delete';
  const jobId = 'engine-copy-to-delete';
  const requests = [];
  await page.route('**/api/outputs/offline-output', route => route.abort('connectionrefused'));
  await page.route(`**/api/outputs/${jobId}`, route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const status = (loseEngineResponse ? ['lost', 500, 409, 404] : [200])[requests.length] ?? 404;
    requests.push(status);
    if (status === 'lost') return route.abort('connectionreset');
    return route.fulfill({ status, json: status === 409 ? { detail: 'analysis_job_active' } : {} });
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await putMeeting(page, { ...meetingAt(id, '삭제할 회의', Date.now()), jobId });
    await putMeeting(page, { ...meetingAt('unrelated-meeting', '보존할 회의', Date.now()), jobId: 'unrelated-job' });
    const result = await page.evaluate(async ({ id, jobId, loseEngineResponse }) => {
      const { deleteMeetingWithAnalysis } = await import('/src/meetingDeletion.ts');
      const { storeMeetingDeletionIntent } = await import('/src/meetingDeletionIntents.ts');
      if (!loseEngineResponse) {
        storeMeetingDeletionIntent({ jobId: 'offline-output', recordId: 'offline-meeting', phase: 'output-only' });
      }
      const originalDelete = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (key) {
        if (this.name === 'meetings' && key === id) {
          this.transaction.abort();
          return undefined;
        }
        return originalDelete.call(this, key);
      };
      return deleteMeetingWithAnalysis({ id, jobId });
    }, { id, jobId, loseEngineResponse });
    assert.equal(result, 'record-cleanup-pending');
    assert.deepEqual(await readMeetingIds(page), [id, 'unrelated-meeting']);
    assert.deepEqual(await pendingCleanups(page), loseEngineResponse ? [jobId] : ['offline-output', jobId]);

    const firstRetry = loseEngineResponse ? page.waitForResponse(response => (
      response.request().method() === 'DELETE' && response.url().endsWith(`/api/outputs/${jobId}`) && response.status() === 500
    )) : null;
    await page.reload({ waitUntil: 'domcontentloaded' });
    if (firstRetry) {
      await firstRetry;
      const waitForDeletionLock = () => page.evaluate(jobId => navigator.locks.request(`meeting-output:${jobId}`, () => {}), jobId);
      const retry = () => page.evaluate(async () => {
        const { flushPendingMeetingOutputCleanups } = await import('/src/meetingDeletion.ts');
        await flushPendingMeetingOutputCleanups();
      });
      await waitForDeletionLock();
      assert.deepEqual(await pendingCleanups(page), [jobId], 'a server error after an unconfirmed DELETE must preserve its intent');
      assert.deepEqual(await readMeetingIds(page), [id, 'unrelated-meeting']);
      await retry();
      assert.deepEqual(await pendingCleanups(page), [jobId], 'temporary analysis ownership must not discard the interrupted deletion');
      await retry();
    }
    await page.waitForFunction(jobId => !localStorage.getItem(`meetingDeletionIntent:${jobId}`), jobId);
    assert.deepEqual(await readMeetingIds(page), ['unrelated-meeting']);
    assert.deepEqual(await pendingCleanups(page), loseEngineResponse ? [] : ['offline-output']);
    assert.deepEqual(requests, loseEngineResponse ? ['lost', 500, 409, 404] : [200]);
    console.log(`ok - deletion resumes after reload with ${loseEngineResponse ? 'a lost engine response' : 'a saved engine acknowledgement'}`);
  } finally {
    await context.close();
  }
};

const runEngineMutationAndDeletionInTwoTabs = async browser => {
  const context = await browser.newContext();
  const editing = await context.newPage();
  const deleting = await context.newPage();
  const editorEngine = await installEngine(editing);
  const deletionEngine = await installEngine(deleting);
  const record = { ...meetingAt('two-tab-record', '두 탭 회의', Date.now()), jobId: 'two-tab-job' };
  let releaseSync;
  const heldSync = new Promise(resolve => { releaseSync = resolve; });
  await editing.route('**/api/outputs/two-tab-job/*', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    editorEngine.deleted.push('unexpected-write-after-delete');
    await heldSync;
    return route.fulfill({ status: 200, json: {} });
  });
  try {
    await editing.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await deleting.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await putMeeting(editing, record);
    const syncSent = editing.waitForRequest('**/api/outputs/two-tab-job/sync-record');
    const sync = editing.evaluate(async record => {
      const { requestMeetingOutputMutation } = await import('/src/meetingOutputMutation.ts');
      return (await requestMeetingOutputMutation(record.id, record.jobId, 'sync-record')).status;
    }, record);
    await syncSent;
    const deleteRecord = () => deleting.evaluate(async record => {
      const { deleteMeetingWithAnalysis } = await import('/src/meetingDeletion.ts');
      return deleteMeetingWithAnalysis(record);
    }, record);
    assert.equal(await deleteRecord(), 'analysis-active');
    assert.deepEqual(deletionEngine.deleted, []);
    releaseSync();
    assert.equal(await sync, 200);
    assert.equal(await deleteRecord(), 'deleted');
    assert.deepEqual(deletionEngine.deleted, [record.jobId]);
    const stale = await editing.evaluate(async record => {
      const { requestMeetingOutputMutation } = await import('/src/meetingOutputMutation.ts');
      return (await requestMeetingOutputMutation(record.id, record.jobId, 'generate-summary', record)).status;
    }, record);
    assert.equal(stale, 409);
    assert.equal(editorEngine.deleted.length, 1, 'only the initial sync can reach the engine');
    console.log('ok - another tab cannot delete a syncing record or recreate its outputs after deletion');
  } finally {
    releaseSync();
    await context.close();
  }
};

const runInitialEngineFailure = async browser => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await installEngine(page);
  const requests = [];
  await page.route('**/api/outputs/*', route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const status = new URL(route.request().url()).pathname.endsWith('-busy') ? 409 : requests.includes(500) ? 404 : 500;
    requests.push(status);
    const detail = status === 409 ? 'analysis_job_active' : status === 500 ? 'output_delete_failed' : 'output_not_found';
    return route.fulfill({ status, json: { detail } });
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await putMeeting(page, { ...meetingAt('delete-busy', '진행 중인 회의', Date.now()), jobId: 'delete-busy' });
    await putMeeting(page, { ...meetingAt('delete-error', '파일 오류가 난 회의', Date.now()), jobId: 'delete-error' });
    const results = await page.evaluate(async () => {
      const { deleteMeetingWithAnalysis } = await import('/src/meetingDeletion.ts');
      const busy = await deleteMeetingWithAnalysis({ id: 'delete-busy', jobId: 'delete-busy' });
      const error = await deleteMeetingWithAnalysis({ id: 'delete-error', jobId: 'delete-error' });
      return [busy, error];
    });
    assert.deepEqual(results, ['analysis-active', 'record-cleanup-pending']);
    assert.deepEqual(await readMeetingIds(page), ['delete-busy', 'delete-error']);
    assert.deepEqual(await pendingCleanups(page), ['delete-error']);
    await page.evaluate(async () => {
      const { flushPendingMeetingOutputCleanups } = await import('/src/meetingDeletion.ts');
      await flushPendingMeetingOutputCleanups();
    });
    assert.deepEqual(await readMeetingIds(page), ['delete-busy']);
    assert.deepEqual(await pendingCleanups(page), []);
    assert.deepEqual(requests, [409, 500, 404]);
    console.log('ok - first 409 keeps the record; first 500 keeps the record and retries possible partial deletion');
  } finally {
    await context.close();
  }
};

const runDraftPersistenceFailure = async browser => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const engine = await installEngine(page);
  const record = { ...meetingAt('draft-persistence-record', '삭제할 회의', Date.now()), jobId: 'draft-persistence-job' };
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await putMeeting(page, record);
    const attempts = await page.evaluate(async record => {
      const { deleteMeetingWithAnalysis } = await import('/src/meetingDeletion.ts');
      localStorage.setItem('analysisResumeDrafts', JSON.stringify([{
        jobId: record.jobId, title: record.title, date: record.date, participants: '', status: 'stopped',
        sourceFilename: 'resume.wav', sourceSize: 1000, sourceLastModified: 123,
        createdAt: record.createdAt, updatedAt: record.updatedAt,
      }]));
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'analysisResumeDrafts') throw new DOMException('failed draft write', 'QuotaExceededError');
        return setItem.call(this, key, value);
      };
      return [await deleteMeetingWithAnalysis(record), await deleteMeetingWithAnalysis(record)];
    }, record);
    assert.deepEqual(attempts, ['record-cleanup-pending', 'record-cleanup-pending']);
    assert.deepEqual(await readMeetingIds(page), [record.id]);
    assert.deepEqual(await pendingCleanups(page), [record.jobId]);
    assert.deepEqual(engine.deleted, [record.jobId]);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(jobId => !localStorage.getItem(`meetingDeletionIntent:${jobId}`), record.jobId);
    assert.deepEqual(await readMeetingIds(page), []);
    assert.deepEqual(engine.deleted, [record.jobId], 'the acknowledged engine deletion is not sent again');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('analysisResumeDrafts') ?? '[]')), []);
    console.log('ok - repeated draft storage failures keep deletion pending until browser storage recovers');
  } finally {
    await context.close();
  }
};

const runReassignedDeletionTarget = async browser => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const engine = await installEngine(page);
  const record = { ...meetingAt('reassigned-record', '보존할 회의', Date.now()), jobId: 'new-analysis-job' };
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await putMeeting(page, record);
    await page.evaluate(async recordId => {
      const { storeMeetingDeletionIntent } = await import('/src/meetingDeletionIntents.ts');
      const { flushPendingMeetingOutputCleanups } = await import('/src/meetingDeletion.ts');
      storeMeetingDeletionIntent({ recordId, jobId: 'old-analysis-job', phase: 'engine' });
      await flushPendingMeetingOutputCleanups();
    }, record.id);
    assert.deepEqual(await readMeetingIds(page), [record.id]);
    assert.deepEqual(await pendingCleanups(page), []);
    assert.deepEqual(engine.deleted, []);
    console.log('ok - a pending deletion cannot delete a browser record now linked to another analysis');
  } finally {
    await context.close();
  }
};

const run = async () => {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  try {
    const scenario = process.env.SIMULATE_MEETING_CLEANUP_SCENARIO;
    if (scenario === 'recovery') {
      await runRecoveryFromNewProfile(browser);
      await runPcCleanupRechecksLink(browser);
      return;
    }
    if (scenario === 'scale') {
      await runScaledDeletion(browser);
      return;
    }
    if (scenario === 'panel') {
      await runCleanupEntryScene(browser);
      await runCleanupScene(browser);
      await runUnresponsiveDeleteScenes(browser);
      return;
    }
    await runCleanupEntryScene(browser);
    await runQueuedCleanupPreservesRecoveredRecord(browser);
    await runDeletionAcrossReload(browser, false);
    await runDeletionAcrossReload(browser, true);
    await runInitialEngineFailure(browser);
    await runEngineMutationAndDeletionInTwoTabs(browser);
    await runDraftPersistenceFailure(browser);
    await runReassignedDeletionTarget(browser);
    if (process.env.SIMULATE_MEETING_CLEANUP_PANEL === '1') {
      await runCleanupScene(browser);
      await runUnresponsiveDeleteScenes(browser);
    }
  } finally {
    await browser.close();
    await stopServer(server);
  }
};

run().catch(error => {
  console.error(error);
  process.exit(1);
});
