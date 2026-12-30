import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { openTestApp } from './viteServer.mjs';
import { installAppDialogs } from './appDialogHarness.mjs';

let APP_URL;

const installBaseRoutes = async page => {
  page.setDefaultNavigationTimeout(60000);
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }));
  await page.route('**/api/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));
  await page.route('**/api/settings', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ diarization: { enabled: true, generate_during_analysis: true } }),
  }));
  await page.route('**/api/models/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ready: true, models: [] }),
  }));
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [] }),
  }));
};

const putMeetings = async (page, meetings, folders = []) => page.evaluate(({ meetings, folders }) => new Promise((resolve, reject) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  request.onerror = () => reject(request.error);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('meetings')) db.createObjectStore('meetings', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
  };
  request.onsuccess = () => {
    const db = request.result;
    const transaction = db.transaction(folders.length ? ['meetings', 'folders'] : 'meetings', 'readwrite');
    meetings.forEach(meeting => transaction.objectStore('meetings').put(meeting));
    folders.forEach(folder => transaction.objectStore('folders').put(folder));
    transaction.oncomplete = () => {
      db.close();
      window.dispatchEvent(new Event('meetings:updated'));
      resolve();
    };
    transaction.onerror = () => reject(transaction.error);
  };
}), { meetings, folders });

const assertNoHorizontalOverflow = async page => {
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    workspace: (() => {
      const element = document.querySelector('.barorok-workspace');
      return element ? element.scrollWidth - element.clientWidth : 0;
    })(),
  }));
  assert.ok(overflow.document <= 0, `document overflowed by ${overflow.document}px`);
  assert.ok(overflow.workspace <= 0, `workspace overflowed by ${overflow.workspace}px`);
};

const openArchive = async page => {
    const sidebar = page.locator('.barorok-navigation');
    const archiveEntry = sidebar.getByRole('button', { name: '회의록 검색', exact: true });
    const menu = page.getByRole('button', { name: '메뉴', exact: true });
    await archiveEntry.or(menu).first().waitFor();
    if (await menu.isVisible()) await page.getByRole('button', { name: '메뉴', exact: true }).click();
    await archiveEntry.hover();
    assert.equal((await archiveEntry.innerText()).trim(), '회의록 검색', 'the entry says what it does');
    assert.equal(await archiveEntry.getAttribute('title'), null);
    assert.equal(await page.getByRole('tooltip', { name: '회의록 검색' }).count(), 0);
    assert.ok(await archiveEntry.locator('svg').isVisible());
    await archiveEntry.click();
    await page.getByRole('dialog', { name: '회의록 검색', exact: true }).waitFor({ timeout: 10000 });
};

const openBackupSettings = async page => {
    await page.locator('.barorok-navigation').getByRole('button', { name: '설정', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '설정', exact: true });
    await settings.getByRole('group', { name: '회의록 백업' }).and(page.locator('[aria-busy="false"]')).waitFor();
    return settings;
};

const importBackup = async (page, backupFile) => {
  const chooseBackup = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '회의록 백업 가져오기', exact: true }).click();
  await (await chooseBackup).setFiles(backupFile);
};

const runArchiveFlow = async browser => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 720 } });
  const page = await context.newPage();
  await installBaseRoutes(page);
  const now = new Date();
  const recentDate = now.toISOString();
  const oldDate = '2020-01-15T10:00:00.000Z';
  page.on('pageerror', error => console.error(error.message));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    // At 1100px the sidebar items sit in the closed 메뉴 drawer; the page heading shows the app is ready.
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 60000 });
    await putMeetings(page, [
      {
        id: 'archive-recent-meeting',
        jobId: 'legacy-shared-analysis',
        title: '하반기 운영 회의',
        date: recentDate,
        createdAt: recentDate,
        updatedAt: recentDate,
        participants: '김대리, 이과장',
        meetingPurpose: '하반기 예산과 보도자료 준비',
        summary: '예산과 배포 일정을 확정했습니다.',
        topics: ['예산', '배포'],
        decisions: ['하반기 예산을 3천만 원으로 확정', '9월 첫째 주 배포 승인'],
        actions: ['김대리가 보도자료 초안을 작성'],
        segments: [{ start: '00:00:10', end: '00:00:20', speaker: '김대리', text: '예산은 3천만 원으로 확정하겠습니다.' }],
        displaySegments: [{ start: '00:00:10', end: '00:00:20', speaker: '김대리', text: '예산은 3천만 원으로 확정하겠습니다.' }],
        speakerLabels: {},
        analysisStatus: 'diarization_in_progress',
        analysisNotes: [
          '회의록 HWPX을 다운로드 폴더에 자동 저장했습니다. 음성 파일은 앱 안에 보관됩니다. 결과 화면에서 필요할 때 저장할 수 있습니다.',
          '이전 음성 인식 진행분 2개 구간을 재사용했습니다.',
        ],
      },
      {
        id: 'archive-old-meeting',
        jobId: 'legacy-shared-analysis',
        title: '이전 장비 회의',
        date: oldDate,
        createdAt: oldDate,
        updatedAt: oldDate,
        participants: '박주임',
        meetingPurpose: '장비 교체 검토',
        summary: '구형 장비를 유지하기로 했습니다.',
        topics: ['장비'],
        decisions: ['구형 장비를 1년 더 유지'],
        actions: ['교체 비용을 다시 조사'],
        segments: [],
        displaySegments: [],
        speakerLabels: {},
      },
    ]);

    await openArchive(page);
    const archive = page.locator('.meeting-archive');
    const rows = archive.getByRole('listitem');
    const assertResults = async count => {
      await archive.getByText(count + '건', { exact: true }).waitFor();
      assert.equal(await rows.count(), count);
    };
    await assertResults(2);
    assert.equal(await archive.getByRole('group', { name: '기록 종류' }).count(), 0);
    assert.equal(await archive.getByRole('group', { name: '회의록 백업' }).count(), 0);
    if (process.env.ARCHIVE_SCREENSHOT_PATH) await page.screenshot({ path: process.env.ARCHIVE_SCREENSHOT_PATH + '.meetings.png', animations: 'disabled' });
    assert.deepEqual(await archive.getByLabel('기간').locator('option').allTextContents(),
      ['전체 기간', '최근 30일', '최근 180일']);
    assert.deepEqual(await page.evaluate(async () => {
      const { buildMeetingArchiveItems, filterMeetingArchiveItems } = await import('/src/meetingArchiveModel.ts');
      const now = Date.UTC(2026, 11, 1);
      const records = [30, 31, 180, 181].map(days => ({
        id: String(days), date: new Date(now - days * 86400000).toISOString(), title: String(days),
      }));
      return [30, 180, null].map(periodDays => filterMeetingArchiveItems(buildMeetingArchiveItems(records), {
        now, query: '', filter: 'meetings', periodDays,
      }).map(item => item.meetingId));
    }), [['30'], ['30', '31', '180'], ['30', '31', '180', '181']], 'date limits include the exact cutoff');
    assert.deepEqual(await page.evaluate(async () => {
      const { buildMeetingArchiveItems, filterMeetingArchiveItems } = await import('/src/meetingArchiveModel.ts');
      const items = buildMeetingArchiveItems([
        { id: 'legacy', date: '날짜 미정', createdAt: '2026-12-20T12:00:00', title: '이전 기록' },
        { id: 'valid-date', date: '2026. 12. 20.', createdAt: '2026-11-10T12:00:00', title: '기존 날짜 형식' },
      ]);
      const found = filterMeetingArchiveItems(items, {
        now: new Date('2026-12-28T12:00:00').getTime(), query: '2026-12-20', filter: 'meetings', periodDays: 30,
      });
      return found.map(item => [item.meetingId, item.meetingDate]);
    }), [['legacy', '2026-12-20T12:00:00'], ['valid-date', '2026. 12. 20.']], 'search and period use the displayed date, including valid legacy formats');
    await archive.getByRole('button', { name: '선택', exact: true }).click();
    await archive.getByRole('listitem').first().getByRole('checkbox').check();
    if (process.env.ARCHIVE_SCREENSHOT_PATH) await page.screenshot({ path: process.env.ARCHIVE_SCREENSHOT_PATH + '.selection.png', animations: 'disabled' });
    await archive.getByRole('button', { name: '선택 취소', exact: true }).click();
    await assertResults(2);
    assert.equal(await archive.locator('time:not(.sr-only)').count(), 2, 'one visible date per meeting');
    await archive.getByRole('searchbox').fill('박주임');
    await assertResults(1);
    for (const days of ['30', '180']) {
      await archive.getByLabel('기간').selectOption(days);
      await archive.getByText('검색 결과가 없습니다.', { exact: true }).waitFor();
      await assertResults(0);
    }
    await archive.getByRole('button', { name: '검색 초기화' }).click();
    assert.equal(await archive.getByRole('searchbox').evaluate(el => document.activeElement === el), true);
    await assertResults(2);
    await archive.getByRole('button', { name: '회의록 검색 닫기' }).click();
    await page.locator('.sidebar-archive-button:focus, .sidebar-rail-expand:focus').waitFor();
    const settings = await openBackupSettings(page);
    if (process.env.ARCHIVE_SCREENSHOT_PATH) await page.screenshot({ path: process.env.ARCHIVE_SCREENSHOT_PATH + '.backup.png', animations: 'disabled' });
    const downloadEvent = page.waitForEvent('download');
    await settings.getByRole('button', { name: '회의록 백업 내보내기', exact: true }).click();
    const localBackup = await downloadEvent;
    const backupFile = await localBackup.path();
    const { meetings, format } = JSON.parse(await readFile(backupFile, 'utf8'));
    assert.equal(format, 'lmo-meeting-library');
    assert.deepEqual(meetings.map(record => record.id).sort(), ['archive-old-meeting', 'archive-recent-meeting']);
    await importBackup(page, backupFile);
    await page.getByRole('status').filter({ hasText: '기록 2건은 건너뛰었습니다.' }).waitFor();
    await settings.getByRole('button', { name: '설정 닫기' }).click();

    const restoredContext = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    try {
      const restoredPage = await restoredContext.newPage();
      await installBaseRoutes(restoredPage);
      const deletedOutputs = [];
      await restoredPage.route('**/api/outputs/**', route => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() === 'DELETE') {
          deletedOutputs.push(path);
          return route.fulfill({ status: 204 });
        }
        if (path.endsWith('/generation-progress/diarization')) return route.fulfill({ json: { active: false, status: 'idle' } });
        if (path.endsWith('/generation-diarization-source')) return route.fulfill({ json: { available: true } });
        return route.fulfill({ status: 404 });
      });
      await restoredPage.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      const restoredSettings = await openBackupSettings(restoredPage);
      await importBackup(restoredPage, backupFile);
      await restoredPage.getByRole('status').filter({ hasText: '회의록 2건과 폴더 0개를 가져왔습니다.' }).waitFor();
      await restoredSettings.getByRole('button', { name: '설정 닫기' }).click();
      await openArchive(restoredPage);
      const restoredArchive = restoredPage.getByRole('dialog', { name: '회의록 검색' });
      await restoredArchive.getByRole('searchbox').fill('1년 더');
      await restoredArchive.getByRole('listitem').filter({ hasText: '구형 장비를 1년 더 유지' }).waitFor();
      await restoredArchive.getByRole('searchbox').fill('3천만');
      await restoredArchive.getByRole('listitem')
        .filter({ hasText: '하반기 예산을 3천만 원으로 확정' }).getByRole('button').click();
      await restoredPage.locator('.meeting-detail-shell').getByRole('heading', { name: '하반기 운영 회의' }).waitFor();
      const retryDiarization = restoredPage.getByRole('button', { name: '참석자 구분 실행' });
      await retryDiarization.waitFor();
      await restoredPage.getByText('참석자 구분 모델을 확인하지 못했습니다.', { exact: true }).waitFor();
      assert.equal(await retryDiarization.isDisabled(), true);
      await restoredPage.route('**/api/models/status', route => route.fulfill({
        json: { ready: true, models: [{ key: 'diarization', installed: true, required: false }] },
      }));
      await restoredPage.getByRole('button', { name: '다시 확인', exact: true }).click();
      await restoredPage.getByText('중지됨', { exact: true }).waitFor();
      await restoredPage.locator('button[aria-label="참석자 구분 실행"]:enabled').waitFor();
      assert.equal(await retryDiarization.isEnabled(), true);
      await restoredPage.getByText('회의록 HWPX을 다운로드 폴더에 자동 저장했습니다. 분석이 끝났을 때 음성 파일을 이 앱에 보관했습니다.', { exact: true }).waitFor();
      await restoredPage.getByText('이전 음성 인식 진행분 2개 구간을 재사용했습니다.', { exact: true }).waitFor();
      assert.equal(await restoredPage.getByText('결과 화면에서 필요할 때 저장할 수 있습니다.', { exact: false }).count(), 0);
      assert.equal(await restoredPage.getByRole('button', { name: '음성 파일을 다운로드 폴더에 저장' }).count(), 0);

      const result = await restoredPage.evaluate(async () => {
        const { getAllMeetings } = await import('/src/meetingRepository.ts');
        const { deleteMeetingWithAnalysis } = await import('/src/meetingDeletion.ts');
        const { upsertMeetingRecord } = await import('/src/analysisMeetingPersistence.ts');
        const originals = await getAllMeetings();
        const first = originals.find(record => record.id === 'archive-recent-meeting');
        const second = originals.find(record => record.id === 'archive-old-meeting');
        const removeFirst = await deleteMeetingWithAnalysis(first);
        const live = { id: second.jobId, jobId: second.jobId, date: second.date, title: 'Live analysis',
          participants: '', summary: 'New transcript', analysisStatus: 'completed' };
        const savedId = await upsertMeetingRecord(live);
        const storedId = await upsertMeetingRecord({ ...live, summary: 'Final transcript' });
        const saved = await getAllMeetings();
        const removeLive = await deleteMeetingWithAnalysis(live);
        const remaining = await getAllMeetings();
        const removeLast = await deleteMeetingWithAnalysis(second);
        return { savedId, storedId, saved, second, removeFirst, removeLive, remaining, removeLast,
          final: await getAllMeetings() };
      });
      assert.equal(result.savedId, 'legacy-shared-analysis');
      assert.equal(result.storedId, result.savedId);
      assert.equal(result.saved.find(record => record.id === result.savedId)?.summary, 'Final transcript');
      assert.deepEqual(result.saved.find(record => record.id === result.second.id), result.second);
      assert.deepEqual(result.remaining, [result.second]);
      assert.deepEqual([result.removeFirst, result.removeLive, result.removeLast], ['deleted', 'deleted', 'deleted']);
      assert.deepEqual(result.final, []);
      assert.deepEqual(deletedOutputs, ['/api/outputs/legacy-shared-analysis']);

      const legacy = await restoredPage.evaluate(async () => {
        const { addMeeting, appendMeetingLibrary, getAllMeetings } = await import('/src/meetingRepository.ts');
        const { getAnalysisResumeDraft, upsertAnalysisResumeDraft } = await import('/src/analysisResumeDrafts.ts');
        const { deleteMeetingWithAnalysis } = await import('/src/meetingDeletion.ts');
        const { upsertMeetingRecord } = await import('/src/analysisMeetingPersistence.ts');
        const jobId = 'legacy-owner-analysis';
        const live = { id: jobId, jobId, date: '2026-12-10', title: 'Live analysis', participants: '',
          summary: 'New transcript', analysisStatus: 'completed' };
        const owner = { ...live, id: 'legacy-owner', summary: 'Previous transcript' };
        const backup = { ...live, summary: 'Backup transcript' };
        const sibling = { ...backup, id: 'restored-sibling' };
        await addMeeting(owner);
        await appendMeetingLibrary({ meetings: [backup, sibling], folders: [] }, () => []);
        const savedId = await upsertMeetingRecord(live);
        const saved = await getAllMeetings();
        const now = new Date().toISOString();
        upsertAnalysisResumeDraft({ jobId, status: 'stopped', date: owner.date, title: owner.title,
          sourceFilename: 'stopped.wav', transcriptReady: true, createdAt: now, updatedAt: now });
        const deletedBackup = await deleteMeetingWithAnalysis(backup);
        const draftAfterBackup = getAnalysisResumeDraft(jobId)?.status;
        const deletedOwner = await deleteMeetingWithAnalysis(owner);
        const remaining = await getAllMeetings();
        return { savedId, saved, deletedBackup, draftAfterBackup, deletedOwner,
          hasDraftAfterOwner: Boolean(getAnalysisResumeDraft(jobId)), remaining };
      });
      assert.equal(legacy.savedId, 'legacy-owner');
      assert.equal(legacy.saved.find(record => record.id === 'legacy-owner')?.summary, 'New transcript');
      assert.equal(legacy.saved.find(record => record.id === 'legacy-owner-analysis')?.summary, 'Backup transcript');
      assert.equal(legacy.deletedBackup, 'deleted');
      assert.equal(legacy.draftAfterBackup, 'stopped');
      assert.equal(legacy.deletedOwner, 'deleted');
      assert.equal(legacy.hasDraftAfterOwner, false);
      assert.deepEqual(legacy.remaining.map(record => record.id), ['restored-sibling']);
      assert.deepEqual(deletedOutputs, ['/api/outputs/legacy-shared-analysis']);
    } finally {
      await restoredContext.close();
    }

    await openArchive(page);
    const search = archive.getByRole('searchbox');
    await search.fill('예산');
    await assertResults(1);
    assert.equal(await archive.locator('.archive-search-highlight').count() > 0, true);
    await assertNoHorizontalOverflow(page);
    if (process.env.ARCHIVE_SCREENSHOT_PATH) {
      await page.screenshot({ path: process.env.ARCHIVE_SCREENSHOT_PATH, fullPage: true });
    }

    for (const [query, preview] of [
      ['1년 더', '구형 장비를 1년 더 유지'],
      ['배포 승인', '9월 첫째 주 배포 승인'],
      ['초안을 작성', '김대리가 보도자료 초안을 작성'],
      ['교체 비용', '교체 비용을 다시 조사'],
      ['3천만', '하반기 예산을 3천만 원으로 확정'],
    ]) {
      await search.fill(query);
      await rows.filter({ hasText: preview }).waitFor();
      await assertResults(1);
      await archive.locator('.archive-search-highlight').filter({ hasText: query }).first().waitFor();
    }
    await search.fill('');
    await archive.getByLabel('기간').selectOption('30');
    await assertResults(1);
    await rows.filter({ hasText: '하반기 운영 회의' }).waitFor();
    await search.fill('3천만');
    await rows.filter({ hasText: '하반기 예산을 3천만 원으로 확정' }).getByRole('button').click();
    await page.locator('.meeting-detail-shell').getByRole('heading', { name: '하반기 운영 회의' }).waitFor({ timeout: 10000 });
    await openArchive(page);
    await page.setViewportSize({ width: 760, height: 720 });
    await archive.getByRole('searchbox').waitFor();
    await archive.getByRole('searchbox').fill('없는 제목');
    await archive.getByRole('button', { name: '검색 초기화' }).waitFor();
    await assertNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 520, height: 720 });
    await archive.getByRole('button', { name: '검색 초기화' }).click();
    await archive.getByRole('list').waitFor();
    await assertNoHorizontalOverflow(page);
    console.log('ok - meeting archive search and decision timeline flow');
  } finally {
    await context.close();
  }
};

const runEmptyArchive = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await installBaseRoutes(page);
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
    // The search entry needs a record; the dialog becomes empty when the last one goes while it is open.
    await putMeetings(page, [{ id: 'last-meeting', title: '마지막 회의', date: '2026-05-01 10:00', summary: '', participants: '', segments: [], analysisStatus: 'completed' }]);
    await openArchive(page);
    const archive = page.locator('.meeting-archive');
    await archive.getByRole('listitem').waitFor();
    await page.evaluate(() => new Promise(resolve => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      request.onsuccess = () => {
        const transaction = request.result.transaction('meetings', 'readwrite');
        transaction.objectStore('meetings').delete('last-meeting');
        transaction.oncomplete = () => { request.result.close(); window.dispatchEvent(new Event('meetings:updated')); resolve(); };
      };
    }));
    await archive.getByText('저장된 회의록이 없습니다.', { exact: true }).waitFor();
    assert.equal(await archive.getByRole('searchbox').count(), 1);
    assert.equal(await archive.getByRole('button', { name: 'PC에서 회의록 복구' }).count(), 0);
    await page.mouse.move(0, 0);
    if (process.env.ARCHIVE_SCREENSHOT_PATH) await page.screenshot({ path: process.env.ARCHIVE_SCREENSHOT_PATH + '.empty.png', animations: 'disabled' });
    await page.keyboard.press('Escape');
    await archive.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '새 회의록', exact: true }).and(page.locator(':focus')).waitFor();
    const settings = await openBackupSettings(page);
    const recovery = settings.getByRole('button', { name: 'PC에서 회의록 복구' });
    assert.equal(await recovery.count(), 0);
    await page.route('**/api/stored-analyses', route => route.fulfill({
      json: { analyses: [{ job_id: 'unlinked-analysis', completed_at: '2026-05-01T12:00:00Z', size_bytes: 1024 }] },
    }));
    await page.evaluate(() => window.dispatchEvent(new Event('meetings:updated')));
    await recovery.click();
    const dialog = page.getByRole('dialog', { name: 'PC에서 회의록 복구', exact: true });
    await dialog.waitFor();
    assert.equal(await settings.count(), 0);
    await dialog.getByRole('button', { name: '복구 창 닫기' }).click();
    await settings.waitFor();
    await assertNoHorizontalOverflow(page);
    console.log('ok - meeting archive empty state');
  } finally {
    await context.close();
  }
};

const runScaledArchiveFlow = async browser => {
  for (const [width, segmentCount] of [[1360, 20], [860, 600]]) {
    const context = await browser.newContext({ viewport: { width, height: 720 } });
    const page = await context.newPage();
    await installBaseRoutes(page);
    try {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 15000 });
      const result = await page.evaluate(async segmentCount => {
        const { addMeeting, addMeetingFolder, getAllMeetings, getMeetingById } = await import('/src/meetingRepository.ts');
        const { upsertMeetingRecord } = await import('/src/analysisMeetingPersistence.ts');
        const folder = await addMeetingFolder('오래된 기록 폴더');
        const values = Array.from({ length: 101 }, (_, index) => {
          const segments = Array.from({ length: segmentCount }, (_, segment) => ({
            start: new Date(segment * 6000).toISOString().slice(11, 19),
            end: new Date(segment * 6000 + 4000).toISOString().slice(11, 19),
            speaker: 'SPEAKER_00', text: `합성 검증 발화 ${index}-${segment}. 운영과 자료 보존을 논의합니다.`,
          }));
          return {
            id: `scale-${index}`, jobId: `scale-job-${index}`, folderId: folder.id,
            title: index === 0 ? '오래된 검증 회의' : index === 1
              ? '상반기 사업 운영 및 부서별 공동 연구 계획 검토 '.repeat(4) + '장비 도입 최종안'
              : `검증 회의 ${index + 1}`,
            date: new Date(Date.UTC(2026, 1, index + 1)).toISOString(),
            participants: '', summary: '', segments, displaySegments: segments.map(item => ({ ...item })),
            decisions: index === 0 ? [] : Array.from({ length: 8 }, (_, decision) => `결정 ${decision}`),
            analysisStatus: 'completed', speakerLabels: { SPEAKER_00: '담당자' },
          };
        });
        for (const meeting of values.slice(0, 99)) await addMeeting(meeting);
        const counts = [(await getAllMeetings()).length];
        for (const meeting of values.slice(99)) {
          await upsertMeetingRecord(meeting);
          counts.push((await getAllMeetings()).length);
        }
        return { counts, newest: (await getMeetingById('scale-100')).segments.length };
      }, segmentCount);
      assert.deepEqual(result, { counts: [99, 100, 101], newest: segmentCount });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 15000 });
      await openArchive(page);
      const results = page.getByRole('list', { name: '회의록 검색 결과' });
      await results.getByRole('listitem').nth(49).waitFor({ timeout: 15000 });
      assert.equal(await results.getByRole('listitem').count(), 50);
      await page.locator('.meeting-archive').getByText('101건', { exact: true }).waitFor();
      await page.getByRole('button', { name: '검색 결과 더 보기' }).click();
      assert.equal(await results.getByRole('listitem').count(), 100);
      await page.getByRole('button', { name: '검색 결과 더 보기' }).press('Enter');
      assert.equal(await results.getByRole('listitem').count(), 101);
      await results.getByRole('listitem').last().locator('button:focus').waitFor();
      assert.equal(await page.getByRole('button', { name: '검색 결과 더 보기' }).count(), 0);
      await page.getByLabel('기간').selectOption('30');
      await page.getByText('검색 결과가 없습니다.', { exact: true }).waitFor();
      await page.getByLabel('기간').selectOption('');
      await page.getByRole('searchbox').fill('장비 도입 최종안');
      const longTitle = results.getByRole('button', { name: /장비 도입 최종안/ }).locator('strong');
      await longTitle.locator('mark').waitFor();
      assert.ok(await longTitle.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'matched title suffix remains visible');
      assert.equal(await results.getByRole('listitem').count(), 1);
      await assertNoHorizontalOverflow(page);
      await page.getByRole('searchbox').fill('오래된 검증 회의');
      await results.getByRole('button', { name: /오래된 검증 회의/ }).press('Enter');
      const title = page.getByRole('heading', { name: '오래된 검증 회의', exact: true });
      await title.waitFor();
      assert.equal(await title.evaluate(element => element === document.activeElement), true);
      await assertNoHorizontalOverflow(page);
      console.log(`ok - ${width}px, 99→101 meetings with ${segmentCount} segments, oldest no-decision record opened`);
    } finally {
      await context.close();
    }
  }
};

const runFolderFlow = async browser => {
  // Below 1200px the sidebar collapses into a top bar with a 메뉴 drawer; this flow works in the expanded list.
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  await installBaseRoutes(page);
  const original = {
    id: 'folder-preservation-meeting', title: '폴더 선택 전 회의', date: '2026-10-18T09:00:00',
    summary: '기존 요약을 유지합니다.', segments: [], displaySegments: [], speakerLabels: {},
  };
  const other = { ...original, id: 'folder-other-meeting', title: '다른 기존 회의' };
  const readStored = () => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('MeetingHistoryDB', 2);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction(['meetings', 'folders'], 'readonly');
      const meetings = transaction.objectStore('meetings').getAll();
      const folders = transaction.objectStore('folders').getAll();
      transaction.oncomplete = () => {
        db.close();
        resolve({ meetings: meetings.result, folders: folders.result });
      };
      transaction.onerror = () => { db.close(); reject(transaction.error); };
    };
  }));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    const sidebar = page.locator('.barorok-navigation');
    await sidebar.getByRole('button', { name: '폴더 만들기', exact: true }).waitFor();
    await putMeetings(page, [original, other]);
    const recordButton = sidebar.getByRole('button', { name: original.title, exact: true });
    const otherButton = sidebar.getByRole('button', { name: other.title, exact: true });
    await recordButton.waitFor();
    await otherButton.waitFor();
    await recordButton.locator('xpath=..').hover();
    await recordButton.locator('xpath=..').locator('[data-sidebar-record-menu-trigger]').click();
    assert.equal(await sidebar.getByRole('button', { name: '폴더 이동', exact: true }).isDisabled(), true, 'no empty submenu before folders exist');
    await page.keyboard.press('Escape');
    const createFolder = async name => {
      await sidebar.getByRole('button', { name: '폴더 만들기', exact: true }).click();
      await page.getByLabel('새 폴더 이름').fill(name);
      await page.getByRole('button', { name: '만들기', exact: true }).click();
      const button = sidebar.getByRole('button', { name, exact: true });
      await button.waitFor();
      // Folder insertion renders before the creation handler finishes; wait for its settled UI.
      await page.getByLabel('새 폴더 이름').waitFor({ state: 'detached' });
      return button;
    };
    const folderA = await createFolder('첫 폴더');
    assert.equal(await folderA.getAttribute('aria-expanded'), 'false');
    assert.equal(await recordButton.isVisible(), true, 'creating a folder keeps existing records visible');
    assert.equal(await otherButton.isVisible(), true);
    assert.deepEqual((await readStored()).meetings, [other, original].sort((a, b) => a.id.localeCompare(b.id)));

    const moveRecord = async (destination, keyboard = false) => {
      const row = recordButton.locator('xpath=..');
      await row.hover();
      await row.locator('[data-sidebar-record-menu-trigger]').click();
      const trigger = sidebar.getByRole('button', { name: '폴더 이동', exact: true });
      if (keyboard) await trigger.press('ArrowRight');
      else if (destination === '폴더에서 빼기') await trigger.click();
      else await trigger.hover();
      const menu = sidebar.getByRole('menu', { name: '이동할 폴더', exact: true });
      await menu.waitFor();
      if (!keyboard && destination === '폴더에서 빼기') {
        const firstItem = menu.locator('[role="menuitem"], [role="menuitemradio"]').first();
        assert.equal(await firstItem.evaluate(item => item === document.activeElement), true, 'click moves focus into the submenu, unlike hover');
      }
      assert.equal(await menu.getByText('폴더 없음', { exact: true }).count(), 0);
      const current = (await readStored()).meetings.find(record => record.id === original.id);
      assert.equal(await menu.getByRole('menuitem', { name: '폴더에서 빼기', exact: true }).count(), current.folderId ? 1 : 0);
      const destinationRole = destination === '폴더에서 빼기' ? 'menuitem' : 'menuitemradio';
      if (keyboard) {
        await page.keyboard.press('ArrowLeft');
        await menu.waitFor({ state: 'detached' });
        assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
        await trigger.press('ArrowRight');
        await menu.waitFor();
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });
        assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
        await trigger.press('ArrowRight');
        await menu.waitFor();
        await page.keyboard.press('End');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Home');
        const names = await menu.locator('[role="menuitem"], [role="menuitemradio"]').allTextContents();
        const index = names.findIndex(name => name.trim() === destination);
        assert.ok(index >= 0);
        for (let i = 0; i < index; i += 1) await page.keyboard.press('ArrowDown');
        assert.equal(await menu.getByRole(destinationRole, { name: destination, exact: true }).evaluate(element => element === document.activeElement), true);
        await page.keyboard.press('Enter');
      } else {
        await menu.getByRole(destinationRole, { name: destination, exact: true }).click();
      }
      await sidebar.locator('[data-sidebar-record-menu]').waitFor({ state: 'detached' });
    };
    let stored = await readStored();
    const folderAId = stored.folders.find(folder => folder.name === '첫 폴더').id;
    // Let the folder refresh render while the meeting refresh is still pending.
    // The moved row must not receive focus before it disappears from the list.
    await page.evaluate(() => {
      const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
      const gate = { active: false, held: [], folderCompletions: 0 };
      window.__folderMoveRefreshGate = gate;
      window.addEventListener('meetings:updated', () => { gate.active = true; }, { once: true });
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
        ...descriptor,
        set(handler) {
          descriptor.set.call(this, typeof handler !== 'function' ? handler : function (event) {
            const stores = Array.from(this.objectStoreNames);
            if (gate.active && this.mode === 'readonly' && stores.includes('meetings') && stores.includes('folders')) {
              gate.held.push(() => handler.call(this, event));
              return;
            }
            handler.call(this, event);
            if (gate.active && this.mode === 'readonly' && stores.length === 1 && stores[0] === 'folders') {
              gate.folderCompletions += 1;
            }
          });
        },
      });
      gate.release = () => {
        gate.active = false;
        Object.defineProperty(IDBTransaction.prototype, 'oncomplete', descriptor);
        gate.held.splice(0).forEach(complete => complete());
      };
    });
    await moveRecord('첫 폴더', true);
    await page.waitForFunction(() => window.__folderMoveRefreshGate.held.length > 0
      && window.__folderMoveRefreshGate.folderCompletions > 0);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.evaluate(() => window.__folderMoveRefreshGate.release());
    await recordButton.waitFor({ state: 'detached' });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await otherButton.locator('xpath=..').locator('[data-sidebar-record-menu-trigger]')
      .evaluate(element => element === document.activeElement), true,
    'folder-first refresh restores focus to the remaining record after the moved row disappears');
    const firstMoved = (await readStored()).meetings.find(record => record.id === original.id);
    assert.equal(firstMoved.folderId, folderAId);
    await recordButton.waitFor({ state: 'detached' });
    assert.equal(await otherButton.isVisible(), true);
    await folderA.click();
    await recordButton.waitFor();
    await moveRecord('첫 폴더');
    assert.deepEqual((await readStored()).meetings.find(record => record.id === original.id), firstMoved, 'choosing the current folder does not rewrite the record');
    assert.equal(await otherButton.isVisible(), true);
    assert.equal(await recordButton.isVisible(), true);
    const folderB = await createFolder('두 번째 폴더');
    assert.equal(await folderA.getAttribute('aria-expanded'), 'true', 'creating a folder keeps other folders expanded');
    assert.equal(await folderB.getAttribute('aria-expanded'), 'false');
    assert.equal(await recordButton.isVisible(), true);
    assert.equal(await otherButton.isVisible(), true);

    stored = await readStored();
    const folderBId = stored.folders.find(folder => folder.name === '두 번째 폴더').id;
    await moveRecord('두 번째 폴더');
    await recordButton.waitFor({ state: 'detached' });
    await folderB.press('Enter');
    await recordButton.waitFor();
    await otherButton.waitFor();
    stored = await readStored();
    const moved = stored.meetings.find(record => record.id === original.id);
    const { folderId, folder_id: legacyFolderId, updatedAt, ...preserved } = moved;
    assert.equal(folderId, folderBId);
    assert.equal(legacyFolderId, undefined);
    assert.ok(updatedAt);
    assert.deepEqual(preserved, original, 'moving changes only the folder and timestamp');
    assert.deepEqual(stored.meetings.find(record => record.id === other.id), other);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await recordButton.waitFor();
    assert.equal(await sidebar.getByRole('button', { name: '두 번째 폴더', exact: true }).getAttribute('aria-expanded'), 'true', 'an open folder stays open');
    assert.equal(await otherButton.isVisible(), true);
    assert.deepEqual((await readStored()).meetings.find(record => record.id === original.id), moved);
    await moveRecord('폴더에서 빼기');
    await recordButton.waitFor();
    await otherButton.waitFor();
    assert.equal((await readStored()).meetings.find(record => record.id === original.id).folderId, undefined);
    const beforeFailedMove = (await readStored()).meetings;
    // Another window deletes the target after this window has loaded its folder options.
    await page.evaluate(id => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('folders', 'readwrite');
        transaction.objectStore('folders').delete(id);
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    }), folderBId);
    await moveRecord('두 번째 폴더');
    // A failed move is an error toast that stays until closed, not a browser alert.
    const failedMoveToast = page.locator('.operation-toast.status-error').filter({ hasText: '회의록 폴더를 변경하지 못했습니다.' });
    await failedMoveToast.waitFor({ timeout: 10000 });
    await failedMoveToast.getByRole('button', { name: '알림 닫기' }).click();
    assert.deepEqual((await readStored()).meetings, beforeFailedMove, 'a failed move preserves all records');
    assert.equal(await recordButton.isVisible(), true);
    // A short desktop window and many folders must keep the last destination reachable.
    await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('folders', 'readwrite');
        for (let index = 0; index < 24; index += 1) {
          transaction.objectStore('folders').put({ id: `long-folder-${index}`, name: `추가 폴더 ${index}`, sortOrder: index + 10 });
        }
        transaction.oncomplete = () => {
          db.close();
          window.dispatchEvent(new Event('meetings:updated'));
          resolve();
        };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    }));
    await page.setViewportSize({ width: 760, height: 480 });
    // Below 1200px the navigation is a top bar; 메뉴 turns it into the 앱 메뉴 drawer with the folder list.
    await page.getByRole('button', { name: '메뉴', exact: true }).click();
    await page.getByRole('dialog', { name: '앱 메뉴' }).waitFor();
    await sidebar.getByRole('button', { name: '추가 폴더 23', exact: true }).waitFor();
    const row = recordButton.locator('xpath=..');
    await row.hover();
    await row.locator('[data-sidebar-record-menu-trigger]').click();
    await sidebar.getByRole('button', { name: '폴더 이동', exact: true }).press('ArrowRight');
    const longMenu = sidebar.getByRole('menu', { name: '이동할 폴더', exact: true });
    await longMenu.waitFor();
    const bounds = await longMenu.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, scrollable: element.scrollHeight > element.clientHeight };
    });
    assert.ok(bounds.top >= 0 && bounds.left >= 0 && bounds.right <= 760 && bounds.bottom <= 480);
    assert.equal(bounds.scrollable, true);
    await page.keyboard.press('End');
    assert.equal(await longMenu.getByRole('menuitemradio', { name: '추가 폴더 23', exact: true }).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press('Enter');
    await sidebar.locator('[data-sidebar-record-menu]').waitFor({ state: 'detached' });
    assert.equal((await readStored()).meetings.find(record => record.id === original.id).folderId, 'long-folder-23');
    await assertNoHorizontalOverflow(page);
    console.log('ok - folder expansion, movement, reopen and removal preserve unfiled records and stored content');
  } finally {
    await context.close();
  }
};

const runFolderPaginationFlow = async browser => {
  const context = await browser.newContext({ viewport: { width: 760, height: 480 } });
  const page = await context.newPage();
  await installBaseRoutes(page);
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    const sidebar = page.locator('.barorok-navigation');
    // Below 1200px the navigation is a top bar; 메뉴 turns it into the 앱 메뉴 drawer with the folder list.
    await page.getByRole('button', { name: '메뉴', exact: true }).click();
    await page.getByRole('dialog', { name: '앱 메뉴' }).waitFor();
    await sidebar.getByRole('button', { name: '폴더 만들기', exact: true }).waitFor();
    await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction(['meetings', 'folders'], 'readwrite');
        for (const [id, name, count] of [['page-a', '첫 묶음', 27], ['page-b', '둘째 묶음', 25], ['page-empty', '빈 폴더', 0], [null, '', 11]]) {
          if (id) transaction.objectStore('folders').put({ id, name });
          for (let index = 1; index <= count; index += 1) {
            transaction.objectStore('meetings').put({
              id: `${id ?? 'unfiled'}-${index}`, title: `${name || '폴더 없는'} 회의 ${index}`,
              date: '2026-10-19T09:00:00', summary: '', segments: [],
              ...(id ? { folderId: id } : {}),
            });
          }
        }
        transaction.oncomplete = () => { db.close(); window.dispatchEvent(new Event('meetings:updated')); resolve(); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    }));
    const folderA = sidebar.getByRole('button', { name: '첫 묶음', exact: true });
    const folderB = sidebar.getByRole('button', { name: '둘째 묶음', exact: true });
    const groupA = sidebar.getByRole('group', { name: '첫 묶음 회의록', exact: true });
    const groupB = sidebar.getByRole('group', { name: '둘째 묶음 회의록', exact: true });
    const unfiled = sidebar.locator('[data-sidebar-records] .sidebar-record-row');
    await folderA.waitFor();
    assert.equal(await sidebar.locator('[data-sidebar-records] .sidebar-record-row').count(), 11);
    assert.equal(await sidebar.locator('.sidebar-folder-records .sidebar-record-row').count(), 0);
    const settingsTop = await sidebar.getByRole('button', { name: '설정', exact: true }).evaluate(element => element.getBoundingClientRect().top);
    await folderA.press('Enter');
    await groupA.locator('.sidebar-record-row').nth(4).waitFor();
    assert.equal(await groupA.locator('.sidebar-record-row').count(), 5);
    await folderB.click();
    assert.equal(await groupB.locator('.sidebar-record-row').count(), 5);
    await groupA.getByRole('button', { name: '20개 더 보기', exact: true }).click();
    assert.equal(await groupA.locator('.sidebar-record-row').count(), 25);
    assert.equal(await groupB.locator('.sidebar-record-row').count(), 5);
    await groupA.getByRole('button', { name: '2개 더 보기', exact: true }).press('Enter');
    assert.equal(await groupA.locator('.sidebar-record-row').count(), 27);
    assert.equal(await groupA.getByRole('button', { name: /더 보기/ }).count(), 0);
    assert.equal(await groupA.locator('.sidebar-record-row').nth(25).locator('button').first().evaluate(element => element === document.activeElement), true);
    const nameOnTop = () => folderA.evaluate(element => {
      const list = element.closest('.sidebar-content-scroll').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return box.top >= list.top - 1 && document.elementFromPoint(box.left + 20, box.top + box.height / 2)?.closest('button') === element;
    });
    assert.equal(await nameOnTop(), true, 'the folder name stays while its meetings scroll');
    await groupA.getByRole('button', { name: '접기', exact: true }).click();
    assert.equal(await groupA.locator('.sidebar-record-row').count(), 5);
    assert.equal(await nameOnTop(), true, '접기 returns to the folder');
    await groupA.getByRole('button', { name: '20개 더 보기', exact: true }).and(page.locator(':focus')).waitFor();
    // The menu of the last row lies over the next folder's name.
    const lastRow = groupA.locator('.sidebar-record-row').last();
    await lastRow.hover();
    await lastRow.locator('[data-sidebar-record-menu-trigger]').click();
    // The menu is drawn hidden in the corner first and shown once it is placed.
    await sidebar.locator('[data-sidebar-record-menu]').waitFor({ state: 'visible' });
    const covered = await sidebar.locator('[data-sidebar-record-menu] button').evaluateAll(items => items.filter(item => {
      const box = item.getBoundingClientRect();
      return document.elementFromPoint(box.left + 30, box.top + box.height / 2)?.closest('button') !== item;
    }).length);
    assert.equal(covered, 0, 'no folder name covers an open record menu');
    await page.keyboard.press('Escape');
    await groupB.getByRole('button', { name: '20개 더 보기', exact: true }).press('Enter');
    assert.equal(await groupB.locator('.sidebar-record-row').count(), 25);
    await groupB.locator('.sidebar-record-row').nth(5).locator('button:focus').first().waitFor();
    assert.equal(await groupB.getByRole('button', { name: /더 보기/ }).count(), 0);
    await folderA.click();
    assert.equal(await groupA.count(), 0);
    assert.equal(await groupB.locator('.sidebar-record-row').count(), 25);
    await groupB.locator('.sidebar-record-row').last().scrollIntoViewIfNeeded();
    await folderB.click();
    await page.waitForFunction(element => {
      const list = element.closest('.sidebar-content-scroll').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
    }, await folderB.elementHandle());
    await folderB.click();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '메뉴', exact: true }).click();
    await groupB.locator('.sidebar-record-row').first().waitFor();
    assert.equal(await groupB.locator('.sidebar-record-row').count(), 5, 'an open folder stays open, short again');
    assert.equal(await groupA.count(), 0, 'a closed folder stays closed');
    await folderA.click();
    assert.equal(await groupA.locator('.sidebar-record-row').count(), 5);
    await sidebar.getByRole('button', { name: '빈 폴더', exact: true }).click();
    await sidebar.getByRole('group', { name: '빈 폴더 회의록', exact: true }).getByText('회의록이 없습니다.', { exact: true }).waitFor();
    assert.equal(await unfiled.count(), 11);
    const scroll = sidebar.locator('.sidebar-content-scroll');
    assert.equal(await scroll.evaluate(element => element.scrollHeight > element.clientHeight && getComputedStyle(element).overflowY === 'auto'), true);
    await unfiled.last().scrollIntoViewIfNeeded();
    assert.equal(await scroll.evaluate(element => element.scrollTop > 0), true);
    assert.equal(await sidebar.getByRole('button', { name: '설정', exact: true }).evaluate(element => element.getBoundingClientRect().top), settingsTop);
    await assertNoHorizontalOverflow(page);
    console.log('ok - folders expand independently, reveal 5/25/27 and 5/25 records, fold back, survive a reload, preserve unfiled list and scroll above fixed settings');
  } finally {
    await context.close();
  }
};

// 30 meetings over the last year: 18 of them in one folder.
const runFindAndMoveFlow = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, locale: 'ko-KR' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await installBaseRoutes(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const pad = value => String(value).padStart(2, '0');
  const label = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} 10:00`;
  const daysAgo = days => { const date = new Date(); date.setDate(date.getDate() - days); return date; };
  const meetings = Array.from({ length: 30 }, (_, index) => ({
    id: `find-${index}`, title: '주간 회의', date: label(daysAgo(index * 12)),
    // Saved in the opposite order: the lists go by the meeting date, not by when it was added.
    createdAt: new Date(Date.now() - (30 - index) * 60000).toISOString(),
    participants: '', summary: `${index}차 점검`, segments: [], displaySegments: [], analysisStatus: 'completed', speakerLabels: {},
    ...(index % 5 < 3 ? { folderId: 'find-folder' } : {}),
  }));
  const readFolders = () => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('MeetingHistoryDB', 2);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const all = request.result.transaction('meetings').objectStore('meetings').getAll();
      all.onsuccess = () => { request.result.close(); resolve(Object.fromEntries(all.result.map(item => [item.id, item.folderId ?? '']))); };
    };
  }));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    const sidebar = page.locator('.barorok-navigation');
    const entry = sidebar.getByRole('button', { name: '회의록 검색', exact: true });
    await sidebar.getByText('저장된 회의록이 없습니다.', { exact: true }).waitFor();
    assert.equal(await entry.count(), 0, 'nothing to search without records');
    await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const transaction = request.result.transaction('folders', 'readwrite');
        const now = new Date().toISOString();
        [['find-folder', '정기 점검'], ['find-other', '장비']].forEach(([id, name], sortOrder) =>
          transaction.objectStore('folders').put({ id, name, sortOrder, createdAt: now, updatedAt: now }));
        transaction.oncomplete = () => { request.result.close(); resolve(); };
      };
    }));
    await putMeetings(page, meetings);
    await entry.waitFor();

    // Rows with the same title are told apart by their date.
    const unfiled = sidebar.locator('[data-sidebar-records] .sidebar-record-row');
    await unfiled.nth(11).waitFor();
    const expectedAge = meeting => {
      const [year, month, day] = meeting.date.slice(0, 10).split('-');
      return Number(year) === new Date().getFullYear() ? `${month}.${day}` : `${year.slice(2)}.${month}.${day}`;
    };
    assert.deepEqual(await unfiled.locator('[data-sidebar-record-age]').allInnerTexts(),
      meetings.filter(meeting => !meeting.folderId).map(expectedAge), 'the newest meeting comes first with its date');

    // The whole row opens the meeting, not only its title.
    const corner = await unfiled.nth(1).boundingBox();
    await page.mouse.click(corner.x + 3, corner.y + 3);
    await page.waitForFunction(() => document.querySelectorAll('[data-sidebar-records] .sidebar-record-row')[1]?.classList.contains('sidebar-record-row-active'));

    // Dates in the forms people type.
    await openArchive(page);
    const archive = page.getByRole('dialog', { name: '회의록 검색', exact: true });
    const search = archive.getByRole('searchbox');
    const total = async query => {
      await search.fill(query);
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      return archive.getByRole('listitem').count();
    };
    for (const month of [1, 2, 11, 12]) {
      const expected = meetings.filter(meeting => Number(meeting.date.slice(5, 7)) === month).length;
      assert.equal(await total(`${month}월`), expected, `${month}월 finds only that month`);
    }
    const target = meetings[25];
    const [year, month, day] = target.date.slice(0, 10).split('-');
    for (const query of [`${year}.${month}.${day}`, `${year.slice(2)}.${month}.${day}`, `${Number(month)}월${Number(day)}일`, `${year}-${month}-${day}`, `${year}년 ${Number(month)}월 ${Number(day)}일`]) {
      assert.equal(await total(query), 1, `${query} finds the meeting of that day`);
    }

    // Opening a result shows where the meeting is in the menu.
    await archive.getByRole('listitem').getByRole('button').click();
    await archive.waitFor({ state: 'hidden' });
    const row = sidebar.locator(`[data-sidebar-record="${target.id}"]`);
    await row.waitFor();
    assert.ok(await row.evaluate(element => element.classList.contains('sidebar-record-row-active')));
    await page.waitForFunction(id => {
      const list = document.querySelector('.sidebar-content-scroll').getBoundingClientRect();
      const box = document.querySelector(`[data-sidebar-record="${id}"]`).getBoundingClientRect();
      return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
    }, target.id);
    const folder = sidebar.locator('.sidebar-folder-button').filter({ hasText: '정기 점검' });
    assert.equal(await folder.getAttribute('aria-expanded'), 'true');
    await folder.click();
    await page.evaluate(() => window.dispatchEvent(new Event('meetings:updated')));
    await sleep(500);
    assert.equal(await folder.getAttribute('aria-expanded'), 'false', 'a folder the user closes stays closed');

    // Several meetings move at once.
    await openArchive(page);
    await total('주간 회의');
    await archive.getByRole('button', { name: '선택', exact: true }).click();
    const move = archive.getByRole('button', { name: '폴더 이동', exact: true });
    assert.equal(await move.isDisabled(), true, 'nothing to move before a selection');
    const boxes = archive.getByRole('listitem').getByRole('checkbox');
    for (const index of [0, 1, 3]) await boxes.nth(index).check();
    // 취소 appeared under the pointer; its tooltip would take the Escape meant for the list.
    await page.getByRole('tooltip').waitFor({ state: 'hidden' });
    await move.click();
    await page.keyboard.press('Escape');
    assert.equal(await archive.isVisible(), true, 'Escape closes only the folder list');
    await move.and(page.locator(':focus')).waitFor();
    await move.click();
    await page.getByRole('menuitem', { name: '장비', exact: true }).click();
    await page.getByText('회의록 3개를 ‘장비’ 폴더로 옮겼습니다.', { exact: true }).waitFor();
    const moved = await readFolders();
    assert.deepEqual(['find-0', 'find-1', 'find-3', 'find-2'].map(id => moved[id]), ['find-other', 'find-other', 'find-other', 'find-folder']);
    await archive.getByRole('checkbox', { name: /모두 선택/ }).and(page.locator(':focus')).waitFor();
    await boxes.nth(0).check();
    await move.click();
    await page.getByRole('menuitem', { name: '폴더에서 빼기', exact: true }).click();
    await page.getByText('회의록 1개를 폴더에서 뺐습니다.', { exact: true }).waitFor();
    assert.equal((await readFolders())['find-0'], '');

    // All or nothing: a meeting that is gone leaves the others where they were.
    const failed = await page.evaluate(async () => {
      const { moveMeetingsToFolder } = await import('/src/meetingRepository.ts');
      return moveMeetingsToFolder(['find-5', 'missing-meeting', 'find-6', 'find-7'], 'find-other').then(() => false, () => true);
    });
    assert.equal(failed, true);
    assert.equal((await readFolders())['find-5'], 'find-folder', 'a failed move changes nothing');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await archive.waitFor({ state: 'hidden' });

    // The date is part of the row: pressing it opens the meeting.
    const other = sidebar.locator('.sidebar-record-row:not(.sidebar-record-row-active)').first();
    const otherId = await other.getAttribute('data-sidebar-record');
    await other.scrollIntoViewIfNeeded();
    const date = await other.locator('.sidebar-record-meta-slot').boundingBox();
    await page.mouse.click(date.x + 2, date.y + date.height / 2);
    await sidebar.locator(`.sidebar-record-row-active[data-sidebar-record="${otherId}"]`).waitFor();
    assert.deepEqual(errors, []);
    console.log('ok - dated rows, date search, reveal in the menu and moving several meetings');
  } finally {
    await context.close();
  }
};

const runFailedRecordRead = async browser => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await installBaseRoutes(page);
    await page.addInitScript(() => {
      const getAll = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (...args) {
        const request = getAll.apply(this, args);
        const failure = sessionStorage.getItem('failArchiveRead');
        if (failure === 'all' ? this.name === this.transaction.objectStoreNames[0] : this.name === failure) {
          queueMicrotask(() => this.transaction.abort());
        }
        return request;
      };
    });
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    const folderId = 'read-recovery-folder';
    const createdAt = new Date().toISOString();
    const localDate = new Date(createdAt);
    const dateQuery = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, '0')}-${String(localDate.getDate()).padStart(2, '0')}`;
    await putMeetings(page, [{ id: 'read-recovery', folderId, title: '조회 복구 회의록', date: '날짜 미정', createdAt }],
      [{ id: folderId, name: '복구 폴더', sortOrder: 0, createdAt, updatedAt: createdAt }]);
    const unblock = () => page.evaluate(() => sessionStorage.removeItem('failArchiveRead'));
    for (const [failure, needsRetry] of [['all', false], ['all', true], ['meetings', true]]) {
      await page.evaluate(value => sessionStorage.setItem('failArchiveRead', value), failure);
      await page.reload({ waitUntil: 'domcontentloaded' });
      const sidebar = page.locator('.barorok-navigation');
      const folder = sidebar.locator('.sidebar-folder-button').filter({ hasText: '복구 폴더' });
      const contents = sidebar.getByRole('group', { name: '복구 폴더 회의록', exact: true });
      await sidebar.locator('[data-sidebar-records]').getByText('회의록을 불러오지 못했습니다.', { exact: true }).waitFor();
      if (failure === 'meetings') {
        if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click();
        await contents.getByText('회의록을 불러오지 못했습니다.', { exact: true }).waitFor();
        assert.equal(await contents.getByText('회의록이 없습니다.', { exact: true }).count(), 0);
      } else {
        await sidebar.getByRole('button', { name: '폴더 다시 불러오기' }).waitFor();
      }
      assert.equal(await sidebar.getByText('저장된 회의록이 없습니다.', { exact: true }).count(), 0);
      if (!needsRetry) await unblock();
      await openArchive(page);
      const archive = page.getByRole('dialog', { name: '회의록 검색', exact: true });
      if (needsRetry) {
        const retry = archive.getByRole('button', { name: '다시 확인', exact: true });
        await retry.waitFor();
        await unblock();
        await retry.click();
      }
      await archive.getByRole('button', { name: /조회 복구 회의록/ }).waitFor();
      await archive.getByRole('searchbox').fill(dateQuery);
      await archive.getByLabel('기간').selectOption('30');
      const rowDate = archive.getByRole('listitem').locator('time');
      assert.equal(await rowDate.getAttribute('datetime'), createdAt);
      await archive.getByRole('button', { name: '회의록 검색 닫기' }).click();
      if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click();
      await contents.getByText('조회 복구 회의록', { exact: true }).waitFor();
      assert.equal(await sidebar.getByText('회의록을 불러오지 못했습니다.', { exact: true }).count(), 0);
    }
    console.log('ok - sidebar record read failure and archive recovery');
  } finally {
    await page.close();
  }
};

assert.ok(['folders', 'archive', 'find', 'scale', 'read-recovery'].includes(process.env.ARCHIVE_FLOW_SCENARIO || 'folders'), 'Unknown archive flow scenario');
const app = await openTestApp();
APP_URL = app.url;
let browser;
try {
  browser = await chromium.launch({ headless: true });
  if (!process.env.ARCHIVE_FLOW_SCENARIO || process.env.ARCHIVE_FLOW_SCENARIO === 'folders') {
    await runFolderFlow(browser);
    await runFolderPaginationFlow(browser);
  }
  if (!process.env.ARCHIVE_FLOW_SCENARIO || process.env.ARCHIVE_FLOW_SCENARIO === 'archive') {
    await runArchiveFlow(browser);
    await runEmptyArchive(browser);
  }
  if (!process.env.ARCHIVE_FLOW_SCENARIO || process.env.ARCHIVE_FLOW_SCENARIO === 'find') await runFindAndMoveFlow(browser);
  if (!process.env.ARCHIVE_FLOW_SCENARIO || process.env.ARCHIVE_FLOW_SCENARIO === 'read-recovery') await runFailedRecordRead(browser);
  if (process.env.ARCHIVE_FLOW_SCENARIO === 'scale') await runScaledArchiveFlow(browser);
} finally {
  await browser?.close();
  await app.stop();
}
