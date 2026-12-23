import type { RuntimeKind } from './runtimeEnvironment';

export type LocalEngineTransportState =
    | 'checking'
    | 'unreachable'
    | 'reachable'
    | 'incompatible'
    | 'error';

export type LocalEngineAuthorizationState =
    | 'unknown'
    | 'unpaired'
    | 'authenticated'
    | 'expired'
    | 'revoked';

export type LocalEngineCapability =
    | 'analysis'
    | 'model-management'
    | 'meeting-storage'
    | 'export';

export interface LocalEngineConnectionSnapshot {
    runtime: RuntimeKind;
    engineVersion?: string;
    transport: LocalEngineTransportState;
    authorization: LocalEngineAuthorizationState;
    capabilities: ReadonlySet<LocalEngineCapability>;
    updateRequired: boolean;
    checkedAt: number | null;
    reason?: string;
    /** Why an unreachable engine is not the engine's fault, when the browser lets us tell. */
    blockedBy?: LocalEngineBlockedCause;
    /** The last press found a running engine but the user closed the browser's prompt. */
    promptClosed?: boolean;
}

export const requiresLocalEngineUpdate = (snapshot: LocalEngineConnectionSnapshot): boolean =>
    snapshot.updateRequired || snapshot.transport === 'incompatible';

/**
 * - browser-permission: the browser denied this site access to apps on this PC.
 * - permission-prompt: the browser has not been allowed yet; it asks on the user's next check.
 * - permission-pending: the user's own check is running and the browser's prompt may be on screen.
 * - response-blocked: the engine answered but the browser refused the response,
 *   e.g. an extension rewrote the request's Origin so CORS no longer matched.
 */
export type LocalEngineBlockedCause = 'browser-permission' | 'permission-prompt' | 'permission-pending' | 'response-blocked';

export interface LocalEngineProbePayload {
    product_id: string;
    engine_version: string;
    api_contract_version: number;
    capabilities: string[];
    auth_state: string;
    pairing_available: boolean;
    pairing_mode?: 'browser-connection';
    update_required: boolean;
}

export const LOCAL_ENGINE_PRODUCT_ID = 'barorok-local-engine';
export const SUPPORTED_API_CONTRACT_VERSIONS = new Set([1]);
export const probeRequiresLocalEngineUpdate = (probe: LocalEngineProbePayload): boolean =>
    probe.update_required || !SUPPORTED_API_CONTRACT_VERSIONS.has(probe.api_contract_version);
const LOCAL_ENGINE_CAPABILITIES = new Set<LocalEngineCapability>([
    'analysis',
    'model-management',
    'meeting-storage',
    'export',
]);

export const createInitialLocalEngineConnection = (
    runtime: RuntimeKind,
): LocalEngineConnectionSnapshot => ({
    runtime,
    transport: 'checking',
    authorization: 'unknown',
    capabilities: new Set(),
    updateRequired: false,
    checkedAt: null,
});

export const updateLocalEngineTransport = (
    previous: LocalEngineConnectionSnapshot,
    transport: LocalEngineTransportState,
    checkedAt = Date.now(),
    blockedBy?: LocalEngineBlockedCause | null,
    promptClosed?: boolean,
): LocalEngineConnectionSnapshot => ({
        ...previous,
        transport,
        checkedAt,
        // A background re-check keeps the known block so its guidance does not flicker away.
        // A background check preserves the last cause. null clears only an undecided/answered prompt;
        // known denied/response blocks keep their recovery action until the probe settles.
        blockedBy: transport === 'checking'
            ? blockedBy === null && (previous.blockedBy === 'permission-prompt' || previous.blockedBy === 'permission-pending')
                ? undefined : blockedBy ?? previous.blockedBy
            : transport === 'unreachable' ? blockedBy ?? undefined : undefined,
        // A background check cannot tell while the permission is undecided, so the last press decides.
        promptClosed: transport === 'checking' || (transport === 'unreachable' && blockedBy === 'permission-prompt')
            ? blockedBy === null ? undefined : promptClosed ?? previous.promptClosed : undefined,
    });

export const parseLocalEngineProbe = (value: unknown): LocalEngineProbePayload | null => {
    if (!value || typeof value !== 'object') return null;
    const payload = value as Partial<LocalEngineProbePayload>;
    if (
        payload.product_id !== LOCAL_ENGINE_PRODUCT_ID
        || typeof payload.engine_version !== 'string'
        || !Number.isInteger(payload.api_contract_version)
        || !Array.isArray(payload.capabilities)
        || payload.capabilities.some(item => typeof item !== 'string')
        || typeof payload.auth_state !== 'string'
        || typeof payload.pairing_available !== 'boolean'
        || typeof payload.update_required !== 'boolean'
    ) {
        return null;
    }
    return payload as LocalEngineProbePayload;
};

export const applyLocalEngineProbe = (
    previous: LocalEngineConnectionSnapshot,
    payload: LocalEngineProbePayload,
    checkedAt = Date.now(),
): LocalEngineConnectionSnapshot => {
    const compatible = SUPPORTED_API_CONTRACT_VERSIONS.has(payload.api_contract_version);
    const authorization: LocalEngineAuthorizationState = previous.authorization === 'unknown'
        ? 'unpaired'
        : previous.authorization;
    const supportedCapabilities = new Set(payload.capabilities.filter(
        (capability): capability is LocalEngineCapability => LOCAL_ENGINE_CAPABILITIES.has(
            capability as LocalEngineCapability,
        ),
    ));
    const capabilities = authorization === 'authenticated'
        ? new Set(
            [...previous.capabilities].filter(capability => supportedCapabilities.has(capability)),
        )
        : supportedCapabilities;
    return {
        ...previous,
        engineVersion: payload.engine_version,
        transport: compatible ? 'reachable' : 'incompatible',
        authorization,
        capabilities: compatible ? capabilities : new Set(),
        // Keep the authoritative requirement while the transport is checking again.
        updateRequired: probeRequiresLocalEngineUpdate(payload),
        checkedAt,
        blockedBy: undefined,
        promptClosed: undefined,
        reason: compatible ? undefined : '지원하지 않는 로컬 엔진 API 버전입니다.',
    };
};

export const applyLocalEngineAuthorization = (
    previous: LocalEngineConnectionSnapshot,
    authorization: LocalEngineAuthorizationState,
    capabilities: Iterable<LocalEngineCapability> = [],
    checkedAt = Date.now(),
): LocalEngineConnectionSnapshot => ({
    ...previous,
    authorization,
    capabilities: authorization === 'authenticated'
        ? new Set(
            [...capabilities].filter(capability => LOCAL_ENGINE_CAPABILITIES.has(capability)),
        )
        : new Set(),
    checkedAt,
});

export const transportFromHealthEvidence = (
    responseReceived: boolean,
): LocalEngineTransportState => responseReceived ? 'reachable' : 'unreachable';

export const isLatestTransportCheck = (
    currentCheckId: number,
    candidateCheckId: number,
): boolean => currentCheckId === candidateCheckId;

export const isLatestAuthorizationCheck = isLatestTransportCheck;

export const isLocalEngineConnected = (
    snapshot: LocalEngineConnectionSnapshot,
): boolean => snapshot.transport === 'reachable'
    && snapshot.authorization === 'authenticated';

export const canUseLocalEngineCapability = (
    snapshot: LocalEngineConnectionSnapshot,
    capability: LocalEngineCapability,
): boolean => isLocalEngineConnected(snapshot) && snapshot.capabilities.has(capability);
