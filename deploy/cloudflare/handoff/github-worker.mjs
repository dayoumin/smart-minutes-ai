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

function githubModule(source, id, attempt, { artifact, main, label, maxBytes }, request) {
    requireCurrentMain(source, request);
    if (![id, attempt].every(value => /^[1-9]\d{0,19}$/.test(value))) throw new Error('Invalid handoff ID');
    const name = artifact + '-' + attempt;
    const list = JSON.parse(request(`/actions/runs/${id}/artifacts?name=${name}`));
    const [item] = list.artifacts;
    if (list.total_count !== 1 || list.artifacts.length !== 1 || item?.name !== name ||
        item.expired !== false || !Number.isSafeInteger(item.id) || item.id < 1 ||
        String(item.workflow_run?.id) !== id || item.workflow_run.head_sha !== source ||
        item.workflow_run.head_branch !== 'main' || !Number.isSafeInteger(item.size_in_bytes) ||
        item.size_in_bytes <= 0 || item.size_in_bytes > maxBytes + 32768) {
        throw new Error(`Missing or mismatched GitHub ${label} artifact`);
    }
    const bytes = request(`/actions/artifacts/${item.id}/zip`);
    if (bytes.length !== item.size_in_bytes || 'sha256:' + hash(bytes) !== item.digest) {
        throw new Error(`${label} archive integrity check failed`);
    }
    let count = 0;
    const files = unzipSync(bytes, { filter(entry) {
        if (++count !== 1 || entry.name !== main || entry.originalSize < 1 || entry.originalSize > maxBytes) {
            throw new Error(`Unexpected ${label} archive contents`);
        }
        return true;
    } });
    const contents = files[main];
    if (!contents?.length || contents.length > maxBytes) throw new Error(`Invalid ${label} size`);
    return { main, contents, sha256: hash(contents), artifactId: item.id };
}

export function githubWorker(source, id, attempt, request = api) {
    const { main, contents, sha256, artifactId } = githubModule(source, id, attempt, {
        artifact: 'barorok-worker', main: 'barorok-worker.js', label: 'Worker', maxBytes: limit,
    }, request);
    return { main, contents, workerSha256: sha256, workerArtifact: artifactId };
}

export function githubPagesProxy(source, id, attempt, request = api) {
    if (![id, attempt].every(value => /^[1-9]\d{0,19}$/.test(value))) throw new Error('Invalid handoff ID');
    const run = JSON.parse(request(`/actions/runs/${id}/attempts/${attempt}`));
    if (run.conclusion !== 'success' || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' ||
        run.head_sha !== source || String(run.id) !== id || String(run.run_attempt) !== attempt ||
        run.path?.split('@')[0] !== '.github/workflows/cloudflare-release-handoff.yml') {
        throw new Error('Select a successful main-branch Cloudflare handoff attempt for the Pages proxy');
    }
    return githubModule(source, id, attempt, {
        artifact: 'nifs-lmo-pages-proxy', main: '_worker.js', label: 'Pages proxy', maxBytes: 16 * 1024,
    }, request);
}
