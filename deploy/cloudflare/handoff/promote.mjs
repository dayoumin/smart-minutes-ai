import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { githubWorker, requireCurrentMain } from './github-worker.mjs';
import { desktopInstallKind, desktopUpdateKind, isDesktopArchive } from './contract.mjs';
import { DESKTOP_RELEASE_ORIGIN, parseDesktopInstallRelease, parseDesktopRelease } from '../../../desktop-app/src/desktopRelease.ts';
import { requireUnchangedDesktopPublication } from './check-published-desktop.mjs';
import { apiRoot, approvalPrefix, approvedWebReceipt, approvedWebVersionKey, combineDesktopPublication, combineEnginePublication,
    desktopDescriptor, engineHandoffInstallerName, installerName, releasesBucket, stagingBucket, validateCandidate,
    verifyDesktopPair, workerVersionId } from './promotion-contract.mjs';

const deploymentDir = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(deploymentDir, '../..');
const wrapper = join(deploymentDir, 'wrangler.mjs');
const github = 'https://api.github.com/repos/dayoumin/smart-minutes-ai/actions/runs';
const production = 'barorok';
const productionRoute = `/workers/scripts/${production}`;
const activationLockPath = join(homedir(), '.barorok-release', 'production-activation.lock');

function run(command, args) {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    if (result.status !== 0) throw new Error(`${args[0]} did not complete successfully`);
    return result.stdout;
}

async function data(response, name) {
    let json;
    try {
        json = await response.json();
    } catch {
        throw new Error(`${name} returned HTTP ${response.status} without JSON`);
    }
    if (!response.ok || json.success === false) {
        const code = json.errors?.[0]?.code;
        const relay = typeof json.error === 'string' && /^(?:Cloudflare asset upload HTTP \d{3}(?: \(code \d+\))?|Cloudflare asset transport failed \([A-Za-z]+\)|Cloudflare did not complete the asset upload)$/.test(json.error);
        throw new Error(`${name} returned HTTP ${response.status}${Number.isInteger(code) ? ` (Cloudflare ${code})` : ''}${relay ? ` · ${json.error}` : ''}`);
    }
    return json;
}

function cloudflare() {
    const credential = JSON.parse(run(process.execPath, [wrapper, 'auth', 'token', '--json']));
    if (credential.type !== 'oauth' || typeof credential.token !== 'string') {
        throw new Error('Use the PC’s existing Wrangler OAuth login');
    }
    return async (path, { method = 'GET', headers = {}, body } = {}) => fetch(apiRoot + path, {
        method, headers: { ...headers, authorization: `Bearer ${credential.token}` }, body,
        redirect: 'error', signal: AbortSignal.timeout(120_000),
    });
}

export function requireDesktopArchives(run, receipt, readWorkflow = runGitWorkflow) {
    if (!receipt.desktop && !receipt.desktopUpdate && !/^Handoff desktop(?:\s|$)/.test(run.display_title ?? '')) return;
    if (!receipt.desktop) throw new Error('Missing desktop installation ZIP for this handoff');
    if (!receipt.desktopUpdate) {
        // Only an older, explicitly install-only workflow may omit the update.
        const workflow = readWorkflow(run.head_sha);
        if (!workflow.includes('handoff/send.mjs desktop-install.zip ') || workflow.includes('desktop-update.zip')) {
            throw new Error('Missing desktop update ZIP for this handoff');
        }
    }
    verifyDesktopPair(receipt.desktop, receipt.desktopUpdate);
}

function runGitWorkflow(sha) {
    return run('git', ['show', `${sha}:.github/workflows/cloud-build-jobs.yml`]);
}

function readDesktopProductVersion(sha) {
    const path = 'desktop-app/portable-release.json';
    if (!run('git', ['ls-tree', '--name-only', sha, '--', path]).trim()) return undefined;
    // The successful Windows workflow checks the archive manifest against this reviewed source.
    const { version } = JSON.parse(run('git', ['show', `${sha}:${path}`]));
    if (typeof version !== 'string') throw new Error('Missing desktop product version in the selected source');
    return version;
}

export function requireStandaloneWeb(title, receipt) {
    if (title?.trim() !== 'Handoff web' || !receipt.web || receipt.engine || receipt.desktop || receipt.desktopUpdate) {
        throw new Error('Select a web-only handoff');
    }
}

export function requireStandaloneEngine(title, receipt) {
    const name = engineHandoffInstallerName(title);
    if (!name || !title.startsWith('Handoff engine ') || !receipt.engine || receipt.web || receipt.desktop || receipt.desktopUpdate ||
        name !== receipt.engine.name) {
        throw new Error('Select an engine-only handoff');
    }
}

async function candidates(cf, id, attempt, requiredTarget) {
    const run = await data(await fetch(`${github}/${id}/attempts/${attempt}`, {
        signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'barorok-release-handoff' },
    }), 'GitHub run');
    if (run.conclusion !== 'success' || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' ||
        !/^[a-f0-9]{40}$/.test(run.head_sha) || run.path?.split('@')[0] !== '.github/workflows/cloudflare-release-handoff.yml') {
        throw new Error('Select a successful main-branch Cloudflare handoff attempt');
    }
    const prefix = `${run.head_sha}/${id}/${attempt}/`;
    const response = await data(await cf(`/r2/buckets/${stagingBucket}/objects?per_page=20&prefix=${encodeURIComponent(prefix)}`), 'R2 listing');
    if (response.result_info?.is_truncated) throw new Error('Too many staged objects for a single handoff attempt');
    const receipt = { source: run.head_sha };
    for (const [name, kind] of [['web', 'web.zip'], ['engine', 'engine.exe'], ['desktop', desktopInstallKind], ['desktopUpdate', desktopUpdateKind]]) {
        const objects = response.result.filter(object => object.key.endsWith(`/${kind}`));
        if (objects.length > 1) throw new Error(`More than one staged ${kind}`);
        if (objects.length) {
            const [{ key, size, custom_metadata }] = objects;
            // Older receivers store only the engine hash and size. A validated handoff run
            // names the engine in its title and the sender checks that file against its manifest.
            const declaredName = kind === 'engine.exe' ? engineHandoffInstallerName(run.display_title) : undefined;
            if (declaredName && custom_metadata?.name && declaredName !== custom_metadata.name) {
                throw new Error('The engine object name differs from the verified workflow dispatch');
            }
            const artifactName = custom_metadata?.name ?? declaredName;
            const record = { key, size, sha256: custom_metadata?.sha256, ...(artifactName ? { name: artifactName } : {}) };
            if (validateCandidate(record, kind) !== run.head_sha || !key.startsWith(prefix)) {
                throw new Error('R2 object differs from the selected GitHub run');
            }
            if (isDesktopArchive(kind)) {
                record.generatedAt = custom_metadata?.generatedAt;
                const version = readDesktopProductVersion(run.head_sha);
                if (version !== undefined) record.version = version;
                desktopDescriptor(record, kind);
            }
            receipt[name] = record;
        }
    }
    if (!receipt.web && !receipt.engine && !receipt.desktop) throw new Error('No staged release files found');
    requireDesktopArchives(run, receipt);
    if (requiredTarget === 'web') requireStandaloneWeb(run.display_title, receipt);
    if (requiredTarget === 'engine') requireStandaloneEngine(run.display_title, receipt);
    return receipt;
}

export async function activeWorkerVersion(cf) {
    const { result } = await data(await cf(`${productionRoute}/deployments?per_page=1`), 'Active Worker deployment');
    const versions = result?.deployments?.[0]?.versions;
    const receivingTraffic = Array.isArray(versions) ? versions.filter(version => version?.percentage !== 0) : [];
    if (receivingTraffic.length !== 1 || receivingTraffic[0]?.percentage !== 100 ||
        !workerVersionId.test(receivingTraffic[0]?.version_id ?? '')) {
        throw new Error('Production release requires a single active Worker version serving 100% of traffic');
    }
    return receivingTraffic[0].version_id;
}

export async function requireProductionBaseline(cf, expected) {
    const activeVersion = await activeWorkerVersion(cf);
    if (expected !== undefined && activeVersion !== expected) {
        throw new Error('The active Worker version changed; prepare and verify a new production candidate');
    }
    return activeVersion;
}

function judgeSlowPcTrace(path, version) {
    const script = join(root, 'scripts', 'installer_trace_timing.ps1');
    const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-TracePath', path, '-UpgradeVersion', version], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return { accepted: result.status === 0, report: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

// Re-enable when real users start using the installer, as tracked in todo.md.
const slowPcTraceRequired = false;

export function requireSlowPcUpgrade(candidate, options, judge = judgeSlowPcTrace) {
    if (!candidate?.installer && !candidate?.engineSource) {
        if (options.length) throw new Error('The --slow-pc-trace option applies only to a candidate with an engine installer');
        return null;
    }
    // In production the stored object key is the installer file name.
    const name = candidate.installer?.key;
    if (typeof name !== 'string' || !installerName.test(name)) throw new Error('The candidate receipt has no valid engine installer name');
    if (!options.length && !slowPcTraceRequired) return null;
    if (options.length !== 2 || options[0] !== '--slow-pc-trace' || !options[1]) {
        throw new Error('Use --slow-pc-trace <LMO-engine-install-*.txt> from a successful upgrade on a slow PC');
    }
    const version = name.slice('Barorok-Local-Engine-Setup-'.length, -'.exe'.length);
    const { accepted, report } = judge(resolve(options[1]), version);
    if (!accepted) throw new Error(`The slow PC trace does not prove an upgrade to ${version}:\n${report}`);
    return report;
}

export async function activateProductionCandidate(cf, candidate, { lockPath = activationLockPath } = {}) {
    const { worker, version, previousWorkerVersion } = candidate ?? {};
    if (worker !== production || typeof version !== 'string' || !workerVersionId.test(version) ||
        typeof previousWorkerVersion !== 'string' || !workerVersionId.test(previousWorkerVersion) ||
        previousWorkerVersion === version) {
        throw new Error('Use the receipt from production-candidate for the barorok Worker');
    }
    await mkdir(dirname(lockPath), { recursive: true });
    const lock = await open(lockPath, 'wx').catch(error => {
        if (error.code !== 'EEXIST') throw error;
        throw new Error(`A production activation is running or needs reconciliation. Lock: ${lockPath}`);
    });
    let activationUnconfirmed = false;
    try {
        await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), version, previousWorkerVersion }));
        const active = await activeWorkerVersion(cf);
        if (active === version) return { worker, version, previousWorkerVersion, alreadyActive: true };
        if (active !== previousWorkerVersion) {
            throw new Error('The active Worker version changed; prepare and verify a new production candidate');
        }
        activationUnconfirmed = true;
        await data(await cf(`${productionRoute}/deployments`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ strategy: 'percentage', versions: [{ version_id: version, percentage: 100 }] }),
        }), 'Activate verified Worker candidate');
        if (await activeWorkerVersion(cf) !== version) {
            throw new Error('The candidate is not confirmed at 100% of traffic; check the active deployment');
        }
        activationUnconfirmed = false;
        return { worker, version, previousWorkerVersion, alreadyActive: false };
    } catch (error) {
        if (!activationUnconfirmed) throw error;
        // A timed-out request may still change production. Keep the lock until reconciled.
        throw new Error(`${error.message}. Confirm the active deployment before releasing the lock: ${lockPath}`, { cause: error });
    } finally {
        await lock.close();
        if (!activationUnconfirmed) await unlink(lockPath);
    }
}

export async function engineWebBaseline(cf, id, attempt, readStaging = candidates) {
    const activeVersion = await activeWorkerVersion(cf);
    const key = approvedWebVersionKey(activeVersion);
    // R2's object API requires literal path separators within the object key.
    const response = await cf(`/r2/buckets/${releasesBucket}/objects/${key}`);
    if (response.status === 404) {
        const missing = await response.clone().json().catch(() => undefined);
        if (missing?.errors?.[0]?.code !== 10007) await data(response, 'Active Worker web receipt');
        // Legacy versions published before approved archives can be adopted
        // while their verified Actions web ZIP is still in staging.
        const { result: version } = await data(await cf(`/workers/workers/${production}/versions/${activeVersion}`),
            'Active Worker version');
        const tag = version?.annotations?.['workers/tag'];
        if (version?.id !== activeVersion || !/^[a-f0-9]{40}$/.test(tag ?? '') ||
            version.annotations['workers/message'] !== `GitHub Actions ${id}`) {
            throw new Error('The legacy web run must match the active Worker version annotations');
        }
        const { source, web, desktop } = await readStaging(cf, id, attempt);
        if (!web || source !== tag || validateCandidate(web, 'web.zip') !== source) {
            throw new Error('The legacy web archive must match the active Worker source');
        }
        return { source, web, desktop, activeVersion };
    }
    const web = approvedWebReceipt(await data(response, 'Active Worker web receipt'));
    const source = validateCandidate(web, 'web.zip');
    if (!web.key.startsWith(`${source}/${id}/${attempt}/`)) {
        throw new Error('The supplied web run and attempt differ from the active Worker archive');
    }
    return { source, web, activeVersion, reuseApprovedWeb: true };
}

async function readCommittedDesktopPublication(file) {
    run('git', ['diff', '--quiet', 'HEAD', '--', `deploy/cloudflare/${file}`]);
    return JSON.parse(await readFile(join(deploymentDir, file), 'utf8'));
}

export async function verifyProductionDesktopFeeds(receipt, readPublication = readCommittedDesktopPublication, request = fetch) {
    verifyDesktopPair(receipt.desktop, receipt.desktopUpdate);
    const installation = await readPublication('desktop-install-release.json');
    if (receipt.desktop && !isDeepStrictEqual(installation, desktopDescriptor(receipt.desktop))) {
        throw new Error('The checked-in desktop download descriptor must match the verified ZIP');
    }
    if (receipt.desktopBaseline && !isDeepStrictEqual(installation, receipt.desktopBaseline)) {
        throw new Error('The checked-in desktop download descriptor differs from the approved baseline');
    }
    if (!receipt.desktop) await requireUnchangedDesktopPublication('/downloads/desktop-install-beta.json', installation, request);
    const update = await readPublication('desktop-release.json');
    if (receipt.desktopUpdate) {
        if (!isDeepStrictEqual(update, desktopDescriptor(receipt.desktopUpdate, desktopUpdateKind))) {
            throw new Error('The checked-in desktop update descriptor must match the verified update ZIP');
        }
    } else {
        await requireUnchangedDesktopPublication('/downloads/desktop-beta.json', update, request);
    }
}

export async function captureDesktopRollback(workerVersion, desktopUpdate, request = fetch) {
    const options = { signal: AbortSignal.timeout(20_000), redirect: 'error', cache: 'no-store' };
    const live = async (feed, parse) => {
        const response = await request(`${DESKTOP_RELEASE_ORIGIN}/downloads/${feed}`, options);
        const release = response.ok ? parse(await response.json()) : null;
        if (!release) throw new Error(`Could not verify rollback feed ${feed}`);
        const zip = await request(release.downloadUrl, { ...options, method: 'HEAD' });
        if (!zip.ok || Number(zip.headers.get('content-length')) !== release.bytes
            || zip.headers.get('etag') !== `"sha256-${release.sha256}"`) {
            throw new Error(`Could not verify rollback ZIP for ${feed}`);
        }
        return { commit: release.commit, generatedAt: release.generatedAt, key: new URL(release.downloadUrl).pathname.slice('/downloads/'.length),
            bytes: release.bytes, sha256: release.sha256 };
    };
    const [install, update] = await Promise.all([
        live('desktop-install-beta.json', parseDesktopInstallRelease), live('desktop-beta.json', parseDesktopRelease),
    ]);
    const candidate = desktopDescriptor(desktopUpdate, desktopUpdateKind).release;
    if ([install, update].some(previous => previous.commit === candidate.commit
        || Date.parse(previous.generatedAt) >= Date.parse(candidate.generatedAt))) {
        throw new Error('The candidate must be newer than both live desktop ZIPs');
    }
    return { workerVersion, install, update };
}

export async function workerBundle(source, target, installerChanges, desktopVerified, trialDesktop) {
    const files = ['deploy/cloudflare/src', 'deploy/cloudflare/wrangler.jsonc', 'desktop-app/src/desktopRelease.ts'];
    if (!installerChanges) files.push('deploy/cloudflare/release.json');
    if (!desktopVerified) files.push('deploy/cloudflare/desktop-install-release.json', 'deploy/cloudflare/desktop-release.json');
    run('git', ['diff', '--quiet', source, '--', ...files]);
    const base = JSON.parse(await readFile(join(deploymentDir, 'wrangler.jsonc'), 'utf8'));
    const tempRoot = join(root, '.tmp', 'handoff');
    await mkdir(tempRoot, { recursive: true });
    const dir = await mkdtemp(join(tempRoot, 'worker-'));
    const out = join(dir, 'out');
    const config = join(dir, 'wrangler.json');
    const { assets, $schema, analytics_engine_datasets, ...bundledConfig } = base;
    await writeFile(config, JSON.stringify({ ...bundledConfig, name: target,
        main: join(deploymentDir, trialDesktop ? 'handoff/trial-desktop.mjs' : base.main), r2_buckets: [{
            binding: 'RELEASES', bucket_name: target === production ? releasesBucket : stagingBucket,
        }],
        ...(target === production && { analytics_engine_datasets }),
    }));
    run(process.execPath, [wrapper, 'versions', 'upload', '--dry-run', '--config', config, '--outdir', out]);
    const modules = (await readdir(out)).filter(name => name.endsWith('.js'));
    if (modules.length !== 1) throw new Error('Expected one bundled Worker module');
    const [main] = modules;
    const contents = await readFile(join(out, main));
    if (contents.length > 512 * 1024) throw new Error('Bundled Worker exceeded the expected size');
    return { main, contents, base, assets };
}

function checkWebSource(source) {
    if (run('git', ['rev-parse', 'HEAD']).trim() !== source) throw new Error('Check out the reviewed web commit');
    run('git', ['diff', '--quiet', source, '--', 'deploy/cloudflare', 'desktop-app/src/desktopRelease.ts']);
}

export function combineFreshWebEnginePublication(web, engine, command = run) {
    if (web.desktop || web.desktopUpdate || web.activeVersion || web.reuseApprovedWeb) {
        throw new Error('Select a new web-only handoff');
    }
    const receipt = combineEnginePublication(web, engine);
    const { source, engineSource } = receipt;
    const parents = command('git', ['rev-list', '--parents', '-n', '1', source]).trim();
    const changes = command('git', ['diff', '--name-only', '--no-renames', '-z', engineSource, source, '--']);
    if (parents !== `${source} ${engineSource}` || changes !== 'deploy/cloudflare/release.json\0') {
        throw new Error('The web commit must be the engine commit plus only the verified release.json descriptor');
    }
    return { ...receipt, publishNewWeb: true };
}

export function candidateWorkerSource(receipt, isTrial, workerHandoff) {
    const webOnly = !receipt.engine && !receipt.desktop && !receipt.desktopUpdate;
    return workerHandoff?.source ?? (!isTrial && (webOnly || receipt.publishNewWeb || receipt.desktopSource) ? receipt.source : null);
}

export function requireEngineDescriptorUpgrade(previous, release) {
    const previousPaths = [previous.downloadPath, previous.previousDownloadPath, ...previous.previousDownloadPaths];
    const retainedPaths = [release.previousDownloadPath, ...release.previousDownloadPaths];
    if (release.version !== release.engineVersion || release.origin !== previous.origin ||
        release.origin !== DESKTOP_RELEASE_ORIGIN || release.downloadPath === previous.downloadPath ||
        retainedPaths.includes(release.downloadPath) || previousPaths.some(path => !retainedPaths.includes(path))) {
        throw new Error('The new engine descriptor must preserve the operating origin and previous download links');
    }
}

async function prepare(cf, receipt, mode, id, engineVersion, attempt, workerHandoff = null) {
    const isTrial = mode === 'trial';
    const relay = isTrial ? 'barorok-release-promotion-trial' : 'barorok-release-promotion';
    const target = isTrial ? relay : production;
    const controls = isTrial ? stagingBucket : 'barorok-release-control';
    if (!receipt.web) throw new Error('A matching web build is required to prepare a Worker version');
    const previousWorkerVersion = isTrial ? undefined : await requireProductionBaseline(cf, receipt.activeVersion);
    const desktopRollback = !isTrial && receipt.desktopUpdate ? await captureDesktopRollback(previousWorkerVersion, receipt.desktopUpdate) : undefined;
    if (!isTrial) run('git', ['diff', '--quiet', 'HEAD', '--', 'deploy/cloudflare/release.json']);
    if (receipt.engine) {
        const name = `Barorok-Local-Engine-Setup-${engineVersion}.exe`;
        if (!installerName.test(name) || (receipt.engine.name !== name && (!isTrial || receipt.engine.name))) {
            throw new Error('The requested installer name must match the recorded build manifest');
        }
        receipt.engine.name = name;
        if (!isTrial) {
            const release = JSON.parse(await readFile(join(deploymentDir, 'release.json'), 'utf8'));
            if (release.engineVersion !== engineVersion || release.downloadPath !== `/downloads/${receipt.engine.name}` ||
                release.bytes !== receipt.engine.size || release.sha256 !== receipt.engine.sha256 ||
                release.signed !== false || release.testRelease !== true) {
                throw new Error('The checked-in download descriptor must match the verified installer');
            }
        }
    }
    if (!isTrial && (!receipt.engine || receipt.publishNewWeb)) {
        const release = JSON.parse(await readFile(join(deploymentDir, 'release.json'), 'utf8'));
        const previous = receipt.publishNewWeb ? JSON.parse(run('git', ['show', `${receipt.engineSource}:deploy/cloudflare/release.json`])) : release;
        const live = await data(await fetch('https://barorok.ecomarin.workers.dev/downloads/engine-beta.json', {
            signal: AbortSignal.timeout(20_000), redirect: 'error',
        }), 'Active engine descriptor');
        if (!isDeepStrictEqual(live, previous)) {
            if (receipt.publishNewWeb) throw new Error('The engine build source descriptor differs from the operating installer');
            throw new Error('Web-only preparation would change the operating installer descriptor');
        }
        if (receipt.publishNewWeb) requireEngineDescriptorUpgrade(previous, release);
    }
    if (isTrial && receipt.engineSource) throw new Error('The operating desktop baseline applies only to production candidates');
    if (!isTrial) await verifyProductionDesktopFeeds(receipt);
    const trialDesktop = isTrial && receipt.desktop ? {
        install: desktopDescriptor(receipt.desktop),
        update: receipt.desktopUpdate ? desktopDescriptor(receipt.desktopUpdate, desktopUpdateKind) : { release: null },
    } : undefined;
    let bundle;
    const workerSource = candidateWorkerSource(receipt, isTrial, workerHandoff);
    if (workerSource) {
        checkWebSource(workerSource);
        if (workerHandoff) {
            // Engine-only releases retain the operating web and Worker behavior; only the
            // committed engine publication descriptor may differ from that baseline.
            run('git', ['diff', '--quiet', receipt.source, '--', 'deploy/cloudflare/src',
                'deploy/cloudflare/wrangler.jsonc', 'deploy/cloudflare/wrangler.mjs',
                'deploy/cloudflare/package.json', 'deploy/cloudflare/pnpm-lock.yaml',
                'deploy/cloudflare/handoff/build-worker.mjs', 'desktop-app/src/desktopRelease.ts']);
        }
        const base = JSON.parse(await readFile(join(deploymentDir, 'wrangler.jsonc'), 'utf8'));
        bundle = { ...githubWorker(workerSource, workerHandoff?.id ?? id, workerHandoff?.attempt ?? attempt), base, assets: base.assets };
    } else {
        bundle = await workerBundle(receipt.source, target, !isTrial && Boolean(receipt.engine), !isTrial, trialDesktop);
    }
    const route = `/workers/scripts/${target}`;
    const subdomain = (await data(await cf(`${route}/subdomain`), 'Worker preview policy')).result;
    if (subdomain.previews_enabled !== false) throw new Error('Disable Worker version preview URLs before preparing a version');

    const ticket = randomBytes(16).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const approval = JSON.stringify({ ...receipt, keepWeb: !isTrial, expires: Date.now() + 15 * 60_000,
        secretHash: createHash('sha256').update(secret).digest('hex'),
    });
    const approvalPath = `/r2/buckets/${controls}/objects/${encodeURIComponent(approvalPrefix + ticket)}`;
    const stored = await cf(approvalPath, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: approval });
    if (!stored.ok) throw new Error(`Storing approval returned HTTP ${stored.status}`);

    const relayCall = async (action, body) => data(await fetch(`https://${relay}.ecomarin.workers.dev/v1/promotion/${ticket}/${action}`, {
        method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(240_000), redirect: 'error',
    }), `Cloudflare ${action}`);
    try {
        let installer;
        let desktop;
        let desktopUpdate;
        if (isTrial && receipt.engine) {
            installer = await relayCall('installer');
            console.log(JSON.stringify({ trialInstaller: installer }));
        }
        if (isTrial && receipt.desktop) desktop = await relayCall('desktop-install');
        if (isTrial && receipt.desktopUpdate) desktopUpdate = await relayCall('desktop-update');
        if (trialDesktop && (desktop?.verifiedDownload !== receipt.desktop.sha256 ||
            (receipt.desktopUpdate && desktopUpdate?.verifiedDownload !== receipt.desktopUpdate.sha256))) {
            throw new Error('Trial relay did not verify the desktop downloads');
        }
        const manifest = await relayCall(isTrial ? 'manifest' : 'approved-web-manifest');
        const webIndexHash = manifest['/index.html']?.hash;
        if (!/^[a-f0-9]{32}$/.test(webIndexHash ?? '')) throw new Error('The web index hash is missing or malformed.');
        if (receipt.engineSource && !receipt.publishNewWeb) {
            const response = await fetch('https://barorok.ecomarin.workers.dev/', {
                signal: AbortSignal.timeout(20_000), redirect: 'error', cache: 'no-store',
            });
            if (!response.ok) throw new Error('The operating web index could not be read');
            const base64 = Buffer.from(await response.arrayBuffer()).toString('base64');
            const liveWebHash = createHash('sha256').update(base64 + 'html').digest('hex').slice(0, 32);
            if (liveWebHash !== webIndexHash) throw new Error('The engine-only candidate would change the operating web assets');
        }
        const session = (await data(await cf(`${route}/assets-upload-session`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ manifest }),
        }), 'Cloudflare asset session')).result;
        if (typeof session?.jwt !== 'string' || !Array.isArray(session.buckets)) {
            throw new Error('Cloudflare returned an invalid asset session');
        }
        const assetToken = session.buckets.length ? (await relayCall('assets', session)).jwt : session.jwt;
        if (!isTrial && receipt.engine) installer = await relayCall('installer');
        if (!isTrial && receipt.desktop) desktop = await relayCall('desktop-install');
        if (!isTrial && receipt.desktopUpdate) desktopUpdate = await relayCall('desktop-update');
        const form = new FormData();
        const { main, contents, base, assets } = bundle;
        const metadata = {
            main_module: main, compatibility_date: base.compatibility_date,
            annotations: { 'workers/tag': receipt.source, 'workers/message': `GitHub Actions ${id}` },
            assets: { jwt: assetToken, config: {
                not_found_handling: assets.not_found_handling, run_worker_first: assets.run_worker_first,
            } },
            bindings: [{ type: 'assets', name: 'ASSETS' }, {
                type: 'r2_bucket', name: 'RELEASES', bucket_name: isTrial ? stagingBucket : releasesBucket,
            }, ...(!isTrial ? (base.analytics_engine_datasets ?? []).map(({ binding, dataset }) => ({
                type: 'analytics_engine', name: binding, dataset,
            })) : [])],
        };
        if (trialDesktop) metadata.bindings.push({ type: 'plain_text', name: 'TRIAL_DESKTOP', text: JSON.stringify(trialDesktop) });
        form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
        form.set(main, new Blob([contents], { type: 'application/javascript+module' }), main);
        if (workerSource) requireCurrentMain(workerSource);
        if (!isTrial) await requireProductionBaseline(cf, previousWorkerVersion);
        const version = (await data(await cf(`${route}/versions`, { method: 'POST', body: form }), 'Worker version upload')).result;
        if (!isTrial && !isDeepStrictEqual(await relayCall('web-version', { version: version.id }), approvedWebReceipt(receipt.web))) {
            throw new Error('The Worker version did not retain the verified web archive');
        }
        if (!isTrial) await requireProductionBaseline(cf, previousWorkerVersion);
        return { source: receipt.source, ...(receipt.engineSource ? { engineSource: receipt.engineSource } : {}),
            ...(workerSource ? { workerSource, workerSha256: bundle.workerSha256, workerArtifact: bundle.workerArtifact } : {}),
            worker: target, version: version.id, webIndexHash, assetCount: Object.keys(manifest).length, installer, desktop, desktopUpdate, desktopRollback,
            ...(!isTrial ? { webArchive: approvedWebReceipt(receipt.web) } : {}),
            ...(previousWorkerVersion ? { previousWorkerVersion } : {}) };
    } finally {
        try {
            const response = await cf(approvalPath, { method: 'DELETE' });
            if (!response.ok) console.error('Approval cleanup failed; the approval expires after 15 minutes');
        } catch {
            console.error('Approval cleanup failed; the approval expires after 15 minutes');
        }
    }
}

export function parseEngineWorkerOption(mode, pairEngine, extra) {
    if (extra.length === 0) return null;
    const counter = /^[1-9]\d{0,19}$/;
    if (mode !== 'production-candidate' || !pairEngine || extra.length !== 3 || extra[0] !== '--worker-run' ||
        !counter.test(extra[1]) || !counter.test(extra[2])) {
        throw new Error('The optional --worker-run <run-id> <attempt> requires a production engine-only candidate');
    }
    return { id: extra[1], attempt: extra[2] };
}

export function parseFreshWebEngineOption(mode, releaseOption, pairedEngineVersion) {
    if (releaseOption !== '--with-engine-run') return false;
    if (mode !== 'production-candidate' || !installerName.test(`Barorok-Local-Engine-Setup-${pairedEngineVersion}.exe`)) {
        throw new Error('The --with-engine-run option requires a production candidate and valid engine version');
    }
    return true;
}

async function main() {
    if (process.argv[2] === 'activate-production') {
        if (process.argv.length < 4) throw new Error('Usage: node promote.mjs activate-production <candidate-receipt.json> [--slow-pc-trace <engine-install.txt>]');
        const candidate = JSON.parse((await readFile(resolve(process.argv[3]), 'utf8')).replace(/^\uFEFF/, ''));
        const slowPcReport = requireSlowPcUpgrade(candidate, process.argv.slice(4));
        if (slowPcReport) console.error(slowPcReport);
        if (candidate.workerArtifact) {
            const workerSource = candidate.workerSource ?? candidate.source;
            checkWebSource(workerSource);
            requireCurrentMain(workerSource);
        }
        console.log(JSON.stringify(await activateProductionCandidate(cloudflare(), candidate), null, 2));
        return;
    }
    const [, , mode, id, attempt = '1', releaseOption = '', pairedRun, pairedAttempt = '1', pairedEngineVersion, ...extra] = process.argv;
    const counter = /^[1-9]\d{0,19}$/;
    const pairDesktop = releaseOption === '--desktop-run';
    const pairEngine = releaseOption === '--engine-run';
    const freshWebEngine = parseFreshWebEngineOption(mode, releaseOption, pairedEngineVersion);
    const paired = pairDesktop || pairEngine || freshWebEngine;
    const workerOption = parseEngineWorkerOption(mode, pairEngine, extra);
    if (!['inspect', 'trial', 'production-candidate', 'web-candidate'].includes(mode) || !counter.test(id ?? '') || !counter.test(attempt) ||
        (mode === 'web-candidate' && process.argv.length > 5) ||
        (paired && (!counter.test(pairedRun ?? '') || !counter.test(pairedAttempt))) ||
        (!paired && pairedRun !== undefined) || (!pairEngine && !freshWebEngine && pairedEngineVersion !== undefined) ||
        (pairEngine && (mode === 'trial' || (!pairedEngineVersion && mode !== 'inspect')))) {
        throw new Error('Usage: node promote.mjs web-candidate <run-id> [attempt] or <inspect|trial|production-candidate> <run-id> [attempt] [engine-version|--desktop-run <run-id> [attempt]|--engine-run <run-id> <attempt> <engine-version>|--with-engine-run <run-id> <attempt> <engine-version>]');
    }
    const cf = cloudflare();
    const webReceipt = pairEngine ? await engineWebBaseline(cf, id, attempt) : await candidates(cf, id, attempt,
        mode === 'web-candidate' || freshWebEngine || (mode === 'production-candidate' && pairDesktop) ? 'web' : undefined);
    let receipt = webReceipt;
    if (paired) {
        const other = await candidates(cf, pairedRun, pairedAttempt, freshWebEngine ? 'engine' : undefined);
        if (freshWebEngine) receipt = combineFreshWebEnginePublication(webReceipt, other);
        else receipt = pairEngine ? combineEnginePublication(webReceipt, other) : combineDesktopPublication(webReceipt, other);
    }
    const workerHandoff = workerOption ? { ...workerOption, source: (await candidates(cf, workerOption.id, workerOption.attempt, 'web')).source } : null;
    const result = mode === 'inspect'
        ? { ...receipt, ...(receipt.desktop ? { desktopPublication: desktopDescriptor(receipt.desktop) } : {}),
            ...(receipt.desktopUpdate ? { desktopUpdatePublication: desktopDescriptor(receipt.desktopUpdate, desktopUpdateKind) } : {}) }
        : await prepare(cf, receipt, mode, id, pairEngine || freshWebEngine ? pairedEngineVersion : pairDesktop ? '' : releaseOption, attempt, workerHandoff);
    console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
