const publicOrigin = 'https://nifs-lmo.pages.dev';

export default {
    async fetch(request, env) {
        // Do not expose production through branch or deployment preview domains.
        if (new URL(request.url).origin !== publicOrigin) {
            return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
        }
        // Preserve the same-origin review check and stream large R2 downloads.
        return env.BAROROK.fetch(request);
    },
};
