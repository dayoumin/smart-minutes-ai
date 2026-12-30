import { desktopArchiveFile, desktopInstallKind, desktopUpdateKind, isDesktopArchive, limits } from './contract.mjs';
import { DESKTOP_RELEASE_ORIGIN, parseDesktopInstallRelease, parseDesktopRelease } from '../../../desktop-app/src/desktopRelease.ts';

export const accountId = '57140ab2a81a65bf7507b8de95334a06';
export const apiRoot = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
export const stagingBucket = 'barorok-release-staging';
export const releasesBucket = 'barorok-releases';
export const approvalPrefix = '_release-approvals/';
export const sha = /^[a-f0-9]{64}$/;
export const installerName = /^Barorok-Local-Engine-Setup-[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?\.exe$/;
export const maxWebBytes = 16 * 1024 * 1024;
export const workerVersionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function engineHandoffInstallerName(title) {
    const match = typeof title === 'string' && /^Handoff (?:engine|both) (\S+)$/.exec(title);
    if (!match) return undefined;
    const name = `Barorok-Local-Engine-Setup-${match[1]}.exe`;
    return installerName.test(name) ? name : undefined;
}

export function validateCandidate(record, kind) {
    const key = typeof record?.key === 'string' && record.key.match(/^([a-f0-9]{40})\/[1-9]\d{0,19}\/[1-9]\d{0,19}\/[a-f0-9-]{36}\/(web\.zip|engine\.exe|desktop-(?:install|update)\.zip)$/);
    const max = kind === 'web.zip' ? maxWebBytes : limits.get(kind);
    if (!key || !max || key[2] !== kind || !Number.isSafeInteger(record.size) || record.size < 1 ||
        record.size > max || typeof record.sha256 !== 'string' || !sha.test(record.sha256)) {
        throw new Error(`Invalid ${kind} candidate`);
    }
    return key[1];
}

export function approvedWebArchiveKey(record) {
    validateCandidate(record, 'web.zip');
    return `approved-web/${record.key}`;
}

export function approvedWebVersionKey(version) {
    if (typeof version !== 'string' || !workerVersionId.test(version)) throw new Error('Invalid Worker version ID');
    return `approved-web-versions/${version}.json`;
}

export function approvedWebReceipt(record) {
    validateCandidate(record, 'web.zip');
    return { key: record.key, size: record.size, sha256: record.sha256 };
}

export function desktopDescriptor(record, kind = desktopInstallKind) {
    if (!isDesktopArchive(kind)) throw new Error('Invalid desktop ZIP kind');
    const commit = validateCandidate(record, kind);
    const update = kind === desktopUpdateKind;
    const release = {
        schemaVersion: 1, type: update ? 'portable-update' : 'portable-install', origin: DESKTOP_RELEASE_ORIGIN,
        commit, generatedAt: record.generatedAt, downloadPath: `/downloads/${record.name}`,
        bytes: record.size, sha256: record.sha256,
        ...(!update && record.version !== undefined ? { version: record.version } : {}),
    };
    const parsed = update ? parseDesktopRelease(release) : parseDesktopInstallRelease(release);
    if (record.name !== desktopArchiveFile(kind, commit) || !parsed ||
        (!update && record.version !== undefined && parsed.version !== record.version)) {
        throw new Error('Invalid desktop ZIP release metadata');
    }
    return { release };
}

export function verifyDesktopPair(desktop, desktopUpdate) {
    if (!desktopUpdate) return;
    const install = desktopDescriptor(desktop).release;
    const update = desktopDescriptor(desktopUpdate, desktopUpdateKind).release;
    const runPrefix = record => record.key.split('/').slice(0, 3).join('/');
    if (install.commit !== update.commit || install.generatedAt !== update.generatedAt || runPrefix(desktop) !== runPrefix(desktopUpdate)) {
        throw new Error('Desktop installation and update ZIPs must share a source, build timestamp and run attempt');
    }
    if (desktop.version !== desktopUpdate.version) {
        throw new Error('Desktop installation and update ZIPs must share a product version');
    }
}

export function combineDesktopPublication(web, desktop) {
    if (!web.web || web.engine || web.desktop || web.desktopUpdate || !desktop.desktop || desktop.engine ||
        validateCandidate(web.web, 'web.zip') !== web.source ||
        validateCandidate(desktop.desktop, desktopInstallKind) !== desktop.source) {
        throw new Error('Pair a web-only handoff with a verified desktop handoff');
    }
    desktopDescriptor(desktop.desktop);
    verifyDesktopPair(desktop.desktop, desktop.desktopUpdate);
    return { ...web, desktopSource: desktop.source, desktop: desktop.desktop,
        ...(desktop.desktopUpdate ? { desktopUpdate: desktop.desktopUpdate } : {}) };
}

export function combineEnginePublication(web, engine) {
    if (!web.web || web.engine || !engine.engine || engine.web || engine.desktop || engine.desktopUpdate ||
        validateCandidate(web.web, 'web.zip') !== web.source ||
        validateCandidate(engine.engine, 'engine.exe') !== engine.source) {
        throw new Error('Pair a verified web handoff with an engine-only handoff');
    }
    if (web.desktop && validateCandidate(web.desktop, desktopInstallKind) !== web.source) {
        throw new Error('The desktop baseline belongs to a different handoff');
    }
    return { source: web.source, web: web.web, engine: engine.engine, engineSource: engine.source,
        ...(web.activeVersion ? { activeVersion: web.activeVersion } : {}),
        ...(web.reuseApprovedWeb ? { reuseApprovedWeb: true } : {}),
        ...(web.desktop ? { desktopBaseline: desktopDescriptor(web.desktop) } : {}) };
}

export function hex(data) {
    return Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, '0')).join('');
}
