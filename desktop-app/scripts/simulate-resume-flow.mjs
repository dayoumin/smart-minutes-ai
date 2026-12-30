import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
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
const shouldStartServer = !process.env.APP_URL;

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

  child.stdout.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stdout.write(data);
  });
  child.stderr.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stderr.write(data);
  });

  await waitForApp(APP_URL);
  return child;
};

const installBaseRoutes = async (page) => {
  await page.route('**/api/settings', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ diarization: { generate_during_analysis: true }, privacy: { preserve_extracted_audio: true } }),
  }));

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
    body: JSON.stringify({ ok: true, level: 'ok', message: '' }),
  }));

};

const createFixtureFile = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'smart-minutes-resume-'));
  const filePath = join(dir, 'resume-target.mp4');
  await writeFile(filePath, Buffer.from('resume-file-content'));
  return filePath;
};

const runResumeReuseScenario = async (browser, fixturePath) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const appDialogs = await installAppDialogs(page);
  const requests = [];
  let analyzeRequestSnapshot = null;

  page.on('request', request => {
    if (request.url().includes('/api/')) {
      requests.push(`${request.method()} ${request.url()}`);
    }
  });

  await installBaseRoutes(page);
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      recommended_job_id: 'resume-job-001',
      candidates: [
        {
          job_id: 'resume-job-001',
          stage: 'transcribing',
          updated_at: '2026-05-13T10:10:00',
          resume_supported: true,
          active: false,
          chunk_count: 4,
          completed_chunk_count: 2,
          last_progress: {
            message: 'Transcribing chunk 2/4...',
            progress: 47,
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
        'data: {"type":"result","progress":100,"status":"completed","summary":"resume summary","segments":[],"meeting":{"source_file":"resume-target.mp4","job_id":"resume-job-001"},"outputs":{"job_id":"resume-job-001","json":"/api/outputs/resume-job-001/json","txt":"/api/outputs/resume-job-001/txt","md":null,"docx":null,"hwpx":null},"resume":{"requested":true,"mode":"reused_stt","message":"이전 음성 인식 진행분을 재사용했습니다.","reused_chunk_count":2}}',
        '',
        'event: done',
        'data: [DONE]',
        '',
      ].join('\n'),
    });
  });

  appDialogs.once(async dialog => {
    assert.match(dialog.message(), /같은 파일로 이어서 할 분석이 있습니다/);
    assert.equal(dialog.type(), 'choice');
    await dialog.accept();
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('회의 제목', { exact: true }).fill('resume reuse scenario');
    await page.getByLabel('회의 목적', { exact: true }).fill('중단된 분석 재개 동작을 확인');
    await page.setInputFiles('#meeting-file-input', fixturePath);
    await page.getByRole('button', { name: '분석 시작' }).click();
    await completedAnalysis(page).waitFor({ timeout: 10000 });
    await page.getByRole('heading', { name: 'resume reuse scenario', exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).count(), 0, 'completion should replace the input form');
    assert.equal(await page.locator('.resume-drafts-panel').count(), 0, 'resume draft lists belong only in the sidebar');
    const reuseNote = page.getByLabel('분석 상태', { exact: true })
      .getByText('이전 음성 인식 진행분 2개 구간을 재사용했습니다.', { exact: true });
    await reuseNote.waitFor({ timeout: 10000 });
    assert.match(analyzeRequestSnapshot ?? '', /name="job_id"\r\n\r\nresume-job-001/);
    assert.match(analyzeRequestSnapshot ?? '', /name="resume_requested"\r\n\r\ntrue/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.sidebar-record-row').getByRole('button', { name: 'resume reuse scenario', exact: true }).click();
    await completedAnalysis(page).waitFor({ timeout: 10000 });
    await reuseNote.waitFor({ timeout: 10000 });
    console.log('ok - resume reuse flow simulation');
  } catch (error) {
    console.error(error);
    console.error('requests:', requests);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 3000));
    throw error;
  } finally {
    await page.close();
  }
};

const runResumeFallbackScenario = async (browser, fixturePath) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const appDialogs = await installAppDialogs(page);
  let analyzeRequestSnapshot = null;

  await installBaseRoutes(page);
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      recommended_job_id: 'resume-job-002',
      candidates: [
        {
          job_id: 'resume-job-002',
          stage: 'transcribing',
          updated_at: '2026-05-13T10:20:00',
          resume_supported: true,
          active: false,
          chunk_count: 3,
          completed_chunk_count: 1,
          last_progress: {
            message: 'Transcribing chunk 1/3...',
            progress: 30,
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
        'data: {"type":"progress","progress":5,"message":"이전 분석 기록과 일치하지 않아 처음부터 다시 분석합니다.","status":"processing"}',
        '',
        'event: result',
        'data: {"type":"result","progress":100,"status":"completed","summary":"fallback summary","segments":[],"meeting":{"source_file":"resume-target.mp4","job_id":"resume-job-002"},"outputs":{"job_id":"resume-job-002","json":"/api/outputs/resume-job-002/json","txt":"/api/outputs/resume-job-002/txt","md":null,"docx":null,"hwpx":null},"resume":{"requested":true,"mode":"fallback_fresh_start","message":"이전 분석 기록과 일치하지 않아 처음부터 다시 분석합니다.","fallback_reason":"fingerprint_mismatch","reused_chunk_count":0}}',
        '',
        'event: done',
        'data: [DONE]',
        '',
      ].join('\n'),
    });
  });

  appDialogs.once(async dialog => {
    await dialog.accept();
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('회의 제목', { exact: true }).fill('resume fallback scenario');
    await page.getByLabel('회의 목적', { exact: true }).fill('fingerprint 불일치 시 재분석 동작을 확인');
    await page.setInputFiles('#meeting-file-input', fixturePath);
    await page.getByRole('button', { name: '분석 시작' }).click();
    await completedAnalysis(page).waitFor({ timeout: 10000 });
    await page.getByRole('heading', { name: 'resume fallback scenario', exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).count(), 0, 'completion should replace the input form');
    assert.equal(await page.locator('.resume-drafts-panel').count(), 0, 'resume draft lists belong only in the sidebar');
    await page.getByText('이전 분석 기록과 일치하지 않아 이번 분석은 처음부터 다시 진행했습니다.').waitFor({ timeout: 10000 });
    assert.match(analyzeRequestSnapshot ?? '', /name="resume_requested"\r\n\r\ntrue/);
    console.log('ok - resume fallback flow simulation');
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 3000));
    throw error;
  } finally {
    await page.close();
  }
};

// A job started with STT hints before 2026-12-07 (key terms moved to 기록 정리) is still offered for resume and
// resumes with the hints this browser kept in its draft; the form has no terms, so an empty list never matches it.
const runDraftHotwordResumeScenario = async (browser, fixturePath) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const appDialogs = await installAppDialogs(page);
  let analyzeRequestSnapshot = null;
  let candidatesRequest = null;
  await page.addInitScript(() => {
    if (window.localStorage.getItem('analysisResumeDrafts')) return;
    const now = new Date().toISOString();
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([{
      jobId: 'resume-job-hot', title: 'hotword draft', date: '2026-12-01T10:00', participants: '', meetingPurpose: '용어 힌트 이어하기',
      termGlossaries: [{ id: 'meeting-key-terms', name: '주요 용어', category: '회의', entries: [{ id: 'key-term-1', canonical: '수산과학원', use: 'summary', active: true }] }],
      sttHotwords: ['수산과학원'], sourceFilename: 'resume-target.mp4', sourceSize: 19, sourceLastModified: 1,
      status: 'stopped', createdAt: now, updatedAt: now, resumeEligible: true, completedChunkCount: 2,
    }]));
  });
  await installBaseRoutes(page);
  await page.route('**/api/models/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ready: true,
      stt_hotwords_supported: true,
      models: [{ key: 'stt_faster_whisper', label: '음성 인식 기본 모델', installed: true, required: true }],
    }),
  }));
  await page.route('**/api/analyze/resume-candidates', route => {
    candidatesRequest = route.request().postDataJSON();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        recommended_job_id: null,
        candidates: [{
          job_id: 'resume-job-hot', stage: 'transcribing', updated_at: '2026-12-01T10:10:00', resume_supported: true,
          active: false, chunk_count: 4, completed_chunk_count: 2, stt_hotwords_match: false,
          last_progress: { message: 'Transcribing chunk 2/4...', progress: 47, status: 'processing' },
        }],
      }),
    });
  });
  await page.route('**/api/analyze', async route => {
    analyzeRequestSnapshot = (await route.request().postDataBuffer()).toString('utf-8');
    return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: 'fixture stops here' }) });
  });
  appDialogs.once(async dialog => {
    assert.match(dialog.message(), /같은 파일로 이어서 할 분석이 있습니다/);
    await dialog.accept();
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('회의 제목', { exact: true }).fill('hotword resume scenario');
    await page.getByLabel('회의 목적', { exact: true }).fill('용어 힌트로 시작한 분석 이어하기');
    await page.setInputFiles('#meeting-file-input', fixturePath);
    await page.getByRole('button', { name: '분석 시작' }).click();
    for (let attempt = 0; attempt < 200 && !analyzeRequestSnapshot; attempt += 1) await page.waitForTimeout(50);
    assert.deepEqual(candidatesRequest?.stt_hotwords, [], 'a new analysis asks with no hints');
    assert.match(analyzeRequestSnapshot ?? '', /name="job_id"\r\n\r\nresume-job-hot/);
    assert.match(analyzeRequestSnapshot ?? '', /name="resume_requested"\r\n\r\ntrue/);
    assert.match(analyzeRequestSnapshot ?? '', /name="stt_hotwords"\r\n\r\n\["수산과학원"\]/, 'the resumed job keeps its own hints');
    console.log('ok - a job started with STT hints resumes with the hints kept in its draft');
  } catch (error) {
    console.error(error);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 3000));
    throw error;
  } finally {
    await page.close();
  }
};

const runStartFreshScenario = async (browser, fixturePath, incompatible = false) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await installBaseRoutes(page);
    await page.route('**/api/analyze/resume-candidates', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      recommended_job_id: 'resume-job-001',
      candidates: [{ job_id: 'resume-job-001', stage: 'transcribing', updated_at: '2026-05-13T10:10:00', resume_supported: true, active: false, chunk_count: 4, completed_chunk_count: 2,
        ...(incompatible ? { stt_hotwords_match: false } : {}) }],
    }) }));
    const sent = [];
    await page.route('**/api/analyze', route => {
      sent.push(route.request().postDataBuffer().toString('utf-8'));
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: error\ndata: {"type":"error","message":"검사용 중단"}\n\n' });
    });
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('회의 제목', { exact: true }).fill('처음부터 분석할 회의');
    await page.getByLabel('회의 목적', { exact: true }).fill('이어서 하지 않고 새로 분석');
    await page.setInputFiles('#meeting-file-input', fixturePath);
    const start = page.getByRole('button', { name: '분석 시작', exact: true });
    const startLabel = incompatible ? '새로 분석' : '처음부터 분석';
    const choice = page.getByRole('alertdialog', { name: incompatible ? '처음부터 다시 분석할까요?' : '같은 파일로 이어서 할 분석이 있습니다' });
    const preparation = page.getByText('분석 환경을 확인하고 있습니다.', { exact: true });
    const waitForCancellation = async () => {
      await choice.waitFor({ state: 'hidden' });
      await preparation.waitFor({ state: 'hidden', timeout: 5000 });
      await start.waitFor();
      assert.equal(sent.length, 0, 'cancel does not start analysis');
    };
    // Closing the dialog and returning to the form can render separately.
    await start.click();
    await choice.getByRole('button', { name: startLabel, exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await waitForCancellation();
    await start.click();
    await choice.getByRole('button', { name: '취소', exact: true }).click();
    await waitForCancellation();
    await start.click();
    await choice.getByRole('button', { name: startLabel, exact: true }).click();
    const retry = page.getByRole('button', { name: '다시 시도', exact: true });
    await retry.waitFor();
    assert.equal(sent.length, 1, 'fresh analysis submits once through the end of its first attempt');
    assert.doesNotMatch(sent[0], /resume-job-001/, 'a fresh analysis does not touch the earlier one');
    assert.doesNotMatch(sent[0], /name="resume_requested"\r\n\r\ntrue/);
    console.log('ok - 처음부터 분석 starts a new analysis');
    if (incompatible) return;

    // The engine drops the connection: 다시 확인 finds it running and returns to the form with its contents.
    await page.route('**/api/analyze', route => route.abort());
    await retry.click();
    const dropped = page.getByRole('button', { name: '다시 확인', exact: true });
    const fresh = page.getByRole('button', { name: '처음부터 분석', exact: true });
    await dropped.or(fresh).waitFor();
    if (await fresh.isVisible()) await fresh.click();
    await dropped.click();
    await page.getByRole('button', { name: '분석 시작', exact: true }).waitFor();
    assert.equal(await page.getByLabel('회의 제목', { exact: true }).inputValue(), '처음부터 분석할 회의');
    console.log('ok - 다시 확인 returns to the form after the engine stopped answering');
  } finally {
    await page.close();
  }
};

const run = async () => {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  const fixturePath = await createFixtureFile();

  try {
    await runResumeReuseScenario(browser, fixturePath);
    await runResumeFallbackScenario(browser, fixturePath);
    await runDraftHotwordResumeScenario(browser, fixturePath);
    await runStartFreshScenario(browser, fixturePath);
    await runStartFreshScenario(browser, fixturePath, true);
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
