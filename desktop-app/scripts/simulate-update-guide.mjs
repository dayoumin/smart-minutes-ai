import assert from 'node:assert/strict';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';

const app = process.env.APP_URL;
assert.ok(app, 'Set APP_URL to the caller-owned Vite server.');
const upstream = new URL(app).origin;
const artifact = { failure: false, requests: 0 };
// Chromium handles a[download] outside Playwright's page routing. Serve real HTTP responses.
const server = http.createServer((request, response) => {
    if (request.url === '/downloads/engine-test.exe') {
        artifact.requests++;
        response.writeHead(artifact.failure ? 503 : 200, artifact.failure
            ? { 'Content-Type': 'text/html' }
            : { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="test.exe"' });
        response.end(artifact.failure ? 'Artifact unavailable' : 'test installer fixture');
        return;
    }
    const proxy = http.request(new URL(request.url, upstream), { method: request.method, headers: request.headers }, incoming => {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
    });
    proxy.on('error', () => { response.writeHead(502); response.end(); });
    request.pipe(proxy);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const fixture = `${origin}/scripts/fixtures/update-guide.html`;
const releaseOrigin = 'https://barorok.ecomarin.workers.dev';
const installed = { commit: 'a'.repeat(40), generatedAt: '2026-10-25T01:00:00Z' };
const latest = { schemaVersion: 1, type: 'portable-update', origin: releaseOrigin,
    commit: 'b'.repeat(40), generatedAt: '2026-10-26T01:00:00Z',
    downloadPath: `/downloads/lmo_audio_update_${'b'.repeat(40)}.zip`, bytes: 123, sha256: 'c'.repeat(64) };
const browser = await chromium.launch({ headless: true });
const output = process.env.QA_OUTPUT_DIR;
if (output) await mkdir(output, { recursive: true });
try {
    for (const desktop of [false, true]) {
        const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
        const errors = [];
        let backendBusy = false;
        let summaryScenario = 'missing';
        const summaryModel = 'gemma4:e4b';
        const summaryPulls = [];
        let unknown = false;
        let unavailable = false;
        let requests = 0;
        artifact.requests = 0;
        artifact.failure = false;
        const downloadEvents = [];
        page.on('download', item => downloadEvents.push(item.url()));
        let hold = false;
        let releaseCheck;
        let gate;
        page.on('pageerror', error => errors.push(error.message));
        if (desktop) await page.addInitScript(({ origin, installed }) => {
            window.__downloads = [];
            window.__TAURI__ = { core: { invoke: async (command, args) => {
                if (command === 'get_backend_base_url') return origin;
                if (command === 'get_desktop_release_identity') return installed;
                if (command === 'get_desktop_action_token') return 'test-update-token';
                if (command === 'open_external_url') {
                    if (window.__failDownload) throw new Error('Browser action failed');
                    window.__downloads.push(args.url);
                }
                return null;
            } } };
        }, { origin, installed });
        await page.route('**/downloads/desktop-beta.json', route => route.fulfill({ status: unavailable ? 503 : 200,
            headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify(latest) }));
        await page.route('**/api/**', async route => {
            const url = new URL(route.request().url());
            const runtimeReady = summaryScenario !== 'runtime-missing';
            const installed = summaryScenario === 'installed';
            const json = payload => route.fulfill({ json: payload });
            if (url.pathname === '/api/settings') return json({ summary: { provider: 'ollama', model: summaryModel } });
            if (url.pathname === '/api/models/status') return json({
                ready: true,
                models: [{ key: 'llm', configured_model: summaryModel, installed, installed_models: installed ? [summaryModel] : [], inventory_checked: runtimeReady, ollama_available: runtimeReady }],
                ollama_connection: { status: runtimeReady ? 'managed_ready' : 'missing', executable_available: runtimeReady, server_ready: runtimeReady },
            });
            if (url.pathname === '/api/models/ollama/pull') {
                const { model } = route.request().postDataJSON();
                summaryPulls.push(model);
                return json({ model, active: true, status: 'running', progress_percent: 42 });
            }
            if (url.pathname === '/api/models/ollama/pull-status') {
                const model = url.searchParams.get('model');
                const active = summaryScenario === 'missing' && summaryPulls.includes(model);
                return json({ model, active, status: active ? 'running' : 'idle', progress_percent: active ? 42 : 0 });
            }
            if (url.pathname === '/api/models/ollama/runtime-status') return json({ available: runtimeReady, active: false });
            if (url.pathname === '/api/update-activity') {
                requests++;
                if (hold) await gate;
                return route.fulfill({ status: unknown ? 404 : 200, contentType: 'application/json', body: JSON.stringify({ busy: backendBusy }) });
            }
            return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        });
        await page.goto(fixture, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        assert.equal(await page.title(), 'LMO 업데이트 안내 검증');
        const entry = page.getByRole('button', { name: '새 업데이트 안내', exact: true });
        await entry.waitFor({ timeout: 60_000 });
        assert.equal((await entry.innerText()).trim(), '업데이트');
        assert.equal(await entry.locator('.sidebar-rail-dot').count(), 1);
        const entryBox = await entry.boundingBox();
        // The deliberate repeat download below is excluded so the later counts keep their meaning.
        let repeatedDownloads = 0;
        const rawDownloads = () => desktop ? page.evaluate(() => window.__downloads.length) : artifact.requests;
        const countDownloads = async () => await rawDownloads() - repeatedDownloads;
        assert.equal(await countDownloads(), 0, 'metadata checks never download');
        await entry.click();
        const dialog = page.getByRole('dialog');
        const receive = dialog.getByRole('button', { name: desktop ? '업데이트 받기' : /^(설치 )?파일 받기$/, exact: true });
        await receive.waitFor();
        await until(() => receive.isEnabled());
        assert.equal(await countDownloads(), 0, 'opening guidance never downloads');
        assert.equal(await page.locator('[inert]').count(), 1);
        // A background dialog can retain a window key handler while its contents are inert.
        await page.evaluate(() => {
            window.__backgroundTabEvents = 0;
            window.addEventListener('keydown', event => {
                if (event.key === 'Tab') window.__backgroundTabEvents++;
            });
        });
        const closeGuide = dialog.getByRole('button', { name: '업데이트 안내 닫기', exact: true });
        await closeGuide.focus();
        await page.keyboard.press('Tab');
        if (!desktop) {
            const warning = dialog.locator('summary', { hasText: 'Windows 보안 경고' });
            assert.equal(await warning.evaluate(element => element === document.activeElement), true);
            const details = dialog.getByText('받은 사이트와 파일을 확인하세요. 회사 PC라면 관리자에게 문의하세요.', { exact: true });
            assert.equal(await details.isVisible(), false);
            await page.keyboard.press('Enter');
            assert.equal(await details.isVisible(), true);
            await page.keyboard.press('Space');
            assert.equal(await details.isVisible(), false);
            await page.keyboard.press('Tab');
        }
        assert.equal(await dialog.getByRole('button', { name: desktop ? '다시 확인' : '나중에', exact: true })
            .evaluate(element => element === document.activeElement), true, 'Tab moves within the active guide');
        await closeGuide.focus();
        await page.keyboard.press('Shift+Tab');
        assert.equal(await receive.evaluate(element => element === document.activeElement), true, 'reverse Tab wraps within the guide');
        assert.equal(await page.evaluate(() => window.__backgroundTabEvents), 0, 'the background dialog cannot intercept guide navigation');
        if (!desktop) {
            // Home regression: expire during an in-flight preflight without closing the guide.
            hold = true; gate = new Promise(resolve => { releaseCheck = resolve; });
            const beforeExpiry = requests;
            await receive.click();
            await until(async () => requests > beforeExpiry);
            await page.evaluate(() => window.setUpdateAuthorization('expired'));
            await dialog.getByRole('checkbox').waitFor();
            assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
            assert.equal(await receive.isDisabled(), true, 'expired sessions recover to explicit unknown-state confirmation');
            const afterExpiry = requests;
            await dialog.getByRole('checkbox').check();
            assert.equal(await receive.isEnabled(), true, 'the aborted checking flag must no longer lock recovery');
            hold = false; releaseCheck();
            await page.waitForTimeout(100);
            assert.equal(requests, afterExpiry, 'expiration must not start another loopback status request');
            assert.equal(await countDownloads(), 0, 'an expired preflight cannot reuse its old click');
            await page.evaluate(() => window.setUpdateAuthorization('authenticated'));
            await until(async () => requests > afterExpiry && await receive.isEnabled());
            // Also clear a previous busy result, then verify reconnection observes real work again.
            backendBusy = true;
            await receive.click();
            await dialog.getByText('진행 중인 작업이 있습니다. 작업이 끝난 뒤 다시 눌러 주세요.', { exact: true }).waitFor();
            await page.evaluate(() => window.setUpdateAuthorization('expired'));
            await dialog.getByRole('checkbox').waitFor();
            assert.equal(await dialog.getByText('작업이 끝난 뒤 다운로드할 수 있습니다', { exact: true }).count(), 0);
            assert.equal(await dialog.getByRole('checkbox').isChecked(), false, 'a connection change revokes the earlier confirmation');
            await page.evaluate(() => window.setUpdateAuthorization('authenticated'));
            await dialog.getByText('작업이 끝난 뒤 다운로드할 수 있습니다', { exact: true }).waitFor();
            assert.equal(await receive.isDisabled(), true, 'reconnection still blocks a known active backend');
            await page.setViewportSize({ width: 760, height: 540 });
            assert.ok(await receive.evaluate(button => button.getBoundingClientRect().bottom <=
                button.closest('[role="dialog"]').getBoundingClientRect().bottom), 'download action stays inside the guide');
            await page.setViewportSize({ width: 1100, height: 850 });
            await page.keyboard.press('Escape');
            backendBusy = false;
            await entry.click();
            await until(() => receive.isEnabled());
        }
        // Existing work begins while the guide remains open; finishing it never downloads.
        await page.evaluate(() => window.setUpdateBusy(true));
        await until(() => receive.isDisabled());
        await dialog.getByText('작업이 끝난 뒤 다운로드할 수 있습니다', { exact: true }).waitFor();
        await page.setViewportSize({ width: 760, height: 540 });
        await closeGuide.focus();
        const later = dialog.getByRole('button', { name: '나중에', exact: true });
        for (let step = 0; step < 4 && !await later.evaluate(el => document.activeElement === el); step++) {
            await page.keyboard.press('Tab');
        }
        assert.ok(await later.evaluate(el => document.activeElement === el), 'Tab reaches actions in a short dialog');
        await page.setViewportSize({ width: 1100, height: 850 });
        await page.evaluate(() => window.setUpdateBusy(false));
        await until(() => receive.isEnabled());
        assert.equal(await countDownloads(), 0);
        // A background task invisible to this window is checked again at the explicit click.
        backendBusy = true;
        await receive.click();
        await dialog.getByText('진행 중인 작업이 있습니다. 작업이 끝난 뒤 다시 눌러 주세요.', { exact: true }).waitFor();
        assert.equal(await countDownloads(), 0);
        await page.keyboard.press('Escape');
        backendBusy = false;
        await entry.click();
        await until(() => receive.isEnabled());
        // A task starting during the preflight also prevents navigation.
        hold = true; gate = new Promise(resolve => { releaseCheck = resolve; });
        const previousRequests = requests;
        await receive.click();
        await until(async () => requests > previousRequests);
        await page.evaluate(() => window.setUpdateBusy(true));
        hold = false; releaseCheck();
        await dialog.getByText('진행 중인 작업이 있습니다. 작업이 끝난 뒤 다시 눌러 주세요.', { exact: true }).waitFor();
        assert.equal(await countDownloads(), 0);
        await page.keyboard.press('Escape');
        await page.evaluate(() => window.setUpdateBusy(false));
        // Older/offline engines require an explicit all-windows check, and still recheck on click.
        unknown = true;
        await entry.click();
        await dialog.getByRole('checkbox').waitFor();
        assert.equal(await receive.isDisabled(), true);
        await dialog.getByRole('checkbox').check();
        await until(() => receive.isEnabled());
        // Closing and reopening a guide cancels the old click and its old confirmation.
        hold = true; gate = new Promise(resolve => { releaseCheck = resolve; });
        const beforeCancelled = requests;
        await receive.click();
        await until(async () => requests > beforeCancelled);
        assert.equal(await dialog.getByRole('checkbox').isDisabled(), true);
        await page.keyboard.press('Escape');
        await entry.click();
        hold = false; releaseCheck();
        await dialog.getByRole('checkbox').waitFor();
        assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
        assert.equal(await countDownloads(), 0, 'a cancelled earlier click cannot download into the reopened guide');
        assert.equal(await receive.isDisabled(), true);
        await dialog.getByRole('checkbox').check();
        await until(() => receive.isEnabled());
        if (output) await page.screenshot({ path: `${output}/${desktop ? 'desktop' : 'web'}-update-guide.png` });
        await receive.click();
        try { await until(async () => await countDownloads() === 1); }
        catch (error) {
            console.error({ desktop, downloads: artifact.requests, downloadEvents, requests, guide: await dialog.innerText(),
                pages: page.context().pages().map(item => item.url()) });
            throw error;
        }
        // The page cannot see a cancelled browser download, so the same button offers to receive it again.
        const again = dialog.getByRole('button', { name: '다시 받기', exact: true });
        await again.waitFor();
        await until(() => again.isEnabled());
        assert.equal(await dialog.getByRole('button', { name: '나중에', exact: true }).count(), 0, 'after a download the dismiss action is 닫기');
        assert.ok(await dialog.getByRole('button', { name: '닫기', exact: true }).isVisible());
        assert.equal(await countDownloads(), 1);
        await again.click();
        await until(async () => await rawDownloads() === 2);
        repeatedDownloads = 1;
        await again.waitFor();
        assert.equal(await countDownloads(), 1);
        await page.keyboard.press('Escape');
        await until(async () => await entry.evaluate(el => el === document.activeElement));
        assert.deepEqual(await entry.boundingBox(), entryBox, 'guidance does not shift the work surface');
        // A failed artifact/native browser action must preserve the meeting tab and allow recovery.
        await entry.click();
        await dialog.getByRole('checkbox').check();
        if (desktop) {
            await page.evaluate(() => { window.__failDownload = true; });
            await receive.click();
            await dialog.getByText('다운로드를 열지 못했습니다. 잠시 후 다시 눌러 주세요.', { exact: true }).waitFor();
            assert.equal(await countDownloads(), 1);
            await page.evaluate(() => { window.__failDownload = false; });
        } else {
            artifact.failure = true;
            await receive.click();
            await until(async () => await countDownloads() === 2);
            assert.equal(page.url(), fixture, 'HTTP503 must never replace the meeting tab');
            assert.equal(await page.getByRole('textbox', { name: '작성 중인 내용', exact: true }).inputValue(), '저장 전 내용 유지');
        }
        await page.keyboard.press('Escape');
        if (!desktop) {
            await page.evaluate(() => window.setUpdateRequired(true));
            await entry.click();
            await dialog.getByText('새 분석을 시작하려면 업데이트가 필요합니다.', { exact: true }).waitFor();
            await page.keyboard.press('Escape');
            // First installation has no connected engine to check. Download needs no all-windows consent
            // and opening/clicking it must not request loopback permission or replace the meeting tab.
            artifact.failure = false;
            await page.evaluate(() => {
                window.setUpdateAuthorization('unpaired');
                window.setUpdateEngineVersion(undefined);
            });
            // A page load passes through the connection intro before its first check: reaching ready from there
            // (an already set-up PC) is not announced.
            await page.evaluate(() => {
                window.setSetupRow({ stage: 'connection', state: 'intro', tone: 'info', busy: false, title: '연결 필요', message: null,
                    help: null, actions: [{ kind: 'probe', label: '연결 확인' }], blocksStart: true });
            });
            await page.evaluate(() => window.setSetupRow({ stage: 'ready', state: 'ready', tone: 'success', busy: false, title: '',
                message: null, help: null, actions: [], blocksStart: false }));
            await page.waitForTimeout(500);
            assert.equal(await page.locator('.operation-toast').filter({ hasText: '준비가 끝났습니다' }).count(), 0,
                'a reload of a ready PC stays silent');
            const intro = { stage: 'connection', state: 'intro', tone: 'info', busy: false, title: 'LMO 회의록 연결이 필요합니다',
                message: '연결 확인 후 Chrome이 물으면 ‘허용’을 눌러 주세요.', help: null, blocksStart: true,
                actions: [{ kind: 'download', label: '설치 파일' }, { kind: 'probe', label: '연결 확인' }] };
            const originalRelease = { version: '0.1.12-beta-20261026', downloadUrl: `${origin}/downloads/engine-test.exe`, signed: false, testRelease: true };
            await page.evaluate(release => window.setTestEngineRelease(release), originalRelease);
            await page.evaluate(row => window.setSetupRow(row), intro);
            const beforeInstallRequests = requests;
            await page.getByRole('button', { name: '연결 프로그램 설치', exact: true }).click();
            await dialog.getByRole('heading', { name: /설치$/ }).waitFor();
            assert.equal(await countDownloads(), 2, 'first-install guidance also waits for a receive click');
            assert.equal(await dialog.getByRole('checkbox').count(), 0, 'first install has no task-confirmation gate');
            await until(() => receive.isEnabled());
            await dialog.getByRole('heading', { name: '연결 프로그램 설치', exact: true }).waitFor();
            await dialog.getByRole('region', { name: '설치 파일을 받아 실행해 주세요' }).getByRole('button', { name: '파일 받기' }).waitFor();
            assert.equal(await dialog.locator('summary', { hasText: 'Windows 보안 경고' }).count(), 0, 'install steps open once the file is requested');
            await page.setViewportSize({ width: 860, height: 720 });
            if (output) await dialog.screenshot({ path: `${output}/web-install-guide.png` });
            await dialog.getByText(/서명되지 않은 시험용 설치 파일/).waitFor();
            const layout = async button => [await dialog.boundingBox(), await button.boundingBox()];
            const initialLayout = await layout(receive);
            assert.equal(initialLayout[0].width, 448);
            assert.equal(initialLayout[0].height, 288);
            assert.equal(await dialog.getByRole('list', { name: '처음 준비 단계' }).count(), 0);
            await page.setViewportSize({ width: 360, height: 640 });
            const narrowLayout = await layout(receive);
            await page.setViewportSize({ width: 860, height: 720 });
            assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
            await receive.click();
            await until(async () => await countDownloads() === 3);
            assert.equal(requests, beforeInstallRequests, 'first install never starts an unauthenticated loopback request');
            assert.equal(page.url(), fixture);
            assert.equal(await page.getByRole('textbox', { name: '작성 중인 내용', exact: true }).inputValue(), '저장 전 내용 유지');
            // Follow the same dialog through download, connection and model setup.
            await dialog.locator('summary', { hasText: 'Windows 보안 경고' }).waitFor();
            if (output) await dialog.screenshot({ path: `${output}/web-install-downloaded.png` });
            const connect = dialog.getByRole('button', { name: '연결 확인', exact: true });
            assert.deepEqual(await layout(connect), initialLayout, 'dialog and primary button stay in place');
            assert.equal(await dialog.getByText(/서명되지 않은 시험용 설치 파일/).isVisible(), false);
            await dialog.locator('summary').click();
            await dialog.getByText(/서명되지 않은 시험용 설치 파일/).waitFor();
            await dialog.locator('summary').click();
            await page.setViewportSize({ width: 360, height: 640 });
            assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
            assert.deepEqual(await layout(connect), narrowLayout, 'narrow dialog and primary button stay in place');
            await page.setViewportSize({ width: 860, height: 720 });
            const modelsMissing = { stage: 'readiness', state: 'models-missing', tone: 'info', busy: false,
                title: '모델을 받아야 분석할 수 있습니다', message: '음성 인식', help: null, blocksStart: true,
                actions: [{ kind: 'speech-model', label: '모델 받기' }] };
            const ready = { stage: 'ready', state: 'ready', tone: 'success', busy: false, title: '', message: null, help: null, actions: [], blocksStart: false };
            await page.evaluate(row => window.setSetupRow(row), intro);
            // A request is remembered only for the same first-install artifact in this page.
            await page.keyboard.press('Escape');
            await page.getByRole('button', { name: '연결 프로그램 설치', exact: true }).click();
            await dialog.getByRole('region', { name: '설치 및 연결' }).waitFor();
            const continueInstall = dialog.getByRole('region', { name: '설치 및 연결' });
            await continueInstall.getByRole('button', { name: '연결 확인', exact: true }).waitFor();
            const repeatInstall = dialog.getByRole('button', { name: '다시 받기', exact: true });
            await repeatInstall.waitFor();
            assert.equal(await countDownloads(), 3, 'reopening does not request another file');
            await page.evaluate(() => window.setUpdateBusy(true));
            await until(() => repeatInstall.isDisabled());
            await page.evaluate(() => window.setUpdateBusy(false));
            await until(() => repeatInstall.isEnabled());
            await repeatInstall.click();
            await until(async () => await countDownloads() === 4);
            repeatedDownloads++;
            for (const changedRelease of [
                { ...originalRelease, version: '0.1.13' },
                { ...originalRelease, downloadUrl: `${origin}/downloads/another-test.exe` },
            ]) {
                await page.evaluate(release => window.setTestEngineRelease(release), changedRelease);
                await dialog.getByRole('region', { name: '설치 파일을 받아 실행해 주세요' }).getByRole('button', { name: '파일 받기' }).waitFor();
                assert.equal(await repeatInstall.count(), 0);
            }
            await page.evaluate(release => window.setTestEngineRelease(release), originalRelease);
            await continueInstall.getByRole('button', { name: '연결 확인', exact: true }).waitFor();
            await dialog.getByRole('button', { name: '연결 확인', exact: true }).click();
            assert.deepEqual(await page.evaluate(() => window.__setupActions), ['probe']);
            assert.equal(await dialog.isVisible(), true, 'a connection check keeps the checklist open');
            assert.equal(await dialog.getByRole('button', { name: '설치 파일', exact: true }).count(), 0, 'the guide itself is the installer action');
            // Connecting the new engine must not turn the checklist into the update guide or its consent check.
            await page.evaluate(row => {
                window.setUpdateEngineVersion('0.1.8-beta-20261018');
                window.setUpdateAuthorization('authenticated');
                window.setSetupRow(row);
            }, modelsMissing);
            const requiredModel = dialog.getByRole('group', { name: '음성 인식 모델', exact: true });
            const optionalModel = dialog.getByRole('group', { name: '기록 정리 모델', exact: true });
            const modelPrepButton = requiredModel.getByRole('button', { name: '음성 인식 모델 받기', exact: true });
            await modelPrepButton.waitFor();
            assert.equal((await modelPrepButton.textContent()).trim(), '모델 받기');
            await requiredModel.getByText('필수', { exact: true }).waitFor();
            await optionalModel.getByText('선택', { exact: true }).waitFor();
            await dialog.getByRole('heading', { name: '분석 준비하기', exact: true }).waitFor();
            assert.deepEqual(await dialog.boundingBox(), initialLayout[0], 'model setup keeps the install dialog bounds');
            assert.equal(await dialog.getByRole('heading').count(), 1);
            assert.equal(await dialog.getByText('설치하고 연결하기').count(), 0);
            const prepareAction = await modelPrepButton.boundingBox();
            const optionalDownload = optionalModel.getByRole('button', { name: '기록 정리 모델 받기', exact: true });
            assert.equal((await optionalDownload.textContent()).trim(), '모델 받기');
            const summaryAction = await optionalDownload.boundingBox();
            assert.ok(Math.abs(prepareAction.x + prepareAction.width - summaryAction.x - summaryAction.width) <= 2,
                'the required and optional buttons share a right edge');
            assert.ok(prepareAction.y + prepareAction.height < summaryAction.y, 'the required action is first');
            if (output) await page.screenshot({ path: `${output}/web-install-models.png` });
            await dialog.getByText('이 PC에 연결됐습니다.').waitFor();
            assert.equal(await dialog.getByRole('checkbox').count(), 0);
            assert.equal(await dialog.getByRole('button', { name: '다시 받기', exact: true }).count(), 0, 'nothing to download once connected');
            await optionalDownload.focus();
            await page.evaluate(row => window.setSetupRow(row), ready);
            await requiredModel.getByText('준비가 끝났습니다', { exact: true }).waitFor();
            assert.equal(await dialog.getByRole('status').textContent(), '준비가 끝났습니다. 영상·음성 파일을 골라 분석할 수 있습니다.');
            assert.equal(await optionalDownload.evaluate(element => element === document.activeElement), true, 'completion preserves focus on the optional row');
            assert.equal(await page.locator('.operation-toast').count(), 0, 'the open checklist shows completion itself');
            if (output) await page.screenshot({ path: `${output}/web-install-ready.png` });
            await requiredModel.getByRole('button', { name: '완료', exact: true }).click();
            // A user can close the guide while downloading; finishing afterwards is confirmed once.
            await page.evaluate(row => {
                window.setUpdateEngineVersion(undefined);
                window.setUpdateAuthorization('unpaired');
                window.setSetupRow(row);
            }, intro);
            await page.getByRole('button', { name: '연결 프로그램 설치', exact: true }).click();
            await dialog.getByRole('heading', { name: '연결 프로그램 설치', exact: true }).waitFor();
            await page.evaluate(row => {
                window.setUpdateEngineVersion('0.1.8-beta-20261018');
                window.setUpdateAuthorization('authenticated');
                window.setSetupRow(row);
            }, modelsMissing);
            await dialog.getByRole('button', { name: '음성 인식 모델 받기', exact: true }).click();
            const progress = dialog.getByRole('progressbar', { name: '음성 인식 모델 받기 진행률', exact: true });
            await progress.waitFor();
            assert.equal(await progress.getAttribute('aria-valuenow'), '42');
            assert.equal(await page.getByRole('dialog', { name: '설정', exact: true }).count(), 0);
            await dialog.getByRole('button', { name: '설치 안내 닫기', exact: true }).click();
            await dialog.waitFor({ state: 'hidden' });
            await page.evaluate(row => window.setSetupRow(row), ready);
            await page.locator('.operation-toast').filter({ hasText: '준비가 끝났습니다. 이제 분석할 수 있습니다.' }).waitFor();
            if (output) await page.screenshot({ path: `${output}/web-install-ready-toast.png` });
            await page.evaluate(() => {
                window.setSetupRow(null);
                window.setUpdateEngineVersion(undefined);
                window.setUpdateAuthorization('unpaired');
            });
            await page.getByRole('button', { name: '연결 프로그램 설치', exact: true }).click();
            await dialog.getByRole('heading', { name: '연결 프로그램 설치', exact: true }).waitFor();
            await page.keyboard.press('Escape');
            // Repair also opens the install guide, but a known installed engine retains its safeguards.
            await page.evaluate(() => {
                window.setUpdateEngineVersion('0.1.8-beta-20261018');
                window.setUpdateAuthorization('authenticated');
            });
            await page.getByRole('button', { name: '설치 안내', exact: true }).click();
            await dialog.getByRole('checkbox').waitFor();
            assert.equal(await receive.isDisabled(), true, 'unknown activity still needs confirmation before repair');
            await dialog.getByText(/작업을 저장하고 이 PC의 모든 .+ 창을 닫습니다\./).waitFor();
            await dialog.getByText(/설치 파일을 실행합니다\. 설치 후 자동으로 다시 연결됩니다\./).waitFor();
            assert.equal(await countDownloads(), 3);
            await page.keyboard.press('Escape');
            // The exemption is for unknown activity only: connected installs still block real work.
            unknown = false;
            backendBusy = true;
            await page.evaluate(() => window.setUpdateAuthorization('authenticated'));
            await page.getByRole('button', { name: '설치 안내', exact: true }).click();
            await dialog.getByText('작업이 끝난 뒤 다운로드할 수 있습니다', { exact: true }).waitFor();
            assert.equal(await receive.isDisabled(), true);
            assert.equal(await countDownloads(), 3);
            await page.keyboard.press('Escape');
            // The update downloaded earlier is confirmed once the engine reports the new version, but not over an
            // open Settings dialog (its close button sits where the toast appears): the notice waits for it to close.
            await page.evaluate(() => {
                const title = document.createElement('h2');
                title.id = 'settings-dialog-title';
                document.body.append(title);
                window.setUpdateRequired(false);
                window.setUpdateEngineVersion('0.1.12-beta-20261026');
            });
            await page.waitForTimeout(500);
            assert.equal(await page.locator('.operation-toast').count(), 0, 'no toast over Settings');
            await page.evaluate(() => document.getElementById('settings-dialog-title')?.remove());
            await page.locator('.operation-toast')
                .filter({ hasText: 'LMO 회의록 연결 업데이트가 끝났습니다 (0.1.8 → 0.1.12)' }).waitFor();
            if (output) await page.screenshot({ path: `${output}/web-update-done-toast.png` });
            backendBusy = false;
            for (const scenario of ['missing', 'installed', 'runtime-missing', 'inventory-unconfirmed']) {
                summaryScenario = scenario;
                const previousPulls = summaryPulls.length;
                await page.evaluate(row => {
                    window.setUpdateEngineVersion(undefined);
                    window.setUpdateAuthorization('unpaired');
                    window.setSetupRow(row);
                }, intro);
                await page.getByRole('button', { name: '연결 프로그램 설치', exact: true }).click();
                await dialog.getByRole('heading', { name: '연결 프로그램 설치', exact: true }).waitFor();
                const getSummary = dialog.getByRole('button', { name: '기록 정리 모델 받기', exact: true });
                assert.equal(await getSummary.count(), 0, 'the shortcut requires a connected engine');
                await page.evaluate(({ row, model }) => {
                    window.setUpdateEngineVersion('0.1.12-beta-20261026');
                    window.setUpdateAuthorization('authenticated');
                    window.setSetupRow(row, model);
                }, { row: ready, model: ['missing', 'installed'].includes(scenario) ? scenario : 'needs-settings' });
                await dialog.getByText('준비가 끝났습니다', { exact: true }).waitFor();
                assert.equal(summaryPulls.length, previousPulls, 'optional preparation never starts on its own');
                const summaryRow = dialog.getByRole('group', { name: '기록 정리 모델', exact: true });
                if (scenario === 'installed') {
                    await summaryRow.getByText('완료', { exact: true }).waitFor();
                    assert.ok(await summaryRow.locator('svg[aria-hidden="true"]').isVisible());
                    assert.equal(await summaryRow.getByRole('button').count(), 0, 'installed models have no receive action');
                    if (output) await dialog.screenshot({ path: `${output}/web-install-summary-installed.png` });
                    await dialog.getByRole('button', { name: '완료', exact: true }).click();
                    continue;
                }
                if (output && scenario === 'missing') await page.screenshot({ path: `${output}/web-install-optional-summary.png` });
                if (scenario === 'missing') {
                    await getSummary.click();
                } else {
                    assert.equal(await getSummary.count(), 0, 'unknown inventory cannot offer a download');
                    await summaryRow.getByRole('button', { name: '기록 정리 모델 설정', exact: true }).click();
                }
                const settings = page.getByRole('dialog', { name: '설정', exact: true });
                await settings.getByRole('heading', { name: '요약 모델', exact: true }).waitFor();
                if (scenario === 'missing') {
                    await settings.getByRole('button', { name: summaryModel + ' 중지', exact: true }).waitFor();
                    assert.deepEqual(summaryPulls.slice(previousPulls), [summaryModel], 'downloads the selected model once');
                } else {
                    if (scenario === 'runtime-missing') await settings.getByRole('button', { name: 'AI 모델 사용 준비', exact: true }).waitFor();
                    else await settings.getByRole('button', { name: summaryModel + ' AI 모델 받기', exact: true }).waitFor();
                    await until(() => settings.locator('#settings-summary-models').evaluate(section => section === document.activeElement));
                    assert.equal(summaryPulls.length, previousPulls, 'opening settings never starts a download, even if the missing model is then confirmed');
                }
                await settings.getByRole('button', { name: '설정 닫기', exact: true }).click();
                await settings.waitFor({ state: 'hidden' });
            }
            console.log('ok - optional summary model: configured download, installed badge, runtime preparation and unconfirmed inventory');
            await page.reload({ waitUntil: 'domcontentloaded' });
            await entry.waitFor();
            await page.evaluate(() => window.setUpdateEngineVersion('0.1.12-beta-20261026'));
            const idleEntry = page.getByRole('button', { name: '업데이트', exact: true });
            await idleEntry.click();
            await dialog.getByText('새로 받을 업데이트가 없습니다.', { exact: true }).waitFor();
            assert.equal(await idleEntry.locator('.sidebar-rail-dot').count(), 0);
            assert.equal(await receive.count(), 0);
            assert.equal(await dialog.locator('ol').count(), 0);
            await page.evaluate(() => window.setTestEngineRelease(null));
            await dialog.getByText('새 버전 정보를 확인할 수 없습니다.', { exact: true }).waitFor();
            assert.equal(await receive.count(), 0);
            for (const version of ['0.1.12-beta-20261026', '0.1.10']) {
                await page.evaluate(version => {
                    window.setUpdateRequired(true);
                    window.setTestEngineRelease({ version, downloadUrl: location.origin + '/downloads/engine-test.exe' });
                }, version);
                await dialog.getByText(/설치된 버전보다 새로운 파일이 없습니다/).waitFor();
                assert.equal(await receive.count(), 0, 'required update cannot offer an equal or older release');
            }
        } else {
            unavailable = true;
            await entry.click();
            await dialog.getByRole('button', { name: '다시 확인', exact: true }).click();
            await dialog.getByText('새 버전 정보를 확인할 수 없습니다.', { exact: true }).waitFor();
            assert.equal(await dialog.getByRole('button', { name: '업데이트 받기', exact: true }).count(), 0);
            assert.equal(await dialog.locator('ol').count(), 0);
        }
        assert.deepEqual(errors, []);
        await page.close();
        console.log(`ok - ${desktop ? 'desktop' : 'web'} explicit guidance, busy/race/unknown/download/focus/layout scenarios`);
    }
    const page = await browser.newPage();
    let contractVersion = 1;
    let pairingStarts = 0;
    let renewals = 0;
    const grant = { session_token: 'version-recovery-existing-session-token', expires_at: Math.floor(Date.now() / 1000) + 300,
        capabilities: ['analysis'] };
    await page.route('**/downloads/engine-beta.json', route => route.fulfill({ status: 503, body: 'Unavailable' }));
    await page.route('**/api/**', route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/probe') return route.fulfill({ json: { product_id: 'barorok-local-engine', engine_version: '0.1.12',
            api_contract_version: contractVersion, capabilities: grant.capabilities, pairing_available: true,
            auth_state: 'pairing-required', pairing_mode: 'browser-connection', update_required: false } });
        if (path === '/api/pair/start') {
            pairingStarts++;
            return route.fulfill({ json: { mode: 'browser-connection', pairing_id: 'version-recovery-existing-browser', expires_in_seconds: 120 } });
        }
        if (path === '/api/pair/complete') return route.fulfill({ json: grant });
        if (path === '/api/session/renew') {
            renewals++;
            assert.equal(route.request().headers().authorization, `Bearer ${grant.session_token}`);
            return route.fulfill({ json: grant });
        }
        return route.fulfill({ status: 404, body: 'Unexpected engine request' });
    });
    await page.goto(`${fixture}?liveConnection=1`);
    const status = page.locator('output');
    await status.getByText('분석 권한 확인됨', { exact: true }).waitFor();
    contractVersion = 999;
    await page.getByRole('button', { name: '연결 확인', exact: true }).click();
    await status.getByText('업데이트 필요', { exact: true }).waitFor();
    assert.equal(renewals, 0, 'the session is not renewed while the contract is incompatible');
    contractVersion = 1;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await status.getByText('분석 권한 확인됨', { exact: true }).waitFor();
    assert.equal(pairingStarts, 1, 'the existing connection resumes without a second pairing');
    assert.equal(renewals, 1, 'restoring gated capabilities verifies the existing session');
    await page.close();
    console.log('ok - authenticated incompatible engine recovers its session even when release metadata is unavailable');
} finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}

async function until(check) {
    const end = Date.now() + 15_000;
    while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.fail('Expected update-guide condition did not become true');
}
