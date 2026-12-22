import { createContext, useContext } from 'react';
export type SetupProgress = 'disconnected' | 'preparing' | 'models-missing' | 'ready';

export interface UpdateControls {
    available: boolean;
    openGuide: (purpose?: 'install' | 'update') => void;
    /** The installation or update guide is open. */
    guideOpen: boolean;
    /** An engine update was downloaded here and the installed version has not changed yet. */
    updateInstalling: boolean;
    /** A first-install download was handed to the browser; completion is unknown. */
    firstInstallDownloadRequested: boolean;
    /** The first-visit button: connects a running engine, otherwise downloads the installer. */
    startFirstInstall: () => void;
    /** That check is taking long enough to show, for example while the browser asks. */
    firstInstallChecking: boolean;
    /** The check has lasted so long that the browser's prompt was probably overlooked. */
    firstInstallWaiting: boolean;
    /** Something is there but did not connect, so nothing was downloaded; the next press downloads. */
    firstInstallHeld: 'prompt-closed' | 'unresponsive' | null;
    installerNotice?: string;
    reportSetup: (progress: SetupProgress) => void;
}

export const UpdateContext = createContext<UpdateControls>({
    available: false,
    openGuide: () => undefined,
    guideOpen: false,
    updateInstalling: false,
    firstInstallDownloadRequested: false,
    startFirstInstall: () => undefined,
    firstInstallChecking: false,
    firstInstallWaiting: false,
    firstInstallHeld: null,
    reportSetup: () => undefined,
});
export const useUpdateControls = (): UpdateControls => useContext(UpdateContext);
