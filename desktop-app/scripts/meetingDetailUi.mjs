const organizeViewNames = { summary: '전체 요약', topics: '주제별 정리', speakers: '참석자별 정리' };

export const completedAnalysis = page => page.getByLabel('분석 상태', { exact: true })
  .locator('.meeting-process-row').filter({ has: page.getByText('전체 분석', { exact: true }) })
  .getByRole('img', { name: '완료', exact: true });

export async function selectOrganizeView(page, view) {
  const name = `정리 보기 · ${organizeViewNames[view]}`;
  await page.getByRole('button', { name, exact: true }).click();
  await page.getByRole('button', { name, exact: true, pressed: true }).waitFor();
}

export const reportTemplateTrigger = page => page.getByRole('button', { name: /^보고 양식 · / });

export async function selectReportTemplate(page, name) {
  await reportTemplateTrigger(page).click();
  await page.getByRole('menu', { name: '보고 양식', exact: true }).getByRole('menuitemradio', { name, exact: true }).click();
}

export async function openReportTemplateManagement(page) {
  await reportTemplateTrigger(page).click();
  if (await page.getByRole('menu', { name: '보고 양식', exact: true }).isVisible()) {
    await page.getByRole('menuitem', { name: '양식 관리', exact: true }).click();
  }
  return page.getByRole('menu', { name: '양식 관리', exact: true });
}
