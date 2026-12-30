import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef, useState } from 'react';
import { ArrowLeft, Copy, Download, Mail, Menu, X } from 'lucide-react';
import { expect, userEvent, within } from 'storybook/test';
import { SelectionActions, TooltipIconButton } from '../src/components/common';
import { OllamaModelSearch } from '../src/OllamaModelSearch';

const meta = {
    id: 'common-icon-action', title: 'Common/설명 있는 아이콘 버튼', component: TooltipIconButton,
    args: { 'aria-label': 'AI 모델 받기', tooltip: 'AI 모델 받기', icon: <Download size={16} aria-hidden="true" /> },
} satisfies Meta<typeof TooltipIconButton>;
export default meta;
type Story = StoryObj<typeof meta>;
export const DownloadAction: Story = {
    name: '모델 받기 · 테두리 없는 기본형과 키보드 설명',
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const page = within(canvasElement.ownerDocument.body);
        const button = canvas.getByRole('button', { name: 'AI 모델 받기' });
        await expect(button).toHaveClass('btn-ghost');
        await expect(button).not.toHaveClass('btn-outline');
        await userEvent.tab();
        await expect(button).toHaveFocus();
        await expect(await page.findByRole('tooltip')).toHaveTextContent('AI 모델 받기');
        await userEvent.keyboard('{Escape}');
        await expect(page.queryByRole('tooltip')).not.toBeInTheDocument();
    },
};
export const Contact: Story = { name: '문의', args: { 'aria-label': '문의 연락처 보기', tooltip: '문의', icon: <Mail size={16} aria-hidden="true" /> } };
export const Disabled: Story = { name: '받기 불가', args: { disabled: true } };

export const Selection: Story = {
    name: '목록 선택 · 삭제와 취소',
    render: () => <SelectionActions target="회의록" hasSelection onDelete={() => undefined} onCancel={() => undefined} />,
};

const SearchExample = () => {
    const input = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState('');
    const [submissions, setSubmissions] = useState(0);
    return <div className="w-72 max-w-full space-y-2">
        <OllamaModelSearch value={query} inputRef={input} onChange={setQuery} searching={false}
            onSearch={() => setSubmissions(count => count + 1)} />
        <output role="status">검색 실행 {submissions}회</output>
    </div>;
};

export const SearchSubmit: Story = {
    name: '검색 · Enter와 버튼',
    render: () => <SearchExample />,
};

export const NavigationAndCopy: Story = {
    name: '메뉴·닫기·뒤로·복사',
    render: () => <div className="flex gap-2">
        <TooltipIconButton variant="ghost" className="h-9 w-9" aria-label="메뉴" tooltip="메뉴 열기" icon={<Menu size={18} aria-hidden="true" />} />
        <TooltipIconButton variant="ghost" className="h-9 w-9" aria-label="메뉴 닫기" tooltip="메뉴 닫기" allowEscapeThrough icon={<X size={18} aria-hidden="true" />} />
        <TooltipIconButton variant="ghost" className="h-9 w-9" aria-label="설정으로 돌아가기" tooltip="설정으로 돌아가기" icon={<ArrowLeft size={18} aria-hidden="true" />} />
        <TooltipIconButton className="h-9 w-9" aria-label="대화록 복사" tooltip="대화록 복사" icon={<Copy size={16} aria-hidden="true" />} />
    </div>,
};
