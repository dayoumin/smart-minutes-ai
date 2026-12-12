export type AppView = 'minutes' | 'history' | 'asr-benchmark';

export const getInitialAppView = (): AppView => 'minutes';

// Asked before leaving the current work surface; it may open an app dialog, so callers await it.
export type LeaveGuard = () => boolean | Promise<boolean>;
