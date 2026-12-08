import { createContext, useContext } from 'react';
import type { SpeechModelDownload } from './modelDownload';
import type { WriterStatusAction, WriterStatusRow } from './writerStatusRow';

export type SetupSummaryModel = 'installed' | 'missing' | 'needs-settings';

/** The new-meeting status row as the writer currently sees it, so the first-install guide can follow it. */
export interface SetupProgress {
    row: WriterStatusRow;
    speechDownload?: SpeechModelDownload;
    speechInstalled?: boolean;
    summaryModel?: SetupSummaryModel;
    runAction: (action: WriterStatusAction) => void;
}

export interface UpdateControls {
    available: boolean;
    openGuide: (purpose?: 'install' | 'update', options?: { confirmInstallation?: boolean }) => void;
    /** The installation or update guide is open (it reports setup completion itself). */
    guideOpen: boolean;
    setupGuideOpen: boolean;
    /** An engine update was downloaded here and the installed version has not changed yet. */
    updateInstalling: boolean;
    reportSetup: (progress: SetupProgress | null) => void;
}

export const UpdateContext = createContext<UpdateControls>({
    available: false,
    openGuide: () => undefined,
    guideOpen: false,
    setupGuideOpen: false,
    updateInstalling: false,
    reportSetup: () => undefined,
});
export const useUpdateControls = (): UpdateControls => useContext(UpdateContext);
