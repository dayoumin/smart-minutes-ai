import assert from 'node:assert/strict';
import { LOCAL_ENGINE_NAME } from '../src/brand.ts';
import { speechChoices } from '../src/writerSpeechChoices.ts';
import { LOCAL_ENGINE_APP_NAME, LOCAL_ENGINE_DATA_FOLDER, LOCAL_ENGINE_MODELS_FOLDER } from '../src/localEngineRemoval.ts';
import { createServer } from 'node:http';
import { readFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPlainModelSearchStatus } from './modelSearchUi.mjs';

await import('./playwrightBrowsers.mjs'); // This project's browser cache; keep it before Playwright.
const { chromium } = await import('playwright');
const root = fileURLToPath(new URL('../storybook-static', import.meta.url));
const output = process.env.QA_OUTPUT_DIR ?? fileURLToPath(new URL('../../.tmp/storybook-check', import.meta.url));
const scope = process.argv[2] ?? process.env.STORYBOOK_CHECK_SCOPE ?? 'all';
const groups = scope.split(',');
const full = scope === 'all';
const includes = group => full || groups.includes(group);
const downloadActionsOnly = scope === 'download-actions';
const iconActionsOnly = scope === 'icon-actions';
assert.ok(full || downloadActionsOnly || iconActionsOnly ||
    groups.every(group => ['settings', 'archive', 'detail', 'writer'].includes(group)), 'Unknown Storybook scope: ' + scope);
console.log('Storybook scope:', scope);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png' };
await stat(resolve(root, 'index.json')); // Run storybook:build first; never reuse another session's server.
await mkdir(output, { recursive: true });
const server = createServer(async (req, res) => {
    try {
        const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
        const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
        if (!path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
        const body = await readFile(path);
        res.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
});
let browser;
const results = [];
const layouts = [];
try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const index = await (await fetch(`${origin}/index.json`)).json();
    const required = ['common-button--primary', 'common-feedback--recovery', 'common-progress--beginning', 'common-icon-action--download-action',
        'common-icon-action--search-submit', 'common-icon-action--navigation-and-copy', 'writer-help--close-actions', 'meeting-detail--transcript',
        'settings-screen--multiple-speech-models', 'settings-screen--speech-removal', 'settings-screen--model-search-empty', 'settings-screen--model-search-unavailable',
        'settings-screen--model-search-needs-update',
        'common-feedback--transient', 'common-feedback--failed-action', 'common-feedback--repeated-failure', 'common-feedback--saved-file',
        'common-icon-action--selection', 'meeting-archive--selection',
        'meeting-archive--meeting-management', 'meeting-archive--full-archive', 'meeting-archive--read-failure',
        ...['ready', 'slow-selection', 'missing', 'downloading', 'paused', 'failed', 'runtime-missing', 'loading', 'normalization-off', 'paginated', 'engine-removal-guide'].map(name => `settings-screen--${name}`)];
    for (const id of required) assert.ok(index.entries[id], `registered story: ${id}`);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const escaped = [];
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || url.pathname.startsWith('/api/')) {
            escaped.push(url.href);
            return route.abort(); // A broken fixture still cannot contact the real engine.
        }
        return route.continue();
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // Every explanation follows useTooltip: the mouse takes away what it opened, keyboard focus holds it.
    const assertTooltipRule = async (trigger, hint, { pinsOnClick = false } = {}) => {
        const leave = () => page.mouse.move(0, 0);
        const reset = async () => {
            await leave();
            await page.evaluate(() => document.activeElement?.blur());
            await hint.waitFor({ state: 'hidden' });
        };
        await reset();
        await trigger.hover();
        await hint.waitFor();
        await leave();
        await hint.waitFor({ state: 'hidden', timeout: 2000 });
        await page.keyboard.press('Shift');
        await trigger.focus();
        await hint.waitFor();
        await trigger.hover();
        await leave();
        await page.waitForTimeout(250);
        assert.equal(await hint.isVisible(), true, 'keyboard focus holds the explanation while the mouse passes');
        await page.keyboard.press('Escape');
        await hint.waitFor({ state: 'hidden' });
        await trigger.hover();
        await hint.waitFor();
        await leave();
        await hint.waitFor({ state: 'hidden', timeout: 2000 });
        await reset();
        // Focus that moves on before the screen is drawn again leaves nothing open.
        await page.keyboard.press('Shift');
        await trigger.evaluate(element => { element.focus(); element.blur(); });
        await page.waitForTimeout(250);
        assert.equal(await hint.count(), 0, 'focus that only passes through leaves no explanation behind');
        if (pinsOnClick) {
            await reset();
            await trigger.click();
            await leave();
            await page.waitForTimeout(250);
            assert.equal(await hint.isVisible(), true, 'a click keeps the help open for reading');
            await page.mouse.click(2, 2);
            await hint.waitFor({ state: 'hidden' });
        }
        await reset();
    };
    const visit = async id => {
        await page.goto(`${origin}/iframe.html?id=${id}&viewMode=story`, { waitUntil: 'domcontentloaded', timeout: 60000 });
        // A fixed dialog (or a portal) can leave the story root with zero height.
        if (id.startsWith('meeting-archive--') && id !== 'meeting-archive--backup') {
            await page.getByRole('dialog', { name: id === 'meeting-archive--meeting-management'
                ? 'PC에서 회의록 복구' : '회의록 검색', exact: true }).waitFor();
        } else await page.locator('#storybook-root').waitFor();
    };
    const summaryPicker = page.getByRole('button', { name: '요약 모델 선택', exact: true });
    const openSummary = async () => {
        if (await summaryPicker.getAttribute('aria-expanded') !== 'true') await summaryPicker.click();
    };
    const assertModelActionIcon = async (button, icon) => {
        await button.waitFor();
        assert.deepEqual(await button.evaluate(el => [el.offsetWidth, el.offsetHeight, getComputedStyle(el).borderWidth, el.innerText.trim()]),
            [32, 32, '0px', '']);
        assert.equal(await button.locator(`svg.lucide-${icon}`).count(), 1);
    };
    if (includes('settings')) {
        await visit('settings-screen--settings-retry');
        await page.getByText('설정을 다시 확인하는 중입니다.', { exact: true }).waitFor();
        const retrySettings = page.getByRole('button', { name: '다시 확인', exact: true });
        assert.equal(await retrySettings.count(), 0, 'the first failure waits for the automatic retry');
        await page.getByText('일부 설정을 불러오지 못했습니다.', { exact: true }).waitFor({ timeout: 10000 });
        assert.equal(await page.locator('.settings-toast-slot').count(), 0);
        const recoveryTip = page.getByText('연결 프로그램이 실행 중인지 확인한 뒤 ‘다시 확인’을 눌러 주세요.', { exact: true });
        assert.equal(await recoveryTip.isVisible(), false);
        await page.getByText('해결 방법', { exact: true }).click();
        await recoveryTip.waitFor();
        await retrySettings.click();
        await retrySettings.waitFor({ state: 'hidden' });
        await page.getByRole('checkbox', { name: '음량 자동 보정' }).and(page.locator(':enabled')).waitFor();
        results.push({ story: 'settings-screen--settings-retry', passed: true });
        await visit('settings-screen--multiple-speech-models');
        await summaryPicker.getByText('gemma4:e2b').waitFor();
        await page.locator('#settings-analysis-title').click();
        const dialog = page.locator('.settings-dialog');
        for (const width of [1000, 772, 620, 540]) {
            await page.setViewportSize({ width, height: 720 });
            await page.evaluate(() => document.fonts.ready);
            const bounds = await dialog.boundingBox();
            assert.equal(bounds.width, Math.min(740, width - 32), 'settings width respects the cap and side margins');
            assert.equal(bounds.x, (width - bounds.width) / 2, 'settings stays centered');
            const header = dialog.locator('.settings-dialog-header');
            assert.equal(await header.evaluate(el => getComputedStyle(el).borderBottomWidth), '0px');
            assert.equal((await header.boundingBox()).height, 48);
            const title = await dialog.locator('#settings-analysis-title').boundingBox();
            assert.ok(title.y - bounds.y >= 49 && title.y - bounds.y <= 57, 'analysis follows the compact header');
            assert.ok(await dialog.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth), 'settings fits without horizontal scrolling');
            const storage = await page.locator('#settings-storage-title').boundingBox();
            await dialog.screenshot({ path: resolve(output, 'summary-closed-' + width + '.png') });
            await openSummary();
            await page.getByRole('textbox', { name: '요약 모델 검색' }).waitFor();
            assert.deepEqual(await page.locator('#settings-storage-title').boundingBox(), storage);
            await dialog.screenshot({ path: resolve(output, 'summary-open-' + width + '.png') });
            const iconMetrics = async selector => page.locator(selector).evaluate(root => {
                const metric = action => {
                    const button = root.querySelector('.settings-model-icon' + action);
                    const box = button.getBoundingClientRect();
                    const icon = button.querySelector('svg').getBoundingClientRect();
                    const css = getComputedStyle(button);
                    return [box.width, box.height, icon.width, icon.height, root.getBoundingClientRect().right - box.right, css.color, css.borderWidth];
                };
                return [metric(':not(.settings-model-delete)'), metric('.settings-model-delete')];
            });
            const summaryIcons = await iconMetrics('#settings-summary-options');
            for (const icon of summaryIcons) {
                assert.deepEqual(icon.slice(0, 4), [32, 32, 16, 16]);
                assert.equal(icon[6], '0px');
            }
            await page.keyboard.press('Escape');
            assert.equal(await summaryPicker.getAttribute('aria-expanded'), 'false');
            const speech = page.getByRole('button', { name: '음성 인식 모델 선택', exact: true });
            await speech.click();
            await dialog.screenshot({ path: resolve(output, 'speech-open-' + width + '.png') });
            assert.deepEqual(await iconMetrics('#settings-speech-model-options'), summaryIcons);
            await page.locator('#settings-analysis-title').click();
        }
        await openSummary();
        await page.getByText('gemma4:e4b', { exact: true }).click();
        await summaryPicker.getByText('gemma4:e4b').waitFor();
        await page.locator('#settings-summary-options').waitFor({ state: 'hidden' });
        await openSummary();
        await page.locator('#settings-analysis-title').click();
        assert.equal(await summaryPicker.getAttribute('aria-expanded'), 'false');
        await page.setViewportSize({ width: 1360, height: 900 });
        results.push({ story: 'summary-picker', passed: true });
    }
    if (iconActionsOnly || includes('archive') || includes('settings') || includes('writer') || includes('detail')) {
        const assertIconAction = async (action, name) => {
            await action.waitFor();
            assert.equal((await action.innerText()).trim(), '', `${name} is visually icon-only`);
            assert.equal(await action.locator('svg[aria-hidden="true"]').count(), 1, `${name} has a decorative icon`);
            const box = await action.boundingBox();
            assert.ok(Math.abs(box.width - 36) <= 1 && Math.abs(box.height - 36) <= 1, `${name} expected 36×36px, got ${box.width}×${box.height}px`);
        };
        if (iconActionsOnly || includes('archive')) {
            await visit('common-icon-action--selection');
            for (const [name, tooltip] of [['선택한 회의록 삭제', '삭제'], ['선택 취소', '취소']]) {
                const action = page.getByRole('button', { name, exact: true });
                await assertIconAction(action, name);
                if (name === '선택 취소') {
                    assert.equal(await action.evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
                    assert.ok(await action.evaluate(el => el.classList.contains('btn-ghost')));
                }
                await action.focus();
                await page.getByRole('tooltip', { name: tooltip, exact: true }).waitFor();
                await page.keyboard.press('Escape');
            }
            results.push({ story: 'common-icon-action--selection', passed: true });
        }
        if (full || iconActionsOnly) {
        await visit('common-icon-action--navigation-and-copy');
        for (const [name, tooltip] of [['메뉴', '메뉴 열기'], ['메뉴 닫기', '메뉴 닫기'], ['설정으로 돌아가기', '설정으로 돌아가기'], ['대화록 복사', '대화록 복사']]) {
            const action = page.getByRole('button', { name, exact: true });
            await assertIconAction(action, name);
            await action.focus();
            const explanation = page.getByRole('tooltip', { name: tooltip, exact: true });
            await explanation.waitFor();
            await page.keyboard.press('Escape');
            await explanation.waitFor({ state: 'hidden' });
            assert.ok(await action.evaluate(button => button === document.activeElement));
        }
        await page.getByRole('button', { name: '메뉴', exact: true }).hover();
        await page.getByRole('tooltip', { name: '메뉴 열기', exact: true }).waitFor();
        await page.getByRole('button', { name: '메뉴 닫기', exact: true }).focus();
        await page.getByRole('tooltip', { name: '메뉴 닫기', exact: true }).waitFor();
        await page.getByRole('tooltip', { name: '메뉴 열기', exact: true }).waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: '대화록 복사', exact: true }).hover();
        await page.getByRole('tooltip', { name: '대화록 복사', exact: true }).waitFor();
        assert.equal(await page.getByRole('tooltip').count(), 1);
        assert.ok(await page.getByRole('button', { name: '메뉴 닫기', exact: true }).evaluate(button => button === document.activeElement));
        await page.evaluate(() => {
            document.addEventListener('keydown', event => {
                if (event.key === 'Escape' && !event.defaultPrevented) document.body.dataset.escapeReached = 'true';
            }, { once: true });
        });
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('body').getAttribute('data-escape-reached'), 'true', 'a hovered tooltip does not trap Escape on a focused close action');
        await page.getByRole('tooltip').first().waitFor({ state: 'hidden' });
        // A clicked button keeps the focus, yet its explanation follows the mouse; one reached by keyboard stays explained.
        const copy = page.getByRole('button', { name: '대화록 복사', exact: true });
        const copyHint = page.getByRole('tooltip', { name: '대화록 복사', exact: true });
        await copy.click();
        await page.mouse.move(0, 0);
        await copy.hover();
        await copyHint.waitFor();
        await page.mouse.move(0, 0);
        await copyHint.waitFor({ state: 'hidden', timeout: 2000 });
        assert.equal(await copy.evaluate(el => el === document.activeElement), true, 'leaving with the mouse keeps the focus');
        const hoverAndLeave = async reason => {
            await copy.hover();
            await copyHint.waitFor();
            await page.mouse.move(0, 0);
            await copyHint.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => assert.fail(`the explanation stays open ${reason}`));
        };
        // A key pressed while the clicked button has the focus does not mean that it was reached by keyboard.
        for (const key of ['Escape', 'Shift', 'ArrowDown']) {
            await page.keyboard.press(key);
            await hoverAndLeave(`after a click and ${key}`);
        }
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await copyHint.waitFor();
        await copy.hover();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(250);
        assert.equal(await copyHint.isVisible(), true, 'a button reached by keyboard stays explained');
        await copy.click();
        await page.mouse.move(0, 0);
        await hoverAndLeave('after Tab and a click');
        await assertTooltipRule(copy, copyHint);

        }
        if (includes('settings') || iconActionsOnly) {
        await visit('common-icon-action--search-submit');
        const input = page.getByRole('textbox', { name: '요약 모델 검색', exact: true });
        const submit = page.getByRole('button', { name: '검색', exact: true });
        await assertIconAction(submit, '검색');
        assert.equal(await submit.isDisabled(), true, 'empty search is disabled');
        await input.fill('sample-catalog');
        await input.press('Enter');
        await page.getByText('검색 실행 1회', { exact: true }).waitFor();
        await submit.click();
        await page.getByText('검색 실행 2회', { exact: true }).waitFor();

        await page.setViewportSize({ width: 860, height: 720 });
        const resultsRegion = page.getByRole('region', { name: '요약 모델 검색 결과', exact: true });
        for (const [story, message] of [
            ['model-search-empty', '검색 결과가 없습니다.'],
            ['model-search-unavailable', '모델 검색을 불러오지 못했습니다.'],
            ['model-search-needs-update', `모델 검색을 사용하려면 ${LOCAL_ENGINE_NAME} 프로그램을 업데이트해 주세요.`],
        ]) {
            await visit(`settings-screen--${story}`);
            try {
                await assertPlainModelSearchStatus(resultsRegion, message);
            } catch (error) {
                await page.screenshot({ path: resolve(output, `${story}-failure.png`) });
                throw error;
            }
        }

        }
        if (includes('writer') || iconActionsOnly) {
        await page.setViewportSize({ width: 760, height: 420 });
        await visit('writer-help--close-actions');
        await page.getByRole('button', { name: /처리·보관 방식 자세히$/ }).locator('svg.lucide-shield-check').waitFor();
        for (const [entry, dialogName, closeName] of [['파일은 이 PC 밖으로 나가지 않습니다. 처리·보관 방식 자세히', '처리·보관 방식', '처리·보관 방식 닫기'], ['PC 버전 받기', 'PC 버전 받기', 'PC 버전 안내 닫기']]) {
            const trigger = page.getByRole('button', { name: entry, exact: true });
            await trigger.click();
            const dialog = page.getByRole('dialog', { name: dialogName, exact: true });
            const close = dialog.getByRole('button', { name: closeName, exact: true });
            await assertIconAction(close, closeName);
            assert.equal(await dialog.getByRole('button', { name: '닫기', exact: true }).count(), 0, 'no duplicate text close action');
            const readingStart = dialogName === '처리·보관 방식' ? dialog.getByRole('region', {name: '처리 방식 안내 내용'}) : dialog.getByRole('heading', {name: dialogName, exact: true});
            await readingStart.and(page.locator(':focus')).waitFor();
            assert.equal(await page.getByRole('tooltip').count(), 0, 'opening help puts focus on the contents without showing a tooltip');
            // Icons explain themselves to someone moving by keyboard, not after a mouse click.
            await page.keyboard.press('Tab');
            await close.focus();
            await page.getByRole('tooltip', { name: '닫기', exact: true }).waitFor();
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
            await trigger.and(page.locator(':focus')).waitFor();
        }

        }
        if (includes('detail') || iconActionsOnly) {
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
        await page.setViewportSize({ width: 1000, height: 720 });
        if (includes('detail')) {
            await visit('meeting-detail--transcript-processing');
            const loader = page.getByText('대화록을 만들고 있습니다.', { exact: true }).locator('..').locator('svg');
            await loader.waitFor();
            const animationName = () => loader.evaluate(element => getComputedStyle(element).animationName);
            await page.emulateMedia({ reducedMotion: 'no-preference' });
            assert.equal(await animationName(), 'spin');
            await page.emulateMedia({ reducedMotion: 'reduce' });
            assert.equal(await animationName(), 'none');
            await page.emulateMedia({ reducedMotion: 'no-preference' });
            results.push({ story: 'meeting-detail--transcript-processing', passed: true });
        }
        await visit('meeting-detail--transcript');
        const save = page.getByRole('button', { name: '대화록 TXT 저장', exact: true });
        await assertIconAction(save, '대화록 TXT 저장');
        assert.equal(await save.locator('svg.lucide-download').count(), 1, 'transcript export uses the download icon');
        const copy = page.getByRole('button', { name: '대화록 복사', exact: true });
        await assertIconAction(copy, '대화록 복사');
        await copy.click();
        await page.getByText('편집용 대화록을 복사했습니다.', { exact: true }).waitFor();
        assert.ok((await page.evaluate(() => navigator.clipboard.readText())).trim().length > 0);
        }
        results.push({ story: 'icon-actions', scope, passed: true });
    }
    if (!iconActionsOnly) {
    const measure = () => page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(resolve));
        const rect = selector => {
            const box = document.querySelector(selector).getBoundingClientRect();
            return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
        };
        return {
            dialog: rect('.settings-dialog'), header: rect('.settings-save-state'),
            close: rect('[aria-label="설정 닫기"]'), analysis: rect('#settings-analysis-title'),
            device: rect('#settings-analysis-device .settings-row-title'), speech: rect('.settings-analysis-model-status .settings-row-title'),
            summary: rect('#settings-summary-title'), search: rect('#settings-model-search'), storage: rect('#settings-storage-title'),
            speechActions: rect('.settings-analysis-model-status'), modelRow: rect('[data-model-name="gemma4:e4b"] .settings-model-controls'),
        };
    });
    const assertAnchors = (before, after, label) => {
        for (const key of ['header', 'close', 'analysis', 'device', 'speech', 'summary', 'search', 'storage', 'speechActions', 'modelRow']) {
            for (const axis of ['x', 'y', 'right']) assert.ok(Math.abs(before[key][axis] - after[key][axis]) <= 1, `${label}: ${key}.${axis} stays fixed (${before[key][axis]} → ${after[key][axis]})`);
        }
        assert.ok(Math.abs(before.dialog.height - after.dialog.height) <= 1, `${label}: progress uses reserved space`);
    };
    // These regressions exercise the production Settings component in isolated fixtures.
    // Check both edges and the icon, rather than only the formerly stable right edge.
    const actionGeometry = locator => locator.evaluate(button => {
        const box = button.getBoundingClientRect();
        const icon = button.querySelector('svg').getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height,
            iconX: icon.x + icon.width / 2, iconY: icon.y + icon.height / 2 };
    });
    const assertActionGeometry = (before, after, label) => {
        for (const key of Object.keys(before)) assert.ok(Math.abs(before[key] - after[key]) <= 1,
            `${label}: ${key} stays fixed (${before[key]} → ${after[key]})`);
        assert.equal(after.width, 32, 'download actions keep their square footprint');
    };
    // An undefined CSS variable once removed this ring without any error, so read the drawn outline itself.
    const assertFocusRing = async (locator, label) => {
        const ring = await locator.evaluate(element => {
            const style = getComputedStyle(element);
            return { active: element === document.activeElement, visible: element.matches(':focus-visible'), style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
        });
        assert.deepEqual({ active: ring.active, visible: ring.visible, style: ring.style }, { active: true, visible: true, style: 'solid' }, `${label}: keyboard focus draws a solid ring`);
        assert.ok(ring.width >= 2, `${label}: focus ring is at least 2px (${ring.width})`);
    };
    if (downloadActionsOnly || includes('settings')) for (const [width, height] of [[1360, 900], [860, 720]]) {
        await page.setViewportSize({ width, height });
        for (const key of ['Enter', 'Space']) {
            await visit('settings-screen--ready'); await openSummary();
            const download = page.getByRole('button', { name: 'gemma4:e4b AI 모델 받기', exact: true });
            await download.waitFor();
            const before = await measure();
            const geometry = await actionGeometry(download);
            await page.evaluate(() => {
                const fixtureFetch = window.fetch;
                window.__qaSummaryStopRequests = 0;
                window.fetch = (...args) => {
                    if (String(args[0]).includes('/api/models/ollama/pull/stop')) window.__qaSummaryStopRequests++;
                    return fixtureFetch(...args);
                };
            });
            await download.focus();
            await page.keyboard.press(key);
            const stop = page.getByRole('button', { name: 'gemma4:e4b 중지', exact: true });
            await stop.waitFor();
            assert.equal(await stop.evaluate(el => el === document.activeElement), true, `${key} start retains focus on stop`);
            assertActionGeometry(geometry, await actionGeometry(stop), 'start');
            assertAnchors(before, await measure(), 'keyboard summary start');
            await page.keyboard.press(key);
            await page.waitForFunction(() => document.querySelector('[aria-label="gemma4:e4b 중지"]')?.getAttribute('aria-disabled') === 'true');
            assert.equal(await stop.evaluate(el => el === document.activeElement), true, 'cancelling keeps keyboard focus');
            assert.deepEqual(await stop.evaluate(el => [getComputedStyle(el).borderWidth, getComputedStyle(el).backgroundColor]),
                ['0px', 'rgba(0, 0, 0, 0)'], 'pending stop remains a borderless icon');
            assertActionGeometry(geometry, await actionGeometry(stop), 'cancelling');
            await page.keyboard.press(key);
            await stop.dispatchEvent('click');
            assert.equal(await page.evaluate(() => window.__qaSummaryStopRequests), 1, 'cancelling rejects repeated keyboard and pointer activation');
            const resume = page.getByRole('button', { name: 'gemma4:e4b 이어받기', exact: true });
            await resume.waitFor();
            assert.equal(await resume.evaluate(el => el === document.activeElement), true, `${key} stop retains focus on resume`);
            assertActionGeometry(geometry, await actionGeometry(resume), 'pause');
            assertAnchors(before, await measure(), 'keyboard summary pause');
            // Re-enter: clicking closes the tooltip while the same button stays under the pointer.
            await page.mouse.move(0, 0);
            await resume.hover();
            await page.getByRole('tooltip', { name: '이어받기', exact: true }).waitFor();
            await page.keyboard.press('Escape');
            const next = await resume.evaluateHandle(button => {
                const controls = [...button.closest('[role="dialog"]').querySelectorAll('button, input, select, textarea, a[href], [tabindex]')]
                    .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0);
                return controls[controls.indexOf(button) + 1];
            });
            await page.keyboard.press('Tab');
            assert.equal(await next.evaluate(el => Boolean(el) && el === document.activeElement), true, 'Tab continues to the next enabled control');
            await openSummary();
            await page.keyboard.press('Shift');
            await resume.focus();
            await assertFocusRing(resume, 'summary model action');
            const choice = page.getByRole('radio', { name: 'gemma4:e2b 요약 모델로 선택', exact: true });
            await choice.focus();
            await assertFocusRing(choice, 'summary model choice');
            const diarizationSwitch = page.getByRole('checkbox', { name: '참석자 구분', exact: true });
            await diarizationSwitch.focus();
            await assertFocusRing(diarizationSwitch, 'settings switch');
            await openSummary();
            await resume.focus();
            await page.keyboard.press(key);
            await stop.waitFor();
            assert.equal(await stop.evaluate(el => el === document.activeElement), true, `${key} resume retains focus on stop`);
            assertActionGeometry(geometry, await actionGeometry(stop), 'resume');
            // Polling after focus moves elsewhere must not pull focus back to the action.
            const device = page.locator('#settings-analysis-device select');
            await device.focus();
            await page.waitForTimeout(2300);
            assert.equal(await device.evaluate(el => el === document.activeElement), true, 'background status keeps the current focus');
            await openSummary();
            await stop.click();
            await page.waitForFunction(() => document.querySelector('[aria-label="gemma4:e4b 중지"]')?.getAttribute('aria-disabled') === 'true');
            assert.equal(await stop.evaluate(el => el === document.activeElement), true, 'mouse stop keeps its own focus while cancelling');
            assert.equal(await stop.evaluate(el => getComputedStyle(el).borderWidth), '0px', 'hovering a pending stop keeps it borderless');
            await device.focus();
            await page.locator('[aria-label="gemma4:e4b 이어받기"]').waitFor({ state: 'attached' });
            assert.equal(await device.evaluate(el => el === document.activeElement), true, 'cancellation completion does not steal focus after the user moves');
            await page.mouse.move(0, 0);
            await openSummary();
            await resume.hover();
            await page.screenshot({ path: resolve(output, `summary-actions-${width}-${key}.png`) });
            results.push({ story: 'summary-download-keyboard-and-geometry', width, height, key, geometry,
                pausedGeometry: await actionGeometry(resume), passed: true });
        }
    }
    if (!downloadActionsOnly) {
    if (includes('writer')) {
        const originalViewport = page.viewportSize();
        const hint = page.getByRole('tooltip');
        const checkHint = async text => {
            await hint.waitFor();
            assert.equal(await hint.innerText(), text);
            const box = await hint.boundingBox();
            assert.ok(box.y >= 0 && box.x >= 0 && box.x + box.width <= page.viewportSize().width);
            await page.keyboard.press('Escape');
            await hint.waitFor({ state: 'hidden' });
        };
        await page.setViewportSize({ width: 422, height: 480 });
        for (const [id, label, fullName, action] of [
            ['resuming-nano', 'Nano', 'Transcribe 2 Nano', null],
            ['missing-resume-model', 'Nano · 미설치', 'Transcribe 2 Nano', '모델 설정'],
        ]) {
            await visit('writer-speech-model--' + id);
            const current = page.locator('.writer-model-current');
            await current.getByText(label, { exact: true }).waitFor();
            assert.equal(await page.getByRole('radio').count(), 0);
            assert.equal(await current.locator('svg').count(), id === 'missing-resume-model' ? 0 : 1);
            if (action === '모델 추가') {
                const add = page.getByRole('button', { name: action, exact: true });
                assert.equal((await add.boundingBox()).y, (await current.boundingBox()).y);
                assert.equal(await add.locator('svg').count(), 1);
            }
            if (action) await page.getByRole('button', { name: action, exact: true }).waitFor();
            else assert.equal(await page.locator('.writer-model-picker button').count(), 0);
            await current.hover();
            await checkHint(fullName);
            await current.focus();
            await checkHint(fullName);
            await assertTooltipRule(current, hint);
            results.push({ story: 'writer-speech-model--' + id, passed: true });
        }
        for (const [id, label] of [['whisper-only', 'Whisper'], ['nano-only', 'Nano'], ['both-installed', 'Nano'], ['with-transcribe', 'Nano']]) {
            await visit('writer-speech-model--' + id);
            const select = page.getByRole('combobox', { name: '음성 인식 모델' });
            await select.waitFor();
            assert.equal(await select.locator('option:checked').innerText(), label);
            assert.equal(await page.locator('svg.writer-model-select-check').count(), 1, 'the selected installed model has a check');
            if (id === 'with-transcribe' || id === 'both-installed') {
                await select.selectOption({ label: id === 'with-transcribe' ? 'Transcribe 2' : 'Whisper' });
                assert.notEqual(await select.inputValue(), 'cohere-transcribe-2.0-nano');
                assert.equal(await page.locator('svg.writer-model-select-check').count(), 1);
            }
            results.push({ story: 'writer-speech-model--' + id, passed: true });
        }
        await visit('writer-speech-model--unconfirmed-selection');
        const unconfirmedSelect = page.getByRole('combobox', { name: '음성 인식 모델' });
        await unconfirmedSelect.waitFor();
        assert.equal(await unconfirmedSelect.inputValue(), 'cohere-transcribe-2.0-nano');
        assert.equal(await page.locator('svg.writer-model-select-check').count(), 0);
        results.push({ story: 'writer-speech-model--unconfirmed-selection', passed: true });
        const picker = page.getByRole('group', { name: '음성 인식 모델' });
        const nano = picker.getByRole('radio', { name: 'Transcribe 2 Nano' });
        for (const [id, count] of [['three-installed', 3], ['four-installed', 4]]) {
            await visit('writer-speech-model--' + id);
            const radios = picker.getByRole('radio');
            await radios.last().waitFor();
            assert.equal(await radios.count(), count);
            const boxes = await Promise.all((await radios.all()).map(item => item.boundingBox()));
            assert.equal(boxes[0].y, boxes[1].y);
            assert.ok(boxes[2].y > boxes[0].y);
            assert.equal(boxes[2].y, boxes.at(-1).y);
            await radios.nth(2).hover();
            const hintBox = await hint.boundingBox();
            assert.ok(hintBox.y >= boxes[2].y + boxes[2].height, 'second row hint clears the first row');
            await nano.click();
            assert.ok(await nano.isChecked());
            await radios.last().click();
            assert.ok(await radios.last().isChecked());
            await page.keyboard.press('ArrowRight');
            assert.ok(await nano.isChecked());
            await page.setViewportSize({ width: 320, height: 480 });
            assert.ok((await radios.nth(1).boundingBox()).y > (await nano.boundingBox()).y);
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            await page.setViewportSize({ width: 422, height: 480 });
            results.push({ story: 'writer-speech-model--' + id, passed: true });
        }
        await page.setViewportSize(originalViewport);
    }
    for (const [id, label] of [
        ['meeting-archive--full-archive', '처음 작성한 회의록'],
        ['meeting-archive--selection', '1개 중 0개 선택'],
        ['meeting-archive--backup', '회의록 1건과 폴더 1개를 가져왔습니다. 이미 있거나 삭제 중인 기록 1건은 건너뛰었습니다.'],
        ['meeting-archive--empty', '저장된 회의록이 없습니다.'],
        ['meeting-archive--no-results', '검색 결과가 없습니다.'],
        ['meeting-archive--retry', '처음 작성한 회의록'],
        ['meeting-archive--read-failure', '저장된 회의 기록을 불러오지 못했습니다.'],
        ['meeting-archive--meeting-management', '연결되지 않은 분석 파일이 없습니다.'],
    ]) {
        const storageStory = id === 'meeting-archive--backup' || id === 'meeting-archive--meeting-management';
        if (!includes('archive') && !(storageStory && includes('settings'))) continue;
        await visit(id);
        if (id === 'meeting-archive--full-archive') {
            await page.waitForFunction(() => document.querySelector('input[type="search"]')?.value === '처음 작성한',
                undefined, { timeout: 60000 });
            await page.getByRole('button', { name: /처음 작성한 회의록/ }).waitFor();
        } else {
            await page.getByText(label, { exact: true }).first().waitFor();
        }
        if (id === 'meeting-archive--selection') {
            const actions = page.getByRole('group', { name: '회의록 선택 작업' });
            assert.equal((await actions.innerText()).trim(), '');
            assert.ok(await actions.getByRole('button', { name: '선택한 회의록 삭제' }).isDisabled());
            const cancel = actions.getByRole('button', { name: '선택 취소' });
            await cancel.hover();
            const hint = page.getByRole('tooltip', { name: '취소' });
            await hint.waitFor();
            const box = await hint.boundingBox();
            assert.ok(box.y + box.height <= (await cancel.boundingBox()).y, 'hint stays above the first checkbox');
            await page.getByRole('listitem').first().getByRole('checkbox').check();
            await cancel.click();
            const search = page.getByRole('searchbox');
            await search.fill('');
            await page.getByRole('button', { name: '선택', exact: true }).waitFor();
            assert.equal(await search.inputValue(), '');
            assert.ok(await search.evaluate(el => el === document.activeElement));
        }
        if (id === 'meeting-archive--backup') {
            const backup = page.getByRole('group', { name: '회의록 백업' });
            await backup.and(page.locator('[aria-busy="false"]')).waitFor();
            for (const [name, description] of [
                ['회의록 백업 내보내기', '회의록·폴더를 저장합니다(음성 파일 제외).'],
                ['회의록 백업 가져오기', '기존 회의록을 유지하며 백업을 추가합니다.'],
            ]) {
                const action = backup.getByRole('button', { name, exact: true });
                assert.ok(await action.isEnabled());
                const copy = action.getByText(description, { exact: true });
                assert.ok(await copy.isVisible());
                assert.equal(await copy.getAttribute('id'), await action.getAttribute('aria-describedby'));
            }
            assert.equal(await page.getByRole('button', { name: 'PC에서 회의록 복구', exact: true }).count(), 0);
        }
        if (id === 'meeting-archive--empty') {
            const dialog = page.getByRole('dialog', { name: '회의록 검색' });
            assert.equal(await dialog.getByRole('searchbox').count(), 1);
            assert.equal(await dialog.getByRole('button', { name: 'PC에서 회의록 복구' }).count(), 0);
        }
        if (id === 'meeting-archive--no-results') {
            await page.getByRole('button', { name: '검색 초기화' }).click();
            await page.getByRole('list', { name: '회의록 검색 결과' }).waitFor();
            assert.equal(await page.getByRole('searchbox').inputValue(), '');
        }
        if (id === 'meeting-archive--meeting-management') {
            for (const [width, height] of [[1360, 900], [860, 720]]) {
                await page.setViewportSize({ width, height });
                const dialog = page.getByRole('dialog', { name: 'PC에서 회의록 복구' });
                await dialog.screenshot({ path: resolve(output, `cleanup-${width}.png`) });
                assert.equal(await dialog.locator('.meeting-cleanup-card').count(), 0);
                assert.equal(await page.getByRole('dialog', { name: '설정' }).count(), 0);
            }
            await page.setViewportSize({ width: 1360, height: 900 });
        }
        results.push({ story: id, passed: true });
    }
    if (includes('settings')) {
    await visit('settings-screen--speech-removal');
    const speechRemovalGroup = page.getByRole('group', { name: 'Whisper large-v3 삭제 확인' });
    await speechRemovalGroup.waitFor();
    assert.ok(await speechRemovalGroup.getByRole('button', { name: '취소' }).evaluate(el => el === document.activeElement));
    await page.locator('.settings-dialog').screenshot({ path: resolve(output, 'speech-removal.png') });
    results.push({ story: 'settings-screen--speech-removal', passed: true });
    await visit('settings-screen--multiple-speech-models');
    const speechPicker = page.getByRole('button', { name: '음성 인식 모델 선택', exact: true });
    const preferredNano = page.getByRole('button', { name: 'Transcribe 2 Nano', exact: true });
    const preferredWhisper = page.getByRole('button', { name: 'Whisper large-v3', exact: true });
    await speechPicker.getByText('Transcribe 2 Nano', { exact: true }).waitFor();
    await speechPicker.click();
    assert.equal(await preferredNano.getAttribute('aria-pressed'), 'true');
    await preferredNano.click();
    for (const width of [1000, 620, 540]) {
        await page.setViewportSize({ width, height: 720 });
        const speechModels = page.getByRole('list', { name: '음성 인식 모델', exact: true });
        assert.equal(await speechModels.count(), 0);
        await speechPicker.click();
        await speechModels.getByText('Transcribe 2 Nano', { exact: true }).waitFor();
        assert.equal(await speechModels.getByText('준비됨', { exact: true }).count(), 0);
        assert.equal(await speechModels.getByRole('button', { name: 'Cohere Transcribe 2 받기', exact: true }).count(), 1);
        const controls = page.locator('.settings-analysis-controls');
        await controls.getByRole('combobox', { name: '분석 장치', exact: true }).waitFor();
        assert.equal(await controls.getByRole('checkbox').count(), 2);
        const controlBounds = await controls.boundingBox();
        const modelBounds = await page.locator('#settings-analysis-models').boundingBox();
        if (width > 600) assert.ok(controlBounds.x + controlBounds.width <= modelBounds.x);
        else assert.ok(controlBounds.y + controlBounds.height <= modelBounds.y);
        const settingsDialog = page.getByRole('dialog', { name: '설정', exact: true });
        await settingsDialog.screenshot({ path: resolve(output, `multiple-speech-open-${width}.png`) });
        await page.locator('#settings-analysis-title').click();
        assert.equal(await speechPicker.getAttribute('aria-expanded'), 'false');
        await settingsDialog.screenshot({ path: resolve(output, `multiple-speech-${width}.png`) });
    }
    await speechPicker.click();
    const removeSpeech = page.getByRole('button', { name: 'Whisper large-v3 삭제', exact: true });
    const speechConfirm = page.getByRole('group', { name: 'Whisper large-v3 삭제 확인' });
    const cancelSpeech = speechConfirm.getByRole('button', { name: '취소', exact: true });
    await page.keyboard.press('Tab');
    await removeSpeech.focus();
    await page.getByRole('tooltip', { name: '모델 삭제' }).waitFor();
    for (const key of ['Escape', 'Enter']) {
        await removeSpeech.press('Enter');
        await cancelSpeech.waitFor();
        assert.ok(await cancelSpeech.evaluate(button => button === document.activeElement));
        await page.keyboard.press(key);
        await speechConfirm.waitFor({ state: 'hidden' });
        assert.ok(await removeSpeech.evaluate(button => button === document.activeElement));
        assert.equal(await speechPicker.getAttribute('aria-expanded'), 'true');
    }
    const beforeHover = await preferredWhisper.boundingBox();
    await preferredWhisper.hover();
    // Compare the name and short description in the shared order.
    const speechRows = await page.locator('#settings-speech-model-options li').evaluateAll(rows => rows.map(row => ({
        text: row.innerText.split('\n').map(line => line.trim()).filter(Boolean).join(' '),
        height: row.getBoundingClientRect().height,
    })));
    assert.deepEqual(speechRows.map(row => row.text), speechChoices.map(choice => `${choice.fullName} ${choice.description}`));
    assert.equal(new Set(speechRows.map(row => Math.round(row.height))).size, 1, 'model rows have one height');
    assert.deepEqual(await preferredWhisper.boundingBox(), beforeHover, 'hover keeps model rows stable');
    await preferredWhisper.click();
    await speechPicker.locator('#settings-speech-model-ready[aria-label="음성 인식 모델 있음"]').waitFor();
    await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await page.getByRole('button', { name: '설정 열기', exact: true }).click();
    await speechPicker.getByText('Whisper large-v3', { exact: true }).waitFor();
    await speechPicker.click();
    assert.equal(await preferredWhisper.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('button', { name: 'Whisper large-v3 삭제' }).count(), 0);
    await preferredWhisper.press('Escape');
    assert.equal(await speechPicker.getAttribute('aria-expanded'), 'false');
    await speechPicker.click();
    await preferredNano.click();
    await speechPicker.click();
    await page.getByRole('button', { name: 'Whisper large-v3 삭제', exact: true }).click();
    await page.getByRole('group', { name: 'Whisper large-v3 삭제 확인' }).getByRole('button', { name: '삭제', exact: true }).click();
    await page.getByRole('button', { name: '음성 인식 모델 받기', exact: true }).waitFor();
    assert.equal(await preferredWhisper.count(), 0);
    assert.ok(await speechPicker.evaluate(button => button === document.activeElement));
    await speechPicker.focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await speechPicker.getAttribute('aria-expanded'), 'false');
    await page.setViewportSize({ width: 1360, height: 900 });
    results.push({ story: 'settings-screen--multiple-speech-models', passed: true });
    await visit('settings-screen--slow-selection');
    await page.locator('input[aria-label="gemma4:e4b 요약 모델로 선택"]:enabled:checked').waitFor();
    results.push({ story: 'settings-screen--slow-selection', passed: true });
    for (const name of ['ready', 'missing', 'downloading', 'paused', 'failed', 'runtime-missing', 'loading']) {
        await visit(`settings-screen--${name}`);
        await page.getByRole('dialog', { name: '설정', exact: true }).waitFor();
        if (name === 'loading') await page.getByText('불러오는 중', { exact: true }).first().waitFor();
        else await page.getByRole('checkbox', { name: '음량 자동 보정', exact: true }).waitFor();
        if (name === 'ready') {
            const ready = page.locator('#settings-analysis-models').getByRole('status', { name: / 있음$/ });
            await ready.waitFor();
            assert.equal((await ready.innerText()).trim(), '');
            assert.equal(await ready.locator('svg.lucide-check').count(), 1);
            const modelName = page.locator('#settings-speech-model-value > span:last-child');
            const readyBox = await ready.boundingBox();
            const nameBox = await modelName.boundingBox();
            assert.ok(readyBox.x + readyBox.width <= nameBox.x && Math.abs(readyBox.y + readyBox.height / 2 - nameBox.y - nameBox.height / 2) <= 1,
                'the completed status is shown beside its model name');
            const hint = page.getByRole('img', { name: '재생용 음성 보관 도움말' });
            await page.evaluate(() => document.fonts.ready);
            await hint.focus();
            const tip = page.getByRole('tooltip', { name: /다시 듣거나 나중에 참석자를 구분/ });
            await tip.waitFor();
            const trigger = await hint.boundingBox();
            const bubble = await tip.boundingBox();
            assert.ok(bubble.y + bubble.height <= trigger.y, 'storage help opens above its own row when space allows');
            assert.ok(Math.abs(bubble.x + bubble.width / 2 - trigger.x - trigger.width / 2) <= 1,
                'storage help points to its own icon ' + JSON.stringify({ bubble, trigger }));
            await page.keyboard.press('Escape');
            await tip.waitFor({ state: 'hidden' });
            await assertTooltipRule(hint, tip, { pinsOnClick: true });
            assert.equal(await page.getByText('음량을 보정하지 않고 분석합니다.', { exact: true }).count(), 0);
        }
        if (name === 'missing') await assertModelActionIcon(page.getByRole('button', { name: '음성 인식 모델 받기', exact: true }), 'download');
        if (name === 'downloading') await assertModelActionIcon(page.getByRole('button', { name: '음성 인식 모델 중지', exact: true }), 'square');
        if (name === 'paused') await assertModelActionIcon(page.getByRole('button', { name: '음성 인식 모델 이어받기', exact: true }), 'play');
        if (name === 'failed') await page.getByText(/받지 못했습니다/).first().waitFor();
        if (name === 'runtime-missing') {
            const runtimeDownload = page.locator('.settings-summary-choice-row').getByRole('button', { name: '요약 프로그램 받기', exact: true });
            await runtimeDownload.waitFor();
            assert.equal(await page.getByRole('button', { name: /Ollama.*설치 페이지 열기|직접 설치/ }).count(), 0,
                'the settings screen offers the app-managed installation');
            await openSummary();
            const choices = page.getByRole('radio');
            assert.equal(await choices.count(), 2, 'saved choices remain visible for unknown inventory');
            assert.equal(await choices.first().isChecked(), true, 'saved selection is preserved');
            const rings = await choices.evaluateAll(inputs => inputs.map(input => {
                return [input.offsetWidth, input.offsetHeight, getComputedStyle(input, '::after').content !== 'none'];
            }));
            assert.deepEqual(rings, [[32, 32, true], [32, 32, false]], 'only the chosen model has a check mark');
            for (const choice of await choices.all()) assert.equal(await choice.isDisabled(), true, 'unknown inventory prevents changing selection');
            assert.equal(await page.getByRole('button', { name: /gemma4:.*AI 모델 받기/ }).count(), 0, 'prepare runtime before model download');
        }
        await page.screenshot({ path: resolve(output, `${name}-1360.png`) });
        results.push({ story: name, width: 1360, passed: true });
    }
    for (const width of [1360, 860]) {
        await page.setViewportSize({ width, height: 900 });
        await visit('settings-screen--ready'); await openSummary();
        const download = page.getByRole('button', { name: 'gemma4:e4b AI 모델 받기', exact: true });
        const contact = page.getByRole('button', { name: '문의 연락처 보기', exact: true });
        await download.waitFor();
        await assertModelActionIcon(download, 'download');
        const readyLayout = await measure();
        assert.ok(Math.abs(readyLayout.device.y + readyLayout.device.height / 2 - readyLayout.speech.y - readyLayout.speech.height / 2) <= 1, 'ready speech and device titles share a baseline');
        for (const button of [download, contact]) {
            assert.equal((await button.innerText()).trim(), '', 'icon action has no visible label');
            const bounds = await button.boundingBox();
            assert.ok(Math.abs(bounds.width - 32) <= 1 && Math.abs(bounds.height - 32) <= 1, 'icon actions share a square footprint');
        }
        assert.equal(await page.locator('.settings-model-footer').evaluate(el => el.getBoundingClientRect().height), 0, 'empty footer does not reserve space');
        await download.hover();
        const tooltip = page.getByRole('tooltip', { name: 'AI 모델 받기', exact: true });
        await tooltip.waitFor();
        await tooltip.hover();
        await page.waitForTimeout(200);
        assert.equal(await tooltip.isVisible(), true, 'hovering the explanation keeps it visible');
        await page.keyboard.press('Escape');
        await tooltip.waitFor({ state: 'hidden' });
        await download.focus();
        await tooltip.waitFor();
        await page.screenshot({ path: resolve(output, `download-tooltip-${width}.png`) });
        await page.keyboard.press('Escape');
        await tooltip.waitFor({ state: 'hidden' });
        assert.equal(await download.evaluate(el => el === document.activeElement), true, 'tooltip dismissal preserves keyboard focus');
        await contact.focus();
        await page.getByRole('tooltip', { name: '문의', exact: true }).waitFor();
        await contact.click();
        await page.getByRole('button', { name: '문의 연락처 닫기', exact: true }).click();
        await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '문의 연락처 보기');
        await page.keyboard.press('Escape');
        await page.screenshot({ path: resolve(output, `ready-icons-${width}.png`) });
        await openSummary();
        await download.click();
        const stop = page.getByRole('button', { name: 'gemma4:e4b 중지', exact: true });
        await assertModelActionIcon(stop, 'square');
        await stop.click();
        const resume = page.getByRole('button', { name: 'gemma4:e4b 이어받기', exact: true });
        await assertModelActionIcon(resume, 'play');
        await page.mouse.move(0, 0);
        await resume.hover();
        await page.getByRole('tooltip', { name: '이어받기', exact: true }).waitFor();
        assert.equal((await resume.innerText()).trim(), '', 'resume uses an icon with an explanatory tooltip');
        results.push({ story: 'icon-actions-hover-focus-contact-download', width, passed: true });
    }
    for (const width of [1360, 860]) {
        await page.setViewportSize({ width, height: 900 });
        await visit('settings-screen--paused');
        const resume = page.getByRole('button', { name: '음성 인식 모델 이어받기', exact: true });
        await resume.click();
        const stop = page.getByRole('button', { name: '음성 인식 모델 중지', exact: true });
        await stop.click();
        await resume.waitFor();
        const toggle = page.getByRole('checkbox', { name: '음량 자동 보정', exact: true });
        await toggle.uncheck();
        const notice = page.getByText('음량을 보정하지 않고 분석합니다.', { exact: true });
        await notice.waitFor();
        const noticeBox = await page.locator('.settings-normalization-notice').boundingBox();
        for (const selector of ['#settings-summary-title', '#settings-analysis-device select']) {
            const target = await page.locator(selector).boundingBox();
            assert.ok(noticeBox.x + noticeBox.width <= target.x || target.x + target.width <= noticeBox.x
                || noticeBox.y + noticeBox.height <= target.y || target.y + target.height <= noticeBox.y, 'volume notice does not cover headings or the device control');
        }
        const contentHeight = await page.locator('.settings-page').last().evaluate(el => el.getBoundingClientRect().height);
        await page.screenshot({ path: resolve(output, `notice-${width}.png`) });
        await page.getByRole('button', { name: '음량 보정 안내 닫기', exact: true }).click();
        assert.equal(await toggle.evaluate(el => el === document.activeElement), true, 'closing notice returns focus');
        assert.equal(await page.locator('.settings-page').last().evaluate(el => el.getBoundingClientRect().height), contentHeight, 'notice does not change content height');
        const bounds = await page.getByRole('dialog', { name: '설정', exact: true }).boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, 'dialog fits supported width');
        results.push({ story: 'resume-stop-volume-focus', width, passed: true });
    }
    for (const [width, height] of [[1360, 900], [860, 720], [860, 540], [860, 390]]) {
        await page.setViewportSize({ width, height });
        await visit('settings-screen--loading');
        await page.getByRole('status', { name: '요약 모델 확인 중' }).waitFor();
        const loadingStorage = await page.locator('#settings-storage-title').boundingBox();
        const loadingDialog = await page.locator('.settings-dialog').boundingBox();
        await visit('settings-screen--missing');
        const start = page.getByRole('button', { name: '음성 인식 모델 받기', exact: true });
        await start.waitFor();
        const before = await measure();
        assert.ok(before.dialog.height <= Math.min(760, height - 32) + 1, 'dialog respects viewport height cap');
        assert.ok(Math.abs(before.dialog.y - Math.max(16, (height - 760) / 2)) <= 1, 'dialog top is independent of content height');
        if (height >= 720) {
            const remaining = await page.locator('.settings-engine-removal').evaluate(el => document.querySelector('.settings-dialog').getBoundingClientRect().bottom - el.getBoundingClientRect().bottom);
            // Body padding is 20px, or 16px in windows up to 760px tall; the dialog border adds 1px.
            const bottomPadding = height <= 760 ? 16 : 20;
            assert.ok(Math.abs(remaining - (bottomPadding + 1)) <= 3, 'dialog ends after the final group and its padding');
            assert.ok(Math.abs(before.dialog.height - loadingDialog.height) <= 1, 'loading preserves dialog height');
            assert.ok(Math.abs(before.storage.y - loadingStorage.y) <= 1, 'loading preserves storage position');
            assert.ok(Math.abs(before.header.x - before.analysis.x) <= 1, 'header and group titles share a start edge');
        }
        await start.click();
        const stop = page.getByRole('button', { name: '음성 인식 모델 중지', exact: true });
        await stop.waitFor();
        const running = await measure();
        assertAnchors(before, running, 'speech start');
        await stop.click();
        const resume = page.getByRole('button', { name: '음성 인식 모델 이어받기', exact: true });
        await resume.waitFor();
        assertAnchors(before, await measure(), 'speech stop');
        await page.locator('#settings-analysis-title').click();
        await openSummary();
        const summaryStart = page.getByRole('button', { name: 'gemma4:e4b AI 모델 받기', exact: true });
        await summaryStart.scrollIntoViewIfNeeded();
        const summaryBefore = await measure();
        await summaryStart.click();
        const summaryStop = page.getByRole('button', { name: 'gemma4:e4b 중지', exact: true });
        await summaryStop.waitFor();
        assertAnchors(summaryBefore, await measure(), 'summary start');
        const action = await summaryStop.boundingBox();
        await summaryStop.click();
        const summaryResume = page.getByRole('button', { name: 'gemma4:e4b 이어받기', exact: true });
        await summaryResume.waitFor();
        assertAnchors(summaryBefore, await measure(), 'summary stop');
        const resumedAction = await summaryResume.boundingBox();
        assertActionGeometry({ x: action.x, y: action.y, width: action.width, height: action.height },
            { x: resumedAction.x, y: resumedAction.y, width: resumedAction.width, height: resumedAction.height }, 'summary resume');
        await page.screenshot({ path: resolve(output, `layout-${width}x${height}.png`) });
        if (height < 450) {
            // The last storage row stays below the fold; the compact short-window spacing can bring 다운로드 형식 into view.
            await page.locator('.settings-storage .settings-paired-row').last().scrollIntoViewIfNeeded();
            const scroll = await page.locator('.settings-content').evaluate(el => ({ top: el.scrollTop, overflow: el.scrollHeight - el.clientHeight }));
            assert.ok(scroll.overflow > 0 && scroll.top > 0, 'short windows scroll inside the dialog, got ' + JSON.stringify(scroll));
            assert.ok(Math.abs((await measure()).header.y - before.header.y) <= 1, 'header remains fixed while body scrolls');
            await page.screenshot({ path: resolve(output, `layout-${width}x${height}-scrolled.png`) });
        }
        layouts.push({ width, height, dialog: before.dialog, runningDialog: running.dialog });
        results.push({ story: 'content-height-and-download-anchors', width, height, passed: true });
    }
    for (const [width, height] of [[1360, 900], [860, 720], [860, 540], [560, 720]]) {
        await page.setViewportSize({ width, height });
        await visit('settings-screen--ready');
        const build = page.getByText('웹 버전 247.1', { exact: true });
        await build.waitFor();
        const buildBounds = await build.boundingBox();
        const contactBounds = await page.getByRole('button', { name: '문의 연락처 보기', exact: true }).boundingBox();
        assert.ok(buildBounds && contactBounds && buildBounds.x + buildBounds.width <= contactBounds.x, 'web build label fits before contact');
        const guide = page.locator('.settings-engine-removal');
        const summary = guide.locator('summary');
        await summary.waitFor();
        const folder = guide.getByText(LOCAL_ENGINE_DATA_FOLDER, { exact: true });
        assert.equal(await folder.isVisible(), false, 'removal guidance starts closed');
        await page.screenshot({ path: resolve(output, `engine-removal-closed-${width}x${height}.png`) });
        const storageBefore = (await measure()).storage;
        const [titleSize, cardTitleSize] = await Promise.all([guide.getByText('연결 프로그램 제거 방법', { exact: true }), page.getByText('다운로드 형식', { exact: true }).first()]
            .map(target => target.evaluate(el => getComputedStyle(el).fontSize)));
        assert.equal(titleSize, cardTitleSize, 'the guide uses the same text size as the settings above it');
        await page.getByRole('checkbox', { name: '음성 파일 자동 저장', exact: true }).or(
            page.getByRole('checkbox', { name: '재생용 음성 보관', exact: true })).last().focus();
        for (const name of ['회의록 백업 내보내기', '회의록 백업 가져오기']) {
            await page.keyboard.press('Tab');
            await page.getByRole('button', { name, exact: true }).and(page.locator(':focus')).waitFor();
        }
        await page.keyboard.press('Tab');
        assert.equal(await summary.evaluate(el => el === document.activeElement), true, 'Tab reaches the guide after the backup cards');
        await page.keyboard.press('Enter');
        await folder.waitFor();
        const text = (await guide.innerText()).replace(/\n+/g, '\n');
        for (const expected of [`설치된 앱에서 ‘${LOCAL_ENGINE_APP_NAME}’ 제거`, `자료 폴더의 ${LOCAL_ENGINE_MODELS_FOLDER} 폴더만 삭제`, '지워짐\n프로그램', '남음\n모델, 분석 결과, 음성, 설정\n회의록(이 브라우저에 저장)', '분석 결과와 음성을 복구할 수 없습니다']) {
            assert.ok(text.includes(expected), `removal guidance includes ${expected}`);
        }
        assert.equal(await guide.getByRole('button').count(), 0, 'the web page does not offer to uninstall or delete by itself');
        // The browser fires the disclosure's toggle event after painting, so wait for its scroll.
        await page.waitForFunction(() => {
            const bounds = document.querySelector('.settings-content').getBoundingClientRect();
            return document.querySelector('.settings-engine-removal').getBoundingClientRect().bottom <= bounds.bottom + 1;
        });
        const view = await guide.evaluate(el => {
            const content = el.closest('.settings-content'), box = el.getBoundingClientRect(), bounds = content.getBoundingClientRect();
            return { below: box.bottom - bounds.bottom, above: bounds.top - box.top, overflowX: content.scrollWidth - content.clientWidth };
        });
        assert.ok(view.below <= 1 && view.above <= 1, `opened guidance is scrolled into view, got ${JSON.stringify(view)}`);
        assert.ok(view.overflowX <= 0, 'long folder path does not widen the dialog');
        await page.screenshot({ path: resolve(output, `engine-removal-${width}x${height}.png`) });
        await page.keyboard.press('Enter');
        await folder.waitFor({ state: 'hidden' });
        if (height >= 720 && width >= 860) assert.deepEqual((await measure()).storage, storageBefore, 'closing the guide restores the layout');
        results.push({ story: 'engine-removal-guide', width, height, passed: true });
    }
    for (const [width, height] of [[1360, 900], [860, 720], [560, 720]]) {
        await page.setViewportSize({ width, height });
        await visit('settings-screen--stale-inventory');
        const warning = page.locator('.settings-toast-slot');
        await warning.waitFor();
        await page.locator('.settings-engine-removal > summary').click();
        await page.waitForFunction(() => document.querySelector('.settings-engine-removal').open
            && document.querySelector('.settings-engine-removal > p').getBoundingClientRect().bottom
                <= document.querySelector('.settings-toast-slot').getBoundingClientRect().top);
        assert.equal(await warning.isVisible(), true, 'the connection warning stays while the guide is read above it');
        await page.screenshot({ path: resolve(output, `engine-removal-warning-${width}x${height}.png`) });
        results.push({ story: 'engine-removal-above-warning', width, height, passed: true });
    }
    await page.setViewportSize({ width: 860, height: 720 });
    await visit('settings-screen--paginated');
    await openSummary();
    const firstPage = await measure();
    await page.locator('[data-model-name="example:three"]').scrollIntoViewIfNeeded();
    assert.ok(await page.locator('#settings-additional-models').evaluate(el => el.scrollTop > 0));
    const lastPage = await page.locator('#settings-storage-title').boundingBox();
    assert.ok(Math.abs(firstPage.storage.y - lastPage.y) <= 1, 'last page reserves the same model rows');
    const header = await page.locator('.settings-dialog-header').boundingBox();
    await page.getByRole('button', { name: 'example:three 삭제 옵션', exact: true }).click();
    await page.getByRole('menuitem', { name: 'example:three 목록에서 제거', exact: true }).click();
    await page.getByRole('heading', { name: '모델 목록에서 제거', exact: true }).waitFor();
    const confirmation = await page.getByRole('dialog').boundingBox();
    assert.deepEqual([confirmation.x, confirmation.y, confirmation.width], [firstPage.dialog.x, firstPage.dialog.y, firstPage.dialog.width], 'confirmation keeps the top anchor');
    assert.deepEqual(await page.locator('.settings-dialog-header').boundingBox(), header, 'context change retains header anchor');
    await page.getByRole('button', { name: '취소', exact: true }).click();
    await page.locator('[data-model-name="example:three"]').waitFor();
    await page.waitForFunction(() => {
        const button = document.activeElement;
        const bounds = button?.closest('#settings-additional-models')?.getBoundingClientRect();
        const rect = button?.getBoundingClientRect();
        return button?.getAttribute('aria-label') === 'example:three 삭제 옵션'
            && bounds && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    });
    results.push({ story: 'scroll-and-confirmation-anchor', passed: true });
    }
    // Every registered story must mount: a component change that breaks an example nobody opens
    // would otherwise pass (N3-DS-3). Settings stories are exercised in depth above.
    const storyIds = Object.values(index.entries).filter(entry => entry.type === 'story').map(entry => entry.id);
    assert.ok(storyIds.length >= required.length, 'index lists the registered stories');
    for (const id of storyIds) {
        const file = index.entries[id].importPath.split('/').pop();
        if (!full && !(
            (includes('settings') && file === 'Settings.stories.tsx') ||
            (includes('archive') && file === 'MeetingArchive.stories.tsx') ||
            (includes('detail') && file === 'MeetingDetail.stories.tsx') ||
            (includes('writer') && /^(Writer|ReplaceMeetingFileButton|DesktopInstallDownload)/.test(file))
        )) continue;
        await visit(id);
        if (!id.startsWith('meeting-archive--') || id === 'meeting-archive--backup') {
            await page.locator('#storybook-root > *').first().waitFor();
        }
        results.push({ story: id, mounted: true, passed: true });
    }
    // A focus ring must actually render: an undefined custom property silently turns the whole
    // outline shorthand into none (N3-DS-1), which mounting alone cannot catch.
    const focusRing = locator => locator.evaluate(el => {
        const style = getComputedStyle(el);
        return { visible: el.matches(':focus-visible'), style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
    });
    const assertFocusRing = async (locator, label) => {
        const ring = await focusRing(locator);
        assert.ok(ring.visible && ring.style !== 'none' && ring.width >= 2, `${label} shows a focus ring, got ${JSON.stringify(ring)}`);
        return ring;
    };
    await page.setViewportSize({ width: 1360, height: 900 });
    if (full) {
    await visit('common-button--primary');
    await page.keyboard.press('Tab');
    const focusedButton = page.getByRole('button', { name: 'AI 모델 받기', exact: true });
    results.push({ story: 'button-focus-ring', ring: await assertFocusRing(focusedButton, 'keyboard-focused button'), passed: true });
    }
    if (includes('settings')) {
    await visit('settings-screen--ready'); await openSummary();
    await page.getByRole('radio').first().waitFor();
    assert.equal(await page.locator('[data-model-selected="true"] .settings-model-delete').count(), 0);
    await visit('settings-screen--multiple-speech-models');
    await openSummary();
    const trash = page.locator('.settings-model-delete');
    assert.ok(await trash.count() > 0);
    for (const button of await trash.all()) {
        assert.deepEqual(await button.evaluate(el => [el.offsetWidth, el.offsetHeight, getComputedStyle(el).borderWidth]),
            [32, 32, '0px'], 'trash stays borderless with a full target');
    }
    await page.keyboard.press('Shift'); // keyboard modality, so programmatic focus matches :focus-visible
    for (const [selector, label] of [['.settings-model-choice input:not(:disabled)', 'model choice radio'], ['.settings-model-icon:not(:disabled)', 'model icon action']]) {
        const target = page.locator(selector).first();
        assert.ok(await target.count() > 0, `${label} is present in the ready story`);
        await target.focus();
        assert.equal(await target.evaluate(el => el === document.activeElement), true, `${label} takes focus`);
        results.push({ story: `settings-focus-ring:${label}`, ring: await assertFocusRing(target, label), passed: true });
    }
    }
    if (full) {
    // The confirmation dialog must fit the smallest supported window and keep its actions reachable.
    await page.setViewportSize({ width: 860, height: 540 });
    for (const id of ['common-app-dialog--default', 'common-app-dialog--long-title']) {
        await visit(id);
        const opener = page.getByRole('button', { name: '확인창 열기', exact: true });
        await opener.click();
        const dialog = page.locator('.app-dialog');
        await dialog.waitFor();
        const box = await dialog.boundingBox();
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 860 && box.y + box.height <= 540, `${id}: dialog fits 860x540, got ${JSON.stringify(box)}`);
        for (const name of ['삭제', '취소']) {
            const action = dialog.getByRole('button', { name, exact: true });
            await action.scrollIntoViewIfNeeded();
            const actionBox = await action.boundingBox();
            assert.ok(actionBox && actionBox.y >= 0 && actionBox.y + actionBox.height <= 540, `${id}: ${name} is reachable inside the window`);
        }
        await page.screenshot({ path: resolve(output, `${id}-860x540.png`) });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '확인창 열기');
        results.push({ story: `${id}-860x540`, dialog: box, passed: true });
    }
    await visit('common-feedback--saved-file');
    const showSavedFile = page.getByRole('button', { name: '저장 알림 표시' });
    const closeSavedFile = page.getByRole('button', { name: '저장 알림 닫기' });
    for (const key of ['Escape', 'Enter']) {
        await showSavedFile.click();
        await closeSavedFile.waitFor();
        await page.keyboard.press('Tab');
        assert.equal(await closeSavedFile.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press(key);
        await closeSavedFile.waitFor({ state: 'hidden' });
        assert.equal(await showSavedFile.evaluate(el => el === document.activeElement), true);
    }
    results.push({ story: 'common-feedback--saved-file', passed: true });
    // A toast-only failure interrupts; a result, or a failure that is already an alert on its own line, does not.
    for (const [id, role, other] of [['transient', 'status', 'alert'], ['failed-action', 'alert', 'status'], ['repeated-failure', 'status', 'alert']]) {
        await visit(`common-feedback--${id}`);
        const toast = page.locator('.operation-toast');
        await toast.waitFor();
        assert.equal(await toast.getAttribute('role'), role, `${id} toast role`);
        assert.equal(await toast.getAttribute('aria-live'), role === 'alert' ? 'assertive' : 'polite', `${id} toast live politeness`);
        assert.equal(await page.locator('#storybook-root').getByRole(other).count(), 0, `${id} toast is not also a ${other}`);
        results.push({ story: `common-feedback--${id}`, passed: true });
    }
    }
    if (includes('settings')) {
    await page.goto(`${origin}/iframe.html?id=settings-screen--docs&viewMode=docs`, { waitUntil: 'domcontentloaded' });
    await page.locator('#story--settings-screen--ready--primary iframe').scrollIntoViewIfNeeded();
    const readyFrame = page.frameLocator('#story--settings-screen--ready--primary iframe');
    const pausedFrame = page.frameLocator('iframe[id="iframe--settings-screen--paused"]');
    await readyFrame.locator('#settings-analysis-models').getByRole('status', { name: / 있음$/ }).waitFor();
    await page.locator('iframe[id="iframe--settings-screen--paused"]').evaluate(frame => frame.scrollIntoView({ block: 'start' }));
    await pausedFrame.getByRole('dialog', { name: '설정', exact: true }).waitFor({ timeout: 60000 });
    await pausedFrame.getByRole('button', { name: '음성 인식 모델 이어받기', exact: true }).waitFor();
    results.push({ story: 'settings-docs-isolation', passed: true });
    }
    }
    }
    assert.ok(results.length, 'Storybook scope must exercise at least one check');
    assert.deepEqual(escaped, [], 'all engine requests stayed in fixtures');
    assert.deepEqual(errors, [], 'stories rendered without browser exceptions');
    await writeFile(resolve(output, 'report.json'), JSON.stringify({ registered: required.length, networkEscapes: escaped, layouts, results }, null, 2));
    console.log(JSON.stringify({ passed: results.length, registered: required.length, networkEscapes: escaped.length, output }));
} finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}
