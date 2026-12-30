import { selectOrganizeView } from './meetingDetailUi.mjs';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { openTestApp } from './viteServer.mjs';

// APP_URL names a server that the caller owns. Without it this run starts its own on a free port.
const app = await openTestApp();
const appUrl = app.url;
const preparationMessage = '요약 프로그램이 아직 준비되지 않았습니다. 잠시 후 정리를 다시 눌러 주세요.';
const reviewMessage = 'AI가 정리한 내용에는 누락이나 잘못된 해석이 있을 수 있습니다. 중요한 내용은 대화록과 대조해 주세요.';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const segments = [
  { start: '00:00:03', end: '00:00:18', speaker: 'SPEAKER_00', text: '이번 주 조사 진행 상황과 다음 일정을 확인했습니다.' },
  { start: '00:00:19', end: '00:00:41', speaker: 'SPEAKER_01', text: '금요일까지 조사 자료를 공유하겠습니다.' },
];
const meeting = (id, extra = {}) => ({
  id, jobId: id, title: `기록 정리 검증 ${id}`, date: '2026-10-22 10:00',
  participants: '', meetingPurpose: '조사 일정 확인', summary: '', segments, displaySegments: segments,
  speakerLabels: { SPEAKER_00: '김연구', SPEAKER_01: '박조사' },
  analysisStatus: 'completed', diarizationApplied: true,
  generationStatus: { summary: 'not_started', topicSections: 'not_started', speakerContextSummaries: 'not_started' },
  ...extra,
});

const putMeetings = (page, meetings) => page.evaluate(values => new Promise((resolve, reject) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  request.onerror = () => reject(request.error);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('meetings')) db.createObjectStore('meetings', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
  };
  request.onsuccess = () => {
    const db = request.result;
    const tx = db.transaction('meetings', 'readwrite');
    values.forEach(value => tx.objectStore('meetings').put(value));
    tx.oncomplete = () => { db.close(); window.dispatchEvent(new Event('meetings:updated')); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  };
}), meetings);

const readMeeting = (page, id) => page.evaluate(key => new Promise((resolve, reject) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const tx = db.transaction('meetings', 'readonly');
    const get = tx.objectStore('meetings').get(key);
    get.onerror = () => reject(get.error);
    get.onsuccess = () => resolve(get.result);
    tx.oncomplete = () => db.close();
  };
}), id);

const openOrganize = async (page, record) => {
  const expand = page.getByRole('button', { name: '메뉴', exact: true, expanded: false });
  if (await expand.isVisible()) await expand.click();
  await page.locator('.barorok-navigation').getByText(record.title, { exact: true }).click();
  await page.locator('.meeting-detail-shell').getByRole('heading', { name: record.title, exact: true }).waitFor();
  await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
  await selectOrganizeView(page, 'summary');
};

const anchors = page => page.evaluate(() => {
  const rect = selector => {
    const { top, left } = document.querySelector(selector).getBoundingClientRect();
    return [Math.round(top), Math.round(left)];
  };
  return { nav: rect('.detail-main-nav'), toolbar: rect('.detail-command-bar-organize') };
});

const screenshot = async (page, width, state) => {
  if (!process.env.ORGANIZE_SCREENSHOTS) return;
  await mkdir(process.env.ORGANIZE_SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: `${process.env.ORGANIZE_SCREENSHOTS}/organize-${width}-${state}.png` });
};

const assertToolbarFits = async (page, width, state) => {
  const overflow = await page.locator('.detail-command-bar-organize').evaluate(el => {
    const bounds = el.getBoundingClientRect();
    return {
      toolbar: el.scrollWidth - el.clientWidth,
      document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      controlsInside: [...el.querySelectorAll('button, select')].every(control => {
        const rect = control.getBoundingClientRect();
        return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
      }),
    };
  });
  assert.ok(overflow.toolbar <= 1 && overflow.document <= 0 && overflow.controlsInside,
    `${width}px ${state} controls fit: ${JSON.stringify(overflow)}`);
};

const run = async (browser, width) => {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  let ready = false;
  let modelReads = 0;
  const attempts = new Map();
  const exportBodies = [];
  const fresh = meeting('first-run');
  const skipped = meeting('skipped', {
    summary: '요약 AI가 준비되지 않아 대화록만 생성했습니다.', generationStatus: { summary: 'skipped' },
  });
  const disconnected = meeting('disconnected', { jobId: undefined });
  let finishSummary;
  const summaryResponse = new Promise(resolve => { finishSummary = resolve; });
  const existing = meeting('existing-result', { summary: '기존 전체 요약은 보존되어야 합니다.', generationStatus: { summary: 'completed' } });
  const refresh = meeting('ready-refresh');
  const failure = meeting('real-failure');
  const emptyNotes = meeting('empty-notes');
  const topicOnly = meeting('topic-only', {
    topicSections: [{ topic: '조사 일정', summary: '금요일까지 자료를 공유합니다.' }],
    generationStatus: { summary: 'not_started', topicSections: 'completed' },
  });
  const legacySpeaker = meeting('legacy-speaker-only', {
    participantSummaries: [{ participant: 'SPEAKER_00', summary: '조사 진행 상황을 설명했습니다.', key_points: ['다음 일정 확인'] }],
  });
  const topicNew = meeting('topic-new', { summary: '조사 일정을 확인했습니다.', generationStatus: { summary: 'completed', topicSections: 'not_started' } });
  const speakerNew = meeting('speaker-new', {
    summary: '조사 일정을 확인했습니다.', topicSections: topicOnly.topicSections,
    generationStatus: { summary: 'completed', topicSections: 'completed', speakerContextSummaries: 'not_started' },
  });
  const speakerExisting = meeting('speaker-existing', {
    summary: '조사 일정을 확인했습니다.',
    // A specific topic filter is available when there are more than three topics.
    topicSections: [...topicOnly.topicSections,
      { topic: '예산 검토', summary: '예산을 논의했습니다.', actions: ['견적서 취합'] },
      { topic: '현장 준비', summary: '장비를 점검합니다.' },
      { topic: '일정 공유', summary: '작업반에 자료를 전달합니다.' }],
    speakerContextSummaries: [{ speaker: 'SPEAKER_00', display_name: '김연구', summary: '기존 참석자별 설명입니다.', key_points: ['기존 핵심 발언'] }],
    generationStatus: { summary: 'completed', topicSections: 'completed', speakerContextSummaries: 'completed' },
  });

  await page.route('**/api/**', route => route.fulfill(json({}, 404)));
  await page.route('**/api/health', route => route.fulfill(json({ ok: true })));
  await page.route('**/api/settings', route => route.fulfill(json({ summary: { enabled: true }, diarization: { enabled: true } })));
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill(json({ drafts: [] })));
  await page.route('**/api/models/status', route => {
    modelReads += 1;
    return route.fulfill(json({
      ready: true, models: [], summary_ready: ready, summary_reason: ready ? 'ready' : 'runtime_preparing',
      summary_message: ready ? '' : preparationMessage,
      ollama_connection: { status: ready ? 'managed_running' : 'managed_stopped', can_auto_start: true, managed_runtime_available: true },
    }));
  });
  await page.route('**/api/outputs/*/generate-summary', async route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    const count = (attempts.get(id) ?? 0) + 1;
    attempts.set(id, count);
    if (id === failure.id) {
      const code = ['summary_content_empty', 'summary_content_conflict', 'invalid_model_response'][count - 1];
      return route.fulfill(json({ detail: { code, retryable: false, user_action: count === 3 ? 'open_settings' : 'review_transcript' } }, 502));
    }
    if (id === fresh.id && count > 1) {
      await summaryResponse;
      return route.fulfill(json({ summary: '이번 주 조사 상황을 확인하고 금요일 자료 공유를 결정했습니다.', generationStatus: { summary: 'completed' } }));
    }
    return route.fulfill(json({ detail: { code: 'runtime_preparing', retryable: true, user_action: 'retry', message: preparationMessage } }, 503));
  });
  for (const endpoint of ['generate-topic-sections', 'generate-topic-section', 'generate-speaker-context']) {
    await page.route(`**/api/outputs/*/${endpoint}`, route => route.fulfill(json({
      detail: { code: 'runtime_preparing', retryable: true, user_action: 'retry', message: preparationMessage },
    }, 503)));
  }
  await page.route(`**/api/outputs/${skipped.jobId}/generate-topic-sections`, route => route.fulfill(json({
    topic_sections: topicOnly.topicSections,
    generation_status: { summary: 'skipped', topic_sections: 'completed' },
  })));
  await page.route(`**/api/outputs/${failure.jobId}/generate-speaker-context`, route => route.fulfill(json({
    speaker_context_summaries: speakerExisting.speakerContextSummaries,
    generation_status: { summary: 'failed', speaker_context_summaries: 'completed' },
  })));
  await page.route(`**/api/outputs/${failure.jobId}/generate-topic-sections`, route => route.fulfill(json({
    topic_sections: topicOnly.topicSections,
    speaker_context_summaries: speakerExisting.speakerContextSummaries,
    generation_status: { summary: 'failed', topic_sections: 'completed', speaker_context_summaries: 'completed' },
  })));
  await page.route('**/api/export-record/**', async route => {
    exportBodies.push(JSON.parse(route.request().postData() ?? '{}'));
    return route.fulfill(json({ saved_path: `C:\\Downloads\\organize-${width}.md` }));
  });

  try {
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.locator('.barorok-navigation').waitFor({ timeout: 60000 });
    await putMeetings(page, [fresh, existing, refresh, failure, topicOnly, legacySpeaker, topicNew, speakerNew, speakerExisting, skipped, disconnected, emptyNotes]);
    await openOrganize(page, skipped);
    assert.equal(await page.getByRole('button', { name: /^정리 저장/ }).count(), 0);
    await page.getByRole('tab', { name: '보고서', exact: true }).click();
    await page.getByRole('button', { name: '전체 요약 열기' }).click();
    await page.getByRole('button', { name: '정리 보기 · 전체 요약' }).waitFor();
    assert.equal(await page.getByRole('tab', { selected: true }).innerText(), '기록 정리');
    assert.equal(attempts.size, 0, 'following a prerequisite opens the view without starting generation');
    await page.getByRole('button', { name: '전체 요약 정리', exact: true }).click();
    await page.getByText(preparationMessage, { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /^정리 저장/ }).count(), 0, 'a retryable failure does not turn the skipped message into a result');
    await openOrganize(page, disconnected);
    await page.getByText('이 회의록은 분석 결과와 연결되어 있지 않아 새 정리를 만들 수 없습니다.').waitFor();
    assert.equal(await page.getByRole('button', { name: '전체 요약 정리' }).isDisabled(), true);
    assert.equal(await page.getByText('전체 요약이 없습니다. 정리를 실행해 주세요.').count(), 0);
    await openOrganize(page, fresh);
    const panel = page.locator('#meeting-detail-panel-summary');
    const status = panel.locator('.detail-report-status');
    const runButton = panel.getByRole('button', { name: '전체 요약 정리', exact: true });
    const organizeSettings = page.getByRole('button', { name: '정리 설정', exact: true });
    assert.equal(await page.getByRole('combobox', { name: '이번 정리 기준 선택' }).count(), 0);
    await organizeSettings.click();
    assert.equal(await page.getByRole('combobox', { name: '이번 정리 기준 선택' }).locator('option:checked').innerText(), '기본 정리');
    await organizeSettings.click();
    assert.equal(await panel.getByText(reviewMessage, { exact: true }).count(), 0, 'omit the generic review guidance');
    assert.equal(await panel.locator('.detail-command-bar-organize button.detail-download-button').count(), 0,
      'an untouched record without any organized results has no save action');
    const before = await anchors(page);
    const switcher = panel.getByRole('group', { name: '정리 보기', exact: true });
    const tabBoxes = () => switcher.getByRole('button').evaluateAll(buttons => buttons.map(button => {
      const {x, y, width, height} = button.getBoundingClientRect();
      return [x, y, width, height].map(Math.round);
    }));
    const initialTabs = await tabBoxes();
    assert.equal(await switcher.getByRole('button').evaluateAll(buttons => buttons.every(button =>
      parseFloat(getComputedStyle(button).borderTopLeftRadius) >= button.offsetHeight / 2)), true);
    assert.deepEqual(await switcher.getByRole('button').allTextContents(), ['전체 요약', '주제별', '참석자별']);
    const initialSettings = await organizeSettings.boundingBox();
    for (const view of ['topics', 'speakers', 'summary']) {
      await selectOrganizeView(page, view);
      assert.deepEqual(await tabBoxes(), initialTabs, 'all three tabs stay in place');
      assert.deepEqual(await organizeSettings.boundingBox(), initialSettings, 'settings stays in place');
      assert.equal(await switcher.getByRole('button', { pressed: true }).count(), 1);
      await assertToolbarFits(page, width, view);
    }
    await assertToolbarFits(page, width, 'initial');
    await screenshot(page, width, 'initial');
    await runButton.click();
    await status.getByText(preparationMessage, { exact: true }).waitFor();
    assert.match(await status.getAttribute('class'), /detail-report-status-warning/);
    assert.doesNotMatch(await status.getAttribute('class'), /detail-report-status-error/);
    assert.equal((await readMeeting(page, fresh.id)).generationStatus.summary, 'not_started');
    assert.equal(await panel.getByText('정리를 실행해 주세요.', { exact: false }).count(), 0, 'preparation must not also look like an untouched first run');
    assert.deepEqual(await anchors(page), before, 'preparation keeps tab and toolbar anchors stable');
    assert.equal(await runButton.isEnabled(), true, 'manual retry remains available');
    assert.equal(await runButton.locator('svg.lucide-play').count(), 1);
    await screenshot(page, width, 'preparing');
    await runButton.click();
    await status.getByText('전체 요약을 정리하는 중입니다.').waitFor();
    assert.equal(await panel.getByRole('button', { name: '전체 요약 정리 중' }).locator('svg.animate-spin').count(), 1);
    await selectOrganizeView(page, 'speakers');
    finishSummary();
    await page.getByText('전체 요약을 정리했습니다.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '정리 보기 · 참석자별 정리' }).isVisible(), true);
    await selectOrganizeView(page, 'summary');
    await panel.getByText('이번 주 조사 상황을 확인하고 금요일 자료 공유를 결정했습니다.', { exact: true }).waitFor();
    assert.equal((await readMeeting(page, fresh.id)).generationStatus.summary, 'completed');
    assert.equal(await status.getByText(preparationMessage, { exact: true }).count(), 0);
    assert.deepEqual(await anchors(page), before, 'completed retry keeps the same navigation anchors');
    await screenshot(page, width, 'completed');

    await openOrganize(page, existing);
    await panel.getByRole('button', { name: '전체 요약 다시 정리', exact: true }).click();
    await status.getByText(preparationMessage, { exact: true }).waitFor();
    const preserved = await readMeeting(page, existing.id);
    assert.equal(preserved.generationStatus.summary, 'completed');
    assert.equal(preserved.summary, existing.summary);
    await panel.getByText(existing.summary, { exact: true }).waitFor();

    // These routes share the typed preparation error but each handler owns its prior-result status.
    for (const [record, view, actionName, statusKey, expectedState, resultKey] of [
      [topicNew, 'topics', '주제별 정리', 'topicSections', 'not_started', null],
      [topicOnly, 'topics', '주제별 정리', 'topicSections', 'completed', 'topicSections'],
      [topicOnly, 'topics', '주제 추가 정리', 'topicSections', 'completed', 'topicSections'],
      [speakerNew, 'speakers', '참석자별 정리', 'speakerContextSummaries', 'not_started', null],
      [speakerExisting, 'speakers', '참석자별 정리', 'speakerContextSummaries', 'completed', 'speakerContextSummaries'],
    ]) {
      await openOrganize(page, record);
      await selectOrganizeView(page, view);
      if (actionName === '주제 추가 정리') {
        await panel.getByRole('textbox', { name: '추가로 정리할 주제 제목', exact: true }).fill('다음 조사 준비');
      }
      const action = panel.getByRole('button', { name: actionName, exact: true });
      assert.equal(await action.isEnabled(), true, `${record.id} satisfies ${actionName} prerequisites`);
      assert.equal(await action.locator('svg.lucide-play').count(), 1, `${actionName} keeps its run icon`);
      await action.click();
      await status.getByText(preparationMessage, { exact: true }).waitFor();
      assert.match(await status.getAttribute('class'), /detail-report-status-warning/);
      assert.doesNotMatch(await status.getAttribute('class'), /detail-report-status-error/);
      const stored = await readMeeting(page, record.id);
      assert.equal(stored.generationStatus[statusKey], expectedState, `${actionName} preparation preserves the appropriate prior status`);
      if (resultKey) assert.deepEqual(stored[resultKey], record[resultKey], `${actionName} preparation preserves prior content`);
      assert.equal(await panel.getByText('정리를 실행해 주세요.', { exact: false }).count(), 0,
        `${actionName} preparation does not show a conflicting initial-run instruction`);
      await assertToolbarFits(page, width, actionName);
    }

    await openOrganize(page, refresh);
    await runButton.click();
    await status.getByText(preparationMessage, { exact: true }).waitFor();
    const readsBefore = modelReads;
    ready = true;
    const response = page.waitForResponse(res => res.url().endsWith('/api/models/status') && res.ok());
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await response;
    await status.getByText(preparationMessage, { exact: true }).waitFor({ state: 'hidden' });
    assert.ok(modelReads > readsBefore, 'readiness refresh reached the model-status endpoint');

    await openOrganize(page, speakerExisting);
    await selectOrganizeView(page, 'topics');
    await panel.getByRole('button', { name: '조사 일정', exact: true }).click();
    await panel.getByRole('button', { name: '현재 회의에서 검색' }).click();
    const query = panel.getByRole('textbox', { name: '현재 회의에서 검색' });
    await query.fill('견적서');
    await panel.locator('article mark').filter({ hasText: '견적서' }).waitFor();
    await query.press('Escape');
    await query.press('Escape');
    const confirm = page.getByRole('alertdialog');
    await panel.getByRole('button', { name: '주제별 정리', exact: true }).click();
    await confirm.getByText(/기존 참석자별 정리가 삭제됩니다/).waitFor();
    await page.keyboard.press('Escape');
    const regenerate = panel.getByRole('button', { name: '주제별 정리', exact: true });
    await regenerate.click();
    await confirm.getByRole('button', { name: '취소', exact: true }).click();
    assert.deepEqual((await readMeeting(page, speakerExisting.id)).speakerContextSummaries, speakerExisting.speakerContextSummaries);
    await page.route(`**/api/outputs/${speakerExisting.jobId}/generate-topic-sections`, route => route.fulfill(json({
      detail: '이 회의록의 정리가 진행 중입니다. 끝난 뒤 다시 시도해 주세요.',
    }, 409)), { times: 1 });
    await regenerate.click();
    await confirm.getByRole('button', { name: '정리', exact: true }).click();
    await status.getByText(/진행 중인 작업/).waitFor();
    assert.deepEqual((await readMeeting(page, speakerExisting.id)).topicSections, speakerExisting.topicSections);
    await panel.getByRole('textbox', { name: '추가로 정리할 주제 제목' }).fill('예산 검토');
    await panel.getByRole('button', { name: '주제 추가 정리' }).click();
    await confirm.getByText(/같은 제목의 주제/).waitFor();
    await page.keyboard.press('Escape');
    const addTopic = panel.getByRole('button', { name: '주제 추가 정리' });
    await addTopic.click();
    await confirm.getByRole('button', { name: '취소', exact: true }).click();
    assert.deepEqual((await readMeeting(page, speakerExisting.id)).speakerContextSummaries, speakerExisting.speakerContextSummaries);
    const revised = speakerExisting.topicSections.map(section => section.topic === '예산 검토'
      ? { ...section, summary: '예산 수정안을 재검토합니다.' } : section);
    await page.route(`**/api/outputs/${speakerExisting.jobId}/generate-topic-section`, route => route.fulfill(json({
      topic_sections: revised, generation_status: { topic_sections: 'completed', speaker_context_summaries: 'not_started' },
    })), { times: 1 });
    await addTopic.click();
    await confirm.getByRole('button', { name: '추가 정리', exact: true }).click();
    await panel.getByText('예산 수정안을 재검토합니다.', { exact: false }).first().waitFor();
    const changed = await readMeeting(page, speakerExisting.id);
    assert.deepEqual(changed.topicSections, revised);
    assert.deepEqual(changed.speakerContextSummaries, []);

    await openOrganize(page, emptyNotes);
    const beforeBusy = await readMeeting(page, emptyNotes.id);
    await page.route(`**/api/outputs/${emptyNotes.jobId}/generate-speaker-context`, route =>
      route.fulfill(json({ detail: '이 회의록의 정리가 진행 중입니다. 끝난 뒤 다시 시도해 주세요.' }, 409)), { times: 1 });
    await selectOrganizeView(page, 'speakers');
    await panel.getByRole('button', { name: '참석자별 정리', exact: true }).click();
    await status.getByText(/진행 중인 작업/).waitFor();
    assert.deepEqual(await readMeeting(page, emptyNotes.id), beforeBusy);
    for (const [view, endpoint, code, name, message] of [
      ['topics', 'generate-topic-sections', 'topic_generation_empty', '주제별 정리', /논의한 안건/],
      ['speakers', 'generate-speaker-context', 'speaker_context_generation_empty', '참석자별 정리', /각 사람의 발언/],
    ]) {
      await page.route(`**/api/outputs/${emptyNotes.jobId}/${endpoint}`, route => route.fulfill(json({ detail: code }, 502)));
      await selectOrganizeView(page, view);
      await panel.getByRole('button', { name, exact: true }).click();
      await status.getByText(message).waitFor();
      assert.equal(await panel.getByText(/아직 없습니다/).count(), 0);
      await status.getByRole('button', { name: '대화록 보기' }).click();
      await page.getByRole('tab', { name: '대화록', selected: true }).waitFor();
      await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
    }
    await openOrganize(page, failure);
    await openOrganize(page, emptyNotes);
    await selectOrganizeView(page, 'topics');
    await status.getByText(/논의한 안건/).waitFor();
    await selectOrganizeView(page, 'speakers');
    await status.getByText(/각 사람의 발언/).waitFor();
    await openOrganize(page, failure);
    await page.route(`**/api/outputs/${failure.jobId}/generate-summary`, route =>
      route.fulfill(json({ detail: { code: 'model_missing' } }, 409)), { times: 1 });
    await runButton.click();
    await status.getByText(/사용할 요약 모델을 찾지/).waitFor();
    await openOrganize(page, existing);
    await openOrganize(page, failure);
    await status.getByText(/요약 모델이 준비됐습니다/).waitFor();
    assert.equal(await status.getByRole('button', { name: '모델 설정' }).count(), 0);
    for (const message of [/주요 발언이 기록됐는지/, /일정과 수치를 확인/]) {
      await runButton.click();
      await status.getByText(message).waitFor();
      await openOrganize(page, existing);
      await openOrganize(page, failure);
      await status.getByText(message).waitFor();
    }
    await runButton.click();
    await page.waitForFunction(() => document.querySelector('#meeting-detail-panel-summary .detail-report-status-warning'));
    assert.equal((await readMeeting(page, failure.id)).generationStatus.summary, 'failed', 'a real failure remains failed');
    await status.getByText(/정리 결과 형식을 확인하지 못했습니다/).waitFor();
    assert.equal((await readMeeting(page, failure.id)).generationIssues.summary, 'invalid_model_response');
    await openOrganize(page, existing);
    await openOrganize(page, failure);
    await status.getByRole('button', { name: '모델 설정' }).click();
    const settings = page.getByRole('dialog', { name: '설정', exact: true });
    await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    assert.equal(await panel.getByText('전체 요약이 아직 없습니다.').count(), 0);
    await screenshot(page, width, 'error');
    await selectOrganizeView(page, 'speakers');
    assert.equal(await status.getByText(/정리 결과 형식/).count(), 0);
    await panel.getByRole('button', { name: '참석자별 정리', exact: true }).click();
    await panel.getByText('기존 참석자별 설명입니다.', { exact: true }).waitFor();
    const independentlyOrganized = await readMeeting(page, failure.id);
    assert.equal(independentlyOrganized.generationStatus.summary, 'failed');
    assert.equal(independentlyOrganized.generationStatus.speakerContextSummaries, 'completed');
    assert.deepEqual(independentlyOrganized.topicSections ?? [], []);
    await selectOrganizeView(page, 'topics');
    await panel.getByRole('button', { name: '주제별 정리', exact: true }).click();
    await panel.getByText('금요일까지 자료를 공유합니다.', { exact: true }).waitFor();
    assert.deepEqual((await readMeeting(page, failure.id)).speakerContextSummaries, independentlyOrganized.speakerContextSummaries);

    await openOrganize(page, skipped);
    await selectOrganizeView(page, 'topics');
    await panel.getByRole('button', { name: '주제별 정리', exact: true }).click();
    await panel.getByText('금요일까지 자료를 공유합니다.', { exact: true }).waitFor();
    const topicWithoutSummary = await readMeeting(page, skipped.id);
    assert.equal(topicWithoutSummary.generationStatus.summary, 'skipped');
    assert.equal(topicWithoutSummary.generationStatus.topicSections, 'completed');

    for (const [record, view, field] of [[topicOnly, 'topics', 'topicSections'], [legacySpeaker, 'speakers', 'participantSummaries']]) {
      await openOrganize(page, record);
      await selectOrganizeView(page, view);
      const save = panel.locator('.detail-command-bar-organize button.detail-download-button');
      assert.equal(await save.isEnabled(), true, `${field} results can be saved without a whole summary`);
      assert.equal((await save.innerText()).trim(), '');
      assert.match(await save.getAttribute('aria-label'), /^정리 저장 · 기록 정리 전체 /);
      await page.keyboard.press('Tab');
      await save.focus();
      await page.getByRole('tooltip').filter({ hasText: '정리 저장' }).waitFor();
      await assertToolbarFits(page, width, field);
      await screenshot(page, width, field);
      const callsBefore = exportBodies.length;
      await save.click();
      const naming = page.getByRole('dialog', { name: '기록 정리 파일 이름 지정' });
      await naming.getByRole('button', { name: '취소', exact: true }).click();
      await naming.waitFor({ state: 'detached' });
      assert.equal(exportBodies.length, callsBefore, '취소 saves nothing');
      await save.click();
      await page.getByRole('dialog', { name: '기록 정리 파일 이름 지정' }).getByRole('button', { name: '파일 저장', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.detail-command-bar-organize button.detail-download-button')?.getAttribute('aria-label')?.includes('저장됨'));
      assert.equal(exportBodies.length, callsBefore + 1);
      const body = exportBodies.at(-1);
      assert.equal(body.exportScope, 'organized', 'shared file save retains the full organized record scope');
      assert.deepEqual(body[field], record[field], `${field} survives the export payload`);
    }
    console.log(`ok - organize UI at ${width}px (all organize preparation paths, retry, preserved results, ready refresh, failure, partial exports)`);
  } finally {
    finishSummary();
    await context.close();
  }
};

let browser;
try {
  browser = await chromium.launch({ headless: true });
  for (const width of [1440, 1024, 760]) await run(browser, width);
} finally {
  await browser?.close();
  await app.stop();
}
