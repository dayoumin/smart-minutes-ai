import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalEngineConnectionContext, useLocalEngineConnection } from '../../src/LocalEngineConnectionContext';
import type { LocalEngineConnectionContextValue } from '../../src/LocalEngineConnectionContext';
import { LocalEngineConnectionProvider } from '../../src/LocalEngineConnectionProvider';
import { UpdateProvider } from '../../src/UpdateProvider';
import { Settings, type SettingsSection } from '../../src/Settings';
import { AppDialogProvider } from '../../src/components/common';
import { UpdateEntry } from '../../src/UpdateEntry';
import { useUpdateControls, type SetupProgress } from '../../src/UpdateContext';
import { WriterActionRow } from '../../src/WriterActionRow';
import { canUseLocalEngineCapability, createInitialLocalEngineConnection, requiresLocalEngineUpdate } from '../../src/localEngineConnection';
import type { LocalEngineAuthorizationState } from '../../src/localEngineConnection';
import { getRuntimeEnvironment } from '../../src/runtimeEnvironment';
import '../../src/index.css';

function SetupReporter() {
    const { reportSetup } = useUpdateControls();
    useEffect(() => {
        Object.assign(window, { setSetupProgress: (state: SetupProgress) => reportSetup(state) });
    }, [reportSetup]);
    return null;
}

/** Settings opens the same first-install guide while nothing is connected. */
function InstallGuideButton() {
    const { openGuide } = useUpdateControls();
    return <button onClick={() => openGuide('install')}>설정의 설치 안내</button>;
}

export const Harness = () => {
    const [busy, setBusy] = useState(false);
    const [summarySettingsSection, setSummarySettingsSection] = useState<SettingsSection>();
    const [required, setRequired] = useState(false);
    const [authorization, setAuthorization] = useState<LocalEngineAuthorizationState>('authenticated');
    const [engineVersion, setEngineVersion] = useState<string | undefined>('0.1.8-beta-20261018');
    const [engineRelease, setEngineRelease] = useState({ version: '0.1.12-beta-20261026', downloadUrl: `${location.origin}/downloads/engine-test.exe` });
    Object.assign(window, { setUpdateBusy: setBusy, setUpdateRequired: setRequired, setUpdateAuthorization: setAuthorization,
        setUpdateEngineVersion: setEngineVersion, setTestEngineRelease: setEngineRelease });
    const context = {
        snapshot: {
            ...createInitialLocalEngineConnection(getRuntimeEnvironment().kind),
            transport: 'reachable', authorization, engineVersion,
            capabilities: new Set(['analysis']), updateRequired: required,
        },
        latestRelease: engineRelease,
        connectAfterInstall: () => undefined,
        checkBeforeInstall: async () => 'no-response',
    } as LocalEngineConnectionContextValue;
    return <LocalEngineConnectionContext.Provider value={context}>
        <UpdateProvider busy={busy} isBusy={() => busy}>
            <SetupReporter />
            <aside className="w-52"><UpdateEntry /></aside>
            <input aria-label="작성 중인 내용" defaultValue="저장 전 내용 유지" />
            <WriterActionRow row={{ actions: [{ kind: 'download', label: '연결 프로그램 받기' }], stage: 'connection', state: engineVersion ? 'unreachable' : 'intro', tone: 'info', busy: false, title: '설치', message: '', help: null, blocksStart: true }}
                statusRef={{ current: null }} onAction={() => undefined}
                installerUrl={`${location.origin}/downloads/engine-test.exe`}><button>분석 시작</button></WriterActionRow>
            <InstallGuideButton />
            <button onClick={() => setSummarySettingsSection('summary-model')}>요약 모델 설정</button>
            {summarySettingsSection && <AppDialogProvider>
                <Settings onClose={() => setSummarySettingsSection(undefined)} initialSection={summarySettingsSection} />
            </AppDialogProvider>}
        </UpdateProvider>
    </LocalEngineConnectionContext.Provider>;
};

function LiveConnection() {
    const { snapshot, probeLocalEngine } = useLocalEngineConnection();
    return <>
        <button onClick={() => void probeLocalEngine({ userInitiated: true })}>연결 확인</button>
        <output>{requiresLocalEngineUpdate(snapshot) ? '업데이트 필요'
            : canUseLocalEngineCapability(snapshot, 'analysis') ? '분석 권한 확인됨' : '연결 확인 중'}</output>
    </>;
}

createRoot(document.getElementById('root')!).render(new URLSearchParams(location.search).has('liveConnection')
    ? <LocalEngineConnectionProvider><LiveConnection /></LocalEngineConnectionProvider> : <Harness />);
