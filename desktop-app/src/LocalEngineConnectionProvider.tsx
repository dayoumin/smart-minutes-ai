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
import { canRunWindowsPrograms } from './devicePlatform';
import { useLocalEngineLaunch } from './useLocalEngineLaunch';
import { BROWSER_PRESENCE_INTERVAL_MS, LocalEnginePresenceTracker, shouldResumeForBrowserInteraction, VISIBLE_ENGINE_IDLE_SECONDS } from './localEnginePresence';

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
    const [presence] = useState(() => environment.kind === 'web-local-engine' ? new LocalEnginePresenceTracker() : null);
    const requestPresenceRef = useRef<() => void>(() => undefined);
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
    const engineStoppedRef = useRef(false);
    useEffect(() => { engineStoppedRef.current = snapshot.transport === 'unreachable'; }, [snapshot.transport]);
    const presenceProbeAtRef = useRef(-Infinity);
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
            // This only looks for the engine; it never opens the program.
            if (checking || !(coordinator.shouldReconnectBrowser()
                || (engineStoppedRef.current && coordinator.shouldRecheckStoppedEngine()))) return;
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
    const rememberedBrowser = environment.kind === 'web-local-engine' && coordinator.shouldRestoreBrowser();
    const canResumeRememberedBrowser = useCallback(() => coordinator.canResumeRememberedBrowser(), [coordinator]);
    const { launchState, launchLocalEngine, resumeLocalEngine } = useLocalEngineLaunch(
        environment.kind === 'web-local-engine' && canRunWindowsPrograms(), rememberedBrowser, snapshot, probeLocalEngine,
        canResumeRememberedBrowser,
    );
    const resumeLocalEngineRef = useRef(resumeLocalEngine);
    useEffect(() => { resumeLocalEngineRef.current = resumeLocalEngine; }, [resumeLocalEngine]);
    useEffect(() => {
        if (!presence) return;
        let wasVisible = document.visibilityState === 'visible';
        let wasLongIdle = false;
        const recordInteraction = (event: Event) => {
            if (!event.isTrusted || document.visibilityState !== 'visible') return;
            const idle = presence.recordActivity();
            wasLongIdle ||= idle >= VISIBLE_ENGINE_IDLE_SECONDS;
            // Report interaction promptly after a quiet interval instead of waiting for a
            // heartbeat near the one-hour shutdown boundary. Continuous input is coalesced.
            if (idle >= BROWSER_PRESENCE_INTERVAL_MS / 1000) requestPresenceRef.current();
            if (!shouldResumeForBrowserInteraction(event.type, event.target instanceof Element ? event.target : null)) return;
            resumeLocalEngineRef.current(wasLongIdle);
            wasLongIdle = false;
        };
        const onVisibilityChange = () => {
            const visible = document.visibilityState === 'visible';
            if (visible && !wasVisible) {
                presence.recordActivity();
                wasLongIdle = false;
                resumeLocalEngineRef.current(true);
            }
            wasVisible = visible;
        };
        const onPageHide = () => { wasVisible = false; };
        for (const event of ['pointermove', 'click', 'keydown', 'input', 'wheel']) {
            document.addEventListener(event, recordInteraction, { passive: true });
        }
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onVisibilityChange);
        return () => {
            for (const event of ['pointermove', 'click', 'keydown', 'input', 'wheel']) {
                document.removeEventListener(event, recordInteraction);
            }
            document.removeEventListener('visibilitychange', onVisibilityChange);
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('pageshow', onVisibilityChange);
        };
    }, [presence]);
    useEffect(() => {
        if (!presence || snapshot.transport !== 'reachable'
            || snapshot.authorization !== 'authenticated') return;
        const controller = new AbortController();
        let sending = false;
        let queued = false;
        let unsupported = false;
        let retryProbe: number | undefined;
        let departed = false;
        let lastReport: { visible: boolean; playing: boolean } | undefined;
        // A hidden recording can still be playing, including while the browser buffers
        // the next range. Keep the engine available for that user activity as well.
        const hasActiveMedia = () => Array.from(document.querySelectorAll<HTMLMediaElement>('audio, video'))
            .some(media => !media.paused && !media.ended);
        const needsEngine = () => !departed && (document.visibilityState === 'visible' || hasActiveMedia());
        const sendPresence = async () => {
            if (unsupported || departed || controller.signal.aborted) return;
            const visible = document.visibilityState === 'visible';
            const playing = hasActiveMedia();
            // A hidden, idle tab reports the transition once. Without continuing heartbeats,
            // the engine can also expire a tab whose close or hide notification was lost.
            if (!visible && !playing && lastReport?.visible === false && lastReport.playing === false) return;
            if (sending) {
                queued = true;
                return;
            }
            const token = localEngineSessionCredentials.current()?.session_token;
            if (!token) return;
            sending = true;
            lastReport = { visible, playing };
            try {
                const response = await localEngineClient.session('/api/session/presence', token, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(presence.report(visible, playing)),
                    signal: controller.signal, timeoutMs: 5000, cache: 'no-store', keepalive: !visible,
                });
                // Older installed engines do not support idle shutdown. Their sessions remain usable.
                if (response.ok) presenceProbeAtRef.current = -Infinity;
                if (response.status === 404 || response.status === 405) unsupported = true;
                else if (response.status === 401 && !controller.signal.aborted) {
                    await coordinator.renewSession().catch(() => undefined);
                } else if (response.status === 503 && retryProbe === undefined) {
                    // Admission has closed while the engine is exiting. Check again after shutdown.
                    retryProbe = window.setTimeout(() => {
                        retryProbe = undefined;
                        if (!controller.signal.aborted && needsEngine()) void coordinator.probe().catch(() => undefined);
                    }, 1500);
                }
            } catch {
                // A previously authenticated tab may have been hidden until the engine stopped.
                // Re-probe once to display the ordinary execution/reconnection path. A successful probe
                // reports presence again, so a report that keeps failing must not probe back to back.
                if (!controller.signal.aborted && needsEngine()
                    && performance.now() - presenceProbeAtRef.current >= BROWSER_PRESENCE_INTERVAL_MS) {
                    presenceProbeAtRef.current = performance.now();
                    void coordinator.probe().catch(() => undefined);
                }
            } finally {
                sending = false;
                if (queued) {
                    queued = false;
                    void sendPresence();
                }
            }
        };
        // Closing a page cannot wait for a previous request. The final report has a newer
        // sequence so an in-flight heartbeat that arrives late cannot revive this tab's lease.
        const onPageHide = () => {
            departed = true;
            if (unsupported) return;
            const token = localEngineSessionCredentials.current()?.session_token;
            if (!token) return;
            void localEngineClient.session('/api/session/presence', token, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(presence.report(false, false)),
                timeoutMs: 5000, cache: 'no-store', keepalive: true,
            }).catch(() => undefined);
        };
        const onPageShow = () => {
            departed = false;
            void sendPresence();
        };
        const requestPresence = () => { void sendPresence(); };
        requestPresenceRef.current = requestPresence;
        void sendPresence();
        const timer = window.setInterval(sendPresence, BROWSER_PRESENCE_INTERVAL_MS);
        window.addEventListener('focus', sendPresence);
        document.addEventListener('visibilitychange', sendPresence);
        for (const event of ['play', 'pause', 'ended', 'emptied']) document.addEventListener(event, sendPresence, true);
        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);
        return () => {
            if (requestPresenceRef.current === requestPresence) requestPresenceRef.current = () => undefined;
            controller.abort();
            window.clearInterval(timer);
            window.clearTimeout(retryProbe);
            window.removeEventListener('focus', sendPresence);
            document.removeEventListener('visibilitychange', sendPresence);
            for (const event of ['play', 'pause', 'ended', 'emptied']) document.removeEventListener(event, sendPresence, true);
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('pageshow', onPageShow);
        };
    }, [coordinator, presence, snapshot.authorization, snapshot.engineVersion, snapshot.transport]);
    const retryInstallerLookup = useCallback(() => retryInstallerLookupRef.current(), []);
    const value = useMemo(() => ({
        snapshot,
        rememberedBrowser,
        launchState,
        launchLocalEngine,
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
        launchState,
        launchLocalEngine,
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
