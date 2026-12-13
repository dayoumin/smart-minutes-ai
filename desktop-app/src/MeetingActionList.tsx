import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { actionParts } from './useOrganizeResults';

interface Props {
    actions: string[];
    query: string;
    renderText: (value: string) => ReactNode;
}

export function MeetingActionList({ actions, query, renderText }: Props) {
    return (
        <ul className="meeting-actions">
            {actions.map((action, index) => {
                const row = actionParts(action);
                if (!row) return <li className="meeting-action-text" key={index}>{renderText(action)}</li>;
                const hiddenHit = !!query && action.toLowerCase().includes(query)
                    && ![row.owner, row.task, row.due].some(value => value.toLowerCase().includes(query));
                return (
                    <li key={index}>
                        <details className="summary-action" key={action + query} open={hiddenHit}>
                            <summary>
                                <span className="action-owner">{renderText(row.owner)}</span>
                                <span className="sr-only"> · </span>
                                <span className="action-task">{renderText(row.task)}</span>
                                {row.due && <span className="action-due">{renderText(row.due)}</span>}
                                <ChevronRight size={15} aria-hidden="true" />
                            </summary>
                            <blockquote>{renderText(action)}</blockquote>
                        </details>
                    </li>
                );
            })}
        </ul>
    );
}
