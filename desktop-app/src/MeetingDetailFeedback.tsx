import React, { useEffect, useState } from 'react';
import { CircleHelp, Info, CircleAlert } from 'lucide-react';
import { formatAnalysisDuration } from './analysisTimeEstimate';

interface InlineStateNoteProps {
    children: React.ReactNode;
    className?: string;
}

export const InlineStateNote = ({ children, className = '' }: InlineStateNoteProps) => (
    <div className={`detail-inline-note ${className}`}>{children}</div>
);

interface DetailHelpButtonProps {
    title: string;
    ariaLabel: string;
}

export const DetailHelpButton = ({ title, ariaLabel }: DetailHelpButtonProps) => (
    <span
        className="detail-help-button"
        title={title}
        aria-label={`${ariaLabel}: ${title}`}
        role="img"
    >
        <CircleHelp size={16} />
    </span>
);

export interface DetailStatus {
    action?: 'settings' | 'transcript' | 'summary';
    tone: 'neutral' | 'warning' | 'error';
    text: string;
    /** Start time of the work in progress; the elapsed time is shown but not announced. */
    startedAt?: number | null;
}

/** Counts up on its own, so a running generation does not re-render the whole meeting detail every second. */
const ElapsedSince = ({ startedAt }: { startedAt: number }) => {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const timerId = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timerId);
    }, []);
    return <span aria-hidden="true">{` · ${formatAnalysisDuration(Math.max(0, now - startedAt))}`}</span>;
};

/** One status line in a tab. With `reserve`, it keeps its height while empty so starting or finishing work never moves the body. */
export const DetailStatusLine = ({ status, action, reserve = true }: { status: DetailStatus | null; action?: React.ReactNode; reserve?: boolean }) => {
    if (!status && !reserve) return null;
    // A reserved line is mounted before its text arrives, so a polite live region is announced. A line that appears
    // with its text needs a role that is announced on insertion.
    const insertedRole = status?.tone === 'error' ? 'alert' : 'status';
    return (
        <div
            className={`detail-report-status detail-report-status-${status?.tone ?? 'neutral'}${reserve && status && status.startedAt === undefined ? ' detail-guidance' : ''}`}
            role={reserve ? undefined : insertedRole}
            aria-live={reserve ? 'polite' : undefined}
        >
            {status && (
                <>
                    {reserve && status.startedAt === undefined && (status.tone === 'error'
                        ? <CircleAlert size={16} aria-hidden="true" /> : <Info size={16} aria-hidden="true" />)}
                    <span>{status.text}</span>
                    {status.startedAt ? <ElapsedSince startedAt={status.startedAt} /> : null}
                    {action}
                </>
            )}
        </div>
    );
};
