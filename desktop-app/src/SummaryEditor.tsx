import { useEffect, useRef, useState } from 'react';
import { Pencil, Plus, Save, Trash2, X } from 'lucide-react';
import { Button, IconButton } from './components/common';
import type { MeetingRecord, SummaryDraft as Draft, SummaryRevision } from './meetingRepository';

export function SummaryEditor({ meeting, source, revision, onCancel, onSave, onDirty }: {
    meeting: MeetingRecord;
    revision?: SummaryRevision;
    source: 'empty' | 'ai' | 'user';
    onCancel: () => void;
    onSave: (draft: Draft) => Promise<void>;
    onDirty: (dirty: boolean) => void;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [initial] = useState<Draft>(() => {
        if (source === 'empty') return { summary: '', decisions: [], actions: [] };
        const base = revision ?? meeting;
        return { summary: base.summary, decisions: base.decisions ?? [], actions: base.actions ?? [] };
    });
    const [draft, setDraft] = useState(initial);
    const [saving, setSaving] = useState(false);
    const [discard, setDiscard] = useState(false);
    const [error, setError] = useState('');
    const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
    const canSave = Boolean(revision || source === 'ai' || dirty);
    useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
    useEffect(() => {
        const node = dialog.current!;
        const opener = document.activeElement;
        node.showModal();
        node.querySelector('textarea')?.focus();
        return () => {
            node.close();
            if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
                opener.focus();
            }
        };
    }, []);
    const cancel = () => {
        if (saving) return;
        if (discard) setDiscard(false);
        else if (dirty) setDiscard(true);
        else onCancel();
    };
    const save = async () => {
        if (saving || !canSave || discard) return;
        if (!draft.summary.trim()) return setError('전체 요약을 입력해 주세요.');
        if ([...draft.decisions, ...draft.actions].some(item => !item.trim())) {
            return setError('빈 항목에 내용을 입력하거나 해당 항목을 삭제해 주세요.');
        }
        setSaving(true);
        try {
            await onSave(draft);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : '저장하지 못했습니다. 다시 시도해 주세요.');
            setSaving(false);
        }
    };
    return (
        <dialog ref={dialog} className="app-dialog summary-editor" aria-labelledby="summary-editor-title"
            onCancel={event => { event.preventDefault(); cancel(); }}>
            <h2 className="app-dialog-title" id="summary-editor-title">{source === 'empty' ? '전체 요약 직접 작성' : '전체 요약 편집'}</h2>
            <p className="app-dialog-description" role="status">{revision
                ? '선택한 내용을 새 사용자 작성본으로 저장합니다. 저장 전 내용은 요약 이력에서 다시 열 수 있습니다.'
                : source === 'ai'
                    ? '저장하면 사용자 작성본이 생깁니다. AI 작성본은 그대로 남습니다.'
                    : '사용자 작성본은 기록 정리 파일과 새 보고서에 우선 반영됩니다.'}</p>
            <div className="summary-editor-body" inert={saving || discard} onInput={() => setError('')}>
                <label className="app-dialog-label">전체 요약
                    <textarea className="input-field mt-2" rows={5} value={draft.summary}
                        onChange={event => setDraft({ ...draft, summary: event.target.value })} />
                </label>
                {(['decisions', 'actions'] as const).map(key => {
                    const label = key === 'decisions' ? '결정사항' : '할 일';
                    const items = draft[key];
                    const update = (values: string[]) => {
                        setError('');
                        setDraft({ ...draft, [key]: values });
                    };
                    return <section key={key} aria-label={label}>
                        <div className="flex items-center justify-between">
                            <h3 className="app-dialog-label">{label}</h3>
                            <Button variant="ghost" aria-label={label + ' 추가'} onClick={() => {
                                update([...items, '']);
                                requestAnimationFrame(() => dialog.current?.querySelector<HTMLTextAreaElement>(
                                    '[aria-label="' + label + ' ' + (items.length + 1) + '"]')?.focus());
                            }}><Plus size={16} />추가</Button>
                        </div>
                        {items.map((text, index) => (
                            <div key={index} className="flex items-start gap-2 mt-2">
                                <textarea className="input-field flex-1" rows={2} aria-label={label + ' ' + (index + 1)}
                                    value={text} onChange={event => update(items.map((item, i) => i === index ? event.target.value : item))} />
                                <IconButton aria-label={label + ' ' + (index + 1) + ' 삭제'} title={label + ' 삭제'}
                                    icon={<Trash2 size={16} />} onClick={() => update(items.filter((_, i) => i !== index))} />
                            </div>
                        ))}
                    </section>;
                })}
            </div>
            {error && <p className="app-dialog-error" role="alert">{error}</p>}
            {discard ? <div className="app-dialog-actions items-center">
                <span className="mr-auto text-sm" role="alert">저장하지 않은 변경을 버릴까요?</span>
                <Button variant="outline" ref={node => { node?.focus(); }} onClick={cancel}><Pencil size={16} aria-hidden="true" />계속 편집</Button>
                <Button onClick={onCancel}><Trash2 size={16} aria-hidden="true" />변경 버리기</Button>
            </div> : <div className="app-dialog-actions">
                <Button variant="outline" disabled={saving} onClick={cancel}><X size={16} aria-hidden="true" />취소</Button>
                <Button disabled={saving || !canSave} onClick={save}><Save size={16} aria-hidden="true" />{saving ? '저장 중…' : revision ? '새 버전 저장' : '저장'}</Button>
            </div>}
        </dialog>
    );
}
