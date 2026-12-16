import { createContext, useContext } from 'react';
export type SetupProgress = 'disconnected' | 'preparing' | 'models-missing' | 'ready';

export interface UpdateControls {
    available: boolean;
    openGuide: (purpose?: 'install' | 'update') => void;
    /** The installation or update guide is open. */
    guideOpen: boolean;
    /** An engine update was downloaded here and the installed version has not changed yet. */
    updateInstalling: boolean;
    reportSetup: (progress: SetupProgress) => void;
}

export const UpdateContext = createContext<UpdateControls>({
    available: false,
    openGuide: () => undefined,
    guideOpen: false,
    updateInstalling: false,
    reportSetup: () => undefined,
});
export const useUpdateControls = (): UpdateControls => useContext(UpdateContext);
