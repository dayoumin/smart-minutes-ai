// The direct deploy command publishes the checked-in engine descriptor at once,
// without the slow PC evidence that promote.mjs activate-production requires.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function requireLiveEngine(release, request = fetch) {
    const response = await request(`${release.origin}/downloads/engine-beta.json`, {
        signal: AbortSignal.timeout(20_000), redirect: 'error', cache: 'no-store',
    });
    if (!response.ok) throw new Error(`The public engine descriptor returned HTTP ${response.status}`);
    const live = await response.json();
    if (['engineVersion', 'downloadPath', 'bytes', 'sha256'].some(field => !release[field] || live?.[field] !== release[field])) {
        throw new Error(`This deployment would change the public engine from ${live?.engineVersion} to ${release.engineVersion}. ` +
            'Publish an engine with handoff/promote.mjs activate-production and its slow PC trace');
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const release = JSON.parse(await readFile(new URL('../release.json', import.meta.url), 'utf8'));
    await requireLiveEngine(release).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
