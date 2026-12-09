import { isDeepStrictEqual } from 'node:util';
import { DESKTOP_RELEASE_ORIGIN } from '../../../desktop-app/src/desktopRelease.ts';

export async function requireUnchangedDesktopPublication(feed, publication, request = fetch) {
    const response = await request(`${DESKTOP_RELEASE_ORIGIN}${feed}`, {
        signal: AbortSignal.timeout(20_000), redirect: 'error', cache: 'no-store',
    });
    const expected = publication?.release;
    if (expected === null && response.status === 404) return;
    if (!response.ok) throw new Error(`Current ${feed} returned HTTP ${response.status}`);
    if (!expected || !isDeepStrictEqual(await response.json(), expected)) {
        throw new Error(`This candidate would change the current ${feed}`);
    }
}
