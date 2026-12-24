import React from 'react';
import { ChevronDown, FolderCheck, Trash2, TriangleAlert } from 'lucide-react';
import { LOCAL_ENGINE_APP_NAME, LOCAL_ENGINE_DATA_FOLDER, LOCAL_ENGINE_MODELS_FOLDER } from './localEngineRemoval';

/** Guidance only: a web page cannot uninstall a Windows program or delete its data folder. */
export const LocalEngineRemovalGuide: React.FC = () => (
    <details
        className="settings-list settings-engine-removal"
        onToggle={event => { if (event.currentTarget.open) event.currentTarget.scrollIntoView({ block: 'nearest' }); }}
    >
        <summary>
            <span className="settings-row-title">연결 프로그램 제거 방법</span>
            <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <dl className="settings-removal-outcome">
            <div>
                <dt><Trash2 size={18} aria-hidden="true" />지워짐</dt>
                <dd>프로그램</dd>
            </div>
            <div>
                <dt><FolderCheck size={18} aria-hidden="true" />남음</dt>
                <dd>모델, 분석 결과, 음성, 설정</dd>
                <dd>회의록(이 브라우저에 저장)</dd>
            </div>
        </dl>
        <dl className="settings-removal-places">
            <dt>제거 방법</dt>
            <dd>Windows 설정 &gt; 앱 &gt; 설치된 앱에서 ‘{LOCAL_ENGINE_APP_NAME}’ 제거</dd>
            <dt>자료 폴더</dt>
            <dd><code>{LOCAL_ENGINE_DATA_FOLDER}</code></dd>
            <dt>공간 비우기</dt>
            <dd>제거한 뒤 자료 폴더의 {LOCAL_ENGINE_MODELS_FOLDER} 폴더만 삭제</dd>
        </dl>
        <p><TriangleAlert size={16} aria-hidden="true" />자료 폴더를 모두 지우면 분석 결과와 음성을 복구할 수 없습니다.</p>
    </details>
);
