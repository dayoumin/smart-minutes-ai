import { useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { downloadBlob } from './downloadBlob';
import { MeetingBackupError, meetingBackupActions, type MeetingBackupActions } from './meetingBackup';

export function MeetingBackupControls({ actions = meetingBackupActions }: { actions?: MeetingBackupActions }) {
    const fileInput = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState<'export' | 'import'>();
    const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>();

    const exportBackup = async () => {
        setBusy('export');
        setFeedback(undefined);
        try {
            const result = await actions.exportFile();
            downloadBlob(result.file, result.filename);
            const skipped = result.meetingsSkipped ? ` 삭제 중인 기록 ${result.meetingsSkipped}건은 건너뛰었습니다.` : '';
            setFeedback({ message: `회의록 ${result.meetings}건과 폴더 ${result.folders}개를 백업 파일로 준비했습니다.${skipped}` });
        } catch (error) {
            setFeedback({ message: error instanceof MeetingBackupError ? error.message : '회의록 백업 파일을 만들지 못했습니다. 다시 시도해 주세요.', error: true });
        } finally {
            setBusy(undefined);
        }
    };

    const importBackup = async (file: File) => {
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
        }
    };

    return (
        <details className="meeting-archive-backup">
            <summary>회의록 백업</summary>
            <div className="meeting-archive-backup-panel">
                <p>백업에는 회의록과 폴더가 들어갑니다. 음성은 이 PC에 남아 있을 때 다시 재생할 수 있습니다.</p>
                <div role="group" aria-label="회의록 백업 작업" className="flex flex-wrap gap-2">
                    <button type="button" className="btn btn-outline" disabled={Boolean(busy)} onClick={() => void exportBackup()}>
                        <Download size={16} aria-hidden="true" />{busy === 'export' ? '준비 중' : '내보내기'}
                    </button>
                    <button type="button" className="btn btn-outline" disabled={Boolean(busy)} onClick={() => fileInput.current?.click()}>
                        <Upload size={16} aria-hidden="true" />{busy === 'import' ? '가져오는 중' : '가져오기'}
                    </button>
                    <input ref={fileInput} type="file" accept=".json,application/json" aria-label="회의록 백업 파일" hidden onChange={event => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = '';
                        if (file && !busy) void importBackup(file);
                    }} />
                </div>
                <div>
                    <div role="status">{!feedback?.error && feedback?.message}</div>
                    <div role="alert">{feedback?.error && feedback.message}</div>
                </div>
            </div>
        </details>
    );
}
