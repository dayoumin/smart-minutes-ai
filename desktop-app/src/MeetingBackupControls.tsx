import { useEffect, useId, useRef, useState } from 'react';
import { Download, Loader2, RotateCcw, Upload } from 'lucide-react';
import { Button, TooltipIconButton } from './components/common';
import { downloadBlob } from './downloadBlob';
import { MeetingBackupError, meetingBackupActions, type MeetingBackupActions } from './meetingBackup';
import { readPcFiles } from './meetingRecovery';

export function MeetingBackupControls({ actions = meetingBackupActions, onRecover, recovering, onBusyChange }: {
    actions?: MeetingBackupActions;
    onRecover: () => void;
    recovering: boolean;
    onBusyChange: (busy: boolean) => void;
}) {
    const recoverRef = useRef<HTMLButtonElement>(null);
    const exportRef = useRef<HTMLButtonElement>(null);
    const exportDescription = useId();
    const importDescription = useId();
    const [available, setAvailable] = useState(false);
    const [checking, setChecking] = useState(true);
    const wasOpen = useRef(false);
    useEffect(() => {
        if (recovering) {
            wasOpen.current = true;
            return;
        }
        let active = true;
        let revision = 0;
        const check = async () => {
            const request = ++revision;
            setChecking(true);
            const files = await readPcFiles().catch(() => null);
            if (!active || request !== revision) return;
            const found = files?.status === 'ready' && files.unlinked.length > 0;
            if (!found && document.activeElement === recoverRef.current) exportRef.current?.focus();
            setAvailable(found);
            setChecking(false);
        };
        if (wasOpen.current) {
            wasOpen.current = false;
            recoverRef.current?.focus();
        }
        void check();
        window.addEventListener('meetings:updated', check);
        window.addEventListener('online', check);
        window.addEventListener('focus', check);
        return () => {
            active = false;
            window.removeEventListener('meetings:updated', check);
            window.removeEventListener('online', check);
            window.removeEventListener('focus', check);
        };
    }, [recovering]);
    const fileInput = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState<'export' | 'import'>();
    const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>();

    const exportBackup = async () => {
        onBusyChange(true);
        setBusy('export');
        setFeedback(undefined);
        try {
            const result = await actions.exportFile();
            downloadBlob(result.file, result.filename);
            const skipped = result.meetingsSkipped ? ` 삭제 중인 기록 ${result.meetingsSkipped}건은 건너뛰었습니다.` : '';
            setFeedback({ message: `회의록 ${result.meetings}건과 폴더 ${result.folders}개를 백업 파일로 준비했습니다. 음성 파일은 제외했습니다.${skipped}` });
        } catch (error) {
            setFeedback({ message: error instanceof MeetingBackupError ? error.message : '회의록 백업 파일을 만들지 못했습니다. 다시 시도해 주세요.', error: true });
        } finally {
            setBusy(undefined);
            onBusyChange(false);
        }
    };

    const importBackup = async (file: File) => {
        onBusyChange(true);
        setBusy('import');
        setFeedback(undefined);
        try {
            const result = await actions.importFile(file);
            const skipped = result.meetingsSkipped ? ` 이미 있거나 삭제 중인 기록 ${result.meetingsSkipped}건은 건너뛰었습니다.` : '';
            setFeedback({ message: `회의록 ${result.meetingsAdded}건과 폴더 ${result.foldersAdded}개를 가져왔습니다.${skipped}` });
            if (result.meetingsAdded || result.foldersAdded) window.dispatchEvent(new Event('meetings:updated'));
        } catch (error) {
            setFeedback({ message: error instanceof MeetingBackupError ? error.message : '백업 파일을 가져오지 못했습니다. 파일을 다시 선택해 주세요.', error: true });
        } finally {
            setBusy(undefined);
            onBusyChange(false);
        }
    };

    return (
        <div className="settings-backup grid gap-2">
            {available && <div className="flex justify-end">
                <TooltipIconButton ref={recoverRef} variant="ghost" disabled={Boolean(busy)}
                    aria-label="PC에서 회의록 복구" tooltip="PC에서 회의록 복구" tooltipSide="top" allowEscapeThrough
                    icon={<RotateCcw size={17} aria-hidden="true" />} aria-haspopup="dialog" onClick={onRecover} />
            </div>}
            <div role="group" aria-label="회의록 백업" aria-busy={checking || Boolean(busy)} className="grid grid-cols-2 gap-2">
                <Button ref={exportRef} variant="outline" className="h-auto min-w-0 items-start justify-start py-3 text-left" disabled={Boolean(busy)}
                    aria-label="회의록 백업 내보내기" aria-describedby={exportDescription} onClick={() => void exportBackup()}>
                    {busy === 'export' ? <Loader2 size={17} className="mt-0.5 shrink-0 animate-spin" aria-hidden="true" /> : <Download size={17} className="mt-0.5 shrink-0" aria-hidden="true" />}
                    <span className="min-w-0 whitespace-normal">
                        <span className="block">백업 내보내기</span>
                        <span id={exportDescription} className="mt-0.5 block text-xs font-normal leading-4 text-muted-foreground">회의록과 폴더를 저장합니다. 음성 파일은 제외됩니다.</span>
                    </span>
                </Button>
                <Button variant="outline" className="h-auto min-w-0 items-start justify-start py-3 text-left" disabled={Boolean(busy)}
                    aria-label="회의록 백업 가져오기" aria-describedby={importDescription} onClick={() => fileInput.current?.click()}>
                    {busy === 'import' ? <Loader2 size={17} className="mt-0.5 shrink-0 animate-spin" aria-hidden="true" /> : <Upload size={17} className="mt-0.5 shrink-0" aria-hidden="true" />}
                    <span className="min-w-0 whitespace-normal">
                        <span className="block">백업 가져오기</span>
                        <span id={importDescription} className="mt-0.5 block text-xs font-normal leading-4 text-muted-foreground">기존 회의록을 유지하면서 백업 내용을 추가합니다.</span>
                    </span>
                </Button>
                <input ref={fileInput} type="file" accept=".json,application/json" aria-label="회의록 백업 파일" hidden onChange={event => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file && !busy) void importBackup(file);
                }} />
            </div>
            {busy && <span role="status" className="sr-only">{busy === 'export' ? '백업 준비 중' : '백업 가져오는 중'}</span>}
            {feedback && <p role={feedback.error ? 'alert' : 'status'} className="text-xs">{feedback.message}</p>}
        </div>
    );
}
