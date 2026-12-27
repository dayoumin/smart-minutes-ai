import { createContext, useContext } from 'react';
import type {
    LocalEngineConnectionSnapshot, LocalEngineProbePayload, LocalEngineTransportState,
} from './localEngineConnection';
import type { LocalEngineInstallCheck, LocalEnginePairingState } from './localEngineConnectionCoordinator';
import type { LocalEnginePairingStart } from './localEngineSession';
import type { LocalEngineRelease } from './localEngineRelease';
import type { LocalEngineLaunchState } from './useLocalEngineLaunch';

export interface LocalEngineConnectionContextValue {
    snapshot: LocalEngineConnectionSnapshot;
    rememberedBrowser?: boolean;
    launchState?: LocalEngineLaunchState;
    /** Request the fixed Windows launch protocol; the subsequent probe confirms whether it opened. */
    launchLocalEngine?: () => void;
    latestRelease: LocalEngineRelease | null;
    /** The installer's address could not be loaded. */
    installerLookupFailed: boolean;
    retryInstallerLookup: () => void;
    beginTransportCheck: () => number;
    reportTransport: (checkId: number, transport: LocalEngineTransportState) => void;
    pairingState: LocalEnginePairingState;
    /** userInitiated: the user pressed a check button, so the browser may ask for access now. */
    probeLocalEngine: (options?: { userInitiated?: boolean }) => Promise<LocalEngineProbePayload | null>;
    /** The installer was requested here: connect, and let the browser ask, as soon as the engine runs. */
    connectAfterInstall: () => void;
    /** Connects when the engine already runs; the answer tells whether the installer is needed. */
    checkBeforeInstall: () => Promise<LocalEngineInstallCheck>;
    startPairing: () => Promise<LocalEnginePairingStart | null>;
    completePairing: (pairingId: string, code: string) => Promise<boolean>;
    resetPairing: (reason?: string) => void;
    renewSession: () => Promise<boolean>;
    revokeSession: () => Promise<boolean>;
}

export const LocalEngineConnectionContext = createContext<LocalEngineConnectionContextValue | null>(null);

export const useLocalEngineConnection = (): LocalEngineConnectionContextValue => {
    const context = useContext(LocalEngineConnectionContext);
    if (!context) {
        throw new Error('useLocalEngineConnection must be used within LocalEngineConnectionProvider');
    }
    return context;
};
