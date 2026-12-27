import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { BRAND_NAME } from '../src/brand.ts';
import { openTestApp } from './viteServer.mjs';

const app = await openTestApp();
const APP_URL = app.url;

const json = body => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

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

// Presses the plain close, cancel and switch buttons that the flow simulations only display, and checks what each one leaves behind.
const settings = {
  processing: { long_audio_chunk_seconds: 30, enable_long_audio_chunking: true },
  diarization: { enabled: true, generate_during_analysis: true },
  stt: { selected_model: 'faster-whisper-large-v3', device: 'cpu' },
  preprocessing: { enabled: true, normalize_audio: false, normalization_mode: 'speechnorm' },
  privacy: { preserve_extracted_audio: true, auto_save_hwpx_copy: false, auto_save_audio_copy: false },
};
const draft = {
  jobId: 'button-draft', title: '이어갈 회의', date: '2026-12-20T09:00', participants: '', sourceFilename: 'draft.wav', sourceSize: 1024,
  sourceLastModified: 1, status: 'stopped', createdAt: '2026-12-20T09:00:00.000Z', updatedAt: '2026-12-20T09:05:00.000Z', resumeEligible: true, completedChunkCount: 1,
};
const meeting = (id, title, extra = {}) => ({ id, title, date: '2026-12-20', summary: '', participants: '', segments: [], analysisStatus: 'completed', ...extra });

const open = async (browser, { drafts = [] } = {}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (drafts.length) await context.addInitScript(values => {
    if (!sessionStorage.getItem('seeded')) localStorage.setItem('analysisResumeDrafts', JSON.stringify(values));
    sessionStorage.setItem('seeded', '1');
  }, drafts);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const seen = { errors: [], deletes: [], patches: [] };
  page.on('pageerror', error => seen.errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'DELETE' || /cleanup|delete/.test(new URL(request.url()).pathname) && request.method() === 'POST') seen.deletes.push(request.url());
  });
  let saved = structuredClone(settings);
  // Nothing outside the page is contacted: the published release list is a public address.
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(APP_URL).origin ? route.continue() : route.abort());
  await page.route('**/api/**', route => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/health', route => route.fulfill(json({ ok: true })));
  await page.route('**/api/settings', route => {
    const patch = route.request().method() === 'PATCH' ? route.request().postDataJSON() : null;
    if (patch) {
      seen.patches.push(patch);
      saved = Object.fromEntries(Object.entries({ ...saved, ...patch }).map(([key, value]) => [key, value && typeof value === 'object' ? { ...saved[key], ...value } : value]));
    }
    return route.fulfill(json(saved));
  });
  await page.route('**/api/models/status', route => route.fulfill(json({
    ready: true, stt_device_status: { gpu_usable: true, cpu_usable: true },
    models: [{ key: 'stt_faster_whisper', required: true, installed: true, downloadable: true }],
  })));
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill(json({ drafts: drafts.map(value => ({
    job_id: value.jobId, status: 'stopped', stage: 'stopped', resume_supported: true, completed_chunk_count: 1, last_progress: { message: '중지됨', progress: 35 },
  })) })));
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const sidebar = page.locator('.barorok-navigation');
  await sidebar.waitFor();
  return { context, page, seen, sidebar, press: (scope, name) => scope.getByRole('button', { name, exact: true }).click() };
};
const titles = page => page.evaluate(async () => {
  const { getAllMeetings } = await import('/src/meetingRepository.ts');
  return (await getAllMeetings()).map(record => record.title).sort();
});
const folderNames = page => page.evaluate(async () => {
  const { getAllMeetingFolders } = await import('/src/meetingRepository.ts');
  return (await getAllMeetingFolders()).map(folder => folder.name);
});
const cancelDialog = async (page, title) => {
  const dialog = page.getByRole('dialog', { name: title }).or(page.getByRole('alertdialog', { name: title }));
  await dialog.waitFor();
  await dialog.getByRole('button', { name: '취소', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
};

const runSidebar = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    await page.evaluate(async () => {
      const { addMeetingFolder } = await import('/src/meetingRepository.ts');
      await addMeetingFolder('연구 폴더');
    });
    await putMeetings(page, [meeting('a', '첫째 회의', { jobId: 'button-job' }), meeting('b', '둘째 회의')]);

    // 폴더 만들기 → 취소 leaves no folder and no empty input.
    await sidebar.getByRole('button', { name: '폴더 만들기', exact: true }).first().click();
    await sidebar.getByRole('textbox').fill('만들지 않을 폴더');
    await press(sidebar, '취소');
    await sidebar.getByRole('textbox').waitFor({ state: 'hidden' });
    assert.equal(await sidebar.getByText('만들지 않을 폴더').count(), 0);

    await press(sidebar, '연구 폴더 폴더 메뉴');
    await page.locator('.menu-item').filter({ hasText: '삭제' }).click();
    await cancelDialog(page, '"연구 폴더" 폴더를 삭제할까요?');
    await sidebar.getByRole('button', { name: '연구 폴더', exact: true }).waitFor();

    await sidebar.getByRole('button', { name: '첫째 회의', exact: true }).hover(); // The row menu appears on hover.
    await sidebar.getByRole('button', { name: /^첫째 회의, .*회의록 메뉴$/ }).click();
    await page.locator('.menu-item').filter({ hasText: '삭제' }).click();
    await cancelDialog(page, '"첫째 회의" 회의록을 삭제할까요?');

    // 상단 고정 and 고정 해제 for a folder and a meeting.
    for (const [row, menu, kind] of [['연구 폴더', '연구 폴더 폴더 메뉴', 'folder'], ['첫째 회의', /^첫째 회의, .*회의록 메뉴$/, 'meeting']]) {
      for (const [action, pinned] of [['상단 고정', true], ['고정 해제', false]]) {
        await sidebar.getByRole('button', { name: row, exact: true }).hover();
        await sidebar.getByRole('button', { name: menu }).click();
        await page.locator('.menu-item').filter({ hasText: action }).click();
        await page.waitForFunction(async ([name, wanted, folder]) => {
          const repository = await import('/src/meetingRepository.ts');
          const item = folder ? (await repository.getAllMeetingFolders()).find(value => value.name === name)
            : (await repository.getAllMeetings()).find(value => value.title === name);
          return Boolean(item?.pinned) === wanted;
        }, [row, pinned, kind === 'folder']);
      }
    }

    // The name at the top returns from a meeting to the first screen.
    await press(sidebar, '첫째 회의');
    await page.getByRole('heading', { name: '첫째 회의', exact: true }).waitFor();
    await press(sidebar, `${BRAND_NAME} 첫 화면`);
    await page.getByRole('heading', { name: '새 회의록', exact: true }).waitFor();

    // 계속 작성 keeps the text that was being written.
    const title = page.getByRole('textbox', { name: '회의 제목', exact: false }).first();
    await title.fill('작성 중인 제목');
    await press(sidebar, '둘째 회의');
    await press(page, '계속 작성');
    assert.equal(await title.inputValue(), '작성 중인 제목');
    await title.fill('');

    for (const width of [1280, 900]) { // The narrow window folds the menu to icons.
      await page.setViewportSize({ width, height: 900 });
      await page.locator(`.barorok-navigation${width === 900 ? '[data-mode="rail"]' : ':not([data-mode="rail"])'}`).waitFor();
      const trigger = sidebar.getByRole('button', { name: 'PC 버전 받기', exact: true });
      await trigger.click();
      const guide = page.getByRole('dialog', { name: 'PC 버전 받기' });
      await guide.getByRole('button', { name: 'PC 버전 안내 닫기', exact: true }).click();
      await guide.waitFor({ state: 'detached' });
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'PC 버전 받기');
    }
    await press(page, '파일은 이 PC 밖으로 나가지 않습니다. 처리·보관 방식 자세히');
    await press(page, '처리·보관 방식 닫기');
    await page.getByRole('dialog', { name: '처리·보관 방식' }).waitFor({ state: 'detached' });

    // Read again after everything else, so a deletion that ran late is seen too.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sidebar.getByRole('button', { name: '둘째 회의', exact: true }).waitFor();
    assert.deepEqual(await folderNames(page), ['연구 폴더']);
    assert.deepEqual(await titles(page), ['둘째 회의', '첫째 회의']);
    assert.deepEqual(seen.deletes, [], 'a cancelled deletion asks the engine for nothing');
    assert.deepEqual(seen.errors, []);
    console.log('ok - sidebar, first screen and guidance close and cancel buttons');
  } finally { await context.close(); }
};

const runSearch = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    await putMeetings(page, [meeting('a', '첫째 회의'), meeting('b', '둘째 회의'), meeting('c', '셋째 회의')]);
    await sidebar.getByRole('button', { name: '셋째 회의', exact: true }).waitFor();
    await press(sidebar, '회의록 검색');
    const archive = page.getByRole('dialog', { name: '회의록 검색' });
    await press(archive, '선택');
    const all = archive.getByRole('checkbox', { name: /모두 선택/ });
    await all.click();
    await archive.getByText('3개 중 3개 선택', { exact: true }).waitFor();
    await all.click();
    await archive.getByText('3개 중 0개 선택', { exact: true }).waitFor();
    const remove = archive.getByRole('button', { name: '선택한 회의록 삭제', exact: true });
    assert.equal(await remove.isDisabled(), true);
    for (const name of ['첫째 회의', '둘째 회의']) await archive.locator('.meeting-archive-item').filter({ hasText: name }).getByRole('checkbox').click();
    await remove.click();
    await cancelDialog(page, '회의록 2개를 삭제할까요?');
    assert.equal((await titles(page)).length, 3);
    await archive.getByText('3개 중 2개 선택', { exact: true }).waitFor();
    await remove.click();
    await press(page.getByRole('dialog', { name: '회의록 2개를 삭제할까요?' }).or(page.getByRole('alertdialog', { name: '회의록 2개를 삭제할까요?' })), '삭제');
    await page.waitForFunction(() => document.querySelectorAll('.meeting-archive-item').length === 1);
    assert.deepEqual(await titles(page), ['셋째 회의']);
    const cancelSelection = archive.getByRole('button', { name: '선택 취소', exact: true });
    if (await cancelSelection.count()) await cancelSelection.click();
    await archive.locator('.meeting-archive-item').getByRole('button').click();
    await page.getByRole('heading', { name: '셋째 회의', exact: true }).waitFor();
    assert.equal(await archive.count(), 0, 'a result opens its meeting and closes the search');
    assert.deepEqual(seen.errors, []);
    console.log('ok - search selects, cancels, deletes only the chosen meetings and opens a result');
  } finally { await context.close(); }
};

const runSettings = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    await press(sidebar, '설정');
    const dialog = page.getByRole('dialog', { name: '설정' });
    const patched = async (section, key, value) => {
      const deadline = Date.now() + 10000;
      while (!seen.patches.some(patch => patch[section]?.[key] === value)) {
        assert.ok(Date.now() < deadline, `${section}.${key}=${value} was not saved: ${JSON.stringify(seen.patches)}`);
        await sleep(50);
      }
    };
    await dialog.getByRole('checkbox', { name: '음량 자동 보정', exact: true }).click();
    await patched('preprocessing', 'normalize_audio', true);
    await dialog.getByRole('checkbox', { name: '음성 파일 자동 저장', exact: true }).click();
    await patched('privacy', 'auto_save_audio_copy', true);
    await dialog.getByRole('combobox', { name: '분석 장치', exact: true }).selectOption('cuda');
    await patched('stt', 'device', 'cuda');
    const removal = dialog.locator('.settings-engine-removal');
    await removal.locator('summary').click();
    await removal.getByText('제거 방법', { exact: true }).waitFor();
    await removal.locator('summary').click();
    assert.equal(await removal.getAttribute('open'), null);
    await press(dialog, '설정 닫기');
    await press(sidebar, '설정');
    await page.waitForFunction(() => document.querySelector('[aria-label="음량 자동 보정"]')?.checked && document.querySelector('[aria-label="음성 파일 자동 저장"]')?.checked);
    assert.equal(await dialog.getByRole('combobox', { name: '분석 장치', exact: true }).inputValue(), 'cuda');
    assert.deepEqual(seen.errors, []);
    console.log('ok - settings switches save and are still set after reopening');
  } finally { await context.close(); }
};

const runDraft = async browser => {
  const { context, page, seen, press } = await open(browser, { drafts: [draft] });
  try {
    await page.locator('.writer-recovery').getByRole('heading', { name: '이어갈 회의' }).waitFor();
    await press(page.locator('.writer-recovery'), '이어서 분석');
    await press(page, '이어갈 회의 분석 기록 삭제');
    await cancelDialog(page, /분석.*기록을 삭제할까요\?/);
    await page.getByRole('button', { name: '이어갈 회의 분석 기록 삭제', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('analysisResumeDrafts') ?? '[]').length), 1);
    assert.deepEqual(seen.deletes, []);
    assert.deepEqual(seen.errors, []);
    console.log('ok - cancelling keeps the stopped analysis');
  } finally { await context.close(); }
};

let browser;
try {
  browser = await chromium.launch({ headless: true });
  const results = await Promise.allSettled([runSidebar, runSearch, runSettings, runDraft].map(run => run(browser)));
  const failures = results.filter(result => result.status === 'rejected');
  for (const failure of failures) console.error(failure.reason);
  assert.equal(failures.length, 0, `${failures.length} button scenario(s) failed`);
} finally {
  await browser?.close();
  await app.stop();
}
