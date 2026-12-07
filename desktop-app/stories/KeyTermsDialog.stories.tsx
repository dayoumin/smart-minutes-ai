import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { KeyTermsDialog } from '../src/KeyTermsDialog';
import { Button } from '../src/components/common';

// The real 기록 정리 entry: a button that names the saved count and opens the dialog.
function KeyTermsExample({ initialTerms, failSave }: { initialTerms: string[]; failSave: boolean }) {
    const [open, setOpen] = useState(false);
    const [terms, setTerms] = useState(initialTerms);
    return <>
        <Button variant="outline" className="detail-key-terms-button" onClick={() => setOpen(true)} aria-haspopup="dialog">
            {terms.length > 0 ? `주요 용어 ${terms.length}개` : '주요 용어'}
        </Button>
        {open && <KeyTermsDialog initialTerms={terms} onClose={() => setOpen(false)} onSave={next => {
            if (failSave) throw new Error('Fixture storage error');
            setTerms(next);
            setOpen(false);
        }} />}
    </>;
}

const meta = {
    id: 'common-key-terms-dialog',
    title: 'Common/주요 용어',
    component: KeyTermsExample,
    args: { initialTerms: [], failSave: false },
} satisfies Meta<typeof KeyTermsExample>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = { name: '비어 있음' };
export const WithTerms: Story = { name: '저장된 용어', args: { initialTerms: ['수산과학원', '연근해 자원조사', '1,000톤'] } };
export const SaveFailure: Story = { name: '저장 실패', args: { initialTerms: ['수산과학원'], failSave: true } };
