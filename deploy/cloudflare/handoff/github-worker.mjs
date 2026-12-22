import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';

const repo = 'repos/dayoumin/smart-minutes-ai';
const limit = 512 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function api(path) {
    // Binary stdout stays in memory. Do not log redirects, credentials or module bytes.
    const result = spawnSync('gh', ['api', '--hostname', 'github.com', repo + path], {
        windowsHide: true, timeout: 60000, maxBuffer: limit + 32768,
    });
    if (result.status !== 0) throw new Error('GitHub Worker artifact lookup failed');
    return result.stdout;
}

export function requireCurrentMain(source, request = api) {
    if (!/^[a-f0-9]{40}$/.test(source) || JSON.parse(request('/git/ref/heads/main')).object?.sha !== source) {
        throw new Error('Reviewed web commit differs from GitHub main');
    }
}

export function githubWorker(source, id, attempt, request = api) {
    requireCurrentMain(source, request);
    if (![id, attempt].every(value => /^[1-9]\d{0,19}$/.test(value))) throw new Error('Invalid handoff ID');
    const name = 'barorok-worker-' + attempt;
    const list = JSON.parse(request(`/actions/runs/${id}/artifacts?name=${name}`));
    const [item] = list.artifacts;
    if (list.total_count !== 1 || list.artifacts.length !== 1 || item?.name !== name ||
        item.expired !== false || !Number.isSafeInteger(item.id) || item.id < 1 ||
        String(item.workflow_run?.id) !== id || item.workflow_run.head_sha !== source ||
        item.workflow_run.head_branch !== 'main' || !Number.isSafeInteger(item.size_in_bytes) ||
        item.size_in_bytes <= 0 || item.size_in_bytes > limit + 32768) {
        throw new Error('Missing or mismatched GitHub Worker artifact');
    }
    const bytes = request(`/actions/artifacts/${item.id}/zip`);
    if (bytes.length !== item.size_in_bytes || 'sha256:' + hash(bytes) !== item.digest) {
        throw new Error('Worker archive integrity check failed');
    }
    let count = 0;
    const main = 'barorok-worker.js';
    const files = unzipSync(bytes, { filter(entry) {
        if (++count !== 1 || entry.name !== main || entry.originalSize < 1 || entry.originalSize > limit) {
            throw new Error('Unexpected Worker archive contents');
        }
        return true;
    } });
    const contents = files[main];
    if (!contents?.length || contents.length > limit) throw new Error('Invalid Worker size');
    return { main, contents, workerSha256: hash(contents), workerArtifact: item.id };
}
