import type { MeetingRecord } from './meetingRepository';
import { getDisplayTopics } from './meetingGeneration';

export type MeetingArchiveKind = 'decision' | 'action' | 'meeting';
export type MeetingArchiveFilter = 'decisions' | 'actions' | 'meetings' | 'all';

export interface MeetingArchiveItem {
    id: string;
    kind: MeetingArchiveKind;
    meetingId: string;
    meetingTitle: string;
    meetingDate: string;
    meetingTimestamp: number | null;
    text: string;
    topics: string[];
    searchableText: string;
    /** The meeting date in the forms people type: 9월 12일, 2026.09.12, 2026-09-12. */
    dateText: string;
}

export interface MeetingArchiveQuery {
    query: string;
    filter: MeetingArchiveFilter;
    periodDays: number | null;
    now?: number;
}

const normalizeSearchText = (value: string): string => (
    value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()
);

const resolveMeetingDate = (meeting: MeetingRecord) => {
    for (const raw of [meeting.date, meeting.createdAt]) {
        if (!raw) continue;
        const dateTime = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T'));
        const timestamp = Number.isNaN(dateTime) ? Date.parse(raw) : dateTime;
        if (!Number.isNaN(timestamp)) return { value: raw, timestamp };
    }
    return { value: meeting.date || meeting.createdAt || '', timestamp: null };
};

/** When the meeting took place; the sidebar and the search results sort by it. 0 when unknown. */
export const meetingTimestamp = (meeting: MeetingRecord): number => resolveMeetingDate(meeting).timestamp ?? 0;

const meetingDateSearchText = (timestamp: number | null): string => {
    if (timestamp === null) return '';
    const date = new Date(timestamp);
    const [year, month, day] = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
    const pad = (part: number) => String(part).padStart(2, '0');
    return normalizeSearchText([
        `${year}년 ${month}월 ${day}일`, `${year}년 ${pad(month)}월 ${pad(day)}일`, `${year}년${month}월${day}일`,
        `${pad(year % 100)}.${pad(month)}.${pad(day)}`,
        `${year}.${pad(month)}.${pad(day)}`, `${year}.${month}.${day}`, `${year}. ${pad(month)}. ${pad(day)}.`,
        `${year}-${pad(month)}-${pad(day)}`, `${year}/${pad(month)}/${pad(day)}`,
    ].join(' | '));
};

// A number typed as a date starts there: 1월 must not find 11월.
const startsAtNumber = (text: string, query: string): boolean => {
    for (let index = text.indexOf(query); index >= 0; index = text.indexOf(query, index + 1)) {
        if (index === 0 || !/\d/.test(text[index - 1])) return true;
    }
    return false;
};

const matchesArchiveQuery = (item: MeetingArchiveItem, query: string): boolean => {
    if (!query) return true;
    if (/^\d/.test(query) && startsAtNumber(item.dateText, query)) return true;
    return /^\d{1,2}월/.test(query)
        ? startsAtNumber(item.searchableText, query)
        : item.searchableText.includes(query);
};

const commonMeetingSearchText = (meeting: MeetingRecord): string => normalizeSearchText([
    meeting.title,
    meeting.date,
    meeting.summary,
    meeting.meetingPurpose,
    meeting.participants,
    ...(meeting.topics ?? []),
    ...(meeting.topicSections ?? []).flatMap(section => [
        section.topic,
        section.summary,
        ...(section.evidence ?? []),
    ]),
].filter(Boolean).join(' '));

export const buildMeetingArchiveItems = (meetings: MeetingRecord[]): MeetingArchiveItem[] => {
    return meetings.flatMap(meeting => {
        const date = resolveMeetingDate(meeting);
        const commonSearchText = commonMeetingSearchText(meeting);
        const itemContextSearchText = normalizeSearchText([
            meeting.title,
            meeting.date,
            meeting.participants,
        ].filter(Boolean).join(' '));
        const topics = getDisplayTopics(meeting.topics, meeting.topicSections).slice(0, 4);
        const base = {
            meetingId: meeting.id,
            meetingTitle: meeting.title || '제목 없는 회의',
            meetingDate: date.value,
            meetingTimestamp: date.timestamp,
            dateText: meetingDateSearchText(date.timestamp),
            topics,
        };
        const meetingItem: MeetingArchiveItem = {
            ...base,
            id: `meeting:${meeting.id}`,
            kind: 'meeting',
            text: meeting.summary?.trim() || meeting.meetingPurpose?.trim() || '',
            searchableText: commonSearchText,
        };
        const decisionItems = (meeting.decisions ?? []).filter(Boolean).map((decision, index): MeetingArchiveItem => ({
            ...base,
            id: `decision:${meeting.id}:${index}`,
            kind: 'decision',
            text: decision,
            searchableText: normalizeSearchText(`${decision} ${itemContextSearchText}`),
        }));
        const actionItems = (meeting.actions ?? []).filter(Boolean).map((action, index): MeetingArchiveItem => ({
            ...base,
            id: `action:${meeting.id}:${index}`,
            kind: 'action',
            text: action,
            searchableText: normalizeSearchText(`${action} ${itemContextSearchText}`),
        }));
        return [meetingItem, ...decisionItems, ...actionItems];
    }).sort((a, b) => {
        return (b.meetingTimestamp ?? 0) - (a.meetingTimestamp ?? 0);
    })
};

export const filterMeetingArchiveItems = (
    items: MeetingArchiveItem[],
    { query, filter, periodDays, now = Date.now() }: MeetingArchiveQuery,
): MeetingArchiveItem[] => {
    const normalizedQuery = normalizeSearchText(query);
    const cutoff = periodDays === null ? null : now - periodDays * 86_400_000;
    return items.filter(item => {
        if (filter === 'decisions' && item.kind !== 'decision') return false;
        if (filter === 'actions' && item.kind !== 'action') return false;
        if (filter === 'meetings' && item.kind !== 'meeting') return false;
        if (!matchesArchiveQuery(item, normalizedQuery)) return false;
        if (cutoff !== null && (item.meetingTimestamp === null || item.meetingTimestamp < cutoff)) return false;
        return true;
    });
};

export const countMeetingArchiveKinds = (items: MeetingArchiveItem[]) => ({
    meetings: items.filter(item => item.kind === 'meeting').length,
    decisions: items.filter(item => item.kind === 'decision').length,
    actions: items.filter(item => item.kind === 'action').length,
});
