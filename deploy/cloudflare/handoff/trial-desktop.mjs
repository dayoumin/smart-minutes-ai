import app, { serveDesktopDownload } from '../src/index.ts';

// The non-activated trial bundle and the authenticated promotion check use the
// same download handler. No storage prefix or descriptor comes from the client.
export function trialDownload(request, bucket, publication, kind) {
    const RELEASES = {
        head: key => bucket.head(`trial-downloads/${key}`),
        get: (key, options) => bucket.get(`trial-downloads/${key}`, options),
    };
    return serveDesktopDownload(request, { RELEASES }, publication, kind);
}

export default {
    fetch(request, env) {
        const path = new URL(request.url).pathname;
        const install = path === '/downloads/desktop-install-beta.json' || path.startsWith('/downloads/lmo_audio_install_');
        const update = path === '/downloads/desktop-beta.json' || path.startsWith('/downloads/lmo_audio_update_');
        if (!install && !update) return app.fetch(request, env);
        const kind = install ? 'install' : 'update';
        return trialDownload(request, env.RELEASES, JSON.parse(env.TRIAL_DESKTOP)[kind], kind);
    },
};
