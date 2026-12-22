import { createHash } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workerBundle } from './promote.mjs';

const env = process.env;
if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    env.GITHUB_WORKFLOW_REF !== 'dayoumin/smart-minutes-ai/.github/workflows/cloudflare-release-handoff.yml@refs/heads/main' ||
    !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA)) throw new Error('Use the GitHub main handoff');
const { contents } = await workerBundle(env.GITHUB_SHA, 'barorok', false, false);
await writeFile(join(env.RUNNER_TEMP, 'barorok-worker.js'), contents, { flag: 'wx' });
const digest = createHash('sha256').update(contents).digest('hex');
await appendFile(env.GITHUB_STEP_SUMMARY, `Worker SHA-256: ${digest} (${contents.length} bytes)\n`);
