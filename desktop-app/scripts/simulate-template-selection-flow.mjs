import assert from 'node:assert/strict';
import { openReportTemplateManagement, reportTemplateTrigger, selectReportTemplate } from './meetingDetailUi.mjs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';

let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173';
const shouldStartServer = !process.env.APP_URL;
const PAGE_GOTO_TIMEOUT_MS = 60000;
const meetingId = 'codex-template-selection-flow';
const otherMeetingId = 'codex-template-selection-other-flow';

const waitForApp = async (url, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Retry until Vite is ready.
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

const stopServer = async (child) => {
  if (!child || child.exitCode !== null) return;

  if (process.platform === 'win32') {
    await new Promise(resolve => {
      const killer = spawn(
        process.env.ComSpec ?? 'cmd.exe',
        ['/d', '/s', '/c', `taskkill /pid ${child.pid} /t /f`],
        { stdio: 'ignore', windowsHide: true },
      );
      killer.on('exit', resolve);
      killer.on('error', resolve);
    });
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      sleep(3000),
    ]);
    if (child.exitCode === null) {
      child.kill();
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    return;
  }

  child.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    sleep(2000),
  ]);
};

const startServer = async () => {
  if (!shouldStartServer) {
    await waitForApp(APP_URL);
    return null;
  }

  const url = new URL(APP_URL);
  const port = await getAvailablePort(url.hostname);
  url.port = String(port);
  APP_URL = url.toString();
  const command = `corepack pnpm exec vite --host ${url.hostname} --port ${url.port} --strictPort --configLoader runner`;
  const child = process.platform === 'win32'
    ? spawn(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', command],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, BROWSER: 'none' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    : spawn(
      'corepack',
      ['pnpm', 'exec', 'vite', '--host', url.hostname, '--port', url.port, '--strictPort', '--configLoader', 'runner'],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, BROWSER: 'none' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

  child.stdout.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stdout.write(data);
  });
  child.stderr.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stderr.write(data);
  });

  await waitForApp(APP_URL);
  return child;
};

const installRoutes = async (page) => {
  await page.route('**/api/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));

  await page.route('**/api/settings', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      processing: { long_audio_chunk_seconds: 30, enable_long_audio_chunking: true },
      diarization: { enabled: true, generate_during_analysis: false },
      stt: { device: 'cpu' },
      summary: {
        provider: 'ollama',
        model: 'gemma4:e2b',
        model_options: [],
      },
      privacy: { preserve_extracted_audio: true, auto_save_hwpx_copy: false, auto_save_audio_copy: false },
    }),
  }));

  await page.route('**/api/models/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ready: true,
      summary_ready: true,
      summary_status: 'ready',
      summary_message: '',
      models: [
        { key: 'stt_faster_whisper', label: '음성 인식 기본 모델', installed: true, required: true },
        { key: 'llm', label: 'Gemma via Ollama', installed: true, configured_model: 'gemma4:e2b', installed_model: 'gemma4:e2b', installed_models: ['gemma4:e2b'], required: false },
      ],
    }),
  }));
};

const seedMeeting = async (page) => {
  await page.evaluate(async ({ meetingId, otherMeetingId }) => {
    const request = indexedDB.open('MeetingHistoryDB', 2);
    const db = await new Promise((resolve, reject) => {
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('meetings')) {
          db.createObjectStore('meetings', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('folders')) {
          db.createObjectStore('folders', { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const meeting = {
      id: meetingId,
      jobId: 'codex-template-selection-job',
      date: '2026-06-12 10:30',
      title: '템플릿 선택 검증 회의록',
      summary: 'LMO 위해성 평가 검토 회의 요약입니다.',
      participants: '참석자01, 참석자02',
      meetingPurpose: 'LMO 위해성 평가 회의록 정리',
      sourceFile: 'template-selection.mp4',
      generationStatus: { summary: 'completed', topicSections: 'not_started', speakerContextSummaries: 'not_started' },
      segments: [
        {
          start: '00:00:01',
          end: '00:00:08',
          speaker: 'SPEAKER_00',
          displaySpeaker: '참석자01',
          text: 'LMO 위해성 평가와 심사 의견을 검토했습니다.',
        },
      ],
      editedDisplaySegments: [],
      actions: [],
      decisions: [],
      needsCheck: [],
    };
    const otherMeeting = {
      ...meeting,
      id: otherMeetingId,
      jobId: 'codex-template-selection-other-job',
      date: '2026-06-12 10:35',
      title: '다른 회의록',
      meetingPurpose: '다른 회의 정리',
      selectedReportTemplateId: 'standard-minutes',
    };

    await new Promise((resolve, reject) => {
      const tx = db.transaction('meetings', 'readwrite');
      tx.objectStore('meetings').put(meeting);
      tx.objectStore('meetings').put(otherMeeting);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { meetingId, otherMeetingId });
};

const readMeeting = async (page) => page.evaluate(async ({ meetingId }) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  const db = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const record = await new Promise((resolve, reject) => {
    const tx = db.transaction('meetings', 'readonly');
    const getRequest = tx.objectStore('meetings').get(meetingId);
    getRequest.onsuccess = () => resolve(getRequest.result);
    getRequest.onerror = () => reject(getRequest.error);
  });
  db.close();
  return record;
}, { meetingId });

const patchMeeting = async (page, patch) => page.evaluate(async ({ meetingId, patch }) => {
  const request = indexedDB.open('MeetingHistoryDB', 2);
  const db = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction('meetings', 'readwrite');
    const store = tx.objectStore('meetings');
    const getRequest = store.get(meetingId);
    getRequest.onsuccess = () => {
      store.put({ ...getRequest.result, ...patch });
    };
    getRequest.onerror = () => reject(getRequest.error);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}, { meetingId, patch });

const failNextMeetingWrite = page => page.evaluate((id) => {
  const originalPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (record, ...args) {
    if (this.name === 'meetings' && record?.id === id) {
      IDBObjectStore.prototype.put = originalPut;
      throw new DOMException('Simulated meeting write failure', 'QuotaExceededError');
    }
    return originalPut.call(this, record, ...args);
  };
}, meetingId);

const assertModalBlocksRetry = async (page, retry, previousBounds, dialog) => {
  await dialog.waitFor({ timeout: 10000 });
  assert.equal(await retry.count(), 0, 'retry leaves the accessible controls while the dialog is open');
  const point = { x: previousBounds.x + previousBounds.width / 2, y: previousBounds.y + previousBounds.height / 2 };
  assert.equal(await page.evaluate(({ x, y }) => Boolean(
    document.elementFromPoint(x, y)?.closest('.context-template-modal-backdrop'),
  ), point), true, 'the modal receives pointer hits at the former retry location');
  await page.mouse.click(point.x, point.y);
  await page.keyboard.press('Tab');
  assert.equal(await dialog.evaluate(element => element.contains(document.activeElement)), true, 'keyboard focus stays in the dialog');
  assert.equal(await retry.count(), 0, 'the background action stays unavailable after pointer and keyboard input');
};

const run = async () => {
  let server;
  let browser;
  let page;
  try {
    server = await startServer();
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    await installRoutes(page);

    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    assert.equal(await page.getByLabel('분석 전 정리 맥락 선택').count(), 0);
    assert.equal(await page.getByLabel('분석 전 정리 맥락 메뉴').count(), 0);
    assert.equal(await page.getByText('일반 회의').count(), 0);
    assert.equal(await page.getByText('대화 보관용 회의록').count(), 0);

    await seedMeeting(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('템플릿 선택 검증 회의록').first().click();
    await page.getByText('LMO 위해성 평가와 심사 의견을 검토했습니다.').waitFor({ timeout: 10000 });
    await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
    const organizeSettings = page.getByRole('button', { name: '정리 설정', exact: true });
    const openOrganizeSettings = async () => {
      if (await organizeSettings.getAttribute('aria-expanded') !== 'true') await organizeSettings.click();
    };
    await page.getByRole('heading', { name: '전체 요약', exact: true }).waitFor({ timeout: 10000 });
    const organizeCommandLayout = await page.locator('#meeting-detail-panel-summary .detail-command-bar').evaluate(bar => {
      const primary = bar.querySelector('.detail-result-leading')?.getBoundingClientRect();
      const actions = bar.querySelector('.detail-result-actions')?.getBoundingClientRect();
      return { primaryRight: primary?.right ?? 0, actionsLeft: actions?.left ?? 0 };
    });
    assert.ok(organizeCommandLayout.actionsLeft >= organizeCommandLayout.primaryRight, '1280px summary title and actions fit on one row');
    assert.equal(await page.getByRole('button', { name: '전체 요약 다시 정리', exact: true }).evaluate(button => button.classList.contains('detail-action-button-primary')), true);
    assert.equal(await page.getByLabel('후속 산출물 형식 선택').count(), 0);
    assert.equal(await page.getByText('대화 보관용 회의록').count(), 0);

    const contextSelect = page.getByLabel('이번 정리 기준 선택', { exact: true });
    assert.equal(await contextSelect.count(), 0);
    await openOrganizeSettings();
    assert.equal(await contextSelect.inputValue(), 'general');
    assert.equal(await page.getByLabel('선택한 정리 기준 설명').count(), 0);

    const options = page.getByRole('group', { name: '정리 설정', exact: true });
    await options.getByRole('button', { name: '기준 추가', exact: true }).click();
    const contextDialog = page.getByRole('dialog', { name: '정리 맥락 추가' });
    for (const close of ['정리 맥락 창 닫기', '취소']) {
      await contextDialog.getByRole('button', { name: close, exact: true }).click();
      await contextDialog.waitFor({ state: 'hidden' });
      await openOrganizeSettings();
      await options.getByRole('button', { name: '기준 추가', exact: true }).click();
    }
    await page.getByPlaceholder('예: LMO 심사 회의, 월간 사업 점검').fill('이사회 보고');
    await page.getByPlaceholder('예: 심사 안건, 위해성 평가 쟁점, 보완 요청, 결정사항을 중심으로 정리한다.').fill('보고 안건, 의사결정 배경, 후속 조치 중심으로 간결하게 정리한다.');
    await contextDialog.getByRole('button', { name: '저장', exact: true }).click();
    await openOrganizeSettings();
    const contextDescription = page.getByLabel('선택한 정리 기준 설명');
    await contextDescription.getByText('정리 기준 설명', { exact: true }).click();
    await contextDescription.getByText('보고 안건, 의사결정 배경, 후속 조치 중심으로 간결하게 정리한다.').waitFor({ timeout: 10000 });
    const customContextId = await contextSelect.inputValue();
    assert.equal(customContextId.startsWith('custom-context-'), true);

    await patchMeeting(page, {
      generationStatus: { summary: 'completed', topicSections: 'completed', speakerContextSummaries: 'completed' },
      topicSections: [{ topic: '기존 주제', summary: '기존 주제 정리' }],
      speakerContextSummaries: [{ speaker: 'SPEAKER_00', displaySpeaker: '참석자01', summary: '기존 참석자별 정리', keyPoints: [] }],
      participantSummaries: [{ speaker: 'SPEAKER_00', displaySpeaker: '참석자01', summary: '기존 참석자별 정리', keyPoints: [] }],
      transcriptEditMeta: {
        edited: false,
        summaryOutdated: false,
        topicSectionsOutdated: false,
        speakerContextOutdated: false,
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('템플릿 선택 검증 회의록').first().click();
    await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
    const refreshedContextSelect = page.getByLabel('이번 정리 기준 선택', { exact: true });
    await openOrganizeSettings();
    await refreshedContextSelect.waitFor({ timeout: 10000 });
    assert.equal(await refreshedContextSelect.inputValue(), customContextId);

    await refreshedContextSelect.focus();
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '기준 추가');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.id === 'context-template-menu-button');
    assert.equal(await options.count(), 0);

    await openOrganizeSettings();
    await options.getByRole('button', { name: '기준 변경', exact: true }).click();
    const editContextDialog = page.getByRole('dialog', { name: '정리 맥락 수정' });
    const savedContext = await editContextDialog.locator('textarea').inputValue();
    for (const close of ['정리 맥락 창 닫기', '취소']) {
      await editContextDialog.locator('textarea').fill('저장하지 않을 내용');
      await editContextDialog.getByRole('button', { name: close, exact: true }).click();
      await editContextDialog.waitFor({ state: 'hidden' });
      await openOrganizeSettings();
      await options.getByRole('button', { name: '기준 변경', exact: true }).click();
      assert.equal(await editContextDialog.locator('textarea').inputValue(), savedContext);
    }
    await editContextDialog.locator('textarea').fill('수정된 보고 안건과 후속 조치 중심으로 정리한다.');
    await editContextDialog.getByRole('button', { name: '저장', exact: true }).click();
    await page.waitForFunction(async ({ meetingId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(meetingId);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      db.close();
      return record?.transcriptEditMeta?.summaryOutdated === true
        && record?.transcriptEditMeta?.topicSectionsOutdated === true
        && record?.transcriptEditMeta?.speakerContextOutdated === true;
    }, { meetingId }, { timeout: 10000 });

    await patchMeeting(page, {
      transcriptEditMeta: {
        edited: false,
        summaryOutdated: false,
        topicSectionsOutdated: false,
        speakerContextOutdated: false,
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('템플릿 선택 검증 회의록').first().click();
    await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
    await openOrganizeSettings();
    await page.getByLabel('이번 정리 기준 선택', { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByLabel('이번 정리 기준 선택', { exact: true }).inputValue(), customContextId);

    await openOrganizeSettings();
    await options.getByRole('button', { name: '기준 삭제', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: '정리 맥락 삭제' });
    await deleteDialog.getByText('이사회 보고', { exact: true }).waitFor({ timeout: 10000 });
    await deleteDialog.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(await page.getByRole('dialog', { name: '정리 맥락 삭제' }).count(), 0);
    await openOrganizeSettings();
    assert.equal((await contextSelect.inputValue()).startsWith('custom-context-'), true);
    await options.getByRole('button', { name: '기준 삭제', exact: true }).click();
    await deleteDialog.getByRole('button', { name: '삭제 확인 창 닫기', exact: true }).click();
    await deleteDialog.waitFor({ state: 'hidden' });

    await openOrganizeSettings();
    await options.getByRole('button', { name: '기준 삭제', exact: true }).click();
    await page.getByRole('dialog', { name: '정리 맥락 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
    await page.waitForFunction(async ({ meetingId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(meetingId);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      db.close();
      return record?.selectedContextTemplateId === 'general';
    }, { meetingId }, { timeout: 10000 });
    await openOrganizeSettings();
    assert.equal(await contextSelect.inputValue(), 'general');
    assert.equal(await page.getByLabel('선택한 정리 기준 설명').count(), 0);
    await page.getByText('정리 맥락을 삭제했습니다.', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '되돌리기', exact: true }).click();
    await page.waitForFunction(async ({ meetingId, customContextId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(meetingId);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      db.close();
      return record?.selectedContextTemplateId === customContextId
        && record?.contextTemplate?.name === '이사회 보고'
        && record?.transcriptEditMeta?.summaryOutdated === false
        && record?.transcriptEditMeta?.topicSectionsOutdated === false
        && record?.transcriptEditMeta?.speakerContextOutdated === false;
    }, { meetingId, customContextId }, { timeout: 10000 });
    await openOrganizeSettings();
    await page.waitForFunction(value => document.querySelector('select[aria-label="이번 정리 기준 선택"]')?.value === value, customContextId);
    assert.equal(await contextSelect.inputValue(), customContextId);
    await contextDescription.getByText('정리 기준 설명', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('정리 맥락을 복원했습니다.', { exact: true }).waitFor({ timeout: 10000 });

    await openOrganizeSettings();
    await options.getByRole('button', { name: '기준 삭제', exact: true }).click();
    await page.getByRole('dialog', { name: '정리 맥락 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
    await page.waitForFunction(async ({ meetingId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(meetingId);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      db.close();
      return record?.selectedContextTemplateId === 'general';
    }, { meetingId }, { timeout: 10000 });
    await openOrganizeSettings();
    assert.equal(await contextSelect.inputValue(), 'general');
    assert.equal(await page.getByLabel('선택한 정리 기준 설명').count(), 0);

    // Fail before saving the template, keep the action past the deletion toast's lifetime, then recover.
    await page.getByText('정리 맥락을 삭제했습니다.', { exact: true }).waitFor({ timeout: 10000 });
    await page.evaluate(() => {
      window.__realSetItem = Storage.prototype.setItem;
      window.__templateWriteAttempts = 0;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'meetingContextTemplates') {
          window.__templateWriteAttempts += 1;
          throw new DOMException('Simulated template write failure', 'QuotaExceededError');
        }
        return window.__realSetItem.call(this, key, value);
      };
    });
    await page.getByRole('button', { name: '되돌리기', exact: true }).click();
    const restoreFailure = page.locator('.meeting-history-toast-stack .operation-toast').filter({ hasText: '“이사회 보고” 복원에 실패했습니다.' });
    const retry = restoreFailure.getByRole('button', { name: '다시 시도', exact: true });
    await restoreFailure.waitFor({ timeout: 10000 });
    assert.equal(await restoreFailure.getAttribute('role'), 'alert');
    assert.equal(await restoreFailure.getAttribute('aria-live'), 'assertive');
    assert.equal(await page.locator('.app-toast-stack .operation-toast').filter({ hasText: '“이사회 보고” 복원에 실패했습니다.' }).count(), 1);
    assert.equal(await page.locator('body > .operation-toast').count(), 0, 'no toast floats in a fixed layer of its own');
    await page.waitForTimeout(8500);
    assert.equal(await retry.isEnabled(), true, 'the failed restore can still be retried after eight seconds');
    await retry.click();
    await retry.waitFor({ timeout: 10000 });
    assert.equal(await page.evaluate(() => window.__templateWriteAttempts), 2, 'retry reaches storage even when it still fails');
    await openOrganizeSettings();
    assert.equal(await contextSelect.inputValue(), 'general');
    await page.evaluate(() => {
      Storage.prototype.setItem = window.__realSetItem;
      delete window.__realSetItem;
      delete window.__templateWriteAttempts;
    });
    await page.getByRole('complementary').getByRole('button', { name: '설정', exact: true }).click();
    await page.getByRole('dialog', { name: '설정', exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await restoreFailure.isVisible(), false, 'no detail toast over the Settings window');
    await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await page.getByRole('dialog', { name: '설정', exact: true }).waitFor({ state: 'detached', timeout: 10000 });
    await retry.click();
    await page.getByText('정리 맥락을 복원했습니다.', { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await restoreFailure.count(), 0, 'successful retry clears its own failure');
    assert.equal((await readMeeting(page)).selectedContextTemplateId, customContextId);

    // The template save succeeds, but the meeting link fails. Edit the restored template before retrying.
    await openOrganizeSettings();
    await options.getByRole('button', { name: '기준 삭제', exact: true }).click();
    await deleteDialog.getByRole('button', { name: '삭제', exact: true }).click();
    const undo = page.getByRole('button', { name: '되돌리기', exact: true });
    await undo.waitFor({ timeout: 10000 });
    await failNextMeetingWrite(page);
    await undo.click();
    await retry.waitFor({ timeout: 10000 });
    assert.equal((await readMeeting(page)).selectedContextTemplateId, 'general');
    await openOrganizeSettings();
    await failNextMeetingWrite(page);
    await contextSelect.selectOption(customContextId);
    const selectionError = page.getByText('이 회의에 정리 기준을 적용하지 못했습니다. 기준을 다시 선택해 주세요.');
    await selectionError.waitFor();
    assert.equal((await readMeeting(page)).selectedContextTemplateId, 'general');
    await contextSelect.selectOption(customContextId);
    await selectionError.waitFor({ state: 'hidden' });
    const retryBounds = await retry.boundingBox();
    await openOrganizeSettings();
    await options.getByRole('button', { name: '기준 삭제', exact: true }).click();
    await assertModalBlocksRetry(page, retry, retryBounds, deleteDialog);
    await deleteDialog.getByRole('button', { name: '취소', exact: true }).click();
    await openOrganizeSettings();
    await options.getByRole('button', { name: '기준 변경', exact: true }).click();
    await assertModalBlocksRetry(page, retry, retryBounds, editContextDialog);
    const revisedPrompt = '부분 복원 중에 새로 저장한 정리 기준';
    await editContextDialog.locator('textarea').fill(revisedPrompt);
    await editContextDialog.getByRole('button', { name: '저장', exact: true }).click();
    await retry.waitFor({ timeout: 10000 });
    await retry.click();
    await page.locator('.meeting-history-toast-stack .operation-toast > span')
      .filter({ hasText: /^“이사회 보고” 복원(에 실패했습니다| 중입니다)[.]$/ })
      .waitFor({ state: 'detached', timeout: 10000 });
    const restoredContextRecord = await readMeeting(page);
    assert.equal(restoredContextRecord.selectedContextTemplateId, customContextId);
    assert.equal(restoredContextRecord.contextTemplate?.prompt, revisedPrompt);
    assert.equal(restoredContextRecord.transcriptEditMeta?.summaryOutdated, true);
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem('meetingContextTemplates'))
      .find(template => template.id === id)?.prompt, customContextId), revisedPrompt);

    await openOrganizeSettings();
    await contextSelect.selectOption('lmo-review');
    await page.waitForFunction(async ({ meetingId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(meetingId);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      db.close();
      return record?.selectedContextTemplateId === 'lmo-review';
    }, { meetingId }, { timeout: 10000 });

    const record = await readMeeting(page);
    assert.equal(record.selectedContextTemplateId, 'lmo-review');
    assert.equal(record.contextTemplate?.name, 'LMO 심사');
    assert.deepEqual(record.selectedTermGlossaryIds, ['lmo']);
    assert.equal(record.termGlossaries?.[0]?.name, 'LMO');
    assert.equal(record.transcriptEditMeta?.summaryOutdated, true);
    await page.getByText('전체 요약 후 회의 내용이나 정리 기준이 바뀌었습니다.').waitFor({ timeout: 10000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('템플릿 선택 검증 회의록').first().click();
    await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
    await openOrganizeSettings();
    await page.getByLabel('이번 정리 기준 선택', { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByLabel('이번 정리 기준 선택', { exact: true }).inputValue(), 'lmo-review');
    assert.equal(await page.getByLabel('후속 산출물 형식 선택').count(), 0);

    await patchMeeting(page, {
      generationStatus: { summary: 'completed', topicSections: 'completed', speakerContextSummaries: 'completed', meetingReport: 'not_started' },
      topicSections: [{ topic: '보고 주제', summary: '보고 주제 정리' }],
      speakerContextSummaries: [],
      participantSummaries: [],
      transcriptEditMeta: {
        edited: false,
        summaryOutdated: false,
        topicSectionsOutdated: false,
        speakerContextOutdated: false,
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('템플릿 선택 검증 회의록').first().click();
    await page.getByRole('tab', { name: '보고서', exact: true }).click();
    await page.getByRole('tabpanel', { name: '보고서', exact: true }).waitFor({ timeout: 10000 });
    const reportCommandLayout = await page.locator('#meeting-detail-panel-report .detail-command-bar').evaluate(bar => {
      const primary = bar.querySelector('.detail-choice-trigger').getBoundingClientRect();
      const actions = bar.querySelector('.detail-result-actions').getBoundingClientRect();
      return { primaryTop: primary.top, primaryRight: primary.right, actionsTop: actions.top, actionsLeft: actions.left };
    });
    assert.equal(reportCommandLayout.actionsTop, reportCommandLayout.primaryTop, '1280px report controls share a row');
    assert.ok(reportCommandLayout.primaryRight <= reportCommandLayout.actionsLeft, 'report choice stays clear of the action buttons');
    await page.getByRole('list', { name: '보고서 구성' }).waitFor();
    assert.equal((await page.locator('#meeting-detail-panel-report .detail-report-status').innerText()).trim(), '');
    assert.equal(await page.locator('[aria-label="보고서 생성 준비"]').count(), 0);
    const initialReportMenu = await openReportTemplateManagement(page);
    await initialReportMenu.waitFor({ timeout: 10000 });
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem' && document.activeElement?.textContent?.includes('추가'));
    await initialReportMenu.getByRole('menuitem', { name: '양식 추가', exact: true }).click();
    const reportDialog = page.getByRole('dialog', { name: '보고 양식 추가' });
    await reportDialog.getByRole('button', { name: '취소', exact: true }).click();
    await reportDialog.waitFor({ state: 'hidden' });
    await (await openReportTemplateManagement(page)).getByRole('menuitem', { name: '양식 추가', exact: true }).click();
    await reportDialog.getByLabel('제목', { exact: true }).fill('삭제 검증 보고 양식');
    const reportTextareas = reportDialog.locator('textarea');
    assert.equal(await reportTextareas.count(), 2);
    await reportTextareas.nth(0).fill('검증용 보고 문체로 정리한다.');
    await reportTextareas.nth(1).fill('보고 개요\n후속 조치');
    await reportDialog.getByRole('button', { name: '저장', exact: true }).click();
    await page.waitForFunction(async ({ meetingId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(meetingId);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      db.close();
      return record?.selectedReportTemplateId?.startsWith('custom-report-');
    }, { meetingId }, { timeout: 10000 });
    let reportRecord = await readMeeting(page);
    const customReportTemplateId = reportRecord.selectedReportTemplateId;
    assert.equal(customReportTemplateId.startsWith('custom-report-'), true);
    await patchMeeting(page, {
      generationStatus: { ...reportRecord.generationStatus, meetingReport: 'completed' },
      meetingReport: {
        templateId: customReportTemplateId,
        generatedAt: '2026-06-12T10:40:00.000Z',
        content: '삭제해도 보존되어야 하는 보고서 본문',
        sections: [{ title: '보고 개요', content: '삭제해도 보존되어야 하는 보고서 본문' }],
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('템플릿 선택 검증 회의록').first().click();
    await page.getByRole('tab', { name: '보고서', exact: true }).click();
    await page.getByText('삭제해도 보존되어야 하는 보고서 본문').waitFor({ timeout: 10000 });

    const reportMenu = await openReportTemplateManagement(page);
    await reportMenu.waitFor({ timeout: 10000 });
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem' && document.activeElement?.textContent?.includes('추가'));
    await page.keyboard.press('End');
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem' && document.activeElement?.textContent?.includes('삭제'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.id === 'report-template-menu-button');
    assert.equal(await reportMenu.count(), 0);

    await openReportTemplateManagement(page);
    await reportMenu.getByRole('menuitem', { name: '양식 삭제', exact: true }).click();
    const reportDeleteDialog = page.getByRole('dialog', { name: '보고 양식 삭제' });
    for (const close of ['삭제 확인 창 닫기', '취소']) {
      await reportDeleteDialog.getByRole('button', { name: close, exact: true }).click();
      await reportDeleteDialog.waitFor({ state: 'hidden' });
      await openReportTemplateManagement(page);
      await reportMenu.getByRole('menuitem', { name: '양식 삭제', exact: true }).click();
    }
    await reportDeleteDialog.getByText('삭제 검증 보고 양식', { exact: true }).waitFor({ timeout: 10000 });
    await reportDeleteDialog.getByRole('button', { name: '삭제', exact: true }).click();
    await page.waitForFunction(async ({ meetingId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(meetingId);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      db.close();
      return record?.selectedReportTemplateId === 'standard-minutes'
        && record?.meetingReport?.content === '삭제해도 보존되어야 하는 보고서 본문'
        && record?.generationStatus?.meetingReport === 'not_started';
    }, { meetingId }, { timeout: 10000 });
    reportRecord = await readMeeting(page);
    assert.equal(reportRecord.selectedReportTemplateId, 'standard-minutes');
    assert.equal(reportRecord.meetingReport?.templateId, customReportTemplateId);
    assert.equal(reportRecord.meetingReport?.content, '삭제해도 보존되어야 하는 보고서 본문');
    assert.equal(reportRecord.generationStatus?.meetingReport, 'not_started');
    await page.getByText('이전 정리 내용이나 양식으로 만든 보관용 보고서입니다.', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('삭제해도 보존되어야 하는 보고서 본문').waitFor({ timeout: 10000 });
    await page.getByText('보고 양식을 삭제했습니다.', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('다른 회의록', { exact: true }).first().click();
    await page.getByText('다른 회의 정리', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '되돌리기', exact: true }).click();
    await page.waitForFunction(async ({ meetingId, otherMeetingId, customReportTemplateId }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const readRecord = async (id) => new Promise((resolve, reject) => {
        const tx = db.transaction('meetings', 'readonly');
        const getRequest = tx.objectStore('meetings').get(id);
        getRequest.onsuccess = () => resolve(getRequest.result);
        getRequest.onerror = () => reject(getRequest.error);
      });
      const record = await readRecord(meetingId);
      const otherRecord = await readRecord(otherMeetingId);
      db.close();
      return record?.selectedReportTemplateId === customReportTemplateId
        && record?.reportTemplate?.name === '삭제 검증 보고 양식'
        && record?.meetingReport?.content === '삭제해도 보존되어야 하는 보고서 본문'
        && record?.generationStatus?.meetingReport === 'completed'
        && otherRecord?.selectedReportTemplateId === 'standard-minutes'
        && !otherRecord?.reportTemplate;
    }, { meetingId, otherMeetingId, customReportTemplateId }, { timeout: 10000 });
    reportRecord = await readMeeting(page);
    assert.equal(reportRecord.selectedReportTemplateId, customReportTemplateId);
    assert.equal(reportRecord.reportTemplate?.name, '삭제 검증 보고 양식');
    assert.equal(reportRecord.meetingReport?.content, '삭제해도 보존되어야 하는 보고서 본문');
    await page.getByText('보고 양식을 복원했습니다.', { exact: true }).waitFor({ timeout: 10000 });

    await page.getByText('템플릿 선택 검증 회의록', { exact: true }).first().click();
    await page.getByRole('tab', { name: '보고서', exact: true }).click();
    const reportSelect = reportTemplateTrigger(page);
    assert.equal(await reportSelect.innerText(), '삭제 검증 보고 양식');
    assert.equal((await readMeeting(page)).selectedReportTemplateId, customReportTemplateId);
    await openReportTemplateManagement(page);
    await reportMenu.getByRole('menuitem', { name: '양식 삭제', exact: true }).click();
    await reportDeleteDialog.getByRole('button', { name: '삭제', exact: true }).click();
    await undo.waitFor({ timeout: 10000 });
    await failNextMeetingWrite(page);
    await undo.click();
    const reportFailure = page.getByRole('alert').filter({ hasText: '“삭제 검증 보고 양식” 복원에 실패했습니다.' });
    const reportRetry = reportFailure.getByRole('button', { name: '다시 시도', exact: true });
    await reportRetry.waitFor({ timeout: 10000 });
    assert.equal((await readMeeting(page)).selectedReportTemplateId, 'standard-minutes');
    const reportRetryBounds = await reportRetry.boundingBox();
    await openReportTemplateManagement(page);
    await reportMenu.getByRole('menuitem', { name: '양식 추가', exact: true }).click();
    await assertModalBlocksRetry(page, reportRetry, reportRetryBounds, reportDialog);
    await reportDialog.getByRole('button', { name: '보고 양식 창 닫기', exact: true }).click();
    await reportRetry.waitFor({ timeout: 10000 });
    assert.equal((await readMeeting(page)).selectedReportTemplateId, 'standard-minutes', 'pointer input did not restore behind the dialog');

    await failNextMeetingWrite(page);
    await selectReportTemplate(page, '삭제 검증 보고 양식');
    const reportSelectionError = page.getByText('이 회의에 보고 양식을 적용하지 못했습니다. 양식을 다시 선택해 주세요.');
    await reportSelectionError.waitFor();
    assert.equal((await readMeeting(page)).selectedReportTemplateId, 'standard-minutes');
    await selectReportTemplate(page, '삭제 검증 보고 양식');
    await reportSelectionError.waitFor({ state: 'hidden' });
    await openReportTemplateManagement(page);
    await reportMenu.getByRole('menuitem', { name: '양식 변경', exact: true }).click();
    const reportEditDialog = page.getByRole('dialog', { name: '보고 양식 수정' });
    const revisedReportName = '부분 복원 중에 저장한 보고 양식';
    for (const close of ['보고 양식 창 닫기', '취소']) {
      await reportEditDialog.getByLabel('제목', { exact: true }).fill('저장하지 않을 제목');
      await reportEditDialog.getByRole('button', { name: close, exact: true }).click();
      await reportEditDialog.waitFor({ state: 'hidden' });
      await openReportTemplateManagement(page);
      await reportMenu.getByRole('menuitem', { name: '양식 변경', exact: true }).click();
      assert.equal(await reportEditDialog.getByLabel('제목', { exact: true }).inputValue(), '삭제 검증 보고 양식');
    }
    await reportEditDialog.getByLabel('제목', { exact: true }).fill(revisedReportName);
    await reportEditDialog.getByRole('button', { name: '저장', exact: true }).click();
    await page.getByRole('button', { name: `보고 양식 · ${revisedReportName}`, exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('이전 정리 내용이나 양식으로 만든 보관용 보고서입니다.', { exact: true }).waitFor({ timeout: 10000 });
    await page.waitForFunction(async ({ meetingId, revisedReportName }) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const read = db.transaction('meetings', 'readonly').objectStore('meetings').get(meetingId);
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      db.close();
      return record?.reportTemplate?.name === revisedReportName;
    }, { meetingId, revisedReportName }, { timeout: 10000 });
    // Simulate a newer report saved to this meeting while the retry remains visible.
    reportRecord = await readMeeting(page);
    await patchMeeting(page, {
      generationStatus: { ...reportRecord.generationStatus, meetingReport: 'completed' },
      meetingReport: { ...reportRecord.meetingReport, content: '편집한 보고 양식으로 다시 작성한 보고서' },
    });
    await reportRetry.click();
    await page.locator('.meeting-history-toast-stack .operation-toast > span')
      .filter({ hasText: /^“삭제 검증 보고 양식” 복원(에 실패했습니다| 중입니다)[.]$/ })
      .waitFor({ state: 'detached', timeout: 10000 });
    reportRecord = await readMeeting(page);
    assert.equal(reportRecord.selectedReportTemplateId, customReportTemplateId);
    assert.equal(reportRecord.reportTemplate?.name, revisedReportName);
    assert.equal(reportRecord.meetingReport?.content, '편집한 보고 양식으로 다시 작성한 보고서');
    assert.equal(reportRecord.generationStatus?.meetingReport, 'completed', 'retry preserves a report saved under the updated template');
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem('meetingReportTemplates'))
      .find(template => template.id === id)?.name, customReportTemplateId), revisedReportName);

    await failNextMeetingWrite(page);
    await selectReportTemplate(page, '기본 보고서');
    await reportSelectionError.waitFor();
    await page.getByText('다른 회의록', { exact: true }).first().click();
    await page.getByRole('heading', { name: '다른 회의록', exact: true }).waitFor();
    await page.getByRole('tab', { name: '보고서', exact: true }).click();
    await reportTemplateTrigger(page).waitFor();
    assert.equal(await reportSelectionError.count(), 0, 'a failed selection belongs only to the meeting where it occurred');

    // A failed undo can restore the template library before the meeting write fails.
    // Dismissing that notice must not silently retry or discard the restored template.
    await page.getByText('템플릿 선택 검증 회의록', { exact: true }).first().click();
    await page.getByRole('tab', { name: '보고서', exact: true }).click();
    await openReportTemplateManagement(page);
    await reportMenu.getByRole('menuitem', { name: '양식 삭제', exact: true }).click();
    await reportDeleteDialog.getByText(revisedReportName, { exact: true }).waitFor();
    await reportDeleteDialog.getByRole('button', { name: '삭제', exact: true }).click();
    await undo.waitFor({ timeout: 10000 });
    await failNextMeetingWrite(page);
    await undo.click();
    const failedUndo = page.getByRole('alert').filter({ hasText: `“${revisedReportName}” 복원에 실패했습니다.` });
    await failedUndo.getByRole('button', { name: '다시 시도', exact: true }).waitFor();
    await failedUndo.getByRole('button', { name: '복원 알림 닫기', exact: true }).click();
    await failedUndo.waitFor({ state: 'detached' });
    reportRecord = await readMeeting(page);
    assert.equal(reportRecord.selectedReportTemplateId, 'standard-minutes');
    assert.equal(reportRecord.meetingReport?.content, '편집한 보고 양식으로 다시 작성한 보고서');
    await selectReportTemplate(page, revisedReportName);
    await page.getByRole('button', { name: `보고 양식 · ${revisedReportName}`, exact: true }).waitFor();

    // 양식 목록 returns from management to the choices; closing the notice keeps the deletion.
    const lastMenu = await openReportTemplateManagement(page);
    await lastMenu.getByRole('menuitem', { name: '양식 목록', exact: true }).click();
    await page.getByRole('menuitem', { name: '양식 관리', exact: true }).click();
    await page.getByRole('menuitem', { name: '양식 삭제', exact: true }).click();
    await page.getByRole('dialog', { name: '보고 양식 삭제' }).getByRole('button', { name: '삭제', exact: true }).click();
    const deletionNotice = page.getByRole('button', { name: '삭제 알림 닫기', exact: true });
    await deletionNotice.click();
    await deletionNotice.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem('meetingReportTemplates') ?? '[]').some(template => template.id === id), customReportTemplateId), false);
    console.log('ok - template selection flow simulation');
  } catch (error) {
    console.error(error);
    if (page) {
      console.error('body:', (await page.locator('body').innerText()).slice(0, 2000));
    }
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    await stopServer(server);
  }
};

run().catch(error => {
  console.error(error);
  process.exit(1);
});
