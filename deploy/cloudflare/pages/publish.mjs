import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { githubPagesProxy } from '../handoff/github-worker.mjs';
import { apiRoot, workerVersionId } from '../handoff/promotion-contract.mjs';

const projectName = 'nifs-lmo';
const projectId = '75f77c6f-2678-4f43-ab81-030478b0349d';
const domain = `${projectName}.pages.dev`;
const branch = 'main';
const route = `/pages/projects/${projectName}`;
const compatibilityDate = '2026-10-18';
const serviceBinding = { service: 'barorok', environment: 'production' };

async function result(response, name) {
    let data;
    try { data = await response.json(); } catch {
        throw new Error(`${name} returned HTTP ${response.status} without JSON`);
    }
    if (!response.ok || data.success !== true || !data.result) {
        const code = data.errors?.[0]?.code;
        throw new Error(`${name} returned HTTP ${response.status}${Number.isInteger(code) ? ` (Cloudflare ${code})` : ''}`);
    }
    return data.result;
}

async function project(cf) {
    // cf is the existing OAuth client rooted at the fixed production account.
    const value = await result(await cf(route), 'Pages project lookup');
    if (value.id !== projectId || value.name !== projectName || value.subdomain !== domain ||
        value.production_branch !== branch || value.source != null) {
        throw new Error('The Pages project, account or production branch differs from the approved target');
    }
    // Pages uses the project deployment configuration for service bindings.
    // A successful bundle upload alone does not establish that BAROROK is bound.
    const production = value.deployment_configs?.production;
    const services = production?.services;
    if (production?.compatibility_date !== compatibilityDate || !services || Object.keys(services).length !== 1 ||
        !isDeepStrictEqual(services.BAROROK, serviceBinding)) {
        throw new Error('The Pages production compatibility date or BAROROK service binding differs from the approved configuration');
    }
    const active = value.canonical_deployment?.id ?? null;
    if (active !== null && !workerVersionId.test(active)) throw new Error('Invalid Pages production baseline');
    return { active };
}

function receiptFor({ source, id, attempt }, artifact, active) {
    return { projectId, source, id, attempt, artifactId: artifact.artifactId, sha256: artifact.sha256, previousDeployment: active };
}

export async function preparePagesProxy(cf, handoff, request) {
    const artifact = githubPagesProxy(handoff.source, handoff.id, handoff.attempt, request);
    const { active } = await project(cf);
    return receiptFor(handoff, artifact, active);
}

export async function createPagesUpload(artifact, source) {
    // Wrangler Pages serializes an inner Worker multipart into the _worker.bundle
    // part of the deployment request. No bundling or local source reads are needed.
    const inner = new FormData();
    inner.set('metadata', JSON.stringify({ main_module: artifact.main, compatibility_date: compatibilityDate,
        bindings: [{ name: 'BAROROK', type: 'service', ...serviceBinding }] }));
    inner.set(artifact.main, new File([artifact.contents], artifact.main, { type: 'application/javascript+module' }));
    const bundle = await new Response(inner).blob();
    const form = new FormData();
    form.set('manifest', '{}'); // This advanced-mode proxy has no separate assets.
    form.set('branch', branch);
    form.set('commit_hash', source);
    form.set('commit_dirty', 'false');
    form.set('_worker.bundle', new File([bundle], '_worker.bundle'));
    return form;
}

function verifyDeployment(value, source) {
    if (!workerVersionId.test(value.id ?? '') || value.project_id !== projectId || value.project_name !== projectName ||
        value.environment !== 'production' || value.deployment_trigger?.metadata?.branch !== branch ||
        value.deployment_trigger.metadata.commit_hash !== source || value.deployment_trigger.metadata.commit_dirty !== false) {
        throw new Error('Cloudflare did not confirm the selected Pages production deployment');
    }
}

async function requireActiveWorker(cf, version, receipt) {
    if (!workerVersionId.test(version ?? '')) throw new Error('Supply the activated barorok Worker version');
    const value = await result(await cf('/workers/scripts/barorok/deployments?per_page=1'), 'Active Worker lookup');
    const receiving = value.deployments?.[0]?.versions?.filter(entry => entry.percentage !== 0);
    if (receiving?.length !== 1 || receiving[0].percentage !== 100 || receiving[0].version_id !== version) {
        throw new Error('Activate the verified barorok Worker before publishing the Pages proxy');
    }
    const deployed = await result(await cf(`/workers/workers/barorok/versions/${version}`), 'Active Worker version');
    if (deployed.id !== version || deployed.annotations?.['workers/tag'] !== receipt.source ||
        deployed.annotations?.['workers/message'] !== `GitHub Actions ${receipt.id}`) {
        throw new Error('The active Worker version does not match the approved Pages source and GitHub run');
    }
}

export async function publishPagesProxy(cf, approved, workerVersion, request) {
    const artifact = githubPagesProxy(approved.source, approved.id, approved.attempt, request);
    const { active } = await project(cf);
    if (!isDeepStrictEqual(approved, receiptFor(approved, artifact, active))) {
        throw new Error('The Pages proxy artifact or production baseline differs from the approved receipt');
    }
    await requireActiveWorker(cf, workerVersion, approved);
    const form = await createPagesUpload(artifact, approved.source);
    // A timed-out POST might have changed the project. Do not retry blindly.
    const value = await result(await cf(`${route}/deployments`, { method: 'POST', body: form }), 'Pages production deployment');
    verifyDeployment(value, approved.source);
    return { ...approved, workerVersion, deploymentId: value.id };
}

export async function verifyPagesProxy(cf, receipt) {
    if (receipt.projectId !== projectId || !workerVersionId.test(receipt.deploymentId ?? '') ||
        !/^[a-f0-9]{40}$/.test(receipt.source ?? '')) throw new Error('Supply the confirmed Pages publication receipt');
    const value = await result(await cf(`${route}/deployments/${receipt.deploymentId}`), 'Pages deployment verification');
    verifyDeployment(value, receipt.source);
    if (value.latest_stage?.status !== 'success' || value.uses_functions !== true ||
        (await project(cf)).active !== receipt.deploymentId) {
        throw new Error('The Pages production deployment has not been confirmed active; check its status before retrying');
    }
    await requireActiveWorker(cf, receipt.workerVersion, receipt);
    return receipt;
}

export function parsePagesReceipt(text) {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
}

function cloudflare() {
    const wrapper = fileURLToPath(new URL('../wrangler.mjs', import.meta.url));
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const login = spawnSync(process.execPath, [wrapper, 'auth', 'token', '--json'], {
        cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000,
    });
    if (login.status !== 0) throw new Error('Wrangler OAuth lookup failed');
    const credential = JSON.parse(login.stdout);
    if (credential.type !== 'oauth' || typeof credential.token !== 'string') {
        throw new Error('Use the PC’s existing Wrangler OAuth login');
    }
    return (path, { method = 'GET', body } = {}) => fetch(apiRoot + path, {
        method, headers: { authorization: `Bearer ${credential.token}` }, body,
        redirect: 'error', signal: AbortSignal.timeout(120000),
    });
}

async function main(args) {
    const [mode, first, second, third, ...extra] = args;
    if (extra.length || !(mode === 'prepare' && first && second && third ||
        mode === 'publish' && first && second && !third || mode === 'verify' && first && !second)) {
        throw new Error('Usage: prepare <web-run> <attempt> <source> | publish <approved-pages-receipt.json> <workerVersion> | verify <published-receipt.json>');
    }
    const cf = cloudflare();
    if (mode === 'prepare') return preparePagesProxy(cf, { id: first, attempt: second, source: third });
    const receipt = parsePagesReceipt(await readFile(first, 'utf8'));
    return mode === 'publish' ? publishPagesProxy(cf, receipt, second) : verifyPagesProxy(cf, receipt);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    try { console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
