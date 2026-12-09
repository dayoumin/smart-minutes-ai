import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CalendarDays, CheckCircle2, FileText, ListChecks, RotateCw, Search } from 'lucide-react';
import { getAllMeetings, MeetingRecord } from './meetingRepository';
import { MeetingBackupControls } from './MeetingBackupControls';
import type { MeetingBackupActions } from './meetingBackup';
import {
    buildMeetingArchiveItems,
    countMeetingArchiveKinds,
    filterMeetingArchiveItems,
    MeetingArchiveFilter,
    MeetingArchiveItem,
} from './meetingArchiveModel';

interface MeetingArchiveProps {
    active: boolean;
    onOpenMeeting: (meetingId: string) => void;
    onOpenRecovery?: () => void;
    readMeetings?: typeof getAllMeetings;
    backupActions?: MeetingBackupActions;
}

const PAGE_SIZE = 50;

const filterOptions: Array<{ value: MeetingArchiveFilter; label: string }> = [
    { value: 'decisions', label: '결정' },
    { value: 'actions', label: '할 일' },
    { value: 'meetings', label: '회의록' },
    { value: 'all', label: '전체' },
];

const formatArchiveDate = (value: string): string => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value || '날짜 미정';
    return new Intl.DateTimeFormat('ko-KR', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
    }).format(date);
};

const kindLabel: Record<MeetingArchiveItem['kind'], string> = {
    decision: '결정',
    action: '할 일',
    meeting: '회의록',
};

const kindIcon = (kind: MeetingArchiveItem['kind']) => {
    if (kind === 'decision') return <CheckCircle2 size={15} aria-hidden="true" />;
    if (kind === 'action') return <ListChecks size={15} aria-hidden="true" />;
    return <FileText size={15} aria-hidden="true" />;
};

const highlightText = (text: string, query: string): React.ReactNode => {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) return text;
    const escaped = normalizedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
    return parts.map((part, index) => part.toLocaleLowerCase() === normalizedQuery.toLocaleLowerCase()
        ? <mark key={`${part}-${index}`} className="archive-search-highlight">{part}</mark>
        : part);
};

export const MeetingArchive: React.FC<MeetingArchiveProps> = ({ active, onOpenMeeting, onOpenRecovery, readMeetings = getAllMeetings, backupActions }) => {
    const [meetings, setMeetings] = useState<MeetingRecord[]>([]);
    const [loaded, setLoaded] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [query, setQuery] = useState('');
    const [filter, setFilter] = useState<MeetingArchiveFilter>('meetings');
    const [periodDays, setPeriodDays] = useState<number | null>(null);
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
    const headingRef = useRef<HTMLHeadingElement>(null);
    const resultListRef = useRef<HTMLOListElement>(null);
    const loadId = useRef(0);
    const cancelLoad = useCallback(() => { ++loadId.current; }, []);

    const loadMeetings = useCallback(async () => {
        const id = ++loadId.current;
        setLoaded(false);
        setLoadError(null);
        try {
            const records = await readMeetings();
            if (loadId.current === id) setMeetings(records);
        } catch {
            if (loadId.current === id) setLoadError('저장된 회의 기록을 불러오지 못했습니다.');
        } finally {
            if (loadId.current === id) setLoaded(true);
        }
    }, [readMeetings]);

    useEffect(() => {
        if (!active) return undefined;
        headingRef.current?.focus();
        void loadMeetings();
        const handleMeetingsUpdated = () => void loadMeetings();
        window.addEventListener('meetings:updated', handleMeetingsUpdated);
        return () => {
            cancelLoad();
            window.removeEventListener('meetings:updated', handleMeetingsUpdated);
        };
    }, [active, cancelLoad, loadMeetings]);

    const archiveItems = useMemo(() => buildMeetingArchiveItems(meetings), [meetings]);
    const counts = useMemo(() => countMeetingArchiveKinds(archiveItems), [archiveItems]);
    const visibleItems = useMemo(() => filterMeetingArchiveItems(archiveItems, {
        query,
        filter,
        periodDays,
    }), [archiveItems, filter, periodDays, query]);
    const visibleLabel = filterOptions.find(option => option.value === filter)?.label ?? '기록';
    const hasNarrowedResults = Boolean(query.trim()) || periodDays !== null;

    return (
        <section className="meeting-archive" aria-labelledby="meeting-archive-title" data-settings-focus-scope>
            <header className="meeting-archive-header">
                <div>
                    <h1 id="meeting-archive-title" className="page-title" ref={headingRef} tabIndex={-1} data-settings-focus-fallback>기록 찾기</h1>
                    <p>회의록, 결정과 할 일을 검색하고 날짜순으로 확인합니다.</p>
                </div>
                <dl className="meeting-archive-counts" aria-label="저장된 기록 요약">
                    <div><dt>회의</dt><dd>{counts.meetings}</dd></div>
                    <div><dt>결정</dt><dd>{counts.decisions}</dd></div>
                    <div><dt>할 일</dt><dd>{counts.actions}</dd></div>
                </dl>
            </header>

            <MeetingBackupControls actions={backupActions} />

            <div className="meeting-archive-controls">
                <div className="meeting-archive-search-field">
                    <Search size={18} aria-hidden="true" />
                    <label className="sr-only" htmlFor="meeting-archive-search">선택한 종류의 기록 검색</label>
                    <input
                        id="meeting-archive-search"
                        type="search"
                        value={query}
                        placeholder="제목, 기록 내용, 참석자 검색"
                        onChange={event => { setQuery(event.target.value); setVisibleCount(PAGE_SIZE); }}
                    />
                </div>
                <label className="meeting-archive-period-field">
                    <CalendarDays size={16} aria-hidden="true" />
                    <span className="sr-only">기간</span>
                    <select
                        value={periodDays ?? ''}
                        onChange={event => { setPeriodDays(event.target.value ? Number(event.target.value) : null); setVisibleCount(PAGE_SIZE); }}
                    >
                        <option value="">전체 기간</option>
                        <option value="30">최근 30일</option>
                        <option value="180">최근 6개월</option>
                        <option value="365">최근 1년</option>
                    </select>
                </label>
                <div className="meeting-archive-filter-list" role="group" aria-label="기록 종류">
                    {filterOptions.map(option => (
                        <button
                            key={option.value}
                            type="button"
                            className={filter === option.value ? 'meeting-archive-filter-active' : ''}
                            aria-pressed={filter === option.value}
                            onClick={() => { setFilter(option.value); setVisibleCount(PAGE_SIZE); }}
                        >
                            {option.label}
                        </button>
                    ))}
                </div>
            </div>

            <div className="meeting-archive-result-heading" aria-live="polite">
                <h2>{visibleLabel}</h2>
                <span>{visibleItems.length}건</span>
            </div>

            {!loaded ? (
                <div className="empty-state" aria-busy="true">기록을 불러오고 있습니다.</div>
            ) : loadError ? (
                <div className="empty-state meeting-archive-error" role="alert">
                    <p>{loadError}</p>
                    <button type="button" className="btn btn-outline" onClick={() => void loadMeetings()}>
                        <RotateCw size={15} aria-hidden="true" /> 다시 확인
                    </button>
                </div>
            ) : visibleItems.length === 0 ? (
                <div className="empty-state meeting-archive-empty">
                    <strong>{hasNarrowedResults ? '검색 결과가 없습니다.' : filter === 'meetings' ? '저장된 회의록이 없습니다.' : `${visibleLabel} 기록이 없습니다.`}</strong>
                    {hasNarrowedResults && <p>검색어나 기간을 바꿔 보세요.</p>}
                    {!hasNarrowedResults && filter !== 'meetings' && <p>회의 상세에서 기록 정리를 만들면 이곳에 모아 볼 수 있습니다.</p>}
                    {!hasNarrowedResults && !meetings.length && onOpenRecovery && (
                        <button type="button" className="btn btn-outline" onClick={onOpenRecovery}>PC에서 회의록 복구</button>
                    )}
                </div>
            ) : (
                <>
                <ol ref={resultListRef} className="meeting-archive-timeline" aria-label={`${visibleLabel} 검색 결과`}>
                    {visibleItems.slice(0, visibleCount).map(item => (
                        <li key={item.id} className={`meeting-archive-item meeting-archive-item-${item.kind}`}>
                            <span className="meeting-archive-marker" aria-hidden="true" />
                            <button type="button" onClick={() => onOpenMeeting(item.meetingId)}>
                                <span className="meeting-archive-item-meta">
                                    <span className={`meeting-archive-kind meeting-archive-kind-${item.kind}`}>
                                        {kindIcon(item.kind)} {kindLabel[item.kind]}
                                    </span>
                                    <time dateTime={item.meetingDate}>{formatArchiveDate(item.meetingDate)}</time>
                                </span>
                                <strong>{highlightText(item.text, query)}</strong>
                                <span className="meeting-archive-source">
                                    {highlightText(item.meetingTitle, query)}
                                    <ArrowRight size={14} aria-hidden="true" />
                                </span>
                                {item.topics.length > 0 && (
                                    <span className="meeting-archive-topics" aria-label="회의 주제">
                                        {item.topics.map(topic => <span key={topic}>{highlightText(topic, query)}</span>)}
                                    </span>
                                )}
                            </button>
                        </li>
                    ))}
                </ol>
                {visibleCount < visibleItems.length && (
                    <button type="button" className="btn btn-outline" onClick={event => {
                        if (event.detail === 0 || visibleCount + PAGE_SIZE >= visibleItems.length) {
                            window.requestAnimationFrame(() => {
                                resultListRef.current?.children[visibleCount]?.querySelector('button')?.focus();
                            });
                        }
                        setVisibleCount(visibleCount + PAGE_SIZE);
                    }}>
                        검색 결과 더 보기
                    </button>
                )}
                </>
            )}
        </section>
    );
};
