import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { TermGlossaryDialog } from '../src/TermGlossaryDialog';
import { Button } from '../src/components/common';
import type { TermGlossary } from '../src/meetingKnowledge';

const fixture: TermGlossary = {
    id: 'glossary-fixture', name: '기술 회의', category: '회의',
    entries: [{ id: 'term-fixture', canonical: '1,000톤', use: 'summary', active: true }],
};

function GlossaryExample({ failSave }: { failSave: boolean }) {
    const [open, setOpen] = useState(false);
    const [glossary, setGlossary] = useState<TermGlossary | undefined>(fixture);
    const close = () => setOpen(false);
    return <>
        <Button onClick={() => setOpen(true)}>{glossary ? '용어집 편집' : '새 용어집'}</Button>
        {open && <TermGlossaryDialog glossary={glossary} onClose={close} onSave={next => {
            if (failSave) throw new Error('Fixture storage error');
            setGlossary(next);
            close();
        }} onDelete={() => { setGlossary(undefined); close(); }} />}
    </>;
}

const meta = {
    id: 'common-term-glossary-dialog',
    title: 'Common/용어집',
    component: GlossaryExample,
    args: { failSave: false },
} satisfies Meta<typeof GlossaryExample>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Edit: Story = {};
export const DeleteConfirmation: Story = {
    name: '삭제 확인',
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByRole('button', { name: '용어집 편집' }));
        const body = within(canvasElement.ownerDocument.body);
        const editor = await body.findByRole('dialog', { name: '용어집 편집' });
        await userEvent.click(within(editor).getByRole('button', { name: '삭제' }));
        const confirmation = await body.findByRole('dialog', { name: '용어집 삭제' });
        await expect(within(confirmation).getByRole('button', { name: '돌아가기' })).toHaveFocus();
    },
};
export const SaveFailure: Story = { name: '저장 실패', args: { failSave: true } };
