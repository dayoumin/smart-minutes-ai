import assert from 'node:assert/strict';
import {
  detectRuntimeEnvironment,
  runtimeHasCapability,
} from '../src/runtimeEnvironment.ts';
import {
  applyLocalEngineAuthorization,
  applyLocalEngineProbe,
  canUseLocalEngineCapability,
  createInitialLocalEngineConnection,
  isLocalEngineConnected,
  isLatestAuthorizationCheck,
  isLatestTransportCheck,
  parseLocalEngineProbe,
  requiresLocalEngineUpdate,
  transportFromHealthEvidence,
  updateLocalEngineTransport,
} from '../src/localEngineConnection.ts';
import { createLocalEngineClient } from '../src/localEngineClientCore.ts';
import {
  LocalEngineSessionCredentialStore,
  parseLocalEnginePairingStart,
  parseLocalEngineSessionCredential,
} from '../src/localEngineSession.ts';
import { LocalEngineConnectionCoordinator } from '../src/localEngineConnectionCoordinator.ts';
import { getLocalEngineConnectionView } from '../src/localEngineConnectionView.ts';
import { selectWriterStatusRow, getWriterVisibleActions } from '../src/writerStatusRow.ts';
import { BRAND_NAME, LOCAL_ENGINE_NAME, withJosa } from '../src/brand.ts';
import { getMeetingStorageNotice } from '../src/meetingStorageNotice.ts';
import { requestLocalEngineLaunch, shouldAttemptInitialEngineLaunch, shouldAttemptResumedEngineLaunch } from '../src/useLocalEngineLaunch.ts';
import { LocalEnginePresenceTracker, shouldResumeForBrowserInteraction } from '../src/localEnginePresence.ts';

assert.match(getMeetingStorageNotice(), /아직 확인되지/);
assert.equal(getMeetingStorageNotice({}), getMeetingStorageNotice());
assert.match(getMeetingStorageNotice({ preserve_extracted_audio: false }), /분석이 끝나면.*자동으로 정리/);
const legacyRetention = getMeetingStorageNotice({
  preserve_extracted_audio: false, auto_delete_temp_audio: false, auto_save_audio_copy: true,
  save_original_audio_copy: true, auto_save_hwpx_copy: true,
});
assert.match(legacyRetention, /임시 음성 파일이 남습니다/);
assert.match(legacyRetention, /원본 파일의 사본/);
assert.match(legacyRetention, /다운로드 폴더에 회의록 HWPX 사본/);
assert.match(getMeetingStorageNotice({
  preserve_extracted_audio: true, auto_save_audio_copy: true, auto_save_hwpx_copy: true,
}), /다운로드 폴더에 음성 및 회의록 HWPX 사본/);
assert.doesNotMatch(getMeetingStorageNotice({ preserve_extracted_audio: true }), /다운로드 폴더/);

const web = detectRuntimeEnvironment({
  hostname: 'meetings.example.test',
  protocol: 'https:',
});
assert.equal(web.kind, 'web-local-engine');
assert.equal(runtimeHasCapability(web, 'browser-downloads'), true);
assert.equal(runtimeHasCapability(web, 'restart-local-engine'), false);

const tauriByInvoke = detectRuntimeEnvironment({
  hasTauriInvoke: true,
  hostname: 'localhost',
  protocol: 'http:',
});
assert.equal(tauriByInvoke.kind, 'tauri-desktop');
assert.equal(runtimeHasCapability(tauriByInvoke, 'desktop-action-token'), true);
assert.equal(runtimeHasCapability(tauriByInvoke, 'browser-downloads'), false);

const tauriByOrigin = detectRuntimeEnvironment({
  hostname: 'tauri.localhost',
  protocol: 'https:',
});
assert.equal(tauriByOrigin.kind, 'tauri-desktop');

let connection = createInitialLocalEngineConnection('web-local-engine');
connection = updateLocalEngineTransport(connection, 'reachable', 100);
assert.equal(connection.transport, 'reachable');
assert.equal(connection.authorization, 'unknown');
assert.equal(isLocalEngineConnected(connection), false, 'legacy health must not imply web authentication');
connection = updateLocalEngineTransport(connection, 'reachable', 200);
assert.equal(connection.checkedAt, 200, 'rechecking the same transport should refresh checkedAt');
assert.equal(transportFromHealthEvidence(true), 'reachable', 'HTTP errors still prove transport reachability');
assert.equal(transportFromHealthEvidence(false), 'unreachable');
assert.equal(isLatestTransportCheck(2, 1), false, 'a stale check cannot overwrite newer transport evidence');
assert.equal(isLatestTransportCheck(2, 2), true);
assert.equal(isLatestAuthorizationCheck(3, 2), false, 'stale pairing results cannot overwrite newer authorization evidence');
assert.equal(isLatestAuthorizationCheck(3, 3), true);

const parsedProbe = parseLocalEngineProbe({
  product_id: 'barorok-local-engine',
  engine_version: '0.0.0-dev',
  api_contract_version: 1,
  capabilities: ['analysis', 'export', 'unknown-capability'],
  auth_state: 'pairing-required',
  pairing_available: false,
  update_required: false,
});
assert.ok(parsedProbe);
connection = applyLocalEngineProbe(connection, parsedProbe, 300);
assert.equal(connection.transport, 'reachable');
assert.equal(connection.authorization, 'unpaired');
assert.equal(connection.updateRequired, false);
assert.deepEqual([...connection.capabilities], ['analysis', 'export']);
connection = applyLocalEngineProbe(connection, { ...parsedProbe, auth_state: 'authenticated' }, 350);
assert.equal(
  connection.authorization,
  'unpaired',
  'a public probe cannot authenticate a browser session',
);
connection = applyLocalEngineAuthorization(connection, 'authenticated', ['analysis'], 375);
assert.equal(connection.authorization, 'authenticated');
assert.deepEqual([...connection.capabilities], ['analysis']);
connection = applyLocalEngineProbe(connection, parsedProbe, 380);
assert.deepEqual(
  [...connection.capabilities],
  ['analysis'],
  'public engine capabilities cannot expand an authenticated session grant',
);
const incompatibleProbe = { ...parsedProbe, api_contract_version: 2 };
connection = applyLocalEngineProbe(connection, incompatibleProbe, 400);
assert.equal(connection.transport, 'incompatible');
assert.equal(connection.capabilities.size, 0);
assert.equal(requiresLocalEngineUpdate(updateLocalEngineTransport(connection, 'checking')), true,
  'an incompatible probe keeps the update required while a new probe is pending');
assert.equal(requiresLocalEngineUpdate(applyLocalEngineProbe(connection, parsedProbe)), false,
  'a compatible authoritative probe clears the update requirement');
assert.equal(parseLocalEngineProbe({ ...parsedProbe, product_id: 'other-engine' }), null);

const viewSnapshot = createInitialLocalEngineConnection('web-local-engine');
const rememberedOffline = {
  snapshot: { ...viewSnapshot, transport: 'unreachable' },
  rememberedBrowser: true, connectionStarted: false, pairingPhase: 'idle', installerAvailable: true,
};
// Only the fixed launch protocol is handed to Windows. The dispatch is synchronous, and
// does not claim success when Windows supplies no response to the browser.
{
  const operations = [];
  const anchor = {
    click: () => operations.push('click'),
    remove: () => operations.push('remove'),
  };
  const document = {
    createElement: tag => { assert.equal(tag, 'a'); return anchor; },
    body: { append: element => { assert.equal(element, anchor); operations.push('append'); } },
  };
  assert.equal(requestLocalEngineLaunch(document), undefined);
  assert.equal(anchor.href, 'lmo-meeting://start');
  assert.equal(anchor.hidden, true);
  assert.deepEqual(operations, ['append', 'click', 'remove']);
}
assert.equal(shouldAttemptInitialEngineLaunch(rememberedOffline.snapshot), true);
for (const snapshot of [
  viewSnapshot,
  { ...rememberedOffline.snapshot, transport: 'reachable' },
  { ...rememberedOffline.snapshot, engineVersion: '0.1.24' },
  { ...rememberedOffline.snapshot, blockedBy: 'browser-permission' },
  { ...rememberedOffline.snapshot, blockedBy: 'permission-prompt' },
]) assert.equal(shouldAttemptInitialEngineLaunch(snapshot), false);
const stoppedKnownEngine = { ...rememberedOffline.snapshot, engineVersion: '0.1.24', authorization: 'expired' };
assert.equal(shouldAttemptResumedEngineLaunch(stoppedKnownEngine), true);
for (const snapshot of [
  { ...stoppedKnownEngine, transport: 'reachable' },
  { ...stoppedKnownEngine, authorization: 'revoked' },
  { ...stoppedKnownEngine, updateRequired: true },
  { ...stoppedKnownEngine, blockedBy: 'response-blocked' },
  { ...stoppedKnownEngine, blockedBy: 'permission-prompt' },
]) assert.equal(shouldAttemptResumedEngineLaunch(snapshot), false);

{
  let time = 0;
  const firstTab = new LocalEnginePresenceTracker('first-tab', () => time);
  const secondTab = new LocalEnginePresenceTracker('second-tab', () => time);
  assert.deepEqual(firstTab.report(true, false), {
    tab_id: 'first-tab', sequence: 1, visible: true, playing: false, idle_seconds: 0,
  });
  time = 59 * 60 * 1000;
  assert.equal(firstTab.report(true, false).idle_seconds, 3540, 'a heartbeat must not reset the user-idle clock');
  assert.equal(firstTab.recordActivity(), 3540);
  assert.equal(firstTab.report(true, false).idle_seconds, 0);
  const hidden = firstTab.report(false, false);
  assert.deepEqual(hidden, { tab_id: 'first-tab', sequence: 4, visible: false, playing: false, idle_seconds: 0 });
  assert.equal(secondTab.report(true, false).idle_seconds, 3540, 'interaction in another document cannot reset this tab');
  time += 61 * 60 * 1000;
  assert.equal(firstTab.report(false, true).idle_seconds, 3600, 'idle age is bounded even after long suspension');
  assert.equal(firstTab.report(false, false).sequence, hidden.sequence + 2, 'page lifecycle changes share the same order');
}

{
  const normalControl = { closest: selector => {
    assert.equal(selector, '[data-no-engine-resume]');
    return null;
  } };
  const explicitConnectionControl = { closest: selector => {
    assert.equal(selector, '[data-no-engine-resume]');
    return {};
  } };
  assert.equal(shouldResumeForBrowserInteraction('click', normalControl), true, 'ordinary buttons resume idle work');
  assert.equal(shouldResumeForBrowserInteraction('keydown', normalControl), true);
  assert.equal(shouldResumeForBrowserInteraction('click', explicitConnectionControl), false, 'download or connection button owns the action');
  assert.equal(shouldResumeForBrowserInteraction('keydown', explicitConnectionControl), false);
  assert.equal(shouldResumeForBrowserInteraction('wheel', explicitConnectionControl), false);
  assert.equal(shouldResumeForBrowserInteraction('pointermove', normalControl), false, 'movement counts as presence but cannot launch a program');
}
const launchableReturning = getLocalEngineConnectionView({ ...rememberedOffline, launchAvailable: true, launchState: 'unconfirmed' });
assert.equal(launchableReturning.primaryAction, 'launch');
assert.equal(launchableReturning.primaryLabel, '연결 프로그램 실행');
assert.equal(launchableReturning.secondaryAction, 'download');
assert.match(launchableReturning.message, /바로록 연결/);
assert.match(launchableReturning.message, /LMO 회의록 연결/);
assert.equal(getLocalEngineConnectionView({ ...rememberedOffline, launchAvailable: true, launchState: 'launching' }).title, '연결 프로그램 실행 중');
assert.equal(getLocalEngineConnectionView({ ...rememberedOffline, launchAvailable: true, snapshot: { ...rememberedOffline.snapshot, blockedBy: 'browser-permission' } }).scene, 'browser-blocked');
const askedOffline = { ...rememberedOffline, launchAvailable: true, snapshot: { ...rememberedOffline.snapshot, blockedBy: 'permission-prompt' } };
for (const launchState of ['launching', 'unconfirmed']) {
  assert.match(getLocalEngineConnectionView({ ...askedOffline, launchState }).message, /허용/, 'a launch never hides the question the browser still has');
}
const closedQuestion = getLocalEngineConnectionView({ ...askedOffline, launchState: 'launching', rememberedBrowser: false, connectionStarted: true,
  snapshot: { ...askedOffline.snapshot, promptClosed: true } });
assert.equal(closedQuestion.busy, false);
assert.equal(closedQuestion.offerManualLaunch, undefined, 'the engine that raised the question already runs');
for (const rememberedBrowser of [true, false]) {
  const received = getLocalEngineConnectionView({ ...rememberedOffline, rememberedBrowser, launchAvailable: true, launchState: 'unconfirmed', installRequested: true });
  assert.notEqual(received.primaryAction, 'launch', 'the received installer comes before launching');
  assert.equal(received.offerManualLaunch, true);
}
const launchableFirstVisit = getLocalEngineConnectionView({ ...rememberedOffline, rememberedBrowser: false, launchAvailable: true });
assert.equal(launchableFirstVisit.primaryAction, 'download');
assert.equal(launchableFirstVisit.offerManualLaunch, true);
assert.equal(getLocalEngineConnectionView({ ...rememberedOffline, rememberedBrowser: false, launchAvailable: true, launchState: 'unconfirmed' }).primaryAction, 'launch');
assert.equal(getLocalEngineConnectionView({ ...rememberedOffline, launchAvailable: true, supportedPlatform: false }).scene, 'unsupported-platform');
const reconnect = getLocalEngineConnectionView(rememberedOffline);
assert.match(reconnect.message, /시작 메뉴/);
assert.equal(reconnect.primaryAction, 'probe');
assert.equal(reconnect.secondaryAction, 'download', 'the program may have been removed, so the installer is one press away');
assert.equal(reconnect.analysisReady, false);
assert.equal(reconnect.offerFirstInstallHelp, true, 'a reload after downloading again keeps the run-the-file step');
for (const blockedBy of ['browser-permission', 'permission-prompt']) {
  const blocked = getLocalEngineConnectionView({
    ...rememberedOffline, snapshot: { ...rememberedOffline.snapshot, blockedBy },
  });
  assert.match(blocked.message, /허용/);
  assert.equal(blocked.primaryAction, 'probe');
}
const introView = getLocalEngineConnectionView({
  snapshot: viewSnapshot,
  pairingPhase: 'idle',
  connectionStarted: false,
});
assert.equal(introView.scene, 'intro');
assert.equal(introView.title, `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 필요합니다`);
assert.equal(introView.message, '설치했다면 연결 확인을 눌러 주세요.');
assert.doesNotMatch(introView.message, /자동/, 'nothing has been checked yet, so the first visit never promises an automatic connection');
assert.equal(introView.tone, 'info');
assert.equal(introView.help, null);
const checkingView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'checking' },
  pairingPhase: 'idle',
  connectionStarted: true,
});
assert.equal(checkingView.scene, 'checking');
assert.equal(checkingView.title, '연결 확인 중');
assert.equal(checkingView.tone, 'neutral', 'a check in progress is a grey spinner, not a status color');
assert.equal(checkingView.primaryAction, null);
assert.equal(checkingView.secondaryAction, null);
const unreachableView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'unreachable' },
  pairingPhase: 'idle',
  connectionStarted: true,
});
assert.equal(unreachableView.scene, 'unreachable');
assert.equal(unreachableView.primaryAction, 'probe');
assert.equal(unreachableView.primaryDisabled, false);
assert.equal(unreachableView.secondaryAction, null, 'unverified installer downloads must not be shown as an action');
const introWithInstaller = getLocalEngineConnectionView({
  snapshot: viewSnapshot,
  pairingPhase: 'idle',
  connectionStarted: false,
  installerAvailable: true,
});
assert.equal(introWithInstaller.primaryLabel, '연결 프로그램 받기');
assert.equal(introWithInstaller.title, '연결 프로그램 설치');
assert.equal(introWithInstaller.message, null);
assert.equal(introWithInstaller.primaryAction, 'download');
assert.equal(introWithInstaller.secondaryAction, null);
assert.equal(introWithInstaller.secondaryLabel, null);
const unreachableWithInstaller = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'unreachable' },
  pairingPhase: 'idle',
  connectionStarted: true,
  installerAvailable: true,
});
assert.equal(unreachableWithInstaller.scene, 'intro');
assert.equal(unreachableWithInstaller.primaryAction, 'download');
assert.equal(unreachableWithInstaller.secondaryAction, null);
assert.equal(unreachableWithInstaller.tone, 'info');
assert.ok(unreachableWithInstaller.message.includes(`설치했다면 ‘${LOCAL_ENGINE_NAME}’을 실행`));
assert.equal(unreachableWithInstaller.help, null);
const pairingRequiredView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'reachable', authorization: 'unpaired' },
  pairingPhase: 'idle',
  connectionStarted: true,
});
assert.equal(pairingRequiredView.scene, 'pairing-required');
assert.equal(pairingRequiredView.message, `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중이면 자동으로 연결됩니다.`);
assert.deepEqual([pairingRequiredView.secondaryLabel, pairingRequiredView.primaryLabel], ['다시 확인', '연결 시작']);
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'reachable', authorization: 'unpaired' },
  pairingPhase: 'awaiting-code',
  connectionStarted: true,
}).primaryAction, 'open-code');
const connectedView = getLocalEngineConnectionView({
  snapshot: {
    ...viewSnapshot,
    transport: 'reachable',
    authorization: 'authenticated',
    capabilities: new Set(['analysis']),
  },
  pairingPhase: 'connected',
  connectionStarted: true,
});
assert.equal(connectedView.scene, 'connected');
assert.equal(connectedView.analysisReady, true);
assert.equal(connectedView.title, '연결됨', 'connection alone must not claim that model checks have completed');
const sessionEndedView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'reachable', authorization: 'expired' },
  pairingPhase: 'expired',
  connectionStarted: true,
});
assert.equal(sessionEndedView.scene, 'session-ended');
assert.deepEqual([sessionEndedView.secondaryLabel, sessionEndedView.primaryLabel], ['다시 확인', '다시 연결']);
const updateView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'reachable', updateRequired: true },
  pairingPhase: 'idle',
  connectionStarted: true,
  updateAvailable: true,
});
assert.equal(updateView.scene, 'update-required');
assert.equal(updateView.title, `${LOCAL_ENGINE_NAME} 업데이트가 필요합니다`);
assert.deepEqual([updateView.secondaryLabel, updateView.primaryLabel], ['다시 확인', '업데이트 안내']);
const pairingErrorView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'reachable', authorization: 'unpaired' },
  pairingPhase: 'error',
  connectionStarted: true,
});
assert.equal(pairingErrorView.title, '연결을 완료하지 못했습니다');
assert.equal(pairingErrorView.tone, 'warning');
assert.equal(pairingErrorView.message, `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 실행 중인지 확인해 주세요.`);
assert.equal(pairingErrorView.primaryLabel, '다시 연결');
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'reachable', authorization: 'unpaired' },
  pairingPhase: 'error', connectionStarted: true, pairingErrorReason: '연결 요청이 만료됐습니다. 다시 연결해 주세요.',
}).message, '연결 요청이 만료됐습니다. 다시 연결해 주세요.', 'a known cause replaces the generic sentence');
const capabilityView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'reachable', authorization: 'authenticated', capabilities: new Set(['export']) },
  pairingPhase: 'connected',
  connectionStarted: true,
});
assert.equal(capabilityView.scene, 'capability-missing');
assert.equal(capabilityView.title, '이 브라우저에 분석 권한이 없습니다');
const invalidView = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'error' },
  pairingPhase: 'idle',
  connectionStarted: true,
});
assert.equal(invalidView.scene, 'invalid-response');
assert.equal(invalidView.tone, 'warning', 'a retry can fix it, so it is a warning, not an error');
assert.equal(invalidView.message, '잠시 뒤 다시 확인해 주세요.');
assert.ok(invalidView.help);
for (const quiet of [introView, checkingView, pairingRequiredView, sessionEndedView, updateView, pairingErrorView, capabilityView]) {
  assert.equal(quiet.help, null, `${quiet.scene}: no ? where the first button is the whole fix`);
}
for (const view of [introView, unreachableWithInstaller, pairingRequiredView, sessionEndedView, updateView, pairingErrorView, capabilityView, invalidView]) {
  assert.doesNotMatch(view.title, /바로록|분석 준비 완료/, 'names come from the brand constants');
}

// Writer status row: the first blocked step only, connection before readiness.
const rowInput = overrides => ({
  connection: connectedView,
  readinessState: 'ready',
  readinessMessage: '',
  missingModels: [],
  diarizationDuringAnalysis: false,
  gpuUnavailable: false,
  installerAvailable: true,
  canOpenModelSettings: true,
  canOpenAnalysisSettings: true,
  ...overrides,
});
const launchRecoveryRow = selectWriterStatusRow(rowInput({ connection: launchableReturning, canOpenTroubleshooting: true }));
assert.deepEqual(getWriterVisibleActions(launchRecoveryRow).map(action => action.kind), ['launch', 'download']);
assert.equal(selectWriterStatusRow(rowInput({ connection: launchableFirstVisit })).offerManualLaunch, true);
const sttMissing = { key: 'stt_faster_whisper', label: 'faster-whisper', downloadable: true };
for (const overrides of [
  { readinessState: 'error' },
  { readinessState: 'server-waiting', readinessNoResponse: true },
]) {
  const recovery = selectWriterStatusRow(rowInput({ ...overrides, canOpenTroubleshooting: true }));
  assert.deepEqual(recovery.actions, [{ kind: 'troubleshoot', label: '연결 문제 해결' }]);
  assert.equal(recovery.help, null);
  assert.equal(recovery.blocksStart, true);
}
const knownEngineOffline = getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'unreachable', engineVersion: '0.1.20' },
  pairingPhase: 'idle', connectionStarted: false, installerAvailable: true,
});
assert.equal(knownEngineOffline.scene, 'unreachable', 'an automatically connected engine stays known after it stops responding');
for (const connection of [knownEngineOffline, getLocalEngineConnectionView({ ...rememberedOffline, connectionStarted: true })]) {
  const recovery = selectWriterStatusRow(rowInput({ connection, canOpenTroubleshooting: true }));
  const reinstallable = connection !== knownEngineOffline;
  assert.equal(Boolean(recovery.offerFirstInstallHelp), reinstallable);
  assert.deepEqual(getWriterVisibleActions(recovery), [
    { kind: 'probe', label: '다시 확인', disabled: false },
    reinstallable ? { kind: 'download', label: '다시 받기' } : { kind: 'troubleshoot', label: '연결 문제 해결' },
  ]);
  assert.ok(recovery.message);
  assert.equal(recovery.blocksStart, true);
}
for (const connection of [introWithInstaller, unreachableWithInstaller]) {
  const firstSetup = selectWriterStatusRow(rowInput({ connection, canOpenTroubleshooting: true }));
  assert.deepEqual(getWriterVisibleActions(firstSetup), [
    { kind: 'download', label: '연결 프로그램 받기', disabled: false },
  ]);
  assert.equal(firstSetup.blocksStart, true);
}
for (const connection of [unreachableView, ...['browser-permission', 'response-blocked'].map(blockedBy =>
  getLocalEngineConnectionView({
    snapshot: { ...viewSnapshot, transport: 'unreachable', blockedBy }, pairingPhase: 'idle',
    connectionStarted: true, installerAvailable: true,
  }))]) {
  assert.equal(Boolean(selectWriterStatusRow(rowInput({ connection, canOpenTroubleshooting: true })).offerFirstInstallHelp), false);
}
assert.equal(Boolean(selectWriterStatusRow(rowInput({
  connection: unreachableWithInstaller, canOpenTroubleshooting: true, updateInstalling: true,
})).offerFirstInstallHelp), false);
assert.deepEqual(selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [sttMissing], canOpenTroubleshooting: true,
})).actions, [{ kind: 'speech-model', label: '음성 인식 모델 받기' }], 'confirmed missing speech model goes directly to model preparation');
const diarizationMissing = { key: 'diarization', label: 'pyannote', downloadable: false };
const readyRow = selectWriterStatusRow(rowInput({}));
assert.deepEqual(
  { stage: readyRow.stage, state: readyRow.state, title: readyRow.title, message: readyRow.message, actions: readyRow.actions, blocksStart: readyRow.blocksStart },
  { stage: 'ready', state: 'ready', title: '', message: null, actions: [], blocksStart: false },
);
const blockedConnectionRow = selectWriterStatusRow(rowInput({
  connection: unreachableWithInstaller, readinessState: 'missing-models', missingModels: [sttMissing], gpuUnavailable: true,
}));
assert.equal(blockedConnectionRow.stage, 'connection', 'connection comes before models');
assert.equal(blockedConnectionRow.state, 'intro');
assert.equal(blockedConnectionRow.blocksStart, true);
assert.deepEqual(getWriterVisibleActions(blockedConnectionRow).map(action => action.label), ['연결 프로그램 받기']);
assert.equal(blockedConnectionRow.help, unreachableWithInstaller.help);
const sessionRow = selectWriterStatusRow(rowInput({ connection: { ...sessionEndedView } }));
assert.deepEqual(sessionRow.actions, [{ kind: 'probe', label: '다시 확인' }, { kind: 'pair', label: '다시 연결', disabled: false }]);
for (const [readinessState, state] of [['checking', 'readiness-checking'], ['server-waiting', 'readiness-checking']]) {
  const row = selectWriterStatusRow(rowInput({ readinessState }));
  assert.deepEqual([row.state, row.title, row.busy, row.tone, row.actions.length, row.blocksStart], [state, '분석 준비 확인 중', true, 'neutral', 0, true]);
  assert.deepEqual(selectWriterStatusRow(rowInput({ readinessState, readinessNoResponse: false })), row, 'no warning before 45s pass');
  // 45s without an answer: the check gives way to a warning with its own fix.
  const silent = selectWriterStatusRow(rowInput({ readinessState, readinessNoResponse: true }));
  assert.deepEqual(
    { stage: silent.stage, state: silent.state, tone: silent.tone, busy: silent.busy, title: silent.title, message: silent.message, help: silent.help, actions: silent.actions, blocksStart: silent.blocksStart },
    {
      stage: 'readiness', state: 'no-response', tone: 'warning', busy: false,
      title: `${withJosa(LOCAL_ENGINE_NAME, '이/가')} 응답하지 않습니다`,
      message: '연결 프로그램 실행 후 ‘다시 확인’을 눌러 주세요.',
      help: `Windows 시작 메뉴에서 ${withJosa(LOCAL_ENGINE_NAME, '을/를')} 실행하세요. 이미 실행 중이면 종료 후 다시 실행해 주세요.`,
      actions: [{ kind: 'recheck-engine', label: '다시 확인' }],
      blocksStart: true,
    },
  );
  assert.notEqual(silent.title, '분석 준비 확인 중');
}
// The warning is only for a check still waiting: any answer, or a lost connection, speaks instead.
assert.deepEqual(selectWriterStatusRow(rowInput({ readinessNoResponse: true })), readyRow, 'an answered check is 연결됨');
assert.equal(selectWriterStatusRow(rowInput({ readinessState: 'error', readinessNoResponse: true })).state, 'readiness-error');
assert.equal(selectWriterStatusRow(rowInput({ readinessState: 'missing-models', missingModels: [sttMissing], readinessNoResponse: true })).state, 'models-missing');
const lostWhileSilent = selectWriterStatusRow(rowInput({ connection: unreachableWithInstaller, readinessState: 'server-waiting', readinessNoResponse: true }));
assert.deepEqual([lostWhileSilent.stage, lostWhileSilent.state], ['connection', 'intro'], 'the connection step comes first');
assert.equal(selectWriterStatusRow(rowInput({ connection: checkingView, readinessState: 'checking', readinessNoResponse: true })).state, 'checking');
const readinessErrorRow = selectWriterStatusRow(rowInput({ readinessState: 'error', readinessMessage: '모델 상태를 확인하지 못했습니다.' }));
assert.deepEqual(
  [readinessErrorRow.title, readinessErrorRow.message, readinessErrorRow.help, readinessErrorRow.tone],
  ['분석 준비 상태를 확인하지 못했습니다', '잠시 뒤 다시 확인해 주세요.', '모델 상태를 확인하지 못했습니다.', 'warning'],
  'the detailed cause moves behind ?',
);
assert.deepEqual(readinessErrorRow.actions, [{ kind: 'recheck-readiness', label: '다시 확인' }]);
const modelsRow = selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [sttMissing, diarizationMissing], gpuUnavailable: true, diarizationDuringAnalysis: true,
}));
assert.deepEqual(
  [modelsRow.state, modelsRow.tone, modelsRow.title, modelsRow.message, modelsRow.help],
  ['models-missing', 'info', '음성 인식 모델 받기', '음성을 텍스트로 바꿉니다.', null],
  'the missing speech model comes first even when speaker separation and GPU are also blocked',
);
assert.deepEqual(getWriterVisibleActions(modelsRow), [{ kind: 'speech-model', label: '음성 인식 모델 받기' }]);
assert.deepEqual(getWriterVisibleActions(selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [{ ...diarizationMissing, downloadable: true }],
}))), [{ kind: 'models', label: '문제해결' }], 'other downloadable models keep the ordinary recovery action');
assert.equal(selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [{ ...sttMissing, downloadable: false }],
})).state, 'models-reinstall', 'a model unavailable for download keeps the repair path');
assert.deepEqual(selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [sttMissing], canOpenModelSettings: false,
})).actions, [], 'no button that cannot open Settings');
const diarizationRow = selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [diarizationMissing], diarizationDuringAnalysis: true,
}));
assert.deepEqual(
  [diarizationRow.state, diarizationRow.tone, diarizationRow.title, diarizationRow.message, diarizationRow.actions],
  ['diarization-model-missing', 'warning', '참석자 구분 모델이 없습니다', '이어서 실행을 끄면 대화록부터 만들 수 있습니다.', [{ kind: 'diarization', label: '참석자 구분 설정' }]],
);
const reinstallRow = selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [diarizationMissing], diarizationDuringAnalysis: false,
}));
assert.deepEqual(
  [reinstallRow.state, reinstallRow.tone, reinstallRow.title, reinstallRow.message, reinstallRow.actions],
  ['models-reinstall', 'error', '필요한 모델이 없어 분석을 시작할 수 없습니다', `${withJosa(LOCAL_ENGINE_NAME, '을/를')} 다시 설치해 주세요.`, [{ kind: 'download', label: '설치 파일' }]],
);
assert.deepEqual(selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [diarizationMissing], installerAvailable: false,
})).actions, [], 'no installer link without a configured installer');
const gpuRow = selectWriterStatusRow(rowInput({ readinessState: 'missing-models', gpuUnavailable: true }));
assert.deepEqual(
  [gpuRow.state, gpuRow.tone, gpuRow.title, gpuRow.message, gpuRow.actions],
  ['gpu-unavailable', 'warning', 'GPU를 쓸 수 없습니다', '분석 장치를 CPU로 바꿔 주세요.', [{ kind: 'device', label: '분석 장치 설정' }]],
);
const otherReadinessRow = selectWriterStatusRow(rowInput({ readinessState: 'missing-models', readinessMessage: 'ffmpeg를 찾지 못했습니다.' }));
assert.deepEqual([otherReadinessRow.state, otherReadinessRow.help, otherReadinessRow.actions.map(action => action.kind)], ['readiness-blocked', 'ffmpeg를 찾지 못했습니다.', ['recheck-readiness']]);
for (const row of [modelsRow, diarizationRow, reinstallRow, gpuRow, readinessErrorRow]) {
  assert.ok(row.actions.length <= 1, `${row.state}: one fixing button outside the connection step`);
  assert.equal(row.blocksStart, true);
}
// Input step: analysis-start conditions, then required fields, once connected and ready.
const inputStateRow = input => selectWriterStatusRow(rowInput({ input }));
const rowSummary = row => ({
  stage: row.stage, state: row.state, tone: row.tone, busy: row.busy, title: row.title, message: row.message,
  messageId: row.messageId, help: row.help, actions: row.actions, blocksStart: row.blocksStart,
});
const inputSummary = (state, tone, title, message, actions, blocksStart = true) => ({
  stage: 'input', state, tone, busy: false, title, message, messageId: undefined, help: null, actions, blocksStart,
});
assert.deepEqual(inputStateRow({}), readyRow, 'nothing blocked in the form leaves 연결됨');
assert.deepEqual(inputStateRow({ missingRequired: [] }), readyRow, 'before 분석 시작 is pressed, empty fields say nothing');
const missingTwo = inputStateRow({ missingRequired: ['영상·음성 파일', '회의 목적'] });
assert.deepEqual(rowSummary(missingTwo), {
  ...inputSummary('required-fields', 'error', '영상·음성 파일, 회의 목적을 입력하세요', null, [], false),
  messageId: 'writer-form-error',
}, 'one sentence names the fields; 분석 시작 stays available and goes to the first of them');
assert.equal(inputStateRow({ missingRequired: ['회의 목적'] }).title, '회의 목적을 입력하세요', 'the list shrinks as fields fill');
assert.equal(inputStateRow({ missingRequired: ['일시'] }).title, '일시를 입력하세요');
assert.equal(inputStateRow({ missingRequired: ['영상·음성 파일'] }).title, '영상·음성 파일을 선택하세요');
const resumeFile = { sourceFilename: '주간 운영 회의.m4a' };
const inputCases = [
  [{ resumeUnavailable: 'unavailable' }, inputSummary('resume-unavailable', 'error', '이전 분석을 이어서 진행할 수 없습니다', '새 분석으로 시작할 수 있습니다.', [])],
  [{ resumeUnavailable: 'running' }, inputSummary('resume-unavailable', 'error', '이전 분석을 이어서 진행할 수 없습니다', '진행이 끝나거나 중단된 뒤 이어갈 수 있습니다.', [])],
  // A run that finished elsewhere is not an error and must not suggest analyzing the file again.
  [{ resumeUnavailable: 'completed' }, inputSummary('resume-completed', 'info', '이 분석은 이미 끝났습니다', '결과는 회의록에서 확인해 주세요.', [])],
  [{ sameFileRunning: true }, inputSummary('same-file-running', 'info', '같은 파일 분석이 이미 진행 중입니다', '먼저 상태를 확인해 주세요.', [{ kind: 'refresh-analysis-status', label: '상태 확인' }])],
  [{ otherAnalysisRunning: true }, inputSummary('other-analysis', 'info', '진행 중인 분석이 있습니다', '끝나면 새 회의록을 분석할 수 있습니다.', [])],
  [{ fileTooLong: true }, inputSummary('file-too-long', 'warning', '파일이 2시간을 넘습니다', '2시간 이하의 음성·영상 파일을 선택해 주세요.', [{ kind: 'choose-file', label: '다른 파일 선택' }])],
  [{ resumeFile: { ...resumeFile, problem: 'missing' } }, inputSummary('resume-choose-file', 'info', '이어서 분석할 파일을 선택해 주세요', '주간 운영 회의.m4a', [{ kind: 'choose-file', label: '파일 선택' }])],
  [{ resumeFile: { ...resumeFile, problem: 'mismatch' } }, inputSummary('resume-other-file', 'warning', '선택한 파일이 다릅니다', '주간 운영 회의.m4a 파일을 다시 선택해 주세요.', [{ kind: 'choose-file', label: '다른 파일 선택' }])],
];
for (const [input, expected] of inputCases) {
  const row = inputStateRow(input);
  assert.deepEqual(rowSummary(row), expected, expected.state);
  assert.ok(row.actions.length <= 1, `${row.state}: one fixing button outside the connection step`);
  assert.doesNotMatch(row.title, /준비 필요|이어하기 불가/);
}
// The first blocked step only: each condition gives way to the next once it clears.
const allBlocked = {
  resumeUnavailable: 'unavailable', sameFileRunning: true, otherAnalysisRunning: true, fileTooLong: true,
  resumeFile: { ...resumeFile, problem: 'mismatch' }, missingRequired: ['회의 제목'],
};
const order = [];
for (const key of ['resumeUnavailable', 'sameFileRunning', 'otherAnalysisRunning', 'fileTooLong', 'resumeFile', 'missingRequired']) {
  order.push(inputStateRow(allBlocked).state);
  allBlocked[key] = key === 'missingRequired' ? [] : key === 'resumeFile' || key === 'resumeUnavailable' ? null : false;
}
assert.deepEqual(order, ['resume-unavailable', 'same-file-running', 'other-analysis', 'file-too-long', 'resume-other-file', 'required-fields']);
assert.deepEqual(inputStateRow(allBlocked), readyRow, 'with everything cleared the row is 연결됨 again');
const formBlocked = { otherAnalysisRunning: true, missingRequired: ['회의 제목'] };
assert.equal(selectWriterStatusRow(rowInput({ connection: unreachableWithInstaller, input: formBlocked })).state, 'intro', 'connection comes before the form');
assert.equal(selectWriterStatusRow(rowInput({ readinessState: 'missing-models', missingModels: [sttMissing], input: formBlocked })).state, 'models-missing', 'readiness comes before the form');
assert.equal(selectWriterStatusRow(rowInput({ readinessState: 'checking', input: formBlocked })).state, 'readiness-checking');
// Desktop app and development UI: no connection step. The desktop app calls its engine 분석 기능, offers 문제 해결
// where the web shows `?`, and is reinstalled whole without a link; both share normal readiness copy.
const desktopRow = overrides => selectWriterStatusRow(rowInput({
  connection: null, desktopApp: true, canOpenTroubleshooting: true, ...overrides,
}));
const devRow = overrides => selectWriterStatusRow(rowInput({ connection: null, ...overrides }));
const emptyLine = {
  stage: 'ready', state: 'ready', tone: 'success', busy: false, title: '', message: null,
  messageId: undefined, help: null, actions: [], blocksStart: false,
};
assert.deepEqual(rowSummary(desktopRow({})), emptyLine, 'desktop: readiness is adjacent to start');
assert.deepEqual(rowSummary(devRow({})), emptyLine, 'development UI: readiness is adjacent to start');
const readinessSummary = (state, tone, title, message, actions, extra = {}) => ({
  stage: 'readiness', state, tone, busy: false, title, message, messageId: undefined, help: null, actions, blocksStart: true, ...extra,
});
const troubleshoot = { kind: 'troubleshoot', label: '문제 해결' };
const recheckReadiness = { kind: 'recheck-readiness', label: '다시 확인' };
for (const readinessState of ['checking', 'server-waiting']) {
  assert.deepEqual(rowSummary(desktopRow({ readinessState })),
    readinessSummary('readiness-checking', 'neutral', '분석 기능 준비 중', null, [], { busy: true }), `desktop ${readinessState}`);
  assert.deepEqual(rowSummary(desktopRow({ readinessState, readinessNoResponse: true })),
    readinessSummary('no-response', 'warning', '분석 기능이 아직 준비되지 않았습니다', '첫 실행은 몇 분 걸릴 수 있습니다.', [troubleshoot]),
    'desktop: 45s without an answer points at 문제 해결, not ?');
  assert.deepEqual(desktopRow({ readinessState, readinessNoResponse: true, canOpenTroubleshooting: false }).actions, [], 'no button that cannot open 문제 해결');
  assert.deepEqual(rowSummary(devRow({ readinessState })),
    readinessSummary('readiness-checking', 'neutral', '분석 준비 확인 중', null, [], { busy: true }), `development UI ${readinessState}`);
  // The development UI speaks as the web app: same warning, same `?`; its 다시 확인 hands the row to the connection step.
  assert.deepEqual(rowSummary(devRow({ readinessState, readinessNoResponse: true })), rowSummary(selectWriterStatusRow(rowInput({ readinessState, readinessNoResponse: true }))));
}
assert.deepEqual(rowSummary(desktopRow({ readinessState: 'error', readinessMessage: '모델 상태를 확인하지 못했습니다. 앱을 종료한 뒤 다시 실행해 주세요.' })),
  readinessSummary('readiness-error', 'warning', '분석 준비 상태를 확인하지 못했습니다', '잠시 뒤 다시 확인해 주세요.', [troubleshoot, recheckReadiness]),
  'desktop: 문제 해결 takes the place of ?, and 다시 확인 stays beside 분석 시작');
assert.deepEqual(rowSummary(desktopRow({ readinessState: 'missing-models', readinessMessage: 'ffmpeg를 찾지 못했습니다.' })),
  readinessSummary('readiness-blocked', 'warning', '분석을 시작할 수 없습니다', '잠시 뒤 다시 확인해 주세요.', [troubleshoot, recheckReadiness]));
assert.deepEqual(desktopRow({ readinessState: 'error', canOpenTroubleshooting: false }).actions, [recheckReadiness]);
assert.deepEqual(rowSummary(desktopRow({ readinessState: 'missing-models', missingModels: [diarizationMissing] })),
  readinessSummary('models-reinstall', 'error', '필요한 모델이 없어 분석을 시작할 수 없습니다', `${withJosa(BRAND_NAME, '을/를')} 다시 설치해 주세요.`, [{ kind: 'troubleshoot', label: '문제해결' }]),
  'desktop: the whole app is reinstalled, and there is no installer link to offer');
assert.deepEqual(rowSummary(devRow({ readinessState: 'missing-models', missingModels: [diarizationMissing], installerAvailable: false })),
  readinessSummary('models-reinstall', 'error', '필요한 모델이 없어 분석을 시작할 수 없습니다', `${withJosa(LOCAL_ENGINE_NAME, '을/를')} 다시 설치해 주세요.`, []));
for (const row of [desktopRow, devRow]) {
  assert.deepEqual(rowSummary(row({ readinessState: 'missing-models', missingModels: [sttMissing] })),
    rowSummary(selectWriterStatusRow(rowInput({ readinessState: 'missing-models', missingModels: [sttMissing] }))), 'models are the same everywhere');
  assert.deepEqual(rowSummary(row({ readinessState: 'missing-models', gpuUnavailable: true })), rowSummary(gpuRow));
  assert.deepEqual(rowSummary(row({ readinessState: 'missing-models', missingModels: [diarizationMissing], diarizationDuringAnalysis: true })), rowSummary(diarizationRow));
  // The input step is shared too, in the same order.
  for (const [input, expected] of inputCases) assert.deepEqual(rowSummary(row({ input })), expected, `${expected.state} without a connection step`);
  assert.equal(row({ input: { missingRequired: ['회의 제목'] } }).messageId, 'writer-form-error');
  assert.equal(row({ readinessState: 'checking', input: formBlocked }).state, 'readiness-checking', 'readiness comes before the form');
}
// Development UI: an engine that refuses the request needs the connection checked, not a re-check.
assert.deepEqual(rowSummary(devRow({ readinessState: 'error', connectionCheckRequired: true, readinessMessage: '연결 상태를 확인해야 분석을 시작할 수 있습니다.' })),
  readinessSummary('connection-check-required', 'warning', '연결 상태를 확인해야 합니다', '연결 확인을 눌러 주세요.', [{ kind: 'recheck-engine', label: '연결 확인' }]));
assert.equal(selectWriterStatusRow(rowInput({ readinessState: 'error', connectionCheckRequired: true })).state, 'readiness-error',
  'the web connection build keeps its own readiness error (its connection step handles a refusal)');
assert.equal(devRow({ readinessState: 'ready', connectionCheckRequired: true }).state, 'ready');
for (const row of [desktopRow({}), desktopRow({ readinessState: 'missing-models', missingModels: [sttMissing] }), devRow({ readinessState: 'error' })]) {
  assert.doesNotMatch(`${row.title} ${row.message ?? ''}`, /준비 필요|이어하기 불가/);
  if (row.state !== 'ready') assert.doesNotMatch(`${row.title} ${row.message ?? ''}`, /연결됨/);
}
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'checking', updateRequired: true },
  pairingPhase: 'idle',
  connectionStarted: true,
}).scene, 'checking', 'an explicit retry must replace a stale update scene');
assert.equal(getLocalEngineConnectionView({
  snapshot: { ...viewSnapshot, transport: 'checking', authorization: 'expired' },
  pairingPhase: 'expired',
  connectionStarted: true,
}).scene, 'checking', 'an explicit retry must replace a stale expired scene');

const authenticatedConnection = {
  ...connection,
  transport: 'reachable',
  authorization: 'authenticated',
  capabilities: new Set(['analysis']),
};
assert.equal(isLocalEngineConnected(authenticatedConnection), true);
assert.equal(canUseLocalEngineCapability(authenticatedConnection, 'analysis'), true);
assert.equal(canUseLocalEngineCapability(authenticatedConnection, 'export'), false);

const calls = [];
const webClient = createLocalEngineClient({
  resolveBaseUrl: async () => 'http://127.0.0.1:17863',
  resolveRequestHeaders: async () => ({}),
  fetch: async (input, init) => {
    calls.push({ input: String(input), init });
    return new Response('{}', { status: 200 });
  },
});
await webClient.request('/api/health', { headers: { Accept: 'application/json' } });
assert.equal(calls[0].input, 'http://127.0.0.1:17863/api/health');
assert.equal(new Headers(calls[0].init.headers).get('Accept'), 'application/json');
assert.equal(new Headers(calls[0].init.headers).has('X-LMO-Desktop-Action-Token'), false);

const tauriClient = createLocalEngineClient({
  resolveBaseUrl: async () => 'http://127.0.0.1:18001',
  resolveRequestHeaders: async () => ({ 'X-LMO-Desktop-Action-Token': 'desktop-token' }),
  fetch: async (input, init) => {
    calls.push({ input: String(input), init });
    return new Response('{}', { status: 200 });
  },
});
await tauriClient.stream('/api/analyze', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-LMO-Desktop-Action-Token': 'caller-must-not-override-runtime',
  },
  body: '{}',
});
const tauriCall = calls[1];
const tauriHeaders = new Headers(tauriCall.init.headers);
assert.equal(tauriCall.input, 'http://127.0.0.1:18001/api/analyze');
assert.equal(tauriHeaders.get('X-LMO-Desktop-Action-Token'), 'desktop-token');
assert.equal(tauriHeaders.get('Content-Type'), 'application/json');

await tauriClient.probe({
  headers: {
    Accept: 'application/json',
    Authorization: 'Bearer caller-secret',
    'X-LMO-Desktop-Action-Token': 'caller-desktop-secret',
  },
});
const publicProbeCall = calls[2];
const publicProbeHeaders = new Headers(publicProbeCall.init.headers);
assert.equal(publicProbeCall.input, 'http://127.0.0.1:18001/api/probe');
assert.equal(publicProbeHeaders.get('Accept'), 'application/json');
assert.equal(
  publicProbeHeaders.has('X-LMO-Desktop-Action-Token'),
  false,
  'public probe requests must not receive runtime credentials',
);
assert.equal(publicProbeHeaders.has('Authorization'), false);

await tauriClient.pair('/api/pair/start', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer caller-secret',
    'X-LMO-Desktop-Action-Token': 'caller-desktop-secret',
  },
});
const publicPairHeaders = new Headers(calls[3].init.headers);
assert.equal(calls[3].input, 'http://127.0.0.1:18001/api/pair/start');
assert.equal(
  publicPairHeaders.has('X-LMO-Desktop-Action-Token'),
  false,
  'public pairing requests must not receive runtime credentials',
);
assert.equal(publicPairHeaders.has('Authorization'), false);

let rejectedFetchCount = 0;
const guardedClient = createLocalEngineClient({
  resolveBaseUrl: async () => 'http://127.0.0.1:17863',
  resolveRequestHeaders: async () => ({ Authorization: 'secret' }),
  fetch: async () => {
    rejectedFetchCount += 1;
    return new Response('{}', { status: 200 });
  },
});
await assert.rejects(
  guardedClient.request('https://example.test/api/health'),
  /relative \/api path/,
);
await assert.rejects(
  guardedClient.request('//example.test/api/health'),
  /relative \/api path/,
);
await assert.rejects(
  guardedClient.request('/api/../outside'),
  /configured API boundary/,
);
await assert.rejects(
  guardedClient.request('/api/%2e%2e/outside'),
  /configured API boundary/,
);
assert.equal(rejectedFetchCount, 0, 'rejected URLs must never receive runtime credentials');

const pairingStart = parseLocalEnginePairingStart({
  pairing_id: 'pairing-id-long-enough',
  expires_in_seconds: 120,
});
assert.ok(pairingStart);
assert.equal(parseLocalEnginePairingStart({ pairing_id: 'short', expires_in_seconds: 120 }), null);
const sessionCredential = parseLocalEngineSessionCredential({
  session_token: 'session-token-long-enough-to-use',
  expires_at: 200,
  capabilities: ['analysis', 'unknown-capability'],
});
assert.ok(sessionCredential);
assert.deepEqual(sessionCredential.capabilities, ['analysis']);
let sessionNow = 100;
const sessionStore = new LocalEngineSessionCredentialStore(() => sessionNow);
sessionStore.replace(sessionCredential);
assert.equal(
  sessionStore.requestHeaders().Authorization,
  'Bearer session-token-long-enough-to-use',
);
sessionStore.replace({
  session_token: 'rotated-session-token-long-enough',
  expires_at: 300,
  capabilities: ['analysis'],
});
assert.equal(
  sessionStore.requestHeaders().Authorization,
  'Bearer rotated-session-token-long-enough',
  'session renewal must replace the previous token',
);
sessionNow = 300;
assert.deepEqual(sessionStore.requestHeaders(), {}, 'expired sessions must clear in-memory credentials');

const coordinatorCredentials = new LocalEngineSessionCredentialStore(() => 100);
const coordinatorEvents = {
  transport: [],
  probe: [],
  authorization: [],
  pairing: [],
};
let sessionRequestStep = 0;
const coordinatorClient = {
  probe: async () => new Response(JSON.stringify(parsedProbe), { status: 200 }),
  pair: async (path) => {
    if (path === '/api/pair/start') {
      return new Response(JSON.stringify({
        pairing_id: 'pairing-id-long-enough',
        expires_in_seconds: 120,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session_token: 'first-session-token-long-enough',
      expires_at: 200,
      capabilities: ['analysis'],
    }), { status: 200 });
  },
  request: async (path) => {
    sessionRequestStep += 1;
    if (path === '/api/session/renew') {
      return new Response(JSON.stringify({
        session_token: 'renewed-session-token-long-enough',
        expires_at: 300,
        capabilities: ['analysis', 'export'],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ revoked: true }), { status: 200 });
  },
  session: async (path) => {
    sessionRequestStep += 1;
    if (path === '/api/session/renew') {
      return new Response(JSON.stringify({
        session_token: 'first-session-token-long-enough',
        expires_at: 300,
        capabilities: ['analysis', 'export'],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ revoked: true }), { status: 200 });
  },
  stream: async () => new Response('{}', { status: 200 }),
  download: async () => new Response('{}', { status: 200 }),
};
const coordinator = new LocalEngineConnectionCoordinator(
  coordinatorClient,
  coordinatorCredentials,
  {
    onTransport: transport => coordinatorEvents.transport.push(transport),
    onProbe: probe => coordinatorEvents.probe.push(probe),
    onAuthorization: (authorization, capabilities = []) => coordinatorEvents.authorization.push({
      authorization,
      capabilities: [...capabilities],
    }),
    onPairingState: state => coordinatorEvents.pairing.push(state),
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
await coordinator.probe();
assert.equal(coordinatorEvents.probe.length, 1);
const coordinatorChallenge = await coordinator.startPairing();
assert.equal(coordinatorChallenge.pairing_id, 'pairing-id-long-enough');
assert.equal(coordinatorEvents.pairing.at(-1).phase, 'awaiting-code');
assert.equal(await coordinator.completePairing(coordinatorChallenge.pairing_id, '123456'), true);
assert.equal(coordinatorEvents.authorization.at(-1).authorization, 'authenticated');
assert.equal(
  coordinatorCredentials.requestHeaders().Authorization,
  'Bearer first-session-token-long-enough',
);
assert.equal(await coordinator.renewSession(), true);
assert.deepEqual(coordinatorEvents.authorization.at(-1).capabilities, ['analysis', 'export']);
assert.equal(coordinatorCredentials.requestHeaders().Authorization, 'Bearer first-session-token-long-enough');
const requestsBeforeDuplicateRenew = sessionRequestStep;
assert.deepEqual(
  await Promise.all([coordinator.renewSession(), coordinator.renewSession()]),
  [true, true],
);
assert.equal(
  sessionRequestStep,
  requestsBeforeDuplicateRenew + 1,
  'duplicate renew calls must share one server request',
);
assert.equal(await coordinator.revokeSession(), true);
assert.deepEqual(coordinatorCredentials.requestHeaders(), {});
assert.equal(coordinatorEvents.authorization.at(-1).authorization, 'revoked');
assert.equal(sessionRequestStep, 3);

const resetPairingStates = [];
const resetPairingCoordinator = new LocalEngineConnectionCoordinator(
  coordinatorClient,
  new LocalEngineSessionCredentialStore(() => 100),
  {
    onTransport: () => {},
    onProbe: () => {},
    onAuthorization: () => {},
    onPairingState: state => resetPairingStates.push(state),
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
await resetPairingCoordinator.startPairing();
resetPairingCoordinator.resetPairing('연결 코드가 만료되었습니다.');
assert.deepEqual(resetPairingStates.at(-1), {
  phase: 'error',
  challenge: null,
  reason: '연결 코드가 만료되었습니다.',
});

let resolveOldCompletion;
const staleCredentials = new LocalEngineSessionCredentialStore(() => 100);
staleCredentials.replace({
  session_token: 'existing-session-token-long-enough',
  expires_at: 300,
  capabilities: ['analysis'],
});
const staleAuthorizations = [];
const staleCoordinator = new LocalEngineConnectionCoordinator(
  {
    ...coordinatorClient,
    pair: async path => {
      if (path === '/api/pair/start') {
        return new Response(JSON.stringify({
          pairing_id: 'pairing-id-long-enough',
          expires_in_seconds: 120,
        }), { status: 200 });
      }
      return await new Promise(resolve => { resolveOldCompletion = resolve; });
    },
    request: async () => new Response(JSON.stringify({ revoked: true }), { status: 200 }),
    session: async () => new Response(JSON.stringify({ revoked: true }), { status: 200 }),
  },
  staleCredentials,
  {
    onTransport: () => {},
    onProbe: () => {},
    onAuthorization: authorization => staleAuthorizations.push(authorization),
    onPairingState: () => {},
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
const oldCompletion = staleCoordinator.completePairing('pairing-id-long-enough', '123456');
await Promise.resolve();
await staleCoordinator.revokeSession();
resolveOldCompletion(new Response(JSON.stringify({
  session_token: 'stale-session-token-must-not-win',
  expires_at: 300,
  capabilities: ['analysis'],
}), { status: 200 }));
assert.equal(await oldCompletion, false);
assert.deepEqual(staleCredentials.requestHeaders(), {}, 'stale pairing completion must not restore a revoked session');
assert.equal(staleAuthorizations.at(-1), 'revoked');

let duplicateCompleteCalls = 0;
let releaseDuplicateComplete;
const duplicateCompleteCredentials = new LocalEngineSessionCredentialStore(() => 100);
const duplicateCompleteCoordinator = new LocalEngineConnectionCoordinator(
  {
    ...coordinatorClient,
    pair: async path => {
      if (path === '/api/pair/start') return coordinatorClient.pair(path);
      duplicateCompleteCalls += 1;
      return await new Promise(resolve => { releaseDuplicateComplete = resolve; });
    },
  },
  duplicateCompleteCredentials,
  {
    onTransport: () => {},
    onProbe: () => {},
    onAuthorization: () => {},
    onPairingState: () => {},
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
const firstDuplicateComplete = duplicateCompleteCoordinator.completePairing('pairing-id-long-enough', '123456');
const secondDuplicateComplete = duplicateCompleteCoordinator.completePairing('pairing-id-long-enough', '123456');
assert.equal(duplicateCompleteCalls, 1);
releaseDuplicateComplete(new Response(JSON.stringify({
  session_token: 'deduplicated-session-token-long-enough',
  expires_at: 300,
  capabilities: ['analysis'],
}), { status: 200 }));
assert.deepEqual(await Promise.all([firstDuplicateComplete, secondDuplicateComplete]), [true, true]);

const expiredCredentialEvents = [];
const expiredCredentialRevocations = [];
const expiredCredentialCoordinator = new LocalEngineConnectionCoordinator(
  {
    ...coordinatorClient,
    pair: async () => new Response(JSON.stringify({
      session_token: 'already-expired-session-token',
      expires_at: 99,
      capabilities: ['analysis'],
    }), { status: 200 }),
    session: async (_path, token) => {
      expiredCredentialRevocations.push(token);
      return new Response(JSON.stringify({ revoked: true }), { status: 200 });
    },
  },
  new LocalEngineSessionCredentialStore(() => 100),
  {
    onTransport: () => {},
    onProbe: () => {},
    onAuthorization: authorization => expiredCredentialEvents.push(authorization),
    onPairingState: state => expiredCredentialEvents.push(state.phase),
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
assert.equal(await expiredCredentialCoordinator.completePairing('pairing-id-long-enough', '123456'), false);
assert.deepEqual(expiredCredentialEvents.slice(-2), ['expired', 'expired']);
assert.deepEqual(expiredCredentialRevocations, ['already-expired-session-token']);

const failedRenewCredentials = new LocalEngineSessionCredentialStore(() => 100);
failedRenewCredentials.replace({
  session_token: 'renew-failure-session-token-long-enough',
  expires_at: 300,
  capabilities: ['analysis'],
});
const failedRenewRequests = [];
const failedRenewAuthorizations = [];
const failedRenewCoordinator = new LocalEngineConnectionCoordinator(
  {
    ...coordinatorClient,
    session: async (path, token) => {
      failedRenewRequests.push({ path, token });
      if (path === '/api/session/renew') {
        return new Response(JSON.stringify({ invalid: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ revoked: true }), { status: 200 });
    },
  },
  failedRenewCredentials,
  {
    onTransport: () => {},
    onProbe: () => {},
    onAuthorization: authorization => failedRenewAuthorizations.push(authorization),
    onPairingState: () => {},
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
await assert.rejects(failedRenewCoordinator.renewSession(), error => error?.code === 'invalid-response');
assert.deepEqual(failedRenewCredentials.requestHeaders(), {});
assert.equal(failedRenewAuthorizations.at(-1), 'expired');
assert.deepEqual(failedRenewRequests.map(request => request.path), [
  '/api/session/renew',
  '/api/session/revoke',
]);

const expiredRenewCredentials = new LocalEngineSessionCredentialStore(() => 100);
expiredRenewCredentials.replace({
  session_token: 'expired-renew-session-token-long-enough',
  expires_at: 300,
  capabilities: ['analysis'],
});
const expiredRenewRequests = [];
const expiredRenewCoordinator = new LocalEngineConnectionCoordinator(
  {
    ...coordinatorClient,
    session: async (path, token) => {
      expiredRenewRequests.push({ path, token });
      if (path === '/api/session/renew') {
        return new Response(JSON.stringify({
          session_token: token,
          expires_at: 99,
          capabilities: ['analysis'],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ revoked: true }), { status: 200 });
    },
  },
  expiredRenewCredentials,
  {
    onTransport: () => {}, onProbe: () => {}, onAuthorization: () => {}, onPairingState: () => {},
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
assert.equal(await expiredRenewCoordinator.renewSession(), false);
assert.deepEqual(expiredRenewRequests.map(request => request.path), [
  '/api/session/renew',
  '/api/session/revoke',
]);

let rejectStaleRenew;
const staleRenewCredentials = new LocalEngineSessionCredentialStore(() => 100);
staleRenewCredentials.replace({
  session_token: 'stale-renew-session-token-long-enough',
  expires_at: 300,
  capabilities: ['analysis'],
});
const staleRenewRequests = [];
const staleRenewCoordinator = new LocalEngineConnectionCoordinator(
  {
    ...coordinatorClient,
    session: async (path) => {
      staleRenewRequests.push(path);
      return await new Promise((_resolve, reject) => { rejectStaleRenew = reject; });
    },
  },
  staleRenewCredentials,
  {
    onTransport: () => {}, onProbe: () => {}, onAuthorization: () => {}, onPairingState: () => {},
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
const staleRenew = staleRenewCoordinator.renewSession();
await Promise.resolve();
await staleRenewCoordinator.startPairing();
rejectStaleRenew(new Error('late network failure'));
await assert.rejects(staleRenew, /late network failure/);
assert.deepEqual(staleRenewRequests, ['/api/session/renew']);
assert.equal(
  staleRenewCredentials.requestHeaders().Authorization,
  'Bearer stale-renew-session-token-long-enough',
  'a stale renew failure must not revoke or clear the current session',
);

const rejectedProbeCoordinator = new LocalEngineConnectionCoordinator(
  {
    ...coordinatorClient,
    probe: async () => new Response(JSON.stringify(parsedProbe), { status: 503 }),
  },
  new LocalEngineSessionCredentialStore(() => 100),
  {
    onTransport: () => {},
    onProbe: () => assert.fail('non-2xx probe payload must not be trusted'),
    onAuthorization: () => {},
    onPairingState: () => {},
  },
  {
    probe: parseLocalEngineProbe,
    pairingStart: parseLocalEnginePairingStart,
    sessionCredential: parseLocalEngineSessionCredential,
  },
);
await assert.rejects(rejectedProbeCoordinator.probe(), error => error?.code === 'invalid-response');

let slowHeaderResolverStarted = false;
const timedClient = createLocalEngineClient({
  resolveBaseUrl: async () => await new Promise(resolve => setTimeout(() => resolve('http://127.0.0.1:17863'), 50)),
  resolveRequestHeaders: async () => {
    slowHeaderResolverStarted = true;
    return {};
  },
  fetch: async () => new Response('{}', { status: 200 }),
});
await assert.rejects(
  timedClient.request('/api/health', { timeoutMs: 5 }),
  error => error?.name === 'AbortError',
);
assert.equal(slowHeaderResolverStarted, false, 'timeout must include base URL resolution');

for (const kind of ['models', 'device', 'diarization', 'choose-file', 'refresh-analysis-status', 'troubleshoot', 'pair']) {
  const row = { ...readyRow, state: 'problem', stage: 'input', blocksStart: true, actions: [{ kind, label: 'original action' }] };
  assert.deepEqual(getWriterVisibleActions(row), [{ kind, label: '문제해결' }], 'one shared label preserves the actual destination');
}
assert.deepEqual(getWriterVisibleActions({ ...sessionRow, actions: [
  { kind: 'probe', label: '다시 확인' }, { kind: 'pair', label: '다시 연결', disabled: true },
] }), [{ kind: 'probe', label: '문제해결' }], 'an unreachable expired session keeps an enabled recovery');
assert.deepEqual(getWriterVisibleActions(desktopRow({ readinessState: 'error' })),
  [{ kind: 'troubleshoot', label: '문제해결' }], 'desktop failure uses one recovery destination');
assert.deepEqual(selectWriterStatusRow(rowInput({
  readinessState: 'missing-models', missingModels: [diarizationMissing],
  diarizationDuringAnalysis: false, canOpenTroubleshooting: true, installerAvailable: false,
})).actions, [{ kind: 'troubleshoot', label: '문제해결' }], 'reinstallation guidance still has a destination without a download URL');

console.log('ok - web/Tauri runtime boundary and local engine client');
