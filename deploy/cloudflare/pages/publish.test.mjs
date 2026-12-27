import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { parsePagesReceipt, preparePagesProxy, publishPagesProxy, verifyPagesProxy } from './publish.mjs';

const source = 'a'.repeat(40);
const body = Buffer.from('export default {fetch(request, env) { return env.BAROROK.fetch(request); }}');
const archive = zipSync({ '_worker.js': body });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const projectId = '75f77c6f-2678-4f43-ab81-030478b0349d';
const route = '/pages/projects/nifs-lmo';
const workerVersion = '11111111-1111-1111-1111-111111111111';
const deploymentId = '22222222-2222-2222-2222-222222222222';
const handoff = { source, id: '12', attempt: '2' };
const productionConfig = { compatibility_date: '2026-10-18', services: { BAROROK: { service: 'barorok', environment: 'production' } } };

test('accepts a PowerShell UTF-8 BOM in the JSON receipt', () => {
    const receipt = { projectId, ...handoff };
    assert.deepEqual(parsePagesReceipt('\uFEFF' + JSON.stringify(receipt)), receipt);
    assert.deepEqual(parsePagesReceipt(JSON.stringify(receipt)), receipt);
});

function github({ run = {}, item = {}, bytes = archive, main = source } = {}) {
    return path => {
        if (path === '/git/ref/heads/main') return JSON.stringify({ object: { sha: main } });
        if (path === '/actions/runs/12/attempts/2') return JSON.stringify({
            id: 12, run_attempt: 2, conclusion: 'success', event: 'workflow_dispatch', head_branch: 'main',
            head_sha: source, path: '.github/workflows/cloudflare-release-handoff.yml', ...run,
        });
        if (path === '/actions/artifacts/9/zip') return bytes;
        assert.equal(path, '/actions/runs/12/artifacts?name=nifs-lmo-pages-proxy-2');
        return JSON.stringify({ total_count: 1, artifacts: [{
            id: 9, name: 'nifs-lmo-pages-proxy-2', expired: false, size_in_bytes: bytes.length,
            digest: `sha256:${digest(bytes)}`, workflow_run: { id: 12, head_sha: source, head_branch: 'main' }, ...item,
        }] });
    };
}

function cloudflare({ project = {}, deployment = {}, activeWorker = workerVersion, annotations = {} } = {}) {
    let active = null;
    let projectOverrides = project;
    const posts = [];
    const result = value => Response.json({ success: true, result: value });
    const value = { id: deploymentId, project_id: projectId, project_name: 'nifs-lmo', environment: 'production',
        deployment_trigger: { metadata: { branch: 'main', commit_hash: source, commit_dirty: false } },
        uses_functions: true, latest_stage: { status: 'success' }, ...deployment };
    const cf = async (path, options) => {
        if (path === route) return result({ id: projectId, name: 'nifs-lmo', subdomain: 'nifs-lmo.pages.dev',
            production_branch: 'main', source: null, canonical_deployment: active ? { id: active } : null,
            deployment_configs: { production: productionConfig }, ...projectOverrides });
        if (path === '/workers/scripts/barorok/deployments?per_page=1') {
            return result({ deployments: [{ versions: [{ version_id: activeWorker, percentage: 100 }] }] });
        }
        if (path === `/workers/workers/barorok/versions/${workerVersion}`) {
            return result({ id: activeWorker, annotations: { 'workers/tag': source, 'workers/message': 'GitHub Actions 12', ...annotations } });
        }
        if (path === `${route}/deployments/${deploymentId}`) return result(value);
        assert.equal(path, `${route}/deployments`);
        assert.equal(options.method, 'POST');
        posts.push(options.body);
        active = deploymentId;
        return result(value);
    };
    return { cf, posts, setActive: id => { active = id; }, setProject: value => { projectOverrides = value; } };
}

test('Pages publication checks a pinned project and sends only the approved GitHub module', async () => {
    const { cf, posts } = cloudflare();
    const receipt = await preparePagesProxy(cf, handoff, github());
    assert.deepEqual(receipt, { projectId, ...handoff, artifactId: 9, sha256: digest(body), previousDeployment: null });
    assert.equal(posts.length, 0);
    const published = await publishPagesProxy(cf, receipt, workerVersion, github());
    assert.equal(published.deploymentId, deploymentId);
    assert.equal(posts.length, 1);
    const form = posts[0];
    assert.deepEqual([...form.keys()], ['manifest', 'branch', 'commit_hash', 'commit_dirty', '_worker.bundle']);
    assert.equal(form.get('manifest'), '{}');
    assert.equal(form.get('branch'), 'main');
    assert.equal(form.get('commit_hash'), source);
    assert.equal(form.get('commit_dirty'), 'false');
    const bundle = form.get('_worker.bundle');
    assert.equal(bundle.name, '_worker.bundle');
    // Wrangler's bundle file embeds multipart bytes; infer its own boundary.
    const bytes = Buffer.from(await bundle.arrayBuffer());
    const boundary = bytes.subarray(2, bytes.indexOf('\r\n')).toString();
    const nested = await new Response(bytes, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }).formData();
    assert.deepEqual([...nested.keys()], ['metadata', '_worker.js']);
    assert.deepEqual(JSON.parse(nested.get('metadata')), { main_module: '_worker.js', compatibility_date: '2026-10-18',
        bindings: [{ name: 'BAROROK', type: 'service', service: 'barorok', environment: 'production' }] });
    assert.equal(nested.get('_worker.js').type, 'application/javascript+module');
    assert.deepEqual(Buffer.from(await nested.get('_worker.js').arrayBuffer()), body);
    assert.deepEqual(await verifyPagesProxy(cf, published), published);
    await assert.rejects(publishPagesProxy(cf, receipt, workerVersion, github()), /approved receipt/);
    assert.equal(posts.length, 1);
});

test('rejects wrong run or artifact contents without any Pages deployment', async () => {
    const { cf, posts } = cloudflare();
    for (const options of [{ run: { conclusion: 'failure' } }, { run: { path: 'unrelated.yml' } }, { run: { run_attempt: 3 } },
        { main: 'b'.repeat(40) }, { item: { digest: 'wrong' } }, { item: { expired: true } },
        { item: { workflow_run: {} } }, { bytes: zipSync({ '_worker.js': body, 'extra.js': body }) },
        { bytes: zipSync({ '_worker.js': new Uint8Array(16385) }) }]) {
        await assert.rejects(preparePagesProxy(cf, handoff, github(options)));
    }
    assert.equal(posts.length, 0);
});

test('active Worker ID alone is insufficient unless it matches the approved source and run', async () => {
    for (const annotations of [{ 'workers/tag': 'b'.repeat(40) }, { 'workers/message': 'GitHub Actions 13' }]) {
        const { cf, posts } = cloudflare({ annotations });
        const receipt = await preparePagesProxy(cf, handoff, github());
        await assert.rejects(publishPagesProxy(cf, receipt, workerVersion, github()), /approved Pages source and GitHub run/);
        assert.equal(posts.length, 0);
    }
});

test('rejects changed project, production branch, receipt, baseline or inactive Worker before publishing', async () => {
    for (const project of [{ id: deploymentId }, { name: 'other' }, { subdomain: 'other.pages.dev' },
        { production_branch: 'preview' }, { source: { type: 'github' } }]) {
        const { cf, posts } = cloudflare({ project });
        await assert.rejects(preparePagesProxy(cf, handoff, github()), /approved target/);
        assert.equal(posts.length, 0);
    }
    const { cf, posts, setActive } = cloudflare({ activeWorker: deploymentId });
    const receipt = await preparePagesProxy(cf, handoff, github());
    await assert.rejects(publishPagesProxy(cf, receipt, workerVersion, github()), /Activate the verified/);
    await assert.rejects(publishPagesProxy(cf, { ...receipt, sha256: 'b'.repeat(64) }, workerVersion, github()), /approved receipt/);
    setActive(deploymentId);
    await assert.rejects(publishPagesProxy(cf, receipt, workerVersion, github()), /approved receipt/);
    assert.equal(posts.length, 0);
});

test('cannot confirm a failed or unactivated Pages deployment', async () => {
    const { cf } = cloudflare({ deployment: { latest_stage: { status: 'failure' } } });
    const receipt = await preparePagesProxy(cf, handoff, github());
    const published = await publishPagesProxy(cf, receipt, workerVersion, github());
    await assert.rejects(verifyPagesProxy(cf, published), /not been confirmed active/);
});

test('requires the correct project production binding and compatibility before and after upload', async () => {
    const invalid = [undefined, {}, { production: {} }, { production: { compatibility_date: '2026-10-18' } },
        { production: { ...productionConfig, services: {} } },
        { production: { ...productionConfig, compatibility_date: '2026-10-17' } },
        { production: { ...productionConfig, services: { BAROROK: { service: 'other', environment: 'production' } } } },
        { production: { ...productionConfig, services: { BAROROK: { service: 'barorok' } } } },
        { production: { ...productionConfig, services: { BAROROK: { service: 'barorok', environment: 'preview' } } } },
        { production: { ...productionConfig, services: { ...productionConfig.services, OTHER: { service: 'other', environment: 'production' } } } }];
    const { cf, posts, setProject } = cloudflare();
    const receipt = await preparePagesProxy(cf, handoff, github());
    for (const config of invalid) {
        setProject({ deployment_configs: config });
        await assert.rejects(preparePagesProxy(cf, handoff, github()), /BAROROK service binding/);
        await assert.rejects(publishPagesProxy(cf, receipt, workerVersion, github()), /BAROROK service binding/);
    }
    assert.equal(posts.length, 0);
    setProject({});
    const published = await publishPagesProxy(cf, receipt, workerVersion, github());
    setProject({ deployment_configs: { production: { ...productionConfig, services: {} } } });
    await assert.rejects(verifyPagesProxy(cf, published), /BAROROK service binding/);
    assert.equal(posts.length, 1);
});
