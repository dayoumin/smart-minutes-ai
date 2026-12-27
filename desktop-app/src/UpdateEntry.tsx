import { Download } from 'lucide-react';
import { useUpdateControls } from './UpdateContext';

export const UpdateEntry = ({ compact = false }: { compact?: boolean }) => {
    const { available, openGuide } = useUpdateControls();
    // Without a new version there is nothing for the user to do.
    if (!available) return null;
    const label = '새 업데이트 안내';
    return <button type="button" data-update-entry data-no-engine-resume="" className={`relative ${compact ? 'sidebar-rail-button' : 'sidebar-utility-button'}`}
        aria-label={label} title={label} onClick={() => openGuide()}>
        <Download size={compact ? 18 : 15} aria-hidden="true" />
        {!compact && '업데이트'}
        <span className="sidebar-rail-dot" aria-hidden="true" />
    </button>;
};
