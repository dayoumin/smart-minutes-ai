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
    await putMeetings(page, Array.from({ length: 54 }, (_, index) => meeting(`many-${index}`, `많은 회의 ${index}`)));
    await press(sidebar, '회의록 검색');
    await page.waitForFunction(() => document.querySelectorAll('.meeting-archive-item').length === 50);
    await press(archive, '검색 결과 더 보기');
    await page.waitForFunction(() => document.querySelectorAll('.meeting-archive-item').length === 55);
    assert.deepEqual(seen.errors, []);
    console.log('ok - search selects, cancels, deletes only the chosen meetings and opens a result');
  } finally { await context.close(); }
};

const runSettings = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    let releaseModels;
    const modelsHeld = new Promise(resolve => { releaseModels = resolve; });
    await page.route('**/api/models/status', async route => { await modelsHeld; await route.fallback(); });
    await press(sidebar, '설정');
    const dialog = page.getByRole('dialog', { name: '설정' });
    // The speech models and the state of the summary program arrive late; nothing may move when they do.
    const speechModel = dialog.getByRole('button', { name: '음성 인식 모델 선택', exact: true });
    const places = async () => [
      (await dialog.getByRole('button', { name: '요약 모델 선택', exact: true }).boundingBox()).y,
      (await dialog.getByRole('heading', { name: '저장', exact: true }).boundingBox()).y,
    ];
    await speechModel.waitFor();
    assert.equal(await speechModel.isDisabled(), true, 'the list cannot be opened before it is known');
    const placesWhileLoading = await places();
    releaseModels();
    await dialog.locator('[aria-label="음성 인식 모델 선택"]:enabled').waitFor();
    await dialog.getByRole('button', { name: '요약 프로그램 받기', exact: true }).waitFor();
    assert.deepEqual(await places(), placesWhileLoading, 'nothing moves when the models arrive and the summary program is missing');
    for (const expanded of ['true', 'false']) {
      await press(dialog, '음성 인식 모델 선택');
      assert.equal(await speechModel.getAttribute('aria-expanded'), expanded, 'the button opens and closes the list of speech models');
    }
    await press(dialog, '음성 인식 모델 선택');
    await press(dialog, 'Whisper large-v3');
    assert.equal(await speechModel.getAttribute('aria-expanded'), 'false', 'choosing a model closes the list');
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

const runSettingsNotice = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    let broken = true;
    await page.route('**/api/settings', route => broken ? route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }) : route.fallback());
    await press(sidebar, '설정');
    const notice = page.locator('.settings-read-retry');
    await notice.getByText('일부 설정을 불러오지 못했습니다.', { exact: true }).waitFor({ timeout: 10000 });
    broken = false;
    await press(notice, '다시 확인');
    await notice.waitFor({ state: 'detached' });
    assert.deepEqual(seen.errors, []);
    console.log('ok - the inline settings notice clears after a successful manual retry');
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

const savedMeeting = (page, id) => page.evaluate(async value => (await import('/src/meetingRepository.ts')).getMeetingById(value), id);

// One second of silence that a browser can really play.
const silence = Buffer.alloc(44 + 16000);
silence.write('RIFF', 0); silence.writeUInt32LE(36 + 16000, 4); silence.write('WAVEfmt ', 8); silence.writeUInt32LE(16, 16);
silence.writeUInt16LE(1, 20); silence.writeUInt16LE(1, 22); silence.writeUInt32LE(8000, 24); silence.writeUInt32LE(16000, 28);
silence.writeUInt16LE(2, 32); silence.writeUInt16LE(16, 34); silence.write('data', 36); silence.writeUInt32LE(16000, 40);

const runMeeting = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    let audioSaves = 0;
    await page.route('**/api/outputs/*/audio', route => route.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes' }, body: silence }));
    await page.route('**/api/outputs/*/audio/save-copy', route => { audioSaves += 1; return route.fulfill(json({ saved_path: 'C:\\Downloads\\meeting.wav' })); });
    await page.route('**/api/outputs/*/sync-record', route => route.fulfill(json({ ok: true })));
    const original = [{ start: '00:00:00', end: '00:00:05', speaker: 'SPEAKER_00', text: '원본 첫 문장입니다.' }];
    await putMeetings(page, [meeting('detail', '버튼 확인 회의', {
      jobId: 'detail-job', summary: '저장된 전체 요약입니다.', diarizationApplied: true, transcript: original[0].text,
      segments: original, displaySegments: original, editedDisplaySegments: [{ ...original[0], text: '직접 고친 문장입니다.' }],
    }), meeting('unwritten', '요약 없는 회의', { segments: original, displaySegments: original, transcript: original[0].text }),
    meeting('topics', '주제 네 개 회의', {
      segments: original, displaySegments: original, transcript: original[0].text, summary: '주제를 나눈 회의입니다.', decisions: [original[0].text],
      topicSections: ['예산', '일정', '장비', '인력'].map(topic => ({ topic, summary: `${topic} 이야기입니다.` })), generationStatus: { summary: 'completed', topicSections: 'completed' },
    })]);
    await press(sidebar, '버튼 확인 회의');
    const transcript = page.locator('#meeting-detail-panel-script');
    await transcript.getByText('직접 고친 문장입니다.').waitFor();
    // Kept inside the page: the real clipboard belongs to the person using this PC.
    await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.__copied = text; }; });
    await press(page, '대화록 복사');
    await page.waitForFunction(() => window.__copied?.includes('직접 고친 문장입니다.'));

    await press(transcript, '현재 회의에서 검색');
    await page.locator('#meeting-detail-search').waitFor();
    await press(page, '검색 닫기');
    await page.locator('#meeting-detail-search').waitFor({ state: 'detached' });

    await press(page, '음성 파일을 다운로드 폴더에 저장');
    await press(page, '저장 알림 닫기');
    await page.getByRole('button', { name: '저장 알림 닫기', exact: true }).waitFor({ state: 'detached' });
    assert.equal(audioSaves, 1, 'one press saves the recording once');

    await press(page, '참석자 이름 변경');
    const names = page.locator('.speaker-label-panel');
    await names.getByRole('textbox').first().fill('지울 이름');
    await names.getByRole('button', { name: /이름 입력 지우기$/ }).click();
    assert.equal(await names.getByRole('textbox').first().inputValue(), '');
    await names.getByRole('textbox').first().fill('김담당');
    await names.getByRole('button', { name: /참석자 이름 저장$/ }).click();
    await page.waitForFunction(async () => (await (await import('/src/meetingRepository.ts')).getMeetingById('detail')).speakerLabels?.SPEAKER_00 === '김담당');
    // Saving closes the name fields; 취소 closes them and keeps what was saved.
    await names.waitFor({ state: 'detached' });
    await press(page, '참석자 이름 변경');
    await names.getByRole('textbox').first().fill('이담당');
    await transcript.getByRole('button', { name: '참석자 이름 저장', exact: true }).click();
    await page.waitForFunction(async () => (await (await import('/src/meetingRepository.ts')).getMeetingById('detail')).speakerLabels?.SPEAKER_00 === '이담당');

    // 원본 복원 asks first; 취소 keeps the corrected text.
    await names.waitFor({ state: 'detached' });
    await press(page, '참석자 이름 변경');
    await names.getByRole('textbox').first().fill('버릴 이름');
    await press(transcript, '취소');
    await names.waitFor({ state: 'detached' });
    assert.equal((await savedMeeting(page, 'detail')).speakerLabels.SPEAKER_00, '이담당');
    await press(transcript, '원본 복원');
    await cancelDialog(page, '원본 대화록으로 되돌릴까요?');
    assert.equal((await savedMeeting(page, 'detail')).editedDisplaySegments.length, 1);
    await press(transcript, '원본 복원');
    await press(page, '원본으로 되돌리기');
    await transcript.getByText('원본 첫 문장입니다.').waitFor();
    assert.equal((await savedMeeting(page, 'detail')).editedDisplaySegments.length, 0);
    await press(page, '성공 알림 닫기');
    await page.getByRole('button', { name: '성공 알림 닫기', exact: true }).waitFor({ state: 'detached' });

    await page.getByRole('tab', { name: '기록 정리' }).click();
    await press(page, '전체 요약 편집');
    const editor = page.getByRole('dialog', { name: '전체 요약 편집' });
    await editor.getByRole('textbox').first().fill('사람이 고친 전체 요약입니다.');
    await press(editor, '취소');
    await press(editor, '계속 편집');
    await press(editor, '저장');
    await editor.waitFor({ state: 'detached' });
    assert.equal((await savedMeeting(page, 'detail')).summary, '사람이 고친 전체 요약입니다.');
    await press(page, '전체 요약 편집');
    await editor.getByRole('textbox').first().fill('버릴 내용입니다.');
    for (const name of ['결정사항 추가', '할 일 추가']) {
      const boxes = await editor.getByRole('textbox').count();
      await press(editor, name);
      assert.ok(await editor.getByRole('textbox').count() > boxes, `${name} opens a new line`);
    }
    await press(editor, '취소');
    await press(editor, '변경 버리기');
    await editor.waitFor({ state: 'detached' });
    assert.equal((await savedMeeting(page, 'detail')).summary, '사람이 고친 전체 요약입니다.');
    await press(page, '요약 이력');
    const history = page.getByRole('dialog', { name: '요약 이력' });
    await history.getByText('저장된 전체 요약입니다.').click();
    await press(page, '현재로 돌아가기');
    await press(page, '요약 이력');
    await press(history, '이력 닫기');
    await history.waitFor({ state: 'hidden' });

    await press(sidebar, '요약 없는 회의');
    await page.getByRole('tab', { name: '기록 정리' }).click();
    await press(page, '전체 요약 직접 작성');
    const writer = page.getByRole('dialog', { name: '전체 요약 직접 작성' });
    await press(writer, '취소');
    await writer.waitFor({ state: 'detached' });
    assert.ok(!(await savedMeeting(page, 'unwritten')).summary);
    await press(page, '전체 요약 직접 작성');
    await writer.getByRole('textbox').first().fill('직접 쓴 전체 요약입니다.');
    for (const name of ['결정사항 추가', '할 일 추가']) {
      const boxes = await writer.getByRole('textbox').count();
      await press(writer, name);
      assert.ok(await writer.getByRole('textbox').count() > boxes, `${name} opens a new line`);
    }
    await press(writer, '저장');
    await writer.getByText('빈 항목에 내용을 입력하거나 해당 항목을 삭제해 주세요.', { exact: true }).waitFor();
    for (const box of await writer.getByRole('textbox').all()) {
      if (!await box.inputValue()) await box.fill('새로 적은 항목');
    }
    await press(writer, '저장');
    await writer.waitFor({ state: 'detached' });
    assert.equal((await savedMeeting(page, 'unwritten')).summary, '직접 쓴 전체 요약입니다.');

    await press(sidebar, '주제 네 개 회의');
    await page.getByRole('tab', { name: '기록 정리' }).click();
    await press(page, '대화록에서 같은 문구 보기');
    await page.getByRole('region', { name: '대화록 인용' }).getByText(original[0].text).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('region', { name: '대화록 인용' }).waitFor({ state: 'detached' });
    await press(page, '대화록에서 같은 문구 보기');
    await press(page, '팝업 닫기');
    await page.getByRole('region', { name: '대화록 인용' }).waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('button', { name: '대화록에서 같은 문구 보기', exact: true })
      .evaluate(button => button === document.activeElement), true);
    await page.locator('details').filter({ hasText: '예산' }).last().locator('summary').click();
    await page.getByRole('button', { name: '주제별 정리에서 열기', exact: true }).first().click();
    await page.getByRole('button', { name: '정리 보기 · 주제별 정리', exact: true, pressed: true }).waitFor();
    await page.getByRole('button', { name: '전체', exact: true }).click();
    await press(page, '예산');
    await page.getByText('일정 이야기입니다.').waitFor({ state: 'detached' });
    await press(page, '전체');
    await page.getByText('일정 이야기입니다.').waitFor();
    assert.deepEqual(seen.errors, []);
    console.log('ok - meeting screen search, recording, names, original transcript and summary history');
  } finally { await context.close(); }
};

const zipCommit = 'a'.repeat(40);
const runPcDownload = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    const origin = 'https://barorok.ecomarin.workers.dev';
    const body = 'test download';
    let published = false;
    let archives = 0;
    let hold = true;
    await page.route(`${origin}/downloads/desktop-install-beta.json`, route => {
      if (!published) return route.abort();
      return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: {
        schemaVersion: 1, type: 'portable-install', origin, commit: zipCommit, generatedAt: '2026-12-09T00:00:00Z',
        downloadPath: `/downloads/lmo_audio_install_${zipCommit}.zip`, bytes: Buffer.byteLength(body), sha256: 'b'.repeat(64),
      } });
    });
    await page.route(`${origin}/downloads/lmo_audio_install_${zipCommit}.zip`, route => {
      archives += 1;
      if (hold) return undefined; // Still downloading until it is stopped.
      return route.fulfill({ contentType: 'application/octet-stream', body, headers: {
        'content-disposition': 'attachment; filename="LMO_PC_aaaaaaaa.zip"', 'access-control-allow-origin': '*',
        'access-control-expose-headers': 'content-disposition, content-length',
      } });
    });
    await press(sidebar, 'PC 버전 받기');
    const guide = page.getByRole('dialog', { name: 'PC 버전 받기' });
    await guide.getByText('다운로드 정보를 확인하지 못했습니다.').waitFor();
    published = true;
    await guide.getByRole('button', { name: '다시 확인', exact: true }).first().click();
    await press(guide, '회의록 PC앱 ZIP 다운로드');
    await press(guide, '회의록 PC앱 ZIP 다운로드 중지');
    await guide.getByText('다운로드를 중지했습니다.').waitFor();
    hold = false;
    for (const name of ['회의록 PC앱 ZIP 다운로드', '회의록 PC앱 ZIP 다시 받기']) {
      const [download] = await Promise.all([page.waitForEvent('download'), press(guide, name)]);
      assert.equal(download.suggestedFilename(), 'LMO_PC_aaaaaaaa.zip');
      await guide.getByText('다운로드 완료').waitFor();
    }
    assert.equal(archives, 3, 'stopping is not followed by a download nobody asked for');
    assert.deepEqual(seen.errors, []);
    console.log('ok - PC app download: failed lookup, check again, stop, finish and download again');
  } finally { await context.close(); }
};

const runRecovery = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    await page.route('**/api/stored-analyses', route => route.fulfill(json({ analyses: [{ job_id: 'left-job', completed_at: '2026-05-01T12:00:00Z', size_bytes: 1024 }] })));
    await page.route('**/api/outputs/left-job/json*', route => route.fulfill(json({
      job_id: 'left-job', partial: false, source_file: 'left.wav', summary: '남아 있던 요약', recovery_metadata: { title: '복구할 회의', date: '2026-05-01T12:00:00Z' },
      segments: [{ start: '00:00:00', end: '00:00:05', speaker: 'SPEAKER_00', text: '남아 있던 대화록입니다.' }],
    })));
    await press(sidebar, '설정');
    await press(page.getByRole('dialog', { name: '설정' }), 'PC에서 회의록 복구');
    const recovery = page.getByRole('dialog', { name: 'PC에서 회의록 복구', exact: true });
    await press(recovery, '회의록 복구');
    await cancelDialog(page, '회의록 1개를 복구할까요?');
    assert.deepEqual(await titles(page), []);
    await press(recovery, '회의록 복구');
    await press(page.getByRole('dialog', { name: '회의록 1개를 복구할까요?' }).or(page.getByRole('alertdialog', { name: '회의록 1개를 복구할까요?' })), '복구');
    await page.getByText('회의록 1개를 복구했습니다.', { exact: true }).waitFor();
    await press(page, '정리 알림 닫기');
    await page.getByRole('button', { name: '정리 알림 닫기', exact: true }).waitFor({ state: 'detached' });
    await press(recovery, '복구 창 닫기');
    await press(page.getByRole('dialog', { name: '설정' }), '설정 닫기');
    await press(sidebar, '복구할 회의');
    await page.getByText('남아 있던 대화록입니다.').waitFor();
    assert.deepEqual(seen.errors, []);
    console.log('ok - a recording left on this PC is restored only after confirming');
  } finally { await context.close(); }
};

const runFolderReload = async browser => {
  const { context, page, seen, sidebar, press } = await open(browser);
  try {
    await page.evaluate(async () => { await (await import('/src/meetingRepository.ts')).addMeetingFolder('보존할 폴더'); });
    await page.context().addInitScript(() => {
      const read = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function getAll(...args) {
        if (this.name === 'folders' && !window.__foldersReadable) throw new DOMException('test read failure', 'UnknownError');
        return read.apply(this, args);
      };
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const reload = sidebar.getByRole('button', { name: '폴더 다시 불러오기', exact: true });
    await reload.waitFor();
    await page.evaluate(() => { window.__foldersReadable = true; });
    await reload.click();
    await sidebar.getByRole('button', { name: '보존할 폴더', exact: true }).waitFor();
    assert.equal(await reload.count(), 0);
    assert.deepEqual(seen.errors, []);
    console.log('ok - folders come back after reading them again');
  } finally { await context.close(); }
};

const runActiveDraft = async browser => {
  const active = { ...draft, status: 'active' };
  const { context, page, seen, press } = await open(browser);
  try {
    let checks = 0;
    let state = { status: 'active', stage: 'transcribing', active: true };
    await page.route('**/api/analyze/draft-statuses', route => { checks += 1; return route.fulfill(json({ drafts: [{
      job_id: active.jobId, resume_supported: true, completed_chunk_count: 1, last_progress: { message: '음성 인식 중', progress: 35 }, ...state,
    }] })); });
    await page.evaluate(value => localStorage.setItem('analysisResumeDrafts', JSON.stringify([value])), active);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const card = page.locator('.writer-recovery');
    await card.getByText('분석 상태 확인 중', { exact: true }).waitFor();
    await card.getByRole('button', { name: '상태 확인', exact: true }).waitFor();
    const before = checks;
    await press(card, '상태 확인');
    const deadline = Date.now() + 10000;
    while (checks === before) { assert.ok(Date.now() < deadline, '상태 확인 asks the engine'); await sleep(50); }
    // Only now: the page also asks by itself, and would take the button away before it is pressed.
    state = { status: 'stopped', stage: 'stopped', active: false };
    await card.getByRole('button', { name: '이어서 분석', exact: true }).waitFor({ timeout: 40000 });
    assert.deepEqual(seen.errors, []);
    console.log('ok - checking a running analysis offers to continue it once it stopped');
  } finally { await context.close(); }
};

let browser;
try {
  browser = await chromium.launch({ headless: true });
  const results = await Promise.allSettled([runSidebar, runSearch, runSettings, runSettingsNotice, runDraft, runActiveDraft, runMeeting, runPcDownload, runRecovery, runFolderReload].map(run => run(browser)));
  const failures = results.filter(result => result.status === 'rejected');
  for (const failure of failures) console.error(failure.reason);
  assert.equal(failures.length, 0, `${failures.length} button scenario(s) failed`);
} finally {
  await browser?.close();
  await app.stop();
}
