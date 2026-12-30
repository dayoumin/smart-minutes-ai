import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Pencil, Plus, Save, X } from 'lucide-react';
import { Button } from './components/common';
import { TermGlossaryDialog } from './TermGlossaryDialog';
import {
    deleteTermGlossary,
    getGlossaryTerms,
    listTermGlossaries,
    meetingKeyTermsError,
    normalizeMeetingKeyTerms,
    saveTermGlossary,
    type TermGlossary,
} from './meetingKnowledge';

interface KeyTermsDialogProps {
    initialTerms: string[];
    onClose: () => void;
    /** Throws when the meeting cannot be saved; the dialog stays open with a message. */
    onSave: (terms: string[]) => Promise<void> | void;
}

/**
 * The meeting's key terms, a spelling reference for 기록 정리 only (2026-12-07): they are not sent to speech
 * recognition, so they are edited where the summary is made rather than before the analysis.
 */
export function KeyTermsDialog({ initialTerms, onClose, onSave }: KeyTermsDialogProps) {
    const titleId = useId();
    const descriptionId = useId();
    const inputId = useId();
    const errorId = useId();
    const dialogRef = useRef<HTMLDialogElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const glossarySelectRef = useRef<HTMLSelectElement>(null);
    const [terms, setTerms] = useState(() => normalizeMeetingKeyTerms(initialTerms));
    const [draft, setDraft] = useState('');
    const [glossaries, setGlossaries] = useState(listTermGlossaries);
    const [selectedGlossaryId, setSelectedGlossaryId] = useState('');
    const [editingGlossary, setEditingGlossary] = useState<TermGlossary | null | undefined>(undefined);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    const selectedGlossary = glossaries.find(glossary => glossary.id === selectedGlossaryId);
    // A trailing comma can become a numeric separator as the user types, but it is not part of a committed term.
    const pending = draft.replace(/,\s*$/, '').trim();
    const submitted = useMemo(() => normalizeMeetingKeyTerms([...terms, pending]), [pending, terms]);
    const issue = meetingKeyTermsError(submitted) ?? '';
    const shownError = error || issue;

    useEffect(() => {
        const dialog = dialogRef.current;
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialog?.showModal();
        inputRef.current?.focus();
        return () => {
            dialog?.close();
            const active = document.activeElement;
            if (opener?.isConnected && (!active || active === document.body || dialog?.contains(active))) {
                opener.focus();
            }
        };
    }, []);

    const addTerms = (values: string[]) => {
        setTerms(current => normalizeMeetingKeyTerms([...current, ...values]));
        setError('');
    };
    const removeTerm = (term: string) => {
        setTerms(current => current.filter(item => item !== term));
        setError('');
    };
    const commitDraft = () => {
        if (pending) addTerms([pending]);
        setDraft('');
    };
    const addGlossary = (glossary?: TermGlossary) => {
        setSelectedGlossaryId(glossary?.id ?? '');
        if (glossary) addTerms(getGlossaryTerms(glossary));
    };
    const handleSaveGlossary = (glossary: TermGlossary) => {
        saveTermGlossary(glossary);
        setGlossaries(listTermGlossaries());
        addGlossary(glossary);
        setEditingGlossary(undefined);
    };
    const handleDeleteGlossary = (id: string) => {
        deleteTermGlossary(id);
        setGlossaries(listTermGlossaries());
        setSelectedGlossaryId('');
        setEditingGlossary(undefined);
        window.requestAnimationFrame(() => glossarySelectRef.current?.focus());
    };

    const save = async () => {
        if (issue) {
            inputRef.current?.focus();
            return;
        }
        setSaving(true);
        try {
            await onSave(submitted);
        } catch {
            setError('주요 용어를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.');
            setSaving(false);
        }
    };

    return createPortal(
        <dialog ref={dialogRef} className="app-dialog glossary-dialog key-terms-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}
            onCancel={event => {
                event.preventDefault();
                // A nested glossary dialog's Escape is its own.
                if (event.target === event.currentTarget && !saving) onClose();
            }}
            onKeyDown={event => {
                if (event.key === 'Tab' || event.key === 'Escape') event.stopPropagation();
            }}>
            <h2 id={titleId} className="app-dialog-title">주요 용어</h2>
            <p id={descriptionId} className="app-dialog-description">
                기관명·사업명처럼 표기를 맞춰야 하는 말을 넣으면 정리할 때 참고합니다. 다음 정리부터 반영됩니다.
            </p>
            <form className="app-dialog-form" onSubmit={event => {
                event.preventDefault();
                void save();
            }}>
                <label htmlFor={inputId} className="app-dialog-label">용어</label>
                <div className={`input-field writer-term-input ${saving ? 'writer-term-input-disabled' : ''}`}>
                    {terms.map(term => (
                        <span key={term} className="writer-term-chip">
                            <span className="writer-term-chip-label">{term}</span>
                            <button
                                type="button"
                                aria-label={`${term} 용어 삭제`}
                                onClick={() => {
                                    removeTerm(term);
                                    // The chip and its button go away; keep the keyboard in the term box.
                                    inputRef.current?.focus();
                                }}
                                disabled={saving}
                            >
                                <X size={12} aria-hidden="true" />
                            </button>
                        </span>
                    ))}
                    <input
                        ref={inputRef}
                        id={inputId}
                        value={draft}
                        aria-invalid={Boolean(shownError)}
                        aria-describedby={shownError ? errorId : undefined}
                        onChange={event => {
                            const input = event.target.value;
                            setError('');
                            if ((event.nativeEvent as InputEvent).isComposing) {
                                setDraft(input);
                                return;
                            }
                            // Keep numeric separators such as the comma in 1,000톤.
                            const parts = input.split(/(?<!\d),|(?<=\d),(?!\d|$)|[\r\n]/);
                            const rest = parts.pop() ?? '';
                            if (parts.length > 0) addTerms(parts);
                            setDraft(rest);
                        }}
                        onKeyDown={event => {
                            // Korean input composes syllables; Enter during composition only finishes the syllable.
                            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                            if (event.key === 'Enter') {
                                event.preventDefault();
                                commitDraft();
                            } else if (event.key === 'Backspace' && !draft && terms.length > 0) {
                                event.preventDefault();
                                removeTerm(terms[terms.length - 1]);
                            }
                        }}
                        onBlur={commitDraft}
                        placeholder={terms.length > 0 ? '' : '예: 연근해 자원조사, 수산과학원'}
                        disabled={saving}
                    />
                </div>
                {shownError && <p id={errorId} className="app-dialog-error" role="alert">{shownError}</p>}
                <div className="writer-glossary-actions">
                    <select ref={glossarySelectRef} aria-label="용어집" className="input-field"
                        value={selectedGlossaryId} disabled={saving}
                        onChange={event => addGlossary(glossaries.find(item => item.id === event.target.value))}>
                        <option value="">용어집에서 추가</option>
                        {glossaries.map(glossary => <option key={glossary.id} value={glossary.id}>{glossary.name}</option>)}
                    </select>
                    <Button type="button" variant="outline" disabled={saving}
                        onClick={() => setEditingGlossary(null)}><Plus size={15} aria-hidden="true" />새 용어집</Button>
                    <Button type="button" variant="outline" disabled={saving || !selectedGlossary}
                        onClick={() => setEditingGlossary(selectedGlossary)}>
                        {selectedGlossary?.builtIn ? <Copy size={15} aria-hidden="true" /> : <Pencil size={15} aria-hidden="true" />}
                        {selectedGlossary?.builtIn ? '용어집 복제' : '용어집 편집'}
                    </Button>
                </div>
                <div className="app-dialog-actions">
                    <Button variant="outline" type="button" onClick={onClose} disabled={saving}><X size={15} aria-hidden="true" />취소</Button>
                    <Button type="submit" disabled={saving}><Save size={16} aria-hidden="true" />저장</Button>
                </div>
            </form>
            {editingGlossary !== undefined && (
                <TermGlossaryDialog glossary={editingGlossary ?? undefined} onClose={() => setEditingGlossary(undefined)}
                    onSave={handleSaveGlossary} onDelete={handleDeleteGlossary} />
            )}
        </dialog>,
        document.body,
    );
}
