import assert from 'node:assert/strict';

export const edited = {
  summary: '발언자 표기와 화자 구분을 검토했습니다. 신제품 출시는 금요일에 다시 논의합니다.',
  decisions: ['검수 후 출시일을 정합니다.'],
  actions: ['금요일까지 검수표를 공유합니다.'],
};

const button = (page, name) => page.getByRole('button', { name, exact: true });
const field = (page, name) => page.getByRole('textbox', { name, exact: true });

export async function chooseRevision(page, name) {
  await button(page, '요약 이력').click();
  const panel = page.getByRole('dialog', { name: '요약 이력' });
  await panel.getByText(name, { exact: true }).click();
  await panel.waitFor({ state: 'hidden' });
}

export async function editSummary(page, capture = async () => {}) {
  const open = button(page, '전체 요약 편집');
  const dialog = page.getByRole('dialog', { name: '전체 요약 편집' });
  await open.click();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await open.evaluate(node => node === document.activeElement), true);
  await open.click();
  const summary = field(dialog, '전체 요약');
  const original = await summary.inputValue();
  await summary.fill('취소할 편집');
  await page.keyboard.press('Escape');
  await button(dialog, '계속 편집').click();
  assert.equal(await summary.inputValue(), '취소할 편집');
  await button(dialog, '취소').click();
  await button(dialog, '변경 버리기').click();
  await open.click();
  assert.equal(await summary.inputValue(), original);
  await summary.fill(' ');
  await button(dialog, '저장').click();
  await dialog.getByRole('alert').waitFor();
  await summary.fill(edited.summary);
  for (const [label, value] of [['결정사항', edited.decisions[0]], ['할 일', edited.actions[0]]]) {
    await button(dialog, label + ' 추가').click();
    await button(dialog, '저장').click();
    await dialog.getByText(/빈 항목에/).waitFor();
    await field(dialog, label + ' 2').fill(value);
    await button(dialog, label + ' 1 삭제').click();
    assert.equal(await field(dialog, label + ' 1').inputValue(), value);
  }
  await capture('editor');
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/sync-record')),
    button(dialog, '저장').click(),
  ]);
  assert.equal(response.ok(), true);
  const body = response.request().postDataJSON();
  for (const [key, value] of Object.entries(edited)) assert.deepEqual(body[key], value);
  assert.equal(body.transcriptEditMeta.summaryEdited, true);
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText(edited.summary, { exact: true }).first().waitFor();
  await page.getByRole('tab', { name: '보고서', exact: true }).click();
  await page.getByText('이전 정리 내용이나 양식으로 만든 보관용 보고서입니다.').waitFor();
  await page.getByRole('tab', { name: '기록 정리', exact: true }).click();
}

export async function regenerateSummary(page, capture = async () => {}) {
  const run = button(page, '전체 요약 다시 정리');
  let requests = 0;
  await page.route('**/generate-summary', route => {
    requests++;
    const body = route.request().postDataJSON();
    assert.equal(body.summary, edited.summary);
    assert.equal(body.preserveUserSummary, true);
    assert.equal(body.replaceEditedSummary, undefined);
    return requests === 1
      ? route.fulfill({ status: 503, json: { detail: '생성 실패' } })
      : route.fulfill({ json: { summary: '교체한 새 AI 요약', decisions: [], actions: [],
        generation_status: { summary: 'completed' } } });
  });
  const dialog = page.getByRole('alertdialog', { name: '전체 요약을 다시 정리할까요?' });
  await run.click();
  await dialog.getByText(/사용자 작성본은 그대로/).waitFor();
  await capture('replace');
  await button(dialog, '취소').click();
  assert.equal(requests, 0);
  for (const success of [false, true]) {
    await run.click();
    await dialog.getByText(/사용자 작성본은 그대로/).waitFor();
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/generate-summary')),
      button(dialog, '다시 정리').click()]);
    await run.waitFor();
    await page.getByText(edited.summary, { exact: true }).first().waitFor();
    await chooseRevision(page, 'AI 작성본');
    await page.getByText(success ? '교체한 새 AI 요약' : '기록 정리 저장 범위를 확인합니다.', { exact: true }).first().waitFor();
    await page.getByText(/로컬 AI가 내용을/).first().waitFor();
    await button(page, '현재로 돌아가기').click();
  }
  assert.equal(requests, 2);
}
