import { Loader2, Square } from 'lucide-react';
import { useEffect, useRef } from 'react';

const shownCues = new WeakSet<object>();

export function DownloadStopIcon({ size = 16, busy = false, cue }: {
    size?: number; busy?: boolean; cue?: object | null;
}) {
    const icon = useRef<HTMLSpanElement>(null);
    const mountCue = useRef({});
    useEffect(() => {
        const activeCue = cue === undefined ? mountCue.current : cue;
        if (activeCue === null || shownCues.has(activeCue)) return;
        shownCues.add(activeCue);
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        icon.current?.animate([
            { transform: 'scale(1)' },
            { transform: 'scale(1.16)' },
            { transform: 'scale(1)' },
        ], { duration: 360, easing: 'ease-in-out' });
    }, [cue]);
    return <span ref={icon} className="download-stop-symbol inline-flex shrink-0" aria-hidden="true">
        {busy ? <Loader2 size={size} className="animate-spin" /> : <Square size={size} />}
    </span>;
}
