import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { BRAND_NAME, LOCAL_ENGINE_NAME, withJosa } from '../src/brand.ts';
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

const installBaseRoutes = async page => {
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
    body: JSON.stringify({ ready: true, models: [{ key: 'stt_faster_whisper', required: true, installed: true, downloadable: true }] }),
  }));
};

const dismissFirstVisitNotice = async page => {
  await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
  const notice = page.getByRole('dialog', { name: '회의 파일과 대화록은 이 PC 밖으로 나가지 않습니다', exact: true });
  if (await notice.isVisible()) {
    // Production web builds show the real first-visit notice; close it through
    // its user action rather than bypassing storage or forcing clicks underneath.
    await notice.getByRole('button', { name: '시작하기', exact: true }).click();
    await notice.waitFor({ state: 'detached', timeout: 10000 });
  }
};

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

const glossaryDisclosureOf = page => page.getByText('용어집 (선택)', { exact: true });

const assertManualFieldsAbsent = async page => {
  assert.equal(await page.locator('#meeting-participants, #meeting-key-terms').count(), 0);
  assert.equal(await page.getByRole('button', { name: /참석자·주요 용어/ }).count(), 0);
};

const runEmptyHomeScene = async browser => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem('writerOptionalInfoOpen', '1');
    Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Windows' }, configurable: true });
  });
  const page = await context.newPage();
  let analysisRequests = 0;
  let desktopMetadataRequests = 0;
  let desktopArchiveRequests = 0;
  const desktopOrigin = 'https://barorok.ecomarin.workers.dev';
  const desktopCommit = 'a'.repeat(40);
  const desktopFilename = `lmo_audio_install_${desktopCommit}.zip`;
  const savedFilename = 'LMO_PC_aaaaaaaa.zip';
  await page.route(`${desktopOrigin}/downloads/desktop-install-beta.json`, route => {
    desktopMetadataRequests += 1;
    return route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: {
        schemaVersion: 1, type: 'portable-install', origin: desktopOrigin, commit: desktopCommit,
        generatedAt: '2026-12-09T00:00:00Z', downloadPath: `/downloads/${desktopFilename}`,
        bytes: 463106588, sha256: 'b'.repeat(64),
      },
    });
  });
  await context.route(`${desktopOrigin}/downloads/${desktopFilename}`, route => {
    desktopArchiveRequests += 1;
    return route.fulfill({
      headers: { 'content-disposition': `attachment; filename="${savedFilename}"` },
      contentType: 'application/zip', body: 'test download',
    });
  });
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }));
  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({ json: { drafts: [] } }));
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({ json: { candidates: [] } }));
  await page.route('**/api/analyze/preflight', route => route.fulfill({ json: { ok: true, level: 'ok', reason: 'enough_storage' } }));
  await page.route('**/api/analyze', route => {
    analysisRequests += 1;
    return route.fulfill({ status: 400, json: { detail: '외부 전송 없이 분석 요청을 확인했습니다.' } });
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.ocean-backdrop, .start-workspace, [data-shell-variant]').count(), 0);
    assert.equal(await page.getByRole('button', { name: `${BRAND_NAME} 첫 화면` }).getAttribute('aria-current'), 'page');
    await page.locator('#meeting-purpose + p').getByText('* 필수 입력', { exact: true }).waitFor();
    assert.equal(await page.locator('.writer-header').getByText('* 필수 입력', { exact: true }).count(), 0);
    const help = page.locator('.writer-privacy').getByRole('button', { name: '처리·보관 방식 자세히', exact: true });
    await help.click();
    const privacy = page.getByRole('dialog', { name: '처리·보관 방식' });
    await privacy.getByText('음성 인식, 참석자 구분, 요약까지 모두 이 PC에서 합니다.').waitFor();
    const privacyClose = privacy.getByRole('button', { name: '처리·보관 방식 닫기', exact: true });
    assert.equal((await privacyClose.innerText()).trim(), '');
    await privacy.getByRole('region', { name: '처리 방식 안내 내용', exact: true }).and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Tab');
    await privacyClose.and(page.locator(':focus')).waitFor();
    await page.getByRole('tooltip', { name: '닫기', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await privacy.waitFor({ state: 'hidden' });
    await help.and(page.locator(':focus')).waitFor();
    const desktopDownload = page.getByRole('button', { name: 'PC 버전 받기', exact: true });
    assert.equal(desktopMetadataRequests, 0, 'opening the writer does not fetch desktop release metadata');
    await desktopDownload.click();
    const desktopGuide = page.getByRole('dialog', { name: 'PC 버전 받기' });
    const zipLink = desktopGuide.getByRole('link', { name: '회의록 데스크톱 앱 ZIP 다운로드' });
    await zipLink.waitFor();
    const guideClose = desktopGuide.getByRole('button', { name: 'PC 버전 안내 닫기', exact: true });
    assert.equal((await guideClose.innerText()).trim(), '');
    assert.equal(await desktopGuide.getByRole('button', { name: '닫기', exact: true }).count(), 0, 'the guide has one close action');
    assert.ok(desktopMetadataRequests > 0, 'opening the guide fetches desktop release metadata');
    assert.equal(desktopArchiveRequests, 0, 'opening the guide does not download the archive');
    const [download] = await Promise.all([page.waitForEvent('download'), zipLink.click()]);
    assert.equal(download.suggestedFilename(), savedFilename);
    assert.equal(desktopArchiveRequests, 1);
    await page.keyboard.press('Escape');
    await desktopGuide.waitFor({ state: 'hidden' });
    await desktopDownload.and(page.locator(':focus')).waitFor();
    // Saved records are listed only in the sidebar, even when the work area is empty.
    assert.equal(await page.getByRole('region', { name: '최근 회의록' }).count(), 0);
    assert.equal(await page.locator('.recent-meeting-row, .writer-recovery').count(), 0);

    for (const viewport of [{ width: 1348, height: 1108 }, { width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1024, height: 768 }]) {
      await page.setViewportSize(viewport);
      await settleHomePaint(page);
      const layout = await readHomeLayout(page);
      if (viewport.width === 1280) {
        const recordsHeading = page.locator('.sidebar-records-header:visible');
        await expect(recordsHeading).toHaveCSS('border-top-width', '1px');
        await expect(recordsHeading).toHaveCSS('color', 'rgb(0, 0, 0)');
      }
      assert.ok(layout.title.width >= 420 && layout.title.top === layout.date.top && layout.purpose.width === layout.info.width, 'meeting inputs leave space for long titles and purposes');
      assert.ok(layout.info.bottom <= layout.work.top, 'meeting information sits above the file work area');
      assert.ok(layout.drop.left >= layout.work.left && layout.drop.right < layout.cta.left && layout.cta.right <= layout.work.right + 1, 'file stays left of the start action');
      assert.ok(layout.cta.bottom <= viewport.height, 'analysis start stays visible on the supported desktop window');
      assert.ok(layout.titleBeforeDate && layout.dateBeforePurpose && layout.purposeBeforeFile, 'reading order is title, date, purpose, then file');
      assert.ok(layout.date.width >= 190 && layout.dateOverflow <= 1 && layout.date.right <= layout.info.right, 'date and time input fits without clipping');
      assert.equal(await page.locator('.writer-work-column .writer-local-promise').count(), 1, 'privacy guidance belongs to the file work area');
      await assertNoHorizontalOverflow(page);
      const helpBounds = await help.boundingBox();
      if (viewport.height > 1000) {
        const midpoint = (layout.info.top + layout.cta.bottom) / 2;
        assert.ok(Math.abs(midpoint - viewport.height / 2) < viewport.height * 0.12, 'tall windows balance the writer around the middle');
      }
      assert.ok(helpBounds && helpBounds.x + helpBounds.width <= viewport.width,
        `processing details stay visible at ${viewport.width}px`);
      await assertManualFieldsAbsent(page);
      assert.equal(await glossaryDisclosureOf(page).count(), 0, 'the prior open preference does not put glossary controls on the first screen');
    }

    const title = page.locator('#meeting-title');
    const purpose = page.locator('#meeting-purpose');
    await title.fill('상반기 회의');
    await title.evaluate(el => el.setSelectionRange(4, 4));
    await page.keyboard.insertText('예산\n편성 ');
    assert.equal(await title.inputValue(), '상반기 예산 편성 회의');
    assert.equal(await title.evaluate(el => el.selectionStart), 10, 'caret stays after pasted title text');
    const longTitle = '2026년 하반기 지역별 연구개발 사업 추진 현황 점검 및 차년도 예산 편성 협의 회의';
    await title.fill(longTitle.replace('현황 점검', '현황\n점검'));
    await title.press('Enter');
    assert.equal(await title.inputValue(), longTitle);
    const agenda = '지난 회의의 후속 조치와 부서별 진행 상황을 확인합니다.\n미완료 과제의 우선순위를 정하고 다음 분기 예산과 일정을 조율합니다.\n담당자와 제출 기한을 확정합니다.';
    await purpose.fill(agenda);
    for (const width of [1348, 1024, 860, 760]) {
      await page.setViewportSize({ width, height: 768 });
      await settleHomePaint(page);
      for (const field of [title, purpose]) {
        assert.ok(await field.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), 'long meeting information wraps inside the field');
      }
      assert.equal(await purpose.inputValue(), agenda);
    }
    await page.setViewportSize({ width: 1024, height: 768 });
    // Missing input is a recoverable validation action, never an unreachable disabled button.
    await page.getByLabel('회의 제목', { exact: true }).fill('');
    await page.getByLabel('일시', { exact: true }).fill('');
    await page.getByLabel('회의 목적', { exact: true }).fill('');
    const requiredIds = ['meeting-title', 'meeting-date', 'meeting-purpose', 'meeting-file-input'];
    for (const id of requiredIds) {
      assert.deepEqual(await page.locator(`#${id}`).evaluate(input => [input.required, input.validity.valueMissing]), [true, true]);
    }
    assert.equal(await page.getByRole('button', { name: '분석 시작', exact: true }).count(), 0, 'choose a file before offering analysis');
    await page.setInputFiles('#meeting-file-input', homeAudioFixture());
    await page.getByLabel('회의 제목', { exact: true }).fill('');
    const start = page.getByRole('button', { name: '분석 시작', exact: true });
    await start.waitFor();
    await page.waitForFunction(() => document.querySelector('.writer-start-button')?.getAttribute('aria-disabled') !== 'true');
    assert.equal(await start.isEnabled(), true, 'empty fields keep the validation action reachable');
    await start.click();
    await page.locator('.writer-action-row[data-state="required-fields"]').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'meeting-title');
    const missing = page.locator('#writer-form-error');
    await missing.waitFor({ state: 'visible' });
    assert.equal(await missing.innerText(), '회의 제목, 일시, 회의 목적', 'missing fields are visible in reading order');
    assert.equal(await page.locator('#meeting-title').getAttribute('aria-describedby'), 'writer-form-error');
    await page.getByLabel('회의 제목', { exact: true }).fill('두 열 입력 검증');
    await start.click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'meeting-date');
    assert.equal(await missing.innerText(), '일시, 회의 목적');
    await page.getByLabel('일시', { exact: true }).fill('2026-10-23T10:00');
    await start.click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'meeting-purpose');
    assert.equal(await missing.innerText(), '회의 목적');
    await page.getByLabel('회의 목적', { exact: true }).fill('입력 순서 확인');
    await missing.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'weekly-meeting.wav 제거', exact: true }).click();
    assert.equal(await start.count(), 0, 'removing the file removes analysis start');
    assert.equal(analysisRequests, 0, 'missing input never reaches the analysis API');

    // A narrow workspace stacks model selection and analysis below the file.
    await page.setViewportSize({ width: 700, height: 768 });
    await settleHomePaint(page);
    const stacked = await readHomeLayout(page);
    assert.ok(stacked.info.bottom <= stacked.work.top + 1 && stacked.drop.bottom < stacked.cta.top, 'below the supported two-column threshold the information stacks above the file area');
    await assertNoHorizontalOverflow(page);
    await page.setInputFiles('#meeting-file-input', homeAudioFixture());
    await start.scrollIntoViewIfNeeded();
    await expect(start).toBeInViewport({ ratio: 1 });
    await assertNoHorizontalOverflow(page);
    const response = page.waitForResponse(candidate => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/analyze');
    await start.click();
    assert.ok((await response).request().postDataBuffer()?.length, 'a complete form sends an analysis request');
    assert.equal(analysisRequests, 1);
    console.log('ok - new-record home keeps desktop columns, stable work controls, validation order and narrow fallback');
  } finally {
    await context.close();
  }
};

const settleHomePaint = page => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
});

const readHomeLayout = page => page.evaluate(() => {
  const rect = selector => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return Object.fromEntries(['top', 'left', 'right', 'bottom', 'width'].map(key => [key, Math.round(r[key])]));
  };
  const before = (first, second) => Boolean(document.querySelector(first).compareDocumentPosition(document.querySelector(second)) & Node.DOCUMENT_POSITION_FOLLOWING);
  const date = document.querySelector('#meeting-date');
  return {
    title: rect('#meeting-title'), purpose: rect('#meeting-purpose'), info: rect('.writer-info-column'), work: rect('.writer-work-column'),
    drop: rect('.file-drop-zone, .selected-file-card'), cta: rect('.writer-action-buttons'), date: rect('#meeting-date'),
    dateOverflow: date.scrollWidth - date.clientWidth,
    titleBeforeDate: before('#meeting-title', '#meeting-date'), dateBeforePurpose: before('#meeting-date', '#meeting-purpose'),
    purposeBeforeFile: before('#meeting-purpose', '.file-drop-zone, .selected-file-card'),
  };
});

const homeAudioFixture = () => {
  const audio = Buffer.alloc(44 + 16000);
  audio.write('RIFF', 0); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(audio.length - 44, 40);
  return { name: 'weekly-meeting.wav', mimeType: 'audio/wav', buffer: audio };
};

const runIHomeLayoutScene = async browser => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 860, height: 900 }, { width: 1280, height: 720 }, { width: 2044, height: 1149 }]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await installBaseRoutes(page);
    await page.route('**/api/analyze/draft-statuses', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"drafts":[]}' }));
    await page.route('**/api/analyze/resume-candidates', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"candidates":[],"recommended_job_id":null}' }));
    try {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor();
      assert.equal(await page.getByRole('region', { name: '최근 회의록' }).count(), 0);
      const longName = `주간업무협의-${'조사진행상황과다음일정'.repeat(12)}.wav`;
      for (const hasRecords of [false, true]) {
        if (hasRecords) {
          await putMeeting(page, meetingAt('i-recent-first', '첫 번째 최근 회의', Date.now() - DAY_MS));
          await putMeeting(page, meetingAt('i-recent-second', '두 번째 최근 회의', Date.now() - 2 * DAY_MS));
          assert.equal((await readMeetingIds(page)).length, 2, 'records remain stored when the narrow sidebar is closed');
        }
        let initialFileBounds;
        for (const hasFile of [false, true]) {
          if (hasFile) {
            await page.getByLabel('회의 제목', { exact: true }).fill('주간 업무 협의');
            await page.getByLabel('회의 목적', { exact: true }).fill('조사 진행 상황과 다음 일정 확인');
            await page.setInputFiles('#meeting-file-input', { ...homeAudioFixture(), name: longName });
            const selectedFileCard = page.locator('.selected-file-card');
            await selectedFileCard.getByText(longName, { exact: true }).waitFor();
            const replace = selectedFileCard.getByRole('button', { name: '파일 바꾸기', exact: true });
            assert.equal((await replace.textContent()).trim(), '', 'the selected-file action is icon-only');
            assert.equal(await replace.locator('svg[aria-hidden="true"]').count(), 1);
          }
          await page.locator('.writer-action-row[data-state="ready"]').waitFor();
          assert.equal(await page.locator('.writer-status-title, .writer-status-icon').count(), 0, 'normal readiness needs no persistent connection notice');
          await settleHomePaint(page);
          assert.equal(await page.getByRole('region', { name: '최근 회의록' }).count(), 0, 'file selection never introduces a duplicate saved-record list');
          const layout = await page.evaluate(() => {
            const rect = selector => {
              const r = document.querySelector(selector).getBoundingClientRect();
              return Object.fromEntries(['top', 'left', 'right', 'bottom', 'width'].map(key => [key, Math.round(r[key])]));
            };
            return {
              info: rect('.writer-info-column'), content: rect('.writer-upload-layout'), upload: rect('.writer-upload-section'), guide: rect('.writer-privacy'),
              file: rect('.file-drop-zone, .selected-file-card'),
              action: rect('.writer-action-row'), cta: rect('.writer-action-buttons'), status: rect('.writer-status-line'),
            };
          });
          if (!hasFile) initialFileBounds = layout.file;
          else {
            assert.deepEqual(layout.file, initialFileBounds, 'selection preserves the drop area bounds');
            const start = page.getByRole('button', { name: '분석 시작', exact: true });
            await expect(start).toBeInViewport({ ratio: 1 });
            const button = await start.boundingBox();
            assert.ok(button && Math.abs(button.x + button.width - layout.guide.right) <= 1, 'start aligns with the right edge of the guidance');
          }
          assert.ok(layout.info.width >= 324 && layout.upload.width >= 420, 'both columns remain usable');
          assert.ok(layout.guide.left > layout.file.right && layout.action.top >= layout.guide.bottom, 'processing and start stay together on the right');
          assert.ok(layout.guide.right <= layout.upload.right + 1, 'the processing note fits the upload area');
          assert.equal(layout.status.top, layout.status.bottom, 'empty live status consumes no space');
          assert.equal(layout.cta.top - layout.guide.bottom, viewport.height <= 780 ? 12 : 20,
            'only the normal support gap separates privacy and the ready action');
          assert.ok(layout.cta.top >= 0 && layout.cta.bottom <= viewport.height, 'analysis start is reachable inside the desktop viewport');
          const guidance = page.locator('.writer-privacy');
          await guidance.getByText('회의 파일은 외부 AI 서버로 보내지 않습니다.', { exact: true }).waitFor();
          assert.equal(await page.getByRole('button', { name: '분석 시작', exact: true }).count(), hasFile ? 1 : 0, 'analysis is offered only after selecting a file');
          for (const id of ['meeting-title', 'meeting-date', 'meeting-purpose']) {
            assert.equal(await page.locator(`label[for="${id}"] sup.writer-required-mark`).innerText(), '*');
            assert.equal(await page.locator(`#${id}`).getAttribute('aria-required'), 'true');
          }
          assert.equal(await page.locator('.writer-upload-section h3 sup.writer-required-mark').innerText(), '*');
          assert.equal(await page.locator('#meeting-file-input').getAttribute('aria-required'), 'true');
          if (!hasFile) {
            await page.getByText('최대 2시간', { exact: true }).waitFor();
            await expect(page.getByRole('button', { name: '필수: 영상 또는 음성 파일 선택' }))
              .toHaveAccessibleDescription(/FLAC.*MKV.*최대 2시간.*이 PC에서 분석/);
            assert.equal(await page.locator('.file-drop-format-list button, .file-drop-format-list summary').count(), 0);
          }
          await assertNoHorizontalOverflow(page);
          if (hasFile) {
            const filename = await page.locator('.selected-file-main [title]').first().evaluate(el => {
              const style = getComputedStyle(el);
              return { overflow: el.scrollHeight - el.clientHeight, lines: style.webkitLineClamp, title: el.title, overflowX: style.overflowX };
            });
            assert.ok(filename.overflow > 0 && filename.lines === '2' && filename.title === longName && filename.overflowX === 'hidden', 'long names stay available in title while visually truncated');
          }
          await assertManualFieldsAbsent(page);
          assert.equal(await glossaryDisclosureOf(page).count(), 0);
          if (process.env.NEW_RECORD_HOME_SCREENSHOTS) {
            await mkdir(process.env.NEW_RECORD_HOME_SCREENSHOTS, { recursive: true });
            await settleHomePaint(page);
            await page.screenshot({ path: `${process.env.NEW_RECORD_HOME_SCREENSHOTS}/I-home-${viewport.width}-${hasFile ? 'selected' : 'empty'}-${hasRecords ? 'records' : 'no-records'}.png`, animations: 'disabled' });
          }
          console.log(`ok - I home ${viewport.width}px file=${hasFile} records=${hasRecords}: ${JSON.stringify(layout)}`);
        }
        const remove = page.getByRole('button', { name: `${longName} 제거`, exact: true });
        await page.getByRole('button', { name: '파일 바꾸기', exact: true }).focus();
        await page.keyboard.press('Tab');
        await expect(remove).toBeFocused();
        await page.getByRole('tooltip', { name: '파일 제거', exact: true }).waitFor();
        await page.keyboard.press('Enter');
        await page.locator('.file-drop-zone').waitFor();
        await expect(page.locator('#meeting-file-drop')).toBeFocused();
        await page.evaluate(() => document.documentElement.classList.add('dark'));
        await page.evaluate(async () => {
          await Promise.all(document.getAnimations().filter(animation => animation instanceof CSSTransition)
            .map(animation => animation.finished.catch(() => {})));
        });
        for (const selector of ['body', '#meeting-title', '#meeting-purpose']) {
          const contrast = await page.locator(selector).evaluate(element => {
            const luminance = color => color.match(/\d+/g).slice(0, 3).reduce((total, channel, i) => {
              const value = Number(channel) / 255;
              return total + [0.2126, 0.7152, 0.0722][i] *
                (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            }, 0);
            let surface = element;
            while (surface.parentElement && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') {
              surface = surface.parentElement;
            }
            return (luminance(getComputedStyle(element).color) + 0.05) /
              (luminance(getComputedStyle(surface).backgroundColor) + 0.05);
          });
          assert.ok(contrast >= 4.5, `${selector} dark text contrast: ${contrast}`);
        }
        await page.evaluate(() => document.documentElement.classList.remove('dark'));
      }
    } finally { await context.close(); }
  }
};

// A capture-only path for comparing empty and selected-file home scenes without starting analysis.
const runEmptyHomeCapture = async browser => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await installBaseRoutes(page);
    try {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await page.locator('.writer-shell').getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('.writer-field label').first().waitFor({ state: 'visible' });
      await settleHomePaint(page);
      await assertNoHorizontalOverflow(page);
      const typography = await page.evaluate(() => {
        const collect = selector => [...document.querySelectorAll(selector)].map(el => {
          const style = getComputedStyle(el);
          return { text: el.textContent.trim(), family: style.fontFamily, size: style.fontSize, weight: style.fontWeight, line: style.lineHeight, color: style.color };
        });
        return { labels: collect('.writer-field label'), headings: collect('.writer-section-heading h3') };
      });
      if (process.env.NEW_RECORD_HOME_SCREENSHOTS) {
        await mkdir(process.env.NEW_RECORD_HOME_SCREENSHOTS, { recursive: true });
        await page.screenshot({
          path: `${process.env.NEW_RECORD_HOME_SCREENSHOTS}/new-record-home-${viewport.width}.png`,
          animations: 'disabled',
        });
        await page.getByLabel('회의 제목', { exact: true }).fill('주간 업무 협의');
        await page.getByLabel('회의 목적', { exact: true }).fill('진행 상황과 다음 일정 확인');
        await page.setInputFiles('#meeting-file-input', homeAudioFixture());
        await page.locator('.selected-file-card').getByText('weekly-meeting.wav', { exact: true }).waitFor();
        await settleHomePaint(page);
        await assertNoHorizontalOverflow(page);
        await page.screenshot({
          path: `${process.env.NEW_RECORD_HOME_SCREENSHOTS}/new-record-home-${viewport.width}-selected.png`,
          animations: 'disabled',
        });
      }
      console.log(`ok - empty home capture ${viewport.width}x${viewport.height}: ${JSON.stringify(typography)}`);
    } finally { await context.close(); }
  }
};

const runSidebarListScene = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await installBaseRoutes(page);
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await dismissFirstVisitNotice(page);
    // Anchor to local midnight so the grouping does not depend on when the test runs.
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const today = todayStart.getTime();
    const meetings = [
      meetingAt('home-today-1', '오늘 오후 운영 회의', today + 2 * 60 * 1000, '주간 운영 점검'),
      meetingAt('home-today-2', '오늘 아침 회의', today + 60 * 1000),
      meetingAt('home-week-1', '최근 기획 회의', today - 2 * DAY_MS, '신규 과제 범위'),
      meetingAt('home-older-1', '지난달 회의 1', today - 30 * DAY_MS),
      meetingAt('home-older-2', '지난달 회의 2', today - 31 * DAY_MS),
      meetingAt('home-older-3', '지난달 회의 3', today - 32 * DAY_MS),
    ];
    // Editing or pinning bumps updatedAt; the list must still order by when the meeting was recorded.
    meetings[3].updatedAt = new Date().toISOString();
    for (const meeting of meetings) await putMeeting(page, meeting);

    const navigation = page.locator('.barorok-navigation');
    await page.waitForFunction(() => document.querySelectorAll('.barorok-navigation .sidebar-record-row').length === 6);
    assert.equal(await page.getByRole('region', { name: '최근 회의록' }).count(), 0, 'saved meetings appear only in the sidebar');
    const titles = await navigation.locator('.sidebar-record-row button[title] .ui-item-text').allTextContents();
    assert.deepEqual(titles, meetings.map(meeting => meeting.title));
    await assertNoHorizontalOverflow(page);

    await navigation.getByRole('button', { name: '최근 기획 회의', exact: true }).click();
    await page.locator('.meeting-detail-shell').getByRole('heading', { name: '최근 기획 회의' }).waitFor({ timeout: 10000 });
    assert.equal((await readMeetingIds(page)).length, meetings.length, 'removing the duplicate list never deletes stored records');
    console.log('ok - saved meetings stay in the sidebar and open from there without a duplicate home list');
  } finally {
    await context.close();
  }
};

const runRecoveryScene = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const draft = {
    jobId: 'home-recovery-job',
    title: '이어갈 회의',
    date: '2026-08-13T09:00',
    participants: '',
    sourceFilename: 'recovery.wav',
    sourceSize: 1024,
    sourceLastModified: 123456,
    status: 'stopped',
    createdAt: '2026-08-13T09:00:00.000Z',
    updatedAt: '2026-08-13T09:05:00.000Z',
    resumeEligible: true,
    completedChunkCount: 1,
  };
  await context.addInitScript(value => {
    window.localStorage.setItem('analysisResumeDrafts', JSON.stringify([value]));
  }, draft);
  const page = await context.newPage();
  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ drafts: [{
      job_id: draft.jobId,
      status: 'stopped',
      stage: 'stopped',
      resume_supported: true,
      completed_chunk_count: 1,
      last_progress: { message: '중지됨', progress: 35 },
    }] }),
  }));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await dismissFirstVisitNotice(page);
    await putMeeting(page, meetingAt('home-recovery-recent', '복구보다 오래된 최근 회의', Date.now() - DAY_MS));
    const recovery = page.locator('.writer-recovery');
    await recovery.getByText('이어서 할 분석', { exact: true }).waitFor({ timeout: 10000 });
    await recovery.getByRole('heading', { name: '이어갈 회의' }).waitFor();
    await page.locator('.barorok-navigation').getByRole('button', { name: '복구보다 오래된 최근 회의', exact: true }).waitFor();
    assert.equal(await page.getByRole('region', { name: '최근 회의록' }).count(), 0, 'recovery does not reintroduce the duplicate record list');
    await recovery.getByRole('button', { name: '이어서 분석', exact: true }).click();
    await page.getByRole('heading', { name: /이어하기|분석 상태/, level: 2 }).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.writer-recovery, .recent-meetings').count(), 0, 'companion hides while choosing the resume file');
    console.log('ok - recovery card resumes the saved analysis');
  } finally {
    await context.close();
  }
};

const runPendingCancellationLockScene = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.localStorage.setItem('pendingAnalysisDraftCleanups', JSON.stringify(['home-pending-cancel-job']));
    window.localStorage.setItem('pendingCancelledAnalysisCleanups', JSON.stringify(['home-pending-cancel-job']));
  });
  const page = await context.newPage();
  let analyzeRequestCount = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/analyze') analyzeRequestCount += 1;
  });
  await installBaseRoutes(page);
  await page.route('**/api/analyze/drafts/home-pending-cancel-job', route => route.fulfill({
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ detail: 'analysis_job_active' }),
  }));

  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await dismissFirstVisitNotice(page);
    const writerStartButton = page.getByRole('button', { name: '분석 시작', exact: true });
    // The status row says why; the reason's text stays only as the recovery card's hidden description.
    await page.locator('.writer-action-row[data-state="other-analysis"]').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#writer-local-engine-requirement .writer-status-title').innerText(), '진행 중인 분석이 있습니다');
    await page.locator('#writer-analysis-start-blocked.sr-only').waitFor({ state: 'attached', timeout: 10000 });
    assert.equal(await writerStartButton.count(), 0, 'only recovery is offered while another analysis holds the engine');
    assert.equal(await page.locator('.sidebar-create-button').first().isDisabled(), true);

    await putMeeting(page, meetingAt('home-pending-recent', '정리 대기 중 최근 회의', Date.now() - 60 * 1000));
    const sidebarRow = page.locator('.barorok-navigation').getByRole('button', { name: '정리 대기 중 최근 회의', exact: true });
    await sidebarRow.waitFor({ timeout: 10000 });
    assert.equal(await sidebarRow.isEnabled(), true);
    assert.equal(await page.getByRole('region', { name: '최근 회의록' }).count(), 0);
    await sidebarRow.click();
    await page.locator('.meeting-detail-shell').getByRole('heading', { name: '정리 대기 중 최근 회의' }).waitFor({ timeout: 10000 });
    assert.equal(analyzeRequestCount, 0);
    console.log('ok - pending cancellation locks analysis but keeps sidebar meetings open');
  } finally {
    await context.close();
  }
};

const runAnalysisEntryPointScene = async browser => {
  // While an analysis runs, 새 회의록 is disabled and the 분석 중 card is the way back to the progress view.
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
      if (url.pathname === '/api/analyze' && String(init?.method || 'GET').toUpperCase() === 'POST') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`event: progress\ndata: ${JSON.stringify({ type: 'progress', progress: 30, status: 'transcribing', message: 'Transcribing chunk 1/4...' })}\n\n`));
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return originalFetch(input, init);
    };
  });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  await installBaseRoutes(page);
  await page.route('**/api/analyze/draft-statuses', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ drafts: [] }) }));
  await page.route('**/api/analyze/resume-candidates', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ recommended_job_id: null, candidates: [] }) }));
  await page.route('**/api/analyze/preflight', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, level: 'ok', reason: 'enough_storage', required_bytes: 1, available_bytes: 1e9, message: 'ok' }) }));
  appDialogs.on(dialog => dialog.accept());
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
    await putMeeting(page, meetingAt('entry-point-meeting', '진입점 확인 회의', Date.now() - DAY_MS));
    await page.getByLabel('회의 목적', { exact: true }).fill('분석 중 진입점 확인');
    await page.setInputFiles('#meeting-file-input', { name: 'entry-point.m4a', mimeType: 'audio/mp4', buffer: Buffer.from('entry') });
    await page.getByLabel('회의 제목', { exact: true }).fill('진입점 분석');
    await page.getByRole('button', { name: '분석 시작', exact: true }).click();
    await page.locator('.writer-analysis-panel').waitFor({ timeout: 10000 });
    const navigation = page.locator('.barorok-navigation');
    const createButton = navigation.getByRole('button', { name: '새 회의록', exact: true });
    await page.waitForFunction(() => document.querySelector('.barorok-navigation .sidebar-create-button')?.disabled === true);
    assert.equal(await navigation.getByText('진행 중인 분석 보기', { exact: true }).count(), 0, 'the create button keeps its name during analysis');
    assert.ok(await createButton.getAttribute('aria-describedby'), 'the disabled reason is linked for assistive tech');
    await navigation.getByText('진입점 확인 회의').first().click();
    await page.locator('.meeting-detail-shell').getByRole('heading', { name: '진입점 확인 회의' }).waitFor({ timeout: 10000 });
    await navigation.locator('.sidebar-analysis-card').click();
    await page.locator('.meeting-detail-shell').getByRole('heading', { name: '진입점 분석', level: 2, exact: true }).waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.meeting-detail-shell .writer-analysis-panel').waitFor({ state: 'visible', timeout: 10000 });
    console.log('ok - analysis keeps 새 회의록 disabled and the 분석 중 card returns to progress');
  } finally {
    await context.close();
  }
};

const runPrivacyNoteWithoutEngineScene = async browser => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  await page.route('**/api/**', route => route.abort('connectionrefused'));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
    // The processing promise is fixed copy, so it shows even before (or without) an engine answer.
    const privacyNote = page.locator('.writer-privacy');
    await privacyNote.getByText('회의 파일은 외부 AI 서버로 보내지 않습니다.', { exact: true }).waitFor({ timeout: 10000 });
    const promiseOverflow = await privacyNote.evaluate(el => el.scrollHeight - el.clientHeight);
    assert.ok(promiseOverflow <= 1, 'privacy guidance is readable without clipping');
    assert.equal(await privacyNote.evaluate(el => Boolean(el.closest('.writer-work-column'))), true, 'privacy guidance stays beside the file work');
    // The short local-processing promise remains visible without a persistent details action.
    assert.equal(await page.getByText('외부 AI 서비스 없이', { exact: false }).count(), 0);
    const headerLayout = await page.evaluate(() => ({
      flowLeft: Math.round(document.querySelector('.writer-privacy')?.getBoundingClientRect().left ?? -1),
      fileRight: Math.round(document.querySelector('.file-drop-zone')?.getBoundingClientRect().right ?? Infinity),
      startBottom: Math.round(document.querySelector('.writer-action-buttons')?.getBoundingClientRect().bottom ?? Infinity),
      flowInWorkColumn: Boolean(document.querySelector('.writer-privacy')?.closest('.writer-work-column')),
    }));
    assert.equal(headerLayout.flowInWorkColumn, true);
    assert.ok(headerLayout.flowLeft > headerLayout.fileRight, 'the local-processing note follows the file picker');
    assert.ok(headerLayout.startBottom <= 720, `analysis start must stay on the first 1280x720 screen (bottom ${headerLayout.startBottom})`);
    const helpTitle = '회의 파일과 대화록은 이 PC 밖으로 나가지 않습니다';
    // The first-visit notice belongs to the web connection build; the default dev UI opens straight to the writer.
    assert.equal(await page.getByRole('dialog', { name: helpTitle }).count(), 0, 'first-visit notice must not open without the connection build flag');

    assert.equal(await privacyNote.getByRole('button', { name: '처리·보관 방식 자세히', exact: true }).count(), 1);
    // The stacked fallback keeps privacy guidance readable without horizontal scrolling.
    await page.setViewportSize({ width: 800, height: 720 });
    assert.equal(await privacyNote.isVisible(), true, 'the promise line stays in a narrow window');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    await page.setViewportSize({ width: 1280, height: 720 });
    await settleHomePaint(page);
    console.log('ok - new-record home keeps the local processing note without a repeated details link');

    // Participants are edited later in the meeting detail (2026-12-07), so the new-record form
    // shows only title, date, purpose and the file, and analysis start stays on the first screen.
    assert.equal(await page.getByLabel('참석자 (선택)').count(), 0, 'no participant input on the new-record form');
    assert.equal(await page.getByRole('button', { name: /참석자/ }).count(), 0, 'no participant fold on the new-record form');
    assert.equal(await page.locator('#meeting-participants, #meeting-key-terms').count(), 0, 'no hidden participant or key-term inputs');
    assert.equal(await page.getByLabel('주요 용어 (선택)').count(), 0, 'key terms live in 기록 정리');
    const startBottom = await page.evaluate(() => Math.round(document.querySelector('.writer-action-buttons').getBoundingClientRect().bottom));
    assert.ok(startBottom <= 720, `analysis start stays on the first 1280x720 screen (${startBottom})`);
    console.log('ok - new-record home asks only for the required meeting information');
    await assertManualFieldsAbsent(page);
    assert.equal(await glossaryDisclosureOf(page).count(), 0);
  } finally {
    await context.close();
  }
};

const runEngineDownDeleteScene = async browser => {
  // Without an engine answer the record is deleted at once and its copy on this PC is deleted on the next answer.
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const appDialogs = await installAppDialogs(page);
  const jobId = 'engine-down-delete-job';
  const blockedJobId = 'engine-down-blocked-job';
  let engineUp = false;
  const deleteRequests = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() === 'DELETE' && pathname.startsWith('/api/outputs/')) {
      deleteRequests.push(`${engineUp ? 'answered' : 'refused'} ${decodeURIComponent(pathname.slice('/api/outputs/'.length))}`);
      return engineUp
        ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ deleted: [] }) })
        : route.abort('connectionrefused');
    }
    return route.abort('connectionrefused');
  });
  const dialogs = [];
  appDialogs.on(dialog => {
    dialogs.push({ type: dialog.type(), message: dialog.message() });
    void dialog.accept();
  });
  const waitFor = async (check, label) => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (await check()) return;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const pendingCleanups = () => page.evaluate(async () => {
    const { listMeetingDeletionIntents } = await import('/src/meetingDeletionIntents.ts');
    return [...JSON.parse(window.localStorage.getItem('pendingMeetingOutputCleanups') ?? '[]'),
      ...listMeetingDeletionIntents().map(intent => intent.jobId)];
  });
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '새 회의록', level: 2 }).waitFor({ timeout: 10000 });
    await putMeeting(page, { ...meetingAt('engine-down-delete', '엔진 꺼짐 삭제 회의', Date.now() - DAY_MS), jobId });
    await putMeeting(page, { ...meetingAt('engine-down-blocked', '정리 기억 실패 회의', Date.now() - 2 * DAY_MS), jobId: blockedJobId });
    await putMeeting(page, { ...meetingAt('engine-down-keep', '함께 남는 회의', Date.now() - 3 * DAY_MS), jobId: 'engine-down-keep-job' });
    const navigation = page.locator('.barorok-navigation');
    const menuTrigger = title => navigation.locator(`[data-sidebar-record-menu-trigger][aria-label^="${title},"]`);
    const deleteFromMenu = async title => {
      await menuTrigger(title).focus();
      await menuTrigger(title).press('Enter');
      await navigation.locator('[data-sidebar-record-menu]').getByRole('button', { name: '삭제', exact: true }).click();
    };
    await menuTrigger('엔진 꺼짐 삭제 회의').waitFor({ timeout: 10000 });
    assert.deepEqual(await readMeetingIds(page), ['engine-down-blocked', 'engine-down-delete', 'engine-down-keep']);
    assert.deepEqual(await pendingCleanups(), []);

    await deleteFromMenu('엔진 꺼짐 삭제 회의');
    await menuTrigger('엔진 꺼짐 삭제 회의').waitFor({ state: 'detached', timeout: 10000 });
    assert.deepEqual(dialogs.map(dialog => dialog.type), ['confirm'], 'deleting while the engine is off asks nothing more');
    assert.deepEqual(await readMeetingIds(page), ['engine-down-blocked', 'engine-down-keep']);
    assert.deepEqual(await pendingCleanups(), [jobId], 'the copy on this PC waits for the engine');
    assert.ok(deleteRequests.includes(`refused ${jobId}`));
    const toast = page.locator('.operation-toast');
    await toast.getByText(`회의록을 삭제했습니다. 이 PC의 분석 파일은 ${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행되면 지웁니다.`, { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('.barorok-navigation .operation-toast').count(), 0, 'the toast is outside the sidebar, above the page');

    // When this browser cannot remember the cleanup, the record stays so its analysis is never orphaned.
    await page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function setItemUnlessCleanup(key, value) {
        if (key.startsWith('meetingDeletionIntent:')) throw new DOMException('blocked', 'QuotaExceededError');
        return setItem.call(this, key, value);
      };
      window.__restoreSetItem = () => { Storage.prototype.setItem = setItem; };
    });
    await deleteFromMenu('정리 기억 실패 회의');
    // The refusal is an error toast that stays until closed, not a browser alert.
    const storageToast = page.locator('.operation-toast.status-error').filter({ hasText: '기억하지 못해 회의록을 삭제하지 않았습니다' });
    await storageToast.waitFor({ timeout: 10000 });
    // Every page-level toast shares one stack, so a sidebar toast cannot cover a detail toast in the same corner.
    assert.equal(await page.locator('.app-toast-stack').count(), 1);
    assert.equal(await page.locator('.app-toast-stack .operation-toast.status-error').filter({ hasText: '기억하지 못해 회의록을 삭제하지 않았습니다' }).count(), 1);
    assert.equal(await page.locator('body > .operation-toast').count(), 0, 'no toast floats in a fixed layer of its own');
    assert.deepEqual(dialogs.map(dialog => dialog.type), ['confirm', 'confirm']);
    await storageToast.getByRole('button', { name: '알림 닫기' }).click();
    assert.deepEqual(await readMeetingIds(page), ['engine-down-blocked', 'engine-down-keep']);
    assert.equal(await menuTrigger('정리 기억 실패 회의').count(), 1);
    assert.deepEqual(await pendingCleanups(), [jobId]);
    await page.evaluate(() => window.__restoreSetItem());

    // A queued job that a record uses again (the same file resumed) leaves the queue without being deleted.
    await page.evaluate(() => {
      const queued = JSON.parse(window.localStorage.getItem('pendingMeetingOutputCleanups') ?? '[]');
      window.localStorage.setItem('pendingMeetingOutputCleanups', JSON.stringify([...queued, 'engine-down-keep-job']));
    });

    // The next answer from the engine deletes the waiting copy without the user doing anything.
    engineUp = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await waitFor(async () => (await pendingCleanups()).length === 0, 'the queued cleanup to finish');
    assert.ok(deleteRequests.includes(`answered ${jobId}`));
    assert.ok(!deleteRequests.includes(`answered ${blockedJobId}`), 'a kept record keeps its analysis');
    assert.ok(!deleteRequests.some(request => request.endsWith('engine-down-keep-job')), 'a job a record uses is never deleted from the queue');
    assert.deepEqual(await readMeetingIds(page), ['engine-down-blocked', 'engine-down-keep']);
    assert.equal(dialogs.length, 2, 'the background cleanup shows no dialog');
    console.log('ok - deleting with the engine off removes the record now and its PC copy on the next answer');
  } finally {
    await context.close();
  }
};

const runStartVisibilityScene = async browser => {
  for (const width of [1440, 860]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    let mode = 'ready';
    let analysisRequests = 0;
    await page.clock.install();
    await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }));
    await installBaseRoutes(page);
    let downloading = false;
    const downloadStatus = () => ({
      key: 'stt_faster_whisper', active: downloading && mode === 'missing',
      status: downloading ? (mode === 'missing' ? 'running' : 'completed') : 'idle',
      progress_percent: downloading ? 42 : null,
    });
    await page.route('**/api/models/download-status?*', route => route.fulfill({ json: downloadStatus() }));
    await page.route('**/api/models/download', route => {
      assert.equal(route.request().postDataJSON().key, 'stt_faster_whisper');
      downloading = true;
      return route.fulfill({ json: downloadStatus() });
    });
    await page.route('**/api/models/status', route => route.fulfill({
      status: mode === 'error' ? 503 : 200, contentType: 'application/json',
      body: JSON.stringify({ ready: mode === 'ready', errors: [], models: [
        { key: 'stt_faster_whisper', required: true, installed: mode === 'ready', downloadable: true },
      ] }),
    }));
    await page.route('**/api/analyze', route => { analysisRequests += 1; return route.abort(); });
    const start = page.getByRole('button', { name: '분석 시작', exact: true });
    const anchors = () => page.evaluate(() => Object.fromEntries(
      ['.writer-action-buttons', '.writer-privacy'].map(selector => {
        const box = document.querySelector(selector).getBoundingClientRect();
        return [selector, { x: box.x, y: box.y, width: box.width, height: box.height }];
      }),
    ));
    const waitState = state => page.locator(`.writer-action-row[data-state="${state}"]`).waitFor();
    const assertAdjacentRecovery = async () => {
      const geometry = await page.locator('.writer-issue-row').evaluate(el => {
        const line=el.querySelector('.writer-status-line').getBoundingClientRect();
        const title=el.querySelector('.writer-status-title').getBoundingClientRect();
        const actions=el.querySelector('.writer-status-actions').getBoundingClientRect();
        const button=el.querySelector('.writer-status-actions button').getBoundingClientRect();
        return { gap:actions.left-line.right, center:(button.top+button.height/2)-(title.top+title.height/2), overflow:el.scrollWidth-el.clientWidth };
      });
      assert.ok(Math.abs(geometry.gap-12)<=1 && Math.abs(geometry.center)<=1 && geometry.overflow<=1,
        `problem and recovery sit immediately side by side: ${JSON.stringify(geometry)}`);
    };
    try {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await waitState('ready');
      assert.equal(await start.count(), 0, 'no start before file selection, including accessibility');
      await page.setInputFiles('#meeting-file-input', homeAudioFixture());
      await page.getByLabel('회의 제목', { exact: true }).fill('');
      await start.click();
      await waitState('required-fields');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'meeting-title');
      await page.getByLabel('회의 제목', { exact: true }).fill('시작 동작 확인');
      await page.getByLabel('회의 목적', { exact: true }).fill('필요한 다음 행동만 보여주기');
      await waitState('ready');
      const stable = await anchors();
      await start.focus();
      mode = 'missing';
      await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
      await waitState('models-missing');
      assert.equal(await start.count(), 0);
      await page.waitForFunction(() => document.activeElement?.id === 'writer-local-engine-requirement');
      await page.locator('.writer-upload-section').getByRole('button', { name: '음성 인식 모델 받기', exact: true }).click();
      await page.getByRole('progressbar', { name: '음성 인식 모델 받기 진행률' }).waitFor();
      assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0);
      mode = 'ready';
      await page.clock.runFor(6_000);
      await waitState('ready');
      downloading = false;
      assert.equal(await start.evaluate(el => el === document.activeElement), true);
      assert.deepEqual(await anchors(), stable, 'model recovery keeps shared surfaces still');
      mode = 'error';
      await page.evaluate(() => window.dispatchEvent(new Event('analysis:settings-updated')));
      await page.clock.runFor(47_000);
      await waitState('readiness-error');
      assert.equal(await start.count(), 0);
      await page.locator('.writer-action-row').getByRole('button', { name: '문제해결', exact: true }).waitFor();
      await assertAdjacentRecovery();
      const errorLayout = await anchors();
      assert.deepEqual(errorLayout['.writer-privacy'], stable['.writer-privacy'], 'recovery keeps privacy in place');
      assert.ok(errorLayout['.writer-action-buttons'].y >= stable['.writer-action-buttons'].y + 56,
        'a visible error has room for its status and gap');
      mode = 'ready';
      await page.clock.runFor(6_000);
      await waitState('ready');
      await start.waitFor();
      await page.getByRole('button', { name: 'weekly-meeting.wav 제거', exact: true }).click();
      assert.equal(await start.count(), 0);
      await waitState('required-fields');
      assert.deepEqual((await anchors())['.writer-privacy'], stable['.writer-privacy']);
      await page.setInputFiles('#meeting-file-input', homeAudioFixture());
      await waitState('ready');
      assert.deepEqual(await anchors(), stable, 'restoring the file closes the missing-file message');
      assert.equal(analysisRequests, 0, 'validation and recovery never start analysis');
      console.log(`ok - start visibility, recovery, focus and stable layout at ${width}px`);
    } finally { await page.close(); }
  }
};

const run = async () => {
  if (process.env.NEW_RECORD_HOME_SCENARIO === 'capture') {
    assert.ok(process.env.APP_URL, 'Capture requires APP_URL pointing to a caller-owned server.');
  }
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  try {
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'first-screen') {
      await runEmptyHomeScene(browser);
      await runIHomeLayoutScene(browser);
      return;
    }
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'start-visibility') {
      await runStartVisibilityScene(browser);
      return;
    }
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'capture') {
      await runEmptyHomeCapture(browser);
      return;
    }
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'processing-help') {
      await runPrivacyNoteWithoutEngineScene(browser);
      return;
    }
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'analysis-entry') {
      await runAnalysisEntryPointScene(browser);
      return;
    }
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'engine-down-delete') {
      await runEngineDownDeleteScene(browser);
      return;
    }
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'i-layout') {
      await runIHomeLayoutScene(browser);
      return;
    }
    if (process.env.NEW_RECORD_HOME_SCENARIO === 'sidebar-recovery') {
      await runSidebarListScene(browser);
      await runRecoveryScene(browser);
      await runPendingCancellationLockScene(browser);
      return;
    }
    await runEmptyHomeScene(browser);
    await runIHomeLayoutScene(browser);
    await runSidebarListScene(browser);
    await runRecoveryScene(browser);
    await runPendingCancellationLockScene(browser);
    await runAnalysisEntryPointScene(browser);
    await runPrivacyNoteWithoutEngineScene(browser);
    await runEngineDownDeleteScene(browser);
  } finally {
    await browser.close();
    await stopServer(server);
  }
};

run().catch(error => {
  console.error(error);
  process.exit(1);
});
