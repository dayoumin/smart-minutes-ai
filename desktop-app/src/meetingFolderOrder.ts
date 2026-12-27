import type { MeetingFolder } from './meetingRepository';

/** Pinned folders first, then the user's own order: the sidebar and the move menu list folders the same way. */
export const sortMeetingFolders = (folders: MeetingFolder[]): MeetingFolder[] => (
    folders.slice().sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        const aOrder = a.sortOrder;
        const bOrder = b.sortOrder;
        if (aOrder !== undefined && bOrder !== undefined && aOrder !== bOrder) return aOrder - bOrder;
        if (aOrder !== undefined && bOrder === undefined) return -1;
        if (aOrder === undefined && bOrder !== undefined) return 1;
        return a.name.localeCompare(b.name, 'ko');
    })
);
