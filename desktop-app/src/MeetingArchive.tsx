import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, CheckSquare, ChevronDown, FileText, RotateCcw, RotateCw, Search, X } from 'lucide-react';
import { getAllMeetingFolders, getAllMeetings, MEETING_LIBRARY_READ_RECOVERED, type MeetingFolder, type MeetingRecord } from './meetingRepository';
import { sortMeetingFolders } from './meetingFolderOrder';
import { SidebarRecordMoveMenu } from './SidebarRecordMoveMenu';
import { Button, SelectionActions, TooltipIconButton } from './components/common';
import { useMeetingSelection } from './useMeetingSelection';
import {
    buildMeetingArchiveItems,
    filterMeetingArchiveItems,
    MeetingArchiveItem,
} from './meetingArchiveModel';

interface MeetingArchiveProps {
    onClose: () => void;
    beforeDelete?: (ids: string[]) => boolean | Promise<boolean>;
    onOpenMeeting: (meetingId: string) => void;
    onMeetingsDeleted?: (ids: string[]) => void;
    readMeetings?: typeof getAllMeetings;
    readFolders?: typeof getAllMeetingFolders;
}

const PAGE_SIZE = 50;

const archiveDateFormatter = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' });
const formatArchiveDate = (item: MeetingArchiveItem): string => item.meetingTimestamp === null
    ? item.meetingDate || '날짜 미정' : archiveDateFormatter.format(item.meetingTimestamp);

const highlightText = (text: string, query: string): React.ReactNode => {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) return text;
    const escaped = normalizedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
    return parts.map((part, index) => part.toLocaleLowerCase() === normalizedQuery.toLocaleLowerCase()
        ? <mark key={`${part}-${index}`} className="archive-search-highlight">{part}</mark>
        : part);
};

export const MeetingArchive: React.FC<MeetingArchiveProps> = ({ onClose, onOpenMeeting, onMeetingsDeleted, beforeDelete, readMeetings = getAllMeetings, readFolders = getAllMeetingFolders }) => {
    const dialogRef = useRef<HTMLElement>(null);
    const selectRef = useRef<HTMLButtonElement>(null);
    const [selectionMode, setSelecting] = useState(false);
    const [selectedIds, setSelectedIds] = useState(new Set<string>());
    const { busy, deleting, deleteSelected, moveSelected, feedback, progress, clearMessage } = useMeetingSelection(onMeetingsDeleted, setSelectedIds);
    const selecting = selectionMode || busy;
    const clearSelection = () => {
        setSelectedIds(new Set());
        clearMessage();
    };
    const [meetings, setMeetings] = useState<MeetingRecord[]>([]);
    const [folders, setFolders] = useState<MeetingFolder[]>([]);
    const selectAllRef = useRef<HTMLInputElement>(null);
    const [loaded, setLoaded] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [query, setQuery] = useState('');
    const [periodDays, setPeriodDays] = useState<number | null>(null);
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
    const searchRef = useRef<HTMLInputElement>(null);
    const resultListRef = useRef<HTMLOListElement>(null);
    const pendingFocus = useRef<'select' | 'first' | 'all' | null>(null);
    React.useLayoutEffect(() => {
        if (pendingFocus.current === 'select') selectRef.current?.focus();
        if (pendingFocus.current === 'first') resultListRef.current?.querySelector('input')?.focus();
        // After a move the pressed button is disabled; the list is read again before 모두 선택 takes over.
        if (pendingFocus.current === 'all' && selecting) {
            if (busy || !loaded) return;
            const active = document.activeElement;
            if (!active || active === document.body || active === dialogRef.current) selectAllRef.current?.focus();
        }
        pendingFocus.current = null;
    }, [busy, loaded, selecting]);
    const loadId = useRef(0);
    const cancelLoad = useCallback(() => { ++loadId.current; }, []);

    const loadMeetings = useCallback(async (recovering = false) => {
        const id = ++loadId.current;
        setLoaded(false);
        setLoadError(null);
        try {
            // Without the folder list the meetings can still be searched; only 폴더 이동 has nowhere to go.
            const [records, savedFolders] = await Promise.all([readMeetings(), readFolders().catch(() => [])]);
            if (loadId.current === id) {
                setFolders(sortMeetingFolders(savedFolders));
                setMeetings(records);
                if (recovering) window.dispatchEvent(new Event(MEETING_LIBRARY_READ_RECOVERED));
                setSelectedIds(current => new Set(records.filter(record => current.has(record.id)).map(record => record.id)));
                if (!records.length) {
                    setSelecting(false);
                    setQuery('');
                    setPeriodDays(null);
                    setVisibleCount(PAGE_SIZE);
                }
            }
        } catch {
            if (loadId.current === id) setLoadError('저장된 회의 기록을 불러오지 못했습니다.');
        } finally {
            if (loadId.current === id) setLoaded(true);
        }
    }, [readFolders, readMeetings]);

    useEffect(() => {
        void loadMeetings(true);
        const handleMeetingsUpdated = () => void loadMeetings();
        window.addEventListener('meetings:updated', handleMeetingsUpdated);
        return () => {
            cancelLoad();
            window.removeEventListener('meetings:updated', handleMeetingsUpdated);
        };
    }, [cancelLoad, loadMeetings]);

    React.useLayoutEffect(() => {
        const opener = document.querySelector<HTMLElement>('.sidebar-archive-button, .sidebar-rail-expand');
        searchRef.current?.focus();
        return () => { window.requestAnimationFrame(() => {
            if (document.activeElement !== document.body) return;
            // Deleting the last meeting also takes away the entry that opened this dialog.
            (opener?.isConnected ? opener : document.querySelector<HTMLElement>('.sidebar-create-button'))?.focus();
        }); };
    }, []);

    const handleKeys = (event: React.KeyboardEvent) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (busy) return;
            if (selecting) {
                clearSelection();
                pendingFocus.current = 'select';
                setSelecting(false);
            } else onClose();
        }
        if (event.key === 'Tab') {
            const controls = dialogRef.current?.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled');
            if (!controls?.length) return;
            const first = controls[0], last = controls[controls.length - 1];
            if (event.target === (event.shiftKey ? first : last)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        }
    };

    const archiveItems = useMemo(() => buildMeetingArchiveItems(meetings), [meetings]);
    const matches = useMemo(() => filterMeetingArchiveItems(archiveItems, {
        query, filter: 'all',
        periodDays,
    }), [archiveItems, periodDays, query]);
    const visibleItems = useMemo(() => {
        const unique = new Map<string, MeetingArchiveItem>();
        for (const item of matches) {
            if (!unique.has(item.meetingId)) unique.set(item.meetingId, item);
        }
        return [...unique.values()];
    }, [matches]);
    const matchedIds = useMemo(() => new Set(visibleItems.map(item => item.meetingId)), [visibleItems]);
    const targets = selecting ? meetings.filter(record => matchedIds.has(record.id) && selectedIds.has(record.id)) : [];
    const allChecked = targets.length > 0 && targets.length === matchedIds.size;
    const hasNarrowedResults = Boolean(query.trim()) || periodDays !== null;

    return (
        <div className="archive-backdrop" onClick={event => {
            if (event.target === event.currentTarget && !busy) onClose();
        }}>
        <section className="meeting-archive" ref={dialogRef} role="dialog" aria-modal="true"
            aria-label="회의록 검색" tabIndex={-1} onKeyDown={handleKeys}>
            <header className="meeting-archive-header">
                <div className="meeting-archive-controls">
                    <label className="meeting-archive-search-field">
                        <Search size={18} aria-hidden="true" />
                        <input ref={searchRef} type="search" aria-label="회의록 검색" placeholder="회의록 검색"
                            disabled={busy} value={query}
                            onChange={event => { resultListRef.current?.parentElement?.scrollTo(0, 0); clearSelection(); setQuery(event.target.value); setVisibleCount(PAGE_SIZE); }}
                            onKeyDown={event => {
                                if (event.nativeEvent.isComposing || selecting || !loaded || loadError) return;
                                if (event.key === 'ArrowDown') resultListRef.current?.querySelector('button')?.focus();
                                if (event.key === 'Enter' && visibleItems.length) onOpenMeeting(visibleItems[0].meetingId);
                            }} />
                    </label>
                    <label className="meeting-archive-period-field">
                        <CalendarDays size={16} aria-hidden="true" />
                        <span className="sr-only">기간</span>
                        <select
                            disabled={busy}
                            value={periodDays ?? ''}
                            onChange={event => { resultListRef.current?.parentElement?.scrollTo(0, 0); clearSelection(); setPeriodDays(event.target.value ? Number(event.target.value) : null); setVisibleCount(PAGE_SIZE); }}
                        >
                            <option value="">전체 기간</option>
                            <option value="30">최근 30일</option>
                            <option value="180">최근 180일</option>
                        </select>
                    </label>
                    <TooltipIconButton variant="ghost" icon={<X size={17} />} aria-label="회의록 검색 닫기"
                        tooltip="닫기" allowEscapeThrough disabled={busy} onClick={onClose} />
                </div>
            </header>
            {feedback}
            {meetings.length > 0 && !loadError && (
                    <div className="meeting-archive-toolbar">
                        {selecting ? (
                            <div className="meeting-archive-selection">
                                <label className="meeting-cleanup-row-head">
                                    <input className="meeting-cleanup-checkbox" type="checkbox" checked={allChecked}
                                        ref={el => { selectAllRef.current = el; if (el) el.indeterminate = targets.length > 0 && !allChecked; }}
                                        disabled={busy || !loaded || !matchedIds.size}
                                        onChange={() => { clearMessage(); setSelectedIds(allChecked ? new Set() : new Set(matchedIds)); }} />
                                    모두 선택
                                </label>
                                <span role="status" className="text-sm text-muted-foreground tabular-nums">
                                    {busy ? progress : `${matchedIds.size}개 중 ${targets.length}개 선택`}
                                </span>
                            </div>
                        ) : <span className="text-xs text-muted-foreground" aria-live="polite">{matchedIds.size}건</span>}
                        {selecting ? <div className="flex items-center gap-2">
                            <SidebarRecordMoveMenu variant="toolbar" recordId="selection" folders={folders}
                                canLeaveFolder={targets.some(record => record.folderId)}
                                disabled={busy || !loaded || targets.length === 0}
                                onClose={() => undefined}
                                onMove={async folderId => {
                                    pendingFocus.current = 'all';
                                    await moveSelected(targets, folders.find(folder => folder.id === folderId) ?? null);
                                }} />
                            <SelectionActions target="회의록" hasSelection={targets.length > 0}
                                busy={!loaded || busy} deleting={deleting} onDelete={async () => {
                                    if (!beforeDelete || await beforeDelete(targets.map(record => record.id))) await deleteSelected(targets);
                                }}
                                onCancel={() => {
                                    clearSelection();
                                    pendingFocus.current = 'select';
                                    setSelecting(false);
                                }} />
                            </div> :
                            <Button ref={selectRef} variant="ghost" className="text-foreground px-3" disabled={!loaded || !matchedIds.size} onClick={event => {
                                clearSelection();
                                if (event.detail === 0) pendingFocus.current = 'first';
                                setSelecting(true);
                            }}>
                                <CheckSquare size={16} aria-hidden="true" />선택
                            </Button>
                        }
                    </div>
            )}
            <div className="archive-results custom-scrollbar">
            {!loaded ? (
                <div className="empty-state" aria-busy="true">기록을 불러오고 있습니다.</div>
            ) : loadError ? (
                <div className="empty-state meeting-archive-error" role="alert">
                    <p>{loadError}</p>
                    <Button variant="outline" onClick={() => void loadMeetings(true)}>
                        <RotateCw size={15} aria-hidden="true" /> 다시 확인
                    </Button>
                </div>
            ) : visibleItems.length === 0 ? (
                <div className="empty-state meeting-archive-empty">
                    {meetings.length === 0 ? (
                        <>
                            <FileText size={28} aria-hidden="true" />
                            <strong>저장된 회의록이 없습니다.</strong>
                        </>
                    ) : hasNarrowedResults ? (
                        <>
                            <strong>검색 결과가 없습니다.</strong>
                            <Button variant="outline" onClick={() => {
                                clearSelection();
                                setQuery('');
                                setPeriodDays(null);
                                setVisibleCount(PAGE_SIZE);
                                searchRef.current?.focus();
                            }}><RotateCcw size={15} aria-hidden="true" />검색 초기화</Button>
                        </>
                    ) : <strong>검색 결과가 없습니다.</strong>}
                </div>
            ) : (
                <>
                <ol ref={resultListRef} className="meeting-archive-timeline" aria-label="회의록 검색 결과">
                    {visibleItems.slice(0, visibleCount).map(item => {
                        const preview = item.topics.find(topic => query.trim() && topic.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
                            && !item.text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) ?? item.text;
                        const Row = selecting ? 'label' : 'button';
                        return (
                            <li key={item.id} className={`meeting-archive-item meeting-archive-item-${item.kind}`}>
                                <Row {...(selecting ? {} : { type: 'button' as const, onClick: () => onOpenMeeting(item.meetingId) })}>
                                    <span className="min-w-0 flex-1">
                                        <strong>{highlightText(item.meetingTitle, query)}</strong>
                                        {preview && preview !== item.meetingTitle && (
                                            <span className="meeting-archive-preview">{highlightText(preview, query)}</span>
                                        )}
                                    </span>
                                    <time dateTime={item.meetingTimestamp === null ? undefined : new Date(item.meetingTimestamp).toISOString()}>{formatArchiveDate(item)}</time>
                                    {selecting ? <input type="checkbox" className="meeting-cleanup-checkbox" disabled={busy}
                                        checked={selectedIds.has(item.meetingId)} onChange={event => {
                                            clearMessage();
                                            const next = new Set(selectedIds);
                                            if (event.target.checked) next.add(item.meetingId);
                                            else next.delete(item.meetingId);
                                            setSelectedIds(next);
                                        }} /> : null}
                                </Row>
                            </li>
                        );
                    })}
                </ol>
                {visibleCount < visibleItems.length && (
                    <Button variant="outline" onClick={event => {
                        if (event.detail === 0 || visibleCount + PAGE_SIZE >= visibleItems.length) {
                            window.requestAnimationFrame(() => {
                                resultListRef.current?.children[visibleCount]?.querySelector<HTMLElement>('button, input')?.focus();
                            });
                        }
                        setVisibleCount(visibleCount + PAGE_SIZE);
                    }}>
                        <ChevronDown size={15} aria-hidden="true" />검색 결과 더 보기
                    </Button>
                )}
                </>
            )}
            </div>
        </section>
        </div>
    );
};
