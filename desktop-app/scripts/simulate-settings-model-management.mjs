import assert from 'node:assert/strict';
import { LOCAL_ENGINE_NAME } from '../src/brand.ts';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import './playwrightBrowsers.mjs';
import { chromium } from 'playwright';
import { assertPlainModelSearchStatus } from './modelSearchUi.mjs';

// `test:settings-model-downloads` names its scenario here, because npm scripts cannot set a variable on every system.
if (process.argv[2]) process.env.SETTINGS_MODEL_SCENARIO = process.argv[2];

let APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:5173';
const shouldStartServer = !process.env.APP_URL;
const PAGE_GOTO_TIMEOUT_MS = 60000;
const holdNextSettingsResponse = (state, method, summaryModel = '') => {
  let release;
  let notifyArrived;
  const arrived = new Promise(resolve => { notifyArrived = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  state.settingsResponseHold = { method, summaryModel, gate, notifyArrived };
  return { arrived, release };
};
const refreshModelsOnFocus = async (page, state, returnEvent = 'focus') => {
  const requestsBefore = state.modelStatusRequests.length;
  const response = page.waitForResponse(result => new URL(result.url()).pathname === '/api/models/status');
  // A return event during the previous refresh is intentionally ignored. Wait
  // for that request to settle, then dispatch once more rather than mistaking its
  // already in-flight response for the refresh under test.
  for (let attempt = 0; attempt < 20 && state.modelStatusRequests.length === requestsBefore; attempt += 1) {
    await page.evaluate(eventName => (eventName === 'visibilitychange' ? document : window).dispatchEvent(new Event(eventName)), returnEvent);
    await sleep(50);
  }
  await response;
  assert.ok(state.modelStatusRequests.length > requestsBefore, `${returnEvent}: returning to Settings refreshes model status without a manual check button`);
  assert.equal(await page.getByRole('button', { name: '모델 준비 상태 다시 확인', exact: true }).count(), 0);
};

const getLayoutMetrics = async (locator) => locator.evaluate(element => {
  const rect = element.getBoundingClientRect();
  return {
    height: Math.round(rect.height),
    scrollHeight: Math.round(element.scrollHeight),
    clientHeight: Math.round(element.clientHeight),
  };
});

const SETTINGS_FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const getSettingsFocusState = async (page) => page.evaluate((selector) => {
  const dialog = document.querySelector('[role="dialog"]');
  const focusableElements = Array.from(dialog?.querySelectorAll(selector) ?? []).filter(element => (
    element.getAttribute('aria-hidden') !== 'true'
    && element.getClientRects().length > 0
  ));
  return {
    activeIndex: focusableElements.indexOf(document.activeElement),
    count: focusableElements.length,
    dialogContainsActive: Boolean(dialog?.contains(document.activeElement)),
  };
}, SETTINGS_FOCUSABLE_SELECTOR);

const focusSettingsBoundary = async (page, boundary) => page.evaluate(({ selector, boundary: targetBoundary }) => {
  const dialog = document.querySelector('[role="dialog"]');
  if (!dialog) return;
  const focusableElements = Array.from(dialog.querySelectorAll(selector)).filter(element => (
    element.getAttribute('aria-hidden') !== 'true'
    && element.getClientRects().length > 0
  ));
  const target = targetBoundary === 'first'
    ? focusableElements[0]
    : focusableElements[focusableElements.length - 1];
  target?.focus();
}, { selector: SETTINGS_FOCUSABLE_SELECTOR, boundary });

const assertHeightDeltaAtMost = (before, after, maxDelta, message) => {
  const delta = after.scrollHeight - before.scrollHeight;
  assert.equal(
    delta <= maxDelta,
    true,
    `${message}: expected delta <= ${maxDelta}, got ${delta}`,
  );
};

const waitForApp = async (url, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (response.ok) return;
    } catch {
      // Retry until Vite is ready.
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

const stopServer = async (child) => {
  if (!child || child.exitCode !== null) return;

  if (process.platform === 'win32') {
    await Promise.race([
      new Promise(resolve => {
        const killer = spawn(
          process.env.ComSpec ?? 'cmd.exe',
          ['/d', '/s', '/c', `taskkill /pid ${child.pid} /t /f`],
          { stdio: 'ignore', windowsHide: true },
        );
        killer.on('exit', resolve);
        killer.on('error', resolve);
      }),
      sleep(5000),
    ]);
    if (child.exitCode === null) child.kill();
    return;
  }

  child.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    sleep(2000),
  ]);
};

const startServer = async () => {
  if (!shouldStartServer) {
    await waitForApp(APP_URL);
    return null;
  }

  const url = new URL(APP_URL);
  const port = await getAvailablePort(url.hostname);
  url.port = String(port);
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
      },
    );

  child.stdout.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stdout.write(data);
  });
  child.stderr.on('data', data => {
    if (process.env.DEBUG_FLOW_TEST) process.stderr.write(data);
  });

  try {
    await waitForApp(APP_URL);
    return child;
  } catch (error) {
    await stopServer(child);
    throw error;
  }
};

const createRouteState = () => {
  const installedModels = new Set(['gemma4:e2b', 'user-ready:1b', 'custom-ready:1b']);
  let sttInstalled = false;
  let sttDownloadStarted = false;
  const sttDownloadRequests = [];
  const sttStopRequests = [];
  const sttDownloadStatusRequests = [];
  const pullRequests = [];
  const pullStopRequests = [];
  const pullStatusRequests = [];
  const cancelledPullModels = new Set();
  const deleteRequests = [];
  const settingsPatches = [];
  const modelStatusRequests = [];
  const modelStatusErrors = [];
  let settingsState = {
    processing: { long_audio_chunk_seconds: 30, enable_long_audio_chunking: true },
    diarization: { enabled: true, generate_during_analysis: false },
    stt: { selected_model: 'faster-whisper-large-v3', device: 'cpu' },
    preprocessing: { enabled: false, normalize_audio: false, normalization_mode: 'speechnorm' },
    privacy: { preserve_extracted_audio: true, auto_save_hwpx_copy: false, auto_save_audio_copy: false },
    summary: {
      provider: 'ollama',
      model: 'gemma4:e2b',
      model_options: [
        {
          model: 'gemma4:e2b',
          label: '2B',
          description: '용량과 속도를 우선할 때 사용합니다.',
          url: 'https://ollama.com/library/gemma4%3Ae2b',
          command: 'ollama run gemma4:e2b',
        },
        {
          model: 'gemma4:e4b',
          label: '4B',
          description: 'PC 여유가 있으면 더 큰 모델을 사용할 수 있습니다.',
          url: 'https://ollama.com/library/gemma4%3Ae4b',
          command: 'ollama run gemma4:e4b',
        },
      ],
      user_models: [
        {
          model: 'user-ready:1b',
          label: '앱 관리 모델',
          description: 'PC 삭제 상태 확인용 모델입니다.',
          source: 'user',
          managed_by_app: true,
        },
        {
          model: 'list-only:1b',
          label: '목록 전용 모델',
          description: '목록 제거 상태 확인용 모델입니다.',
          source: 'user',
        },
        {
          model: 'user-running:1b',
          label: '받는 중 삭제 차단 모델',
          description: '받는 중에는 목록 제거가 비활성화되어야 합니다.',
          source: 'user',
        },
      ],
    },
  };

  return {
    get settingsState() {
      return settingsState;
    },
    get sttInstalled() {
      return sttInstalled;
    },
    setSttInstalled(value) {
      sttInstalled = value;
    },
    get sttDownloadStarted() {
      return sttDownloadStarted;
    },
    setSttDownloadStarted(value) {
      sttDownloadStarted = value;
    },
    sttDownloadRequests,
    sttStopRequests,
    sttDownloadStatusRequests,
    // Set to a reason to report a download that failed while Settings was closed.
    sttEarlierFailure: '',
    installedModels,
    ollamaAvailable: true,
    ollamaConnectRequests: [],
    ollamaConnectFailure: false,
    ollamaConnection: {
      status: 'managed_ready',
      source: 'managed',
      executable_available: true,
      server_ready: true,
      can_auto_start: true,
      managed_runtime_available: true,
      executable_path: 'runtime\\ollama\\ollama.exe',
    },
    modelStatusRequests,
    modelStatusErrors,
    pullRequests,
    pullStopRequests,
    pullStatusRequests,
    cancelledPullModels,
    runtimeUpdateRequests: [],
    runtimeStopRequests: [],
    runtimeUpdateResolved: false,
    deleteRequests,
    searchRequests: [],
    registrationRequests: [],
    searchFailure: false,
    settingsPatches,
    settingsReads: [],
    settingsReadFailures: 0,
    patchSettings(patch) {
      settingsPatches.push(patch);
      settingsState = {
        ...settingsState,
        ...Object.fromEntries(
          Object.entries(patch).map(([key, value]) => [
            key,
            value && typeof value === 'object' && !Array.isArray(value)
              ? { ...(settingsState[key] || {}), ...value }
              : value,
          ]),
        ),
      };
    },
    addUserModel(model) {
      if (settingsState.summary.user_models.some(option => option.model === model)) return;
      settingsState.summary.user_models.push({ model, label: model, source: 'user' });
    },
    removeUserModel(model) {
      settingsState = {
        ...settingsState,
        summary: {
          ...settingsState.summary,
          user_models: settingsState.summary.user_models.filter(option => option.model !== model),
        },
      };
    },
  };
};

const rejectedDownloadFixtures = new Set(['list-only:1b', 'concurrent-added:1b', 'added-during-delete:1b',
  'late-registration:1b', 'late-registration-victim:1b']);
const immediateDownloadFixtures = new Set(['gemma4:e4b', 'new-search:1b', 'runtime-needs-update:1b']);

const installRoutes = async (page, state) => {
  const appOrigin = new URL(APP_URL).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === appOrigin ? route.continue() : route.abort());
  await page.route('**/downloads/**', route => route.abort());
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: { detail: 'Not used by this scenario' } }));
  await page.route('**/api/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));

  await page.route('**/api/settings', async route => {
    const method = route.request().method();
    if (method === 'GET') {
      state.settingsReads.push(Date.now());
      if (state.settingsGate) await state.settingsGate;
      if (state.settingsReadFailures > 0) {
        state.settingsReadFailures -= 1;
        return route.fulfill({ status: 503, body: 'Engine starting' });
      }
    }
    const patch = method === 'PATCH' ? route.request().postDataJSON() : null;
    if (patch) {
      state.patchSettings(patch);
    }
    // Capture the response before holding it so a concurrent general save cannot
    // make this simulated model response accidentally contain newer form values.
    const body = JSON.stringify(state.settingsState);
    const hold = state.settingsResponseHold;
    if (hold?.method === method && (!hold.summaryModel || patch?.summary?.model === hold.summaryModel)) {
      state.settingsResponseHold = null;
      hold.notifyArrived(route.request());
      await hold.gate;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body,
    });
  });

  await page.route('**/api/models/download', route => {
    const body = route.request().postDataJSON();
    state.sttDownloadRequests.push(body.key);
    state.sttDownloadPaused = false;
    state.setSttDownloadStarted(true);
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        key: body.key,
        active: true,
        status: 'running',
        message: '음성 인식 모델을 받는 중입니다.',
        downloaded_bytes: 104857600,
        expected_bytes: 3090839274,
        progress_percent: 3.4,
        eta_seconds: 3600,
        ...(state.sttProgressFixture || {}),
      }),
    });
  });

  await page.route('**/api/models/download/stop', route => {
    const body = route.request().postDataJSON();
    state.sttStopRequests.push(body.key);
    state.sttDownloadPaused = true;
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        key: body.key,
        active: true,
        status: 'cancelling',
        message: '모델 받기를 중지하고 있습니다.',
        downloaded_bytes: 524288000,
        expected_bytes: 3090839274,
        progress_percent: 17.0,
        eta_seconds: 2400,
        cancel_requested: true,
        ...(state.sttProgressFixture || {}),
      }),
    });
  });

  await page.route('**/api/models/download-status**', route => {
    const url = new URL(route.request().url());
    const key = url.searchParams.get('key') || '';
    state.sttDownloadStatusRequests.push(key);
    if (!state.sttDownloadStarted) {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          key,
          active: false,
          status: state.sttEarlierFailure ? 'failed' : 'idle',
          message: state.sttEarlierFailure,
          downloaded_bytes: 0,
          expected_bytes: 3090839274,
          progress_percent: null,
          eta_seconds: null,
        }),
      });
      return;
    }

    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        key,
        active: !state.sttDownloadPaused,
        status: state.sttDownloadPaused ? 'cancelled' : 'running',
        can_resume: Boolean(state.sttDownloadPaused),
        message: '음성 인식 모델을 받는 중입니다.',
        downloaded_bytes: 524288000,
        expected_bytes: 3090839274,
        progress_percent: 17.0,
        eta_seconds: 2400,
        ...(state.sttProgressFixture || {}),
      }),
    });
  });

  await page.route('**/api/models/status', async route => {
    state.modelStatusRequests.push(Date.now());
    const delayedRuntime = state.holdRuntimeInInventory;
    if (delayedRuntime) {
      state.holdRuntimeInInventory = null;
      delayedRuntime.arrived.resolve();
      await delayedRuntime.release.promise;
    }
    if (state.modelStatusGate) await state.modelStatusGate;
    const configuredModel = state.modelStatusConfiguredOverride || state.settingsState.summary.model;
    // The real backend may report installed=true for an available fallback even
    // when the configured model itself is absent.
    const installedModel = state.installedModels.has(configuredModel)
      ? configuredModel : state.installedModels.values().next().value ?? null;
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ready: state.sttInstalled,
        selected_stt_device: state.settingsState.stt.device,
        diarization_generate_during_analysis: state.settingsState.diarization.generate_during_analysis,
        summary_ready: state.installedModels.has(configuredModel),
        summary_reason: state.summaryReason,
        errors: state.modelStatusErrors,
        ollama_runtime_status: {
          key: 'ollama_runtime',
          available: state.ollamaAvailable,
          active: false,
          status: state.ollamaAvailable ? 'completed' : 'idle',
          message: state.ollamaAvailable ? '요약 프로그램이 준비되어 있습니다.' : '',
          target_path: 'runtime\\ollama',
          executable_path: state.ollamaAvailable ? 'runtime\\ollama\\ollama.exe' : '',
          downloaded_bytes: 0,
          expected_bytes: 1600000000,
          progress_percent: null,
          eta_seconds: null,
          ...(delayedRuntime?.snapshot ?? state.runtimeStatusOverride ?? {}),
        },
        ollama_connection: state.ollamaConnection,
        models: [
          {
            key: 'stt_faster_whisper',
            label: 'STT',
            repo_id: 'Systran/faster-whisper-large-v3',
            installed: state.sttInstalled,
            required: true,
            downloadable: true,
            install_url: 'https://huggingface.co/Systran/faster-whisper-large-v3',
          },
          {
            key: 'diarization',
            label: 'Diarization',
            repo_id: 'pyannote/speaker-diarization-community-1',
            installed: true,
            required: true,
            install_url: 'https://huggingface.co/pyannote/speaker-diarization-community-1',
          },
          {
            key: 'llm',
            label: 'Gemma via Ollama',
            installed: Boolean(installedModel),
            configured_model: configuredModel,
            installed_model: installedModel,
            installed_models: Array.from(state.installedModels),
            inventory_checked: state.summaryInventoryChecked !== false,
            ollama_available: state.ollamaAvailable,
            required: false,
            install_options: [...state.settingsState.summary.model_options, ...state.settingsState.summary.user_models],
          },
        ],
        stt_device_status: { gpu_detected: false, gpu_usable: false },
        system_profile: { memory_gb: 16 },
        summary_model_recommendation: {
          model: 'gemma4:e4b',
          basis: 'memory',
          message: '이 PC 메모리는 약 16GB입니다. 4B를 권장합니다.',
        },
      }),
    });
  });

  await page.route('**/api/models/ollama/connect', route => {
    assert.equal(route.request().method(), 'POST', 'checking installed models uses the explicit connect action');
    state.ollamaConnectRequests.push(Date.now());
    if (state.ollamaConnectFailure) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: 'Ollama에 연결하지 못했습니다. 다시 시도해 주세요.' }) });
    }
    state.summaryInventoryChecked = true;
    state.ollamaConnection = { ...state.ollamaConnection, status: 'managed_ready', server_ready: true };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ready: true }) });
  });

  await page.route('**/api/models/ollama/runtime-status', route => {
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        key: 'ollama_runtime',
        available: state.ollamaAvailable,
        active: false,
        status: state.ollamaAvailable ? 'completed' : 'idle',
        message: state.ollamaAvailable ? '요약 프로그램이 준비되어 있습니다.' : '',
        target_path: 'runtime\\ollama',
        executable_path: state.ollamaAvailable ? 'runtime\\ollama\\ollama.exe' : '',
        downloaded_bytes: 0,
        expected_bytes: 1600000000,
        progress_percent: null,
        eta_seconds: null,
        ...(state.runtimeStatusOverride || {}),
      }),
    });
  });

  await page.route('**/api/models/ollama/runtime/download?update=true', route => {
    assert.equal(route.request().method(), 'POST');
    assert.equal(new URL(route.request().url()).searchParams.get('update'), 'true', 'the update action explicitly requests updating the existing runtime');
    state.runtimeUpdateRequests.push(route.request().url());
    state.runtimeStatusOverride = { available: true, active: true, status: 'downloading', update_required: true,
      message: 'Ollama를 업데이트하고 있습니다.', progress_percent: 40, eta_seconds: 5 };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ key: 'ollama_runtime', ...state.runtimeStatusOverride }) });
  });
  await page.route('**/api/models/ollama/runtime/stop', route => {
    assert.equal(route.request().method(), 'POST');
    state.runtimeStopRequests.push(route.request().url());
    state.runtimeStatusOverride = { available: true, active: false, status: 'cancelled', update_required: true,
      message: '요약 프로그램 업데이트를 중지했습니다.', progress_percent: 40, cancel_requested: false };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ key: 'ollama_runtime', ...state.runtimeStatusOverride }) });
  });

  await page.route('**/api/models/ollama/pull', route => {
    const body = route.request().postDataJSON();
    const model = body.model;
    state.pullRequests.push(model);
    state.cancelledPullModels.delete(model);

    if (model === 'runtime-needs-update:1b' && !state.runtimeUpdateResolved) {
      state.runtimeStatusOverride = { available: true, active: false, status: 'completed', update_required: true };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ model, active: false, status: 'failed',
        error_code: 'runtime_update_required', message: '이 모델을 받으려면 Ollama를 업데이트해 주세요.' }) });
    }

    if (immediateDownloadFixtures.has(model)) {
      state.installedModels.add(model);
      return route.fulfill({ json: { model, active: false, status: 'completed' } });
    }
    if (rejectedDownloadFixtures.has(model)) {
      return route.fulfill({ json: { model, active: false, status: 'failed', message: '모의 다운로드 거절' } });
    }
    if (model === 'broken-model:1b') {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          model,
          active: false,
          status: 'failed',
          message: '저장 공간이 부족해 broken-model:1b 모델을 받지 못했습니다.',
        }),
      });
      return;
    }

    if (model === 'missing-ollama:1b') {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          model,
          active: false,
          status: 'failed',
          message: '요약 프로그램(Ollama)을 찾지 못했습니다. 요약 프로그램을 설치한 뒤 준비 상태 확인을 눌러 주세요. 설치 페이지가 열리지 않으면 ecomarine@korea.kr으로 문의해 주세요.',
          error: 'ollama executable not found',
        }),
      });
      return;
    }

    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        model,
        active: true,
        status: 'running',
        message: `${model} 모델을 받는 중입니다.`,
        progress_percent: state.pullProgressFixture ?? 8.5,
        eta_seconds: 1800,
      }),
    });
  });

  await page.route('**/api/models/ollama/pull/stop', route => {
    const body = route.request().postDataJSON();
    const model = body.model;
    state.pullStopRequests.push(model);
    state.cancelledPullModels.add(model);
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        model,
        active: true,
        status: 'cancelling',
        message: `${model} 모델 받기를 중지하고 있습니다.`,
        progress_percent: 25,
        eta_seconds: 900,
        cancel_requested: true,
      }),
    });
  });

  await page.route('**/api/models/ollama/pull-status**', route => {
    const url = new URL(route.request().url());
    const model = url.searchParams.get('model') || '';
    state.pullStatusRequests.push(model);

    if (state.cancelledPullModels.has(model)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          model,
          active: false,
          status: 'cancelled',
          can_resume: true,
          message: `${model} 모델 받기를 중지했습니다.`,
          cancel_requested: false,
          progress_percent: 25,
          eta_seconds: null,
          exit_code: null,
          error: '',
        }),
      });
    }

    const pullStarted = state.pullRequests.includes(model);
    if (rejectedDownloadFixtures.has(model) && pullStarted) {
      return route.fulfill({ json: { model, active: false, status: 'failed', message: '모의 다운로드 거절' } });
    }
    if (model === 'broken-model:1b' && pullStarted) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        model, active: false, status: 'failed', message: '저장 공간이 부족해 broken-model:1b 모델을 받지 못했습니다.',
      }) });
    }
    if (model === 'runtime-needs-update:1b' && pullStarted
        && (!state.runtimeUpdateResolved || state.pullRequests.filter(item => item === model).length < 2)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ model, active: false, status: 'failed',
        error_code: 'runtime_update_required', message: '이 모델을 받으려면 Ollama를 업데이트해 주세요.' }) });
    }
    if (immediateDownloadFixtures.has(model) && pullStarted) {
      state.installedModels.add(model);
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          model,
          active: false,
          status: 'completed',
          message: `${model} 모델 받기가 완료되었습니다.`,
        }),
      });
      return;
    }

    if (pullStarted) {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          model,
          active: true,
          status: 'running',
          message: `${model} 모델을 받는 중입니다.`,
          progress_percent: state.pullProgressFixture ?? 25,
          eta_seconds: 900,
        }),
      });
      return;
    }

    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        model,
        active: false,
        status: 'idle',
        message: '',
        progress_percent: null,
        eta_seconds: null,
      }),
    });
  });

  await page.route('**/api/models/ollama/search**', async route => {
    const query = new URL(route.request().url()).searchParams.get('q') || '';
    state.searchRequests.push(query);
    const hold = state.searchHold;
    if (hold?.query === query) {
      state.searchHold = null;
      hold.notifyArrived();
      await hold.gate;
    }
    if (query === 'unsupported-catalog') return route.fulfill({ status: 404, json: { detail: 'Not found' } });
    if (state.searchFailure) return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ detail: '모델을 검색하지 못했습니다. 다시 시도해 주세요.' }) });
    const names = query === 'empty-results' ? [] : query === 'many-results' ? Array.from({ length: 6 }, (_, index) => 'search-result-' + index + ':1b') : [query.includes(':') ? query : query + ':1b'];
    const models = names.map(model => ({ model, label: model, description: '검색 결과 모델', size: '1.3 GB' }));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ models, has_more: false, source: 'https://ollama.com' }) });
  });

  await page.route('**/api/models/ollama/model**', async route => {
    if (route.request().method() === 'POST') {
      const { model } = route.request().postDataJSON();
      state.registrationRequests.push(model);
      state.addUserModel(model);
      const body = JSON.stringify({ model, summary: state.settingsState.summary });
      const hold = state.registrationResponseHold;
      if (hold?.model === model) {
        state.registrationResponseHold = null;
        hold.notifyArrived();
        await hold.gate;
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body });
    }
    assert.equal(route.request().method(), 'DELETE');
    const url = new URL(route.request().url());
    const model = url.searchParams.get('model') || '';
    const deleteFiles = url.searchParams.get('delete_files') === 'true';
    state.deleteRequests.push({ model, deleteFiles });
    if (deleteFiles) {
      state.installedModels.delete(model);
    }
    // The real backend removes a user registration for both deletion modes.
    // Built-in options remain available independently of the user list.
    state.removeUserModel(model);

    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        message: deleteFiles ? `${model} 모델을 삭제했습니다.` : `${model} 모델을 목록에서 제거했습니다.`,
      }),
    });
  });

};

const expectDisabled = async (locator, expected, message) => {
  await locator.waitFor({ state: 'visible', timeout: 10000 });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const disabled = !(await locator.isEnabled());
    if (disabled === expected) return;
    await sleep(250);
  }
  assert.equal(!(await locator.isEnabled()), expected, message);
};

const openSummaryPicker = async panel => {
  const trigger = panel.locator('[aria-controls="settings-summary-options"]');
  if (await trigger.getAttribute('aria-expanded') === 'true') return;
  const speech = panel.page().locator('.settings-speech-model-picker[aria-controls="settings-speech-model-options"]');
  // Without an installed model the speech list opens by itself once models load, over the summary row.
  await speech.waitFor({ timeout: 5000 }).catch(() => undefined);
  if (await speech.count() && await speech.getAttribute('aria-expanded') === 'true') await speech.click();
  await trigger.click();
};

const revealModel = async (summaryPanel, model) => {
  await summaryPanel.locator('.settings-summary-model-list[aria-busy="false"]').waitFor({ state: 'attached' });
  await openSummaryPicker(summaryPanel);
  await summaryPanel.locator('.settings-summary-model-list[aria-busy="false"]').waitFor({ timeout: 10000 });
  const row = summaryPanel.locator('[data-model-name="' + model + '"]');
  await row.scrollIntoViewIfNeeded();
  return row;
};

const waitForHeldRequest = async (promise, message) => {
  let timeout;
  try {
    await Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(message)), 10000); })]);
  } finally {
    clearTimeout(timeout);
  }
};

const waitForSaved = async (page, predicate, message) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await page.waitForTimeout(100);
  }
  assert.fail(message);
};

const run = async () => {
  let server = null;
  let browser = null;
  let page = null;
  const state = createRouteState();
  if (process.env.SETTINGS_MODEL_SCENARIO === 'status-events') {
    state.setSttInstalled(true);
    state.settingsReadFailures = 1;
  }
  if (process.env.SETTINGS_MODEL_SCENARIO === 'controls') {
    state.settingsState.preprocessing = { enabled: true, normalize_audio: true, normalization_mode: 'auto', noise_gate: false, denoise: false, trim_silence: false };
  }
  if (['controls', 'downloads'].includes(process.env.SETTINGS_MODEL_SCENARIO)) {
    state.sttProgressFixture = { downloaded_bytes: 9272518, progress_percent: 0.3, eta_seconds: 3600 };
  }
  const originalPreprocessing = structuredClone(state.settingsState.preprocessing);
  try {
    console.log('stage: checking test server');
    server = await startServer();
    console.log('stage: server ready', APP_URL);
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    page.setDefaultTimeout(30000);
    console.log('stage: browser ready');
    await page.addInitScript(() => {
      window.__openedUrls = [];
      window.__modelStatusNotifications = [];
      window.addEventListener('analysis:settings-updated', () => window.__modelStatusNotifications.push('settings'));
      window.addEventListener('analysis:model-availability-updated', () => window.__modelStatusNotifications.push('availability'));
      window.open = url => { window.__openedUrls.push(String(url)); return null; };
      window.__TAURI__ = { core: { invoke: async (command, args = {}) => {
        if (command === 'get_backend_base_url') return window.location.origin;
        if (command === 'open_external_url') { window.__openedUrls.push(String(args.url)); return; }
        return null;
      } } };
      // Removed pins must neither reorder the list nor be rewritten by Settings.
      localStorage.setItem('smart-minutes-summary-model-pins-v2', JSON.stringify(['list-only:1b']));
    });
    await installRoutes(page, state);
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_GOTO_TIMEOUT_MS });
    console.log('stage: app loaded');
    const settingsButton = page.getByRole('complementary').getByRole('button', { name: '설정' });
    const settingsDialog = page.getByRole('dialog', { name: '설정', exact: true });
    const modelsPanel = page.locator('#settings-general-panel');
    const summaryPanel = modelsPanel.locator('#settings-summary-models');
    const ollama = modelsPanel.locator('.settings-analysis-heading, .settings-ollama');
    const selection = model => summaryPanel.getByRole('radio', { name: model + ' 요약 모델로 선택', exact: true });
    const download = model => summaryPanel.getByRole('button', { name: model + ' AI 모델 받기', exact: true })
      .or(summaryPanel.getByRole('button', { name: model + ' 이어받기', exact: true }));
    const verifyRejectedDownload = async model => {
      const reply = page.waitForResponse(response => response.url().endsWith('/api/models/ollama/pull')
        && response.request().method() === 'POST' && response.request().postDataJSON()?.model === model);
      await download(model).click();
      assert.equal((await (await reply).json()).status, 'failed');
      await download(model).and(page.locator(':not([aria-disabled="true"])')).waitFor();
    };
    const speechModelCell = modelsPanel.locator('#settings-analysis-models');
    const speechChecking = () => speechModelCell.getByRole('status').filter({ hasText: '확인 중' });
    const speechReady = () => speechModelCell.getByRole('status', { name: '음성 인식 모델 있음', exact: true });
    const speechStatusPosition = async () => speechModelCell.evaluate(cell => {
      const title = cell.querySelector('.settings-row-title')?.getBoundingClientRect();
      const status = cell.querySelector('[role="status"]')?.getBoundingClientRect();
      const name = cell.querySelector('#settings-speech-model-value > span:last-child')?.getBoundingClientRect();
      return title && status ? { titleCenter: title.top + title.height / 2, statusCenter: status.top + status.height / 2,
        titleRight: title.right, statusLeft: status.left, statusRight: status.right,
        nameCenter: name && name.top + name.height / 2, nameLeft: name?.left } : null;
    });
    const searchInput = () => settingsDialog.getByRole('textbox', { name: '요약 모델 검색', exact: true });
    const searchResults = () => settingsDialog.getByRole('region', { name: '요약 모델 검색 결과', exact: true });
    const search = async query => {
      if (!await searchResults().isVisible()) await openSummaryPicker(summaryPanel);
      await searchInput().fill(query);
      const submit = settingsDialog.getByRole('button', { name: '검색', exact: true });
      assert.equal((await submit.innerText()).trim(), '', 'model search uses a named icon button');
      assert.equal(await submit.getAttribute('type'), 'submit');
      await searchInput().press('Enter');
      await searchResults().waitFor();
    };
    const backToSettings = async () => {
      const back = settingsDialog.getByRole('button', { name: '검색 결과 닫기', exact: true });
      assert.equal((await back.innerText()).trim(), '', 'model search results use the popup close icon');
      await back.click();
      await summaryPanel.waitFor();
    };
    const captureSettings = async name => {
      if (!process.env.SETTINGS_SCREENSHOT_DIR) return;
      await mkdir(process.env.SETTINGS_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: join(process.env.SETTINGS_SCREENSHOT_DIR, name + '.png'), animations: 'disabled' });
    };
    const checkDialogSize = async () => {
      const rect = await settingsDialog.boundingBox();
      const viewport = page.viewportSize();
      assert.ok(rect.height <= Math.min(760, viewport.height - 32) + 1, 'Settings fits content up to the dialog cap');
      assert.ok(Math.abs(rect.y - Math.max(16, (viewport.height - 760) / 2)) <= 1, 'Settings keeps its top anchor when content height changes');
      assert.ok(rect.y >= 15 && rect.y + rect.height <= viewport.height - 15, 'Settings remains inside the supported window');
    };
    const visibleModelLayout = async () => summaryPanel.evaluate(panel => {
      const rows = [...panel.querySelectorAll('.settings-summary-model-list [data-model-name]')];
      return { rows: rows.map(row => {
        const rect = row.getBoundingClientRect();
        return { model: row.dataset.modelName, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }), scrollTop: panel.querySelector('#settings-additional-models').scrollTop };
    });
    const allModelNames = async () => {
      await openSummaryPicker(summaryPanel);
      await summaryPanel.locator('.settings-summary-model-list[aria-busy="false"]').waitFor();
      return summaryPanel.locator('[data-model-name]').evaluateAll(rows => rows.map(row => row.dataset.modelName));
    };
    const checkPlainModelLabels = async container => {
      assert.equal(await container.getByRole('img', { name: / 모델 정보 도움말$/ }).count(), 0, 'model lists do not expose optional description tooltip icons');
      // docs/design.md: only the normal 1360×900/860×720 windows must fit; lower windows may scroll the body.
      if (page.viewportSize().height < 720) return;
      const overflow = await settingsDialog.locator('.settings-content').evaluate(element => element.scrollHeight - element.clientHeight);
      assert.ok(overflow <= 2, 'normal model views fit the supported window without adding a scroll bar, got ' + overflow);
    };
    const addModel = async model => {
      const pullsBefore = state.pullRequests.length;
      const patchesBefore = state.settingsPatches.length;
      const selectedBefore = state.settingsState.summary.model;
      await search(model);
      await searchResults().getByRole('button', { name: model + ' 목록에 추가', exact: true }).waitFor();
      if (model === 'new-search:1b') {
        for (const [width, height] of [[917, 627], [860, 720], [1360, 900]]) {
          await page.setViewportSize({ width, height });
          await checkPlainModelLabels(searchResults());
          await captureSettings('settings-search-before-add-' + width);
          if (width === 917) {
            await settingsDialog.getByRole('img', { name: '검색 결과 도움말', exact: true }).focus();
            const guidance = page.getByRole('tooltip', { name: /Ollama/ });
            await guidance.waitFor();
            assert.ok((await guidance.innerText()).includes('검색'), 'search guidance remains available after removing per-model hints');
            await page.keyboard.press('Escape');
            await guidance.waitFor({ state: 'hidden' });
            assert.equal(await searchResults().isVisible(), true, 'Escape dismisses search guidance without leaving results');
          }
        }
      }
      const plus = searchResults().getByRole('button', { name: model + ' 목록에 추가', exact: true });
      await plus.waitFor();
      assert.equal(await plus.innerText(), '');
      assert.ok(await modelsPanel.isVisible(), 'settings stay visible behind search');
      assert.ok(await modelsPanel.evaluate(el => !!el.closest('[inert]')), 'background controls are inert');
      await plus.click();
      const viewInList = searchResults().getByRole('button', { name: model + ' 목록에서 보기', exact: true });
      await viewInList.waitFor();
      assert.equal(await viewInList.isEnabled(), true, 'an added result offers an enabled path to its list row');
      assert.equal(state.pullRequests.length, pullsBefore, 'adding a search result never downloads model files');
      assert.equal(state.settingsPatches.length, patchesBefore, 'adding a result does not change the active model');
      assert.equal(state.settingsState.summary.model, selectedBefore);
      if (model === 'new-search:1b') {
        for (const [width, height] of [[917, 627], [860, 720], [1360, 900]]) {
          await page.setViewportSize({ width, height });
          await captureSettings('settings-search-after-add-' + width);
        }
      }
      await viewInList.click();
      await summaryPanel.waitFor();
      // Do not scroll here. Returning from search must reveal the new row.
      const row = summaryPanel.locator('[data-model-name="' + model + '"]');
      try {
        await waitForSaved(page, async () => await row.count() > 0
          && await row.evaluate(element => element.contains(document.activeElement)), 'returning from added results focuses the new model action without manual pagination');
      } catch (error) {
        console.error('added-model focus:', model, await page.evaluate(() => document.activeElement?.outerHTML));
        throw error;
      }
      return row;
    };

    if (process.env.SETTINGS_MODEL_SCENARIO === 'icon-actions') {
      await page.setViewportSize({ width: 860, height: 720 });
      await settingsButton.click();
      await openSummaryPicker(summaryPanel);
      const submit = settingsDialog.getByRole('button', { name: '검색', exact: true });
      await submit.waitFor();
      assert.equal(await submit.isDisabled(), true);
      assert.equal((await submit.innerText()).trim(), '');
      assert.equal(await submit.getAttribute('type'), 'submit');
      state.searchFailure = true;
      await searchInput().fill('sample-catalog');
      await submit.click();
      await assertPlainModelSearchStatus(searchResults(), '모델 검색을 불러오지 못했습니다.');
      assert.deepEqual(state.searchRequests, ['sample-catalog']);
      state.searchFailure = false;
      await search('unsupported-catalog');
      await assertPlainModelSearchStatus(searchResults(), `모델 검색을 사용하려면 ${LOCAL_ENGINE_NAME} 프로그램을 업데이트해 주세요.`);
      await search('empty-results');
      await assertPlainModelSearchStatus(searchResults(), '검색 결과가 없습니다.');
      await search('sample-catalog');
      await searchResults().getByText('sample-catalog:1b', { exact: true }).first().waitFor();
      assert.deepEqual(state.searchRequests, ['sample-catalog', 'unsupported-catalog', 'empty-results', 'sample-catalog']);
      let rejectAddition;
      const additionPending = new Promise(resolve => { rejectAddition = resolve; });
      await page.route('**/api/models/ollama/model', async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        await additionPending;
        return route.fulfill({ status: 500, json: { detail: '모델 추가 실패' } });
      });
      try {
        const sentAddition = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/models/ollama/model');
        await searchResults().getByRole('button', { name: 'sample-catalog:1b 목록에 추가', exact: true }).click();
        await sentAddition;
        state.searchFailure = true;
        await search('catalog-offline');
        await searchResults().getByRole('status').getByText('모델 검색을 불러오지 못했습니다.', { exact: true }).waitFor();
        rejectAddition();
        await searchResults().getByRole('alert').waitFor();
        assert.ok(await searchResults().getByRole('status').getByText('모델 검색을 불러오지 못했습니다.', { exact: true }).isVisible());
        assert.equal(await searchResults().getByText('검색 결과가 없습니다.', { exact: true }).count(), 0);
      } finally {
        rejectAddition();
      }

      state.searchFailure = false;
      let releaseSearch;
      let notifySearchArrived;
      const pendingSearchArrived = new Promise(resolve => { notifySearchArrived = resolve; });
      state.searchHold = { query: 'held-model', gate: new Promise(resolve => { releaseSearch = resolve; }), notifyArrived: notifySearchArrived };
      try {
        await search('held-model');
        await waitForHeldRequest(pendingSearchArrived, 'held search request did not arrive');
        await searchResults().getByRole('status').getByText('검색 중', { exact: true }).waitFor();
        await searchInput().fill('edited-model');
        assert.equal(await searchResults().getByRole('status').count(), 0, 'editing a pending query does not announce an empty result');
        const heldResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/models/ollama/search' && new URL(response.url()).searchParams.get('q') === 'held-model');
        releaseSearch();
        await (await heldResponse).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await searchResults().getByRole('status').count(), 0, 'the abandoned response does not change the status');
        assert.equal(await searchResults().getByRole('button', { name: 'held-model:1b 목록에 추가', exact: true }).count(), 0);
        assert.equal(state.searchRequests.at(-1), 'held-model', 'editing does not submit the new query');
        await searchInput().press('Enter');
        await searchResults().getByRole('button', { name: 'edited-model:1b 목록에 추가', exact: true }).waitFor();
      } finally {
        releaseSearch();
      }
      await backToSettings();
      await searchInput().and(page.locator(':focus')).waitFor();
      await search('many-results');
      const nextPage = searchResults().getByRole('button', { name: '다음 검색 결과' });
      await nextPage.waitFor();
      await searchResults().getByRole('button', { name: / 목록에 추가$/ }).last().focus();
      await page.keyboard.press('Tab');
      await nextPage.and(page.locator(':focus')).waitFor();
      await page.getByRole('tooltip', { name: '다음 검색 결과' }).waitFor();
      await page.keyboard.press('Escape');
      await searchResults().waitFor({ state: 'hidden' });
      await searchInput().and(page.locator(':focus')).waitFor();
      console.log('ok - quiet search states, obsolete response, retry, Back focus and Escape from pagination');
      return;
    }

    if (process.env.SETTINGS_MODEL_SCENARIO === 'general-save-recovery') {
      await page.setViewportSize({ width: 1100, height: 720 });
      state.installedModels.add('gemma4:e4b');
      await settingsButton.click();
      // Hold the request before the engine applies it. A delayed response alone
      // would let a premature GET see the updated selection and hide this race.
      for (const fail of [true, false]) {
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        let pending = false;
        const holdModelChoice = async route => {
          if (route.request().method() !== 'PATCH') return route.fallback();
          pending = true;
          await gate;
          if (fail) return route.fulfill({ status: 503, body: 'save unavailable' });
          return route.fallback();
        };
        await page.route('**/api/settings', holdModelChoice);
        try {
          await openSummaryPicker(summaryPanel);
          await selection('gemma4:e4b').click();
          await waitForSaved(page, () => pending, 'summary selection reaches the engine');
          await page.keyboard.press('Escape');
          await page.keyboard.press('Escape');
          await settingsDialog.waitFor({ state: 'hidden' });
          await settingsButton.click();
          await openSummaryPicker(summaryPanel);
          await settingsDialog.waitFor();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          assert.ok(await selection('gemma4:e2b').isDisabled(), 'reopening cannot edit the previous model during a pending write');
        } finally {
          release();
        }
        const expected = fail ? 'gemma4:e2b' : 'gemma4:e4b';
        await waitForSaved(page, async () => await selection(expected).isEnabled() && await selection(expected).isChecked(),
          'the reopened choice matches the confirmed engine selection after ' + (fail ? 'failure' : 'success'));
        assert.equal(state.settingsState.summary.model, expected);
        await page.unroute('**/api/settings', holdModelChoice);
      }
      assert.equal(state.settingsPatches.filter(patch => patch.summary).length, 1);
      console.log('ok - reopened settings wait for the summary selection to succeed or fail');
      await summaryPanel.locator('[aria-controls="settings-summary-options"]').click();
      await summaryPanel.locator('#settings-summary-options').waitFor({ state: 'hidden' });
      const autoSave = modelsPanel.getByRole('checkbox', { name: '회의록 HWPX 자동 저장', exact: true });
      const diarization = modelsPanel.getByRole('checkbox', { name: '참석자 구분', exact: true });
      const retry = settingsDialog.getByRole('button', { name: '다시 저장', exact: true });
      assert.equal(await autoSave.isChecked(), false);
      let writes = 0;
      let releaseFailure;
      const failureGate = new Promise(resolve => { releaseFailure = resolve; });
      await page.route('**/api/settings', async route => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        writes++;
        if (writes === 3) return route.fulfill({ status: 503, body: 'save unavailable' });
        if (writes === 4 || writes === 6) {
          const body = route.request().postDataJSON();
          assert.equal(body.privacy.auto_save_audio_copy, true);
          state.settingsState.privacy.auto_save_audio_copy = true;
          return route.abort('connectionreset');
        }
        if (writes > 1) return route.fallback();
        await failureGate;
        return route.fulfill({ status: 503, body: 'save unavailable' });
      });
      try {
        await autoSave.check();
        await page.keyboard.press('Escape');
        await settingsDialog.waitFor({ state: 'hidden' });
        await waitForSaved(page, () => writes === 1, 'closing flushes the unsaved change');
        // The next dialog should merge the failed edit into the latest engine settings.
        state.settingsState.diarization.generate_during_analysis = true;
      } finally {
        releaseFailure();
      }
      await settingsButton.click();
      await retry.waitFor();
      assert.ok(await autoSave.isChecked(), 'failed change remains staged for retry');
      assert.ok(await diarization.isChecked(), 'an unrelated engine change is retained');
      const error = settingsDialog.getByRole('alert');
      assert.match(await error.innerText(), /회의록 HWPX 자동 저장/);
      await captureSettings('settings-save-failed-reopened');
      // Wait longer than the autosave debounce, then close/reopen without retrying.
      await sleep(800);
      await page.keyboard.press('Escape');
      await settingsDialog.waitFor({ state: 'hidden' });
      await settingsButton.click();
      await retry.waitFor();
      assert.equal(writes, 1, 'neither restoring nor closing a failed change retries it');
      state.settingsState.privacy.auto_save_audio_copy = true;
      await retry.click();
      await retry.waitFor({ state: 'hidden' });
      assert.equal(writes, 2);
      assert.ok(state.settingsState.privacy.auto_save_hwpx_copy);
      assert.ok(state.settingsState.diarization.generate_during_analysis);
      assert.ok(state.settingsState.privacy.auto_save_audio_copy, 'retry preserves a change to the same settings group after reopening');
      await page.keyboard.press('Escape');
      await settingsDialog.waitFor({ state: 'hidden' });
      await settingsButton.click();
      await autoSave.waitFor();
      assert.ok(await autoSave.isChecked());
      assert.equal(await retry.count(), 0, 'a successful retry clears recovery on subsequent opens');
      const volume = modelsPanel.getByRole('checkbox', { name: '음량 자동 보정', exact: true });
      await volume.check();
      await retry.waitFor();
      await page.keyboard.press('Escape');
      await settingsDialog.waitFor({ state: 'hidden' });
      state.settingsState.preprocessing.noise_gate = true;
      await settingsButton.click();
      await settingsDialog.getByText('다른 음성 보정 설정이 있어 켜지 못했습니다. 문의해 주세요.', { exact: true }).waitFor();
      assert.equal(await volume.isChecked(), false);
      assert.equal(await retry.count(), 0, 'an incompatible recovered choice cannot enable advanced preprocessing');
      await sleep(800);
      assert.equal(writes, 3);
      assert.equal(state.settingsState.preprocessing.enabled, false);
      await page.keyboard.press('Escape');
      await settingsDialog.waitFor({ state: 'hidden' });
      state.settingsState.privacy.auto_save_audio_copy = false;
      await settingsButton.click();
      const audioCopy = modelsPanel.getByRole('checkbox', { name: '음성 파일 자동 저장', exact: true });
      for (const closeImmediately of [false, true]) {
        await audioCopy.waitFor();
        assert.equal(await audioCopy.isChecked(), false);
        await audioCopy.check();
        await retry.waitFor();
        assert.equal(state.settingsState.privacy.auto_save_audio_copy, true, 'the engine applied the edit before the response was lost');
        await audioCopy.uncheck();
        if (closeImmediately) {
          await page.keyboard.press('Escape');
          await settingsDialog.waitFor({ state: 'hidden' });
        } else {
          await retry.waitFor({ state: 'hidden' });
        }
        await waitForSaved(page, () => !state.settingsState.privacy.auto_save_audio_copy, 'reverting an uncertain edit writes the previous value');
      }
      assert.equal(writes, 7);
      console.log('ok - close-time save failure is recovered and retried explicitly, preserving fresh engine settings (mocked APIs)');
      return;
    }

    if (process.env.SETTINGS_MODEL_SCENARIO === 'stale-inventory') {
      await settingsButton.click();
      const getSpeech = speechModelCell.getByRole('button', { name: '음성 인식 모델 받기', exact: true });
      const retry = speechModelCell.getByRole('button', { name: '음성 인식 모델 다시 확인', exact: true });
      await getSpeech.waitFor();
      // The installer completed outside the app. The last known inventory still says missing.
      state.setSttInstalled(true);
      const pattern = '**/api/models/status';
      const failLookup = route => route.fulfill({ status: 503, body: 'unavailable' });
      await page.route(pattern, failLookup);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await retry.waitFor();
      assert.equal(await getSpeech.count(), 0, 'failed refresh removes the stale download action');
      assert.equal(await speechModelCell.getByText('처음 한 번만 받으면 됩니다.').count(), 0);
      await captureSettings('settings-inventory-refresh-failed');
      await page.unroute(pattern, failLookup);
      await retry.click();
      await speechReady().waitFor();
      assert.equal(await getSpeech.count(), 0);
      assert.equal(state.sttDownloadRequests.length, 0, 'a retry only reads inventory');
      await captureSettings('settings-inventory-recovered');

      // A failed inventory read must not take away Stop for a real transfer.
      state.setSttInstalled(false);
      await refreshModelsOnFocus(page, state);
      await getSpeech.click();
      const stop = speechModelCell.getByRole('button', { name: '음성 인식 모델 중지', exact: true });
      await stop.waitFor();
      await page.route(pattern, failLookup);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await retry.waitFor();
      await stop.click();
      await waitForSaved(page, () => state.sttStopRequests.length === 1, 'the active transfer can still be stopped');
      assert.equal(await speechModelCell.getByRole('button', { name: /이어받기/ }).count(), 0);
      await page.unroute(pattern, failLookup);
      await retry.click();
      await speechModelCell.getByRole('button', { name: /이어받기/ }).waitFor();
      assert.equal(state.sttDownloadRequests.length, 1);
      console.log('ok - speech inventory refresh failure, explicit retry and active download cancellation');
      return;
    }

    if (process.env.SETTINGS_MODEL_SCENARIO === 'status-events') {
      const notifications = () => page.evaluate(() => window.__modelStatusNotifications);
      await waitForSaved(page, () => state.settingsReads.length >= 2, 'writer retries the initial failed settings read once the engine answers');
      await settingsButton.click();
      await speechReady().waitFor();
      assert.deepEqual(await notifications(), [], 'opening Settings does not publish a change');

      const settingsReadsBeforeRefresh = state.settingsReads.length;
      await refreshModelsOnFocus(page, state, 'visibilitychange');
      assert.deepEqual(await notifications(), [], 'an unchanged inventory does not publish a change');
      assert.equal(state.settingsReads.length, settingsReadsBeforeRefresh);

      state.setSttInstalled(false);
      await refreshModelsOnFocus(page, state, 'visibilitychange');
      await speechModelCell.getByRole('button', { name: '음성 인식 모델 받기', exact: true }).waitFor();
      assert.deepEqual(await notifications(), ['availability'], 'an inventory change publishes only model availability');
      assert.equal(state.settingsReads.length, settingsReadsBeforeRefresh, 'model availability does not reload writer settings');

      const diarizationToggle = modelsPanel.getByRole('checkbox', { name: '참석자 구분', exact: true });
      const heldSave = holdNextSettingsResponse(state, 'PATCH');
      await diarizationToggle.check();
      try {
        await waitForHeldRequest(heldSave.arrived, 'diarization settings save did not arrive');
        assert.deepEqual(await notifications(), ['availability'], 'an unconfirmed settings save publishes nothing');
      } finally {
        heldSave.release();
      }
      await page.waitForFunction(() => window.__modelStatusNotifications.includes('settings'));
      await waitForSaved(page, () => state.settingsReads.length > settingsReadsBeforeRefresh, 'the confirmed save reloads writer settings');
      await refreshModelsOnFocus(page, state, 'visibilitychange');
      assert.deepEqual(await notifications(), ['availability', 'settings'], 'the save and its follow-up read publish one settings change');
      assert.equal(state.settingsPatches.length, 1);

      await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await settingsDialog.waitFor({ state: 'hidden' });
      state.setSttInstalled(true);
      await settingsButton.click();
      await speechReady().waitFor();
      assert.deepEqual(await notifications(), ['availability', 'settings', 'availability'], 'reopening detects a model that became available while Settings was closed');

      const writerReady = page.locator('.writer-action-row[data-state="ready"]');
      await writerReady.waitFor();
      for (const status of [200, 503]) {
        const notificationsBeforeFailure = await notifications();
        let failing = true;
        const routePattern = '**/api/models/status';
        const simulateFailure = route => failing
          ? route.fulfill({ status, json: { ready: false, models: [], errors: ['모델 상태를 확인하지 못했습니다.'] } })
          : route.fallback();
        await page.route(routePattern, simulateFailure);
        try {
          // The real 200 error response blocks the writer immediately. For an HTTP
          // error, refresh only Settings so its retry is the sole recovery trigger.
          const failure = page.waitForResponse(response => new URL(response.url()).pathname === '/api/models/status');
          await page.evaluate(event => {
            (event === 'focus' ? window : document).dispatchEvent(new Event(event));
          }, status === 200 ? 'focus' : 'visibilitychange');
          await failure;
          if (status === 200) await page.locator('.writer-action-row[data-state="readiness-blocked"]').waitFor();
          await settingsDialog.getByText(/모델 상태를 확인하지 못했습니다/).first().waitFor();
          assert.deepEqual(await notifications(), notificationsBeforeFailure, 'a failed lookup does not publish a change');

          const readsBeforeRecovery = state.modelStatusRequests.length;
          failing = false;
          await waitForSaved(page, () => state.modelStatusRequests.length > readsBeforeRecovery, 'Settings retries without focus');
          await speechReady().waitFor();
          await page.waitForFunction(count => window.__modelStatusNotifications.length > count, notificationsBeforeFailure.length, { timeout: 5000 });
          await writerReady.waitFor({ timeout: 5000 });
          await refreshModelsOnFocus(page, state, 'visibilitychange');
          assert.deepEqual(await notifications(), [...notificationsBeforeFailure, 'availability'], 'recovery publishes exactly one model-only update');
        } finally {
          await page.unroute(routePattern, simulateFailure);
        }
      }

      await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await settingsDialog.waitFor({ state: 'hidden' });
      const notificationsBeforeWriterFailure = await notifications();
      let writerLookupFailing = true;
      await page.route('**/api/models/status', route => writerLookupFailing
        ? route.fulfill({ json: { ready: false, models: [], errors: ['모델 상태를 확인하지 못했습니다.'] } })
        : route.fallback());
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.locator('.writer-action-row[data-state="readiness-blocked"]').waitFor();
      writerLookupFailing = false;
      await writerReady.waitFor({ timeout: 10000 });
      assert.deepEqual(await notifications(), notificationsBeforeWriterFailure, 'writer recovers on its own with Settings closed');
      console.log('Settings status events passed');
      return;
    }

    if (process.env.SETTINGS_MODEL_SCENARIO === 'controls') {
      await settingsButton.click();
      await settingsDialog.waitFor();
      assert.equal(await modelsPanel.getByRole('img', { name: '음량 자동 보정 도움말' }).count(), 0);
      const volume = modelsPanel.getByRole('checkbox', { name: '음량 자동 보정', exact: true });
      const offNotice = settingsDialog.locator('.settings-normalization-notice').getByRole('status').filter({ hasText: '음량을 보정하지 않고 분석합니다.' });
      const checkNoticeAnchor = async () => {
        const notice = await offNotice.boundingBox();
        const trigger = await volume.boundingBox();
        const dialog = await settingsDialog.boundingBox();
        const gap = Math.min(Math.abs(notice.y - trigger.y - trigger.height - 8), Math.abs(trigger.y - notice.y - notice.height - 8));
        assert.ok(gap <= 2, 'normalization feedback is anchored within 8px of the switch');
        assert.ok(notice.x >= dialog.x && notice.x + notice.width <= dialog.x + dialog.width, 'notice stays within the dialog');
        assert.ok(notice.y >= dialog.y && notice.y + notice.height <= dialog.y + dialog.height, 'notice remains visible');
      };
      await volume.waitFor();
      assert.equal(await volume.isChecked(), true, 'new-install default stays enabled');
      assert.equal(await offNotice.count(), 0, 'opening settings does not announce normalization');
      await modelsPanel.getByRole('checkbox', { name: '참석자 구분', exact: true }).waitFor();
      await modelsPanel.getByRole('button', { name: '음성 인식 모델 받기', exact: true }).click();
      const assertProgressBesideStop = (track, stop) => {
        assert.ok(track.width > 0 && track.height > 0 && stop.width > 0 && stop.height > 0);
        assert.ok(track.x + track.width <= stop.x, 'progress must not overlap Stop');
        assert.ok(track.y >= stop.y && track.y + track.height <= stop.y + stop.height,
          'speech progress and Stop share the row below the model picker');
      };
      for (const width of [1360, 860]) {
        await page.setViewportSize({ width, height: 900 });
        const device = await page.locator('#settings-analysis-device .settings-row-title').boundingBox();
        const speech = await speechModelCell.locator('#settings-analysis-models-title').boundingBox();
        assert.ok(Math.abs((device.y + device.height / 2) - (speech.y + speech.height / 2)) <= 1, 'device and speech titles align while progress is visible');
        const stop = await modelsPanel.getByRole('button', { name: '음성 인식 모델 중지', exact: true }).boundingBox();
        const trigger = await speechModelCell.locator('.settings-speech-model-picker').boundingBox();
        assert.ok(stop.y >= trigger.y + trigger.height, 'Stop appears below the model picker');
        const progress = await speechModelCell.getByRole('progressbar').boundingBox();
        assertProgressBesideStop(progress, stop);
        assert.ok((await speechModelCell.boundingBox()).height <= 88, 'dropdown does not expand the settings grid');
        const panel = await modelsPanel.locator('.settings-analysis-list').boundingBox();
        const deviceSelect = await page.locator('#settings-analysis-device select').boundingBox();
        const rightEdge = box => box.x + box.width;
        const format = await modelsPanel.getByRole('combobox', { name: '다운로드 형식' }).boundingBox();
        const autoSave = await modelsPanel.getByRole('checkbox', { name: '회의록 HWPX 자동 저장' }).boundingBox();
        const firstActions = await summaryPanel.locator('[aria-controls="settings-summary-options"]').boundingBox();
        for (const control of [await volume.boundingBox(), format]) {
          assert.ok(Math.abs(rightEdge(deviceSelect) - rightEdge(control)) <= 1, 'first-column controls share a trailing edge');
        }
        assert.ok(Math.abs(rightEdge(trigger) - rightEdge(autoSave)) <= 1 && Math.abs(rightEdge(trigger) - rightEdge(firstActions)) <= 1, 'second-column actions share a trailing edge');
        assert.ok(deviceSelect.y - panel.y >= 12, 'analysis control has breathing room above it');
        assert.ok(device.x - panel.x >= 20, 'analysis content is inset from the border');
        await captureSettings('settings-analysis-aligned-' + width);
      }
      await page.setViewportSize({ width: 640, height: 720 });
      const narrowProgress = await speechModelCell.getByRole('progressbar').boundingBox();
      const narrowStop = await modelsPanel.getByRole('button', { name: '음성 인식 모델 중지', exact: true }).boundingBox();
      assertProgressBesideStop(narrowProgress, narrowStop);
      const deviceAt640 = await page.locator('#settings-analysis-device select').boundingBox();
      assert.ok(Math.abs(deviceAt640.y - (await speechModelCell.locator('.settings-analysis-model-status').boundingBox()).y) <= 1, '640px keeps the device and speech model on the same row');
      await captureSettings('settings-download-640');
      await page.setViewportSize({ width: 390, height: 720 });
      const phonePanel = await modelsPanel.locator('.settings-analysis-list').boundingBox();
      const phoneSwitch = await volume.boundingBox();
      const trailingInset = phonePanel.x + phonePanel.width - phoneSwitch.x - phoneSwitch.width;
      assert.ok(trailingInset >= 0 && trailingInset <= 16, 'single-column settings use the full row width');
      await captureSettings('settings-download-390');
      await page.setViewportSize({ width: 860, height: 900 });
      const beforeOff = await getLayoutMetrics(modelsPanel);
      await volume.uncheck();
      await offNotice.waitFor();
      await checkNoticeAnchor();
      assert.equal(await modelsPanel.getByText('음량을 보정하지 않고 분석합니다.', { exact: true }).count(), 0, 'off guidance never occupies a setting row');
      assertHeightDeltaAtMost(beforeOff, await getLayoutMetrics(modelsPanel), 1, 'off toast does not change panel height');
      await waitForSaved(page, () => state.settingsState.preprocessing.normalize_audio === false, 'turning normalization off is saved');
      await captureSettings('settings-volume-off-860');
      await page.setViewportSize({ width: 1360, height: 900 });
      await offNotice.waitFor({ state: 'hidden' });
      await volume.check();
      await waitForSaved(page, () => state.settingsState.preprocessing.normalize_audio === true, 'normalization is enabled before the next explicit off action');
      await volume.uncheck();
      await offNotice.waitFor();
      await checkNoticeAnchor();
      await captureSettings('settings-volume-off');
      await offNotice.waitFor({ state: 'hidden', timeout: 10000 });
      await volume.check();
      await waitForSaved(page, () => state.settingsState.preprocessing.normalize_audio === true, 'normalization can be enabled before testing notice dismissal');
      await volume.uncheck();
      await offNotice.waitFor();
      await settingsDialog.getByRole('button', { name: '음량 보정 안내 닫기', exact: true }).click();
      assert.equal(await offNotice.count(), 0);
      assert.equal(await volume.evaluate(element => document.activeElement === element), true, 'closing feedback returns focus to its switch');
      const autoSave = modelsPanel.getByRole('checkbox', { name: '회의록 HWPX 자동 저장', exact: true });
      await autoSave.check();
      await waitForSaved(page, () => state.settingsState.privacy.auto_save_hwpx_copy === true, 'unrelated settings can be saved after dismissing the notice');
      assert.equal(await offNotice.count(), 0, 'unrelated saves never repeat the off notice');
      await autoSave.uncheck();
      await waitForSaved(page, () => state.settingsState.privacy.auto_save_hwpx_copy === false, 'original privacy setting is restored');
      await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await settingsButton.click();
      await volume.waitFor();
      assert.equal(await volume.isChecked(), false);
      assert.equal(await offNotice.count(), 0, 'reopening a saved off state never repeats the toast');
      assert.equal(state.settingsState.preprocessing.normalization_mode, 'auto');
      assert.equal(state.settingsState.preprocessing.noise_gate, false);
      await volume.check();
      await waitForSaved(page, () => state.settingsState.preprocessing.normalize_audio === true, 'turning normalization on is saved');
      assert.equal(await offNotice.count(), 0);

      const inFlight = holdNextSettingsResponse(state, 'PATCH');
      await volume.uncheck();
      await inFlight.arrived;
      await volume.check();
      await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await settingsDialog.waitFor({ state: 'hidden' });
      await settingsButton.click();
      await settingsDialog.waitFor();
      await sleep(200);
      assert.equal(await volume.count(), 0, 'reopened settings waits for the previous dialog flush before exposing editable values');
      inFlight.release();
      await waitForSaved(page, () => state.settingsState.preprocessing.normalize_audio === true, 'closing during an older off-save flushes the latest on choice in order');
      await volume.waitFor();
      assert.equal(await volume.isChecked(), true, 'latest normalization choice survives reopening');
      await volume.uncheck();
      await waitForSaved(page, () => state.settingsState.preprocessing.normalize_audio === false, 'a new choice after reopening is saved after all previous writes');
      await volume.check();
      await waitForSaved(page, () => state.settingsState.preprocessing.normalize_audio === true, 'normalization can be enabled again');
      for (const key of ['normalization_mode', 'noise_gate', 'denoise', 'trim_silence']) {
        assert.deepEqual(state.settingsState.preprocessing[key], originalPreprocessing[key], key + ' is preserved');
      }
      await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
      state.settingsState.preprocessing = { ...originalPreprocessing, enabled: false, normalize_audio: true, noise_gate: true };
      const disabledAdvanced = structuredClone(state.settingsState.preprocessing);
      const patchesBeforeGuard = state.settingsPatches.length;
      await settingsButton.click();
      await volume.waitFor();
      assert.equal(await volume.isChecked(), false);
      await volume.click();
      await settingsDialog.getByText('다른 음성 보정 설정이 있어 켜지 못했습니다. 문의해 주세요.', { exact: true }).waitFor();
      assert.equal(await volume.isChecked(), false, 'normalization cannot silently enable a disabled noise gate');
      await sleep(800);
      assert.equal(state.settingsPatches.length, patchesBeforeGuard);
      assert.deepEqual(state.settingsState.preprocessing, disabledAdvanced, 'advanced settings are not overwritten');
      const picker = speechModelCell.locator('.settings-speech-model-picker');
      if (await picker.getAttribute('aria-expanded') === 'false') await picker.click();
      await modelsPanel.getByRole('button', { name: '음성 인식 모델 중지', exact: true }).click();
      state.setSttInstalled(true);
      await refreshModelsOnFocus(page, state);
      await picker.getByText('Whisper large-v3', { exact: true }).waitFor();
      await speechModelCell.getByRole('button', { name: 'Whisper large-v3', pressed: true, exact: true }).waitFor();
      assert.equal(await speechModelCell.getByRole('progressbar').count(), 0, 'ready models do not show a stale paused download');
      if (await picker.getAttribute('aria-expanded') === 'true') await picker.click();
      await speechReady().waitFor();
      await page.setViewportSize({ width: 860, height: 720 });
      await captureSettings('settings-ready-860');
      console.log('ok - focused alignment, normalization on/off, stable guidance and save/close/reopen (mocked APIs)');
      return;
    }

    if (process.env.SETTINGS_MODEL_SCENARIO === 'downloads') {
      const checkSingleRequest = async (button, path) => {
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        let requests = 0;
        const hold = async route => {
          requests++;
          await gate;
          return route.fallback();
        };
        await page.route(path, hold);
        try {
          await button.click();
          await waitForSaved(page, () => requests > 0, path);
          await page.keyboard.press('Enter');
          assert.equal(await button.getAttribute('aria-disabled'), 'true');
          assert.equal(await button.evaluate(el => el === document.activeElement), true);
          assert.equal(requests, 1);
        } finally {
          release();
          await page.unroute(path, hold);
        }
      };
      await settingsButton.click();
      await settingsDialog.waitFor();
      const chosenBefore = state.settingsState.summary.model;
      await checkSingleRequest(modelsPanel.getByRole('button', { name: '음성 인식 모델 받기', exact: true }), '**/api/models/download');
      await checkSingleRequest(modelsPanel.getByRole('button', { name: '음성 인식 모델 중지', exact: true }), '**/api/models/download/stop');
      const resumeStt = modelsPanel.getByRole('button', { name: '음성 인식 모델 이어받기', exact: true });
      await resumeStt.waitFor();
      for (const width of [1360, 640, 320, 1360]) {
        await page.setViewportSize({ width, height: 900 });
        const names = speechModelCell.locator('.settings-analysis-model-name');
        assert.ok(await names.count() > 0);
        assert.ok(await names.evaluateAll(items => items.every(item =>
          item.scrollWidth <= item.clientWidth && getComputedStyle(item).whiteSpace === 'nowrap'
        )), `speech model names fit a single line at ${width}px`);
      }
      await speechModelCell.locator('.settings-model-progress').getByText(/^중지됨 · .*% 진행$/, { exact: true }).waitFor();
      await captureSettings('settings-stt-paused');
      assert.equal(state.sttDownloadRequests.length, 1, 'Stop never restarts a download');
      await resumeStt.click();
      await modelsPanel.getByRole('button', { name: '음성 인식 모델 중지', exact: true }).waitFor();
      assert.equal(state.sttDownloadRequests.length, 2, 'Resume is an explicit second request');
      // A late "cancelling" reply cannot undo an already confirmed pause.
      const speechStopPath = '**/api/models/download/stop';
      let releaseSpeechStop;
      const speechStopGate = new Promise(resolve => { releaseSpeechStop = resolve; });
      const lateSpeechStop = async route => {
        state.sttProgressFixture = { can_resume: false };
        state.sttDownloadPaused = true;
        await speechStopGate;
        await route.fulfill({ json: { key: route.request().postDataJSON().key, active: true, status: 'cancelling' } });
      };
      await page.route(speechStopPath, lateSpeechStop);
      try {
        await modelsPanel.getByRole('button', { name: '음성 인식 모델 중지', exact: true }).click();
        const retryStt = modelsPanel.getByRole('button', { name: '음성 인식 모델 다시 받기', exact: true });
        await retryStt.waitFor();
        await speechModelCell.getByText('중지됨 · 17.0% 진행', { exact: true }).waitFor();
        const response = page.waitForResponse(speechStopPath);
        releaseSpeechStop();
        await (await response).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await retryStt.isVisible(), true, 'poll-confirmed stop survives a late cancelling reply');
      } finally {
        releaseSpeechStop();
        await page.unroute(speechStopPath, lateSpeechStop);
      }

      await revealModel(summaryPanel, 'user-running:1b');
      const startModel = download('user-running:1b');
      state.pullProgressFixture = 0.5;
      let releaseStart;
      const startGate = new Promise(resolve => { releaseStart = resolve; });
      let starts = 0;
      const holdStart = async route => {
        starts++;
        await startGate;
        return route.fallback();
      };
      await page.route('**/api/models/ollama/pull', holdStart);
      try {
        await startModel.click();
        await waitForSaved(page, () => starts > 0, 'summary download reaches the engine');
        await page.keyboard.press('Enter');
        assert.equal(await startModel.getAttribute('aria-disabled'), 'true', 'pending start stays focused and blocks repeats');
        assert.equal(await startModel.evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await settingsDialog.waitFor({ state: 'hidden' });
        await settingsButton.click();
        await settingsDialog.waitFor();
        await revealModel(summaryPanel, 'user-running:1b');
        await startModel.waitFor();
        assert.equal(await startModel.getAttribute('aria-disabled'), 'true', 'reopening waits for the pending start');
      } finally {
        releaseStart();
      }
      const summaryProgress = summaryPanel.getByRole('progressbar', { name: 'user-running:1b 모델 받기 진행률' });
      await summaryProgress.and(page.locator('[aria-valuenow="0.5"]')).waitFor();
      state.pullProgressFixture = 1;
      await summaryProgress.and(page.locator('[aria-valuenow="1"]')).waitFor();
      delete state.pullProgressFixture;
      await checkSingleRequest(summaryPanel.getByRole('button', { name: 'user-running:1b 중지', exact: true }), '**/api/models/ollama/pull/stop');
      await page.unroute('**/api/models/ollama/pull', holdStart);
      assert.equal(starts, 1, 'repeated activation only starts one download');
      const resumeModel = summaryPanel.getByRole('button', { name: 'user-running:1b 이어받기', exact: true });
      await resumeModel.waitFor();
      await captureSettings('settings-model-paused');
      await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
      await settingsButton.click();
      const pausedRow = await revealModel(summaryPanel, 'user-running:1b');
      await pausedRow.getByText(/중지됨 · 25\.0%/).waitFor();
      await resumeModel.waitFor();
      assert.equal(state.pullRequests.length, 1);
      await resumeModel.click();
      await summaryPanel.getByRole('button', { name: 'user-running:1b 중지', exact: true }).waitFor();
      assert.equal(state.pullRequests.length, 2);
      assert.equal(state.settingsState.summary.model, chosenBefore, 'Stop/Resume never selects a model');

      // The status poll can confirm cancellation before the stop POST comes back.
      const stopPath = '**/api/models/ollama/pull/stop';
      let releaseStop;
      const stopGate = new Promise(resolve => { releaseStop = resolve; });
      const lateStop = async route => {
        state.cancelledPullModels.add('user-running:1b');
        await stopGate;
        await route.fulfill({ json: { model: 'user-running:1b', active: false, status: 'cancelled', can_resume: true } });
      };
      const stopModel = summaryPanel.getByRole('button', { name: 'user-running:1b 중지', exact: true });
      await page.route(stopPath, lateStop);
      try {
        await stopModel.click();
        await resumeModel.click();
        await stopModel.waitFor();
        const response = page.waitForResponse(stopPath);
        releaseStop();
        await (await response).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await stopModel.isEnabled(), true, 'late stop cannot replace a resumed pull');
      } finally {
        releaseStop();
        await page.unroute(stopPath, lateStop);
      }
      const completedRow = await revealModel(summaryPanel, 'gemma4:e4b');
      await completedRow.getByRole('button', { name: 'gemma4:e4b AI 모델 받기', exact: true }).press('Enter');
      await completedRow.getByRole('radio').waitFor();
      assert.equal(await completedRow.evaluate(row => row === document.activeElement), true, 'completion keeps focus on the same model');

      state.ollamaAvailable = false;
      state.ollamaConnection = { status: 'missing', source: 'none', executable_available: false, server_ready: false, can_auto_start: false, managed_runtime_available: false };
      state.runtimeStatusOverride = { available: false, active: false, status: 'cancelled', can_resume: true,
        message: 'legacy long message', downloaded_bytes: 672000000, expected_bytes: 1600000000, progress_percent: 42 };
      await refreshModelsOnFocus(page, state);
      await modelsPanel.getByRole('button', { name: '요약 프로그램 이어받기', exact: true }).waitFor();
      assert.equal(await summaryPanel.getByText('legacy long message', { exact: true }).count(), 0);
      await captureSettings('settings-runtime-paused');
      // A restarted engine can recover progress from disk without an in-memory cancellation status.
      state.runtimeStatusOverride = { ...state.runtimeStatusOverride, status: 'idle', message: '' };
      await refreshModelsOnFocus(page, state);
      await modelsPanel.getByRole('button', { name: '요약 프로그램 이어받기', exact: true }).waitFor();
      assert.equal(await modelsPanel.getByRole('progressbar', { name: '요약 프로그램 받기 진행률', exact: true }).count(), 0);
      const pausedRuntime = state.runtimeStatusOverride;
      let runtimeResumes = 0;
      const resumeRuntime = route => {
        assert.equal(route.request().method(), 'POST');
        runtimeResumes += 1;
        state.runtimeStatusOverride = { ...pausedRuntime, active: true, status: 'downloading' };
        return route.fulfill({ json: { key: 'ollama_runtime', ...state.runtimeStatusOverride } });
      };
      await page.route('**/api/models/ollama/runtime/download', resumeRuntime);
      const normalViewport = page.viewportSize();
      await page.setViewportSize({ width: 860, height: 900 });
      const pickSummary = modelsPanel.getByRole('button', { name: '요약 모델 선택', exact: true });
      if (await pickSummary.getAttribute('aria-expanded') === 'true') await pickSummary.click();
      const runtimeRow = modelsPanel.locator('.settings-summary-runtime-progress');
      const runtimeProgress = runtimeRow.getByRole('progressbar', { name: '요약 프로그램 받기 진행률', exact: true });
      const runtimeStop = modelsPanel.getByRole('button', { name: '요약 프로그램 받기 중지', exact: true });
      const resumeButton = modelsPanel.getByRole('button', { name: '요약 프로그램 이어받기', exact: true });
      const directInstall = modelsPanel.getByRole('button', { name: /Ollama.*설치 페이지 열기|직접 설치/ });
      const modelChoiceRow = modelsPanel.locator('.settings-summary-choice-row');
      const storageTitle = settingsDialog.locator('#settings-storage-title');
      const layout = field => Promise.all([field.boundingBox(), settingsDialog.boundingBox(), storageTitle.boundingBox()]);
      const originalLayout = await layout(modelChoiceRow);
      assert.ok(originalLayout.every(Boolean));
      const [pickerBox, resumeBox] = await Promise.all([pickSummary.boundingBox(), resumeButton.boundingBox()]);
      assert.ok(pickerBox.x + pickerBox.width <= resumeBox.x && pickerBox.y === resumeBox.y, 'resume sits beside the summary model selector');
      assert.equal(await directInstall.count(), 0, 'manual setup is hidden before an automatic failure');
      await captureSettings('settings-runtime-before-860');
      const statusPath = '**/api/models/ollama/runtime-status';
      const holdStatus = async action => {
        const delayed = Promise.withResolvers();
        await page.route(statusPath, route => delayed.resolve(route), { times: 1 });
        const timer = setTimeout(() => delayed.reject(new Error('Missing runtime status refresh')), 10000);
        try {
          const [held] = await Promise.all([delayed.promise, action()]);
          return async snapshot => {
            await held.fulfill({ json: { key: 'ollama_runtime', ...snapshot } });
            await (await held.request().response()).finished();
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          };
        } finally {
          clearTimeout(timer);
        }
      };
      const releaseActive = await holdStatus(() => resumeButton.press('Enter'));
      const holdInventory = async () => {
        const hold = { snapshot: { ...state.runtimeStatusOverride }, arrived: Promise.withResolvers(), release: Promise.withResolvers() };
        state.holdRuntimeInInventory = hold;
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await waitForHeldRequest(hold.arrived.promise, 'expected a model inventory refresh');
        return async () => {
          const done = page.waitForResponse(response => new URL(response.url()).pathname === '/api/models/status');
          hold.release.resolve();
          await (await done).finished();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        };
      };
      await runtimeStop.waitFor();
      const previousActive = { key: 'ollama_runtime', ...state.runtimeStatusOverride };
      assert.equal(await runtimeStop.evaluate(el => el === document.activeElement), true, 'keyboard focus follows the stop action');
      assert.equal(runtimeResumes, 1, 'one press resumes the summary program');
      assert.equal(await pickSummary.count(), 0);
      assert.equal(await directInstall.count(), 0);
      assert.deepEqual(await layout(runtimeRow), originalLayout, 'progress replaces the selector without moving the dialog or storage');
      await captureSettings('settings-runtime-downloading-860');
      const [runtimeTrack, runtimeAction] = await Promise.all([runtimeProgress.boundingBox(), runtimeStop.boundingBox()]);
      assert.ok(runtimeTrack.x + runtimeTrack.width <= runtimeAction.x && runtimeTrack.y >= runtimeAction.y
        && runtimeTrack.y + runtimeTrack.height <= runtimeAction.y + runtimeAction.height, 'summary runtime progress and stop share the narrow row');
      const stopRuntime = route => {
        assert.equal(route.request().method(), 'POST');
        state.runtimeStatusOverride = pausedRuntime;
        return route.fulfill({ json: { key: 'ollama_runtime', ...pausedRuntime } });
      };
      await page.route('**/api/models/ollama/runtime/stop', stopRuntime);
      const releaseActiveInventory = await holdInventory();
      const releasePaused = await holdStatus(() => runtimeStop.press('Enter'));
      await resumeButton.waitFor();
      await pickSummary.waitFor();
      assert.equal(await pickSummary.evaluate(el => el === document.activeElement), true, 'focus returns to the restored selector after stopping');
      assert.deepEqual(await layout(modelChoiceRow), originalLayout, 'stopping restores the original layout');
      assert.equal(await directInstall.count(), 0, 'stopping does not expose manual setup');
      await captureSettings('settings-runtime-stopped-860');
      await releaseActive(previousActive);
      assert.equal(await runtimeStop.count(), 0, 'a late active status must not undo stop');
      await releaseActiveInventory();
      assert.equal(await runtimeStop.count(), 0, 'a late active inventory must not undo stop');
      assert.equal(await resumeButton.count(), 1);
      await page.unroute('**/api/models/ollama/runtime/stop', stopRuntime);
      const releasePausedInventory = await holdInventory();
      await resumeButton.press('Enter');
      await runtimeStop.waitFor();
      await releasePaused(pausedRuntime);
      assert.equal(await runtimeStop.count(), 1, 'a late paused status must not undo resume');
      await releasePausedInventory();
      assert.equal(await runtimeStop.count(), 1, 'a late paused inventory must not undo resume');
      assert.equal(runtimeResumes, 2, 'each start produces one request');
      const completingProgram = page.waitForResponse(response => new URL(response.url()).pathname === '/api/models/status');
      state.runtimeStatusOverride = { ...pausedRuntime, active: true, status: 'extracting', progress_percent: 100 };
      await runtimeRow.getByText('설치 중', { exact: true }).waitFor();
      assert.deepEqual(await layout(runtimeRow), originalLayout, 'extracting uses the exact same row');
      await captureSettings('settings-runtime-installing-860');
      state.ollamaAvailable = true;
      state.ollamaConnection = { ...state.ollamaConnection, status: 'managed_running', executable_available: true, server_ready: true, managed_runtime_available: true };
      state.runtimeStatusOverride = { available: true, active: false, status: 'completed', can_resume: false, progress_percent: 100 };
      await pickSummary.waitFor();
      assert.equal(await runtimeStop.count(), 0);
      assert.equal(await pickSummary.evaluate(el => el === document.activeElement), true, 'completion also returns focus to the selector');
      assert.deepEqual(await layout(modelChoiceRow), originalLayout, 'completion restores the original layout');
      assert.equal(await directInstall.count(), 0);
      await (await completingProgram).finished();
      await captureSettings('settings-runtime-completed-860');
      await page.unroute('**/api/models/ollama/runtime/download', resumeRuntime);
      state.ollamaAvailable = false;
      state.ollamaConnection = { status: 'missing', source: 'none', executable_available: false, server_ready: false, can_auto_start: false, managed_runtime_available: false };
      state.runtimeStatusOverride = { available: false, active: false, can_resume: false, status: 'idle', downloaded_bytes: 0, progress_percent: null };
      await refreshModelsOnFocus(page, state);
      await modelsPanel.getByRole('button', { name: '요약 프로그램 받기', exact: true }).waitFor();
      assert.equal(await modelsPanel.getByRole('button', { name: '요약 프로그램 이어받기', exact: true }).count(), 0, 'discarded/empty state offers a fresh download');
      assert.equal(await directInstall.count(), 0);
      assert.deepEqual(await layout(modelChoiceRow), originalLayout, 'fresh download uses the same row');
      await captureSettings('settings-runtime-ready-860');
      state.runtimeStatusOverride = { ...state.runtimeStatusOverride, status: 'failed', message: '회사 보안 정책 또는 인터넷 연결 문제일 수 있습니다. 사내망 담당자와 someone@example.com으로 문의해 주세요.' };
      await refreshModelsOnFocus(page, state);
      await modelsPanel.getByText('받지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.', { exact: true }).waitFor();
      assert.equal(await settingsDialog.getByText(/someone@example.com/).count(), 0);
      const retryRuntime = modelsPanel.getByRole('button', { name: '요약 프로그램 다시 받기', exact: true });
      await retryRuntime.waitFor();
      assert.equal(await directInstall.count(), 0, 'failed automatic installation offers only the app-managed retry');
      assert.deepEqual(await layout(modelChoiceRow), originalLayout, 'the inline failure leaves the rest of Settings in place');
      await captureSettings('settings-runtime-failed-860');
      const openedBeforeRuntimeRetry = await page.evaluate(() => window.__openedUrls.length);
      const failedRetry = route => route.fulfill({ json: { key: 'ollama_runtime', ...state.runtimeStatusOverride } });
      await page.route('**/api/models/ollama/runtime/download', failedRetry);
      try {
        const retryResponse = page.waitForResponse(response => response.request().method() === 'POST'
          && new URL(response.url()).pathname === '/api/models/ollama/runtime/download');
        await retryRuntime.press('Enter');
        await (await retryResponse).finished();
        assert.equal(await page.evaluate(() => window.__openedUrls.length), openedBeforeRuntimeRetry, 'retry stays in the app');
      } finally {
        await page.unroute('**/api/models/ollama/runtime/download', failedRetry);
      }
      const backup = settingsDialog.getByRole('group', { name: '회의록 백업' });
      for (const width of [860, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => document.fonts.ready);
        const cards = await Promise.all([
          ['회의록 백업 내보내기', '회의록·폴더를 저장합니다(음성 파일 제외).'],
          ['회의록 백업 가져오기', '기존 회의록을 유지하며 백업을 추가합니다.'],
        ].map(async ([label, description]) => {
          const card = backup.getByRole('button', { name: label, exact: true });
          assert.ok(await card.isEnabled());
          const copy = card.getByText(description, { exact: true });
          assert.equal(await copy.getAttribute('id'), await card.getAttribute('aria-describedby'));
          const { copyBounds, fallbackLines } = await copy.evaluate(node => {
            const range = document.createRange();
            range.selectNodeContents(node);
            const copyBounds = [...range.getClientRects()].map(({ left, right }) => ({ left, right }));
            node.style.fontFamily = 'sans-serif';
            const fallbackLines = range.getClientRects().length;
            node.style.removeProperty('font-family');
            return { copyBounds, fallbackLines };
          });
          const box = await card.boundingBox();
          assert.equal(copyBounds.length, 1, `description fits on one line at ${width}px`);
          assert.equal(fallbackLines, 1, `description stays on one line while the font loads at ${width}px`);
          assert.ok(copyBounds[0].left > box.x && copyBounds[0].right < box.x + box.width);
          return box;
        }));
        assert.equal(cards[0].y, cards[1].y);
        assert.equal(cards[0].height, cards[1].height);
        await captureSettings('settings-backup-cards-' + width);
      }
      await page.evaluate(() => {
        const createObjectURL = URL.createObjectURL;
        const anchorClick = HTMLAnchorElement.prototype.click;
        URL.createObjectURL = blob => {
          window.__settingsBackupBlob = blob;
          return createObjectURL(blob);
        };
        HTMLAnchorElement.prototype.click = function () {
          if (this.download.startsWith('LMO-회의록-백업-')) {
            window.__settingsBackupFilename = this.download;
            return;
          }
          return anchorClick.call(this);
        };
      });
      await backup.getByRole('button', { name: '회의록 백업 내보내기', exact: true }).press('Enter');
      await settingsDialog.getByRole('status').filter({ hasText: '음성 파일은 제외했습니다.' }).waitFor();
      assert.match(await page.evaluate(() => window.__settingsBackupFilename), /^LMO-회의록-백업-.*\.json$/);
      const syntheticBackup = await page.evaluate(() => window.__settingsBackupBlob.text());
      assert.equal(JSON.parse(syntheticBackup).format, 'lmo-meeting-library');
      const fileChooser = page.waitForEvent('filechooser');
      await backup.getByRole('button', { name: '회의록 백업 가져오기', exact: true }).press('Enter');
      await (await fileChooser).setFiles({ name: 'synthetic-backup.json', mimeType: 'application/json', buffer: Buffer.from(syntheticBackup) });
      await settingsDialog.getByRole('status').filter({ hasText: '가져왔습니다.' }).waitFor();
      await page.setViewportSize(normalViewport);
      for (const width of [1360, 860]) {
        await page.setViewportSize({ width, height: 900 });
        await captureSettings('settings-download-short-error-' + width);
        assert.equal(await settingsDialog.evaluate(el => el.scrollWidth > el.clientWidth), false);
      }
      console.log('ok - focused STT/model/runtime stop, resume, empty state and short error copy (mocked APIs)');
      return;
    }

    let releaseModelStatus;
    state.modelStatusGate = new Promise(resolve => { releaseModelStatus = resolve; });
    state.summaryInventoryChecked = false;
    state.setSttInstalled(true);
    console.log('stage: opening pending settings');
    await settingsButton.click();
    await settingsDialog.waitFor();
    await openSummaryPicker(summaryPanel);
    console.log('stage: pending settings visible');
    await speechChecking().waitFor();
    const checkingPositions = new Map();
    const storageTop = async () => (await settingsDialog.locator('#settings-storage-title').boundingBox()).y;
    await summaryPanel.getByRole('status', { name: '요약 모델 확인 중' }).waitFor();
    await summaryPanel.getByText('user-ready:1b', { exact: true }).waitFor();
    assert.ok(await selection('gemma4:e2b').isChecked(), 'the saved choice appears before the model inventory answers');
    assert.ok(await selection('gemma4:e2b').isDisabled());
    assert.ok(await summaryPanel.getByRole('button', { name: 'user-ready:1b 삭제 옵션' }).isDisabled());
    assert.ok(await summaryPanel.getByRole('status', { name: '요약 모델 확인 중' }).locator('svg').evaluate(icon =>
      icon.getAnimations().some(animation => animation.playState === 'running')), 'checking indicator spins while the inventory is pending');
    for (const [width, height] of [[917, 627], [860, 720], [1360, 900]]) {
      await page.setViewportSize({ width, height });
      const position = await speechStatusPosition();
      assert.ok(position && position.statusLeft >= position.titleRight, 'speech model checking status stays to the right of its title');
      assert.ok(Math.abs(position.titleCenter - position.statusCenter) <= 1, 'speech model checking status shares the title row');
      checkingPositions.set(width, { ...position, storage: await storageTop() });
      await captureSettings('settings-speech-checking-' + width);
    }
    assert.equal(await speechModelCell.getByText('모델 상태를 불러오는 중입니다.', { exact: true }).count(), 0, 'loading does not add a separate status row below the model title');
    assert.equal(await summaryPanel.getByRole('button', { name: /(?:gemma|user|list|search|broken)[^ ]* (?:AI 모델 받기|이어받기)$/ }).count(), 0, 'pending inventory never guesses a missing model');
    state.modelStatusGate = null;
    releaseModelStatus();
    await ollama.getByRole('button', { name: '연결 다시 확인', exact: true }).waitFor();
    await speechReady().waitFor();
    assert.equal((await speechReady().innerText()).trim(), '');
    assert.equal(await speechReady().locator('svg.lucide-check').count(), 1);
    const readyPosition = await speechStatusPosition();
    assert.ok(readyPosition.statusRight <= readyPosition.nameLeft, 'ready check precedes the selected model name');
    assert.ok(Math.abs(readyPosition.nameCenter - readyPosition.statusCenter) <= 1);
    // Compare the same model list, before changing the fixture and reopening Settings.
    for (const [width, height] of [[917, 627], [860, 720], [1360, 900]]) {
      await page.setViewportSize({ width, height });
      const delta = await storageTop() - checkingPositions.get(width).storage;
      assert.ok(Math.abs(delta) <= 1, width + 'px: storage moved ' + delta + 'px after model lookup');
    }
    assert.equal(await selection('gemma4:e2b').isChecked(), true, 'configured choice remains visible while inventory is unknown');
    assert.equal(await selection('gemma4:e2b').isDisabled(), true, 'unknown inventory cannot change selection');
    assert.equal(await summaryPanel.getByRole('button', { name: /(?:gemma|user|list|search|broken)[^ ]* (?:AI 모델 받기|이어받기)$/ }).count(), 0, 'unconfirmed inventory keeps downloads unavailable');
    assert.equal(await summaryPanel.locator('select').count(), 0, 'model choice is not repeated in a select dropdown');
    assert.equal(await summaryPanel.getByRole('button', { name: /고정/ }).count(), 0, 'pin controls are removed');
    // Match the reported real screen: two registered models, stopped runtime, inventory unknown.
    const originalUsers = structuredClone(state.settingsState.summary.user_models);
    const originalConnection = { ...state.ollamaConnection };
    state.settingsState.summary.user_models = [];
    state.ollamaConnection = { ...originalConnection, status: 'managed_stopped', server_ready: false };
    state.setSttInstalled(true);
    if (await summaryPanel.locator('#settings-summary-options').isVisible()) await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await settingsDialog.waitFor({ state: 'hidden' });
    let releaseTwoModels;
    state.modelStatusGate = new Promise(resolve => { releaseTwoModels = resolve; });
    await settingsButton.click();
    await summaryPanel.getByRole('status', { name: '요약 모델 확인 중' }).waitFor();
    await openSummaryPicker(summaryPanel);
    await page.waitForFunction(() => document.querySelectorAll('.settings-summary-model-list [data-model-name]').length === 2);
    const stoppedPositions = new Map();
    for (const [width, height] of [[917, 627], [860, 720], [1360, 900]]) {
      await page.setViewportSize({ width, height });
      stoppedPositions.set(width, { storage: await storageTop(), dialog: await settingsDialog.boundingBox() });
    }
    state.modelStatusGate = null;
    releaseTwoModels();
    await ollama.getByRole('button', { name: 'Ollama 실행', exact: true }).waitFor();
    for (const [width, height] of [[917, 627], [860, 720], [1360, 900]]) {
      await page.setViewportSize({ width, height });
      await checkDialogSize();
      const metrics = await summaryPanel.evaluate(section => {
        const content = section.closest('.settings-content');
        const panel = section.querySelector('.settings-summary-panel');
        const rows = [...section.querySelectorAll('[data-model-name]')];
        const footer = content.querySelector('.settings-ollama .settings-model-footer');
        const button = content.querySelector('[aria-label="Ollama 실행"]');
        const firstRow = rows[0]?.getBoundingClientRect();
        return { panelHeight: panel.getBoundingClientRect().height,
          listHeight: section.querySelector('.settings-summary-model-list').getBoundingClientRect().height,
          rowHeight: firstRow?.height,
          overflowY: content.scrollHeight - content.clientHeight,
          rowCount: rows.length, firstModel: rows[0]?.dataset.modelName,
          separateStatus: !section.contains(button) && button.closest('.settings-analysis-heading') !== null
            && button.getBoundingClientRect().bottom <= section.getBoundingClientRect().top,
          footerHeight: footer.getBoundingClientRect().height,
          storageBottom: document.querySelector('[aria-labelledby="settings-storage-title"]').getBoundingClientRect().bottom,
          contentBottom: content.getBoundingClientRect().bottom };
      });
      assert.equal(metrics.rowCount, 2, 'real inventory is not padded with mock model names');
      assert.equal(metrics.firstModel, 'gemma4:e2b', 'the first registered option keeps its place despite unknown inventory');
      assert.ok(metrics.listHeight >= metrics.rowHeight * 2 - 1 && metrics.listHeight <= metrics.rowHeight * 2 + 1, 'two models occupy two rows');
      assert.ok(metrics.panelHeight <= 160, 'search and two compact rows');
      // docs/design.md: normal 1360×900/860×720 windows fit without scrolling; lower windows (917×627) may scroll the body.
      if (height >= 720) {
        assert.ok(metrics.overflowY <= 2, width + 'px: unknown inventory does not push storage out, got ' + metrics.overflowY);
        assert.ok(metrics.storageBottom <= metrics.contentBottom + 1, width + 'px: storage controls remain visible');
      }
      assert.equal(metrics.separateStatus, true);
      assert.equal(metrics.footerHeight, 0, 'a single page has no empty footer');
      assert.equal(await selection('gemma4:e2b').isChecked(), true);
      assert.equal(await selection('gemma4:e4b').isDisabled(), true);
      assert.equal(await summaryPanel.getByRole('button', { name: / 받기$/ }).count(), 0);
      assert.equal(await summaryPanel.getByRole('button', { name: '다음 모델', exact: true }).count(), 0);
      const readyStatusAtWidth = await speechStatusPosition();
      const beforeStart = stoppedPositions.get(width);
      assert.ok(Math.abs(await storageTop() - beforeStart.storage) <= 1, width + 'px: showing the start action keeps storage in place');
      const afterStart = await settingsDialog.boundingBox();
      assert.ok(Math.abs(afterStart.height - beforeStart.dialog.height) <= 1, width + 'px: showing the start action keeps dialog height');
      assert.ok(afterStart.height <= 601, width + 'px: no unused second row below the storage controls');
      assert.ok(Math.abs(await storageTop() - checkingPositions.get(width).storage) <= 1, 'model count does not move storage');
      assert.ok(readyStatusAtWidth.statusRight <= readyStatusAtWidth.nameLeft, width + 'px: ready check precedes its model name');
      assert.ok(Math.abs(readyStatusAtWidth.nameCenter - readyStatusAtWidth.statusCenter) <= 1);
      const selectAlignment = await modelsPanel.evaluate(panel => {
        const device = panel.querySelector('#settings-analysis-device select')?.getBoundingClientRect();
        const format = panel.querySelector('select[aria-label="다운로드 형식"]')?.getBoundingClientRect();
        return device && format ? { widthDifference: Math.abs(device.width - format.width), rightDifference: Math.abs(device.right - format.right) } : null;
      });
      assert.ok(selectAlignment && selectAlignment.widthDifference <= 1 && selectAlignment.rightDifference <= 1, width + 'px: device and download-format selects share width and right alignment');
      if (process.env.SETTINGS_SCREENSHOT_DIR) {
        await mkdir(process.env.SETTINGS_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({ path: join(process.env.SETTINGS_SCREENSHOT_DIR, 'settings-unconfirmed-two-models-' + width + '.png') });
      }
    }
    const pullsBeforePreparing = state.pullRequests.length;
    const connectsBeforePreparing = state.ollamaConnectRequests.length;
    for (const scenario of ['managed_starting', 'runtime_preparing']) {
      if (scenario === 'runtime_preparing') state.modelStatusErrors.push('GPU 가속을 사용할 수 없습니다.');
      state.ollamaConnection = { ...originalConnection, status: scenario === 'managed_starting' ? 'managed_starting' : 'managed_ready' };
      state.summaryReason = scenario === 'runtime_preparing' ? 'runtime_preparing' : undefined;
      state.summaryInventoryChecked = scenario === 'runtime_preparing';
      await refreshModelsOnFocus(page, state);
      await ollama.getByText('AI 모델 사용을 준비하고 있습니다.', { exact: true }).waitFor();
      assert.equal(await ollama.getByRole('button', { name: /^(Ollama 실행|연결 다시 확인)$/ }).count(), 0, 'preparing is informational and offers no duplicate connection action');
      assert.equal(state.pullRequests.length, pullsBeforePreparing, 'preparing cannot download a model automatically');
      assert.equal(state.ollamaConnectRequests.length, connectsBeforePreparing, 'preparing does not send another connection action');
      await captureSettings('settings-summary-preparing-' + scenario);
    }
    const requestsBeforeAutomaticReady = state.modelStatusRequests.length;
    state.summaryReason = undefined;
    state.ollamaConnection = originalConnection;
    state.summaryInventoryChecked = true;
    await ollama.getByText('AI 모델 사용을 준비하고 있습니다.', { exact: true }).waitFor({ state: 'hidden', timeout: 10000 });
    assert.ok(state.modelStatusRequests.length > requestsBeforeAutomaticReady, 'preparing refreshes readiness without a focus event or user action');
    assert.equal(await selection('gemma4:e2b').isEnabled(), true, 'automatic readiness refresh restores model selection');
    assert.equal(await speechModelCell.getByText('GPU 가속을 사용할 수 없습니다.', { exact: false }).count(), 1, 'a separate GPU warning does not stop the summary readiness refresh');
    state.modelStatusErrors.length = 0;
    state.modelStatusErrors.push('모델 환경 설정을 확인해 주세요.');
    await refreshModelsOnFocus(page, state);
    let releaseManualModelStatus;
    state.modelStatusGate = new Promise(resolve => { releaseManualModelStatus = resolve; });
    await speechModelCell.getByRole('button', { name: '음성 인식 모델 다시 확인', exact: true }).click();
    await speechChecking().waitFor();
    const manualCheckingPosition = await speechStatusPosition();
    assert.ok(manualCheckingPosition.statusLeft >= manualCheckingPosition.titleRight, 'manual checking uses the heading status slot');
    assert.ok(Math.abs(manualCheckingPosition.titleCenter - manualCheckingPosition.statusCenter) <= 1, 'manual checking does not add a separate heading row');
    assert.equal(await speechModelCell.getByText('환경 확인 중', { exact: true }).count(), 0);
    await captureSettings('settings-speech-manual-checking');
    state.modelStatusErrors.length = 0;
    state.modelStatusGate = null;
    releaseManualModelStatus();
    await speechReady().waitFor();
    state.settingsState.summary.user_models = originalUsers;
    state.ollamaConnection = originalConnection;
    state.setSttInstalled(false);
    state.summaryInventoryChecked = true;
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.keyboard.press('Escape');
    await settingsDialog.waitFor({ state: 'hidden' });
    let releaseSettings;
    state.settingsGate = new Promise(resolve => { releaseSettings = resolve; });
    await settingsButton.click();
    await openSummaryPicker(summaryPanel);
    await summaryPanel.locator('.settings-summary-model-list').getByText('gemma4:e2b', { exact: true }).waitFor();
    assert.equal(await summaryPanel.locator('input:checked').count(), 0, 'no selection is guessed before settings arrive');
    assert.ok(await selection('gemma4:e2b').isDisabled());
    state.settingsGate = null;
    releaseSettings();
    await summaryPanel.locator('[role="radiogroup"][aria-busy="false"]').waitFor();
    assert.equal(await selection('gemma4:e2b').isChecked(), true);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('smart-minutes-summary-model-pins-v2'))), ['list-only:1b'], 'old pin preferences are no longer read or rewritten');

    await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).focus();
    await focusSettingsBoundary(page, 'last');
    await page.keyboard.press('Tab');
    assert.equal((await getSettingsFocusState(page)).activeIndex, 0, 'Tab wraps inside Settings');
    await focusSettingsBoundary(page, 'first');
    await page.keyboard.press('Shift+Tab');
    const focusState = await getSettingsFocusState(page);
    assert.equal(focusState.activeIndex, focusState.count - 1, 'Shift+Tab wraps inside Settings');
    await page.keyboard.press('Escape');
    await settingsDialog.waitFor({ state: 'hidden' });
    state.settingsGate = new Promise(resolve => { releaseSettings = resolve; });
    await settingsButton.click();
    await openSummaryPicker(summaryPanel);
    await summaryPanel.locator('.settings-summary-model-list').getByText('user-ready:1b', { exact: true }).waitFor();
    assert.ok(await selection('user-ready:1b').isDisabled(), 'previously seen names are read-only until refreshed');
    await search('user-ready:1b');
    await searchResults().getByText('목록 확인 중', { exact: true }).waitFor();
    assert.equal(await searchResults().getByRole('button', { name: /목록에서 보기|목록에 추가/ }).count(), 0);
    state.settingsGate = null;
    releaseSettings();
    await searchResults().getByRole('button', { name: 'user-ready:1b 목록에서 보기' }).waitFor();
    await backToSettings();
    await searchInput().clear();
    await summaryPanel.locator('[role="radiogroup"][aria-busy="false"]').waitFor();

    console.log('stage: pending inventory and focus passed');
    // Prepared-state layout:4 visible rows per page; normal wide/narrow windows fit.
    state.setSttInstalled(true);
    await refreshModelsOnFocus(page, state);
    for (const [width, height] of [[1360, 900], [860, 720]]) {
      await page.setViewportSize({ width, height });
      await checkDialogSize();
      const metrics = await modelsPanel.evaluate(element => {
        const content = element.closest('.settings-content') || element;
        const top = selector => element.querySelector(selector)?.getBoundingClientRect().top;
        const rows = [...element.querySelectorAll('.settings-summary-model-list [data-model-name]')].map(row => row.getBoundingClientRect());
        return {
          analysis: top('#settings-analysis-models'), summary: top('#settings-summary-models'), storage: top('#settings-storage-title'),
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          overflowY: content.scrollHeight - content.clientHeight,
          modelCount: rows.length,
          stacked: rows.length > 1 && rows[0].bottom <= rows[1].top + 1,
        };
      });
      assert.ok(metrics.analysis < metrics.summary && metrics.summary < metrics.storage, width + 'px: settings retain analysis/model/storage order');
      assert.equal(metrics.overflowX, 0, width + 'px: no horizontal overflow');
      assert.ok(metrics.overflowY <= 2, width + 'px: prepared settings fit without scrolling, got ' + metrics.overflowY);
      assert.ok(metrics.modelCount > 4 && metrics.stacked, 'models share a single scrollable column');
      assert.equal(await settingsDialog.getByRole('tab').count(), 0, 'settings no longer manages records');
      assert.equal(await searchInput().count(), 1, 'only one model search appears');
      assert.equal(await summaryPanel.locator('select').count(), 0);
      const storagePairs = await modelsPanel.locator('[aria-labelledby="settings-storage-title"] .settings-paired-row').evaluateAll(rows => rows.map(row => {
        const [a, b] = [...row.children].map(child => child.getBoundingClientRect());
        return a && b && Math.abs(a.top - b.top) <= 1 && a.right <= b.left + 1 && Math.abs(a.width - b.width) <= 1;
      }));
      assert.equal(storagePairs.length, 2);
      assert.ok(storagePairs.every(Boolean), width + 'px: storage forms aligned2×2 controls');
      if (process.env.SETTINGS_SCREENSHOT_DIR) {
        await mkdir(process.env.SETTINGS_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({ path: join(process.env.SETTINGS_SCREENSHOT_DIR, 'settings-model-flow-' + width + '.png') });
      }
    }
    await page.setViewportSize({ width: 1360, height: 900 });
    await revealModel(summaryPanel, 'user-running:1b');
    assert.ok(await summaryPanel.locator('#settings-additional-models').evaluate(el => el.scrollTop > 0));
    await revealModel(summaryPanel, 'gemma4:e2b');
    const currentRow = summaryPanel.locator('[data-model-name="gemma4:e2b"]');
    assert.equal(await currentRow.getByRole('radio').isChecked(), true);
    const selectedAppearance = await summaryPanel.locator('.settings-summary-model-list').evaluate(list => {
      const selected = list.querySelector('[data-model-selected="true"]');
      const other = list.querySelector('[data-model-selected="false"]');
      const selectedInput = selected.querySelector('input[type="radio"]');
      return { selectedBackground: getComputedStyle(selected).backgroundColor,
        otherBackground: getComputedStyle(other).backgroundColor,
        selectedDot: getComputedStyle(selectedInput, '::after').width,
        clearDot: getComputedStyle(list.querySelector('input[type="radio"]:not(:checked)'), '::after').content };
    });
    assert.equal(selectedAppearance.selectedBackground, selectedAppearance.otherBackground, 'selection is not repeated as a colored row background');
    assert.equal(selectedAppearance.selectedDot, '7px', 'selected radio has a visible check');
    assert.equal(selectedAppearance.clearDot, 'none', 'unselected radio has no dot');
    const activeDelete = currentRow.getByRole('button', { name: 'gemma4:e2b 삭제 옵션', exact: true });
    assert.equal(await activeDelete.count(), 0, 'current model cannot be deleted through its trash action');

    assert.equal(await modelsPanel.getByRole('checkbox', { name: '음성 정리', exact: true }).count(), 0, 'the retired audio-cleanup switch is absent');
    assert.equal(await modelsPanel.getByRole('checkbox', { name: '음량 자동 보정', exact: true }).isChecked(), false, 'the volume switch reflects the existing disabled setting');
    assert.equal(await settingsDialog.getByRole('img', { name: '분석 장치 도움말' }).count(), 0);
    assert.equal(await settingsDialog.getByRole('img', { name: '음량 자동 보정 도움말' }).count(), 0);
    for (const label of ['참석자 구분', '회의록 HWPX 자동 저장', '재생용 음성 보관', '음성 파일 자동 저장']) {
      const help = settingsDialog.getByRole('img', { name: label + ' 도움말', exact: true });
      await help.focus();
      await page.getByRole('tooltip').waitFor();
      assert.ok((await page.getByRole('tooltip').innerText()).trim().length > 0);
      if (label === '참석자 구분') {
        assert.equal(await help.evaluate(node => node.closest('[title]')?.title ?? ''), '');
        const icon = await help.boundingBox();
        const tip = await page.getByRole('tooltip').boundingBox();
        assert.ok(tip.y + tip.height < icon.y && Math.abs(tip.x + tip.width / 2 - icon.x - icon.width / 2) < 2);
      }
      await page.keyboard.press('Escape');
      await page.getByRole('tooltip').waitFor({ state: 'hidden' });
      assert.equal(await settingsDialog.isVisible(), true, 'Escape dismisses help without closing Settings');
      await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).focus();
    }
    const beforeTooltip = await getLayoutMetrics(modelsPanel);
    await settingsDialog.getByRole('img', { name: '음성 파일 자동 저장 도움말', exact: true }).hover();
    await page.getByRole('tooltip').waitFor();
    assert.match(await page.getByRole('tooltip').innerText(), /WAV/, 'hover replaces the keyboard tooltip without moving focus');
    assert.equal(await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true })
      .evaluate(button => document.activeElement === button), true);
    assert.deepEqual(await getLayoutMetrics(modelsPanel), beforeTooltip, 'tooltip does not move or resize the settings work surface');
    await page.keyboard.press('Escape');
    await page.getByRole('tooltip').waitFor({ state: 'hidden' });
    assert.equal(await settingsDialog.isVisible(), true, 'Escape closes the hovered explanation even when Settings close has focus');
    await page.mouse.move(0, 0);

    assert.equal(await summaryPanel.getByRole('img', { name: / 모델 정보 도움말$/ }).count(), 0);
    await settingsDialog.getByRole('img', { name: '음성 파일 자동 저장 도움말', exact: true }).click();
    await page.getByRole('tooltip').waitFor();
    assert.ok((await page.getByRole('tooltip').innerText()).trim().length > 0, 'storage guidance also opens by clicking its help control');
    await page.keyboard.press('Escape');
    await page.getByRole('tooltip').waitFor({ state: 'hidden' });
    assert.equal(await settingsDialog.isVisible(), true, 'Escape dismisses clicked storage guidance without closing Settings');

    const preserveAudio = modelsPanel.getByRole('checkbox', { name: '재생용 음성 보관', exact: true });
    const autoSaveAudio = modelsPanel.getByRole('checkbox', { name: '음성 파일 자동 저장', exact: true });
    await preserveAudio.uncheck();
    assert.equal(await preserveAudio.isChecked(), false, 'the audio-retention switch is off before showing dependent-setting help');
    assert.equal(await autoSaveAudio.isDisabled(), true, 'automatic audio saving requires keeping the audio file');
    const autoSaveAudioHelp = settingsDialog.getByRole('img', { name: '음성 파일 자동 저장 도움말', exact: true });
    await page.keyboard.press('Tab');
    await autoSaveAudioHelp.focus();
    await page.getByRole('tooltip').waitFor();
    assert.equal(await page.getByRole('tooltip').innerText(), '재생용 음성 보관을 켜면 사용할 수 있습니다.', 'disabled audio saving explains the action that enables it');
    await captureSettings('settings-audio-save-disabled-help');
    await page.keyboard.press('Escape');
    await page.getByRole('tooltip').waitFor({ state: 'hidden' });
    await preserveAudio.check();
    assert.equal(await autoSaveAudio.isEnabled(), true, 'keeping audio again makes automatic saving available');

    // Explicit recovery checks existing inventory; it never starts a download.
    state.summaryInventoryChecked = false;
    state.ollamaConnection = { ...state.ollamaConnection, status: 'managed_stopped', server_ready: false };
    await refreshModelsOnFocus(page, state);
    const trigger = summaryPanel.getByRole('button', { name: '요약 모델 선택', exact: true });
    if (await trigger.getAttribute('aria-expanded') === 'true') await trigger.click();
    await ollama.getByText('Ollama 연결 안 됨').waitFor();
    assert.equal(await summaryPanel.locator('.settings-summary-connection').count(), 0);
    state.ollamaConnection.status = 'system_stopped';
    await refreshModelsOnFocus(page, state);
    const connectionHint = ollama.getByRole('img', { name: 'Ollama 연결 도움말' });
    await connectionHint.waitFor();
    const captureDialog = async name => {
      if (!process.env.SETTINGS_SCREENSHOT_DIR) return;
      await page.setViewportSize({ width: 1360, height: 860 });
      await settingsDialog.screenshot({ path: join(process.env.SETTINGS_SCREENSHOT_DIR, name + '.png'), animations: 'disabled' });
    };
    await captureDialog('closed');
    await connectionHint.click();
    await page.getByRole('tooltip').getByText(/작업 표시줄.*시작 메뉴/).waitFor();
    const hintBox = await page.getByRole('tooltip').boundingBox();
    const dialogBox = await settingsDialog.boundingBox();
    assert.ok(hintBox.x >= dialogBox.x && hintBox.y >= dialogBox.y &&
      hintBox.x + hintBox.width <= dialogBox.x + dialogBox.width &&
      hintBox.y + hintBox.height <= dialogBox.y + dialogBox.height, 'Ollama guidance stays inside Settings');
    await captureDialog('hint');
    await connectionHint.press('Escape');
    await trigger.click();
    await captureDialog('open');
    await trigger.click();
    state.ollamaConnection.status = 'managed_stopped';
    await refreshModelsOnFocus(page, state);
    const startSummary = ollama.getByRole('button', { name: 'Ollama 실행', exact: true });
    await startSummary.waitFor();
    const storageBeforeConnect = await storageTop();
    state.ollamaConnectFailure = true;
    const downloadsBeforeCheck = state.pullRequests.length;
    await startSummary.click();
    await ollama.getByText('Ollama에 연결하지 못했습니다. 다시 시도해 주세요.', { exact: true }).waitFor();
    const checkModels = ollama.getByRole('button', { name: '연결 다시 확인', exact: true });
    assert.equal(await checkModels.isEnabled(), true);
    assert.equal(await summaryPanel.getByRole('button', { name: /(?:gemma|user|list|search|broken)[^ ]* (?:AI 모델 받기|이어받기)$/ }).count(), 0);
    state.ollamaConnectFailure = false;
    await checkModels.click();
    await ollama.getByRole('button', { name: /^(Ollama 실행|연결 다시 확인)$/ }).waitFor({ state: 'hidden' });
    assert.ok(Math.abs(await storageTop() - storageBeforeConnect) <= 1, 'storage stays in place when the connection action disappears');
    await modelsPanel.locator('.settings-summary-connection').waitFor({ state: 'hidden' });
    await captureDialog('ready');
    assert.equal(state.ollamaConnectRequests.length, 2);
    assert.equal(state.pullRequests.length, downloadsBeforeCheck, 'recovery check cannot download a model');
    await revealModel(summaryPanel, 'gemma4:e4b');
    assert.equal(await selection('gemma4:e4b').count(), 0, 'missing models cannot be selected before downloading');
    await download('gemma4:e4b').click();
    await selection('gemma4:e4b').waitFor();
    assert.equal(state.settingsState.summary.model, 'gemma4:e2b', 'completing download never silently changes selection');
    const beforeFirstPageChoice = await visibleModelLayout();
    await selection('gemma4:e4b').click();
    await waitForSaved(page, () => state.settingsState.summary.model === 'gemma4:e4b', 'choosing a ready model saves immediately');
    await summaryPanel.locator('#settings-summary-options').waitFor({ state: 'hidden' });
    await openSummaryPicker(summaryPanel);
    await waitForSaved(page, async () => await selection('gemma4:e4b').isChecked() && await selection('gemma4:e4b').isEnabled(), 'ready model choice is reflected after save');
    assert.deepEqual(await visibleModelLayout(), beforeFirstPageChoice, 'choosing e4b preserves the first-page row order, coordinates and page');

    const diarizationToggle = modelsPanel.getByRole('checkbox', { name: '참석자 구분', exact: true });
    const autoSaveToggle = modelsPanel.getByRole('checkbox', { name: '회의록 HWPX 자동 저장', exact: true });
    await revealModel(summaryPanel, 'gemma4:e2b');
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const modelSave = holdNextSettingsResponse(state, 'PATCH', 'gemma4:e2b');
    await diarizationToggle.check();
    await openSummaryPicker(summaryPanel);
    const beforeFirstPageChoiceBack = await visibleModelLayout();
    await selection('gemma4:e2b').click();
    await waitForHeldRequest(modelSave.arrived, 'summary model PATCH did not arrive');
    await settingsDialog.locator('.settings-save-state').getByText('저장 중', { exact: true }).waitFor();
    await summaryPanel.locator('[aria-controls="settings-summary-options"]').click();
    await autoSaveToggle.check();
    modelSave.release();
    await page.clock.resume();
    await waitForSaved(page, () => state.settingsState.diarization.generate_during_analysis && state.settingsState.privacy.auto_save_hwpx_copy, 'concurrent analysis/storage edits must save');
    assert.equal(await diarizationToggle.isChecked(), true, 'delayed model save preserves newer analysis edit');
    assert.equal(await autoSaveToggle.isChecked(), true, 'delayed model save preserves newer storage edit');
    await openSummaryPicker(summaryPanel);
    assert.equal(await selection('gemma4:e2b').isChecked(), true, 'following general save preserves model choice');
    await settingsDialog.locator('.settings-save-state').getByText('저장 중', { exact: true }).waitFor({ state: 'hidden' });
    assert.deepEqual(await visibleModelLayout(), beforeFirstPageChoiceBack, 'choosing e2b again preserves the first-page order, coordinates and page during concurrent saves');
    assert.equal(await settingsDialog.getByText('저장됨', { exact: true }).count(), 0, 'successful saves do not leave a permanent success label');
    assert.ok(state.settingsPatches.some(patch => !patch.summary), 'the preservation check exercises a general-settings save');
    assert.ok(state.settingsPatches.every(patch => !Object.hasOwn(patch, 'preprocessing')), 'general and model saves do not send hidden preprocessing settings');
    assert.deepEqual(state.settingsState.preprocessing, originalPreprocessing, 'saving visible settings preserves the existing internal preprocessing options');

    // Model selection owns provider/model only; a later registration owns the
    // model list even when the earlier selection response contains an old list.
    await revealModel(summaryPanel, 'gemma4:e4b');
    const selectionWithOldList = holdNextSettingsResponse(state, 'PATCH', 'gemma4:e4b');
    await selection('gemma4:e4b').click();
    await waitForHeldRequest(selectionWithOldList.arrived, 'selection PATCH for registration ownership race did not arrive');
    await addModel('concurrent-added:1b');
    selectionWithOldList.release();
    await revealModel(summaryPanel, 'gemma4:e4b');
    await waitForSaved(page, () => selection('gemma4:e4b').isChecked(), 'held selection finishes after model registration');
    await revealModel(summaryPanel, 'concurrent-added:1b');
    assert.equal(await download('concurrent-added:1b').isVisible(), true, 'old selection response cannot remove a later registered model');
    await verifyRejectedDownload('concurrent-added:1b');

    // Choosing from a later page changes only the check. Registration order,
    // row coordinates, current page and keyboard focus remain steady.
    const pageReadyModels = ['page-ready-0:1b', 'page-ready-1:1b', 'page-ready-2:1b'];
    for (const model of pageReadyModels) state.installedModels.add(model);
    await refreshModelsOnFocus(page, state);
    for (const model of pageReadyModels) await addModel(model);
    for (const [model, keyboard] of [['page-ready-2:1b', true], ['page-ready-1:1b', false]]) {
      await revealModel(summaryPanel, model);
      assert.ok(await summaryPanel.locator('#settings-additional-models').evaluate(el => el.scrollTop > 0));
      const beforeLaterPageChoice = await visibleModelLayout();
      if (keyboard) await selection(model).press('Space');
      else await selection(model).click();
      await waitForSaved(page, () => state.settingsState.summary.model === model, 'later-page selection reaches the engine');
      await summaryPanel.locator('#settings-summary-options').waitFor({ state: 'hidden' });
      assert.equal(await summaryPanel.locator('#settings-summary-value').innerText(), model);
      await revealModel(summaryPanel, model);
      assert.ok(await selection(model).isChecked());
      assert.deepEqual(await visibleModelLayout(), beforeLaterPageChoice, 'later-page selection preserves row order, coordinates and page for keyboard and mouse');
    }

    // A save response must respect explicit pagination performed while waiting.
    await revealModel(summaryPanel, 'page-ready-0:1b');
    const selectionDuringNavigation = holdNextSettingsResponse(state, 'PATCH', 'page-ready-0:1b');
    await selection('page-ready-0:1b').click();
    await waitForHeldRequest(selectionDuringNavigation.arrived, 'held selection before explicit pagination did not arrive');
    await searchInput().focus();
    await summaryPanel.locator('#settings-additional-models').evaluate(el => { el.scrollTop = 0; });
    const afterExplicitNavigation = await visibleModelLayout();
    selectionDuringNavigation.release();
    await settingsDialog.locator('.settings-save-state').getByText('저장 중', { exact: true }).waitFor({ state: 'hidden' });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(state.settingsState.summary.model, 'page-ready-0:1b', 'the held selection is saved even after navigating away');
    assert.deepEqual(await visibleModelLayout(), afterExplicitNavigation, 'a delayed save preserves the page, row order and coordinates chosen by the user meanwhile');
    assert.ok(await searchInput().evaluate(el => el === document.activeElement));

    await revealModel(summaryPanel, 'user-running:1b');
    const beforePull = await getLayoutMetrics(modelsPanel);
    await download('user-running:1b').click();
    const stopPull = summaryPanel.getByRole('button', { name: 'user-running:1b 중지', exact: true });
    await stopPull.waitFor();
    assert.equal(await summaryPanel.getByRole('button', { name: 'user-running:1b 삭제 옵션', exact: true }).isDisabled(), true, 'downloading model cannot be deleted');
    assertHeightDeltaAtMost(beforePull, await getLayoutMetrics(modelsPanel), 2, 'reserved progress row keeps model page stable');
    state.summaryInventoryChecked = false;
    await refreshModelsOnFocus(page, state);
    assert.equal(await stopPull.isVisible(), true, 'unconfirmed inventory still permits stopping an active download');
    state.summaryInventoryChecked = true;
    await refreshModelsOnFocus(page, state);
    const selectedBeforeStop = state.settingsState.summary.model;
    const pullsBeforeStop = state.pullRequests.length;
    const pollsBeforeStop = state.pullStatusRequests.filter(model => model === 'user-running:1b').length;
    await stopPull.click();
    assert.deepEqual(state.pullStopRequests, ['user-running:1b']);
    await download('user-running:1b').waitFor();
    assert.equal(await download('user-running:1b').isEnabled(), true, 'completed cancellation restores the explicit download action');
    assert.equal(await stopPull.count(), 0, 'completed cancellation removes the stop action');
    await summaryPanel.getByText(/중지됨 · 25.0%/).waitFor();
    assert.ok(state.pullStatusRequests.filter(model => model === 'user-running:1b').length > pollsBeforeStop, 'the UI polls cancellation to its final state');
    assert.equal(state.settingsState.summary.model, selectedBeforeStop, 'cancelling a model download never changes the selected model');
    assert.equal(state.pullRequests.length, pullsBeforeStop, 'cancelling does not restart the download automatically');

    console.log('stage: model download/selection/save race/stop passed');
    // Search stays inside the dialog. Error/empty/add paths neither pull nor select.
    state.searchFailure = true;
    const pullsBeforeSearch = state.pullRequests.length;
    const externalBeforeSearch = await page.evaluate(() => window.__openedUrls.length);
    await search('blocked-search:1b');
    await assertPlainModelSearchStatus(searchResults(), '모델 검색을 불러오지 못했습니다.');
    assert.equal(state.pullRequests.length, pullsBeforeSearch);
    await backToSettings();
    state.searchFailure = false;
    await search('unsupported-catalog');
    await assertPlainModelSearchStatus(searchResults(), `모델 검색을 사용하려면 ${LOCAL_ENGINE_NAME} 프로그램을 업데이트해 주세요.`);
    await search('empty-results');
    await assertPlainModelSearchStatus(searchResults(), '검색 결과가 없습니다.');
    assert.equal(await searchResults().getByRole('button', { name: / 목록에 추가$/ }).count(), 0, 'empty results cannot add a fabricated model');
    await backToSettings();
    await search('many-results');
    await searchResults().getByRole('button', { name: 'search-result-0:1b 목록에 추가', exact: true }).waitFor();
    assert.equal(await searchResults().getByRole('button', { name: / 목록에 추가$/ }).count(), 4, 'search results are bounded to4 per page');
    await searchResults().getByRole('button', { name: '다음 검색 결과', exact: true }).click();
    assert.equal(await searchResults().getByRole('button', { name: / 목록에 추가$/ }).count(), 2);
    assert.equal(await searchResults().getByRole('button', { name: 'search-result-4:1b 목록에 추가', exact: true }).count(), 1);
    await searchResults().getByRole('button', { name: '이전 검색 결과', exact: true }).click();
    await searchResults().getByRole('button', { name: 'search-result-0:1b 목록에 추가', exact: true }).waitFor();
    await backToSettings();
    let releaseSearch;
    let notifySearchArrived;
    const delayedSearchArrived = new Promise(resolve => { notifySearchArrived = resolve; });
    state.searchHold = { query: 'delayed-search:1b', gate: new Promise(resolve => { releaseSearch = resolve; }), notifyArrived: notifySearchArrived };
    await search('delayed-search:1b');
    await waitForHeldRequest(delayedSearchArrived, 'delayed search request did not arrive');
    await backToSettings();
    await search('newer-search:1b');
    await searchResults().getByRole('button', { name: 'newer-search:1b 목록에 추가', exact: true }).waitFor();
    const delayedResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/models/ollama/search' && new URL(response.url()).searchParams.get('q') === 'delayed-search:1b');
    releaseSearch();
    await delayedResponse;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await searchResults().getByRole('button', { name: 'newer-search:1b 목록에 추가', exact: true }).count(), 1, 'a stale search cannot replace a newer result');
    assert.equal(await searchResults().getByRole('button', { name: 'delayed-search:1b 목록에 추가', exact: true }).count(), 0);
    await backToSettings();
    await addModel('new-search:1b');
    assert.ok(state.registrationRequests.includes('new-search:1b'));
    assert.equal(await download('new-search:1b').isVisible(), true, 'added result becomes a downloadable list row');
    assert.equal(await selection('new-search:1b').count(), 0);
    assert.equal(await page.evaluate(() => window.__openedUrls.length), externalBeforeSearch, 'search results do not launch an external browser');
    const selectedBeforeNewDownload = state.settingsState.summary.model;
    const pullsBeforeNewDownload = state.pullRequests.length;
    await download('new-search:1b').click();
    await selection('new-search:1b').waitFor();
    assert.equal(state.pullRequests.length, pullsBeforeNewDownload + 1, 'only the explicit list download action starts the new model download');
    assert.equal(state.pullRequests.at(-1), 'new-search:1b');
    assert.equal(state.settingsState.summary.model, selectedBeforeNewDownload, 'downloading a newly added model does not select it');
    await selection('new-search:1b').click();
    await summaryPanel.locator('#settings-summary-options').waitFor({ state: 'hidden' });
    await openSummaryPicker(summaryPanel);
    await waitForSaved(page, () => selection('new-search:1b').isChecked(), 'the downloaded model is selected only by the explicit choice action');
    await addModel('broken-model:1b');
    await revealModel(summaryPanel, 'new-search:1b');
    for (const [width, height] of [[917, 627], [860, 720], [1360, 900]]) {
      await page.setViewportSize({ width, height });
      await checkPlainModelLabels(summaryPanel);
      await captureSettings('settings-list-models-' + width);
    }
    await revealModel(summaryPanel, 'broken-model:1b');
    await download('broken-model:1b').click();
    await summaryPanel.getByText('저장 공간이 부족합니다. 공간을 비우고 다시 시도해 주세요.', { exact: true }).waitFor();
    assert.equal(state.pullRequests.at(-1), 'broken-model:1b');
    // The engine keeps the failed result, so reopening Settings shows the same reason instead of a bare 받기 button.
    const pullsBeforeFailedReopen = state.pullRequests.length;
    await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await settingsDialog.waitFor({ state: 'hidden' });
    await settingsButton.click();
    await revealModel(summaryPanel, 'broken-model:1b');
    // A classified (storage) reason proves the engine's stored message, not just the failed status, reaches the row.
    await summaryPanel.locator('[data-model-name="broken-model:1b"]').getByText('저장 공간이 부족합니다. 공간을 비우고 다시 시도해 주세요.', { exact: true }).waitFor();
    assert.equal(await download('broken-model:1b').isEnabled(), true, 'a failed summary model download can be retried after reopening');
    assert.equal(state.pullRequests.length, pullsBeforeFailedReopen, 'reopening Settings does not retry a failed download');
    const registrationsBeforeExistingSearch = state.registrationRequests.length;
    const pullsBeforeExistingSearch = state.pullRequests.length;
    await search('new-search:1b');
    const existingModelView = searchResults().getByRole('button', { name: 'new-search:1b 목록에서 보기', exact: true });
    await existingModelView.waitFor();
    assert.equal(await existingModelView.isEnabled(), true, 'searching for a registered model offers the existing list action');
    assert.equal(await searchResults().getByRole('button', { name: 'new-search:1b 목록에 추가', exact: true }).count(), 0);
    await existingModelView.click();
    await waitForSaved(page, () => selection('new-search:1b').evaluate(element => element === document.activeElement), 'viewing an existing search result focuses its model selection');
    assert.equal(state.registrationRequests.length, registrationsBeforeExistingSearch, 'viewing a registered search result does not register it again');
    assert.equal(state.pullRequests.length, pullsBeforeExistingSearch, 'viewing a registered search result does not download it');

    console.log('stage: internal search/add/stale response passed');
    // Trash options remain keyboard reachable and distinguish list/file removal.
    await revealModel(summaryPanel, 'user-ready:1b');
    const deleteTrigger = summaryPanel.getByRole('button', { name: 'user-ready:1b 삭제 옵션', exact: true });
    await deleteTrigger.focus();
    // Drain the scroll event from revealModel/focus before opening the
    // menu, which intentionally dismisses itself on subsequent scrolls.
    await deleteTrigger.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await deleteTrigger.evaluate(element => document.activeElement === element && !element.disabled));
    await deleteTrigger.press('Enter');
    const deleteMenu = settingsDialog.getByRole('menu');
    await deleteMenu.waitFor();
    const fileDelete = deleteMenu.getByRole('menuitem', { name: 'user-ready:1b PC에서 삭제', exact: true });
    await fileDelete.waitFor();
    await page.keyboard.press('Escape');
    await deleteMenu.waitFor({ state: 'hidden' });
    assert.equal(await settingsDialog.isVisible(), true);
    assert.equal(await deleteTrigger.evaluate(element => document.activeElement === element), true, 'Escape returns focus to trash control');
    const fileConfirmation = settingsDialog.getByRole('region', { name: 'PC에서 모델 삭제', exact: true });
    const deletesBeforeConfirmation = state.deleteRequests.length;
    for (const cancellation of ['취소', 'Escape', '설정 닫기', 'Enter']) {
      await deleteTrigger.click();
      await fileDelete.click();
      await fileConfirmation.waitFor();
      assert.equal(await settingsDialog.getByText('삭제·복구').count(), 0);
      await waitForSaved(page, () => fileConfirmation.getByRole('button', { name: '취소', exact: true }).evaluate(element => element === document.activeElement), 'destructive confirmation initially focuses Cancel');
      assert.equal(state.deleteRequests.length, deletesBeforeConfirmation, 'opening a visible confirmation does not issue DELETE');
      assert.ok((await fileConfirmation.innerText()).includes('user-ready:1b'), 'file deletion confirmation identifies the affected model');
      if (cancellation === '취소') await fileConfirmation.getByRole('button', { name: '취소', exact: true }).click();
      else if (cancellation === '설정 닫기') await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
      else await page.keyboard.press(cancellation);
      await fileConfirmation.waitFor({ state: 'hidden' });
      assert.equal(state.deleteRequests.length, deletesBeforeConfirmation, cancellation + ' never authorizes deletion');
      if (cancellation === '설정 닫기') {
        await settingsDialog.waitFor({ state: 'hidden' });
        assert.equal(state.deleteRequests.length, deletesBeforeConfirmation, 'closing Settings discards the pending deletion');
        await settingsButton.click();
        await revealModel(summaryPanel, 'user-ready:1b');
      } else {
        assert.equal(await settingsDialog.isVisible(), true, 'Cancel, Escape and the default Enter action restore the settings body');
      }
    }
    await deleteTrigger.click();
    await fileDelete.click();
    await fileConfirmation.waitFor();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const deleteSettings = holdNextSettingsResponse(state, 'GET');
    await fileConfirmation.getByRole('button', { name: 'user-ready:1b PC에서 삭제 확인', exact: true }).click();
    await waitForHeldRequest(deleteSettings.arrived, 'post-delete GET settings did not arrive');
    assert.equal(state.deleteRequests.length, deletesBeforeConfirmation + 1, 'only the explicit file-deletion confirmation sends DELETE');
    await diarizationToggle.uncheck();
    await autoSaveToggle.uncheck();
    await page.clock.resume();
    await revealModel(summaryPanel, 'gemma4:e2b');
    await selection('gemma4:e2b').click();
    await summaryPanel.locator('#settings-summary-value').getByText('gemma4:e2b', { exact: true }).waitFor();
    // Keep the stale GET pending, but settle the preceding debounced edits
    // before addModel snapshots the PATCH count and active model.
    await waitForSaved(page, () => state.settingsState.summary.model === 'gemma4:e2b'
      && !state.settingsState.diarization.generate_during_analysis
      && !state.settingsState.privacy.auto_save_hwpx_copy,
      'model selection and general edits must save before testing registration');
    await addModel('added-during-delete:1b');
    const staleRequest = await deleteSettings.arrived;
    const staleResponse = page.waitForResponse(response => response.request() === staleRequest);
    deleteSettings.release();
    assert.equal(await (await staleResponse).finished(), null);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await waitForSaved(page, () => !state.settingsState.diarization.generate_during_analysis && !state.settingsState.privacy.auto_save_hwpx_copy, 'edits during post-delete settings refresh must save');
    assert.deepEqual(state.deleteRequests.at(-1), { model: 'user-ready:1b', deleteFiles: true });
    assert.equal(await diarizationToggle.isChecked(), false);
    assert.equal(await autoSaveToggle.isChecked(), false);
    await revealModel(summaryPanel, 'gemma4:e2b');
    assert.equal(await selection('gemma4:e2b').isChecked(), true, 'old post-delete settings cannot overwrite the newer selected model');
    await revealModel(summaryPanel, 'added-during-delete:1b');
    assert.equal(await download('added-during-delete:1b').isVisible(), true, 'old post-delete settings cannot remove a later registration');
    await verifyRejectedDownload('added-during-delete:1b');
    assert.equal(state.settingsState.summary.user_models.some(model => model.model === 'user-ready:1b'), false, 'file deletion removes the user registration as on the actual backend');
    await search('user-ready:1b');
    assert.equal(await searchResults().getByRole('button', { name: 'user-ready:1b 목록에 추가', exact: true }).isEnabled(), true, 'deleted user model is absent from the UI list, so it can be added again');
    await backToSettings();
    await revealModel(summaryPanel, 'list-only:1b');
    await verifyRejectedDownload('list-only:1b');
    const listDeleteTrigger = summaryPanel.getByRole('button', { name: 'list-only:1b 삭제 옵션', exact: true });
    const deleteCount = state.deleteRequests.length;
    const listConfirmation = settingsDialog.getByRole('region', { name: '모델 목록에서 제거', exact: true });
    await listDeleteTrigger.click();
    await settingsDialog.getByRole('menuitem', { name: 'list-only:1b 목록에서 제거', exact: true }).click();
    await listConfirmation.waitFor();
    assert.equal(state.deleteRequests.length, deleteCount, 'choosing list removal only opens its confirmation');
    assert.ok((await listConfirmation.innerText()).includes('list-only:1b'), 'list removal confirmation identifies the affected model');
    await listConfirmation.getByRole('button', { name: '취소', exact: true }).click();
    await listConfirmation.waitFor({ state: 'hidden' });
    assert.equal(state.deleteRequests.length, deleteCount, 'cancelled confirmation does not call delete');
    await listDeleteTrigger.click();
    await settingsDialog.getByRole('menuitem', { name: 'list-only:1b 목록에서 제거', exact: true }).click();
    await listConfirmation.getByRole('button', { name: 'list-only:1b 목록에서 제거 확인', exact: true }).click();
    await waitForSaved(page, () => state.deleteRequests.length > deleteCount, 'confirmed list removal reaches API');
    assert.deepEqual(state.deleteRequests.at(-1), { model: 'list-only:1b', deleteFiles: false });
    assert.equal(state.settingsState.summary.user_models.some(model => model.model === 'list-only:1b'), false);
    await waitForSaved(page, () => searchInput().evaluate(element => element === document.activeElement), 'removed row restores focus to model search');
    const settingsNotice = settingsDialog.getByRole('button', { name: '설정 안내 닫기', exact: true });
    await settingsNotice.click();
    await settingsNotice.waitFor({ state: 'detached' });

    // A registration response owns only the added model. Its old list must not
    // resurrect another model that was removed while that response was delayed.
    await addModel('late-registration-victim:1b');
    let releaseRegistration;
    let notifyRegistrationArrived;
    const registrationArrived = new Promise(resolve => { notifyRegistrationArrived = resolve; });
    state.registrationResponseHold = { model: 'late-registration:1b',
      gate: new Promise(resolve => { releaseRegistration = resolve; }), notifyArrived: notifyRegistrationArrived };
    await search('late-registration:1b');
    await searchResults().getByRole('button', { name: 'late-registration:1b 목록에 추가', exact: true }).click();
    await waitForHeldRequest(registrationArrived, 'held registration response did not arrive');
    await backToSettings();
    await revealModel(summaryPanel, 'late-registration-victim:1b');
    await verifyRejectedDownload('late-registration-victim:1b');
    await summaryPanel.getByRole('button', { name: 'late-registration-victim:1b 삭제 옵션', exact: true }).click();
    await settingsDialog.getByRole('menuitem', { name: 'late-registration-victim:1b 목록에서 제거', exact: true }).click();
    await listConfirmation.getByRole('button', { name: 'late-registration-victim:1b 목록에서 제거 확인', exact: true }).click();
    await waitForSaved(page, () => searchInput().evaluate(element => element === document.activeElement), 'victim deletion finishes before the delayed registration');
    const registrationResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/models/ollama/model'
      && response.request().method() === 'POST' && response.request().postDataJSON()?.model === 'late-registration:1b');
    releaseRegistration();
    await registrationResponse;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await revealModel(summaryPanel, 'late-registration:1b');
    assert.equal(await download('late-registration:1b').isVisible(), true, 'delayed registration still adds its own model');
    await verifyRejectedDownload('late-registration:1b');
    await search('late-registration-victim:1b');
    await waitForSaved(page, () => searchResults().getByRole('button', { name: 'late-registration-victim:1b 목록에 추가', exact: true }).isEnabled(), 'a delayed registration cannot resurrect an independently deleted model');
    await backToSettings();

    // A model that requires a newer runtime has one recovery action. Updating
    // keeps the chosen model and never retries model downloads on the user's behalf.
    const runtimeModel = 'runtime-needs-update:1b';
    const selectedBeforeRuntimeUpdate = state.settingsState.summary.model;
    await page.setViewportSize({ width: 860, height: 720 });
    await addModel(runtimeModel);
    await download(runtimeModel).click();
    const updateRuntime = ollama.getByRole('button', { name: 'Ollama 업데이트', exact: true });
    const stopRuntimeUpdate = ollama.getByRole('button', { name: 'Ollama 업데이트 중지', exact: true });
    await updateRuntime.waitFor();
    assert.equal(await ollama.getByText('이 모델을 받으려면 Ollama를 업데이트해 주세요.', { exact: true }).count(), 1, 'compatibility failure appears once next to its recovery action');
    assert.equal(await summaryPanel.locator('.settings-model-progress').getByText('이 모델을 받으려면 Ollama를 업데이트해 주세요.', { exact: true }).count(), 0, 'compatibility guidance is not duplicated under the model row');
    assert.equal(await settingsDialog.getByText('설정 확인 실패', { exact: true }).count(), 0, 'compatibility recovery does not add a generic error banner');
    assert.equal(state.runtimeUpdateRequests.length, 0, 'a compatibility failure never starts a runtime update automatically');
    const pullsBeforeRuntimeUpdate = state.pullRequests.length;
    await captureSettings('settings-runtime-update-required-860');
    await updateRuntime.click();
    await stopRuntimeUpdate.waitFor();
    assert.equal(await stopRuntimeUpdate.isEnabled(), true, 'downloading a runtime can be stopped');
    await revealModel(summaryPanel, selectedBeforeRuntimeUpdate);
    assert.equal(await selection(selectedBeforeRuntimeUpdate).isDisabled(), true, 'runtime updating locks the current selection control');
    assert.equal(await selection('gemma4:e4b').isDisabled(), true, 'runtime updating blocks choosing another installed model');
    assert.equal(await summaryPanel.locator('[aria-label="gemma4:e4b 삭제 옵션"]:enabled').count(), 0, 'runtime updating blocks file deletion');
    await revealModel(summaryPanel, runtimeModel);
    assert.equal(await download(runtimeModel).isDisabled(), true, 'runtime updating blocks a new model download');
    // The picker opened to inspect disabled rows covers the runtime action on a narrow screen.
    await page.keyboard.press('Escape');
    await summaryPanel.locator('#settings-summary-options').waitFor({ state: 'hidden' });
    await stopRuntimeUpdate.click();
    await updateRuntime.waitFor();
    assert.equal(state.runtimeStopRequests.length, 1, 'stopping the update uses its dedicated endpoint');
    assert.equal(state.runtimeStatusOverride.update_required, true, 'stopping an update keeps the requirement for a later retry');
    assert.equal(state.pullRequests.length, pullsBeforeRuntimeUpdate);
    await updateRuntime.click();
    await stopRuntimeUpdate.waitFor();
    state.runtimeStatusOverride = { ...state.runtimeStatusOverride, active: false, status: 'failed', update_required: true,
      message: '요약 프로그램 업데이트에 실패했습니다. 다시 시도해 주세요.' };
    await updateRuntime.waitFor();
    await ollama.getByText('요약 프로그램 업데이트에 실패했습니다. 다시 시도해 주세요.', { exact: true }).waitFor();
    assert.equal(await updateRuntime.isEnabled(), true, 'a failed update leaves the explicit retry available');
    assert.equal(state.runtimeUpdateRequests.length, 2, 'the failure does not retry updating automatically');
    assert.equal(state.settingsState.summary.model, selectedBeforeRuntimeUpdate);
    await captureSettings('settings-runtime-update-failed-860');
    await updateRuntime.click();
    await stopRuntimeUpdate.waitFor();
    state.runtimeStatusOverride = { ...state.runtimeStatusOverride, active: true, status: 'installing', update_required: true,
      message: '요약 프로그램 업데이트를 적용하고 있습니다.', progress_percent: 95 };
    await waitForSaved(page, () => stopRuntimeUpdate.isDisabled(), 'the update cannot be stopped during installation');
    await revealModel(summaryPanel, runtimeModel);
    assert.equal(await download(runtimeModel).isDisabled(), true, 'installation keeps model downloads locked');
    assert.equal(state.pullRequests.length, pullsBeforeRuntimeUpdate);
    await captureSettings('settings-runtime-update-installing-860');
    state.runtimeUpdateResolved = true;
    state.runtimeStatusOverride = { available: true, active: false, status: 'completed', update_required: false,
      message: '요약 프로그램 업데이트가 완료되었습니다.', progress_percent: 100 };
    await updateRuntime.waitFor({ state: 'hidden' });
    await download(runtimeModel).waitFor();
    await waitForSaved(page, () => download(runtimeModel).isEnabled(), 'completed runtime update restores the model download action');
    assert.equal(state.runtimeUpdateRequests.length, 3);
    assert.equal(state.pullRequests.length, pullsBeforeRuntimeUpdate, 'runtime completion does not retry the failed model download');
    assert.equal(state.settingsState.summary.model, selectedBeforeRuntimeUpdate, 'runtime completion preserves the chosen model');
    const stalePullChecksBeforeReopen = state.pullStatusRequests.filter(model => model === runtimeModel).length;
    await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await settingsDialog.waitFor({ state: 'hidden' });
    const stalePullResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/models/ollama/pull-status' && url.searchParams.get('model') === runtimeModel;
    });
    await settingsButton.click();
    await revealModel(summaryPanel, runtimeModel);
    await stalePullResponse;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(state.pullStatusRequests.filter(model => model === runtimeModel).length > stalePullChecksBeforeReopen, 'reopening checks the old inactive pull status');
    assert.equal(await updateRuntime.count(), 0, 'an old inactive compatibility failure cannot reappear as a runtime update requirement after reopening');
    assert.equal(await download(runtimeModel).isEnabled(), true, 'the upgraded runtime remains ready for an explicit model retry after reopening');
    assert.equal(state.pullRequests.length, pullsBeforeRuntimeUpdate);
    await download(runtimeModel).click();
    await selection(runtimeModel).waitFor();
    assert.equal(state.pullRequests.length, pullsBeforeRuntimeUpdate + 1, 'only an explicit model retry starts the download');
    assert.equal(await selection(runtimeModel).isChecked(), false, 'model download completion does not choose it');
    assert.equal(state.settingsState.summary.model, selectedBeforeRuntimeUpdate);
    await summaryPanel.locator('.settings-model-label').getByText(runtimeModel, { exact: true }).click();
    await waitForSaved(page, () => state.settingsState.summary.model === runtimeModel && summaryPanel.locator('#settings-summary-value').evaluate(el => el.textContent).then(value => value === runtimeModel), 'the updated model is chosen only by the explicit selection action');
    await captureSettings('settings-runtime-update-model-selected-860');
    state.runtimeStatusOverride = undefined;
    await page.setViewportSize({ width: 1360, height: 900 });
    console.log('stage: runtime update recovery and explicit model retry/selection passed');

    // An analysis model download that failed while Settings was closed shows its reason after reopening.
    state.setSttInstalled(false);
    // A classified reason (storage) proves the engine's message, not just the failed status, reaches the reopened row.
    state.sttEarlierFailure = '저장 공간이 부족해 음성 인식 모델을 받지 못했습니다.';
    await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await settingsDialog.waitFor({ state: 'hidden' });
    await settingsButton.click();
    await speechModelCell.getByText('저장 공간이 부족합니다. 공간을 비우고 다시 시도해 주세요.', { exact: true }).waitFor();
    assert.equal(state.sttDownloadRequests.length, 0, 'reopening Settings does not retry a failed analysis model download');
    state.sttEarlierFailure = '';
    console.log('stage: failed download reasons survive reopening Settings');

    // STT uses its existing independent stop route, even within the compact layout.
    state.setSttInstalled(false);
    await refreshModelsOnFocus(page, state);
    // Reopening Settings already checks the status, so count only the checks made after 받기.
    const sttStatusChecksBeforeDownload = state.sttDownloadStatusRequests.length;
    await modelsPanel.getByRole('button', { name: '음성 인식 모델 다시 받기', exact: true }).click();
    const stopStt = modelsPanel.getByRole('button', { name: '음성 인식 모델 중지', exact: true });
    await stopStt.waitFor();
    await waitForSaved(page, () => state.sttDownloadStatusRequests.length > sttStatusChecksBeforeDownload, 'STT download polls progress');
    await stopStt.click();
    assert.deepEqual(state.sttDownloadRequests, ['stt_faster_whisper']);
    assert.deepEqual(state.sttStopRequests, ['stt_faster_whisper']);

    // Existing Ollama is reused; a missing runtime is installed only by user action.
    const speechOptions = modelsPanel.locator('[aria-controls="settings-speech-model-options"]');
    if (await speechOptions.getAttribute('aria-expanded') === 'true') await speechOptions.click();
    state.ollamaAvailable = false;
    const storedModels = [...state.installedModels];
    state.installedModels.clear();
    state.ollamaConnection = { status: 'missing', source: 'none', executable_available: false, server_ready: false, can_auto_start: false, managed_runtime_available: false };
    let runtimeDownloadRequests = 0;
    await page.route('**/api/models/ollama/runtime/download', route => {
      runtimeDownloadRequests += 1;
      state.ollamaAvailable = true;
      for (const model of storedModels) state.installedModels.add(model);
      state.ollamaConnection = { status: 'managed_ready', source: 'managed', executable_available: true, server_ready: true, can_auto_start: true, managed_runtime_available: true };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ key: 'ollama_runtime', available: true, active: false, status: 'completed', message: '요약 프로그램이 준비되어 있습니다.' }) });
    });
    await refreshModelsOnFocus(page, state);
    const installRuntime = modelsPanel.getByRole('button', { name: '요약 프로그램 받기', exact: true });
    const externalInstall = modelsPanel.getByRole('button', { name: /Ollama.*설치 페이지 열기|직접 설치/ });
    await installRuntime.waitFor();
    assert.equal(runtimeDownloadRequests, 0, 'opening Settings never downloads a runtime automatically');
    assert.equal(await externalInstall.count(), 0, 'automatic installation is offered first');
    await page.route('**/api/models/ollama/runtime/download', route => route.fulfill({
      status: 503, json: { detail: '자동 설치를 완료하지 못했습니다.' },
    }), { times: 1 });
    const refused = page.waitForResponse(response => response.url().endsWith('/api/models/ollama/runtime/download') && response.status() === 503);
    await installRuntime.click();
    await refused;
    const dismissRuntimeError = settingsDialog.getByRole('button', { name: '설정 오류 알림 닫기', exact: true });
    await dismissRuntimeError.click();
    await dismissRuntimeError.waitFor({ state: 'hidden' });
    assert.equal(await settingsDialog.isVisible(), true, 'dismissing a download error keeps settings available');
    state.runtimeStatusOverride = { available: false, active: false, status: 'failed', message: '자동 설치를 완료하지 못했습니다.' };
    await refreshModelsOnFocus(page, state);
    assert.equal(await externalInstall.count(), 0, 'failed initial installation offers only the app-managed retry');
    state.runtimeStatusOverride = null;
    await modelsPanel.getByRole('button', { name: '요약 프로그램 다시 받기', exact: true }).click();
    await installRuntime.waitFor({ state: 'hidden' });
    assert.equal(runtimeDownloadRequests, 1);
    assert.equal(await externalInstall.count(), 0, 'an existing ready runtime offers no redundant installation');
    state.setSttInstalled(true);
    await refreshModelsOnFocus(page, state, 'visibilitychange');
    await modelsPanel.getByRole('status', { name: '음성 인식 모델 있음', exact: true }).waitFor();

    const formatSelect = modelsPanel.getByRole('combobox', { name: '다운로드 형식', exact: true });
    await formatSelect.selectOption('md');
    const savedModelBeforeClose = state.settingsState.summary.model;
    const modelOrderBeforeReopen = await allModelNames();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await settingsDialog.waitFor({ state: 'hidden' });
    assert.equal(await settingsButton.evaluate(element => document.activeElement === element), true);
    await settingsButton.click();
    assert.deepEqual(await allModelNames(), modelOrderBeforeReopen, 'saving a different selected model preserves the full registration order after reopening');
    await revealModel(summaryPanel, savedModelBeforeClose);
    assert.equal(await selection(savedModelBeforeClose).isChecked(), true, 'saved model persists after reopening');
    assert.equal(await formatSelect.inputValue(), 'md');
    assert.equal(await diarizationToggle.isChecked(), false);
    assert.equal(await autoSaveToggle.isChecked(), false);
    assert.ok(await modelsPanel.isVisible());
    assert.equal(await modelsPanel.getByRole('checkbox', { name: '음량 자동 보정', exact: true }).isChecked(), false, 'reopening preserves the existing disabled setting');
    assert.deepEqual(state.settingsState.preprocessing, originalPreprocessing, 'all button and recovery flows leave internal preprocessing unchanged');
    assert.ok(state.settingsPatches.every(patch => !Object.hasOwn(patch, 'preprocessing')), 'later saves and recovery actions also omit hidden preprocessing');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await settingsDialog.waitFor({ state: 'hidden' });
    console.log('ok - settings search/add/download/select/delete model flow simulation');
  } catch (error) {
    console.error(error);
    if (page) {
      console.error('body:', (await page.locator('body').innerText()).slice(0, 5000));
      if (process.env.SETTINGS_SCREENSHOT_DIR) {
        await mkdir(process.env.SETTINGS_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({ path: join(process.env.SETTINGS_SCREENSHOT_DIR, 'settings-model-flow-failure.png') }).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    await Promise.race([browser?.close().catch(() => undefined) ?? Promise.resolve(), sleep(5000)]);
    await stopServer(server);
  }
};

run().catch(error => { console.error(error); process.exit(1); });
