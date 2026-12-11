export const defaultParticipantLabel = (value: string): string => {
    const label = String(value || '').trim();
    const speakerNumber = label.match(/^SPEAKER[_\s-]?(\d+)$/i);
    if (speakerNumber) return `참석자${String(Number(speakerNumber[1]) + 1).padStart(2, '0')}`;
    const legacyKoreanNumber = label.match(/^화자(\d+)$/);
    if (legacyKoreanNumber) {
        const [, digits] = legacyKoreanNumber;
        const parsed = Number(digits);
        const participantNumber = digits.length >= 2 ? parsed + 1 : Math.max(1, parsed);
        return `참석자${String(participantNumber).padStart(2, '0')}`;
    }
    return label || '참석자';
};

const participantCopyRules = [
    [/발화자 구분/g, '참석자 구분'], [/화자 분리/g, '참석자 구분'], [/화자 구분/g, '참석자 구분'],
    [/화자별/g, '참석자별'], [/화자 라벨/g, '자동 참석자 라벨'], [/발화자/g, '참석자'], [/발언자/g, '참석자'],
    [/화자\d+/g, defaultParticipantLabel], [/회의 기록에서/g, '기록 정리에서'],
] as const;

type ParticipantCopyEdit = { start: number; previousLength: number; nextLength: number };

const normalizeParticipantCopy = (value: string, edits?: ParticipantCopyEdit[]): string =>
    participantCopyRules.reduce((text, [pattern, replacement]) => {
        let shift = 0;
        return text.replace(pattern, (matched: string, offset: number) => {
            const next = typeof replacement === 'string' ? replacement : replacement(matched);
            if (edits && next !== matched) {
                edits.push({ start: offset + shift, previousLength: matched.length, nextLength: next.length });
                shift += next.length - matched.length;
            }
            return next;
        });
    }, value);

export const toParticipantCopy = (value: string): string => normalizeParticipantCopy(value);

export const decisionQuote = (source: string, index: number, match: string) => {
    const edits: ParticipantCopyEdit[] = [];
    normalizeParticipantCopy(source, edits);
    let start = index;
    let end = index + match.length;
    // Map the displayed match back through the replacements. Keep surrounding transcript text verbatim.
    for (const edit of edits.reverse()) {
        const mappedEnd = edit.start + edit.nextLength;
        const difference = edit.previousLength - edit.nextLength;
        if (start >= mappedEnd) start += difference;
        else if (start > edit.start) start = edit.start;
        if (end >= mappedEnd) end += difference;
        else if (end > edit.start) end = edit.start + edit.previousLength;
    }
    const original = source.slice(start, end);
    const displayed = toParticipantCopy(original);
    if (displayed !== match) {
        // A match can begin within a replaced label. Quote a literal match only
        // if it uniquely identifies the original text inside that span.
        const exact = original.indexOf(match);
        if (exact < 0 || original.indexOf(match, exact + 1) >= 0) return undefined;
        return { before: source.slice(0, start + exact), match, after: source.slice(start + exact + match.length) };
    }
    return {
        before: source.slice(0, start),
        match,
        after: source.slice(end),
        original: original !== displayed ? original : undefined,
    };
};

export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
