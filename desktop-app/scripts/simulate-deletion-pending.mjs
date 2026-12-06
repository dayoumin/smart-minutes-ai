import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';

// N3-SB-1: a record whose deletion could not finish is marked 삭제 대기 in the sidebar and locked in its detail,
// the toast says what happens next, and the recovery sync that finishes it later says so and leaves the record.
let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/?view=minutes';
const shouldStartServer = !process.env.APP_URL;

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

const segments = [
  { start: '00:00:00', end: '00:00:04', speaker: 'SPEAKER_00', text: '이번 주 점검 항목을 확인하겠습니다.' },
  { start: '00:00:05', end: '00:00:09', speaker: 'SPEAKER_01', text: '장비 교정은 금요일까지 마칩니다.' },
];
const meeting = (id, title, jobId, hoursAgo) => {
  const at = new Date(Date.now() - hoursAgo * 3600_000).toISOString();
  return {
    id, title, jobId, date: at, createdAt: at, updatedAt: at,
    participants: '', sourceFile: `${title}.m4a`, meetingPurpose: '주간 점검',
    segments, displaySegments: segments, speakerLabels: { SPEAKER_00: '김연구', SPEAKER_01: '박조사' },
    analysisStatus: 'completed', summary: '', topics: [], decisions: [], actions: [], needsCheck: [],
    topicSections: [], speakerContextSummaries: [],
    generationStatus: { summary: 'not_started', topicSections: 'not_started', speakerContextSummaries: 'not_started', meetingReport: 'not_started' },
  };
};
const PENDING = meeting('pending-record', '삭제 대기 회의', 'pending-job', 1);
const KEPT = meeting('kept-record', '남는 회의', 'kept-job', 3);

const seedDb = (page, records) => page.evaluate(values => new Promise((resolve, reject) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  request.onerror = () => reject(request.error);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('meetings')) db.createObjectStore('meetings', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
  };
  request.onsuccess = () => {
    const db = request.result;
    const transaction = db.transaction(['meetings'], 'readwrite');
    values.forEach(value => transaction.objectStore('meetings').put(value));
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onerror = () => reject(transaction.error);
  };
}), records);

const server = await startServer();
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  let engineDeletes = false;
  const deleteCalls = [];
  await page.route('**/api/**', route => route.fulfill(json(404, { detail: 'not mocked' })));
  await page.route('**/api/health', route => route.fulfill(json(200, { ok: true })));
  await page.route('**/api/settings', route => route.fulfill(json(200, { privacy: { preserve_extracted_audio: false } })));
  await page.route('**/api/models/status', route => route.fulfill(json(200, {
    ready: true, models: [{ key: 'stt_faster_whisper', label: '음성 인식 기본 모델', installed: true, required: true }],
  })));
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill(json(200, { recommended_job_id: null, candidates: [] })));
  await page.route('**/api/outputs/pending-job', route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    deleteCalls.push(engineDeletes ? 'deleted' : 'failed');
    return route.fulfill(engineDeletes ? json(200, { deleted: true }) : json(500, { detail: 'delete_failed' }));
  });

  await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const navigation = page.locator('.barorok-navigation');
  await navigation.waitFor({ timeout: 20000 });
  await seedDb(page, [PENDING, KEPT]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await navigation.getByText(PENDING.title, { exact: true }).first().click();
  await page.getByRole('heading', { name: PENDING.title, exact: true }).waitFor({ timeout: 10000 });

  // An open transcript editor must not outlive the saved deletion (its 저장 would sit in a locked bar).
  await page.locator('#transcript-edit-trigger').click();
  await page.locator('.meeting-detail-shell textarea').first().waitFor({ timeout: 5000 });

  // The engine fails to delete its copy, so the record stays with a saved deletion.
  // The menu trigger shows on hover or focus; the editor took focus away from the sidebar.
  await navigation.getByText(PENDING.title, { exact: true }).first().hover();
  await page.getByRole('button', { name: new RegExp(`^${PENDING.title}, .* 회의록 메뉴$`) }).first().click();
  await page.locator('.menu-item-danger', { hasText: '삭제' }).first().click();
  await page.getByRole('alertdialog').getByRole('button', { name: '삭제', exact: true }).click();

  const pendingToast = page.getByText("삭제를 마치지 못해 목록에 '삭제 대기'로 남겨 두었습니다.", { exact: false });
  await pendingToast.waitFor({ timeout: 10000 });
  const toastText = await pendingToast.innerText();
  assert.match(toastText, /잠시 뒤 자동으로 다시 시도하며, 회의록 목록 메뉴에서 바로 다시 삭제할 수도 있습니다/, 'the toast says what happens next');
  assert.doesNotMatch(toastText, /다시 확인할 때|다시 응답하면/, 'no wording that only fits one cause');

  const pendingRow = navigation.locator('.sidebar-record-row').filter({ hasText: PENDING.title });
  await pendingRow.locator('[data-sidebar-record-age]').filter({ hasText: '삭제 대기' }).waitFor({ timeout: 5000 });
  const keptRow = navigation.locator('.sidebar-record-row').filter({ hasText: KEPT.title });
  assert.notEqual((await keptRow.locator('[data-sidebar-record-age]').innerText()).trim(), '삭제 대기', 'only the pending record is marked');

  const banner = page.locator('.meeting-detail-shell .status-banner').filter({ hasText: '삭제 대기' });
  await banner.waitFor({ timeout: 5000 });
  assert.match(await banner.innerText(), /삭제를 요청한 회의록이라 고칠 수 없습니다/);
  assert.equal(await page.locator('.meeting-detail-actions').getAttribute('inert'), '', 'title and export actions are locked');
  assert.equal(await page.locator('.detail-command-bar-script').getAttribute('inert'), '', 'transcript editing is locked');
  assert.equal(await page.locator('.meeting-detail-shell textarea').count(), 0, 'the open transcript editor was closed');
  console.log('ok - a deletion that could not finish is marked 삭제 대기 and locked, with a toast that names the next step');

  // The engine answers again: the next recovery sync finishes the deletion, says so, and leaves the open record.
  engineDeletes = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByText(`삭제 대기 중이던 "${PENDING.title}" 회의록을 삭제했습니다.`, { exact: true }).waitFor({ timeout: 15000 });
  await pendingRow.waitFor({ state: 'detached', timeout: 10000 });
  await page.getByRole('heading', { name: KEPT.title, exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await page.getByText('선택한 회의록을 찾지 못했습니다', { exact: false }).count(), 0, 'no missing-record error after the automatic deletion');
  assert.equal(await page.locator('.meeting-detail-shell .status-banner').filter({ hasText: '삭제 대기' }).count(), 0);
  assert.equal(deleteCalls.at(-1), 'deleted');
  assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('meetingDeletionIntent:')).length), 0, 'the saved deletion is cleared');
  console.log('ok - the recovery sync finishes the deletion, announces it and moves to the next record');
  await context.close();
} finally {
  await browser.close();
  await stopServer(server);
}
