import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalEngineConnectionSnapshot, LocalEngineProbePayload } from './localEngineConnection';

export const LOCAL_ENGINE_LAUNCH_URI = 'lmo-meeting://start';
export type LocalEngineLaunchState = 'idle' | 'launching' | 'unconfirmed';

// An external-protocol request does not report whether Windows has a registered handler.
// Keep the current document open; only the normal engine probe can confirm that it started.
export const requestLocalEngineLaunch = (document: Document): void => {
    const link = document.createElement('a');
    link.href = LOCAL_ENGINE_LAUNCH_URI;
    link.hidden = true;
    document.body.append(link);
    try {
        link.click();
    } finally {
        link.remove();
    }
};

export const shouldAttemptInitialEngineLaunch = (snapshot: LocalEngineConnectionSnapshot): boolean =>
    snapshot.transport === 'unreachable' && !snapshot.blockedBy && !snapshot.engineVersion;

export const shouldAttemptResumedEngineLaunch = (snapshot: LocalEngineConnectionSnapshot): boolean =>
    snapshot.transport === 'unreachable' && !snapshot.blockedBy && !snapshot.updateRequired
    && snapshot.authorization !== 'revoked';

const LAUNCH_WAIT_MS = 15_000;
const RETRY_MS = 1000;
interface LaunchAttempt { timeout?: number; retry?: number }

// This lives at the connection provider, so opening Settings or returning to the writer
// never starts another automatic launch. Manual launches call the link synchronously.
export const useLocalEngineLaunch = (
    enabled: boolean,
    rememberedBrowser: boolean,
    snapshot: LocalEngineConnectionSnapshot,
    probe: (options?: { userInitiated?: boolean }) => Promise<LocalEngineProbePayload | null>,
    canResumeRememberedBrowser: () => boolean,
) => {
    const [launchState, setLaunchState] = useState<LocalEngineLaunchState>('idle');
    const initialAttempt = useRef(enabled && rememberedBrowser);
    const attempt = useRef<LaunchAttempt | null>(null);
    const previouslyConnected = useRef(false);
    const resumeAttempted = useRef(false);
    const resumePending = useRef(false);
    const askingForAccess = useRef(false);
    useEffect(() => { askingForAccess.current = snapshot.blockedBy === 'permission-pending'; }, [snapshot.blockedBy]);
    const clearAttempt = useCallback(() => {
        const current = attempt.current;
        if (!current) return;
        window.clearTimeout(current.timeout);
        window.clearTimeout(current.retry);
        attempt.current = null;
    }, []);
    const start = useCallback((manual: boolean) => {
        if (!enabled || attempt.current) return;
        initialAttempt.current = false;
        resumePending.current = false;
        resumeAttempted.current = true;
        const current: LaunchAttempt = {};
        attempt.current = current;
        setLaunchState('launching');
        const finish = (state: LocalEngineLaunchState) => {
            if (attempt.current !== current) return;
            clearAttempt();
            setLaunchState(state);
        };
        try {
            requestLocalEngineLaunch(document);
        } catch {
            finish('unconfirmed');
            return;
        }
        // A manual press may also ask for the browser's local-app permission once. Polls after
        // that can never reopen a dismissed permission prompt.
        const poll = async (first: boolean) => {
            try {
                if (await probe({ userInitiated: manual && first })) {
                    finish('idle');
                    return;
                }
            } catch {
                // A stopped engine, a cancelled protocol dialog, or a blocked browser can all fail.
            }
            if (attempt.current === current) current.retry = window.setTimeout(() => void poll(false), RETRY_MS);
        };
        // The browser's own question has no time limit, so the wait for the engine does not run out under it.
        const expire = () => {
            if (askingForAccess.current) current.timeout = window.setTimeout(expire, RETRY_MS);
            else finish('unconfirmed');
        };
        current.timeout = window.setTimeout(expire, LAUNCH_WAIT_MS);
        void poll(true);
    }, [clearAttempt, enabled, probe]);
    const launchLocalEngine = useCallback(() => start(true), [start]);

    // Returning to a previously connected document may need the engine again, but a timer or
    // repeated input must never reopen a native prompt after one unsuccessful automatic launch.
    const resumeLocalEngine = useCallback((checkReachable: boolean) => {
        if (!enabled || !previouslyConnected.current || resumeAttempted.current || resumePending.current
            || attempt.current || document.visibilityState !== 'visible' || !canResumeRememberedBrowser()
            || snapshot.authorization === 'revoked' || snapshot.updateRequired || snapshot.blockedBy) return;
        if (shouldAttemptResumedEngineLaunch(snapshot)) {
            start(false);
        } else if (snapshot.transport === 'checking') {
            resumePending.current = true;
        } else if (snapshot.transport === 'reachable' && checkReachable) {
            resumePending.current = true;
            void probe().catch(() => undefined);
        }
    }, [canResumeRememberedBrowser, enabled, probe, snapshot, start]);

    useEffect(() => {
        const tryInitialLaunch = () => {
            if (!initialAttempt.current || snapshot.transport === 'checking') return;
            if (!rememberedBrowser || !canResumeRememberedBrowser() || !shouldAttemptInitialEngineLaunch(snapshot)) {
                initialAttempt.current = false;
                return;
            }
            // Tabs opened in the background do not open a native program before the user visits them.
            if (document.visibilityState !== 'visible') return;
            initialAttempt.current = false;
            start(false);
        };
        tryInitialLaunch();
        document.addEventListener('visibilitychange', tryInitialLaunch);
        return () => document.removeEventListener('visibilitychange', tryInitialLaunch);
    }, [canResumeRememberedBrowser, rememberedBrowser, snapshot, start]);
    useEffect(() => {
        if (snapshot.transport === 'reachable' && snapshot.authorization === 'authenticated') {
            previouslyConnected.current = true;
            resumeAttempted.current = false;
        }
        if (!resumePending.current || snapshot.transport === 'checking') return;
        resumePending.current = false;
        if (document.visibilityState === 'visible' && canResumeRememberedBrowser()
            && shouldAttemptResumedEngineLaunch(snapshot)) start(false);
    }, [canResumeRememberedBrowser, snapshot, start]);
    useEffect(() => {
        const questionClosed = snapshot.transport === 'unreachable'
            && snapshot.blockedBy === 'permission-prompt' && Boolean(snapshot.promptClosed);
        if (questionClosed || snapshot.blockedBy === 'browser-permission' || snapshot.blockedBy === 'response-blocked') {
            if (attempt.current) {
                clearAttempt();
                setLaunchState('unconfirmed');
            }
            return;
        }
        if (snapshot.transport !== 'reachable' && snapshot.transport !== 'incompatible') return;
        clearAttempt();
        setLaunchState('idle');
    }, [clearAttempt, snapshot.blockedBy, snapshot.promptClosed, snapshot.transport]);
    useEffect(() => clearAttempt, [clearAttempt]);

    return { launchState, launchLocalEngine, resumeLocalEngine };
};
