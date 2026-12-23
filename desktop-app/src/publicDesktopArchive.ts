import { DESKTOP_RELEASE_ORIGIN, type DesktopRelease } from './desktopRelease.ts';

/** Request only the published new-install ZIP, using no application credentials. */
export function requestDesktopInstallArchive(release: DesktopRelease, signal: AbortSignal): Promise<Response> {
    const url = `${DESKTOP_RELEASE_ORIGIN}/downloads/lmo_audio_install_${release.commit}.zip`;
    if (!/^[a-f0-9]{40}$/.test(release.commit) || release.downloadUrl !== url) {
        return Promise.reject(new Error('Invalid desktop install download address.'));
    }
    return fetch(url, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
    });
}
