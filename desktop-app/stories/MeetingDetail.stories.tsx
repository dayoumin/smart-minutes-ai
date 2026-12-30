import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { AppDialogProvider } from '../src/components/common';
import { LocalEngineConnectionProvider } from '../src/LocalEngineConnectionProvider';
import { MeetingHistory } from '../src/MeetingHistory';
import { DEFAULT_REPORT_TEMPLATE_ID, getReportTemplateById, saveContextTemplate, saveReportTemplate } from '../src/meetingKnowledge';
import { addMeeting, type MeetingRecord } from '../src/meetingRepository';
import { resetStoryTemplateLibrary } from './settingsScenario';

const reportTemplate = getReportTemplateById(DEFAULT_REPORT_TEMPLATE_ID);
const siteCriteria = {
    id: 'custom-context-storybook-site', name: '현장 안전 점검', purpose: '점검 결과와 후속 조치를 중심으로 정리합니다.',
    termGlossaryIds: [], focus: ['점검 결과', '후속 조치'],
};
const meeting: MeetingRecord = {
    id: 'storybook-meeting-detail',
    jobId: 'storybook-meeting-detail',
    title: '12월 현장 장비 운영 회의',
    date: '2026-12-09 10:00',
    meetingPurpose: '동절기 점검 일정과 교체 장비 목록 확정',
    participants: '김지현, 박서준',
    sourceFile: '현장 장비 운영 회의.wav',
    sourceFileMetadata: { kind: 'audio', sizeBytes: 942_000, durationSeconds: 120 },
    outputFiles: { json: '/api/outputs/storybook-meeting-detail/json' },
    analysisStatus: 'completed',
    analysisElapsedMs: 105_000,
    analysisStageElapsedMs: { transcript: 74_000, diarization: 26_000 },
    diarizationApplied: true,
    summary: '이달 장비 점검은 16일 오전에 시작합니다. 사전 점검표를 14일까지 취합하고, 교체 장비 두 대는 공동 창고에서 준비합니다.',
    decisions: ['화자 구분 기준을 확인합니다.', '점검 중 대체 장비를 두 대 배치합니다.'],
    actions: ['김지현 · 14일까지 점검표 취합', '박서준 · 창고의 예비 장비 확인'],
    speakerLabels: { SPEAKER_00: '김지현', SPEAKER_01: '박서준' },
    segments: [
        { start: '00:05', end: '00:18', speaker: 'SPEAKER_00', text: '정기 점검은 16일 오전 9시에 시작합니다. 발언자 목록을 보고 화자 구분 기준을 확인합니다.' },
        { start: '00:19', end: '00:36', speaker: 'SPEAKER_01', text: '교체가 필요한 장비 두 대는 창고에서 준비하겠습니다. 점검 중에도 현장 운영은 계속할 수 있게 예비 장비를 미리 배치하겠습니다.' },
        { start: '00:38', end: '00:48', speaker: 'SPEAKER_00', text: '좋습니다. 점검 결과는 다음 날 오전에 취합해서 작업반과 공유하겠습니다.' },
        { start: '00:49', end: '00:56', speaker: 'SPEAKER_01', text: 'Please confirm the inventory before the next inspection.' },
    ],
    generationStatus: { summary: 'completed', meetingReport: 'completed' },
    meetingReport: {
        templateId: reportTemplate.id,
        templateName: reportTemplate.name,
        generatedAt: '2026-12-09T01:10:00Z',
        content: '동절기 장비 점검 일정을 확정했습니다.',
        sections: [
            { title: '회의 개요', content: '현장 장비의 동절기 운영을 위해 점검 일정을 확정하고 장비 교체 범위와 담당자를 정했습니다.' },
            { title: '주요 결정', content: '점검 시작은 12월 16일 오전 9시입니다. 점검이 진행되는 동안 예비 장비 두 대를 현장에 배치합니다.' },
            { title: '후속 조치', content: '김지현은 14일까지 점검표를 취합합니다. 박서준은 공동 창고에서 예비 장비의 작동 상태를 확인합니다.' },
        ],
    },
};

const meta = {
    id: 'meeting-detail',
    title: 'Meetings/회의록 상세',
    component: MeetingHistory,
    decorators: [Story => (
        <LocalEngineConnectionProvider>
            <AppDialogProvider><Story /></AppDialogProvider>
        </LocalEngineConnectionProvider>
    )],
    args: { analysisMeeting: meeting, selectedMeetingId: meeting.id },
    beforeEach: async ({ args }) => {
        resetStoryTemplateLibrary();
        if (args.analysisMeeting?.selectedContextTemplateId === siteCriteria.id) saveContextTemplate(siteCriteria);
        saveReportTemplate({
            ...reportTemplate, id: 'custom-report-storybook-site', name: '현장 점검 보고서', builtIn: false,
            sections: ['점검 개요', '주요 발견', '후속 조치'], requiredSections: ['점검 개요', '주요 발견'], optionalSections: ['후속 조치'],
        });
        if (args.analysisMeeting) await addMeeting(args.analysisMeeting);
    },
    parameters: { settingsScenario: 'ready' },
} satisfies Meta<typeof MeetingHistory>;
export default meta;
type Story = StoryObj<typeof meta>;

const detailArgs = (example: string, detailTab: 'summary' | 'report', overrides: Partial<MeetingRecord> = {}) => {
    const record = { ...meeting, ...overrides, id: `${meeting.id}-${example}` };
    return {
        analysisMeeting: record,
        selectedMeetingId: record.id,
        detailOpenRequest: { meetingId: record.id, detailTab },
    };
};

export const Transcript: Story = {
    name: '대화록 · 단계별 처리 시간',
    args: { analysisMeeting: { ...meeting, analysisNotes: [
        '이전 음성 인식 진행분 2개 구간을 재사용했습니다.',
        '음성 파일은 앱 안에 보관됩니다. 결과 화면에서 필요할 때 저장할 수 있습니다.',
    ] } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const script = await canvas.findByRole('tab', { name: '대화록' });
        const copy = canvas.getByRole('button', { name: '대화록 복사' });
        await expect(copy).toBeEnabled();
        await expect(canvas.queryByRole('button', { name: '참석자 2명 전체 보기' })).not.toBeInTheDocument();
        const search = canvas.getByRole('button', { name: '현재 회의에서 검색' });
        await expect(search).toHaveAttribute('aria-expanded', 'false');
        const copyLeft = copy.getBoundingClientRect().left;
        await userEvent.click(search);
        const query = canvas.getByRole('textbox', { name: '현재 회의에서 검색' });
        await expect(query).toHaveFocus();
        const anchor = search.getBoundingClientRect();
        const field = query.getBoundingClientRect();
        const beside = Math.abs(anchor.top - field.top) < 2 && Math.abs(anchor.left - field.right) <= 10;
        const above = Math.abs(anchor.right - field.right) < 2 && Math.abs(anchor.top - field.bottom) <= 10;
        await expect(beside || above).toBe(true);
        await expect(copy.getBoundingClientRect().left).toBe(copyLeft);
        await userEvent.type(query, '없는검색어');
        await expect(canvas.getByText(/검색과 일치하는 대화록이 없습니다/)).toBeVisible();
        await userEvent.keyboard('{Escape}');
        await expect(query).toHaveValue('');
        await userEvent.keyboard('{Escape}');
        await expect(search).toHaveFocus();
        await expect(copy).toHaveTextContent(/^$/);
        await expect(canvas.getByRole('button', { name: '대화록 TXT 저장' })).toHaveTextContent(/^$/);
        await expect(canvas.getByText('소요 1:45')).toBeVisible();
        await expect(canvas.getByText('소요 1:14')).toBeVisible();
        await expect(canvas.getByText('소요 0:26')).toBeVisible();
        await expect(canvas.getByText('이전 음성 인식 진행분 2개 구간을 재사용했습니다.')).toBeVisible();
        await expect(canvas.getByText('분석이 끝났을 때 음성 파일을 이 앱에 보관했습니다.')).toBeVisible();
        const review = canvas.getByText('인식 확인 필요', { exact: true });
        await userEvent.click(review);
        await expect(canvas.getByText(/영문으로 인식된 부분이 많습니다/)).toBeVisible();
        await userEvent.click(review);
        await userEvent.click(script);
        await userEvent.keyboard('{ArrowRight}');
        await expect(canvas.getByRole('tab', { name: '기록 정리' })).toHaveFocus();
        await expect(canvas.getByRole('heading', { name: '결정사항' })).toBeVisible();
        await userEvent.keyboard('{End}');
        await expect(canvas.getByRole('tab', { name: '보고서' })).toHaveFocus();
        await expect(canvas.getByRole('article', { name: '생성된 보고서' })).toBeVisible();
        await userEvent.keyboard('{Home}');
        await expect(script).toHaveFocus();
    },
};

const processingMeeting = {
    ...meeting, id: `${meeting.id}-processing`, analysisStatus: undefined, segments: [],
};

export const TranscriptProcessing: Story = {
    name: '대화록 · 분석 진행 중',
    args: { analysisRunning: true, analysisMeeting: processingMeeting, selectedMeetingId: processingMeeting.id },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const message = await canvas.findByText('대화록을 만들고 있습니다.');
        const status = message.closest('[role="status"]');
        await expect(status).toBeVisible();
        await expect(status?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
        await expect(canvas.getByRole('button', { name: '대화록 복사' })).toBeDisabled();
    },
};

export const MissingSummaryModel: Story = {
    name: '기록 정리 · 요약 모델 받기',
    args: { ...detailArgs('missing-summary-model', 'summary'), onOpenSettings: fn() },
    parameters: { settingsScenario: 'missing' },
    play: async ({ canvasElement, args }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByText('요약 모델을 받아 주세요. ‘다시 정리’를 누르면 설정이 열립니다.')).toBeVisible();
        await expect(canvas.getByRole('heading', { name: '결정사항' })).toBeVisible();
        const organize = canvas.getByRole('button', { name: '전체 요약 다시 정리' });
        await expect(organize.querySelector('svg.lucide-play')).toBeVisible();
        await expect(organize).toHaveAccessibleDescription('요약 모델 설정 열기');
        await userEvent.click(organize);
        await expect(args.onOpenSettings).toHaveBeenCalledTimes(1);
        await userEvent.click(canvas.getByRole('tab', { name: '보고서' }));
        await expect(await canvas.findByText('요약 모델을 받아 주세요. ‘다시 생성’을 누르면 설정이 열립니다.')).toBeVisible();
        await expect(canvas.getByRole('article', { name: '생성된 보고서' })).toBeVisible();
        const generate = canvas.getByRole('button', { name: '회의록 보고서 다시 생성' });
        await expect(generate.querySelector('svg.lucide-play')).toBeVisible();
        await expect(generate).toHaveAccessibleDescription('요약 모델 설정 열기');
        await userEvent.click(generate);
        await expect(args.onOpenSettings).toHaveBeenCalledTimes(2);
    },
};

const assignedActions = [
    '김지현 씨는 금요일까지 장비 목록을 작성해 주세요.',
    '박서준: 목요일까지 예비 장비 확인',
    '김지현 수락 · “점검 결과가 나오면 작업반에 공유를 부탁드립니다.”',
];

export const IndependentOrganization: Story = {
    name: '기록 정리 · 전체 요약 실패 후 이어가기',
    args: detailArgs('independent-organization', 'summary', {
        summary: '', actions: [], decisions: [], topics: [], meetingReport: undefined,
        generationStatus: { summary: 'failed', topicSections: 'not_started', speakerContextSummaries: 'not_started' },
        generationIssues: { summary: 'summary_content_empty' },
    }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByText(/대화록에 주요 발언이 기록됐는지/)).toBeVisible();
        await expect(await canvas.findByRole('button', { name: '대화록 보기' })).toBeEnabled();
        await expect(canvas.queryByText('전체 요약이 아직 없습니다.')).toBeNull();
        for (const name of ['주제별 정리', '참석자별 정리']) {
            await userEvent.click(await canvas.findByRole('button', { name: new RegExp(`^정리 보기 · ${name}$`) }));
            await expect(canvas.queryByText(/대화록에 주요 발언이 기록됐는지/)).toBeNull();
            await expect(await canvas.findByRole('button', { name: new RegExp(`^${name}$`) })).toBeEnabled();
        }
    },
};

export const Organized: Story = {
    name: '기록 정리 · 전체 요약',
    args: detailArgs('summary', 'summary', {
        selectedContextTemplateId: siteCriteria.id, contextTemplate: siteCriteria,
        actions: assignedActions,
        generationStatus: { ...meeting.generationStatus, topicSections: 'completed' },
        topicSections: [{
            topic: '예비 장비 배치', summary: '점검 중에도 현장 운영을 이어갑니다.',
            evidence: ['교체가 필요한 장비 두 대는 창고에서 준비하겠습니다.'],
        }],
    }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('heading', { name: '전체 요약' })).toBeVisible();
        await expect(await canvas.findByRole('heading', { name: '결정사항' })).toBeVisible();
        await userEvent.click(canvas.getByText('금요일까지', { exact: true }));
        await expect(canvas.getByText(assignedActions[0])).toBeVisible();
        await userEvent.click(canvas.getByText('금요일까지', { exact: true }));
        const topic = canvas.getByText('예비 장비 배치', { exact: true });
        await userEvent.click(topic);
        await expect(canvas.getByText('점검 중에도 현장 운영을 이어갑니다.')).toBeVisible();
        await userEvent.click(canvas.getByText('근거', { exact: true }));
        await expect(canvas.getByText('교체가 필요한 장비 두 대는 창고에서 준비하겠습니다.', { exact: true })).toBeVisible();
        await userEvent.click(topic);
        await expect(canvas.getByRole('button', { name: '전체 요약 다시 정리' })).toHaveTextContent('다시 정리');
        const save = canvas.getByRole('button', { name: '정리 저장 · 기록 정리 전체 HWPX' });
        await expect(save).toHaveTextContent(/^$/);
        await userEvent.click(save);
        const filenameEditor = canvas.getByRole('dialog', { name: '기록 정리 파일 이름 지정' });
        await expect(filenameEditor).toBeVisible();
        await userEvent.click(within(filenameEditor).getByRole('button', { name: '취소' }));
        await waitFor(() => expect(save).toHaveFocus());
        await expect(canvas.queryByText(/AI가 정리한 내용에는/)).not.toBeInTheDocument();
        const excerpt = canvas.getByRole('button', { name: '대화록에서 같은 문구 보기' });
        await expect(canvas.getAllByRole('button', { name: '대화록에서 같은 문구 보기' })).toHaveLength(1);
        await userEvent.click(excerpt);
        const popup = within(canvasElement.ownerDocument.body).getByRole('dialog', { name: '대화록에서 찾은 문구' });
        await expect(within(popup).getByText('참석자 구분 기준을 확인합니다.', { exact: true })).toBeVisible();
        await expect(within(popup).getByText('00:05')).toBeVisible();
        await expect(within(popup).getByRole('button', { name: '대화록에서 찾은 문구 팝업 이동' })).toHaveFocus();
        await userEvent.keyboard('{Escape}');
        await expect(popup).not.toBeInTheDocument();
        await expect(excerpt).toHaveFocus();
        const options = canvas.getByRole('button', { name: '정리 설정' });
        await expect(canvas.getByText(siteCriteria.name, { exact: true })).toBeVisible();
        await expect(canvas.queryByRole('combobox', { name: '이번 정리 기준 선택' })).not.toBeInTheDocument();
        await expect(canvas.queryByRole('button', { name: '주요 용어 편집' })).not.toBeInTheDocument();
        for (const choice of ['주제별 정리', '참석자별 정리', '전체 요약']) {
            const view = canvas.getByRole('button', { name: `정리 보기 · ${choice}` });
            await userEvent.click(view);
            await expect(view).toHaveAttribute('aria-pressed', 'true');
            await expect(view).toHaveFocus();
        }
        await userEvent.click(options);
        await expect(canvas.getByRole('combobox', { name: '이번 정리 기준 선택' })).toBeVisible();
        const dialogs = within(canvasElement.ownerDocument.body);
        const addCriterion = canvas.getByRole('button', { name: '기준 추가' });
        await expect(addCriterion).toHaveClass('icon-button', 'btn-ghost');
        await userEvent.click(addCriterion);
        const criterionDialog = dialogs.getByRole('dialog', { name: '정리 맥락 추가' });
        await expect(criterionDialog).toBeVisible();
        await userEvent.click(within(criterionDialog).getByRole('button', { name: '취소' }));
        await waitFor(() => expect(options).toHaveFocus());
        await userEvent.click(options);
        const editTerms = canvas.getByRole('button', { name: '주요 용어 편집' });
        await expect(editTerms).toHaveClass('btn-outline');
        await userEvent.click(editTerms);
        const termsDialog = dialogs.getByRole('dialog', { name: '주요 용어' });
        await expect(termsDialog).toBeVisible();
        await userEvent.click(within(termsDialog).getByRole('button', { name: '취소' }));
        await expect(options).toHaveFocus();
    },
};

export const Report: Story = {
    name: '보고서 · 생성 결과',
    args: detailArgs('report', 'report', {
        meetingReport: {
            ...meeting.meetingReport!,
            sections: [
                ...(meeting.meetingReport?.sections ?? []).filter(s => s.title !== '후속 조치'),
                { title: '후속 조치', content: assignedActions.join('\n') },
            ],
        },
    }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('article', { name: '생성된 보고서' })).toBeVisible();
        await expect(canvas.getByText('목요일까지', { exact: true })).toBeVisible();
        const select = canvas.getByRole('button', { name: '보고 양식 · 기본 보고서' });
        await expect(canvas.getByRole('button', { name: '보고서 저장 · HWPX' })).toBeVisible();
        await userEvent.click(select);
        const choices = canvas.getByRole('menu', { name: '보고 양식' });
        await expect(within(choices).getByRole('menuitemradio', { name: '기본 보고서' })).toBeChecked();
        await expect(within(choices).getByRole('menuitemradio', { name: '현장 점검 보고서' })).toBeVisible();
        await userEvent.click(within(choices).getByRole('menuitem', { name: '양식 관리' }));
        const menu = canvas.getByRole('menu', { name: '양식 관리' });
        await expect(within(menu).getByRole('menuitem', { name: '양식 변경' })).toBeDisabled();
        await expect(within(menu).getByRole('menuitem', { name: '양식 삭제' })).toBeDisabled();
        await userEvent.click(within(menu).getByRole('menuitem', { name: '양식 추가' }));
        const dialog = within(canvasElement.ownerDocument.body).getByRole('dialog', { name: '보고 양식 추가' });
        await expect(dialog).toBeVisible();
        await userEvent.click(within(dialog).getByRole('button', { name: '취소' }));
        await waitFor(() => expect(select).toHaveFocus());
    },
};

export const LegacyRecord: Story = {
    name: '이전 회의록 · 보고서 생성 전',
    args: detailArgs('legacy', 'report', { analysisStageElapsedMs: undefined, meetingReport: undefined, generationStatus: { summary: 'completed' } }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('list', { name: '보고서 구성' })).toBeVisible();
        await expect(canvas.queryByText(reportTemplate.purpose, { exact: true })).not.toBeInTheDocument();
        await expect(canvas.getAllByText(/^소요 /)).toHaveLength(1);
    },
};

export const ArchivedReport: Story = {
    name: '보고서 · 이전 결과 보관',
    args: detailArgs('archive', 'report', { transcriptEditMeta: { summaryOutdated: true } }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByRole('article', { name: '생성된 보고서' })).toBeVisible();
        await userEvent.click(await canvas.findByRole('button', { name: '전체 요약 열기' }));
        const view = await canvas.findByRole('button', { name: '정리 보기 · 전체 요약' });
        await waitFor(() => expect(view).toHaveFocus());
        await expect(canvas.getByRole('button', { name: '전체 요약 다시 정리' })).toBeEnabled();
        await userEvent.click(canvas.getByRole('tab', { name: '보고서' }));
        await expect(canvas.getByRole('article', { name: '생성된 보고서' })).toBeVisible();
    },
};
