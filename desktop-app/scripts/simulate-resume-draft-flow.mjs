import assert from 'node:assert/strict';
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { installAppDialogs } from './appDialogHarness.mjs';
import { completedAnalysis } from './meetingDetailUi.mjs';

let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/?view=minutes';

// The 처리 방식 help entry was removed from the writer on 2026-10-24 (docs/design.md); storage wording now
// appears only in the web build's first-visit notice, so these scenarios no longer read it from the writer.
const shouldStartServer = !process.env.APP_URL;
const WRITER_CAPTURE_DIR = process.env.WRITER_CAPTURE_DIR ?? null;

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
    return;
  }

  child.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    sleep(2000),
  ]);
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

  await waitForApp(APP_URL);
  return child;
};

const installBaseRoutes = async (page) => {
  await page.route('**/api/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));

  await page.route('**/api/models/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ready: true,
      models: [
        { key: 'stt_faster_whisper', label: '음성 인식 기본 모델', installed: true, required: true },
      ],
    }),
  }));

  await page.route('**/api/analyze/preflight', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      level: 'ok',
      message: '',
    }),
  }));

  await page.route('**/api/settings', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      diarization: { enabled: true, generate_during_analysis: true },
      privacy: { preserve_extracted_audio: true, auto_save_audio_copy: false },
    }),
  }));

};

const createFixtureFile = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'smart-minutes-resume-draft-'));
  const filePath = join(dir, 'resume-draft-target.mp4');
  await writeFile(filePath, Buffer.alloc(25, 7));
  const fileStat = await stat(filePath);
  return {
    path: filePath,
    name: 'resume-draft-target.mp4',
    size: fileStat.size,
    lastModified: Math.trunc(fileStat.mtimeMs),
  };
};

const runWriterLayoutScenario = async (browser) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [] }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록' }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /영상 또는 음성 파일 선택/ }).waitFor({ timeout: 10000 });
    await page.getByRole('region', { name: '회의 정보' }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByText('참석자 구분까지 이어서 실행', { exact: true }).count(), 0, 'participant separation should be owned by Settings');
    assert.equal(await page.getByRole('button', { name: '음성 추출', exact: true }).count(), 0, 'audio extraction stays implemented but hidden from the new-record surface');
    // Since 2026-10-24 분석 시작 appears only after a file is chosen.
    const startButton = page.getByRole('button', { name: '분석 시작' });
    assert.equal(await startButton.count(), 0, 'analysis start waits for a file');

    for (const viewport of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }, { width: 1600, height: 900 }, { width: 1280, height: 720 }, { width: 1024, height: 800 }]) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(100);
      const metrics = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
        const overflowX = selector => {
          const element = document.querySelector(selector);
          return element ? element.scrollWidth - element.clientWidth : null;
        };
        const grid = rect('.writer-input-grid');
        const work = rect('.writer-work-column');
        const upload = rect('.writer-upload-section');
        const info = rect('.writer-info-column');
        const action = rect('.writer-action-row');
        const title = rect('.writer-shell .page-title');
        const fileButton = rect('.file-drop-zone');
        const workspace = document.querySelector('.barorok-workspace');
        const frame = rect('.barorok-app-frame');
        const shell = rect('.barorok-shell-body');
        const navigation = rect('.barorok-navigation');
        const workspaceRect = rect('.barorok-workspace');
        return {
          horizontalOverflow: {
            document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            frame: overflowX('.barorok-app-frame'),
            shell: overflowX('.barorok-shell-body'),
            navigation: overflowX('.barorok-navigation'),
            workspace: overflowX('.barorok-workspace'),
          },
          viewportBounds: [frame, shell, navigation, workspaceRect]
            .filter(Boolean)
            .map(element => ({ left: element.left, right: element.right })),
          overflowY: workspace ? getComputedStyle(workspace).overflowY : '',
          viewportHeight: window.innerHeight,
          grid: grid && { left: grid.left, right: grid.right, width: grid.width },
          work: work && { left: work.left, right: work.right, top: work.top },
          upload: upload && { left: upload.left, top: upload.top, width: upload.width },
          fileRight: fileButton?.right,
          info: info && { left: info.left, right: info.right, top: info.top, bottom: info.bottom, width: info.width },
          action: action && { left: action.left, right: action.right, top: action.top, bottom: action.bottom },
          workspace: workspaceRect && { left: workspaceRect.left, right: workspaceRect.right },
          visibleBottoms: [title?.bottom, fileButton?.bottom, info?.bottom, action?.bottom],
        };
      });
      for (const [surface, overflow] of Object.entries(metrics.horizontalOverflow)) {
        assert.ok(overflow !== null && overflow <= 1, `${viewport.width}px ${surface} should not create horizontal overflow`);
      }
      assert.ok(
        metrics.viewportBounds.every(bounds => bounds.left >= -1 && bounds.right <= viewport.width + 1),
        `${viewport.width}px app surfaces should remain inside viewport bounds`,
      );
      assert.ok(metrics.grid && metrics.work && metrics.upload && metrics.info && metrics.action && metrics.workspace, 'writer layout elements should exist');
      assert.ok(metrics.grid.width <= 760.5, `${viewport.width}px writer content should stay within the 760px rail`);
      const leftGap = metrics.grid.left - metrics.workspace.left;
      const rightGap = metrics.workspace.right - metrics.grid.right;
      assert.ok(Math.abs(leftGap - rightGap) <= 16, `${viewport.width}px writer column should sit centered in the workspace`);
      assert.ok(metrics.info.width >= 324 && metrics.upload.width >= 420, `${viewport.width}px keeps room for metadata and upload`);
      assert.ok(metrics.info.bottom <= metrics.work.top + 1, `${viewport.width}px meeting information sits above the file work column`);
      assert.ok(metrics.upload.left >= metrics.work.left - 1 && metrics.upload.top <= metrics.action.top, `${viewport.width}px upload leads the file work column`);
      assert.ok(Math.abs(metrics.fileRight - metrics.work.right) <= 1,
        `${viewport.width}px empty file picker spans the ready workspace`);
      assert.ok(metrics.action.left >= metrics.work.left - 1 && metrics.action.right <= metrics.work.right + 1, `${viewport.width}px action row stays in the file work column`);
      assert.ok(['auto', 'scroll'].includes(metrics.overflowY), 'workspace should keep normal vertical scrolling');
      assert.ok(
        metrics.visibleBottoms.every(bottom => typeof bottom === 'number' && bottom <= metrics.viewportHeight),
        `${viewport.width}x${viewport.height} initial controls should fit in the viewport`,
      );
      if (WRITER_CAPTURE_DIR) {
        await mkdir(WRITER_CAPTURE_DIR, { recursive: true });
        await page.screenshot({ path: join(WRITER_CAPTURE_DIR, `new-record-${viewport.width}x${viewport.height}.png`), fullPage: true });
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    const droppedFilename = 'drag-drop-selection-check.mp3';
    await page.locator('.file-drop-zone').evaluate((dropZone, filename) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([new Uint8Array([1, 2, 3, 4])], filename, { type: 'audio/mpeg' }));
      for (const type of ['dragenter', 'dragover', 'drop']) {
        dropZone.dispatchEvent(new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer,
        }));
      }
    }, droppedFilename);
    await page.getByText(droppedFilename, { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByText(droppedFilename, { exact: true }).isVisible(), true, 'drag/drop should show the selected filename');
    assert.ok((await startButton.boundingBox()).x >= (await page.locator('.selected-file-card').evaluate(card => card.getBoundingClientRect().right)),
      'analysis start sits to the right of the selected file');
    await page.getByLabel('회의 제목', { exact: true }).fill('');
    await page.getByLabel('회의 목적', { exact: true }).fill('');
    await startButton.click();
    // The status row beside 분석 시작 lists what is left; no banner under the form repeats it.
    await page.locator('.writer-action-row[data-state="required-fields"]').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#writer-local-engine-requirement .writer-status-title').innerText(), '회의 제목, 회의 목적을 입력하세요');
    await page.locator('#writer-form-error').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.status-banner').count(), 0, 'no required-field banner');
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).getAttribute('aria-invalid'), 'true');
    assert.equal(await page.getByLabel('회의 목적', { exact: true }).getAttribute('aria-invalid'), 'true');
    // Removing the file after a start attempt marks the file area as the remaining required input too.
    await page.getByRole('button', { name: `${droppedFilename} 제거` }).click();
    await page.getByRole('button', { name: /필수: 영상 또는 음성 파일 선택/ }).waitFor({ timeout: 10000 });
    const requiredFileButton = page.getByRole('button', { name: /필수: 영상 또는 음성 파일 선택/ });
    assert.equal(await requiredFileButton.getAttribute('aria-invalid'), 'true');
    assert.equal(await requiredFileButton.getAttribute('aria-describedby'), 'writer-form-error writer-file-formats writer-file-limit writer-file-privacy');
    assert.equal(await page.locator('#writer-form-error').count(), 1, 'invalid controls should reference a real error description');
    if (WRITER_CAPTURE_DIR) {
      await page.screenshot({ path: join(WRITER_CAPTURE_DIR, 'new-record-error-1280.png'), fullPage: true });
    }
    console.log('ok - writer responsive layout scenario');
  } finally {
    await context.close();
  }
};

const runLatestDiarizationSettingScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  let settingsReadCount = 0;
  let submittedDiarizationValue = null;
  let acceptStartSettings = false;
  let initialSettingsSettled = false;
  let releaseInitialSettings = () => {};
  const initialSettingsCanFinish = new Promise(resolve => {
    releaseInitialSettings = resolve;
  });
  const waitForSettingsQuiet = async (minimumCount, quietMs = 400) => {
    const deadline = Date.now() + 10000;
    let observedCount = settingsReadCount;
    let changedAt = Date.now();
    while (Date.now() < deadline) {
      if (settingsReadCount !== observedCount) {
        observedCount = settingsReadCount;
        changedAt = Date.now();
      }
      if (observedCount >= minimumCount && Date.now() - changedAt >= quietMs) return observedCount;
      await sleep(25);
    }
    throw new Error(`settings requests did not settle; count=${settingsReadCount}`);
  };

  await installBaseRoutes(page);
  await page.route('**/api/settings', async route => {
    settingsReadCount += 1;
    const requestNumber = settingsReadCount;
    const isStartRequest = acceptStartSettings;
    if (!isStartRequest && requestNumber === 1) await initialSettingsCanFinish;
    const fulfilled = route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        diarization: { enabled: true, generate_during_analysis: !isStartRequest },
        privacy: isStartRequest
          ? { preserve_extracted_audio: true, auto_save_audio_copy: true }
          : requestNumber === 1
            ? { preserve_extracted_audio: false, auto_save_audio_copy: false }
            : { preserve_extracted_audio: true, auto_save_audio_copy: false },
      }),
    });
    if (requestNumber === 1) initialSettingsSettled = true;
    return fulfilled;
  });
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [] }),
  }));
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ candidates: [], recommended_job_id: null }),
  }));
  await page.route('**/api/analyze', async route => {
    const postData = (await route.request().postDataBuffer()).toString('utf-8');
    submittedDiarizationValue = postData.match(/name="diarization_during_analysis"\r\n\r\n([^\r\n]+)/)?.[1] ?? null;
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
        'event: progress',
        'data: {"type":"progress","progress":10,"status":"processing","message":"설정 역전 테스트"}',
        '',
        'event: error',
        'data: {"type":"error","progress":10,"status":"error","message":"설정 역전 테스트 오류"}',
        '',
        'event: done',
        'data: [DONE]',
        '',
      ].join('\n'),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await waitForSettingsQuiet(1);
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    await page.getByLabel('회의 제목', { exact: true }).fill('최신 설정 확인');
    await page.getByLabel('회의 목적', { exact: true }).fill('분석 시작 직전 설정 재조회');
    const preloadSettingsCount = await waitForSettingsQuiet(1);
    acceptStartSettings = true;
    await page.getByRole('button', { name: '분석 시작' }).click();
    const submissionDeadline = Date.now() + 5_000;
    while (submittedDiarizationValue === null && Date.now() < submissionDeadline) {
      await sleep(25);
    }
    assert.equal(settingsReadCount, preloadSettingsCount + 1, `analysis start should read settings once after preload requests settle (preload=${preloadSettingsCount}, total=${settingsReadCount})`);
    assert.equal(submittedDiarizationValue, 'false', 'analysis payload should use the analysis-start settings value');
    // Since f58aabe the failure shows in the meeting workspace's status panel, not as a page heading.
    await page.locator('.writer-analysis-panel-error').waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '입력 확인' }).click();
    releaseInitialSettings();
    const settleDeadline = Date.now() + 5000;
    while (!initialSettingsSettled && Date.now() < settleDeadline) {
      await sleep(25);
    }
    assert.ok(initialSettingsSettled, 'stale initial settings response should be delivered');
    console.log('ok - latest analysis settings scenario');
  } finally {
    releaseInitialSettings();
    await context.close();
  }
};

const runPartialRecordFailureScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  let analysisJobId = null;

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [] }),
  }));
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ candidates: [], recommended_job_id: null }),
  }));
  await page.route('**/partial-result', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      job_id: analysisJobId,
      source_file: fixtureUpload.name,
      partial: true,
      summary: '대화록을 저장했습니다. 참석자 구분을 진행하고 있습니다.',
      segments: [{ start: '00:00', end: '00:02', speaker: '', text: '실패 전 저장된 대화록' }],
      display_segments: [{ start: '00:00', end: '00:02', speaker: '', text: '실패 전 저장된 대화록' }],
      diarization_requested: true,
    }),
  }));
  await page.route('**/api/analyze', async route => {
    const postData = (await route.request().postDataBuffer()).toString('utf-8');
    analysisJobId = postData.match(/name="job_id"\r\n\r\n([^\r\n]+)/)?.[1] ?? null;
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
      'event: progress',
      'data: {"type":"progress","progress":70,"status":"diarizing","message":"참석자 구분 중","transcript_ready":true}',
      '',
      'event: error',
      'data: {"type":"error","progress":70,"status":"error","message":"참석자 구분 테스트 오류"}',
      '',
      'event: done',
      'data: [DONE]',
      '',
      '',
      ].join('\n'),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    await page.getByLabel('회의 제목', { exact: true }).fill('중간 저장 실패 테스트');
    await page.getByLabel('회의 목적', { exact: true }).fill('참석자 구분 실패 후 대화록 보존 확인');
    await page.getByRole('button', { name: '분석 시작' }).click();
    // Since f58aabe the failure shows in the meeting workspace's status panel, not as a page heading.
    await page.locator('.writer-analysis-panel-error').waitFor({ timeout: 10000 });

    const meetings = await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
        getAllRequest.onerror = () => reject(getAllRequest.error);
        getAllRequest.onsuccess = () => resolve(getAllRequest.result);
      };
    }));
    assert.equal(meetings.length, 1);
    assert.ok(analysisJobId);
    assert.equal(meetings[0].id, analysisJobId);
    assert.equal(meetings[0].jobId, analysisJobId);
    assert.equal(meetings[0].analysisStatus, 'diarization_failed');

    appDialogs.once(dialog => dialog.accept());
    await page.getByRole('button', { name: '중간 저장 실패 테스트', exact: true }).click();
    await page.getByText('실패 전 저장된 대화록', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('구분 실패', { exact: true }).first().waitFor({ timeout: 10000 });
    console.log('ok - partial record failure preservation scenario');
  } finally {
    await context.close();
  }
};

const runCancelledRecoveryImportRaceScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  let releaseRecoverableResult = () => {};
  const recoverableResultCanFinish = new Promise(resolve => {
    releaseRecoverableResult = resolve;
  });
  let markRecoverableResultRequested = () => {};
  const recoverableResultRequested = new Promise(resolve => {
    markRecoverableResultRequested = resolve;
  });
  const draft = {
    jobId: 'cancelled-recovery-race-job',
    title: '취소 경합 회의',
    date: '2026-05-13T09:30',
    meetingPurpose: '복구 응답 지연 중 취소 확인',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'active',
    transcriptReady: true,
    createdAt: '2026-05-13T09:30:00.000Z',
    updatedAt: '2026-05-13T09:45:00.000Z',
    stage: 'diarizing',
    lastMessage: '참석자 구분 중',
    lastProgress: 70,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);
  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: draft.jobId,
        status: 'active',
        stage: 'diarizing',
        active: true,
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: { transcript_ready: true },
      }],
    }),
  }));
  await page.route('**/recoverable-result', async route => {
    markRecoverableResultRequested();
    await recoverableResultCanFinish;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job_id: draft.jobId,
        source_file: fixtureUpload.name,
        partial: true,
        summary: '지연된 복구 결과',
        segments: [{ start: '00:00', end: '00:02', speaker: '', text: '취소 뒤 생성되면 안 됩니다.' }],
        display_segments: [{ start: '00:00', end: '00:02', speaker: '', text: '취소 뒤 생성되면 안 됩니다.' }],
        diarization_requested: true,
      }),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await recoverableResultRequested;
    await page.evaluate(jobId => {
      window.localStorage.setItem('analysisResumeDrafts', '[]');
      window.dispatchEvent(new CustomEvent('analysis-resume-drafts:updated', { detail: { jobId } }));
    }, draft.jobId);
    releaseRecoverableResult();
    await page.waitForTimeout(500);
    const meetings = await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
        getAllRequest.onerror = () => reject(getAllRequest.error);
        getAllRequest.onsuccess = () => resolve(getAllRequest.result);
      };
    }));
    assert.equal(meetings.length, 0, 'a delayed recovery response must not recreate a cancelled meeting');
    // The same sync must not write the removed draft back, or the next sync imports it after this check.
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem('analysisResumeDrafts')),
      '[]',
      'a recovery sync must not resurrect a draft removed while it awaited the engine',
    );
    console.log('ok - cancelled recovery import race scenario');
  } finally {
    await context.close();
  }
};

const runCompletedMeetingRejectsStalePartialScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__meetingUpdateCount = 0;
    window.addEventListener('meetings:updated', () => {
      window.__meetingUpdateCount += 1;
    });
  });
  const page = await context.newPage();
  const draft = {
    jobId: 'completed-monotonic-job',
    title: '완료 상태 단조성',
    date: '2026-05-13T09:30',
    meetingPurpose: '늦은 partial 복구 방지',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'active',
    transcriptReady: true,
    createdAt: '2026-05-13T09:30:00.000Z',
    updatedAt: '2026-05-13T09:45:00.000Z',
    stage: 'diarizing',
    lastMessage: '참석자 구분 중',
    lastProgress: 70,
  };

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: draft.jobId,
        status: 'active',
        stage: 'diarizing',
        active: true,
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: { transcript_ready: true },
      }],
    }),
  }));
  await page.route('**/recoverable-result', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      job_id: draft.jobId,
      source_file: fixtureUpload.name,
      partial: true,
      summary: '늦게 도착한 partial 결과',
      segments: [{ start: '00:00', end: '00:02', speaker: '', text: '오래된 대화록' }],
      display_segments: [{ start: '00:00', end: '00:02', speaker: '', text: '오래된 대화록' }],
      diarization_requested: true,
    }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.evaluate(({ meeting, resumeDraft }) => new Promise((resolve, reject) => {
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
        transaction.objectStore('meetings').put(meeting);
        transaction.oncomplete = () => {
          db.close();
          window.__meetingUpdateCount = 0;
          window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([resumeDraft]));
          window.dispatchEvent(new Event('analysis-resume-drafts:updated'));
          resolve();
        };
        transaction.onerror = () => reject(transaction.error);
      };
    }), { meeting: {
      id: draft.jobId,
      jobId: draft.jobId,
      date: '2026-05-13 09:30',
      title: draft.title,
      participants: '',
      meetingPurpose: draft.meetingPurpose,
      summary: '이미 저장된 최종 결과',
      segments: [{ start: '00:00', end: '00:02', speaker: 'SPEAKER_00', text: '최종 대화록' }],
      displaySegments: [{ start: '00:00', end: '00:02', speaker: 'SPEAKER_00', text: '최종 대화록' }],
      speakerLabels: {},
      sourceFile: fixtureUpload.name,
      analysisStatus: 'completed',
      createdAt: '2026-05-13T09:30:00.000Z',
      updatedAt: '2026-05-13T10:00:00.000Z',
    }, resumeDraft: draft });
    await page.waitForFunction(() => window.__meetingUpdateCount >= 1, undefined, { timeout: 10000 });
    const meetings = await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
        getAllRequest.onerror = () => reject(getAllRequest.error);
        getAllRequest.onsuccess = () => resolve(getAllRequest.result);
      };
    }));
    assert.equal(meetings.length, 1);
    assert.equal(meetings[0].analysisStatus, 'completed');
    assert.equal(meetings[0].summary, '이미 저장된 최종 결과');
    assert.equal(meetings[0].displaySegments[0].text, '최종 대화록');
    console.log('ok - completed meeting rejects stale partial scenario');
  } finally {
    await context.close();
  }
};

const runLegacySavedMeetingRejectsStalePartialScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__meetingUpdateCount = 0;
    window.addEventListener('meetings:updated', () => {
      window.__meetingUpdateCount += 1;
    });
  });
  const page = await context.newPage();
  const draft = {
    jobId: 'legacy-saved-meeting-job',
    title: '예전 완료 기록',
    date: '2026-05-13T09:30',
    meetingPurpose: '상태 필드가 없는 완료 기록 보존',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'active',
    transcriptReady: true,
    createdAt: '2026-05-13T09:30:00.000Z',
    updatedAt: '2026-05-13T09:45:00.000Z',
    stage: 'diarizing',
    lastMessage: '참석자 구분 중',
    lastProgress: 70,
  };

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: draft.jobId,
        status: 'active',
        stage: 'diarizing',
        active: true,
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: { transcript_ready: true },
      }],
    }),
  }));
  await page.route('**/recoverable-result', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      job_id: draft.jobId,
      source_file: fixtureUpload.name,
      partial: true,
      summary: '늦게 도착한 partial 결과',
      segments: [{ start: '00:00', end: '00:02', speaker: '', text: '오래된 대화록' }],
      display_segments: [{ start: '00:00', end: '00:02', speaker: '', text: '오래된 대화록' }],
      diarization_requested: true,
    }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.evaluate(({ meeting, resumeDraft }) => new Promise((resolve, reject) => {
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
        transaction.objectStore('meetings').put(meeting);
        transaction.oncomplete = () => {
          db.close();
          window.__meetingUpdateCount = 0;
          window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([resumeDraft]));
          window.dispatchEvent(new Event('analysis-resume-drafts:updated'));
          resolve();
        };
        transaction.onerror = () => reject(transaction.error);
      };
    }), { meeting: {
      id: 'legacy-user-meeting-001',
      jobId: draft.jobId,
      date: '2026-05-13 09:30',
      title: draft.title,
      participants: '',
      meetingPurpose: draft.meetingPurpose,
      summary: '예전 저장 결과',
      segments: [{ start: '00:00', end: '00:02', speaker: 'SPEAKER_00', text: '예전 대화록' }],
      displaySegments: [{ start: '00:00', end: '00:02', speaker: 'SPEAKER_00', text: '예전 대화록' }],
      speakerLabels: {},
      sourceFile: fixtureUpload.name,
      createdAt: '2026-05-13T09:30:00.000Z',
      updatedAt: '2026-05-13T10:00:00.000Z',
    }, resumeDraft: draft });
    await page.waitForFunction(() => window.__meetingUpdateCount >= 1, undefined, { timeout: 10000 });
    const meetings = await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
        getAllRequest.onerror = () => reject(getAllRequest.error);
        getAllRequest.onsuccess = () => resolve(getAllRequest.result);
      };
    }));
    assert.equal(meetings.length, 1);
    assert.equal(meetings[0].id, 'legacy-user-meeting-001');
    assert.equal(meetings[0].analysisStatus, undefined);
    assert.equal(meetings[0].summary, '예전 저장 결과');
    assert.equal(meetings[0].displaySegments[0].text, '예전 대화록');
    console.log('ok - legacy saved meeting rejects stale partial scenario');
  } finally {
    await context.close();
  }
};

const runGeneratedContentPreservationScenario = async (browser, fixtureUpload, spec) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  await context.addInitScript(() => {
    window.__meetingUpdateCount = 0;
    window.addEventListener('meetings:updated', () => {
      window.__meetingUpdateCount += 1;
    });
  });
  const page = await context.newPage();
  const draft = {
    jobId: spec.jobId,
    title: spec.title,
    date: '2026-05-13T09:30',
    meetingPurpose: spec.purpose,
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: spec.draftStatus || spec.remoteStatus,
    transcriptReady: true,
    createdAt: '2026-05-13T09:30:00.000Z',
    updatedAt: '2026-05-13T09:45:00.000Z',
    stage: spec.remoteStatus,
    lastMessage: '참석자 구분을 이어서 확인합니다.',
    lastProgress: 70,
  };

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: draft.jobId,
        status: spec.remoteStatus,
        stage: spec.remoteStatus,
        active: spec.remoteStatus === 'active',
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: { transcript_ready: true },
      }],
    }),
  }));
  await page.route('**/recoverable-result', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      job_id: draft.jobId,
      source_file: fixtureUpload.name,
      partial: spec.partial !== false,
      summary: spec.incomingSummary || '늦게 도착한 partial 결과',
      segments: [{ start: '00:00', end: '00:02', speaker: '', text: '복구된 중간 대화록' }],
      display_segments: [{ start: '00:00', end: '00:02', speaker: '', text: '복구된 중간 대화록' }],
      topic_sections: [],
      ...(spec.partial === false ? {} : {
        generation_status: {
          summary: 'not_started',
          topic_sections: 'not_started',
          speaker_context_summaries: 'not_started',
        },
      }),
      diarization_requested: true,
    }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.evaluate(({ meeting, resumeDraft }) => new Promise((resolve, reject) => {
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
        transaction.objectStore('meetings').put(meeting);
        transaction.oncomplete = () => {
          db.close();
          window.__meetingUpdateCount = 0;
          window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([resumeDraft]));
          window.dispatchEvent(new Event('analysis-resume-drafts:updated'));
          resolve();
        };
        transaction.onerror = () => reject(transaction.error);
      };
    }), {
      meeting: {
        id: spec.meetingId,
        jobId: draft.jobId,
        date: '2026-05-14 11:00',
        title: draft.title,
        participants: '',
        meetingPurpose: draft.meetingPurpose,
        summary: '보관할 회의 요약',
        segments: [{ start: '00:00', end: '00:02', speaker: '', text: '보관할 대화록' }],
        displaySegments: [{ start: '00:00', end: '00:02', speaker: '', text: '보관할 대화록' }],
        topicSections: [{ topic: '보관할 주제', summary: '보관할 정리' }],
        participantSummaries: [{ participant: '김바로', summary: '보관할 참석자 정리' }],
        speakerContextSummaries: [{ speaker: 'SPEAKER_00', summary: '보관할 발언 정리' }],
        topics: ['보관할 주제 이름'],
        actions: ['보관할 할 일'],
        decisions: ['보관할 결정'],
        needsCheck: ['보관할 확인'],
        generationStatus: { summary: 'completed', topicSections: 'completed', speakerContextSummaries: 'completed' },
        speakerLabels: {},
        sourceFile: fixtureUpload.name,
        analysisStatus: spec.meetingStatus,
        ...(spec.keepEditedTranscript ? {
          editedDisplaySegments: [{ start: '00:00', end: '00:02', speaker: '', text: '사용자가 고친 대화록' }],
          transcriptEditMeta: { edited: true, editedAt: '2026-05-13T10:00:00.000Z' },
        } : {}),
        ...(spec.seedOutdated ? {
          transcriptEditMeta: {
            summaryOutdated: true,
            topicSectionsOutdated: true,
            speakerContextOutdated: true,
          },
        } : {}),
        createdAt: '2026-05-13T09:30:00.000Z',
        updatedAt: '2026-05-13T10:00:00.000Z',
      },
      resumeDraft: draft,
    });
    await page.waitForFunction(() => window.__meetingUpdateCount >= 1, undefined, { timeout: 10000 });
    const meetings = await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
        getAllRequest.onerror = () => reject(getAllRequest.error);
        getAllRequest.onsuccess = () => resolve(getAllRequest.result);
      };
    }));
    assert.equal(meetings.length, 1);
    assert.equal(meetings[0].id, spec.meetingId);
    assert.equal(meetings[0].analysisStatus, spec.expectedAnalysisStatus);
    assert.equal(meetings[0].date, '2026-05-14 11:00', 'Recovery must preserve the saved meeting date instead of using the stale draft date.');
    assert.equal(meetings[0].summary, spec.expectSummary || '보관할 회의 요약');
    assert.equal(meetings[0].displaySegments[0].text, '복구된 중간 대화록');
    if (spec.keepEditedTranscript) {
      assert.equal(meetings[0].editedDisplaySegments[0].text, '사용자가 고친 대화록');
      assert.equal(meetings[0].transcriptEditMeta.edited, true);
      assert.equal(Boolean(meetings[0].transcriptEditMeta.summaryOutdated), false);
      assert.equal(Boolean(meetings[0].transcriptEditMeta.topicSectionsOutdated), false);
      assert.equal(Boolean(meetings[0].transcriptEditMeta.speakerContextOutdated), false);
      assert.equal(meetings[0].topicSections[0].topic, '보관할 주제');
      assert.equal(meetings[0].summary, '보관할 회의 요약');
    } else if (spec.expectOutdated === false) {
      assert.equal(Boolean(meetings[0].transcriptEditMeta?.summaryOutdated), false);
      assert.equal(Boolean(meetings[0].transcriptEditMeta?.topicSectionsOutdated), false);
      assert.equal(Boolean(meetings[0].transcriptEditMeta?.speakerContextOutdated), false);
    } else {
      assert.equal(meetings[0].topicSections[0].topic, '보관할 주제');
      assert.equal(meetings[0].participantSummaries[0].summary, '보관할 참석자 정리');
      assert.equal(meetings[0].speakerContextSummaries[0].summary, '보관할 발언 정리');
      assert.equal(meetings[0].actions[0], '보관할 할 일');
      assert.equal(meetings[0].decisions[0], '보관할 결정');
      assert.equal(meetings[0].needsCheck[0], '보관할 확인');
      assert.equal(meetings[0].topics[0], '보관할 주제 이름');
      assert.equal(meetings[0].generationStatus.summary, 'completed');
      assert.equal(meetings[0].generationStatus.topicSections, 'completed');
      assert.equal(meetings[0].generationStatus.speakerContextSummaries, 'completed');
      assert.equal(meetings[0].generationStatus.topic_sections, undefined);
      assert.equal(meetings[0].generationStatus.speaker_context_summaries, undefined);
      assert.equal(meetings[0].transcriptEditMeta.summaryOutdated, true);
      assert.equal(meetings[0].transcriptEditMeta.topicSectionsOutdated, true);
      assert.equal(meetings[0].transcriptEditMeta.speakerContextOutdated, true);
      assert.notEqual(meetings[0].transcriptEditMeta.edited, true);
    }
    if (spec.checkNote) {
      await page.getByRole('button', { name: spec.title, exact: true }).click();
      await page.getByRole('tab', { name: '기록 정리' }).click();
      await page.getByText('전체 요약 후 회의 내용이나 정리 기준이 바뀌었습니다.').waitFor({ timeout: 10000 });
    }
    if (spec.keepEditedTranscript) {
      await page.getByRole('button', { name: spec.title, exact: true }).click();
      await page.getByRole('tab', { name: '대화록' }).click();
      await page.getByText('사용자가 고친 대화록', { exact: true }).waitFor({ timeout: 10000 });
      await page.getByRole('tab', { name: '기록 정리' }).click();
      await page.getByText('보관할 회의 요약', { exact: true }).waitFor({ timeout: 10000 });
      assert.equal(await page.getByText('전체 요약 후 회의 내용이나 정리 기준이 바뀌었습니다.').count(), 0);
    }
    console.log(`ok - ${spec.label}`);
  } finally {
    await context.close();
  }
};

const runStoppedMeetingKeepsGeneratedSectionsScenario = (browser, fixtureUpload) => runGeneratedContentPreservationScenario(browser, fixtureUpload, {
    label: 'stopped meeting keeps generated sections',
    remoteStatus: 'stopped',
    meetingStatus: 'diarization_stopped',
    expectedAnalysisStatus: 'diarization_stopped',
    jobId: 'stopped-generated-job',
    meetingId: 'stopped-user-meeting-001',
    title: '중지 후 정리한 회의',
    purpose: '중지 기록의 주제 정리 보존',
    checkNote: true,
});

const runFailedMeetingKeepsGeneratedSectionsScenario = (browser, fixtureUpload) => runGeneratedContentPreservationScenario(browser, fixtureUpload, {
    label: 'failed meeting keeps generated sections',
    remoteStatus: 'failed',
    meetingStatus: 'diarization_failed',
    expectedAnalysisStatus: 'diarization_failed',
    jobId: 'failed-generated-job',
    meetingId: 'failed-user-meeting-001',
    title: '실패한 뒤 정리한 회의',
    purpose: '실패 기록의 주제 정리 보존',
    checkNote: false,
});

const runResumeMovesSettledMeetingToInProgressScenario = (browser, fixtureUpload) => runGeneratedContentPreservationScenario(browser, fixtureUpload, {
    label: 'resume moves settled meeting to in progress',
    remoteStatus: 'active',
    meetingStatus: 'diarization_stopped',
    expectedAnalysisStatus: 'diarization_in_progress',
    jobId: 'resume-generated-job',
    meetingId: 'resume-user-meeting-001',
    title: '이어하기 중인 정리 회의',
    purpose: '이어하기가 정리 결과를 유지',
    checkNote: false,
});

const runEditedTranscriptSkipsOutdatedNoteScenario = (browser, fixtureUpload) => runGeneratedContentPreservationScenario(browser, fixtureUpload, {
    label: 'edited transcript skips outdated note',
    remoteStatus: 'stopped',
    meetingStatus: 'diarization_stopped',
    expectedAnalysisStatus: 'diarization_stopped',
    jobId: 'edited-transcript-job',
    meetingId: 'edited-transcript-meeting',
    title: '고친 대화록이 남은 회의',
    purpose: '고친 대화록은 이전 기준 안내를 켜지 않음',
    checkNote: false,
    keepEditedTranscript: true,
});

const runCompletedResultClearsOutdatedSummaryScenario = (browser, fixtureUpload) => runGeneratedContentPreservationScenario(browser, fixtureUpload, {
    label: 'completed result clears outdated summary',
    remoteStatus: 'completed',
    draftStatus: 'stopped',
    meetingStatus: 'diarization_stopped',
    expectedAnalysisStatus: 'completed',
    jobId: 'completed-clears-outdated-job',
    meetingId: 'completed-clears-outdated-meeting',
    title: '완료로 바뀐 정리 회의',
    purpose: '완료 결과가 이전 기준 안내를 지움',
    checkNote: false,
    partial: false,
    incomingSummary: '완료된 회의 요약',
    expectSummary: '완료된 회의 요약',
    expectOutdated: false,
    seedOutdated: true,
});

const readMeetings = page => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('MeetingHistoryDB');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        const db = request.result;
        const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
        getAllRequest.onerror = () => reject(getAllRequest.error);
        getAllRequest.onsuccess = () => resolve(getAllRequest.result);
    };
}));

const runResumeCancelKeepsUserResultScenario = async (browser) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
    const page = await context.newPage();
    const jobId = 'resume-cancel-user-result-job';
    let releaseCleanup = () => {};
    const cleanupCanReturn = new Promise(resolve => {
        releaseCleanup = resolve;
    });
    await context.addInitScript(storedJobId => {
        window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([{
            jobId: storedJobId,
            title: '이어하기 중 취소한 회의',
            date: '2026-05-13T09:30',
            meetingPurpose: '정리 결과를 남기는 취소',
            sourceFilename: 'resume-draft-target.mp4',
            status: 'active',
            transcriptReady: true,
            createdAt: '2026-05-13T09:30:00.000Z',
            updatedAt: '2026-05-13T09:45:00.000Z',
        }]));
        window.localStorage.setItem('pendingCancelledAnalysisCleanups', JSON.stringify([storedJobId]));
        window.localStorage.setItem('pendingAnalysisDraftCleanups', JSON.stringify([storedJobId]));
    }, jobId);
    await installBaseRoutes(page);
    await page.route('**/api/analyze/drafts/*', async route => {
        await cleanupCanReturn;
        return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    });
    await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ drafts: [] }),
    }));

    try {
        const deleteRequested = page.waitForRequest(request => (
            request.method() === 'DELETE' && request.url().includes('/api/analyze/drafts/')
        ));
        await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
        await deleteRequested;
        await page.evaluate(storedJobId => new Promise((resolve, reject) => {
            const request = indexedDB.open('MeetingHistoryDB', 2);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const transaction = db.transaction('meetings', 'readwrite');
                transaction.objectStore('meetings').put({
                    id: storedJobId,
                    jobId: storedJobId,
                    date: '2026-05-13 09:30',
                    title: '이어하기 중 취소한 회의',
                    participants: '',
                    summary: '보관할 회의 요약',
                    segments: [{ start: '00:00', end: '00:02', speaker: '', text: '보관할 대화록' }],
                    displaySegments: [{ start: '00:00', end: '00:02', speaker: '', text: '보관할 대화록' }],
                    topicSections: [{ topic: '보관할 주제', summary: '보관할 정리' }],
                    generationStatus: { summary: 'completed', topicSections: 'completed' },
                    analysisStatus: 'diarization_in_progress',
                });
                transaction.oncomplete = () => {
                    db.close();
                    resolve();
                };
                transaction.onerror = () => reject(transaction.error);
            };
        }), jobId);
        releaseCleanup();
        await page.waitForFunction(storedJobId => {
            const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') ?? '[]');
            return drafts.every(draft => draft.jobId !== storedJobId);
        }, jobId, { timeout: 10000 });
        const meetings = await readMeetings(page);
        assert.equal(meetings.length, 1);
        assert.equal(meetings[0].id, jobId);
        assert.equal(meetings[0].analysisStatus, 'diarization_stopped');
        assert.equal(meetings[0].summary, '보관할 회의 요약');
        assert.equal(meetings[0].topicSections[0].topic, '보관할 주제');
        console.log('ok - resume cancel keeps user result scenario');
    } finally {
        await context.close();
    }
};

const runResumeDraftScenario = async (browser, fixtureUpload, blockStart = false) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  page.on('pageerror', error => console.error('resume draft scenario page error:', error));
  let analyzeRequestSnapshot = null;
  let resumeCandidatesCalled = false;
  const draftStatus = blockStart ? 'stopped' : 'cancelled';

  const drafts = [{
    jobId: 'draft-job-001',
    title: '중단된 회의',
    date: '2026-05-13T09:30',
    meetingPurpose: '중단된 분석 이어하기 확인',
    selectedReportTemplateId: 'standard-minutes',
    selectedTermGlossaryIds: ['lmo'],
    sourceFilename: 'resume-draft-target.mp4',
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: draftStatus,
    createdAt: '2026-05-13T09:30:00.000Z',
    updatedAt: '2026-05-13T09:45:00.000Z',
    stage: draftStatus,
    lastMessage: 'Transcribing chunk 2/4...',
    lastProgress: 45,
  }, {
    jobId: 'draft-job-older',
    title: '예전 실패 분석',
    date: '2026-05-13T08:00',
    meetingPurpose: '예전 실패 분석 재사용 확인',
    sourceFilename: 'resume-draft-target.mp4',
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'failed',
    createdAt: '2026-05-13T08:00:00.000Z',
    updatedAt: '2026-05-13T08:15:00.000Z',
    stage: 'failed',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 20,
    errorMessage: '이전 오류',
  }];

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify(value));
  }, drafts);

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [
        {
          job_id: 'draft-job-001',
          status: draftStatus,
          stage: draftStatus,
          updated_at: '2026-05-13T09:45:00.000Z',
          resume_supported: true,
          completed_chunk_count: 2,
          last_progress: {
            message: 'Transcribing chunk 2/4...',
            progress: 45,
            status: draftStatus,
          },
        },
        {
          job_id: 'draft-job-older',
          status: 'failed',
          stage: 'failed',
          updated_at: '2026-05-13T08:15:00.000Z',
          resume_supported: true,
          completed_chunk_count: 1,
          last_progress: {
            message: 'Transcribing chunk 1/4...',
            progress: 20,
            status: 'failed',
          },
          last_error: '이전 오류',
        },
      ],
    }),
  }));
  await page.route('**/api/analyze/resume-candidates', route => {
    resumeCandidatesCalled = true;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        recommended_job_id: 'draft-job-001',
        candidates: [
          {
            job_id: 'draft-job-001',
            stage: 'transcribing',
            updated_at: '2026-05-13T10:10:00',
            resume_supported: true,
            active: false,
            chunk_count: 4,
            completed_chunk_count: 3,
            last_progress: {
              message: 'Transcribing chunk 3/4...',
              progress: 70,
              status: 'processing',
            },
          },
        ],
      }),
    });
  });

  await page.route('**/api/analyze', async route => {
    const postData = await route.request().postDataBuffer();
    analyzeRequestSnapshot = postData.toString('utf-8');
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
        'event: progress',
        'data: {"type":"progress","progress":5,"message":"업로드 파일 저장 완료","status":"processing"}',
        '',
        'event: result',
        'data: {"type":"result","progress":100,"status":"completed","summary":"resume draft summary","segments":[],"meeting":{"source_file":"resume-draft-target.mp4","job_id":"draft-job-001"},"outputs":{"job_id":"draft-job-001","json":"/api/outputs/draft-job-001/json","txt":"/api/outputs/draft-job-001/txt","md":null,"docx":null,"hwpx":null},"resume":{"requested":true,"mode":"reused_stt","message":"이전 음성 인식 진행분을 재사용했습니다.","reused_chunk_count":3}}',
        '',
        'event: done',
        'data: [DONE]',
        '',
      ].join('\n'),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.setInputFiles('#meeting-file-input', {
      name: '이어하기-전-선택.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.from('previous selected file'),
    });
    await page.getByText('이어하기-전-선택.mp3', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /이어서 할 분석 2건/ }).click();
    appDialogs.once(dialog => dialog.accept());
    await page.locator('.sidebar-resume-draft-button').filter({ hasText: '중단된 회의' }).click();
    await page.getByRole('heading', { name: '이어하기' }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByText('이어하기-전-선택.mp3', { exact: true }).count(), 0);
    await page.getByRole('button', { name: /영상 또는 음성 파일 선택/ }).waitFor({ timeout: 10000 });
    await page.getByRole('heading', { name: '같은 영상·음성 파일 선택', exact: true }).waitFor({ timeout: 10000 });
    // The status row says what to do; the heading line only carries 새 분석 and 삭제, without a sentence above the form.
    assert.deepEqual(await page.locator('.writer-resume-actions').getByRole('button').allInnerTexts(), ['새 분석', '삭제']);
    assert.equal(await page.getByText('이전 분석 기록을 이어서 진행합니다', { exact: false }).count(), 0);
    // The status row asks for the draft's own file; no note under the upload area repeats it.
    await page.locator('.writer-action-row[data-state="resume-choose-file"]').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#writer-local-engine-requirement .writer-status-title').innerText(), '이어서 분석할 파일을 선택해 주세요');
    // Since 2026-10-24 problem rows carry no visible sub-text; the expected file name stays in the upload section.
    assert.equal(await page.locator('#writer-local-engine-requirement .writer-status-message').count(), 0);
    await page.locator('.writer-upload-section').getByText('resume-draft-target.mp4', { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#writer-resume-note').count(), 0);
    await expectValue(page, '#meeting-title', '중단된 회의');
    await expectValue(page, '#meeting-purpose', '중단된 분석 이어하기 확인');
    assert.equal(await page.locator('#report-template').count(), 0);
    assert.equal(await page.locator('label.topic-chip').count(), 0);
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    await expectValue(page, '#meeting-title', '중단된 회의');
    await page.locator('.writer-action-row[data-state="ready"]').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.writer-panel').getByRole('button', { name: '이어하기', exact: true }).getAttribute('aria-disabled'), null);
    if (blockStart) {
      await page.evaluate(async () => {
        const { queueAnalysisJobMutation } = await import('/src/analysisJobRuntime.ts');
        const heldMutation = new Promise(resolve => { window.__finishHeldMutation = resolve; });
        void queueAnalysisJobMutation('draft-job-001', () => heldMutation);
      });
    }
    await page.locator('.writer-panel').getByRole('button', { name: '이어하기', exact: true }).click();
    if (blockStart) {
      await page.getByText('분석 기록을 정리하고 있습니다. 잠시 후 다시 시도해 주세요.', { exact: true }).waitFor({ timeout: 10000 });
      const draft = await page.evaluate(async () => {
        const { getAnalysisResumeDraft } = await import('/src/analysisResumeDrafts.ts');
        return getAnalysisResumeDraft('draft-job-001');
      });
      assert.equal(resumeCandidatesCalled, true);
      assert.equal(analyzeRequestSnapshot, null);
      assert.equal(draft.status, 'stopped');
      assert.equal(draft.errorMessage, undefined);
      console.log('ok - a held mutation blocks resume without marking the stopped draft failed');
      return;
    }
    await completedAnalysis(page).waitFor({ timeout: 10000 });
    await page.getByLabel('분석 상태', { exact: true })
      .getByText('이전 음성 인식 진행분 3개 구간을 재사용했습니다.', { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(resumeCandidatesCalled, true);
    assert.match(analyzeRequestSnapshot ?? '', /name="job_id"\r\n\r\ndraft-job-001/);
    assert.match(analyzeRequestSnapshot ?? '', /name="resume_requested"\r\n\r\ntrue/);
    assert.match(analyzeRequestSnapshot ?? '', /name="selected_report_template_id"\r\n\r\nstandard-minutes/);
    assert.match(analyzeRequestSnapshot ?? '', /name="selected_term_glossary_ids"\r\n\r\n\[\]/);
    assert.match(analyzeRequestSnapshot ?? '', /name="report_template"\r\n\r\n[\s\S]*"id":"standard-minutes"/);
    assert.match(analyzeRequestSnapshot ?? '', /name="term_glossaries"\r\n\r\n\[\]/);
    const storedDrafts = await page.evaluate(() => window.localStorage.getItem('analysisResumeDrafts'));
    const parsedDrafts = JSON.parse(storedDrafts ?? '[]');
    assert.equal(parsedDrafts.length, 2);
    assert.equal(parsedDrafts.every(draft => draft.status === 'completed'), true);
    assert.equal(parsedDrafts.every(draft => draft.resumeUnavailableReason === 'completed'), true);
    console.log('ok - resume draft flow simulation');
  } catch (error) {
    console.error(error);
    console.error('analyzeRequestSnapshot:', analyzeRequestSnapshot);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    if (blockStart) await page.evaluate(() => window.__finishHeldMutation?.()).catch(() => undefined);
    await context.close();
  }
};

const runActiveDraftBackendSyncScenario = async (browser, fixtureUpload) => {
  for (const hasExactRecord of [false, true]) {
    await checkActiveDraftRecovery(browser, fixtureUpload, hasExactRecord);
  }
  await checkActiveDraftRecovery(browser, fixtureUpload, false, '');
};

const checkActiveDraftRecovery = async (browser, fixtureUpload, hasExactRecord, summary = '복구된 회의록') => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  let recoveryEnabled = false;

  const drafts = [{
    jobId: 'active-draft-job-001',
    title: '진행 중이던 분석',
    date: '2026-05-13T09:30',
    meetingPurpose: '진행 중 분석 상태 확인',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'active',
    createdAt: '2026-05-13T09:30:00.000Z',
    updatedAt: '2026-05-13T09:45:00.000Z',
    stage: 'transcribing',
    lastMessage: 'Transcribing chunk 2/4...',
    lastProgress: 45,
  }];

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify(value));
  }, drafts);

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [
        {
          job_id: 'active-draft-job-001',
          status: recoveryEnabled ? 'completed' : 'active',
          stage: recoveryEnabled ? 'completed' : 'diarizing',
          active: !recoveryEnabled,
          resume_supported: true,
          completed_chunk_count: 1,
        },
      ],
    }),
  }));
  await page.route('**/recoverable-result', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      job_id: 'active-draft-job-001',
      source_file: 'active-draft-job-001-upload.mp4',
      partial: false,
      summary,
      generation_status: { summary: summary ? 'completed' : 'skipped' },
      segments: [{ start: '00:00', end: '00:02', speaker: 'SPEAKER_00', text: '복구된 대화록입니다.' }],
      display_segments: [{ start: '00:00', end: '00:02', speaker: 'SPEAKER_00', text: '복구된 대화록입니다.' }],
      diarization_applied: true,
      diarization_requested: true,
      outputs: { job_id: 'active-draft-job-001' },
    }),
  }));

  try {
    await waitForApp(APP_URL);
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);
    await page.evaluate(seedExactRecord => new Promise((resolve, reject) => {
      const request = indexedDB.open('MeetingHistoryDB', 2);
      request.onerror = () => reject(request.error);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('meetings')) db.createObjectStore('meetings', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
      };
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction(['meetings', 'folders'], 'readwrite');
        transaction.objectStore('folders').put({
          id: 'edited-folder-001',
          name: '사용자 폴더',
          createdAt: '2026-05-13T09:10:00.000Z',
          updatedAt: '2026-05-13T09:20:00.000Z',
        });
        transaction.objectStore('meetings').put({
          id: 'existing-local-meeting-001',
          jobId: 'active-draft-job-001',
          date: '2026-05-13 09:30',
          title: '사용자가 수정한 제목',
          participants: '',
          meetingPurpose: '사용자가 수정한 회의 목적',
          summary: '대화록을 저장했습니다. 참석자 구분을 진행하고 있습니다.',
          segments: [{ start: '00:00', end: '00:02', speaker: '', text: '중간 저장 대화록' }],
          displaySegments: [{ start: '00:00', end: '00:02', speaker: '', text: '중간 저장 대화록' }],
          speakerLabels: {},
          sourceFile: 'resume-draft-target.mp4',
          folderId: 'edited-folder-001',
          pinned: true,
          editedDisplaySegments: [{ start: '00:00', end: '00:02', speaker: '', text: '사용자가 수정한 대화록' }],
          transcriptEditMeta: { edited: true, editedAt: '2026-05-13T09:20:00.000Z', updatedBy: 'user' },
          analysisStatus: 'diarization_in_progress',
          createdAt: '2026-05-13T09:10:00.000Z',
          updatedAt: '2026-05-13T09:20:00.000Z',
        });
        if (seedExactRecord) transaction.objectStore('meetings').put({
          id: 'active-draft-job-001',
          jobId: 'active-draft-job-001',
          date: '2026-05-13 09:00',
          title: '중복된 이전 제목',
          participants: '',
          meetingPurpose: '중복된 이전 목적',
          summary: '이전 중복 기록',
          segments: [],
          displaySegments: [],
          speakerLabels: {},
          sourceFile: 'resume-draft-target.mp4',
          analysisStatus: 'diarization_in_progress',
          createdAt: '2026-05-13T09:30:00.000Z',
          updatedAt: '2026-05-13T09:40:00.000Z',
        });
        transaction.oncomplete = () => {
          db.close();
          window.dispatchEvent(new Event('meetings:updated'));
          resolve();
        };
        transaction.onerror = () => reject(transaction.error);
      };
    }), hasExactRecord);
    // The edited record sits in a collapsed sidebar folder (saved meetings live only in the sidebar since 8efa82d).
    const sidebar = page.locator('.barorok-navigation');
    await sidebar.getByRole('button', { name: '사용자 폴더', exact: true }).click();
    await sidebar.getByRole('button', { name: '사용자가 수정한 제목', exact: true }).click();
    await page.getByText('사용자가 수정한 대화록', { exact: true }).waitFor({ timeout: 10000 });

    recoveryEnabled = true;
    // A lone legacy record owns the result. With both IDs present, only the exact owner changes.
    for (let reload = 0; reload < 2; reload += 1) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const stored = window.localStorage.getItem('analysisResumeDrafts');
        const parsed = JSON.parse(stored ?? '[]');
        return parsed[0]?.status === 'completed';
      }, undefined, { timeout: 10000 });
      const storedDrafts = await page.evaluate(() => window.localStorage.getItem('analysisResumeDrafts'));
      const parsedDrafts = JSON.parse(storedDrafts ?? '[]');
      assert.equal(parsedDrafts.length, 1);
      assert.equal(parsedDrafts[0].status, 'completed');
      assert.equal(parsedDrafts[0].resumeUnavailableReason, 'completed');

      const records = await readMeetings(page);
      assert.equal(records.length, hasExactRecord ? 2 : 1);
      const edited = records.find(record => record.id === 'existing-local-meeting-001');
      assert.ok(edited);
      assert.equal(edited.jobId, 'active-draft-job-001');
      assert.equal(edited.title, '사용자가 수정한 제목');
      assert.equal(edited.meetingPurpose, '사용자가 수정한 회의 목적');
      assert.equal(edited.folderId, 'edited-folder-001');
      assert.equal(edited.pinned, true);
      assert.equal(edited.sourceFile, 'resume-draft-target.mp4');
      assert.equal(edited.editedDisplaySegments[0].text, '사용자가 수정한 대화록');
      assert.equal(edited.transcriptEditMeta.updatedBy, 'user');

      const owner = hasExactRecord ? records.find(record => record.id === 'active-draft-job-001') : edited;
      assert.ok(owner);
      assert.equal(owner.jobId, 'active-draft-job-001');
      assert.equal(owner.analysisStatus, 'completed');
      assert.equal(owner.summary, summary);
      assert.equal(owner.generationStatus.summary, summary ? 'completed' : 'skipped');
      assert.equal(owner.segments[0].text, '복구된 대화록입니다.');
      if (hasExactRecord) {
        assert.equal(owner.title, '중복된 이전 제목');
        assert.equal(owner.meetingPurpose, '중복된 이전 목적');
        assert.equal(edited.analysisStatus, 'diarization_in_progress');
        assert.equal(edited.segments[0].text, '중간 저장 대화록');
        assert.equal(edited.summary, '대화록을 저장했습니다. 참석자 구분을 진행하고 있습니다.');
      }
      await expectNoText(page, '진행 중이던 분석 기록');
    }
    console.log('ok - active draft backend sync scenario');
  } finally {
    await context.close();
  }
};

const runRemoteTerminalTranscriptRecoveryScenario = async (browser, fixtureUpload) => {
  for (const testCase of [
    { name: 'failed', remoteStatus: 'failed', recoverableStatus: 200, expectedAnalysisStatus: 'diarization_failed', expectedLabel: '구분 실패' },
    { name: 'stopped', remoteStatus: 'stopped', recoverableStatus: 200, expectedAnalysisStatus: 'diarization_stopped', expectedLabel: '구분 중지' },
    { name: 'failed-recovery-unavailable', remoteStatus: 'failed', recoverableStatus: 500, expectedAnalysisStatus: 'diarization_failed', expectedLabel: '구분 실패' },
    { name: 'stopped-recovery-unavailable', remoteStatus: 'stopped', recoverableStatus: 500, expectedAnalysisStatus: 'diarization_stopped', expectedLabel: '구분 중지' },
    { name: 'cancelled-crash-recovery', remoteStatus: 'missing', recoverableStatus: 404, expectedAnalysisStatus: null, expectedLabel: null, pendingCancellation: true },
    { name: 'cancelled-keeps-stopped-meeting', remoteStatus: 'cancelled', recoverableStatus: 404, expectedAnalysisStatus: 'diarization_stopped', expectedLabel: null, pendingCancellation: true, seedAnalysisStatus: 'diarization_stopped' },
    { name: 'cancelled-stops-owned-in-progress-meeting', remoteStatus: 'cancelled', recoverableStatus: 404, expectedAnalysisStatus: 'diarization_stopped', expectedLabel: null, pendingCancellation: true, seedAnalysisStatus: 'diarization_in_progress', seedMeetingId: 'owned-in-progress-meeting' },
  ]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
    const page = await context.newPage();
    const jobId = `remote-${testCase.name}-job`;
    let draftStatusRequestCount = 0;
    let recoverableResultRequestCount = 0;
    let releaseRemoteStatus = () => {};
    const remoteStatusCanReturn = new Promise(resolve => {
      releaseRemoteStatus = resolve;
    });
    let releaseCleanup = () => {};
    const cleanupCanReturn = new Promise(resolve => {
      releaseCleanup = resolve;
    });
    await context.addInitScript(({ jobId: storedJobId, fixture, pendingCancellation }) => {
      window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([{
        jobId: storedJobId,
        title: `${storedJobId} 회의록`,
        date: '2026-05-13T09:30',
        meetingPurpose: '원격 종료 상태 복구 확인',
        sourceFilename: fixture.name,
        sourceSize: fixture.size,
        sourceLastModified: fixture.lastModified,
        status: 'active',
        createdAt: '2026-05-13T09:30:00.000Z',
        updatedAt: '2026-05-13T09:45:00.000Z',
        stage: 'diarizing',
        transcriptReady: true,
      }]));
      if (pendingCancellation) {
        window.localStorage.setItem('pendingCancelledAnalysisCleanups', JSON.stringify([storedJobId]));
        window.localStorage.setItem('pendingAnalysisDraftCleanups', JSON.stringify([storedJobId]));
      }
    }, { jobId, fixture: fixtureUpload, pendingCancellation: Boolean(testCase.pendingCancellation) });
    await installBaseRoutes(page);
    await page.route('**/api/analyze/drafts/*', async route => {
      await cleanupCanReturn;
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    });
    await page.route('**/api/analyze/draft-statuses', async route => {
      draftStatusRequestCount += 1;
      await remoteStatusCanReturn;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ drafts: [{
          job_id: jobId,
          status: testCase.remoteStatus,
          stage: testCase.remoteStatus,
          active: false,
          resume_supported: true,
          completed_chunk_count: 1,
          last_progress: { transcript_ready: true },
        }] }),
      });
    });
    await page.route('**/recoverable-result', route => {
      recoverableResultRequestCount += 1;
      return route.fulfill({
        status: testCase.recoverableStatus,
        contentType: 'application/json',
        body: JSON.stringify({
          job_id: jobId,
          source_file: fixtureUpload.name,
          partial: true,
          summary: '중간 저장 회의록',
          segments: [{ start: '00:00', end: '00:02', speaker: '', text: '복구된 중간 대화록' }],
          display_segments: [{ start: '00:00', end: '00:02', speaker: '', text: '복구된 중간 대화록' }],
          diarization_applied: false,
          diarization_requested: true,
          outputs: { job_id: jobId },
        }),
      });
    });
    try {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await page.evaluate(({ meetingJobId, seedAnalysisStatus, seedMeetingId }) => new Promise((resolve, reject) => {
        const request = indexedDB.open('MeetingHistoryDB', 2);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction('meetings', 'readwrite');
          transaction.objectStore('meetings').put({
            id: seedMeetingId || meetingJobId,
            jobId: meetingJobId,
            date: '2026-05-13 09:30',
            title: `${meetingJobId} 회의록`,
            participants: '',
            meetingPurpose: '원격 종료 상태 복구 확인',
            summary: '중간 저장 회의록',
            segments: [{ start: '00:00', end: '00:02', speaker: '', text: '저장된 중간 대화록' }],
            displaySegments: [{ start: '00:00', end: '00:02', speaker: '', text: '저장된 중간 대화록' }],
            analysisStatus: seedAnalysisStatus,
          });
          transaction.oncomplete = () => { db.close(); resolve(); };
          transaction.onerror = () => reject(transaction.error);
        };
      }), {
        meetingJobId: jobId,
        seedAnalysisStatus: testCase.seedAnalysisStatus || 'diarization_in_progress',
        seedMeetingId: testCase.seedMeetingId,
      });
      releaseCleanup();
      releaseRemoteStatus();
      if (testCase.pendingCancellation) {
        await page.waitForFunction(expectedJobId => {
          const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') ?? '[]');
          return drafts.every(draft => draft.jobId !== expectedJobId);
        }, jobId, { timeout: 10000 });
      } else {
        await page.waitForFunction(({ expectedStatus, expectedJobId }) => {
          const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') ?? '[]');
          return drafts.some(draft => draft.jobId === expectedJobId && draft.status === expectedStatus);
        }, { expectedStatus: testCase.remoteStatus, expectedJobId: jobId }, { timeout: 10000 });
      }
      await page.waitForFunction(({ expectedAnalysisStatus, expectedJobId }) => new Promise(resolve => {
        const request = indexedDB.open('MeetingHistoryDB');
        request.onerror = () => resolve(false);
        request.onsuccess = () => {
          const db = request.result;
          const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
          getAllRequest.onerror = () => resolve(false);
          getAllRequest.onsuccess = () => resolve(expectedAnalysisStatus
            ? getAllRequest.result.some(meeting => meeting.jobId === expectedJobId && meeting.analysisStatus === expectedAnalysisStatus)
            : getAllRequest.result.every(meeting => meeting.jobId !== expectedJobId));
        };
      }), { expectedAnalysisStatus: testCase.expectedAnalysisStatus, expectedJobId: jobId }, { timeout: 10000 });
      if (testCase.expectedLabel) {
        await page.getByText(testCase.expectedLabel, { exact: true }).first().waitFor({ timeout: 10000 });
      }
      const meetings = await page.evaluate(() => new Promise((resolve, reject) => {
        const request = indexedDB.open('MeetingHistoryDB');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const getAllRequest = db.transaction('meetings', 'readonly').objectStore('meetings').getAll();
          getAllRequest.onerror = () => reject(getAllRequest.error);
          getAllRequest.onsuccess = () => resolve(getAllRequest.result);
        };
      }));
      if (testCase.expectedAnalysisStatus) {
        assert.equal(meetings.length, 1);
        assert.equal(meetings[0].jobId, jobId);
        assert.equal(meetings[0].analysisStatus, testCase.expectedAnalysisStatus);
        if (testCase.seedMeetingId) assert.equal(meetings[0].id, testCase.seedMeetingId);
      } else {
        assert.equal(meetings.filter(meeting => meeting.jobId === jobId).length, 0);
      }
      await page.waitForTimeout(300);
      assert.ok(draftStatusRequestCount <= 2, `${testCase.name} should stabilize draft status synchronization`);
      assert.ok(recoverableResultRequestCount <= 2, `${testCase.name} should stabilize recoverable-result synchronization`);
    } catch (error) {
      console.error(`remote ${testCase.name} body:`, (await page.locator('body').innerText()).slice(0, 3000));
      throw error;
    } finally {
      await context.close();
    }
  }
  console.log('ok - remote terminal transcript recovery scenario');
};

const runInvalidResumeDraftScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  let analyzeCalled = false;

  const draft = {
    jobId: 'stale-draft-job-001',
    title: '오래된 분석',
    date: '2026-05-13T09:30',
    meetingPurpose: '오래된 분석 정리 확인',
    sourceFilename: 'resume-draft-target.mp4',
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'failed',
    createdAt: '2026-05-13T09:30:00.000Z',
    updatedAt: '2026-05-13T09:45:00.000Z',
    stage: 'failed',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 20,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [
        {
          job_id: 'stale-draft-job-001',
          status: 'failed',
          stage: 'failed',
          updated_at: '2026-05-13T09:45:00.000Z',
          resume_supported: true,
          completed_chunk_count: 1,
          last_progress: {
            message: 'Transcribing chunk 1/4...',
            progress: 20,
            status: 'failed',
          },
        },
      ],
    }),
  }));
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ candidates: [], recommended_job_id: null }),
  }));
  await page.route('**/api/analyze', route => {
    analyzeCalled = true;
    return route.abort();
  });

    try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await selectSidebarResumeDraft(page, '오래된 분석');
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    await page.locator('.writer-panel').getByRole('button', { name: '이어하기', exact: true }).click();
    await page.getByText('이전 분석 기록을 이어서 진행할 수 없습니다. 현재 재사용 후보로 확인되지 않았습니다. 새 분석으로 시작할 수 있습니다.').waitFor({ timeout: 10000 });
    await page.waitForFunction(() => {
      const stored = window.localStorage.getItem('analysisResumeDrafts');
      const parsed = JSON.parse(stored ?? '[]');
      return parsed[0]?.status === 'unavailable' && parsed[0]?.resumeUnavailableReason === 'not-candidate';
    }, undefined, { timeout: 10000 });
    assert.equal(analyzeCalled, false);
    const storedDrafts = await page.evaluate(() => window.localStorage.getItem('analysisResumeDrafts'));
    const parsedDrafts = JSON.parse(storedDrafts ?? '[]');
    assert.equal(parsedDrafts.length, 1);
    assert.equal(parsedDrafts[0].status, 'unavailable');
    assert.equal(parsedDrafts[0].resumeUnavailableReason, 'not-candidate');
    console.log('ok - invalid resume draft scenario');
  } finally {
    await context.close();
  }
};

const runSuppressedResumeCandidateScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  page.on('pageerror', error => console.error('suppressed scenario page error:', error));
  let analyzeRequestSnapshot = null;
  let dialogShown = false;

  const suppressedKey = `${fixtureUpload.name}::${fixtureUpload.size}::${fixtureUpload.lastModified}`;

  await context.addInitScript(value => {
    window.localStorage.setItem('suppressedResumeCandidateKeys', JSON.stringify([value]));
    window.localStorage.setItem('analysisResumeDrafts', '[]');
  }, suppressedKey);

  appDialogs.on(async dialog => {
    dialogShown = true;
    await dialog.dismiss();
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      recommended_job_id: 'suppressed-job-001',
      candidates: [
        {
          job_id: 'suppressed-job-001',
          stage: 'transcribing',
          updated_at: '2026-05-13T10:10:00',
          resume_supported: true,
          active: false,
          chunk_count: 4,
          completed_chunk_count: 2,
          last_progress: {
            message: 'Transcribing chunk 2/4...',
            progress: 55,
            status: 'processing',
          },
        },
      ],
    }),
  }));

  await page.route('**/api/analyze', async route => {
    const postData = await route.request().postDataBuffer();
    analyzeRequestSnapshot = postData.toString('utf-8');
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
        'event: progress',
        'data: {"type":"progress","progress":5,"message":"업로드 파일 저장 완료","status":"processing"}',
        '',
        'event: result',
        'data: {"type":"result","progress":100,"status":"completed","summary":"fresh summary","segments":[{"start":"00:00","end":"00:02","speaker":"SPEAKER_00","text":"회의를 시작합니다."}],"generation_status":{"summary":"completed"},"meeting":{"source_file":"resume-draft-target.mp4","job_id":"fresh-job-001"},"outputs":{"job_id":"fresh-job-001","json":"/api/outputs/fresh-job-001/json","txt":"/api/outputs/fresh-job-001/txt","md":null,"docx":null,"hwpx":null},"resume":{"requested":false,"mode":"fresh_start","message":"","reused_chunk_count":0}}',
        '',
        'event: done',
        'data: [DONE]',
        '',
      ].join('\n'),
    });
  });

  try {
    await waitForApp(APP_URL);
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('회의 제목', { exact: true }).fill('suppressed resume candidate');
    await page.getByLabel('회의 목적', { exact: true }).fill('재개 후보 숨김 동작을 확인');
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    await page.getByRole('button', { name: '분석 시작' }).click();
    await completedAnalysis(page).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.writer-panel .writer-action-row').count(), 0, 'the ready command bar must not compete with the completed result');
    assert.equal(await page.getByRole('button', { name: '결과 보기', exact: true }).count(), 0, 'completion already shows the detail');
    assert.equal(dialogShown, false);
    assert.match(analyzeRequestSnapshot ?? '', /name="resume_requested"\r\n\r\nfalse/);
    await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
    await page.getByRole('tab', { name: '기록 정리' }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByRole('tab', { name: '기록 정리' }).getAttribute('aria-selected'), 'true');
    await page.locator('.meeting-detail-shell').getByText('fresh summary', { exact: true }).waitFor({ timeout: 10000 });
    console.log('ok - suppressed resume candidate scenario');
  } finally {
    await context.close();
  }
};

const runSuppressedActiveCandidateBlocksFreshStartScenario = async (browser, fixtureUpload, rejectAtAdmission = false) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  let analyzeCalled = false;
  const suppressedKey = `${fixtureUpload.name}::${fixtureUpload.size}::${fixtureUpload.lastModified}`;

  await context.addInitScript(value => {
    window.localStorage.setItem('suppressedResumeCandidateKeys', JSON.stringify([value]));
    window.localStorage.setItem('analysisResumeDrafts', '[]');
  }, suppressedKey);

  await installBaseRoutes(page);
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      recommended_job_id: null,
      candidates: rejectAtAdmission ? [] : [{
        job_id: 'suppressed-active-job',
        stage: 'uploading',
        updated_at: '2026-05-14T12:00:00.000Z',
        resume_supported: false,
        active: true,
        chunk_count: 0,
        completed_chunk_count: 0,
        last_progress: {
          message: '업로드 파일을 확인하고 있습니다.',
          progress: 0,
          status: 'processing',
        },
      }],
    }),
  }));
  await page.route('**/api/analyze', route => {
    analyzeCalled = true;
    return route.fulfill({ status: 409, json: { detail: { code: 'analysis_source_active' } } });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('회의 제목', { exact: true }).fill('suppressed active candidate');
    await page.getByLabel('회의 목적', { exact: true }).fill('진행 중 후보는 억제와 무관하게 차단');
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    await page.getByRole('button', { name: '분석 시작' }).click();
    await page.getByText('같은 파일의 분석이 이미 진행 중입니다. 완료되거나 취소된 뒤 다시 시도해 주세요.').waitFor({ timeout: 10000 });
    assert.equal(analyzeCalled, rejectAtAdmission);
    await expectLocalStorageJson(page, 'analysisResumeDrafts', []);
    console.log(`ok - duplicate source rejected ${rejectAtAdmission ? 'at admission without a failed draft' : 'before first checkpoint'}`);
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const runSelectedResumeFreshStartScenario = async (browser, fixtureUpload, nanoAvailability = 'installed') => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  const downloadChecks = new Set();
  let analyzeRequestSnapshot = null;
  let dialogShown = false;

  const draft = {
    jobId: 'fresh-choice-draft-job',
    title: '새 분석 선택 회의',
    date: '2026-05-14T10:00',
    meetingPurpose: '이어하기 대신 새 분석 확인',
    participants: '이전 참석자 이름',
    termGlossaries: [{
      id: 'meeting-key-terms', name: '주요 용어', category: '회의',
      entries: [{ id: 'old-term', canonical: '이전 분석 전용 용어', use: 'summary', active: true }],
    }],
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'cancelled',
    createdAt: '2026-05-14T10:00:00.000Z',
    updatedAt: '2026-05-14T10:15:00.000Z',
    stage: 'cancelled',
    lastMessage: 'Transcribing chunk 2/4...',
    lastProgress: 50,
    ...(nanoAvailability === 'installed' ? {} : { sttModel: 'cohere-transcribe-2.0-nano' }),
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);

  appDialogs.on(async dialog => {
    dialogShown = true;
    await dialog.dismiss();
  });

  await installBaseRoutes(page);
  if (nanoAvailability === 'installed') {
    await page.route('**/api/models/status', route => route.fulfill({ json: {
      ready: true,
      nano_stt_ready: true,
      models: [
        { key: 'stt_faster_whisper', installed: true, required: true },
        { key: 'stt_cohere_nano', installed: true, required: false },
      ],
    } }));
  } else if (nanoAvailability === 'missing') {
    // A fresh analysis offers Whisper after checking for a still-running Nano download.
    await page.route('**/api/models/download-status?*', route => {
      const key = new URL(route.request().url()).searchParams.get('key');
      downloadChecks.add(key);
      return route.fulfill({ json: { key, status: 'idle', active: false, progress_percent: null } });
    });
    await page.route('**/api/models/status', route => route.fulfill({ json: {
      ready: false,
      models: [
        { key: 'stt_faster_whisper', installed: false, required: true, downloadable: true },
        { key: 'stt_cohere_nano', installed: false, required: false, downloadable: true },
      ],
    } }));
  }
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: 'fresh-choice-draft-job',
        status: 'cancelled',
        stage: 'cancelled',
        updated_at: '2026-05-14T10:15:00.000Z',
        resume_supported: true,
        completed_chunk_count: 2,
        last_progress: {
          message: 'Transcribing chunk 2/4...',
          progress: 50,
          status: 'cancelled',
        },
      }],
    }),
  }));
  await page.route('**/api/analyze/resume-candidates', route => {
    const nanoRequested = route.request().postDataJSON()?.stt_model === 'cohere-transcribe-2.0-nano';
    const jobId = nanoRequested ? 'other-nano-draft-job' : 'fresh-choice-draft-job';
    return route.fulfill({ json: nanoAvailability !== 'installed' ? { recommended_job_id: null, candidates: [] } : {
      recommended_job_id: jobId,
      candidates: [{
        job_id: jobId,
        stage: 'transcribing',
        updated_at: '2026-05-14T10:15:00.000Z',
        resume_supported: true,
        active: false,
        chunk_count: 4,
        completed_chunk_count: 2,
        last_progress: {
          message: 'Transcribing chunk 2/4...',
          progress: 50,
          status: 'cancelled',
        },
      }],
    } });
  });
  await page.route('**/api/analyze', async route => {
    const postData = await route.request().postDataBuffer();
    analyzeRequestSnapshot = postData.toString('utf-8');
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
        'event: progress',
        'data: {"type":"progress","progress":5,"message":"업로드 파일 저장 완료","status":"processing"}',
        '',
        'event: result',
        'data: {"type":"result","progress":100,"status":"completed","summary":"정리는 회의 기록에서 별도로 실행할 수 있습니다.","segments":[{"start":"00:00","end":"00:02","speaker":"SPEAKER_00","text":"후속 회의를 시작합니다."}],"generation_status":{"summary":"skipped"},"meeting":{"source_file":"resume-draft-target.mp4","job_id":"fresh-choice-new-job"},"outputs":{"job_id":"fresh-choice-new-job","json":"/api/outputs/fresh-choice-new-job/json","txt":"/api/outputs/fresh-choice-new-job/txt","md":null,"docx":null,"hwpx":null},"resume":{"requested":false,"mode":"fresh_start","message":"","reused_chunk_count":0}}',
        '',
        'event: done',
        'data: [DONE]',
        '',
      ].join('\n'),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /이어서 할 분석 1건/ }).click();
    await page.locator('.sidebar-resume-draft-button').filter({ hasText: '새 분석 선택 회의' }).click();
    await page.getByRole('heading', { name: '이어하기' }).waitFor({ timeout: 10000 });
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    if (nanoAvailability === 'installed') {
      await page.locator('.writer-model-current').getByText('Whisper', { exact: true }).waitFor();
      assert.equal(await page.locator('.writer-model-picker').getByRole('radio').count(), 0);
    }
    if (nanoAvailability === 'missing') {
      await page.getByText('Nano · 미설치', { exact: true }).waitFor();
      await page.getByRole('button', { name: '모델 설정', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Nano 음성 인식 모델 받기', exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '이어하기', exact: true }).count(), 0);
      await page.getByRole('button', { name: '새 분석', exact: true }).press('Enter');
      await page.locator('#meeting-title:focus').waitFor();
      await page.getByRole('button', { name: 'Whisper 음성 인식 모델 받기', exact: true }).waitFor();
      assert.ok(downloadChecks.has('stt_cohere_nano'), 'the prior Nano download was checked');
      assert.equal(await page.getByRole('button', { name: 'Nano 음성 인식 모델 받기', exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '분석 시작', exact: true }).count(), 0);
      assert.equal(analyzeRequestSnapshot, null);
      console.log('ok - a missing Nano draft offers Nano settings, then Whisper for a fresh analysis');
      return;
    }
    if (nanoAvailability === 'unsupported') {
      await page.getByText('이 기록은 Nano로만 이어갈 수 있습니다', { exact: true }).waitFor();
      await page.getByText('새 분석에서 모델을 바꿀 수 있습니다.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: '이어하기', exact: true }).count(), 0);
      assert.equal(analyzeRequestSnapshot, null);
      assert.ok(await page.evaluate(id => JSON.parse(localStorage.getItem('analysisResumeDrafts') || '[]')
        .some(draft => draft.jobId === id), draft.jobId));
    }
    await page.getByRole('button', { name: '새 분석', exact: true }).press('Enter');
    await page.locator('#meeting-title:focus').waitFor();
    await page.getByRole('heading', { name: '새 회의록' }).waitFor({ timeout: 10000 });
    if (nanoAvailability === 'installed') {
      assert.equal(await page.getByRole('combobox', { name: '음성 인식 모델' }).inputValue(), 'cohere-transcribe-2.0-nano');
    }
    await page.getByRole('button', { name: '분석 시작' }).click();
    await completedAnalysis(page).waitFor({ timeout: 10000 });
    await page.locator('.meeting-detail-shell').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.writer-panel .writer-action-row').count(), 0, 'the completed meeting detail replaces the writer controls');
    assert.equal(await page.getByRole('button', { name: '결과 보기', exact: true }).count(), 0, 'completion already shows the detail');
    assert.equal(dialogShown, false);
    assert.doesNotMatch(analyzeRequestSnapshot ?? '', /name="job_id"\r\n\r\n(?:fresh-choice-draft-job|other-nano-draft-job)/);
    assert.doesNotMatch(analyzeRequestSnapshot ?? '', /이전 참석자 이름|이전 분석 전용 용어/, 'starting fresh does not silently reuse the old draft context');
    assert.match(analyzeRequestSnapshot ?? '', /name="resume_requested"\r\n\r\nfalse/);
    if (nanoAvailability === 'installed') assert.match(analyzeRequestSnapshot ?? '', /name="stt_model"\r\n\r\ncohere-transcribe-2\.0-nano/);
    if (nanoAvailability === 'unsupported') assert.doesNotMatch(analyzeRequestSnapshot ?? '', /name="stt_model"/);
    await page.getByRole('tab', { name: '대화록' }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByRole('tab', { name: '대화록' }).getAttribute('aria-selected'), 'true');
    await page.getByText('후속 회의를 시작합니다.', { exact: true }).waitFor({ timeout: 10000 });
    console.log('ok - selected resume can start fresh scenario');
  } catch (error) {
    console.error(error);
    console.error('analyzeRequestSnapshot:', analyzeRequestSnapshot);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const runActiveDraftDeleteAfterBackendErrorScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);

  const draft = {
    jobId: 'stale-active-delete-job',
    title: '삭제할 진행 기록',
    date: '2026-05-15T11:00',
    meetingPurpose: '오래된 진행 기록 삭제 확인',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'active',
    createdAt: '2026-05-15T11:00:00.000Z',
    updatedAt: '2026-05-15T11:10:00.000Z',
    stage: 'transcribing',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 25,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);

  appDialogs.on(async dialog => {
    assert.match(dialog.message(), /진행 중이던 분석 기록을 삭제할까요/);
    await dialog.accept();
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 500,
    contentType: 'text/plain',
    body: 'Python interpreter failed to start',
  }));
  await page.route('**/api/analyze/drafts/stale-active-delete-job', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ job_id: 'stale-active-delete-job', deleted: ['jobs/stale-active-delete-job'] }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /이어서 할 분석 1건/ }).click();
    await page.locator('.sidebar-resume-draft-button').filter({ hasText: '삭제할 진행 기록' }).click();
    await page.getByRole('heading', { name: '분석 상태' }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '삭제할 진행 기록 분석 기록 삭제', exact: true }).click();
    await expectLocalStorageJson(page, 'analysisResumeDrafts', []);
    const bodyText = await page.locator('body').innerText();
    assert.doesNotMatch(bodyText, /Python interpreter/);
    console.log('ok - active draft delete after backend error scenario');
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const runLocalOnlyDeleteRetriesPendingCleanupScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  let deleteCalls = 0;

  const draft = {
    jobId: 'pending-cleanup-delete-job',
    title: '나중에 정리할 기록',
    date: '2026-05-15T11:20',
    meetingPurpose: '백엔드 일시 실패 후 정리 재시도 확인',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'cancelled',
    createdAt: '2026-05-15T11:20:00.000Z',
    updatedAt: '2026-05-15T11:25:00.000Z',
    stage: 'cancelled',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 25,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
    window.localStorage.setItem('pendingAnalysisDraftCleanups', '[]');
  }, draft);

  appDialogs.on(async dialog => {
    assert.match(dialog.message(), /이전 분석 진행 기록을 삭제할까요/);
    await dialog.accept();
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: 'pending-cleanup-delete-job',
        status: 'cancelled',
        stage: 'cancelled',
        updated_at: '2026-05-15T11:25:00.000Z',
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: {
          message: 'Transcribing chunk 1/4...',
          progress: 25,
          status: 'cancelled',
        },
      }],
    }),
  }));
  await page.route('**/api/analyze/drafts/**', route => {
    deleteCalls += 1;
    if (deleteCalls === 1) return route.abort('failed');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ job_id: 'pending-cleanup-delete-job', deleted: ['jobs/pending-cleanup-delete-job'] }),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await selectSidebarResumeDraft(page, '나중에 정리할 기록');
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: '나중에 정리할 기록 분석 기록 삭제', exact: true }).click();
    await expectLocalStorageJson(page, 'analysisResumeDrafts', []);
    await page.waitForFunction(() => {
      const pendingRaw = window.localStorage.getItem('pendingAnalysisDraftCleanups');
      return pendingRaw === '[]';
    }, undefined, { timeout: 10000 });
    assert.equal(deleteCalls >= 2, true);
    console.log('ok - local-only delete retries pending cleanup scenario');
  } catch (error) {
    console.error(error);
    console.error('deleteCalls:', deleteCalls);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const runDeleteServerErrorKeepsDraftScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);

  const draft = {
    jobId: 'delete-server-error-job',
    title: '삭제 실패 기록',
    date: '2026-05-15T11:30',
    meetingPurpose: '삭제 실패 시 유지 확인',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'cancelled',
    createdAt: '2026-05-15T11:30:00.000Z',
    updatedAt: '2026-05-15T11:35:00.000Z',
    stage: 'cancelled',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 25,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);

  appDialogs.on(async dialog => {
    assert.match(dialog.message(), /이전 분석 진행 기록을 삭제할까요/);
    await dialog.accept();
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: 'delete-server-error-job',
        status: 'cancelled',
        stage: 'cancelled',
        updated_at: '2026-05-15T11:35:00.000Z',
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: {
          message: 'Transcribing chunk 1/4...',
          progress: 25,
          status: 'cancelled',
        },
      }],
    }),
  }));
  let deleteRouteCalled = false;
  await page.route('**/api/analyze/drafts/**', route => {
    deleteRouteCalled = true;
    return route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ detail: 'delete failed' }),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await selectSidebarResumeDraft(page, '삭제 실패 기록');
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: '삭제 실패 기록 분석 기록 삭제', exact: true }).click();
    await page.getByText('분석 임시 파일을 정리하지 못했습니다.').waitFor({ timeout: 10000 });
    assert.equal(deleteRouteCalled, true);
    await page.waitForFunction(() => {
      const stored = window.localStorage.getItem('analysisResumeDrafts');
      const parsed = JSON.parse(stored ?? '[]');
      return parsed.length === 1 && parsed[0]?.jobId === 'delete-server-error-job';
    }, undefined, { timeout: 10000 });
    console.log('ok - delete server error keeps draft scenario');
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const runActiveDraftNetworkFailureKeepsDraftScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);

  const draft = {
    jobId: 'active-network-delete-job',
    title: '확인 불가 진행 기록',
    date: '2026-05-15T11:45',
    meetingPurpose: '진행 상태 확인 실패 시 삭제 보류',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'active',
    createdAt: '2026-05-15T11:45:00.000Z',
    updatedAt: '2026-05-15T11:50:00.000Z',
    stage: 'transcribing',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 25,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
    window.localStorage.setItem('pendingAnalysisDraftCleanups', '[]');
  }, draft);

  appDialogs.on(async dialog => {
    assert.match(dialog.message(), /진행 중이던 분석 기록을 삭제할까요/);
    await dialog.accept();
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 500,
    contentType: 'text/plain',
    body: 'backend unavailable',
  }));
  await page.route('**/api/analyze/drafts/**', route => route.abort('failed'));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await selectSidebarResumeDraft(page, '확인 불가 진행 기록');
    await page.getByRole('button', { name: '확인 불가 진행 기록 분석 기록 삭제', exact: true }).click();
    await page.waitForFunction(() => {
      const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') ?? '[]');
      const pending = JSON.parse(window.localStorage.getItem('pendingAnalysisDraftCleanups') ?? '[]');
      return drafts.length === 1 && drafts[0]?.jobId === 'active-network-delete-job' && pending.length === 0;
    }, undefined, { timeout: 10000 });
    console.log('ok - active draft network failure keeps draft scenario');
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const runDeleteDoesNotSuppressFileCandidateScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);

  const draft = {
    jobId: 'delete-no-suppress-job',
    title: '삭제만 할 기록',
    date: '2026-05-15T11:55',
    meetingPurpose: '삭제가 후보 숨김으로 이어지지 않는지 확인',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'cancelled',
    createdAt: '2026-05-15T11:55:00.000Z',
    updatedAt: '2026-05-15T11:58:00.000Z',
    stage: 'cancelled',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 25,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
    window.localStorage.setItem('suppressedResumeCandidateKeys', '[]');
  }, draft);

  appDialogs.on(async dialog => {
    assert.match(dialog.message(), /이전 분석 진행 기록을 삭제할까요/);
    await dialog.accept();
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: 'delete-no-suppress-job',
        status: 'cancelled',
        stage: 'cancelled',
        updated_at: '2026-05-15T11:58:00.000Z',
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: {
          message: 'Transcribing chunk 1/4...',
          progress: 25,
          status: 'cancelled',
        },
      }],
    }),
  }));
  await page.route('**/api/analyze/drafts/delete-no-suppress-job', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ job_id: 'delete-no-suppress-job', deleted: ['jobs/delete-no-suppress-job'] }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await selectSidebarResumeDraft(page, '삭제만 할 기록');
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: '삭제만 할 기록 분석 기록 삭제', exact: true }).click();
    await expectLocalStorageJson(page, 'analysisResumeDrafts', []);
    await expectLocalStorageJson(page, 'suppressedResumeCandidateKeys', []);
    console.log('ok - delete does not suppress file candidate scenario');
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const runCancelledDraftImmediateDeleteScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);

  const draft = {
    jobId: 'cancelled-immediate-delete-job',
    title: '방금 중단한 기록',
    date: '2026-05-15T12:00',
    meetingPurpose: '중단 직후 삭제 확인',
    sourceFilename: fixtureUpload.name,
    sourceSize: fixtureUpload.size,
    sourceLastModified: fixtureUpload.lastModified,
    status: 'cancelled',
    createdAt: '2026-05-15T12:00:00.000Z',
    updatedAt: '2026-05-15T12:05:00.000Z',
    stage: 'cancelled',
    lastMessage: 'Transcribing chunk 1/4...',
    lastProgress: 25,
  };

  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);

  appDialogs.on(async dialog => {
    assert.match(dialog.message(), /이전 분석 진행 기록을 삭제할까요/);
    await dialog.accept();
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      drafts: [{
        job_id: 'cancelled-immediate-delete-job',
        status: 'cancelled',
        stage: 'cancelled',
        updated_at: '2026-05-15T12:05:00.000Z',
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: {
          message: 'Transcribing chunk 1/4...',
          progress: 25,
          status: 'cancelled',
        },
      }],
    }),
  }));
  await page.route('**/api/analyze/drafts/cancelled-immediate-delete-job', route => route.fulfill({
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ detail: 'analysis_job_active' }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await selectSidebarResumeDraft(page, '방금 중단한 기록');
    await page.getByRole('button', { name: '방금 중단한 기록 분석 기록 삭제', exact: true }).click();
    await expectLocalStorageJson(page, 'analysisResumeDrafts', []);
    const bodyText = await page.locator('body').innerText();
    assert.doesNotMatch(bodyText, /아직 진행 중인 분석입니다/);
    console.log('ok - cancelled draft immediate delete scenario');
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 4000));
    throw error;
  } finally {
    await context.close();
  }
};

const expectValue = async (page, selector, expected) => {
  await page.waitForFunction(
    ({ selector: nextSelector, expected: nextExpected }) => {
      const element = document.querySelector(nextSelector);
      return (
        element instanceof HTMLInputElement
        || element instanceof HTMLSelectElement
        || element instanceof HTMLTextAreaElement
      ) && element.value === nextExpected;
    },
    { selector, expected },
  );
};

const expectLocalStorageJson = async (page, key, expected) => {
  await page.waitForFunction(
    ({ storageKey, expectedValue }) => {
      const raw = window.localStorage.getItem(storageKey);
      return raw === JSON.stringify(expectedValue);
    },
    { storageKey: key, expectedValue: expected },
  );
};

const selectSidebarResumeDraft = async (page, title) => {
  const toggle = page.getByRole('button', { name: /이어서 할 분석 \d+건/ });
  if (await toggle.getAttribute('aria-expanded') !== 'true') {
    await toggle.click();
  }
  await page.locator('.sidebar-resume-draft-button').filter({ hasText: title }).click();
  await page.getByRole('heading', { name: /이어하기|분석 상태/ }).waitFor({ timeout: 10000 });
};

const createRecoveryDraft = (jobId, title, fixtureUpload, overrides = {}) => ({
  jobId,
  title,
  date: '2026-08-13T09:00',
  participants: '',
  meetingPurpose: '복구 계약 확인',
  sourceFilename: fixtureUpload.name,
  sourceSize: fixtureUpload.size,
  sourceLastModified: fixtureUpload.lastModified,
  status: 'active',
  createdAt: '2026-08-13T09:00:00.000Z',
  updatedAt: '2026-08-13T09:05:00.000Z',
  stage: 'transcribing',
  lastMessage: '음성 인식 중',
  lastProgress: 30,
  resumeEligible: true,
  completedChunkCount: 1,
  ...overrides,
});

const runPendingCancelledCleanupKeepsGlobalLockScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const draft = createRecoveryDraft('pending-cancel-lock-job', '취소 정리 대기', fixtureUpload, {
    status: 'cancelled',
    stage: 'cancelled',
  });
  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
    window.localStorage.setItem('pendingAnalysisDraftCleanups', JSON.stringify([value.jobId]));
    window.localStorage.setItem('pendingCancelledAnalysisCleanups', JSON.stringify([value.jobId]));
  }, draft);
  const page = await context.newPage();
  await installBaseRoutes(page);
  await page.route('**/api/analyze/drafts/pending-cancel-lock-job', route => route.fulfill({
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ detail: 'analysis_job_active' }),
  }));
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [{
      job_id: draft.jobId,
      status: 'active',
      stage: 'transcribing',
      active: true,
      resume_supported: true,
      completed_chunk_count: 1,
      last_progress: { message: '음성 인식 중', progress: 30 },
    }] }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    const createButton = page.getByRole('button', { name: '새 회의록', exact: true });
    await createButton.waitFor({ timeout: 10000 });
    assert.equal(await createButton.isDisabled(), true, 'pending cancellation must keep new analysis locked');
    await page.waitForTimeout(400);
    const stored = await page.evaluate(() => ({
      drafts: JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]'),
      pending: JSON.parse(window.localStorage.getItem('pendingCancelledAnalysisCleanups') || '[]'),
    }));
    assert.equal(stored.drafts.some(item => item.jobId === draft.jobId), true);
    assert.deepEqual(stored.pending, [draft.jobId]);
    console.log('ok - pending cancelled cleanup keeps global lock scenario');
  } finally {
    await context.close();
  }
};

const runCohereDraftCompatibilityRecovery = async (browser, fixtureUpload, full = false) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const model = full ? 'Transcribe 2' : 'Nano';
    const requestField = full ? 'check_full_stt_resume' : 'check_nano_resume';
    const responseField = full ? 'full_stt_resume_compatible' : 'nano_resume_compatible';
    const stale = {
      sttModel: full ? 'cohere-transcribe-2.0' : 'cohere-transcribe-2.0-nano', status: 'unavailable',
      resumeEligible: false, resumeUnavailableReason: 'not-candidate',
    };
    const compatible = createRecoveryDraft('cohere-compatible', `이어갈 ${model}`, fixtureUpload, stale);
    const incompatible = createRecoveryDraft('cohere-incompatible', `설정이 바뀐 ${model}`, fixtureUpload, stale);
    const finished = createRecoveryDraft('cohere-finished', `완료한 ${model}`, fixtureUpload, stale);
    let compatibleSettings = false;
    await context.addInitScript(drafts => {
      window.localStorage.setItem('analysisResumeDrafts', JSON.stringify(drafts));
      window.localStorage.setItem('smart-minutes-default-speech-model', 'faster-whisper-large-v3');
    }, [finished, compatible, incompatible]);
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.origin === new URL(APP_URL).origin && !url.pathname.startsWith('/api/')
        ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    await installBaseRoutes(page);
    await page.route('**/api/models/status', route => route.fulfill({ json: {
      ready: true, nano_stt_ready: true, full_stt_ready: true,
      models: [
        { key: 'stt_faster_whisper', installed: true, required: true },
        { key: 'stt_cohere_nano', installed: true, required: false },
        { key: 'stt_cohere_full', installed: true, required: false },
      ],
    } }));
    await page.route('**/api/analyze/draft-statuses', route => {
      const request = route.request().postDataJSON();
      assert.equal(request[requestField], true);
      assert.ok(request.job_ids.includes(compatible.jobId));
      return route.fulfill({ json: { drafts: [finished, compatible, incompatible]
        .filter(draft => request.job_ids.includes(draft.jobId)).map(draft => ({
        job_id: draft.jobId, status: draft === finished ? 'completed' : 'stopped', resume_supported: draft !== finished,
        completed_chunk_count: 1,
        [responseField]: draft === compatible && compatibleSettings,
        // An affirmative result for the other model must never unlock this draft.
        [full ? 'nano_resume_compatible' : 'full_stt_resume_compatible']: true,
      })) } });
    });
    await page.route(`**/api/analyze/${finished.jobId}/recoverable-result`, route => route.fulfill({ json: {
      job_id: finished.jobId, source_file: fixtureUpload.name, summary: '완료 결과',
      segments: [{ start: '00:00', end: '00:01', speaker: '', text: '완료된 대화록' }],
      outputs: { job_id: finished.jobId },
    } }));
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction((id) => {
      const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]');
      return drafts.some(draft => draft.jobId === id && draft.status === 'completed');
    }, finished.jobId);
    const resumeList = page.getByRole('button', { name: /이어서 할 분석 \d+건/ });
    assert.equal(await resumeList.count(), 0);
    compatibleSettings = true;
    await page.evaluate((eventName) => window.dispatchEvent(new Event(eventName)),
      full ? 'analysis:settings-updated' : 'analysis:model-availability-updated');
    await page.waitForFunction(({ good, bad, done }) => {
      const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]');
      return drafts.some(draft => draft.jobId === good && draft.status === 'stopped' && draft.resumeEligible)
        && drafts.some(draft => draft.jobId === bad && draft.status === 'unavailable' && !draft.resumeEligible)
        && drafts.some(draft => draft.jobId === done && draft.status === 'completed');
    }, { good: compatible.jobId, bad: incompatible.jobId, done: finished.jobId });
    await selectSidebarResumeDraft(page, compatible.title);
    const resumeButton = page.locator('.writer-panel').getByRole('button', { name: '이어하기', exact: true });
    await page.setInputFiles('#meeting-file-input', fixtureUpload.path);
    await resumeButton.waitFor({ state: 'visible' });
    assert.equal(await resumeButton.isEnabled(), true);
    await page.getByRole('group', { name: full ? 'Cohere Transcribe 2' : 'Transcribe 2 Nano', exact: true }).waitFor();
    console.log(`ok - only the ${model} draft with compatible engine settings becomes resumable again`);
  } finally {
    await context.close();
  }
};

const runCompletedJobPreservesSameFileActiveJobScenario = async (browser, fixtureUpload, previousCheckpoint = false) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const completedDraft = createRecoveryDraft('same-file-completed-job', '완료된 분석', fixtureUpload);
  const activeDraft = createRecoveryDraft('same-file-active-job', '계속 진행 중인 분석', fixtureUpload, {
    updatedAt: '2026-08-13T09:06:00.000Z',
    status: 'active',
  });
  await context.addInitScript(values => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify(values));
  }, [completedDraft, activeDraft]);
  const page = await context.newPage();
  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [
      {
        job_id: completedDraft.jobId,
        status: 'completed',
        stage: 'completed',
        resume_supported: false,
        completed_chunk_count: 2,
        last_progress: { message: '완료', progress: 100, transcript_ready: true },
      },
      {
        job_id: activeDraft.jobId,
        status: previousCheckpoint ? 'stopped' : 'active',
        stage: previousCheckpoint ? 'stopped' : 'transcribing',
        active: true,
        resume_supported: true,
        completed_chunk_count: 1,
        last_progress: { message: '음성 인식 중', progress: 40 },
      },
    ] }),
  }));
  await page.route('**/api/analyze/same-file-completed-job/recoverable-result', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      job_id: completedDraft.jobId,
      source_file: fixtureUpload.name,
      summary: '완료 결과',
      segments: [{ start: '00:00', end: '00:01', speaker: '', text: '완료된 대화록' }],
      display_segments: [{ start: '00:00', end: '00:01', speaker: '', text: '완료된 대화록' }],
      outputs: { job_id: completedDraft.jobId },
    }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(({ completedJobId, activeJobId }) => {
      const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]');
      return drafts.find(item => item.jobId === completedJobId)?.status === 'completed'
        && drafts.find(item => item.jobId === activeJobId)?.status === 'active';
    }, { completedJobId: completedDraft.jobId, activeJobId: activeDraft.jobId });
    await page.waitForTimeout(300);
    const statuses = await page.evaluate(() => Object.fromEntries(
      JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]')
        .map(item => [item.jobId, item.status]),
    ));
    assert.equal(statuses[completedDraft.jobId], 'completed');
    assert.equal(statuses[activeDraft.jobId], 'active');
    const activeAfterWriterCompletion = await page.evaluate(async ({ completedDraft, activeJobId }) => {
      const { markAnalysisResumeDraftsForKeyUnavailable, getAnalysisResumeDraft } = await import('/src/analysisResumeDrafts.ts');
      markAnalysisResumeDraftsForKeyUnavailable(completedDraft, 'completed', { exceptJobId: completedDraft.jobId });
      return getAnalysisResumeDraft(activeJobId)?.status;
    }, { completedDraft, activeJobId: activeDraft.jobId });
    assert.equal(activeAfterWriterCompletion, 'active', 'foreground completion also preserves another active analysis');
    assert.equal(await page.getByRole('button', { name: '새 회의록', exact: true }).isDisabled(), true);
    console.log('ok - completed job preserves same-file active job scenario');
  } finally {
    await context.close();
  }
};

const runStaleRecoveryResponseScenario = async (browser, fixture, delayedResponse) => {
  const context = await browser.newContext();
  const draft = createRecoveryDraft('cross-tab-restarted-job', '이전 분석', fixture, {
    status: 'stopped', stage: 'stopped', resumeEligible: true, completedChunkCount: 1,
  });
  const currentDraft = {
    ...draft, title: '다른 탭에서 시작한 분석', status: 'active', stage: 'transcribing',
    updatedAt: '2026-12-04T00:00:00.000Z',
  };
  const page = await context.newPage();
  const otherTab = await context.newPage();
  let releaseResponse;
  const heldResponse = new Promise(resolve => { releaseResponse = resolve; });
  let replyIsOld = true;
  let resultRequests = 0;
  const resultDelayed = delayedResponse === 'result';
  const delayedUrl = resultDelayed ? '**/api/analyze/*/recoverable-result' : '**/api/analyze/draft-statuses';
  await page.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);
  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', async route => {
    const old = replyIsOld;
    if (old && !resultDelayed) await heldResponse;
    return route.fulfill({ status: 200, json: { drafts: [{
      job_id: draft.jobId,
      status: old ? (resultDelayed ? 'stopped' : delayedResponse) : 'active',
      stage: old ? 'stopped' : 'transcribing',
      resume_supported: true,
      completed_chunk_count: 1,
      last_progress: { progress: 40, transcript_ready: old && resultDelayed },
    }] } });
  });
  await page.route('**/api/analyze/*/recoverable-result', async route => {
    resultRequests += 1;
    await heldResponse;
    return route.fulfill({ status: 200, json: {
      job_id: draft.jobId,
      source_file: fixture.name,
      partial: true,
      segments: [{ start: '00:00', end: '00:01', speaker: '', text: '이전 분석의 대화록' }],
    } });
  });
  const fixtureUrl = new URL('/__resume-test-writer', APP_URL).toString();
  await otherTab.route(fixtureUrl, route => route.fulfill({ contentType: 'text/html', body: '<title>Second tab</title>' }));

  try {
    await otherTab.goto(fixtureUrl);
    const request = page.waitForRequest(delayedUrl);
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await request;
    await otherTab.evaluate(async ({ value, seedMeeting }) => {
      const { upsertAnalysisResumeDraft } = await import('/src/analysisResumeDrafts.ts');
      upsertAnalysisResumeDraft(value);
      if (seedMeeting) {
        const { addMeeting } = await import('/src/meetingRepository.ts');
        await addMeeting({ id: value.jobId, jobId: value.jobId, title: value.title, date: value.date, participants: '',
          summary: '', segments: [], analysisStatus: 'diarization_in_progress' });
      }
    }, { value: currentDraft, seedMeeting: delayedResponse === 'cancelled' });
    replyIsOld = false;
    releaseResponse();
    const actual = await page.evaluate(async jobId => {
      const { getAnalysisResumeSnapshot } = await import('/src/analysisResumeState.ts');
      const { getAnalysisResumeDraft } = await import('/src/analysisResumeDrafts.ts');
      const { getMeetingById } = await import('/src/meetingRepository.ts');
      const until = Date.now() + 10_000;
      while (getAnalysisResumeSnapshot().syncStatus !== 'ready' && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const latest = getAnalysisResumeDraft(jobId);
      return { sync: getAnalysisResumeSnapshot().syncStatus, status: latest?.status, title: latest?.title,
        meeting: Boolean(await getMeetingById(jobId)) };
    }, draft.jobId);
    assert.deepEqual(actual, { sync: 'ready', status: 'active', title: currentDraft.title, meeting: delayedResponse === 'cancelled' });
    assert.equal(resultRequests, resultDelayed ? 1 : 0);
    console.log(`ok - stale ${delayedResponse} response cannot undo an analysis restarted in another tab`);
  } finally {
    releaseResponse();
    await context.close();
  }
};

const runCompletedImportFailureIsBoundedScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const draft = createRecoveryDraft('completed-import-failure-job', '결과 가져오기 실패', fixtureUpload, {
    status: 'stopped',
    stage: 'stopped',
  });
  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
    const originalSetItem = Storage.prototype.setItem;
    let recoveringResultWriteFailed = false;
    Storage.prototype.setItem = function setItem(key, nextValue) {
      if (
        key === 'analysisResumeDrafts'
        && !recoveringResultWriteFailed
        && String(nextValue).includes('recovering-result')
      ) {
        recoveringResultWriteFailed = true;
        throw new DOMException('simulated recovering-result write failure', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, nextValue);
    };
    window.__recoveringResultWriteFailed = () => recoveringResultWriteFailed;
  }, draft);
  const page = await context.newPage();
  let recoverableRequestCount = 0;
  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [{
      job_id: draft.jobId,
      status: 'completed',
      stage: 'completed',
      resume_supported: false,
      completed_chunk_count: 2,
      last_progress: { message: '완료', progress: 100, transcript_ready: true },
    }] }),
  }));
  await page.route('**/api/analyze/completed-import-failure-job/recoverable-result', route => {
    recoverableRequestCount += 1;
    if (recoverableRequestCount > 2) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          job_id: draft.jobId,
          source_file: fixtureUpload.name,
          summary: '재시도 후 가져온 완료 결과',
          segments: [{ start: '00:00', end: '00:01', speaker: '', text: '복구된 대화록' }],
          display_segments: [{ start: '00:00', end: '00:01', speaker: '', text: '복구된 대화록' }],
          outputs: { job_id: draft.jobId },
        }),
      });
    }
    return route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'temporary failure' }),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(jobId => {
      const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]');
      return drafts.find(item => item.jobId === jobId)?.errorMessage?.includes('가져오지 못했습니다');
    }, draft.jobId);
    await page.waitForTimeout(800);
    assert.ok(recoverableRequestCount <= 2, `completed import retry must be bounded, got ${recoverableRequestCount}`);
    assert.equal(await page.evaluate(() => window.__recoveringResultWriteFailed()), true);
    const pendingDraft = await page.evaluate(jobId => JSON.parse(
      window.localStorage.getItem('analysisResumeDrafts') || '[]',
    ).find(item => item.jobId === jobId), draft.jobId);
    assert.equal(pendingDraft.stage, 'recovering-result');
    assert.equal(pendingDraft.resumeEligible, false);
    const recoveryButton = page.locator('.sidebar-resume-draft-button').filter({ hasText: draft.title });
    if (await recoveryButton.count()) {
      assert.equal(await recoveryButton.isDisabled(), true);
    }
    await page.waitForFunction(jobId => {
      const drafts = JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]');
      return drafts.find(item => item.jobId === jobId)?.status === 'completed';
    }, draft.jobId, { timeout: 15000 });
    assert.equal(recoverableRequestCount, 3);
    console.log('ok - completed import failure is bounded scenario');
  } finally {
    await context.close();
  }
};

const runCleanupLocalRemovalFailureRetriesScenario = async (browser, fixtureUpload) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const draft = createRecoveryDraft('cleanup-local-removal-retry-job', '로컬 정리 재시도', fixtureUpload, {
    status: 'cancelled',
    stage: 'cancelled',
  });
  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
    window.localStorage.setItem('pendingAnalysisDraftCleanups', JSON.stringify([value.jobId]));
    window.localStorage.setItem('pendingCancelledAnalysisCleanups', JSON.stringify([value.jobId]));
    const originalSetItem = Storage.prototype.setItem;
    window.__allowCleanupStorageWrites = false;
    Storage.prototype.setItem = function setItem(key, nextValue) {
      if (
        !window.__allowCleanupStorageWrites
        && key === 'analysisResumeDrafts'
        && nextValue === '[]'
      ) {
        throw new DOMException('simulated quota failure', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, nextValue);
    };
  }, draft);
  const page = await context.newPage();
  let deleteRequestCount = 0;
  await installBaseRoutes(page);
  await page.route('**/api/analyze/drafts/cleanup-local-removal-retry-job', route => {
    deleteRequestCount += 1;
    return route.fulfill({
      status: deleteRequestCount === 1 ? 200 : 404,
      contentType: 'application/json',
      body: JSON.stringify({ job_id: draft.jobId }),
    });
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__allowCleanupStorageWrites === false);
    await page.waitForTimeout(300);
    const retained = await page.evaluate(() => ({
      drafts: JSON.parse(window.localStorage.getItem('analysisResumeDrafts') || '[]'),
      pending: JSON.parse(window.localStorage.getItem('pendingCancelledAnalysisCleanups') || '[]'),
    }));
    assert.equal(retained.drafts.some(item => item.jobId === draft.jobId), true);
    assert.deepEqual(retained.pending, [draft.jobId]);
    assert.equal(await page.getByRole('button', { name: '새 회의록', exact: true }).isDisabled(), true);

    await page.evaluate(() => {
      window.__allowCleanupStorageWrites = true;
      window.dispatchEvent(new Event('analysis-recovery:sync-requested'));
    });
    await page.waitForFunction(() => (
      window.localStorage.getItem('analysisResumeDrafts') === '[]'
      && window.localStorage.getItem('pendingCancelledAnalysisCleanups') === '[]'
    ));
    assert.ok(deleteRequestCount >= 1 && deleteRequestCount <= 2);
    assert.equal(await page.getByRole('button', { name: '새 회의록', exact: true }).isDisabled(), false);
    console.log('ok - cleanup local removal failure retries scenario');
  } finally {
    await context.close();
  }
};

const expectNoText = async (page, text) => {
  await page.waitForFunction(nextText => !document.body?.innerText.includes(nextText), text);
};

const runConcurrentRecordEditScenario = async (browser, operation) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await installBaseRoutes(page);
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    const saved = await page.evaluate(async operation => {
      const { deleteMeetingRecordForJob, upsertMeetingRecord } = await import('/src/analysisMeetingPersistence.ts');
      const { addMeeting, getMeetingById } = await import('/src/meetingRepository.ts');
      const original = {
        id: operation === 'cancel' ? 'same-analysis-job' : 'record-edited-during-recovery',
        jobId: 'same-analysis-job',
        title: '기존 회의',
        date: '2026-05-13 09:30',
        participants: '',
        summary: '복구 전 요약',
        segments: [{ start: '00:00', end: '00:02', speaker: 'SPEAKER_00', text: '처음 기록한 대화록' }],
        speakerLabels: { SPEAKER_00: '이전 참석자 이름' },
        analysisStatus: 'diarization_in_progress',
      };
      await addMeeting(original);

      // Queue a browser edit immediately ahead of the operation's write transaction.
      const startTransaction = IDBDatabase.prototype.transaction;
      let editQueued = false;
      IDBDatabase.prototype.transaction = function (stores, mode, options) {
        if (!editQueued && mode === 'readwrite') {
          editQueued = true;
          const store = startTransaction.call(this, 'meetings', 'readwrite').objectStore('meetings');
          const request = store.get(original.id);
          request.onsuccess = () => store.put({
            ...request.result,
            speakerLabels: {},
            editedDisplaySegments: [{ ...original.segments[0], text: '동시에 고친 대화록' }],
            transcriptEditMeta: { edited: true, editedAt: new Date().toISOString() },
          });
        }
        return startTransaction.call(this, stores, mode, options);
      };
      try {
        if (operation === 'cancel') {
          await deleteMeetingRecordForJob(original.jobId);
        } else {
          await upsertMeetingRecord({
            ...original,
            id: original.jobId,
            summary: '복구된 최종 요약',
            speakerLabels: {},
            analysisStatus: 'completed',
          });
        }
      } finally {
        IDBDatabase.prototype.transaction = startTransaction;
      }
      return getMeetingById(original.id);
    }, operation);
    assert.ok(saved, 'An edit committed before the write must keep the meeting.');
    assert.equal(saved.analysisStatus, operation === 'cancel' ? 'diarization_stopped' : 'completed');
    assert.equal(saved.summary, operation === 'cancel' ? '복구 전 요약' : '복구된 최종 요약');
    assert.deepEqual(saved.speakerLabels, {}, 'The operation must preserve an explicit label clear committed before its write.');
    assert.equal(saved.editedDisplaySegments[0].text, '동시에 고친 대화록');
    console.log(`ok - a concurrent browser edit survives ${operation}`);
  } finally {
    await context.close();
  }
};

const run = async () => {
  const requestedScenarios = new Set(process.argv.slice(2).filter(argument => argument !== '--'));
  const scenarios = [
    ['writer-layout', runWriterLayoutScenario],
    ['latest-diarization-setting', runLatestDiarizationSettingScenario],
    ['partial-record-failure', runPartialRecordFailureScenario],
    ['cancelled-recovery-import-race', runCancelledRecoveryImportRaceScenario],
    ['completed-meeting-rejects-stale-partial', runCompletedMeetingRejectsStalePartialScenario],
    ['legacy-saved-meeting-rejects-stale-partial', runLegacySavedMeetingRejectsStalePartialScenario],
    ['stopped-meeting-keeps-generated-sections', runStoppedMeetingKeepsGeneratedSectionsScenario],
    ['failed-meeting-keeps-generated-sections', runFailedMeetingKeepsGeneratedSectionsScenario],
    ['resume-moves-settled-meeting-to-in-progress', runResumeMovesSettledMeetingToInProgressScenario],
    ['completed-result-clears-outdated-summary', runCompletedResultClearsOutdatedSummaryScenario],
    ['edited-transcript-skips-outdated-note', runEditedTranscriptSkipsOutdatedNoteScenario],
    ['resume-cancel-keeps-user-result', runResumeCancelKeepsUserResultScenario],
    ['resume-draft', runResumeDraftScenario],
    ['resume-claim-conflict', (browser, fixtureUpload) => runResumeDraftScenario(browser, fixtureUpload, true)],
    ['active-draft-backend-sync', runActiveDraftBackendSyncScenario],
    ['concurrent-record-edit', browser => runConcurrentRecordEditScenario(browser, 'recovery')],
    ['concurrent-cancellation-edit', browser => runConcurrentRecordEditScenario(browser, 'cancel')],
    ['remote-terminal-transcript-recovery', runRemoteTerminalTranscriptRecoveryScenario],
    ['invalid-resume-draft', runInvalidResumeDraftScenario],
    ['suppressed-resume-candidate', runSuppressedResumeCandidateScenario],
    ['suppressed-active-candidate-blocks-fresh-start', runSuppressedActiveCandidateBlocksFreshStartScenario],
    ['duplicate-source-admission-preserves-drafts', (browser, fixture) => (
      runSuppressedActiveCandidateBlocksFreshStartScenario(browser, fixture, true)
    )],
    ['selected-resume-fresh-start', runSelectedResumeFreshStartScenario],
    ['unsupported-nano-resume', (browser, fixture) => runSelectedResumeFreshStartScenario(browser, fixture, 'unsupported')],
    ['missing-nano-resume', (browser, fixture) => runSelectedResumeFreshStartScenario(browser, fixture, 'missing')],
    ['active-draft-delete-after-backend-error', runActiveDraftDeleteAfterBackendErrorScenario],
    ['local-only-delete-retries-pending-cleanup', runLocalOnlyDeleteRetriesPendingCleanupScenario],
    ['delete-server-error-keeps-draft', runDeleteServerErrorKeepsDraftScenario],
    ['active-draft-network-failure-keeps-draft', runActiveDraftNetworkFailureKeepsDraftScenario],
    ['delete-does-not-suppress-file-candidate', runDeleteDoesNotSuppressFileCandidateScenario],
    ['cancelled-draft-immediate-delete', runCancelledDraftImmediateDeleteScenario],
    ['pending-cancelled-cleanup-keeps-global-lock', runPendingCancelledCleanupKeepsGlobalLockScenario],
    ['completed-job-preserves-same-file-active-job', runCompletedJobPreservesSameFileActiveJobScenario],
    ['nano-draft-compatibility-recovery', runCohereDraftCompatibilityRecovery],
    ['full-stt-draft-compatibility-recovery', (browser, fixture) => runCohereDraftCompatibilityRecovery(browser, fixture, true)],
    ['active-resume-preserves-previous-checkpoint', (browser, fixture) => runCompletedJobPreservesSameFileActiveJobScenario(browser, fixture, true)],
    ['stale-missing-after-restart', (browser, fixture) => runStaleRecoveryResponseScenario(browser, fixture, 'missing')],
    ['stale-cancel-after-restart', (browser, fixture) => runStaleRecoveryResponseScenario(browser, fixture, 'cancelled')],
    ['stale-result-after-restart', (browser, fixture) => runStaleRecoveryResponseScenario(browser, fixture, 'result')],
    ['completed-import-failure-is-bounded', runCompletedImportFailureIsBoundedScenario],
    ['cleanup-local-removal-failure-retries', runCleanupLocalRemovalFailureRetriesScenario],
  ];
  const selectedScenarios = requestedScenarios.size === 0
    ? scenarios
    : scenarios.filter(([name]) => requestedScenarios.has(name));
  if (selectedScenarios.length !== (requestedScenarios.size || scenarios.length)) {
    const knownScenarios = scenarios.map(([name]) => name).join(', ');
    throw new Error(`Unknown scenario filter. Available scenarios: ${knownScenarios}`);
  }

  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  const fixtureUpload = await createFixtureFile();

  try {
    for (const [, scenario] of selectedScenarios) {
      await scenario(browser, fixtureUpload);
    }
  } finally {
    await browser.close();
    await stopServer(server);
    server?.stdout?.destroy();
    server?.stderr?.destroy();
  }
};

run().catch(error => {
  console.error(error);
  process.exit(1);
});
