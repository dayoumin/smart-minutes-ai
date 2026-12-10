export interface DiarizationStepProgress {
    completed: number;
    total: number;
}

export const getDiarizationStepPercent = (step?: DiarizationStepProgress | null): number | null => {
    if (!step || !Number.isSafeInteger(step.completed) || !Number.isSafeInteger(step.total)
        || step.total <= 0 || step.completed < 0 || step.completed > step.total) return null;
    return Math.floor(step.completed * 100 / step.total);
};
