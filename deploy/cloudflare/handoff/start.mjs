import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const repo = 'dayoumin/smart-minutes-ai';
const workflow = 'cloudflare-release-handoff.yml';
const shaPattern = /^[0-9a-f]{40}$/;
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;
const transfers = {
    worker: 'Retain verified web Worker',
    pages: 'Retain verified Pages proxy',
    web: 'Transfer and verify web assets in Cloudflare R2 staging',
    engine: 'Transfer and verify the installer in Cloudflare R2 staging',
    desktop: 'Transfer and verify the desktop ZIP in Cloudflare R2 staging',
    desktopUpdate: 'Transfer and verify the desktop update ZIP in Cloudflare R2 staging',
};
const buildTargets = { web: ['web', 'worker', 'pages'], engine: ['engine'], both: ['web', 'engine'], desktop: ['web', 'desktop', 'desktopUpdate'] };
const stagingRetentionMs = 7 * 24 * 60 * 60 * 1000;

const run = (command, args) => execFileSync(command, args, {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000,
}).trim();

export function startCandidate([target, source, version = '', ...extra], command = run) {
    if (!Object.hasOwn(buildTargets, target) || !shaPattern.test(source ?? '') || extra.length) {
        throw new Error('Usage: node start.mjs <web|engine|both|desktop> <reviewed-main-sha> [engine-version]');
    }
    if (target === 'engine' || target === 'both') {
        if (version.length > 64 || !versionPattern.test(version)) throw new Error('A valid engine version is required.');
    } else if (version) {
        throw new Error('An engine version applies only to engine or both.');
    }

    if (command('git', ['status', '--porcelain']) || command('git', ['rev-parse', 'HEAD']) !== source) {
        throw new Error('Check out the reviewed commit in a clean worktree before requesting a build.');
    }
    const remote = command('gh', ['api', `repos/${repo}/git/ref/heads/main`, '--jq', '.object.sha']);
    if (remote !== source) throw new Error('GitHub main has moved. Confirm the source before dispatching.');

    const title = `Handoff ${target} ${version}`.trim();
    const runs = JSON.parse(command('gh', ['run', 'list', '--repo', repo, '--workflow', workflow,
        '--event', 'workflow_dispatch', '--branch', 'main', '--commit', source, '--limit', '50',
        '--json', 'databaseId,displayTitle,headSha,status,conclusion,attempt,url']));
    const matching = runs.filter(item => item.headSha === source && item.displayTitle.trim() === title);
    // A failed-jobs rerun can succeed without putting every file under the
    // same R2 attempt prefix. Check the transfer steps of that exact attempt.
    const cutoff = Date.now() - stagingRetentionMs;
    const existing = matching.find(item => {
        if (item.conclusion !== 'success' || !Number.isSafeInteger(item.attempt) || item.attempt < 1) return false;
        const { jobs } = JSON.parse(command('gh', ['api',
            `repos/${repo}/actions/runs/${item.databaseId}/attempts/${item.attempt}/jobs`]));
        const successfulTransfers = new Set(jobs.filter(job => job.conclusion === 'success')
            .flatMap(job => job.steps.filter(step => step.conclusion === 'success' && Date.parse(step.completed_at) > cutoff)
                .map(step => step.name)));
        if (!buildTargets[target].every(part => successfulTransfers.has(transfers[part]))) return false;
        if (target !== 'web') return true;
        for (const name of [`barorok-worker-${item.attempt}`, `nifs-lmo-pages-proxy-${item.attempt}`]) {
            const { artifacts } = JSON.parse(command('gh', ['api',
                `repos/${repo}/actions/runs/${item.databaseId}/artifacts?name=${name}`]));
            if (artifacts.length !== 1 || artifacts[0].name !== name || artifacts[0].expired !== false) return false;
        }
        return true;
    }) ?? matching.find(item => item.status !== 'completed');
    if (existing) return { action: 'reuse', target, source, ...existing };

    const args = ['workflow', 'run', workflow, '--repo', repo, '--ref', 'main',
        '-f', `target=${target}`, '-f', `expected_sha=${source}`];
    if (version) args.push('-f', `engine_version=${version}`);
    const dispatch = command('gh', args);
    return { action: 'dispatched', target, source, ...(dispatch ? { dispatch } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        console.log(JSON.stringify(startCandidate(process.argv.slice(2)), null, 2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
