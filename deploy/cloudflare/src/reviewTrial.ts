import { isBuildTimestamp, isReviewReleaseVersion } from '../../../desktop-app/src/desktopRelease.ts';

// Private R2 grant is published only after verifying the uploaded installer.
const grantKey = 'private/review-test/grant.json';
const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
export const reviewTrialMetadataHeaders = ['X-Review-Trial-Bytes', 'X-Review-Trial-Version', 'X-Review-Trial-Built-At'] as const;
const unavailable = () => new Response('테스트 다운로드를 사용할 수 없습니다.', { status: 404, headers: privateHeaders });

export async function serveTrial(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.search || url.protocol !== 'https:') return unavailable();
    const statusOnly = request.method === 'HEAD';
    if (!statusOnly && request.method !== 'POST') return unavailable();
    if (!statusOnly && (request.headers.get('origin') !== url.origin
        || request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded'
        || !/^[1-9]\d{0,2}$/.test(request.headers.get('content-length') ?? ''))) return unavailable();
    try {
        const object = await env.RELEASES.get(grantKey);
        if (!object || object.size > 512) return unavailable();
        const grant = await object.json<{ sha256: string; bytes: number; etag: string; passwordHash: string; version?: string; generatedAt?: string }>();
        if (![grant.sha256, grant.passwordHash].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
            || !Number.isSafeInteger(grant.bytes) || grant.bytes <= 0) return unavailable();
        if (typeof grant.etag !== 'string' || !/^[a-f0-9]{32}$/.test(grant.etag)) return unavailable();
        const { version } = grant;
        if (version !== undefined && !isReviewReleaseVersion(version)) return unavailable();
        const filename = version === undefined ? 'LMO_Review_x64-setup.exe' : `LMO_Review_${version}_x64-setup.exe`;
        const key = 'private/review-test/' + grant.sha256 + '.exe';
        const headers = new Headers(privateHeaders);
        if (version !== undefined) headers.set('X-Review-Trial-Version', version);
        if (isBuildTimestamp(grant.generatedAt)) headers.set('X-Review-Trial-Built-At', grant.generatedAt);
        if (statusOnly) {
            const info = await env.RELEASES.head(key);
            if (!info || info.size !== grant.bytes || info.etag !== grant.etag) return unavailable();
            headers.set('X-Review-Trial-Bytes', String(info.size));
            return new Response(null, { status: 204, headers });
        }
        const password = new URLSearchParams(await request.text()).get('password') ?? '';
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password)));
        let difference = 0;
        for (let i = 0; i < digest.length; i++) {
            difference |= digest[i] ^ parseInt(grant.passwordHash.slice(2 * i, 2 * i + 2), 16);
        }
        if (difference || !/^[A-Za-z0-9_-]{7,64}$/.test(password)) {
            return new Response('비밀번호가 맞지 않습니다. 다시 입력해 주세요.', {
                status: 403, headers: { ...privateHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
            });
        }
        const file = await env.RELEASES.get(key);
        if (!file || file.size !== grant.bytes || file.etag !== grant.etag) {
            await file?.body.cancel();
            return unavailable();
        }
        headers.set('Content-Type', 'application/octet-stream');
        headers.set('Content-Length', String(file.size));
        headers.set('Content-Disposition', `attachment; filename="${filename}"`);
        return new Response(file.body, { headers });
    } catch {
        return unavailable();
    }
}
