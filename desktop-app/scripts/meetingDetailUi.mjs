export async function selectOrganizeView(page, view) {
  const settings = page.getByRole('button', { name: '정리 설정', exact: true });
  const wasOpen = await settings.getAttribute('aria-expanded') === 'true';
  if (!wasOpen) await settings.click();
  await page.getByRole('combobox', { name: '정리 보기', exact: true }).selectOption(view);
  if (!wasOpen) await settings.click();
}
