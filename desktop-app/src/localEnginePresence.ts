export const VISIBLE_ENGINE_IDLE_SECONDS = 60 * 60;
export const BROWSER_PRESENCE_INTERVAL_MS = 30_000;

// Explicit connection/installer actions own their recovery flow; ordinary application
// buttons can still bring an idle engine back when the user returns to their work.
export const shouldResumeForBrowserInteraction = (eventType: string, target: Pick<Element, 'closest'> | null): boolean =>
    eventType !== 'pointermove' && eventType !== 'input' && !target?.closest('[data-no-engine-resume]');

export interface BrowserPresenceReport {
    tab_id: string;
    sequence: number;
    visible: boolean;
    playing: boolean;
    idle_seconds: number;
}

/** A document-local clock and identifier are independent of session refresh and other tabs. */
export class LocalEnginePresenceTracker {
    private lastActivity: number;
    private sequence = 0;
    private readonly tabId: string;
    private readonly now: () => number;

    constructor(
        tabId = crypto.randomUUID(),
        now = () => performance.now(),
    ) {
        this.tabId = tabId;
        this.now = now;
        this.lastActivity = this.now();
    }

    idleSeconds(): number {
        return Math.min(VISIBLE_ENGINE_IDLE_SECONDS, Math.max(0, Math.floor((this.now() - this.lastActivity) / 1000)));
    }

    recordActivity(): number {
        const previousIdle = this.idleSeconds();
        this.lastActivity = this.now();
        return previousIdle;
    }

    report(visible: boolean, playing: boolean): BrowserPresenceReport {
        return {
            tab_id: this.tabId,
            sequence: ++this.sequence,
            visible,
            playing,
            idle_seconds: this.idleSeconds(),
        };
    }
}
