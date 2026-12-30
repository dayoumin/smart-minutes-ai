import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Plus, Save, Trash2, X } from 'lucide-react';
import { Button, TooltipIconButton, Input } from './components/common';
import {
    MAX_MEETING_KEY_TERMS,
    meetingKeyTermsError,
    normalizeMeetingKeyTerms,
    type TermGlossary,
    type TermGlossaryEntry,
} from './meetingKnowledge';

interface TermGlossaryDialogProps {
    glossary?: TermGlossary;
    onClose: () => void;
    onSave: (glossary: TermGlossary) => void;
    onDelete: (id: string) => void;
}

export function TermGlossaryDialog({ glossary, onClose, onSave, onDelete }: TermGlossaryDialogProps) {
    const titleId = useId();
    const descriptionId = useId();
    const nameId = useId();
    const dialogRef = useRef<HTMLDialogElement>(null);
    const termRefs = useRef<(HTMLInputElement | null)[]>([]);
    const addButtonRef = useRef<HTMLButtonElement>(null);
    const deleteTriggerRef = useRef<HTMLButtonElement>(null);
    const cancelDeleteRef = useRef<HTMLButtonElement>(null);
    const focusAddedTerm = useRef(false);
    const removedIndex = useRef<number | null>(null);
    const focusAfterDeleteToggle = useRef(false);
    const [id] = useState(() => glossary && !glossary.builtIn ? glossary.id : crypto.randomUUID());
    const [name, setName] = useState(() => glossary?.builtIn ? `${glossary.name} 복사본` : glossary?.name ?? '');
    const [entries, setEntries] = useState<TermGlossaryEntry[]>(() => glossary?.entries ?? []);
    const [error, setError] = useState('');
    const [confirmDelete, setConfirmDelete] = useState(false);
    const title = glossary?.builtIn ? '용어집 복제' : glossary ? '용어집 편집' : '새 용어집';

    useEffect(() => {
        const dialog = dialogRef.current;
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialog?.showModal();
        return () => {
            dialog?.close();
            // React runs this cleanup after the dialog has left the page, so close() can no longer
            // restore focus itself. Return it to the opener unless the parent already moved it.
            const active = document.activeElement;
            if (opener?.isConnected && (!active || active === document.body || dialog?.contains(active))) {
                opener.focus();
            }
        };
    }, []);

    useLayoutEffect(() => {
        if (focusAddedTerm.current) {
            focusAddedTerm.current = false;
            termRefs.current[entries.length - 1]?.focus();
        } else if (removedIndex.current !== null) {
            const next = Math.min(removedIndex.current, entries.length - 1);
            removedIndex.current = null;
            (termRefs.current[next] ?? addButtonRef.current)?.focus();
        }
    }, [entries.length]);

    useEffect(() => {
        if (!focusAfterDeleteToggle.current) return;
        focusAfterDeleteToggle.current = false;
        (confirmDelete ? cancelDeleteRef : deleteTriggerRef).current?.focus();
    }, [confirmDelete]);

    const toggleDeleteConfirmation = (next: boolean) => {
        focusAfterDeleteToggle.current = true;
        setError('');
        setConfirmDelete(next);
    };

    const addTerm = () => {
        focusAddedTerm.current = true;
        setEntries(current => [...current, { id: crypto.randomUUID(), canonical: '', use: 'summary', active: true }]);
    };

    const save = () => {
        const nextEntries = entries.map(entry => ({
            ...entry,
            canonical: normalizeMeetingKeyTerms([entry.canonical])[0] ?? '',
        }));
        const terms = nextEntries.map(entry => entry.canonical);
        const issue = !name.trim() ? '이름을 입력해 주세요.'
            : terms.includes('') ? '비어 있는 용어를 입력하거나 삭제해 주세요.'
                : new Set(terms).size !== terms.length ? '같은 용어는 한 번만 넣어 주세요.'
                    : meetingKeyTermsError(terms);
        if (issue) {
            setError(issue);
            return;
        }
        const next: TermGlossary = {
            ...glossary,
            id,
            name: name.trim(),
            category: glossary?.category || '회의',
            entries: nextEntries,
            builtIn: false,
        };
        try {
            onSave(next);
        } catch {
            setError('용어집을 저장할 수 없습니다. 브라우저의 저장 공간과 권한을 확인해 주세요.');
            return;
        }
    };

    const removeGlossary = () => {
        try {
            onDelete(id);
        } catch {
            setError('용어집을 삭제할 수 없습니다. 브라우저의 저장 공간과 권한을 확인해 주세요.');
            return;
        }
    };

    return createPortal(
        <dialog ref={dialogRef} className="app-dialog glossary-dialog glossary-editor" aria-labelledby={titleId}
            aria-describedby={confirmDelete ? descriptionId : undefined}
            // React passes cancel up through portals: a dialog that opened this one must not close as well.
            onCancel={event => {
                event.preventDefault();
                event.stopPropagation();
                if (confirmDelete) toggleDeleteConfirmation(false);
                else onClose();
            }}
            onKeyDown={event => {
                if (event.key === 'Tab' || event.key === 'Escape') event.stopPropagation();
            }}>
            <h2 id={titleId} className="app-dialog-title">{confirmDelete ? '용어집 삭제' : title}</h2>
            {confirmDelete ? <div className="app-dialog-form">
                <div id={descriptionId} className="glossary-dialog-body">
                    <p className="font-medium [overflow-wrap:anywhere]">‘{glossary?.name}’ 용어집을 삭제할까요?</p>
                    <p className="text-sm text-muted-foreground">삭제한 용어집은 복구할 수 없습니다.<br />회의에 추가한 용어는 남습니다.</p>
                </div>
                {error && <p className="app-dialog-error" role="alert">{error}</p>}
                <div className="app-dialog-actions">
                    <Button ref={cancelDeleteRef} variant="ghost" onClick={() => toggleDeleteConfirmation(false)}>
                        <ArrowLeft size={16} aria-hidden="true" />돌아가기
                    </Button>
                    <Button className="app-dialog-danger" onClick={removeGlossary}><Trash2 size={16} aria-hidden="true" />삭제</Button>
                </div>
            </div> :
            <form className="app-dialog-form" onSubmit={event => {
                event.preventDefault();
                save();
            }} onKeyDown={event => {
                if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault();
            }}>
                <div className="glossary-dialog-body">
                    <div className="flex items-center gap-3">
                        <label htmlFor={nameId} className="app-dialog-label w-7 shrink-0">이름</label>
                        <Input id={nameId} className="min-w-0 flex-1" value={name} onChange={event => { setName(event.target.value); setError(''); }} />
                    </div>
                    <fieldset className="glossary-dialog-terms">
                        <legend>용어</legend>
                        {entries.map((entry, index) => (
                            <div key={entry.id} className="glossary-dialog-row">
                                <Input ref={element => { termRefs.current[index] = element; }}
                                    aria-label={`용어 ${index + 1}`} value={entry.canonical}
                                    onChange={event => {
                                        setEntries(current => current.map(item => item.id === entry.id
                                            ? { ...item, canonical: event.target.value } : item));
                                        setError('');
                                    }} />
                                <TooltipIconButton variant="ghost" tooltip="용어 삭제" allowEscapeThrough aria-label={`용어 ${index + 1} 삭제`} icon={<X size={16} />}
                                    onClick={() => {
                                        removedIndex.current = index;
                                        setEntries(current => current.filter(item => item.id !== entry.id));
                                        setError('');
                                    }} />
                            </div>
                        ))}
                        <Button ref={addButtonRef} variant="outline" type="button" disabled={entries.length >= MAX_MEETING_KEY_TERMS}
                            onClick={addTerm}><Plus size={16} aria-hidden="true" />용어 추가</Button>
                    </fieldset>
                </div>
                {error && <p className="app-dialog-error" role="alert">{error}</p>}
                <div className="app-dialog-actions">
                    {glossary && !glossary.builtIn && (
                        <Button ref={deleteTriggerRef} className="glossary-delete-trigger" variant="ghost" type="button" onClick={() => toggleDeleteConfirmation(true)}>
                            <Trash2 size={16} aria-hidden="true" />삭제
                        </Button>
                    )}
                    <Button variant="outline" type="button" onClick={onClose}><X size={15} aria-hidden="true" />취소</Button>
                    <Button type="submit"><Save size={16} aria-hidden="true" />저장</Button>
                </div>
            </form>}
        </dialog>,
        document.body,
    );
}
