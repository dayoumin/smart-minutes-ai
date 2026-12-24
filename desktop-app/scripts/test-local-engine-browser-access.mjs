import { canRunWindowsPrograms } from '../src/devicePlatform.ts';
import { forgetFirstInstallRequest, rememberFirstInstallRequest, wasFirstInstallRequested } from '../src/firstInstallRequest.ts';
import { mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  closedPortFailureLimitMs,
  createLocalEnginePermissionGate,
  getLocalEngineBrowserAccessState,
  LocalEnginePermissionPromptDeferredError,
  pageNeedsLoopbackPermission,
} from '../src/localEngineBrowserAccess.ts';
import { createLocalEngineClient } from '../src/localEngineClientCore.ts';
import {
  applyLocalEngineProbe,
  createInitialLocalEngineConnection,
  parseLocalEngineProbe,
  updateLocalEngineTransport,
} from '../src/localEngineConnection.ts';
import { LocalEngineConnectionCoordinator } from '../src/localEngineConnectionCoordinator.ts';
import { getLocalEngineConnectionView } from '../src/localEngineConnectionView.ts';
import { parseLocalEnginePairingStart, parseLocalEngineSessionCredential } from '../src/localEngineSession.ts';
import { LOCAL_ENGINE_NAME, withJosa } from '../src/brand.ts';

// Permission lookup: the loopback permission decides, older names are only a fallback.
const permissionsWith = states => {
  const asked = [];
  return {
    asked,
    query: async ({ name }) => {
      asked.push(name);
      if (!(name in states)) throw new TypeError(`unknown permission ${name}`);
      return { state: states[name] };
    },
  };
};
let permissions = permissionsWith({ 'loopback-network': 'denied' });
assert.equal(await getLocalEngineBrowserAccessState(permissions), 'denied');
assert.deepEqual(permissions.asked, ['loopback-network']);
permissions = permissionsWith({ 'loopback-network': 'granted', 'local-network-access': 'denied' });
assert.equal(await getLocalEngineBrowserAccessState(permissions), 'granted', 'a granted loopback permission is not overridden by the older name');
assert.deepEqual(permissions.asked, ['loopback-network']);
permissions = permissionsWith({ 'loopback-network': 'prompt' });
assert.equal(await getLocalEngineBrowserAccessState(permissions), 'prompt');
permissions = permissionsWith({ 'local-network-access': 'denied' });
assert.equal(await getLocalEngineBrowserAccessState(permissions), 'denied', 'Chrome 142-144 name is used when loopback-network is unknown');
assert.deepEqual(permissions.asked, ['loopback-network', 'local-network-access']);
permissions = permissionsWith({});
assert.equal(await getLocalEngineBrowserAccessState(permissions), 'unsupported', 'browsers without either permission');
assert.equal(await getLocalEngineBrowserAccessState(undefined), 'unsupported');

// Which pages get Chrome's prompt: only sites not served from this PC.
for (const hostname of ['barorok.ecomarin.workers.dev', 'staging.example.com']) {
  assert.equal(pageNeedsLoopbackPermission(hostname), true, hostname);
}
for (const hostname of ['127.0.0.1', 'localhost', '[::1]', 'app.localhost', '']) {
  assert.equal(pageNeedsLoopbackPermission(hostname), false, hostname || '(no hostname)');
}

// Permission gate: background requests wait while the browser would ask; user checks go out.
const gateWith = (state, applies = true) => {
  let asked = 0;
  const permissionGate = createLocalEnginePermissionGate({
    applies: () => applies,
    accessState: async () => { asked += 1; if (state instanceof Error) throw state; return state; },
  });
  return { gate: permissionGate.beforeRequest, noteResponse: permissionGate.noteResponse, asked: () => asked };
};
let gated = gateWith('prompt');
await assert.rejects(gated.gate({ userInitiated: false }), LocalEnginePermissionPromptDeferredError);
await assert.rejects(gated.gate({ userInitiated: false }), TypeError, 'callers keep treating it as a network failure');
gated = gateWith('prompt');
await gated.gate({ userInitiated: true });
assert.equal(gated.asked(), 0, 'a user check never waits on the permission lookup');
for (const state of ['granted', 'denied', 'unsupported']) {
  gated = gateWith(state);
  await gated.gate({ userInitiated: false });
  assert.equal(gated.asked(), 1, `${state} lets background requests go: they cannot raise a prompt`);
}
gated = gateWith(new Error('permissions API broke'));
await gated.gate({ userInitiated: false });
gated = gateWith('prompt', false);
await gated.gate({ userInitiated: false });
assert.equal(gated.asked(), 0, 'pages served from this PC and the desktop app are never held back');
gated = gateWith('prompt');
await assert.rejects(gated.gate({ userInitiated: false }), LocalEnginePermissionPromptDeferredError);
await gated.noteResponse();
await gated.gate({ userInitiated: false });
assert.equal(gated.asked(), 2, 'once the engine answered, a browser reporting prompt without enforcing it is not waited on');

{
  let state = 'granted';
  const permissionGate = createLocalEnginePermissionGate({ applies: () => true, accessState: async () => state });
  await permissionGate.noteResponse();
  await permissionGate.beforeRequest({ userInitiated: false });
  state = 'prompt';
  await assert.rejects(permissionGate.beforeRequest({ userInitiated: false }), LocalEnginePermissionPromptDeferredError, 'a permission taken back holds background requests again');
}

// Snapshot: the cause only survives while the engine is unreachable.
const initial = createInitialLocalEngineConnection('web-local-engine');
assert.equal(initial.blockedBy, undefined);
const blocked = updateLocalEngineTransport(initial, 'unreachable', 10, 'browser-permission');
assert.equal(blocked.transport, 'unreachable');
assert.equal(blocked.blockedBy, 'browser-permission');
const responseBlocked = updateLocalEngineTransport(initial, 'unreachable', 10, 'response-blocked');
assert.equal(responseBlocked.blockedBy, 'response-blocked');
assert.equal(updateLocalEngineTransport(blocked, 'checking', 11).blockedBy, 'browser-permission', 'a background re-check keeps the known block');
assert.equal(updateLocalEngineTransport(blocked, 'checking', 11, null).blockedBy, 'browser-permission', 'a manual check preserves a known denial until the request settles');
assert.equal(updateLocalEngineTransport(responseBlocked, 'checking', 11, null).blockedBy, 'response-blocked', 'a manual check keeps the recovery action while a known response block is being checked');
assert.equal(updateLocalEngineTransport(initial, 'checking', 11).blockedBy, undefined);
assert.equal(updateLocalEngineTransport(blocked, 'reachable', 11).blockedBy, undefined);
assert.equal(updateLocalEngineTransport(blocked, 'unreachable', 11).blockedBy, undefined, 'a later plain failure clears the block');
assert.equal(updateLocalEngineTransport(initial, 'error', 11, 'browser-permission').blockedBy, undefined, 'only unreachable can be a browser block');
const probePayload = parseLocalEngineProbe({
  product_id: 'barorok-local-engine', engine_version: '0.1.8', api_contract_version: 1,
  capabilities: ['analysis'], auth_state: 'unpaired', pairing_available: true, update_required: false,
});
const reached = applyLocalEngineProbe(responseBlocked, probePayload, 12);
assert.equal(reached.transport, 'reachable');
assert.equal(reached.blockedBy, undefined);

// View: each browser block gets its own guidance, even before the first click.
const plainUnreachable = getLocalEngineConnectionView({
  snapshot: { ...initial, transport: 'unreachable' }, pairingPhase: 'idle', connectionStarted: true, installerAvailable: true,
});
assert.equal(plainUnreachable.scene, 'intro');
assert.doesNotMatch(plainUnreachable.title, /브라우저/);
for (const connectionStarted of [false, true]) {
  const permissionView = getLocalEngineConnectionView({
    snapshot: blocked, pairingPhase: 'idle', connectionStarted, installerAvailable: true,
  });
  assert.equal(permissionView.scene, 'browser-blocked');
  assert.equal(permissionView.title, '브라우저가 연결을 막고 있습니다');
  assert.equal(permissionView.message, '주소창 왼쪽 아이콘에서 ‘기기에 있는 앱’을 허용하세요.');
  assert.match(permissionView.help, /주소창 왼쪽/, 'help says where the site information is');
  assert.match(permissionView.help, /새로고침/);
  assert.doesNotMatch(`${permissionView.message} ${permissionView.help}`, /확장 프로그램/);
  const responseView = getLocalEngineConnectionView({
    snapshot: responseBlocked, pairingPhase: 'idle', connectionStarted, installerAvailable: true,
  });
  assert.equal(responseView.scene, 'browser-blocked');
  assert.equal(responseView.message, '요청을 바꾸는 확장 프로그램을 꺼 주세요.');
  assert.match(responseView.help, /확장 프로그램을 끈 뒤 새로고침/);
  assert.match(responseView.help, /다시 설치/, 'an older install that does not list this site is also possible');
  assert.doesNotMatch(`${responseView.message} ${responseView.help}`, /기기에 있는 앱/, 'the permission is already allowed in this case');
  assert.equal(permissionView.secondaryAction, null, 'reinstalling cannot fix a denied permission');
  assert.equal(responseView.secondaryAction, 'download');
  assert.equal(getLocalEngineConnectionView({
    snapshot: responseBlocked, pairingPhase: 'idle', connectionStarted, installerAvailable: false,
  }).secondaryAction, null, 'no download link without a configured installer');
  for (const blockedView of [permissionView, responseView]) {
    assert.ok(!`${blockedView.message} ${blockedView.help}`.includes(`${withJosa(LOCAL_ENGINE_NAME, '을/를')} 실행`), 'starting the engine again cannot fix a browser block');
    assert.equal(blockedView.primaryAction, 'probe');
    assert.equal(blockedView.primaryLabel, '다시 확인');
    assert.equal(blockedView.tone, 'warning');
    assert.equal(blockedView.busy, false);
  }
}
for (const connectionStarted of [false, true]) {
  assert.equal(getLocalEngineConnectionView({
    snapshot: updateLocalEngineTransport(blocked, 'checking', 13), pairingPhase: 'idle', connectionStarted,
  }).scene, 'browser-blocked', 'the 10s background re-check does not flicker to intro or checking');
}
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...blocked, transport: 'checking', blockedBy: undefined }, pairingPhase: 'idle', connectionStarted: true,
}).scene, 'checking', 'a manual retry (which clears the cause on screen) still shows the check in progress');
// Stale session, pairing or update states must not send the user to the wrong fix.
const staleStates = [
  ['expired session', { ...blocked, authorization: 'expired' }, 'idle'],
  ['revoked pairing', blocked, 'revoked'],
  ['pairing error', responseBlocked, 'error'],
  ['update required', { ...blocked, updateRequired: true }, 'idle'],
];
for (const [label, snapshot, pairingPhase] of staleStates) {
  assert.equal(getLocalEngineConnectionView({ snapshot, pairingPhase, connectionStarted: true }).scene, 'browser-blocked', label);
  assert.notEqual(getLocalEngineConnectionView({
    snapshot: { ...snapshot, blockedBy: undefined }, pairingPhase, connectionStarted: true,
  }).scene, 'browser-blocked', `${label} keeps its own guidance once the browser allows access`);
}
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...reached, authorization: 'authenticated', capabilities: new Set(['analysis']) }, pairingPhase: 'connected', connectionStarted: true,
}).scene, 'connected');

// Only Windows can run the connection program; an unknown platform is not turned away.
for (const platform of ['macOS', 'MacIntel', 'iPhone', 'iPad', 'Android', 'Linux x86_64', 'Chrome OS', 'Chromium OS']) {
  assert.equal(canRunWindowsPrograms(platform), false, platform);
}
for (const platform of ['Windows', 'Win32', '']) assert.equal(canRunWindowsPrograms(platform), true, platform);
for (const transport of ['unknown', 'checking', 'unreachable', 'error']) {
  const other = getLocalEngineConnectionView({
    snapshot: { ...initial, transport }, pairingPhase: 'idle', connectionStarted: true, supportedPlatform: false, installerLookupFailed: true,
  });
  assert.equal(other.scene, 'unsupported-platform');
  assert.deepEqual([other.primaryAction, other.secondaryAction], [null, null], 'nothing to download or check there');
}

// The installer's address could not be loaded: say so and retry, unless the program is known to be there.
const lookupFailed = overrides => getLocalEngineConnectionView({
  snapshot: { ...initial, transport: 'unreachable' }, pairingPhase: 'idle', connectionStarted: false, installerLookupFailed: true, ...overrides,
});
assert.deepEqual([lookupFailed().title, lookupFailed().primaryLabel], ['설치 파일을 불러오지 못했습니다', '다시 시도']);
assert.equal(lookupFailed({ installerAvailable: true }).title, '연결 프로그램 설치');
assert.equal(lookupFailed({ rememberedBrowser: true }).title, '연결 프로그램을 실행하세요');
const promptClosed = updateLocalEngineTransport(initial, 'unreachable', 1, 'permission-prompt', true);
const closedView = lookupFailed({ connectionStarted: true, snapshot: promptClosed });
assert.deepEqual([closedView.scene, closedView.title, closedView.primaryLabel], ['unreachable', '연결을 허용해 주세요', '연결하기']);
const closedCard = lookupFailed({ connectionStarted: true, installerAvailable: true, snapshot: promptClosed });
assert.deepEqual([closedCard.scene, closedCard.promptClosed], ['intro', true]);
const hasFile = lookupFailed({ installRequested: true });
assert.deepEqual([hasFile.title, hasFile.primaryLabel], ['받은 파일을 실행하세요', '연결하기'], 'the file is already here');
const heldRecheck = updateLocalEngineTransport(updateLocalEngineTransport(promptClosed, 'checking', 2), 'unreachable', 3, 'permission-prompt');
assert.equal(lookupFailed({ connectionStarted: true, snapshot: heldRecheck }).scene, 'unreachable', 'a background check keeps what the last press found');
// Chrome leaves the permission undecided for a stopped engine too, so the missing file stays the problem.
const refused = updateLocalEngineTransport(promptClosed, 'unreachable', 4, 'permission-prompt', false);
assert.equal(lookupFailed({ connectionStarted: true, snapshot: refused }).title, '설치 파일을 불러오지 못했습니다');
assert.equal(updateLocalEngineTransport(promptClosed, 'reachable', 5).promptClosed, undefined);

// The request survives a reload for a day.
{
  const saved = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) } });
  try {
    const at = Date.now();
    assert.equal(wasFirstInstallRequested(at), false);
    rememberFirstInstallRequest(at);
    assert.equal(wasFirstInstallRequested(at), true);
    assert.equal(wasFirstInstallRequested(at + 25 * 60 * 60 * 1000), false);
    forgetFirstInstallRequest();
    assert.equal(wasFirstInstallRequested(at), false);
    saved.set('localEngineInstallRequest', '{broken');
    assert.equal(wasFirstInstallRequested(at), false);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else delete globalThis.localStorage;
  }
}

// View: an undecided permission is explained before the click, during the check and after a closed prompt.
const awaitingPermission = updateLocalEngineTransport(initial, 'unreachable', 14, 'permission-prompt');
const introWithHint = getLocalEngineConnectionView({
  snapshot: awaitingPermission, pairingPhase: 'idle', connectionStarted: false, installerAvailable: true,
});
assert.equal(introWithHint.scene, 'intro', 'not a failure before the user has done anything');
assert.equal(introWithHint.tone, 'info');
assert.equal(introWithHint.title, '연결 프로그램 설치');
assert.equal(introWithHint.message, null, 'the first visit offers the installer without a permission lecture');
assert.equal(introWithHint.primaryAction, 'download');
assert.equal(introWithHint.secondaryAction, 'probe');
assert.equal(introWithHint.secondaryLabel, '연결하기');
assert.equal(introWithHint.permissionTried, undefined);
const plainIntro = getLocalEngineConnectionView({ snapshot: initial, pairingPhase: 'idle', connectionStarted: false, installerAvailable: true });
assert.equal(plainIntro.message, null);
const checkingWithPrompt = getLocalEngineConnectionView({
  snapshot: { ...awaitingPermission, transport: 'checking', blockedBy: undefined },
  pairingPhase: 'idle', connectionStarted: true, permissionPromptPending: true,
});
assert.equal(checkingWithPrompt.scene, 'checking');
assert.equal(checkingWithPrompt.message, '브라우저가 물으면 ‘허용’을 누르세요.');
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...awaitingPermission, transport: 'checking', blockedBy: undefined },
  pairingPhase: 'idle', connectionStarted: true,
}).message, null, 'ordinary checks stay quiet');
// After a check with the permission still undecided, the prompt was closed or nothing answered
// (Chrome 155 fails a closed port in ms without asking), so both fixes and the installer stay.
const undecidedAfterCheck = getLocalEngineConnectionView({
  snapshot: awaitingPermission, pairingPhase: 'idle', connectionStarted: true, installerAvailable: true,
});
assert.equal(undecidedAfterCheck.scene, 'intro');
assert.equal(undecidedAfterCheck.permissionTried, true, 'the card can answer a pressed 연결하기');
assert.equal(getLocalEngineConnectionView({
  snapshot: awaitingPermission, pairingPhase: 'idle', connectionStarted: true, installerAvailable: true, rememberedBrowser: true,
}).permissionTried, true, 'a browser that connected before gets the same answer');
assert.ok(undecidedAfterCheck.message.includes(`설치했다면 ‘${LOCAL_ENGINE_NAME}’을 실행하고, 브라우저가 물으면 ‘허용’`));
assert.equal(undecidedAfterCheck.primaryAction, 'download', 'a first-time user without the engine keeps the install path');
assert.equal(undecidedAfterCheck.secondaryAction, 'probe');
const heldBackground = getLocalEngineConnectionView({
  snapshot: updateLocalEngineTransport(awaitingPermission, 'checking', 15), pairingPhase: 'idle', connectionStarted: true, installerAvailable: true,
});
assert.equal(heldBackground.scene, 'intro', 'a held background re-check does not flash a spinner');
assert.equal(heldBackground.busy, false);
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...initial, transport: 'unreachable' }, pairingPhase: 'idle', connectionStarted: true,
}).message, `시작 메뉴에서 ‘${LOCAL_ENGINE_NAME}’을 여세요.`, 'a decided permission keeps the plain message');

// An error answer keeps a way out on the first visit, with or without a previous connection.
for (const rememberedBrowser of [false, true]) {
  const errorAnswer = getLocalEngineConnectionView({
    snapshot: { ...initial, transport: 'error' }, pairingPhase: 'idle', connectionStarted: false, installerAvailable: true, rememberedBrowser,
  });
  assert.equal(errorAnswer.scene, 'invalid-response');
  assert.equal(errorAnswer.primaryAction, 'probe');
}

// Coordinator: a failed probe asks the browser, then whether the engine answered at all.
const credentials = { current: () => null, replace: () => true, clear: () => {}, requestHeaders: () => ({}) };
const browserCredentials = { current: () => null, replace: () => {}, clear: () => {} };
const parsers = {
  probe: parseLocalEngineProbe,
  pairingStart: parseLocalEnginePairingStart,
  sessionCredential: parseLocalEngineSessionCredential,
};
const runFailedProbe = async ({ browserAccessState, reach, probeError = new TypeError('Failed to fetch'), userInitiated }) => {
  const transports = [];
  const reachCalls = [];
  const probeCalls = [];
  const client = {
    probe: async init => { probeCalls.push(init); throw probeError; },
    ...(reach ? { reach: async init => { reachCalls.push(init); return reach(init); } } : {}),
    pair: async () => { throw new Error('pair must not be called'); },
    session: async () => { throw new Error('session must not be called'); },
    request: async () => { throw new Error('request must not be called'); },
    stream: async () => { throw new Error('stream must not be called'); },
    download: async () => { throw new Error('download must not be called'); },
  };
  const coordinator = new LocalEngineConnectionCoordinator(
    client,
    credentials,
    {
      onTransport: (transport, detail) => transports.push([transport, detail]),
      ...(browserAccessState ? { browserAccessState } : {}),
      onProbe: () => { throw new Error('no probe payload expected'); },
      onAuthorization: () => {},
      onPairingState: () => {},
    },
    parsers,
    undefined,
    browserCredentials,
  );
  await assert.rejects(
    coordinator.probe(userInitiated === undefined ? undefined : { userInitiated }),
    error => error.code === 'unreachable',
  );
  return { transports, reachCalls, probeCalls };
};
const engineStopped = async () => { throw new TypeError('Failed to fetch'); };
const engineAnswers = async () => new Response(null, { status: 200 });
let result = await runFailedProbe({ browserAccessState: async () => 'denied', reach: engineAnswers });
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: 'browser-permission' }]]);
assert.equal(result.reachCalls.length, 0, 'a known permission block needs no extra request');
result = await runFailedProbe({ browserAccessState: async () => 'granted', reach: engineAnswers });
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: 'response-blocked' }]]);
assert.equal(result.reachCalls.length, 1);
assert.equal(result.reachCalls[0].timeoutMs, 3000, 'the reach check cannot hold the failure screen');
result = await runFailedProbe({ browserAccessState: async () => 'prompt', reach: engineAnswers });
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: 'permission-prompt' }]], 'a closed prompt is a permission problem, not a stopped engine');
assert.equal(result.reachCalls.length, 0, 'no extra request while Chrome may still ask, so its prompt is not raised again');
let accessAsked = 0;
result = await runFailedProbe({
  probeError: new LocalEnginePermissionPromptDeferredError(),
  browserAccessState: async () => { accessAsked += 1; return 'granted'; },
  reach: engineAnswers,
});
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: 'permission-prompt' }]], 'a held-back background check waits for the user');
assert.equal(accessAsked, 0);
assert.equal(result.reachCalls.length, 0, 'a held-back check sends nothing else either');
result = await runFailedProbe({ userInitiated: true, browserAccessState: async () => 'granted', reach: engineStopped });
assert.deepEqual(result.probeCalls, [{ cache: 'no-store', userInitiated: true, timeoutMs: 15000 }], 'a user check is marked so the browser may ask');
result = await runFailedProbe({ browserAccessState: async () => 'granted', reach: engineStopped });
assert.deepEqual(result.probeCalls, [{ cache: 'no-store', userInitiated: false, timeoutMs: 15000 }], 'background checks never ask');
// While Chrome may be showing its prompt, the user's check waits for the answer instead of running out of time.
result = await runFailedProbe({ userInitiated: true, browserAccessState: async () => 'prompt', reach: engineAnswers });
assert.equal(result.probeCalls.length, 1);
assert.equal(result.probeCalls[0].userInitiated, true);
assert.equal(result.probeCalls[0].timeoutMs, undefined);
assert.equal(result.probeCalls[0].signal.aborted, false);
result = await runFailedProbe({ userInitiated: true, browserAccessState: async () => { throw new Error('permissions API broke'); }, reach: engineStopped });
assert.equal(result.probeCalls[0].timeoutMs, 15000, 'a failing permission lookup keeps the time limit');
// A probe that ran out of time reached an engine that never answered: no browser diagnosis, no extra request.
for (const userInitiated of [false, true]) {
  let asked = 0;
  result = await runFailedProbe({
    userInitiated,
    probeError: new DOMException('The operation was aborted.', 'AbortError'),
    browserAccessState: async () => { asked += 1; return 'granted'; },
    reach: engineAnswers,
  });
  assert.deepEqual(result.transports, [['checking', undefined], ...(userInitiated ? [['checking', { blockedBy: null }]] : []), ['unreachable', { blockedBy: undefined }]],
    'a silent engine is not reported as a browser block');
  assert.equal(result.reachCalls.length, 0);
  assert.equal(asked, userInitiated ? 1 : 0, 'only the user check asks the browser, once, before sending');
}
result = await runFailedProbe({ browserAccessState: async () => 'unsupported', reach: engineAnswers });
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: 'response-blocked' }]], 'browsers without the permission still get the check');
result = await runFailedProbe({ browserAccessState: async () => 'granted', reach: engineStopped });
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: undefined }]], 'a stopped engine keeps the plain unreachable message');
result = await runFailedProbe({ browserAccessState: async () => { throw new Error('permissions API broke'); }, reach: engineStopped });
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: undefined }]], 'a failing permission lookup falls back');
result = await runFailedProbe({});
assert.deepEqual(result.transports, [['checking', undefined], ['unreachable', { blockedBy: undefined }]], 'clients without a reach check fall back');

// Coordinator: Chrome 159 shows its prompt even for a stopped engine, so only a press may send a request that asks.
{
  const inits = [];
  const transports = [];
  const coordinator = new LocalEngineConnectionCoordinator(
    { probe: async init => { inits.push(init.userInitiated); throw new TypeError('Failed to fetch'); },
      reach: async () => { throw new TypeError('Failed to fetch'); } }, credentials,
    { onTransport: (transport, detail) => { if (transport !== 'checking') transports.push(detail?.blockedBy); },
      browserAccessState: async () => 'prompt', onProbe: () => {}, onAuthorization: () => {}, onPairingState: () => {} },
    parsers, undefined, browserCredentials,
  );
  assert.equal(await coordinator.checkBeforeInstall(), 'no-response');
  assert.equal(transports.at(-1), 'permission-prompt', 'the prompt is still unanswered');
  for (let i = 0; i < 3; i += 1) await assert.rejects(coordinator.probe());
  assert.deepEqual(inits, [true, false, false, false], 'waiting for the installed engine never asks again');
}

// The first-visit button downloads only when nothing answered.
{
  const chrome = version => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/${version}.0.0.0 Safari/537.36`;
  assert.equal(closedPortFailureLimitMs(chrome(159)), 600);
  assert.equal(closedPortFailureLimitMs(chrome(145)), 2500, 'a refusal Windows retries for 2s is not a closed prompt');
  assert.equal(closedPortFailureLimitMs(`${chrome(160)} Edg/160.0.0.0`), 2500, 'newer Edge versions are not measured');
  assert.equal(closedPortFailureLimitMs(''), 2500);
  let asked = [];
  const install = async ({ access, elapsed, answer, reach }) => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const coordinator = new LocalEngineConnectionCoordinator(
        { probe: async init => { asked.push(init.userInitiated); now += elapsed ?? 4; if (answer) return answer(); throw new TypeError('Failed to fetch'); },
          reach: async () => { if (reach) return new Response(null); throw new TypeError('Failed to fetch'); } }, credentials,
        { onTransport: () => {}, closedPortFailureLimitMs: () => 250, browserAccessState: async () => access,
          onProbe: () => {}, onAuthorization: () => {}, onPairingState: () => {} },
        parsers, undefined, browserCredentials,
      );
      const result = await coordinator.checkBeforeInstall();
      if (access === 'denied') {
        asked = [];
        await coordinator.probe().catch(() => {});
        assert.deepEqual(asked, [false], 'a denied site stops asking');
      }
      return result;
    } finally { Date.now = realNow; }
  };
  assert.equal(await install({ access: 'prompt' }), 'no-response');
  assert.equal(await install({ access: 'granted' }), 'no-response');
  assert.equal(await install({ access: 'prompt', elapsed: 800 }), 'prompt-closed', 'a running engine is not downloaded again');
  assert.equal(await install({ access: 'granted', answer: () => { throw new DOMException('The operation was aborted.', 'AbortError'); } }),
    'unresponsive', 'a silent engine is not a missing one');
  assert.equal(await install({ access: 'denied' }), 'settled', 'a denied site gets the permission guidance');
  assert.equal(await install({ access: 'granted', reach: true }), 'settled');
  assert.equal(await install({ access: 'granted', answer: () => new Response('{}', { status: 500 }) }), 'settled');
}

// A second user check while the prompt is open shares its answer instead of raising another prompt.
{
  let sent = 0;
  let close;
  const coordinator = new LocalEngineConnectionCoordinator(
    { probe: () => { sent += 1; return new Promise((_, reject) => { close = () => reject(new TypeError('Failed to fetch')); }); } }, credentials,
    { onTransport: () => {}, closedPortFailureLimitMs: () => 0, browserAccessState: async () => 'prompt',
      onProbe: () => {}, onAuthorization: () => {}, onPairingState: () => {} },
    parsers, undefined, browserCredentials,
  );
  const install = coordinator.checkBeforeInstall();
  const recheck = assert.rejects(coordinator.probe({ userInitiated: true }));
  await new Promise(done => setImmediate(done));
  assert.equal(sent, 1);
  close();
  await recheck;
  assert.equal(await install, 'prompt-closed', 'the button still learns that the prompt was closed');
}

// Coordinator: the prompt may stay open, but an engine that stays silent after the answer is given up.
{
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    let access = 'prompt';
    const transports = [];
    let snapshot = createInitialLocalEngineConnection('web-local-engine');
    const coordinator = new LocalEngineConnectionCoordinator(
      { probe: init => new Promise((_, reject) => init.signal.addEventListener('abort',
        () => reject(new DOMException('The operation was aborted.', 'AbortError')))) }, credentials,
      { onTransport: (transport, detail) => {
          transports.push([transport, detail?.blockedBy]);
          snapshot = updateLocalEngineTransport(snapshot, transport, Date.now(), detail?.blockedBy, detail?.promptClosed);
        },
        browserAccessState: async () => access, onProbe: () => {}, onAuthorization: () => {}, onPairingState: () => {} },
      parsers, undefined, browserCredentials,
    );
    const settle = () => new Promise(done => setImmediate(done));
    const pending = assert.rejects(coordinator.probe({ userInitiated: true }), error => error.code === 'unreachable');
    await settle();
    mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(transports, [['checking', undefined], ['checking', 'permission-pending']], 'an unanswered prompt has no time limit and is explained');
    assert.equal(snapshot.blockedBy, 'permission-pending');
    access = 'granted';
    mock.timers.tick(1000);
    await settle();
    assert.deepEqual(transports.at(-1), ['checking', null], 'once answered, the card stops asking for 허용');
    assert.equal(snapshot.blockedBy, undefined, 'the provider reducer clears the pending permission while the probe is still running');
    mock.timers.tick(15_000);
    await pending;
    assert.deepEqual(transports.at(-1), ['unreachable', undefined]);
  } finally { mock.timers.reset(); }
}

// Coordinator: background re-checks do not supersede the user's check while Chrome may be asking.
{
  let releaseUserCheck;
  const probeInits = [];
  const transports = [];
  const client = {
    probe: init => {
      probeInits.push(init);
      return init.userInitiated
        ? new Promise((_, reject) => { releaseUserCheck = () => reject(new TypeError('Failed to fetch')); })
        : Promise.reject(new LocalEnginePermissionPromptDeferredError());
    },
    reach: async () => { throw new TypeError('Failed to fetch'); },
  };
  const coordinator = new LocalEngineConnectionCoordinator(
    client, credentials,
    { onTransport: (transport, detail) => transports.push([transport, detail]), browserAccessState: async () => 'granted',
      onProbe: () => {}, onAuthorization: () => {}, onPairingState: () => {} },
    parsers, undefined, browserCredentials,
  );
  const userCheck = coordinator.probe({ userInitiated: true });
  assert.equal(await coordinator.probe(), null, 'the 10s/focus re-check waits for the user check');
  // The user check asks the browser before it sends.
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(probeInits.length, 1);
  releaseUserCheck();
  await assert.rejects(userCheck, error => error.code === 'unreachable');
  assert.deepEqual(transports, [['checking', undefined], ['checking', { blockedBy: null }], ['unreachable', { blockedBy: undefined }]], 'the user check is not overwritten');
  await assert.rejects(coordinator.probe(), error => error.code === 'unreachable');
  assert.equal(probeInits.length, 2, 'background re-checks resume after the user check ends');
}

// Client: the reach check is a credential-free no-cors request to the probe path.
const sent = [];
const client = createLocalEngineClient({
  resolveBaseUrl: async () => 'http://127.0.0.1:17863',
  resolveRequestHeaders: async () => ({ Authorization: 'Bearer must-not-leak-into-reach-check' }),
  fetch: async (url, init) => { sent.push({ url: String(url), init }); return new Response(null, { status: 200 }); },
});
await client.reach({ timeoutMs: 3000 });
assert.equal(sent.length, 1);
assert.equal(sent[0].url, 'http://127.0.0.1:17863/api/probe');
assert.equal(sent[0].init.mode, 'no-cors');
assert.equal(sent[0].init.credentials, 'omit');
assert.equal(new Headers(sent[0].init.headers).has('Authorization'), false);

// Client: a probe the engine never answers ends with AbortError when its time runs out (the coordinator relies on it).
{
  let fetchSignal;
  const silentClient = createLocalEngineClient({
    resolveBaseUrl: async () => 'http://127.0.0.1:17863',
    resolveRequestHeaders: async () => ({}),
    fetch: (url, init) => { fetchSignal = init.signal; return new Promise(() => {}); },
  });
  const startedAt = Date.now();
  await assert.rejects(silentClient.probe({ cache: 'no-store', timeoutMs: 30 }), error => error instanceof DOMException && error.name === 'AbortError');
  assert.ok(Date.now() - startedAt >= 25, 'it waits for the limit, not less');
  assert.equal(fetchSignal.aborted, true, 'the request itself is cancelled');
}

// Client: every request passes the gate first, and a held request never reaches fetch.
const gateCalls = [];
let holdBackground = true;
const gatedSent = [];
const gatedClient = createLocalEngineClient({
  resolveBaseUrl: async () => 'http://127.0.0.1:17863',
  resolveRequestHeaders: async () => ({}),
  fetch: async (url, init) => { gatedSent.push(init); return new Response('{}', { status: 200 }); },
  beforeRequest: async options => {
    gateCalls.push(options);
    if (holdBackground && !options.userInitiated) throw new LocalEnginePermissionPromptDeferredError();
  },
});
await assert.rejects(gatedClient.request('/api/settings'), LocalEnginePermissionPromptDeferredError);
await assert.rejects(gatedClient.probe({ cache: 'no-store' }), LocalEnginePermissionPromptDeferredError);
assert.equal(gatedSent.length, 0, 'held requests never leave the browser');
await gatedClient.probe({ cache: 'no-store', userInitiated: true });
assert.equal(gatedSent.length, 1);
assert.equal('userInitiated' in gatedSent[0], false, 'the marker is not passed to fetch');
holdBackground = false;
await gatedClient.request('/api/settings');
assert.equal(gatedSent.length, 2);
assert.deepEqual(gateCalls, [
  { userInitiated: false }, { userInitiated: false }, { userInitiated: true }, { userInitiated: false },
]);

console.log('ok - local engine browser blocks are reported separately from a stopped engine');
