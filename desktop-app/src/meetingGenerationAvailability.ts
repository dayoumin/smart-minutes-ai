export type OrganizeView = 'summary' | 'topics' | 'speakers';
export const organizeViewLabels: Record<OrganizeView, string> = {
    summary: '전체 요약',
    topics: '주제별 정리',
    speakers: '참석자별 정리',
};
type NextStep = OrganizeView | 'settings';

export interface GenerationBlock {
    message: string;
    nextStep?: NextStep;
}

interface GenerationInputs {
    hasJob: boolean;
    hasTranscript: boolean;
    modelPending: boolean;
    modelMessage?: string;
    hasSummary: boolean;
    summarySkipped: boolean;
    summaryOutdated: boolean;
    topicsOutdated: boolean;
    speakersOutdated: boolean;
    hasTopicsForSpeakers: boolean;
}

export function getMeetingGenerationAvailability(input: GenerationInputs) {
    const step = (message: string, nextStep?: NextStep): GenerationBlock => ({ message, nextStep });
    const source = !input.hasJob || !input.hasTranscript;
    const model = input.modelPending ? step('요약 준비 상태를 확인하고 있습니다.')
        : input.modelMessage ? step(input.modelMessage, 'settings') : null;
    const summary = source ? step('이 회의록은 분석 결과와 연결되어 있지 않아 새 정리를 만들 수 없습니다.') : model;
    const topics = summary ?? (input.summaryOutdated
        ? step('전체 요약을 다시 정리해 주세요.', 'summary')
        : input.summarySkipped ? step('전체 요약이 먼저 필요합니다.', 'summary') : null);
    const speakers = topics ?? (input.topicsOutdated
        ? step('주제별 정리를 다시 해 주세요.', 'topics')
        : !input.hasTopicsForSpeakers ? step('주제별 정리가 먼저 필요합니다.', 'topics') : null);

    let reportInput: GenerationBlock | null = null;
    if (!input.hasSummary) reportInput = step('전체 요약이 먼저 필요합니다.', 'summary');
    else if (input.summaryOutdated) reportInput = step('전체 요약을 다시 정리해 주세요.', 'summary');
    else if (input.topicsOutdated) reportInput = step('주제별 정리를 다시 해 주세요.', 'topics');
    else if (input.speakersOutdated) reportInput = step('참석자별 정리를 다시 해 주세요.', 'speakers');
    const report = source ? step('이 회의록은 분석 결과와 연결되어 있지 않아 보고서를 생성할 수 없습니다.') : model ?? reportInput;
    return { summary, topics, speakers, report, reportInputsCurrent: !reportInput };
}
