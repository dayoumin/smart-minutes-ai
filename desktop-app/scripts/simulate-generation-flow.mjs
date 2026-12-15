import assert from 'node:assert/strict';
import {
  getMeetingReportGenerationStatus,
  getSpeakerGenerationStatus,
  getTopicGenerationStatus,
  normalizeGenerationStatus,
} from '../src/meetingGeneration.ts';
import { getMeetingGenerationAvailability } from '../src/meetingGenerationAvailability.ts';
import {
  formatAnalysisDuration,
  formatTranscriptReadyEstimate,
  getTranscriptReadyProgressPercent,
} from '../src/analysisTimeEstimate.ts';
import {
  listMinutesOutputTemplates,
  listReportTemplates,
} from '../src/meetingKnowledge.ts';
import {
  parseApiErrorBody,
    generationGuidance,
    generationIssueCode,
  toUserFacingAnalysisError,
} from '../src/apiError.ts';

for (const [code, expected] of [
  ['summary_content_empty', '주요 발언'], ['summary_content_conflict', '일정과 수치'],
  ['invalid_model_response', '다른 요약 모델'], ['topic_generation_empty', '논의한 안건'],
  ['speaker_context_generation_empty', '참석자 구분'], ['meeting_report_generation_empty', '보고 양식'],
  ['generation_disabled', '설정'], ['model_missing', '모델'], ['model_too_large', '메모리'],
]) {
  const info = parseApiErrorBody(JSON.stringify({detail:{code}}), 'unknown');
  assert.ok(info.message.includes(expected), code);
  assert.equal(generationGuidance(generationIssueCode(info.code), 'unknown'), info.message);
}
for (const [detail, expected] of [
  ['저장된 정리 결과가 화면과 다릅니다. 회의록을 다시 열고 시도해 주세요.', '최신 내용'],
  ['topic_sections generation is already running', '진행 중인 작업'],
  ['Transcript segments are required', '음성 파일'],
]) assert.ok(parseApiErrorBody(JSON.stringify({detail}), 'unknown').message.includes(expected));
for (const unsafe of ['constructor', '__proto__', 'C:/private/data', 'unknown']) {
  assert.equal(generationIssueCode(unsafe), undefined);
  assert.equal(generationGuidance(unsafe, 'safe'), 'safe');
}

const reportTemplates = listReportTemplates();
const minutesOutputTemplates = listMinutesOutputTemplates();
assert.equal(reportTemplates.some((template) => template.id === 'archive-minutes'), false);
assert.equal(reportTemplates.some((template) => template.id === 'report-ready-minutes'), false);
assert.equal(reportTemplates.some((template) => template.name === '기본 보고서'), true);
assert.equal(minutesOutputTemplates.some((template) => template.id === 'archive-minutes'), true);

const normalizedStatus = normalizeGenerationStatus(
    { topicSections: 'generating', speakerContextSummaries: 'completed', meeting_report: 'failed' },
    { topic_sections: 'completed', meetingReport: 'completed' },
);
assert.equal(normalizedStatus.summary, undefined);
assert.equal(normalizedStatus.topicSections, 'completed');
assert.equal(normalizedStatus.speakerContextSummaries, 'completed');
assert.equal(normalizedStatus.meetingReport, 'completed');

assert.equal(getTopicGenerationStatus(undefined, []), 'not_started');
assert.equal(getTopicGenerationStatus(undefined, [{ topic: '예산' }]), 'completed');
assert.equal(getTopicGenerationStatus({ topic_sections: 'failed' }, [{ topic: '예산' }]), 'failed');

assert.equal(getSpeakerGenerationStatus(undefined, []), 'not_started');
assert.equal(getSpeakerGenerationStatus({ speaker_context_summaries: 'completed' }, []), 'failed');

assert.equal(getMeetingReportGenerationStatus(undefined, null), 'not_started');
assert.equal(getMeetingReportGenerationStatus(undefined, { content: '보고서 본문' }), 'completed');
assert.equal(getMeetingReportGenerationStatus({ meeting_report: 'completed' }, { content: '' }), 'failed');

const availabilityInputs = {
  hasJob: true, hasTranscript: true, modelPending: false, hasSummary: false,
  summaryOutdated: true, topicsOutdated: true, speakersOutdated: false,
};
const transcriptOnly = getMeetingGenerationAvailability(availabilityInputs);
assert.equal(transcriptOnly.topics, null);
assert.equal(transcriptOnly.speakers, null);
assert.equal(transcriptOnly.report.nextStep, 'summary');
for (const restriction of [{ hasTranscript: false }, { modelPending: true }, { modelMessage: '모델을 받아 주세요.' }]) {
  const blocked = getMeetingGenerationAvailability({ ...availabilityInputs, ...restriction });
  assert.ok(blocked.topics);
  assert.ok(blocked.speakers);
}

assert.equal(formatAnalysisDuration(65_000), '1:05');
assert.equal(getTranscriptReadyProgressPercent(42.5, 'Transcribing chunk 2/4...'), 64.39393939393939);
assert.equal(getTranscriptReadyProgressPercent(85, 'Summarizing with Local LLM...'), 100);
assert.equal(getTranscriptReadyProgressPercent(95, 'Saving results...'), 100);
assert.equal(formatTranscriptReadyEstimate(10 * 60_000, 50, 'Transcribing chunk 2/4...'), '약 13:12');
assert.equal(formatTranscriptReadyEstimate(10 * 60_000, 85, 'Summarizing with Local LLM...'), '대화록 준비됨');

assert.equal(
  parseApiErrorBody(JSON.stringify({ detail: 'Output result not found' }), 'fallback').message,
  '분석 원본을 찾지 못했습니다. 음성 파일을 다시 분석해 주세요.',
);
assert.equal(
  parseApiErrorBody(JSON.stringify({ detail: 'Traceback: internal path' }), '다시 시도해 주세요.').message,
  '다시 시도해 주세요.',
);
assert.equal(parseApiErrorBody('', '연결 상태를 확인해 주세요.').message, '연결 상태를 확인해 주세요.');

const structuredTimeout = parseApiErrorBody(JSON.stringify({
  detail: {
    code: 'request_timeout',
    message: 'raw backend message',
    retryable: true,
    user_action: 'retry',
    generation_kind: 'meeting_report',
  },
}), 'fallback');
assert.equal(structuredTimeout.message, '정리 시간이 초과됐습니다. 기존 결과는 그대로입니다. 잠시 후 다시 실행해 주세요.');
assert.equal(structuredTimeout.detail, 'request_timeout');
assert.equal(structuredTimeout.code, 'request_timeout');
assert.equal(structuredTimeout.retryable, true);
assert.equal(structuredTimeout.userAction, 'retry');
assert.equal(structuredTimeout.generationKind, 'meeting_report');

const structuredPreparing = parseApiErrorBody(JSON.stringify({
  detail: {
    code: 'runtime_preparing',
    message: 'raw backend readiness message',
    retryable: true,
    user_action: 'retry',
    generation_kind: 'summary',
  },
}), 'fallback');
assert.equal(structuredPreparing.message, '요약 프로그램을 준비하고 있습니다. 잠시 후 다시 시도해 주세요.');
assert.equal(structuredPreparing.detail, 'runtime_preparing');
assert.equal(structuredPreparing.code, 'runtime_preparing');
assert.equal(structuredPreparing.retryable, true);
assert.equal(structuredPreparing.userAction, 'retry');
assert.equal(structuredPreparing.generationKind, 'summary');
assert.equal(
  toUserFacingAnalysisError('runtime_preparing'),
  '요약 프로그램을 준비하고 있습니다. 잠시 후 다시 시도해 주세요.',
);

const structuredMissingModel = parseApiErrorBody(JSON.stringify({
  detail: {
    code: 'model_missing',
    message: 'raw local model path',
    retryable: false,
    user_action: 'open_settings',
    generation_kind: 'topic_sections',
  },
}), 'fallback');
assert.equal(
  structuredMissingModel.message,
  '사용할 요약 모델을 찾지 못했습니다. 설정에서 모델을 준비한 뒤 다시 시도해 주세요.',
);
assert.equal(structuredMissingModel.detail, 'model_missing');
assert.equal(structuredMissingModel.retryable, false);
assert.equal(structuredMissingModel.userAction, 'open_settings');
assert.equal(structuredMissingModel.generationKind, 'topic_sections');

// A summary model too large for this PC points at Settings (smaller model), not at another retry.
const structuredTooLarge = parseApiErrorBody(JSON.stringify({
  detail: {
    code: 'model_too_large',
    message: 'model requires more system memory (12.4 GiB) than is available (7.8 GiB)',
    retryable: false,
    user_action: 'open_settings',
    generation_kind: 'summary',
  },
}), 'fallback');
assert.equal(structuredTooLarge.message, '메모리가 부족합니다. 다른 프로그램을 닫거나 더 가벼운 모델을 선택해 주세요.');
assert.equal(structuredTooLarge.retryable, false);
assert.equal(structuredTooLarge.userAction, 'open_settings');

// A timeout with the model split between GPU and CPU also points at a lighter model.
const structuredTooSlow = parseApiErrorBody(JSON.stringify({
  detail: { code: 'model_too_slow', message: 'raw', retryable: false, user_action: 'open_settings', generation_kind: 'summary' },
}), 'fallback');
assert.equal(structuredTooSlow.message, '그래픽 메모리가 부족해 정리 시간이 초과됐습니다. 더 가벼운 모델을 선택해 주세요.');
assert.equal(structuredTooSlow.userAction, 'open_settings');

console.log('ok - generation flow simulation');
