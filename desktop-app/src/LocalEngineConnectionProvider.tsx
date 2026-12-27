import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    createInitialLocalEngineConnection,
    applyLocalEngineAuthorization,
    applyLocalEngineProbe,
    isLatestTransportCheck,
    LocalEngineConnectionSnapshot,
    LocalEngineTransportState,
    parseLocalEngineProbe,
    requiresLocalEngineUpdate,
    updateLocalEngineTransport,
} from './localEngineConnection';
import { getRuntimeEnvironment } from './runtimeEnvironment';
import { localEngineClient, localEngineSessionCredentials, registerLocalEngineAuthorizationRecovery, registerLocalEngineProtectedActivity } from './localEngineClient';
import {
    LocalEngineConnectionCoordinator,
    LocalEnginePairingState,
} from './localEngineConnectionCoordinator';
import {
    parseLocalEnginePairingStart,
    parseLocalEngineSessionCredential,
} from './localEngineSession';
import { LocalEngineConnectionContext } from './LocalEngineConnectionContext';
import { getLocalEngineBrowserAccessState, pageNeedsLoopbackPermission } from './localEngineBrowserAccess';
import { forgetFirstInstallRequest } from './firstInstallRequest';
import { fetchLocalEngineRelease, isNewerEngineVersion, type LocalEngineRelease } from './localEngineRelease';

// The Claude app's browser reports every permission as denied, though a page from this PC is never blocked.
// The development page then shows the website's first visit instead of a block that does not exist.
const readBrowserAccess = async () => {
    const access = await getLocalEngineBrowserAccessState();
    return import.meta.env.DEV && access === 'denied' && !pageNeedsLoopbackPermission() && !window.navigator.webdriver ? 'prompt' : access;
};

export const LocalEngineConnectionProvider: React.FC<React.PropsWithChildren> = ({ children }) => {
    const environment = useMemo(() => getRuntimeEnvironment(), []);
    const [snapshot, setSnapshot] = useState<LocalEngineConnectionSnapshot>(() => (
        createInitialLocalEngineConnection(environment.kind)
    ));
    const [latestRelease, setLatestRelease] = useState<LocalEngineRelease | null>(null);
    const [installerLookupFailed, setInstallerLookupFailed] = useState(false);
    const retryInstallerLookupRef = useRef<() => void>(() => undefined);
    const [pairingState, setPairingState] = useState<LocalEnginePairingState>({
        phase: 'idle',
        challenge: null,
    });
    const transportCheckIdRef = useRef(0);
    const beginTransportCheck = useCallback(() => {
        const checkId = transportCheckIdRef.current + 1;
        transportCheckIdRef.current = checkId;
        setSnapshot(previous => updateLocalEngineTransport(previous, 'checking'));
        return checkId;
    }, []);
    const reportTransport = useCallback((checkId: number, transport: LocalEngineTransportState) => {
        if (!isLatestTransportCheck(transportCheckIdRef.current, checkId)) return;
        setSnapshot(previous => updateLocalEngineTransport(previous, transport));
    }, []);
    const [coordinator] = useState(() => {
        const created = new LocalEngineConnectionCoordinator(
            localEngineClient,
            localEngineSessionCredentials,
            {
                onTransport: (transport, detail) => {
                    setSnapshot(previous => updateLocalEngineTransport(
                        previous,
                        transport,
                        Date.now(),
                        detail?.blockedBy,
                        detail?.promptClosed,
                    ));
                },
                browserAccessState: readBrowserAccess,
                onProbe: probe => {
                    forgetFirstInstallRequest();
                    setSnapshot(previous => applyLocalEngineProbe(previous, probe));
                },
                onAuthorization: (authorization, capabilities = []) => {
                    setSnapshot(previous => applyLocalEngineAuthorization(
                        previous,
                        authorization,
                        capabilities,
                    ));
                },
                onPairingState: setPairingState,
            },
            {
                probe: parseLocalEngineProbe,
                pairingStart: parseLocalEnginePairingStart,
                sessionCredential: parseLocalEngineSessionCredential,
            },
        );
        return created;
    });
    const probeLocalEngine = useCallback((options?: { userInitiated?: boolean }) => (
        coordinator.probe(options)
    ), [coordinator]);
    const expectPrompt = useCallback(() => {
        // The first check keeps the previous cause, which would show the button until it settles.
        setSnapshot(previous => previous.blockedBy === 'permission-prompt'
            ? { ...previous, blockedBy: 'permission-pending' } : previous);
    }, []);
    const checkBeforeInstall = useCallback(() => {
        expectPrompt();
        return coordinator.checkBeforeInstall();
    }, [coordinator, expectPrompt]);
    const connectAfterInstall = useCallback(() => {
        // Allowing now lets the page connect by itself once the installed engine runs.
        expectPrompt();
        void coordinator.probe({ userInitiated: true }).catch(() => undefined);
    }, [coordinator, expectPrompt]);
    const startPairing = useCallback(() => (
        coordinator.startBrowserApproval()
    ), [coordinator]);
    const completePairing = useCallback((pairingId: string, code: string) => (
        coordinator.completePairing(pairingId, code)
    ), [coordinator]);
    const resetPairing = useCallback((reason?: string) => {
        coordinator.resetPairing(reason);
    }, [coordinator]);
    const renewSession = useCallback(() => (
        coordinator.renewSession()
    ), [coordinator]);
    const revokeSession = useCallback(() => (
        coordinator.revokeSession()
    ), [coordinator]);
    useEffect(() => {
        if (environment.kind !== 'web-local-engine') return;
        const controller = new AbortController();
        let checking = false;
        let lastCheckedAt = 0;
        let retryTimer: number | undefined;
        const retryDelays = [3000, 10000];
        const checkRelease = async (force = false) => {
            if (checking || (!force && Date.now() - lastCheckedAt < 60000)) return;
            checking = true;
            lastCheckedAt = Date.now();
            const release = await fetchLocalEngineRelease(window.location.origin, controller.signal);
            // A temporary metadata outage keeps the last verified release and never blocks analysis.
            checking = false;
            if (controller.signal.aborted) return;
            if (release) setLatestRelease(release);
            setInstallerLookupFailed(!release);
            const delay = release ? undefined : retryDelays.shift();
            if (delay) retryTimer = window.setTimeout(() => void checkRelease(true), delay);
        };
        retryInstallerLookupRef.current = () => void checkRelease(true);
        const onFocus = () => void checkRelease();
        void checkRelease();
        window.addEventListener('focus', onFocus);
        return () => {
            controller.abort();
            window.clearTimeout(retryTimer);
            window.removeEventListener('focus', onFocus);
        };
    }, [environment.kind]);
    const engineUpdateRequired = requiresLocalEngineUpdate(snapshot);
    const wasAuthenticatedDuringRequiredUpdate = useRef(false);
    useEffect(() => {
        const wasWaitingForUpdate = wasAuthenticatedDuringRequiredUpdate.current;
        const authenticated = snapshot.authorization === 'authenticated';
        wasAuthenticatedDuringRequiredUpdate.current = engineUpdateRequired && authenticated;
        if (wasWaitingForUpdate && !engineUpdateRequired && authenticated && snapshot.transport === 'reachable') {
            // Capabilities cleared by an incompatible probe must come back through the session grant.
            void coordinator.renewSession().catch(() => undefined);
        }
    }, [coordinator, engineUpdateRequired, snapshot.authorization, snapshot.transport]);
    useEffect(() => {
        if (environment.kind !== 'web-local-engine' || snapshot.authorization !== 'authenticated'
            || !snapshot.engineVersion) return;
        const newerVersionAvailable = latestRelease && isNewerEngineVersion(latestRelease.version, snapshot.engineVersion);
        if (!engineUpdateRequired && !newerVersionAvailable) return;
        const controller = new AbortController();
        let checking = false;
        const checkInstalledVersion = async () => {
            if (checking) return;
            checking = true;
            const startedAt = Date.now();
            const token = localEngineSessionCredentials.current()?.session_token;
            try {
                // A public version check keeps the authenticated working state steady and does not pair.
                const response = await localEngineClient.probe({ signal: controller.signal, timeoutMs: 5000, cache: 'no-store' });
                const probe = response.ok ? parseLocalEngineProbe(await response.json()) : null;
                if (!controller.signal.aborted && probe && token && localEngineSessionCredentials.current()?.session_token === token) {
                    setSnapshot(previous => previous.authorization === 'authenticated'
                        && (previous.checkedAt ?? 0) <= startedAt
                        ? applyLocalEngineProbe(previous, probe)
                        : previous);
                }
            } catch {
                // Installation may temporarily stop the engine; normal connection recovery owns that state.
            } finally {
                checking = false;
            }
        };
        const timer = window.setInterval(checkInstalledVersion, 10000);
        window.addEventListener('focus', checkInstalledVersion);
        return () => {
            controller.abort();
            window.clearInterval(timer);
            window.removeEventListener('focus', checkInstalledVersion);
        };
    }, [engineUpdateRequired, environment.kind, latestRelease, snapshot.authorization, snapshot.engineVersion]);
    useEffect(() => {
        if (environment.kind !== 'web-local-engine') return;
        const unregister = registerLocalEngineAuthorizationRecovery(
            authorization => coordinator.captureAuthorizationRecovery(authorization),
        );
        const unregisterActivity = registerLocalEngineProtectedActivity(
            (authorization, signal) => coordinator.beginProtectedActivity(authorization, signal),
        );
        let checking = false;
        const reconnect = () => {
            if (checking || !coordinator.shouldReconnectBrowser()) return;
            checking = true;
            void coordinator.probe().catch(() => undefined).finally(() => { checking = false; });
        };
        reconnect();
        const reconnectTimer = window.setInterval(reconnect, 10000);
        window.addEventListener('focus', reconnect);
        return () => {
            unregister();
            unregisterActivity();
            window.clearInterval(reconnectTimer);
            window.removeEventListener('focus', reconnect);
            coordinator.dispose();
        };
    }, [coordinator, environment.kind]);
    useEffect(() => {
        if (environment.kind !== 'web-local-engine' || snapshot.authorization !== 'authenticated') return;
        const synchronizeExpiration = () => {
            if (localEngineSessionCredentials.current()) return;
            setSnapshot(previous => applyLocalEngineAuthorization(previous, 'expired'));
            setPairingState({ phase: 'expired', challenge: null });
            void coordinator.restoreRememberedBrowser();
        };
        const interval = window.setInterval(synchronizeExpiration, 1000);
        synchronizeExpiration();
        return () => window.clearInterval(interval);
    }, [coordinator, environment.kind, snapshot.authorization]);
    const retryInstallerLookup = useCallback(() => retryInstallerLookupRef.current(), []);
    const rememberedBrowser = environment.kind === 'web-local-engine' && coordinator.shouldRestoreBrowser();
    const value = useMemo(() => ({
        snapshot,
        rememberedBrowser,
        latestRelease,
        installerLookupFailed,
        retryInstallerLookup,
        beginTransportCheck,
        reportTransport,
        pairingState,
        probeLocalEngine,
        connectAfterInstall,
        checkBeforeInstall,
        startPairing,
        completePairing,
        resetPairing,
        renewSession,
        revokeSession,
    }), [
        beginTransportCheck,
        checkBeforeInstall,
        completePairing,
        connectAfterInstall,
        pairingState,
        probeLocalEngine,
        reportTransport,
        resetPairing,
        renewSession,
        revokeSession,
        snapshot,
        rememberedBrowser,
        installerLookupFailed,
        retryInstallerLookup,
        latestRelease,
        startPairing,
    ]);

    return (
        <LocalEngineConnectionContext.Provider value={value}>
            {children}
        </LocalEngineConnectionContext.Provider>
    );
};
