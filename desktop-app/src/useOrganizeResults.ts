import React, { useMemo } from 'react';
import type { MeetingRecord, MeetingSegment } from './meetingRepository';
import type { DecisionExcerpt } from './MeetingDecisionList';
import { getDisplayTopics, type GenerationState } from './meetingGeneration';
import { decisionQuote, escapeRegExp, toParticipantCopy } from './meetingDetailText';

export const normalizeTopicKey = (value: string) => value.trim().toLowerCase();

export function shortAcceptedAction(action: string) {
    const accepted = /^(.{1,50}) 수락 · “(.+)\s*부탁드(?:리겠습니다|립니다)[.!。]?”$/.exec(action);
    if (!accepted) return '';
    const request = accepted[2].trim().replace(/^(?:혹시\s+)?(?:그러면\s+)?(?:나중에\s+)?/, '')
        .replace(/(공유|전달|제출|발송|회신|검토)[을를]$/, '$1');
    return accepted[1] + ' · ' + request;
}

// Only condense explicit assignments. A speaker label alone doesn't imply ownership.
export function actionParts(action: string) {
    const accepted = shortAcceptedAction(action);
    const split = accepted.indexOf(' · ');
    if (split > 0) return { owner: accepted.slice(0, split), task: accepted.slice(split + 3), due: '' };
    const request = /^([가-힣]{2,4}?)\s*(?:씨|님|팀장님|과장님)(?:은|는|께서는|,)?\s+([월화수목금토일]요일까지)\s+([^.!?。]+?)\s*주세요[.!。]?$/.exec(action);
    if (request) {
        const task = request[3].replace(/[을를]\s+(\S+)해$/, ' $1');
        return { owner: request[1], due: request[2], task: task === request[3] ? request[3] + ' 주세요' : task };
    }
    const short = /^([가-힣]{2,4})\s*(?:·|:)\s+([월화수목금토일]요일까지)\s+([^:?!。.\n]+)$/.exec(action);
    if (short && !/^(담당자?|기한|일정|요청|내용|과제|업무|확인|진행|할일|담당팀)$/.test(short[1])
        && !/(?:까지|[가-힣]{2,4}[이가은는]\s|씨|님)/.test(short[3])
        && /(?:작성|정리|검토|취합|제출|전달|준비|공유|확인)(?:하기)?$/.test(short[3])) {
        return { owner: short[1], due: short[2], task: short[3] };
    }
    return null;
}

function actionSearchText(action: string) {
    const row = actionParts(action);
    return row ? [action, row.task, shortAcceptedAction(action)] : [action];
}

interface SpeakerContributionStats {
    turnCount: number;
    charCount: number;
    sharePercent: number;
}

const isGuidanceNeedsCheckItem = (message: string): boolean => (
    message.includes('정리는 회의 기록에서 별도로 실행')
    || message.includes('필요한 정리를 선택해서 실행')
);

interface OrganizeResultsInput {
    selectedMeeting: MeetingRecord | null;
    contentQuery: string;
    hasGeneratedSummary: boolean;
    summaryOutdated: boolean;
    selectedTopicKey: string | null;
    selectedSpeakerSummaryKey: string;
    effectiveStoredDisplaySegments: MeetingSegment[];
    displaySegments: MeetingSegment[];
    defaultSpeakerName: (speaker: string, fallback?: string) => string;
    resolveSpeakerName: (speaker: string, fallback?: string) => string;
    showDecisions: boolean;
    topicGenerationStatus: GenerationState;
    speakerGenerationStatus: GenerationState;
}

export function useOrganizeResults({
    selectedMeeting, contentQuery, hasGeneratedSummary, summaryOutdated, selectedTopicKey, selectedSpeakerSummaryKey,
    effectiveStoredDisplaySegments, displaySegments, defaultSpeakerName, resolveSpeakerName,
    showDecisions, topicGenerationStatus, speakerGenerationStatus,
}: OrganizeResultsInput) {
    const summaryMatches = hasGeneratedSummary
        && (!contentQuery || Boolean(selectedMeeting?.summary.toLowerCase().includes(contentQuery)));
    const allTopics = useMemo(
        () => getDisplayTopics(selectedMeeting?.topics, selectedMeeting?.topicSections),
        [selectedMeeting],
    );
    const topicSectionKeySet = useMemo(
        () => new Set((selectedMeeting?.topicSections ?? []).map(section => normalizeTopicKey(section.topic ?? '')).filter(Boolean)),
        [selectedMeeting?.topicSections],
    );
    const visibleTopicSections = useMemo(
        () => selectedMeeting?.topicSections?.filter(section => !contentQuery || [
            section.topic,
            section.summary,
            ...(section.evidence ?? []),
            ...(section.actions ?? []).flatMap(actionSearchText),
        ].some(value => typeof value === 'string' && toParticipantCopy(value).toLowerCase().includes(contentQuery))) ?? [],
        [contentQuery, selectedMeeting],
    );
    const visibleTopicSectionTopics = useMemo(
        () => visibleTopicSections
            .map(section => section.topic ?? '')
            .filter(topic => Boolean(normalizeTopicKey(topic))),
        [visibleTopicSections],
    );
    const sectionsByTopic = useMemo(() => {
        const groups = new Map<string, typeof visibleTopicSections>();
        for (const section of visibleTopicSections) {
            const key = normalizeTopicKey(section.topic ?? '');
            const group = groups.get(key);
            if (group) group.push(section);
            else groups.set(key, [section]);
        }
        return groups;
    }, [visibleTopicSections]);
    const visibleTopics = allTopics.filter(topic => !contentQuery || topic.toLowerCase().includes(contentQuery)
        || sectionsByTopic.has(normalizeTopicKey(topic)));
    const displayedTopicSections = useMemo(
        () => selectedTopicKey
            ? visibleTopicSections.filter(section => normalizeTopicKey(section.topic ?? '') === selectedTopicKey)
            : visibleTopicSections,
        [selectedTopicKey, visibleTopicSections],
    );
    const replaceSpeakerLabelsInText = React.useCallback((text: string) => {
        const labels = selectedMeeting?.speakerLabels;
        if (!labels) return text;

        return Object.entries(labels)
            .filter(([, label]) => Boolean(label?.trim()))
            .sort(([left], [right]) => right.length - left.length)
            .reduce((currentText, [speaker, label]) => currentText.replaceAll(speaker, label.trim()), text);
    }, [selectedMeeting?.speakerLabels]);
    const speakerContributionLookup = useMemo(() => {
        const statsBySpeaker = new Map<string, Omit<SpeakerContributionStats, 'sharePercent'>>();
        const aliasToSpeakers = new Map<string, Set<string>>();
        let totalChars = 0;

        const addAlias = (alias: string | undefined, speakerKey: string) => {
            const normalizedAlias = String(alias || '').trim();
            if (!normalizedAlias) return;

            const speakers = aliasToSpeakers.get(normalizedAlias) ?? new Set<string>();
            speakers.add(speakerKey);
            aliasToSpeakers.set(normalizedAlias, speakers);
        };

        for (const segment of effectiveStoredDisplaySegments) {
            const text = String(segment.text || '').trim();
            if (!text) continue;

            const charCount = text.length;
            const speaker = String(segment.speaker || '').trim();
            const displaySpeaker = String(segment.displaySpeaker || '').trim();
            const defaultName = defaultSpeakerName(speaker, displaySpeaker);
            const resolvedSpeaker = resolveSpeakerName(speaker, displaySpeaker);
            const speakerKey = speaker || displaySpeaker || resolvedSpeaker;
            if (!speakerKey) continue;
            const aliases = new Set<string | undefined>([
                speaker,
                displaySpeaker,
                defaultName,
                resolvedSpeaker,
                selectedMeeting?.speakerLabels?.[speaker],
                selectedMeeting?.speakerLabels?.[displaySpeaker],
            ]);

            totalChars += charCount;
            const current = statsBySpeaker.get(speakerKey) ?? { turnCount: 0, charCount: 0 };
            statsBySpeaker.set(speakerKey, {
                turnCount: current.turnCount + 1,
                charCount: current.charCount + charCount,
            });
            aliases.forEach(alias => addAlias(alias, speakerKey));
        }

        const statsWithShare = new Map<string, SpeakerContributionStats>();
        statsBySpeaker.forEach((stats, speakerKey) => {
            statsWithShare.set(speakerKey, {
                ...stats,
                sharePercent: totalChars > 0 ? Math.round((stats.charCount / totalChars) * 100) : 0,
            });
        });
        const uniqueAliasToSpeaker = new Map<string, string>();
        aliasToSpeakers.forEach((speakers, alias) => {
            if (speakers.size === 1) {
                const [speakerKey] = Array.from(speakers);
                uniqueAliasToSpeaker.set(alias, speakerKey);
            }
        });

        return { statsBySpeaker: statsWithShare, uniqueAliasToSpeaker };
    }, [defaultSpeakerName, effectiveStoredDisplaySegments, resolveSpeakerName, selectedMeeting?.speakerLabels]);
    const findSpeakerContribution = React.useCallback((aliases: Array<string | undefined>) => {
        for (const alias of aliases) {
            const normalizedAlias = String(alias || '').trim();
            if (!normalizedAlias) continue;
            const directStats = speakerContributionLookup.statsBySpeaker.get(normalizedAlias);
            if (directStats) return directStats;
            const speakerKey = speakerContributionLookup.uniqueAliasToSpeaker.get(normalizedAlias);
            const stats = speakerKey ? speakerContributionLookup.statsBySpeaker.get(speakerKey) : undefined;
            if (stats) return stats;
        }
        return undefined;
    }, [speakerContributionLookup]);
    const formatSpeakerContribution = React.useCallback((stats?: SpeakerContributionStats) => {
        if (!stats || stats.turnCount <= 0) return '';
        const shareLabel = stats.sharePercent <= 0 && stats.charCount > 0 ? '<1%' : `${stats.sharePercent}%`;
        return `발언 ${stats.turnCount}회 · 텍스트 비중 ${shareLabel}`;
    }, []);
    const speakerSummariesForDisplay = useMemo(() => {
        if (selectedMeeting?.speakerContextSummaries?.length) {
            return selectedMeeting.speakerContextSummaries.map((item, index) => {
                const resolvedName = resolveSpeakerName(item.speaker, item.display_name);
                const contribution = findSpeakerContribution([
                    item.speaker,
                    item.display_name,
                    resolvedName,
                    selectedMeeting.speakerLabels?.[item.speaker],
                    item.display_name ? selectedMeeting.speakerLabels?.[item.display_name] : undefined,
                ]);
                return {
                    key: `${item.speaker}-${item.display_name ?? ''}`,
                    name: toParticipantCopy(resolvedName),
                    role: toParticipantCopy(item.role_in_meeting ?? ''),
                    summary: toParticipantCopy(item.summary),
                    keyPoints: (item.key_points ?? []).map(toParticipantCopy),
                    actions: (item.actions ?? []).map(toParticipantCopy),
                    needsCheck: (item.needs_check ?? []).map(toParticipantCopy),
                    sourceSpeaker: item.speaker,
                    contribution,
                    contributionLabel: formatSpeakerContribution(contribution),
                    originalIndex: index,
                };
            }).sort((left, right) => (
                (right.contribution?.charCount ?? 0) - (left.contribution?.charCount ?? 0)
                || left.originalIndex - right.originalIndex
            ));
        }

        return selectedMeeting?.participantSummaries?.map((item, index) => {
            const contribution = findSpeakerContribution([item.participant]);
            const participantName = defaultSpeakerName(item.participant);
            return {
                key: `${item.participant}`,
                name: toParticipantCopy(participantName),
                role: '',
                summary: toParticipantCopy(item.summary),
                keyPoints: (item.key_points ?? []).map(toParticipantCopy),
                actions: (item.actions ?? []).map(toParticipantCopy),
                needsCheck: [],
                sourceSpeaker: item.participant,
                contribution,
                contributionLabel: formatSpeakerContribution(contribution),
                originalIndex: index,
            };
        }).sort((left, right) => (
            (right.contribution?.charCount ?? 0) - (left.contribution?.charCount ?? 0)
            || left.originalIndex - right.originalIndex
        )) ?? [];
    }, [defaultSpeakerName, findSpeakerContribution, formatSpeakerContribution, resolveSpeakerName, selectedMeeting]);
    const filteredSpeakerSummaries = useMemo(
        () => speakerSummariesForDisplay.filter(item => !contentQuery || [
            item.name,
            item.role,
            item.contributionLabel,
            item.summary,
            ...item.keyPoints,
            ...item.needsCheck,
        ].join(' ').toLowerCase().includes(contentQuery)),
        [contentQuery, speakerSummariesForDisplay],
    );
    const speakerSummaryNameCounts = useMemo(() => {
        const counts = new Map<string, number>();
        filteredSpeakerSummaries.forEach(item => {
            counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
        });
        return counts;
    }, [filteredSpeakerSummaries]);
    const getSpeakerSummaryChipLabel = React.useCallback((item: typeof filteredSpeakerSummaries[number]) => (
        (speakerSummaryNameCounts.get(item.name) ?? 0) > 1 && item.sourceSpeaker && item.sourceSpeaker !== item.name
            ? `${item.name} (${item.sourceSpeaker})`
            : item.name
    ), [speakerSummaryNameCounts]);
    const displayActions = useMemo(
        () => selectedMeeting?.transcriptEditMeta?.summaryEdited ? selectedMeeting.actions ?? []
            : selectedMeeting?.actions?.map(action => replaceSpeakerLabelsInText(action).trim()) ?? [],
        [replaceSpeakerLabelsInText, selectedMeeting],
    );
    const visibleDecisions = useMemo(
        () => selectedMeeting?.decisions?.filter(item => !contentQuery || item.toLowerCase().includes(contentQuery)) ?? [],
        [contentQuery, selectedMeeting?.decisions],
    );
    const visibleActions = useMemo(
        () => displayActions.filter(action => !contentQuery || actionSearchText(action)
            .some(value => value.toLowerCase().includes(contentQuery) || toParticipantCopy(value).toLowerCase().includes(contentQuery))),
        [contentQuery, displayActions],
    );
    const visibleSpeakerSummaries = useMemo(
        () => filteredSpeakerSummaries.filter(item => selectedSpeakerSummaryKey === 'all' || item.key === selectedSpeakerSummaryKey),
        [filteredSpeakerSummaries, selectedSpeakerSummaryKey],
    );
    const decisionExcerpts = useMemo(() => {
        const excerpts = new Map<string, DecisionExcerpt>();
        if (!showDecisions || summaryOutdated) return excerpts;
        const displayedTranscript = displaySegments.map(segment => ({
            source: segment.text, text: toParticipantCopy(segment.text), time: segment.start, speaker: segment.displaySpeaker,
        }));
        for (const decision of new Set(visibleDecisions)) {
            const phrase = toParticipantCopy(decision).trim();
            if (!phrase) continue;
            const wordCharacter = '[\\p{L}\\p{M}\\p{N}]';
            const matchPhrase = new RegExp(`(?<!${wordCharacter})${escapeRegExp(phrase)}(?!${wordCharacter})`, 'gu');
            let matchedSegment = false;
            for (const segment of displayedTranscript) {
                const matches = [...segment.text.matchAll(matchPhrase)];
                if (!matches.length) continue;
                if (matchedSegment) {
                    excerpts.delete(decision);
                    break;
                }
                matchedSegment = true;
                for (const match of matches) {
                    const quote = decisionQuote(segment.source, match.index, match[0]);
                    if (!quote) continue;
                    excerpts.set(decision, { ...quote, time: segment.time, speaker: segment.speaker });
                    break;
                }
            }
        }
        return excerpts;
    }, [showDecisions, displaySegments, summaryOutdated, visibleDecisions]);
    const hasCompletedEmptyTopicSections = topicGenerationStatus === 'completed' && !visibleTopicSections.length && Boolean(selectedMeeting?.topicSections);
    const hasCompletedEmptySpeakerContext = speakerGenerationStatus === 'completed' && !visibleSpeakerSummaries.length && Boolean(selectedMeeting?.speakerContextSummaries);
    const hasResultHighlights = Boolean(visibleTopics.length || visibleDecisions.length || visibleActions.length);
    const visibleNeedsCheck = useMemo(
        () => (selectedMeeting?.needsCheck ?? []).filter(item => (
            !isGuidanceNeedsCheckItem(item)
            && (!contentQuery || item.toLowerCase().includes(contentQuery))
        )),
        [contentQuery, selectedMeeting?.needsCheck],
    );
    const hasNeedsCheckContent = Boolean(visibleNeedsCheck.length);
    return {
        summaryMatches, visibleTopics, topicSectionKeySet, sectionsByTopic, contentQuery, visibleTopicSections, visibleTopicSectionTopics, displayedTopicSections,
        visibleDecisions, visibleActions, decisionExcerpts, visibleNeedsCheck, hasNeedsCheckContent, hasResultHighlights,
        filteredSpeakerSummaries, visibleSpeakerSummaries, getSpeakerSummaryChipLabel, hasCompletedEmptySpeakerContext,
        hasCompletedEmptyTopicSections,
    };
}
