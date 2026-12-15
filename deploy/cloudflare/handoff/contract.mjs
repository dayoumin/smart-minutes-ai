export const audience = 'https://barorok-release-handoff.ecomarin.workers.dev';
export const issuer = 'https://token.actions.githubusercontent.com';
export const partSize = 8 * 1024 * 1024;
export const desktopInstallKind = 'desktop-install.zip';
export const desktopUpdateKind = 'desktop-update.zip';
export const limits = new Map([
    ['web.zip', 64 * 1024 * 1024], ['engine.exe', 1024 * 1024 * 1024], [desktopInstallKind, 1024 * 1024 * 1024],
    [desktopUpdateKind, 1024 * 1024 * 1024],
]);
export const desktopInstallFile = commit => `lmo_audio_install_${commit}.zip`;
export const desktopUpdateFile = commit => `lmo_audio_update_${commit}.zip`;
export const isDesktopArchive = kind => kind === desktopInstallKind || kind === desktopUpdateKind;
export const desktopArchiveFile = (kind, commit) => kind === desktopUpdateKind ? desktopUpdateFile(commit) : desktopInstallFile(commit);
export const sha256Pattern = /^[a-f0-9]{64}$/;
export const sessionPattern = /^[a-f0-9-]{36}$/;
