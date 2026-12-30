import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Edit3, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import { Button, IconButton, TooltipIconButton } from './components/common';
import type { MeetingRecord, MeetingTopicSection } from './meetingRepository';
import type { ContextTemplate } from './meetingKnowledge';
import { organizeViewLabels, type OrganizeView } from './meetingGenerationAvailability';
import { normalizeTopicKey, type useOrganizeResults } from './useOrganizeResults';
import { MeetingActionList } from './MeetingActionList';
import { toParticipantCopy } from './meetingDetailText';
import { DetailHelpButton, InlineStateNote } from './MeetingDetailFeedback';
import { MeetingDecisionList } from './MeetingDecisionList';

const organizeViewChoices = (Object.keys(organizeViewLabels) as OrganizeView[]).map(value => ({
    value, label: organizeViewLabels[value],
}));

interface TopicNavigation {
    selectedTopicKey: string | null;
    setSelectedTopicKey: (key: string | null) => void;
    topicSectionRefs: RefObject<Record<string, HTMLElement | null>>;
    handleSelectTopic: (topic: string) => void;
    handleOpenTopicSection: (topic: string) => void;
}

interface SpeakerNavigation {
    selectedSpeakerSummaryKey: string;
    setSelectedSpeakerSummaryKey: (key: string) => void;
    collapsedSpeakerSummaryKeys: Record<string, boolean>;
    setCollapsedSpeakerSummaryKeys: Dispatch<SetStateAction<Record<string, boolean>>>;
}

interface OrganizeSettings {
    activeContextTemplate: ContextTemplate;
    contextTemplates: ContextTemplate[];
    shouldShowContextPreview: boolean;
    organizeSettingsOpen: boolean;
    onSettingsOpenChange: (open: boolean) => void;
    settingsDisabled: boolean;
    termEditingDisabled: boolean;
    canEditActiveContextTemplate: boolean;
    contextTemplateError: string;
    termCount: number;
    handleSelectContextTemplate: (id: string) => void;
    handleOpenNewContextTemplate: () => void;
    handleOpenEditContextTemplate: () => void;
    handleDeleteContextTemplate: () => void;
    onEditTerms: () => void;
}

interface OrganizePanelProps {
    meeting: MeetingRecord;
    detailLocked: boolean;
    organizeTab: OrganizeView;
    setOrganizeTab: (view: OrganizeView) => void;
    results: ReturnType<typeof useOrganizeResults>;
    summaryOutdated: boolean;
    topicSectionsOutdated: boolean;
    speakerContextOutdated: boolean;
    hasGeneratedSummary: boolean;
    hideEmptyNote: boolean;
    isFiltering: boolean;
    surfaceHidden?: boolean;
    renderSearchText: (value: string) => ReactNode;
    openSpeakerLabelEditor: () => void;
    settings: OrganizeSettings;
    topics: TopicNavigation;
    speakers: SpeakerNavigation;
    /** Only the whole summary has one, so it stands first: the buttons after it keep their place between views. */
    editButton: ReactNode;
    searchButton: ReactNode;
    actions: ReactNode;
    customTopicInput: ReactNode;
    status: ReactNode;
}

function TopicBody({ section, query, renderText }: {
    section: MeetingTopicSection;
    query: string;
    renderText: (text: string) => ReactNode;
}) {
    const evidence = section.evidence ?? [];
    return (
        <div className="topic-body">
            {section.summary && <p className="detail-result-copy">{renderText(section.summary)}</p>}
            {!!section.actions?.length && (
                <div>
                    <h5 className="detail-section-heading">할 일</h5>
                    <MeetingActionList actions={section.actions} query={query} renderText={renderText} />
                </div>
            )}
            {!!evidence.length && (
                <details className="topic-evidence" key={query} open={!!query && evidence.some(item => toParticipantCopy(item).toLowerCase().includes(query))}>
                    <summary><ChevronRight size={14} aria-hidden="true" />근거</summary>
                    {evidence.map((item, i) => <blockquote key={i}>{renderText(item)}</blockquote>)}
                </details>
            )}
        </div>
    );
}

export function MeetingOrganizePanel({
    meeting, detailLocked, organizeTab, setOrganizeTab, results, summaryOutdated, topicSectionsOutdated, speakerContextOutdated,
    hasGeneratedSummary, hideEmptyNote, isFiltering,
    surfaceHidden, renderSearchText, openSpeakerLabelEditor, settings, topics, speakers,
    editButton, searchButton, actions, customTopicInput, status,
}: OrganizePanelProps) {
    const {
        visibleTopics, sectionsByTopic, contentQuery, visibleTopicSections, visibleTopicSectionTopics, displayedTopicSections,
        visibleDecisions, decisionExcerpts, visibleActions, hasResultHighlights, hasNeedsCheckContent, visibleNeedsCheck,
        summaryMatches, hasCompletedEmptyTopicSections, hasCompletedEmptySpeakerContext, filteredSpeakerSummaries,
        getSpeakerSummaryChipLabel, visibleSpeakerSummaries,
    } = results;
    const { selectedTopicKey, setSelectedTopicKey, topicSectionRefs, handleSelectTopic, handleOpenTopicSection } = topics;
    const { selectedSpeakerSummaryKey, setSelectedSpeakerSummaryKey, collapsedSpeakerSummaryKeys, setCollapsedSpeakerSummaryKeys } = speakers;
    const {
        activeContextTemplate, shouldShowContextPreview, contextTemplates, organizeSettingsOpen, onSettingsOpenChange,
        canEditActiveContextTemplate, settingsDisabled, termEditingDisabled, contextTemplateError, termCount,
        handleSelectContextTemplate, handleOpenNewContextTemplate, handleOpenEditContextTemplate, handleDeleteContextTemplate, onEditTerms,
    } = settings;
    const renderText = (text: string) => renderSearchText(toParticipantCopy(text));
    const renderSummary = meeting.transcriptEditMeta?.summaryEdited ? renderSearchText : renderText;
    return (
        <section
            id="meeting-detail-panel-summary"
            role="tabpanel"
            aria-labelledby="meeting-detail-tab-summary"
            className="space-y-6"
        >
            <section className="detail-work-surface">
                <div className="detail-command-bar detail-command-bar-organize" inert={detailLocked || undefined}>
                    <div className="detail-result-toolbar">
                        <div className="detail-result-leading">
                            <h3 className="sr-only">{organizeViewLabels[organizeTab]}</h3>
                            <div className="detail-view-switch" role="group" aria-label="정리 보기">
                                {organizeViewChoices.map(({ value, label }) => (
                                    <Button key={value} variant="ghost"
                                        id={value === organizeTab ? 'organize-view-title' : undefined}
                                        aria-label={`정리 보기 · ${label}`} aria-pressed={value === organizeTab}
                                        onClick={() => setOrganizeTab(value)}>
                                        {value === 'summary' ? label : label.replace(/ 정리$/, '')}
                                    </Button>
                                ))}
                            </div>
                            {organizeTab === 'speakers' && (
                                <div className="detail-command-inline-tools">
                                    <DetailHelpButton
                                        title="AI가 참석자별로 정리한 초안입니다. 텍스트 비중은 대화록 글자 수 기준입니다."
                                        ariaLabel="참석자별 정리 도움말"
                                    />
                                    {(!!visibleSpeakerSummaries.length || hasCompletedEmptySpeakerContext) && (
                                        <IconButton
                                            icon={<Edit3 size={16} />}
                                            className="h-8 w-8"
                                            onClick={openSpeakerLabelEditor}
                                            aria-label="이름 변경"
                                            title="이름 변경"
                                        />
                                    )}
                                </div>
                            )}
                        </div>
                        <div className="detail-output-actions detail-result-actions detail-organize-output-actions">
                            {shouldShowContextPreview && (
                                <span className="detail-current-criterion" title={activeContextTemplate.name}>
                                    적용 기준 <strong>{activeContextTemplate.name}</strong>
                                </span>
                            )}
                            {editButton}
                            {searchButton}
                            <TooltipIconButton
                                id="context-template-menu-button"
                                aria-label="정리 설정"
                                icon={<SlidersHorizontal size={16} aria-hidden="true" />}
                                aria-expanded={organizeSettingsOpen}
                                aria-controls={organizeSettingsOpen ? 'organize-settings' : undefined}
                                tooltip={`정리 설정 · ${activeContextTemplate.name}`}
                                onClick={() => onSettingsOpenChange(!organizeSettingsOpen)}
                            />
                            {actions}
                        </div>
                    </div>
                    {organizeSettingsOpen && (
                        <div
                            id="organize-settings"
                            role="group"
                            aria-labelledby="context-template-menu-button"
                            className="detail-organize-settings"
                            onKeyDown={event => {
                                if (event.key !== 'Escape' || event.target instanceof HTMLSelectElement) return;
                                event.stopPropagation();
                                document.getElementById('context-template-menu-button')?.focus();
                                onSettingsOpenChange(false);
                            }}
                        >
                            <fieldset
                                aria-label="정리 기준과 주요 용어"
                                className="detail-organize-settings-controls"
                                disabled={settingsDisabled}
                            >
                                <label className="detail-inline-select">
                                    <span>정리 기준</span>
                                    <select
                                        value={activeContextTemplate.id}
                                        onChange={event => void handleSelectContextTemplate(event.target.value)}
                                        aria-label="이번 정리 기준 선택"
                                    >
                                        <option value="general">기본 정리</option>
                                        {contextTemplates.filter(template => template.id !== 'general').map(template => (
                                            <option key={template.id} value={template.id}>{template.name}</option>
                                        ))}
                                    </select>
                                </label>
                                <div className="detail-organize-settings-actions">
                                    <TooltipIconButton aria-label="기준 추가" tooltip="기준 추가" aria-haspopup="dialog" allowEscapeThrough
                                        icon={<Plus size={16} aria-hidden="true" />} onClick={handleOpenNewContextTemplate} />
                                    {canEditActiveContextTemplate && (
                                        <>
                                            <TooltipIconButton aria-label="기준 변경" tooltip="기준 변경" aria-haspopup="dialog" allowEscapeThrough
                                                icon={<Edit3 size={16} aria-hidden="true" />} onClick={handleOpenEditContextTemplate} />
                                            <TooltipIconButton aria-label="기준 삭제" tooltip="기준 삭제" aria-haspopup="dialog" allowEscapeThrough
                                                icon={<Trash2 size={16} aria-hidden="true" />} onClick={handleDeleteContextTemplate} />
                                        </>
                                    )}
                                    <Button
                                        variant="outline"
                                        className="detail-context-button"
                                        aria-haspopup="dialog"
                                        disabled={termEditingDisabled}
                                        onClick={() => {
                                            document.getElementById('context-template-menu-button')?.focus();
                                            onSettingsOpenChange(false);
                                            onEditTerms();
                                        }}
                                    >
                                        <Edit3 size={16} aria-hidden="true" />
                                        {termCount > 0 ? `주요 용어 편집 (${termCount}개)` : '주요 용어 편집'}
                                    </Button>
                                </div>
                            </fieldset>
                            {shouldShowContextPreview && (
                                <details className="detail-disclosure" aria-label="선택한 정리 기준 설명" key={`${meeting.id}-${activeContextTemplate.id}`}>
                                    <summary>정리 기준 설명</summary>
                                    <p className="mt-2 whitespace-pre-wrap">{activeContextTemplate.prompt || activeContextTemplate.purpose}</p>
                                    {!!activeContextTemplate.focus.length && (
                                        <div className="detail-context-tags" aria-label="정리 초점">
                                            {activeContextTemplate.focus.map(item => <span key={item}>{item}</span>)}
                                        </div>
                                    )}
                                </details>
                            )}
                        </div>
                    )}
                </div>
                {contextTemplateError && (
                    <div className="detail-context-inline-error" role="status">
                        {contextTemplateError}
                    </div>
                )}
                {/* Same reserved line as the report tab: starting, finishing or failing never moves the body. */}
                {status}
                {organizeTab === 'summary' && (
                    <div
                        id="organize-mode-panel-summary"
                        className="space-y-5"
                        data-summary-section="overview"
                    >
                        {summaryOutdated && hasGeneratedSummary && (
                            <InlineStateNote>
                                전체 요약 후 회의 내용이나 정리 기준이 바뀌었습니다.
                            </InlineStateNote>
                        )}
                        {hasGeneratedSummary ? (
                            summaryMatches ? (
                                <div className="detail-callout whitespace-pre-wrap">{renderSummary(meeting.summary)}</div>
                            ) : hasResultHighlights || hasNeedsCheckContent ? null : (
                                <InlineStateNote>검색과 일치하는 전체 요약이 없습니다.</InlineStateNote>
                            )
                        ) : hideEmptyNote ? null : (
                            // Same one-line note while 정리 runs, so the body keeps its height; the status line says what is happening.
                            <InlineStateNote>
                                전체 요약이 아직 없습니다.
                            </InlineStateNote>
                        )}
                        {hasResultHighlights && (
                            <div className="grid gap-6">
                                {!!visibleDecisions.length && (
                                    <div className="detail-subtle-card">
                                        <h3 className="mb-2 detail-section-heading">결정사항</h3>
                                        <MeetingDecisionList key={`${meeting.id}-${summaryOutdated}-${surfaceHidden}`}
                                            decisions={visibleDecisions} excerpts={decisionExcerpts}
                                            renderDecision={renderSummary} />
                                    </div>
                                )}
                                {!!visibleActions.length && (
                                    <div className="detail-subtle-card">
                                        <h3 className="mb-2 detail-section-heading">할 일</h3>
                                        <MeetingActionList actions={visibleActions} query={contentQuery} renderText={renderSummary} />
                                    </div>
                                )}
                                {!!visibleTopics.length && (
                                    <div className="summary-topic-row">
                                        <h3 className="detail-section-heading">주요 논의</h3>
                                        {topicSectionsOutdated && sectionsByTopic.size > 0 && (
                                            <InlineStateNote>주제별 정리 후 회의 내용이나 정리 기준이 바뀌었습니다.</InlineStateNote>
                                        )}
                                        <ul className="summary-topic-list">
                                            {visibleTopics.map(topic => {
                                                const key = normalizeTopicKey(topic);
                                                const sections = sectionsByTopic.get(key);
                                                const divider = topic.indexOf(': ');
                                                const preview = divider > 0 && divider <= 100 ? divider : 96;
                                                return (
                                                    <li key={JSON.stringify([meeting.id, key, contentQuery])}>
                                                        {sections?.some(s => s.summary || s.actions?.length || s.evidence?.length) ? (
                                                            <details className="summary-topic" open={isFiltering}>
                                                                <summary>
                                                                    <ChevronRight size={16} aria-hidden="true" />
                                                                    <span>{renderText(topic)}</span>
                                                                </summary>
                                                                {sections.map((section, i) => (
                                                                    <TopicBody key={i} section={section} query={contentQuery} renderText={renderText} />
                                                                ))}
                                                                <TooltipIconButton
                                                                    variant="ghost"
                                                                    aria-label="주제별 정리에서 열기" tooltip="주제별 정리에서 열기"
                                                                    icon={<ArrowUpRight size={16} aria-hidden="true" />}
                                                                    onClick={() => handleOpenTopicSection(topic)}
                                                                />
                                                            </details>
                                                        ) : topic.length > 120 ? (
                                                            <details className="summary-topic" open={isFiltering}>
                                                                <summary><ChevronRight size={16} aria-hidden="true" /><span>{renderText(topic.slice(0, preview))}…</span></summary>
                                                                <p className="topic-body detail-result-copy">{renderText(topic)}</p>
                                                            </details>
                                                        ) : <span className="summary-topic-text">{renderText(topic)}</span>}
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    </div>
                                )}
                            </div>
                        )}
                        {hasNeedsCheckContent && (
                            <div className="detail-subtle-card detail-needs-check">
                                <h3 className="mb-2 detail-section-heading">추가 확인</h3>
                                <ul className="detail-list">
                                    {visibleNeedsCheck.map((item, index) => <li key={`${item}-${index}`}>{renderSearchText(toParticipantCopy(item))}</li>)}
                                </ul>
                            </div>
                        )}
                    </div>
                )}

                {organizeTab === 'topics' && (
                    <div
                        id="organize-mode-panel-topics"
                        className="space-y-3"
                    >
                        {topicSectionsOutdated && (
                            <InlineStateNote>
                                주제별 정리 후 회의 내용이나 정리 기준이 바뀌었습니다.
                            </InlineStateNote>
                        )}
                        {visibleTopicSections.length ? (
                            <>
                                {(visibleTopicSectionTopics.length > 3 || selectedTopicKey !== null) && (
                                    <div className="flex flex-wrap gap-2">
                                        <button
                                            type="button"
                                            className={`topic-chip ${selectedTopicKey === null ? 'topic-chip-active' : ''}`}
                                            onClick={() => setSelectedTopicKey(null)}
                                            title="전체 주제 보기"
                                            aria-pressed={selectedTopicKey === null}
                                        >
                                            {renderSearchText('전체')}
                                        </button>
                                        {visibleTopicSectionTopics.map(topic => (
                                            <button
                                                key={topic}
                                                type="button"
                                                className={`topic-chip ${selectedTopicKey === normalizeTopicKey(topic) ? 'topic-chip-active' : ''}`}
                                                onClick={() => handleSelectTopic(topic)}
                                                title="해당 주제 위치로 이동"
                                                aria-pressed={selectedTopicKey === normalizeTopicKey(topic)}
                                            >
                                                {renderSearchText(topic)}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <div className="grid gap-3">
                                    {displayedTopicSections.map((section, index) => (
                                        <article
                                            key={`${section.topic}-${index}`}
                                            ref={node => {
                                                const key = normalizeTopicKey(section.topic ?? '');
                                                if (!key) return;
                                                // Keep the first section per key, but replace nodes detached by a tab switch.
                                                if (node && !topicSectionRefs.current[key]?.isConnected) {
                                                    topicSectionRefs.current[key] = node;
                                                }
                                            }}
                                            className={`detail-subtle-card ${selectedTopicKey === normalizeTopicKey(section.topic ?? '') ? 'topic-chip-active' : ''}`}
                                        >
                                            <h4 className="topic-section-heading detail-section-heading" tabIndex={-1}>{renderSearchText(toParticipantCopy(section.topic))}</h4>
                                            <TopicBody section={section} query={contentQuery} renderText={renderText} />
                                        </article>
                                    ))}
                                </div>
                            </>
                        ) : !hideEmptyNote || (isFiltering && !!meeting.topicSections?.length) ? (
                            <InlineStateNote>
                                {isFiltering
                                    ? '검색과 일치하는 주제별 정리가 없습니다.'
                                    : hasCompletedEmptyTopicSections
                                        ? '주제별 정리 내용이 없습니다. 대화록을 확인해 주세요.'
                                        : '주제별 정리가 아직 없습니다.'}
                            </InlineStateNote>
                        ) : null}
                        {customTopicInput}
                    </div>
                )}

                {organizeTab === 'speakers' && (
                    <div
                        id="organize-mode-panel-speakers"
                        className="space-y-3"
                    >
                        {speakerContextOutdated && (
                            <InlineStateNote>
                                참석자별 정리 후 회의 내용이나 정리 기준이 바뀌었습니다.
                            </InlineStateNote>
                        )}
                        {filteredSpeakerSummaries.length ? (
                            <>
                                {filteredSpeakerSummaries.length > 1 && (
                                    <div className="flex flex-wrap gap-2">
                                        <button
                                            type="button"
                                            className={`topic-chip ${selectedSpeakerSummaryKey === 'all' ? 'topic-chip-active' : ''}`}
                                            onClick={() => setSelectedSpeakerSummaryKey('all')}
                                            aria-pressed={selectedSpeakerSummaryKey === 'all'}
                                        >
                                            {renderSearchText('전체')}
                                        </button>
                                        {filteredSpeakerSummaries.map(item => {
                                            const chipLabel = getSpeakerSummaryChipLabel(item);
                                            return (
                                            <button
                                                key={item.key}
                                                type="button"
                                                className={`topic-chip ${selectedSpeakerSummaryKey === item.key ? 'topic-chip-active' : ''}`}
                                                onClick={() => setSelectedSpeakerSummaryKey(item.key)}
                                                aria-pressed={selectedSpeakerSummaryKey === item.key}
                                                aria-label={chipLabel}
                                            >
                                                {renderSearchText(chipLabel)}
                                            </button>
                                        );
                                        })}
                                    </div>
                                )}
                                <div className="grid gap-3">
                                    {visibleSpeakerSummaries.map(item => (
                                        <article key={item.key} className="detail-subtle-card">
                                            <button
                                                type="button"
                                                className="speaker-summary-toggle"
                                                onClick={() => setCollapsedSpeakerSummaryKeys(current => ({
                                                    ...current,
                                                    [item.key]: !current[item.key],
                                                }))}
                                                aria-expanded={!collapsedSpeakerSummaryKeys[item.key]}
                                            >
                                                <div className="min-w-0">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <h4 className="detail-section-heading">{renderSearchText(item.name)}</h4>
                                                        {item.role && (
                                                            <span className="speaker-summary-role">
                                                                {renderSearchText(item.role)}
                                                            </span>
                                                        )}
                                                    </div>
                                                    {item.contributionLabel && (
                                                        <div
                                                            className="speaker-summary-contribution"
                                                            title="대화록 글자 수 기준입니다. 발언 시간이나 중요도 비율은 아닙니다."
                                                        >
                                                            {renderSearchText(item.contributionLabel)}
                                                        </div>
                                                    )}
                                                </div>
                                                <span className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true">
                                                    {collapsedSpeakerSummaryKeys[item.key] ? <ChevronRight size={18} /> : <ChevronDown size={18} />}
                                                </span>
                                            </button>
                                            {!collapsedSpeakerSummaryKeys[item.key] && (
                                                <>
                                                    <p className="mt-2 detail-result-copy">{renderSearchText(item.summary)}</p>
                                                    {!!item.keyPoints.length && (
                                                        <div className="mt-3">
                                                            <div className="mb-2 detail-section-heading">핵심 발언</div>
                                                            <ul className="detail-list">
                                                                {item.keyPoints.map((point, pointIndex) => <li key={`${point}-${pointIndex}`}>{renderSearchText(point)}</li>)}
                                                            </ul>
                                                        </div>
                                                    )}
                                                </>
                                            )}
                                        </article>
                                    ))}
                                </div>
                            </>
                        ) : !hideEmptyNote || (isFiltering && !!(meeting.speakerContextSummaries?.length || meeting.participantSummaries?.length)) ? (
                            <InlineStateNote>
                                {isFiltering
                                    ? '검색과 일치하는 참석자별 정리가 없습니다.'
                                    : hasCompletedEmptySpeakerContext
                                        ? '참석자별 정리 내용이 없습니다. 참석자 구분을 확인해 주세요.'
                                        : '참석자별 정리가 아직 없습니다.'}
                            </InlineStateNote>
                        ) : null}
                    </div>
                )}
            </section>

        </section>
    );
}
