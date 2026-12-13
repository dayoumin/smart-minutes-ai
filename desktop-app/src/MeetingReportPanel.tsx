import type { ReactNode } from 'react';
import { Edit3, Plus, Trash2 } from 'lucide-react';
import { StatusBanner } from './components/common';
import { MeetingDetailMenu } from './MeetingDetailMenu';
import { MeetingActionList } from './MeetingActionList';
import { DEFAULT_REPORT_TEMPLATE_ID, MAX_CUSTOM_REPORT_TEMPLATES, type ReportTemplate } from './meetingKnowledge';
import type { MeetingRecord } from './meetingRepository';

interface ReportPanelProps {
    meetingId: string;
    query: string;
    topicSections?: MeetingRecord['topicSections'];
    detailLocked: boolean;
    report?: MeetingRecord['meetingReport'];
    hasResult: boolean;
    meetingReportIsStoredButNotCurrent: boolean;
    meetingReportIsGenerating: boolean;
    meetingReportTemplateName: string;
    reportOutputTemplate: ReportTemplate;
    availableReportTemplates: ReportTemplate[];
    canCreateReportTemplate: boolean;
    canEditActiveReportTemplate: boolean;
    menuDisabled: boolean;
    reportTemplateError: string;
    onSelectTemplate: (id: string) => void;
    onAddTemplate: () => void;
    onEditTemplate: () => void;
    onDeleteTemplate: () => void;
    renderSearchText: (value?: string) => ReactNode;
    actions: ReactNode;
    status: ReactNode;
}

export function MeetingReportPanel({
    meetingId, query, topicSections, detailLocked, report, hasResult, meetingReportIsStoredButNotCurrent, meetingReportIsGenerating,
    meetingReportTemplateName, reportOutputTemplate, availableReportTemplates, canCreateReportTemplate,
    canEditActiveReportTemplate, menuDisabled, reportTemplateError, onSelectTemplate, onAddTemplate,
    onEditTemplate, onDeleteTemplate, renderSearchText, actions, status,
}: ReportPanelProps) {
    function sectionBody(title: string, content: string) {
        if (report?.templateId === DEFAULT_REPORT_TEMPLATE_ID) {
            if (title === '후속 조치') {
                return <MeetingActionList actions={content.split(/\r?\n/).filter(line => line.trim())}
                    query={query} renderText={renderSearchText} />;
            }
            if (title === '주요 논의' && topicSections?.length) {
                return content.split(/\r?\n\r?\n/).map((block, index) => {
                    const [heading, ...lines] = block.split(/\r?\n/);
                    return lines.length && topicSections.some(item => item.topic === heading) ? (
                        <div className="report-discussion" key={index}>
                            <h4>{renderSearchText(heading)}</h4>
                            <p>{renderSearchText(lines.join('\n'))}</p>
                        </div>
                    ) : <p key={index}>{renderSearchText(block)}</p>;
                });
            }
        }
        return <p>{renderSearchText(content)}</p>;
    }

    return (
        <section
            id="meeting-detail-panel-report"
            role="tabpanel"
            aria-labelledby="meeting-detail-tab-report"
            className="detail-work-surface"
        >
            <div className="detail-command-bar detail-command-bar-report" inert={detailLocked || undefined}>
                <div className="detail-result-toolbar">
                    <MeetingDetailMenu key={meetingId} id="report-template-menu-button" label="보고 양식"
                        choices={availableReportTemplates.map(template => ({
                            value: template.id,
                            label: template.id === reportOutputTemplate.id ? reportOutputTemplate.name : template.name,
                        }))}
                        value={reportOutputTemplate.id} onSelect={onSelectTemplate}
                        disabled={menuDisabled}
                        management={{
                            actions: [
                                { label: '양식 추가', icon: <Plus size={14} aria-hidden="true" />, onSelect: onAddTemplate, disabled: !canCreateReportTemplate },
                                { label: '양식 변경', icon: <Edit3 size={14} aria-hidden="true" />, onSelect: onEditTemplate, disabled: !canEditActiveReportTemplate },
                                { label: '양식 삭제', icon: <Trash2 size={14} aria-hidden="true" />, onSelect: onDeleteTemplate, disabled: !canEditActiveReportTemplate, danger: true },
                            ],
                            note: canCreateReportTemplate ? undefined : `최대 ${MAX_CUSTOM_REPORT_TEMPLATES}개까지 저장할 수 있습니다.`,
                        }} />
                    <div className="detail-output-actions detail-result-actions">
                        {actions}
                    </div>
                </div>
            </div>
            {reportTemplateError && (
                <div className="detail-context-inline-error" role="status">
                    {reportTemplateError}
                </div>
            )}
            {/* One reserved status line: starting or finishing a report never pushes the body. */}
            {status}
            {hasResult && report ? (
                <div className="detail-report-result">
                    {meetingReportIsStoredButNotCurrent && !meetingReportIsGenerating && (
                        <StatusBanner tone="warning" className="detail-report-archived">
                            이전 정리 내용이나 양식으로 만든 보관용 보고서입니다.
                        </StatusBanner>
                    )}
                    <article className="detail-report-document" aria-label="생성된 보고서">
                        {meetingReportTemplateName && meetingReportTemplateName !== reportOutputTemplate.name && (
                            <p className="detail-report-meta">생성 양식: {meetingReportTemplateName}</p>
                        )}
                        {(report.sections?.length ?? 0) > 0 ? (
                            report.sections?.map(section => (
                                <section key={section.title} className="detail-report-result-section">
                                    <h3 className="detail-section-heading">{section.title}</h3>
                                    {sectionBody(section.title, section.content)}
                                </section>
                            ))
                        ) : (
                            <p className="detail-report-content">{renderSearchText(report.content)}</p>
                        )}
                    </article>
                </div>
            ) : (
                <div className="detail-report-outline">
                    {reportOutputTemplate.id !== DEFAULT_REPORT_TEMPLATE_ID && <p>{reportOutputTemplate.purpose}</p>}
                    <ol className="detail-report-sections" aria-label="보고서 구성">
                        {reportOutputTemplate.sections.map(section => (
                            <li key={section}>{section}</li>
                        ))}
                    </ol>
                </div>
            )}
        </section>
    );
}
