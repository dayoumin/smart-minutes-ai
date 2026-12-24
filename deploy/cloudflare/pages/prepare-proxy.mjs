import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    env.GITHUB_WORKFLOW_REF !== 'dayoumin/smart-minutes-ai/.github/workflows/cloudflare-release-handoff.yml@refs/heads/main' ||
    !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA)) throw new Error('Use the GitHub main handoff');

const tests = spawnSync(process.execPath, ['--test', fileURLToPath(new URL('./proxy.test.mjs', import.meta.url))], {
    stdio: 'inherit', timeout: 30000,
});
if (tests.status !== 0) throw new Error('Pages proxy tests failed');
const contents = await readFile(new URL('./public/_worker.js', import.meta.url));
if (contents.length === 0 || contents.length > 16 * 1024) throw new Error('Invalid Pages proxy module size');
await writeFile(join(env.RUNNER_TEMP, '_worker.js'), contents, { flag: 'wx' });
await appendFile(env.GITHUB_STEP_SUMMARY, `Pages proxy SHA-256: ${createHash('sha256').update(contents).digest('hex')} (${contents.length} bytes)\n`);
