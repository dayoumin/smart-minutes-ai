import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { BRAND_NAME } from '../src/brand.ts';

let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/?view=minutes';
const shouldStartServer = !process.env.APP_URL;
const meetingId = 'codex-edit-guard-simulation';
const jobId = 'codex-edit-guard-job';
const staleSummaryMessage = '대화록이 바뀌어 이번 정리는 저장하지 않았습니다. 다시 정리해 주세요.';
const guardMessage = '저장되지 않은 변경이 있습니다. 정리 실행 전에 변경 내용을 저장하거나 취소해 주세요.';
const downloadGuardMessage = '저장되지 않은 변경이 있습니다. 파일 저장 전에 변경 내용을 저장하거나 취소해 주세요.';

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

const seedMeeting = async (page) => {
  await page.evaluate(async ({ meetingId, jobId }) => {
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
      jobId,
      date: '2026-05-07 23:55',
      title: '수정본 가드 시뮬레이션',
      summary: '기본 요약입니다.',
      participants: '화자1',
      sourceFile: 'simulation.mp4',
      topics: [],
      topicSections: [],
      speakerContextSummaries: [],
      generationStatus: { summary: 'completed', topicSections: 'not_started', speakerContextSummaries: 'not_started' },
      segments: [
        {
          start: '00:00:01',
          end: '00:00:08',
          speaker: '화자1',
          text: '처음 생성된 대화록입니다.',
        },
      ],
      actions: [],
      decisions: [],
      needsCheck: [],
      speakerLabels: {},
    };

    await new Promise((resolve, reject) => {
      const tx = db.transaction('meetings', 'readwrite');
      const meetings = tx.objectStore('meetings');
      meetings.put(meeting);
      meetings.put({
        ...meeting,
        id: meetingId + '-first',
        jobId: jobId + '-first',
        title: '첫 요약 시뮬레이션',
        summary: '',
        generationStatus: { ...meeting.generationStatus, summary: 'not_started' },
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { meetingId, jobId });
};

const installRoutes = async (page, apiCalls, editingTab) => {
  await page.route('**/api/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));

  await page.route('**/api/dev/asr-benchmarks**', route => route.fulfill({
    status: 404,
    contentType: 'application/json',
    body: JSON.stringify({ detail: 'benchmark fixtures disabled for this simulation' }),
  }));

  await page.route(`**/api/outputs/${jobId}/sync-record`, async route => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        outputs: body.outputFiles ?? {},
        export_error: null,
      }),
    });
  });

  await page.route(`**/api/outputs/${jobId}*/generate-summary`, async route => {
    const first = route.request().url().includes(jobId + '-first/');
    const id = first ? meetingId + '-first' : meetingId;
    await editingTab.evaluate(async key => {
      const { getMeetingById, updateMeeting } = await import('/src/meetingRepository.ts');
      const record = await getMeetingById(key);
      await updateMeeting({
        ...record,
        editedDisplaySegments: [{ ...record.segments[0], text: '다른 탭에서 저장한 최신 대화록입니다.' }],
      });
    }, id);
    return route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ detail: first ? staleSummaryMessage : 'summary_input_changed' }),
    });
  });

  await page.route('**/api/export-record/**', route => {
    apiCalls.push(`UNEXPECTED_EXPORT ${route.request().url()}`);
    return route.fulfill({
      status: 500,
      contentType: 'text/plain; charset=utf-8',
      body: 'download should have been blocked',
    });
  });
};

const run = async () => {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const apiCalls = [];
  page.on('request', request => {
    if (request.url().includes('/api/')) {
      apiCalls.push(`${request.method()} ${request.url()}`);
    }
  });

  try {
    const editingTab = await context.newPage();
    // Same Vite origin and IndexedDB, without a second running app.
    await editingTab.goto(new URL('/@vite/client', APP_URL).href);
    await installRoutes(page, apiCalls, editingTab);
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await seedMeeting(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('수정본 가드 시뮬레이션').first().click();

    assert.equal(await page.title(), BRAND_NAME);
    const detailTabs = page.getByRole('tablist', { name: '회의록 상세' });
    const transcriptTab = detailTabs.getByRole('tab', { name: '대화록', exact: true });
    const organizedTab = detailTabs.getByRole('tab', { name: '기록 정리', exact: true });
    const reportTab = detailTabs.getByRole('tab', { name: '보고서', exact: true });
    await transcriptTab.focus();
    await transcriptTab.press('ArrowRight');
    assert.equal(await organizedTab.getAttribute('aria-selected'), 'true');
    assert.equal(await organizedTab.evaluate(element => element === document.activeElement), true);
    await organizedTab.press('End');
    assert.equal(await reportTab.getAttribute('aria-selected'), 'true');
    const reportPanelId = await reportTab.getAttribute('aria-controls');
    assert.ok(reportPanelId);
    assert.equal(await page.locator(`#${reportPanelId}`).getAttribute('aria-labelledby'), await reportTab.getAttribute('id'));
    await reportTab.press('Home');
    assert.equal(await transcriptTab.getAttribute('aria-selected'), 'true');
    assert.equal(await detailTabs.locator('[role="tab"][tabindex="0"]').count(), 1);

    await page.locator('.tab-list').getByRole('tab', { name: '대화록' }).click();
    await page.getByRole('button', { name: '편집' }).click();
    await page.getByLabel('참석자01 대화록 수정').fill('사용자가 수정 중인 대화록입니다.');

    await page.locator('.tab-list').getByRole('tab', { name: '기록 정리' }).click();
    const organizeModes = page.locator('.detail-mode-switch');
    const summaryMode = organizeModes.getByRole('tab', { name: '전체 요약', exact: true });
    await summaryMode.focus();
    await summaryMode.press('End');
    assert.equal(await organizeModes.getByRole('tab', { name: '참석자별 정리', exact: true }).getAttribute('aria-selected'), 'true');
    await page.keyboard.press('Home');
    assert.equal(await summaryMode.getAttribute('aria-selected'), 'true');
    await summaryMode.press('ArrowRight');
    assert.equal(await organizeModes.getByRole('tab', { name: '주제별 정리', exact: true }).getAttribute('aria-selected'), 'true');
    assert.equal(await organizeModes.locator('[role="tab"][tabindex="0"]').count(), 1);
    await page.locator('button.detail-action-button[aria-label="주제별 정리"]').click();
    await page.getByText(guardMessage).waitFor({ timeout: 10000 });

    await page.getByRole('button', { name: '기록 정리 HWPX 파일을 다운로드 폴더에 저장' }).click();
    await page.locator('.detail-download-popover-actions').getByRole('button').last().click();
    await page.getByText(downloadGuardMessage).waitFor({ timeout: 10000 });
    assert.equal(
      apiCalls.some(call => call.includes('/api/export-record/')),
      false,
      `download API should be blocked before request: ${apiCalls.join('\n')}`,
    );
    await page.keyboard.press('Escape');

    await page.locator('.tab-list').getByRole('tab', { name: '대화록' }).click();
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.getByText('대화록 수정본을 저장했습니다.').waitFor({ timeout: 10000 });

    for (const id of [meetingId, meetingId + '-first']) {
      const firstSummary = id !== meetingId;
      if (firstSummary) await page.getByText('첫 요약 시뮬레이션', { exact: true }).first().click();
      await page.locator('.tab-list').getByRole('tab', { name: '기록 정리' }).click();
      await page.locator('.detail-mode-switch').getByRole('tab', { name: '전체 요약' }).click();
      await page.getByRole('button', { name: '전체 요약 정리' }).click();
      await page.getByText(staleSummaryMessage).waitFor({ timeout: 10000 });
      assert.equal(await page.getByRole('button', { name: '전체 요약 정리' }).isEnabled(), true);

      await page.reload({ waitUntil: 'domcontentloaded' });
      const saved = await page.evaluate(async key => (await import('/src/meetingRepository.ts')).getMeetingById(key), id);
      assert.equal(saved.generationStatus.summary, 'not_started');
      assert.equal(saved.summary, firstSummary ? '' : '기본 요약입니다.');
      assert.equal(saved.segments[0].text, '처음 생성된 대화록입니다.');
      assert.equal(saved.editedDisplaySegments[0].text, '다른 탭에서 저장한 최신 대화록입니다.');
    }

    console.log('ok - edit guard and stale summary flow simulation');
  } catch (error) {
    console.error(error);
    console.error('api calls:', apiCalls);
    console.error('body:', (await page.locator('body').innerText()).slice(0, 3000));
    throw error;
  } finally {
    await browser.close();
    await stopServer(server);
  }
};

run().catch(error => {
  console.error(error);
  process.exit(1);
});
