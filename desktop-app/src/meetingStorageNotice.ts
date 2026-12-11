export interface MeetingStorageSettings {
    preserve_extracted_audio?: boolean;
    auto_delete_temp_audio?: boolean;
    auto_save_audio_copy?: boolean;
    auto_save_hwpx_copy?: boolean;
    save_original_audio_copy?: boolean;
}

export const getMeetingStorageNotice = (privacy?: MeetingStorageSettings): string => {
    if (typeof privacy?.preserve_extracted_audio !== 'boolean') {
        return '회의록은 이 PC에 저장합니다. 음성 보관과 사본 자동 저장 설정은 아직 확인되지 않았습니다.';
    }
    const details = [privacy.preserve_extracted_audio ? '회의록과 분석용 음성을 이 PC에 보관합니다.' : '회의록은 이 PC에 보관합니다.'];
    if (privacy.auto_delete_temp_audio === false) {
        details.push('임시 음성 자동 정리가 꺼져 있어 분석이 끝나도 임시 음성 파일이 남습니다.');
    } else if (!privacy.preserve_extracted_audio) {
        details.push('분석이 끝나면 분석용 임시 음성은 자동으로 정리됩니다.');
    }
    if (privacy.save_original_audio_copy) details.push('분석에 사용한 원본 파일의 사본도 보관합니다.');
    const copies: string[] = [];
    if (privacy.preserve_extracted_audio && privacy.auto_save_audio_copy) copies.push('음성');
    if (privacy.auto_save_hwpx_copy) copies.push('회의 요약 HWPX');
    if (copies.length) details.push(`다운로드 폴더에 ${copies.join(' 및 ')} 사본도 자동 저장합니다.`);
    return details.join(' ');
};
