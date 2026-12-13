import { AlertTriangle, CheckCircle2, Download, Info, Loader2 } from 'lucide-react';

interface UpdateSummaryProps {
    state: 'checking' | 'available' | 'required' | 'current' | 'unknown' | 'finished';
    installed?: string;
    latest?: string;
    desktop?: boolean;
}

export function UpdateSummary({ state, installed, latest, desktop }: UpdateSummaryProps) {
    const ready = state === 'available' || state === 'required';
    const titles = {
        checking: '새 버전을 확인하고 있습니다.',
        available: '새 버전이 있습니다.',
        required: '새 분석을 시작하려면 업데이트가 필요합니다.',
        current: '새로 받을 업데이트가 없습니다.',
        unknown: installed ? '새 버전 정보를 확인할 수 없습니다.' : '설치 버전을 확인할 수 없습니다.',
        finished: '업데이트가 끝났습니다.',
    };
    const Icon = state === 'checking' ? Loader2 : state === 'required' ? AlertTriangle
        : state === 'available' ? Download : state === 'unknown' ? Info : CheckCircle2;
    const note = ready ? '기존 회의록·설정·모델은 유지됩니다.'
        : state !== 'unknown' ? null
        : desktop ? '잠시 후 다시 확인해 주세요.'
        : installed ? '작업을 저장한 뒤 페이지를 새로고침해 주세요.' : '이 PC에서 연결 프로그램이 실행 중인지 확인해 주세요.';
    return <section className="space-y-3" id="update-guide-description" role="status" aria-atomic="true">
        <div className="flex items-start gap-2">
            <Icon size={18} aria-hidden="true" className={'mt-0.5 shrink-0 ' + (state === 'checking' ? 'animate-spin' :
                state === 'required' ? 'text-[var(--status-warning-fg)]' : state === 'unknown' ? 'text-muted-foreground' : 'text-primary')} />
            <div>
                <p className="font-semibold">{titles[state]}</p>
                {note && <p className="text-muted-foreground">{note}</p>}
            </div>
        </div>
        {installed && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-[var(--radius-card)] border border-border px-4 py-2.5 tabular-nums">
            <dt className="text-muted-foreground">{desktop ? '설치본' : '설치 버전'}</dt>
            <dd className="break-all text-right">{installed}</dd>
            {ready && latest && <>
                <dt className="text-muted-foreground">새 버전</dt>
                <dd className="break-all text-right font-semibold text-primary">{latest}</dd>
            </>}
        </dl>}
    </section>;
}
