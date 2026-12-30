import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';

const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)), configLoader: 'native', logLevel: 'error',
  cacheDir: fileURLToPath(new URL('../../.tmp/tabs-vite', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, open: false, hmr: false },
});
let browser;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  browser = await chromium.launch();
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  context.setDefaultTimeout(7000);
  context.setDefaultNavigationTimeout(60000);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: url.pathname.endsWith('/sync-record') ? 200 : 503, json: {} });
    if (url.origin + '/' !== origin || url.pathname.startsWith('/downloads')) return route.abort();
    return route.continue();
  });
  const a = await context.newPage(), b = await context.newPage();
  for (const page of [a,b]) page.on('pageerror', e => console.error(e.message));
  await a.goto(origin + '@vite/client');
  await a.evaluate(async () => {
    const { addMeeting } = await import('/src/meetingRepository.ts');
    for (const id of ['x','y']) await addMeeting({
      id, jobId: id, title: '시험회의' + id, date: '2026-12-30', meetingPurpose: '기존 목적',
      participants: '김, 이', summary: '기본 요약', sourceFile: 'test.mp4', speakerLabels: {},
      segments: [1,2].map(i => ({ start: '00:00:0' + i, end: '00:00:0' + (i+1), speaker: '화자'+i, text:'내용'+i })),
    });
  });
  const read = (page, id='x') => page.evaluate(async id => (await import('/src/meetingRepository.ts')).getMeetingById(id), id);
  const open = async page => {
    const record = await read(a);
    await page.goto(origin + '?view=minutes');
    await page.getByText(record.title, {exact:true}).first().click();
    await page.locator('.meeting-detail-title').waitFor();
  };
  const button = (page,name) => page.getByRole('button',{name, exact:true});
  const edit = async (page, name, value) => {
    await button(page,'회의 정보 수정').click();
    await page.getByRole('textbox',{name,exact:true}).fill(value);
  };
  const save = page => page.locator('.meeting-detail-actions').getByText('저장',{exact:true}).click();
  const done = page => button(page,'회의 정보 수정').waitFor();
  await open(a);
  await open(b);
  await edit(b,'회의 목적','B 목적');
  await edit(a,'회의 제목','A 제목');
  await save(a);
  await done(a);
  await save(b);
  await done(b);
  assert.equal((await read(b)).title,'A 제목');
  assert.equal((await read(a)).meetingPurpose,'B 목적');
  console.log('metadata merge passed');
  await edit(b,'회의 제목','B 변경');
  await edit(a,'회의 제목','A 변경');
  await save(a);
  await done(a);
  await save(b);
  await button(b,'편집 계속').click();
  assert.equal(await b.getByRole('textbox',{name:'회의 제목',exact:true}).inputValue(),'B 변경');
  assert.equal((await read(b)).title,'A 변경');
  await save(b);
  await button(b,'내 수정 저장').click();
  await done(b);
  assert.equal((await read(a)).title,'B 변경');
  assert.equal((await read(a,'y')).title,'시험회의y');
  console.log('conflict, keep draft and explicit overwrite passed');
  for (const page of [a,b]) {
    await page.getByRole('tab',{name:'대화록',exact:true}).click();
    await button(page,'편집').click();
    await page.locator('.script-edit-textarea').nth(page===a?0:1).fill(page===a?'A 문장':'B 문장');
  }
  for (const page of [a,b]) {
    await button(page,'저장').click();
    await button(page,'편집').waitFor();
  }
  assert.deepEqual((await read(a)).editedDisplaySegments.map(s=>s.text),['A 문장','B 문장']);
  console.log('transcript passed');
  await button(a,'원본 복원').click();
  await button(a,'원본으로 되돌리기').click();
  await a.getByText(/회의 기록이 변경되었습니다/).first().waitFor();
  assert.equal((await read(a)).editedDisplaySegments[1].text,'B 문장');

  for (const page of [a,b]) {
    await button(page,'참석자 이름 변경').click();
    await page.locator('.speaker-label-field input').nth(page===a?0:1).fill(page===a?'이름A':'이름B');
  }
  for (const page of [a,b]) {
    await button(page,'참석자 이름 저장').click();
    await button(page,'참석자 이름 변경').waitFor();
  }
  await button(b,'참석자 이름 변경').click();
  assert.deepEqual(await b.locator('.speaker-label-field input').evaluateAll(nodes=>nodes.map(n=>n.value)),['이름A','이름B']);
  console.log('speaker merge and reopen passed');
  await edit(a,'회의 제목','삭제 전 초안');
  await b.evaluate(async () => (await import('/src/meetingRepository.ts')).deleteMeeting('x'));
  await save(a);
  await a.getByText(/수정할 회의록을 찾을 수 없습니다/).first().waitFor();
  assert.equal(await read(b),undefined);
  await b.evaluate(async () => (await import('/src/meetingRepository.ts')).addMeeting({
    id:'x', jobId:'x', title:'복원된 회의', date:'2026-12-30', restoredFromBackup:true,
  }));
  await save(a);
  await a.getByText(/회의 기록이 변경되었습니다/).first().waitFor();
  assert.equal((await read(b)).title,'복원된 회의');
  console.log('stale revert, delete and restore passed');

  for (const mode of ['focus', 'interval', 'same-job', 'read-failure', 'read-failure-edit', 'read-failure-delete']) {
    const readFailure = mode.startsWith('read-failure');
    await a.evaluate(async mode => {
      const m = await import('/src/analysisResumeDrafts.ts');
      const seed = id => ({jobId:mode+id, title:mode === 'read-failure' && id === 'X' ? '합성 회의 분석 초안' : '테스트',
        date:'2026-12-30', participants:'',
        sourceFilename:'test.wav', sourceSize:42, sourceLastModified:1,
        createdAt:new Date().toISOString(), updatedAt:new Date().toISOString(), status:'stopped'});
      m.upsertAnalysisResumeDraft(seed('X'));
      m.upsertAnalysisResumeDraft(seed('Z'));
    }, mode);
    await a.evaluate(async ({ mode, readFailure }) => {
      const m = await import('/src/analysisResumeDrafts.ts');
      const original = m.getAnalysisResumeDraft(mode+'X');
      const method = readFailure ? 'getItem' : 'setItem';
      window.originalStorageMethod = Storage.prototype[method];
      Storage.prototype[method] = function(key, ...args) {
        if (key === 'analysisResumeDrafts') throw new Error('simulated storage failure');
        return window.originalStorageMethod.call(this, key, ...args);
      };
      if (m.updateAnalysisResumeDraft(mode+'X', existing => ({...(existing ?? original), status:'failed'}))) {
        throw new Error('expected failure');
      }
    }, { mode, readFailure });
    await b.evaluate(async mode => {
      const m = await import('/src/analysisResumeDrafts.ts');
      m.upsertAnalysisResumeDraft({...m.getAnalysisResumeDraft(mode+'Z'),jobId:mode+'Y'});
      m.removeAnalysisResumeDraft(mode+'Z');
      if (mode === 'same-job' || mode === 'read-failure-delete') m.removeAnalysisResumeDraft(mode+'X');
      if (mode === 'read-failure-edit') m.upsertAnalysisResumeDraft({...m.getAnalysisResumeDraft(mode+'X'), status:'completed'});
    }, mode);
    await a.evaluate(({ mode, readFailure }) => {
      Storage.prototype[readFailure ? 'getItem' : 'setItem'] = window.originalStorageMethod;
      if (mode !== 'interval') window.dispatchEvent(new Event('focus'));
    }, { mode, readFailure });
    const until = Date.now()+16000;
    while (await a.evaluate(async () => (await import('/src/analysisResumeDrafts.ts')).hasPendingAnalysisResumeDraftPersistence())) {
      if (Date.now()>until) throw new Error('pending retry: '+mode);
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    const state = await b.evaluate(mode => JSON.parse(localStorage.analysisResumeDrafts)
      .filter(item=>item.jobId.startsWith(mode)).map(item=>item.jobId.slice(-1)+item.status).sort(),mode);
    if (mode === 'read-failure') {
      const recovery = a.getByRole('button', { name: /^이어서 할 분석 \d+건$/ });
      if (await recovery.getAttribute('aria-expanded') === 'false') await recovery.click();
      const card = a.getByRole('button', { name: /^합성 회의 분석 초안/ });
      await card.getByText(state.includes('Xfailed') ? '실패' : '중단됨', { exact: true }).waitFor();
      if (process.env.QA_OUTPUT_DIR) {
        await card.screenshot({ path: resolve(process.env.QA_OUTPUT_DIR, 'resume-draft-after-read-failure.png'), animations: 'disabled' });
      }
    }
    const expected = mode === 'same-job' || mode === 'read-failure-delete' ? ['Ystopped']
      : [mode === 'read-failure-edit' ? 'Xcompleted' : 'Xfailed', 'Ystopped'];
    assert.deepEqual(state, expected, mode);
    console.log(mode,'retry passed');
  }
  for (const change of ['edit', 'delete']) {
    const persisted = await a.evaluate(async change => {
      const m = await import('/src/analysisResumeDrafts.ts');
      const key = 'analysisResumeDrafts';
      const base = { ...m.getAnalysisResumeDraft('focusX'), jobId: 'single-read-failure', status: 'stopped' };
      m.upsertAnalysisResumeDraft(base);
      // Commit a competing change just before this tab's first read, before it can handle a storage event.
      const drafts = JSON.parse(localStorage.getItem(key)).filter(draft => draft.jobId !== base.jobId);
      if (change === 'edit') drafts.push({ ...base, title: '다른 탭에서 완료', status: 'completed' });
      localStorage.setItem(key, JSON.stringify(drafts));
      const get = Storage.prototype.getItem;
      let failed = false;
      Storage.prototype.getItem = function (requested) {
        if (requested === key && !failed) {
          failed = true;
          throw new Error('first read failed');
        }
        return get.call(this, requested);
      };
      try {
        m.updateAnalysisResumeDraft(base.jobId, existing => ({ ...(existing ?? base), status: 'failed' }));
      } finally {
        Storage.prototype.getItem = get;
      }
      return m.getAnalysisResumeDraft(base.jobId)?.status;
    }, change);
    assert.equal(persisted, change === 'edit' ? 'completed' : undefined, 'the first recovered read preserves the competing change');
  }
  console.log('single read failure preserves a competing edit or removal');
  const deletes = [];
  a.on('request',r=>{ if(r.method()==='DELETE') deletes.push(r.url()); });
  const guarded = await a.evaluate(async () => {
    const m = await import('/src/analysisResumeDrafts.ts');
    const cleanup = await import('/src/meetingDeletion.ts');
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function(key) {
      if (key==='analysisResumeDrafts') throw new Error('simulated read failure');
      return get.call(this,key);
    };
    try {
      cleanup.queuePendingMeetingOutputCleanup('focusY');
      await cleanup.flushPendingMeetingOutputCleanups();
      return [m.removeAnalysisResumeDraft('focusY'),cleanup.listPendingMeetingOutputCleanups().includes('focusY')];
    } finally { Storage.prototype.getItem = get; }
  });
  assert.deepEqual(guarded,[false,true]);
  assert.deepEqual(deletes,[]);
  await b.reload();
  assert.equal((await read(b,'y')).title,'시험회의y');
  assert.equal(await b.evaluate(async () => (await import('/src/analysisResumeDrafts.ts')).getAnalysisResumeDraft('focusX').status),'failed');
  console.log('failed read blocks cleanup and reload passed');
} finally {
  await browser?.close();
  await server.close();
}
