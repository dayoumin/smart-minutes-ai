/** Portable desktop releases have build identities; tauri.conf.json's version is not a release version. */
export interface DesktopReleaseIdentity {
    commit: string;
    generatedAt: string;
}

export interface DesktopRelease extends DesktopReleaseIdentity {
    downloadUrl: string;
    bytes: number;
    sha256: string;
}

interface DesktopInstallRelease extends DesktopRelease {
    version?: string;
}

export const DESKTOP_RELEASE_ORIGIN = 'https://barorok.ecomarin.workers.dev';
const commitPattern = /^[a-f0-9]{40}$/;
const productVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/;

export const isBuildTimestamp = (value: unknown): value is string => {
    if (typeof value !== 'string' || !timestampPattern.test(value) || !Number.isFinite(Date.parse(value))) return false;
    // Date.parse normalizes impossible dates such as February 30 instead of rejecting them.
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(5, 7));
    const day = Number(value.slice(8, 10));
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]
        && Number(value.slice(11, 13)) < 24;
};

// Review versions are also used in the installer's download name.
export const isReviewReleaseVersion = (value: unknown): value is string => typeof value === 'string'
    && value.length <= 32 && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(value);

export const parseDesktopReleaseIdentity = (value: unknown): DesktopReleaseIdentity | null => {
    if (!value || typeof value !== 'object') return null;
    const identity = value as Record<string, unknown>;
    if (typeof identity.commit !== 'string' || !commitPattern.test(identity.commit)
        || !isBuildTimestamp(identity.generatedAt)) return null;
    return { commit: identity.commit, generatedAt: identity.generatedAt };
};

/** Same builds and older build dates never prompt an update; unknown/development builds fail closed. */
export const isNewerDesktopRelease = (latest: unknown, installed: unknown): boolean => {
    const candidate = parseDesktopReleaseIdentity(latest);
    const current = parseDesktopReleaseIdentity(installed);
    return !!candidate && !!current && candidate.commit !== current.commit
        && Date.parse(candidate.generatedAt) > Date.parse(current.generatedAt);
};

export const parseDesktopRelease = (value: unknown): DesktopRelease | null => {
    const identity = parseDesktopReleaseIdentity(value);
    if (!identity) return null;
    const payload = value as Record<string, unknown>;
    if (payload.schemaVersion !== 1 || payload.type !== 'portable-update'
        || payload.origin !== DESKTOP_RELEASE_ORIGIN
        || payload.downloadPath !== `/downloads/lmo_audio_update_${identity.commit}.zip`
        || !Number.isSafeInteger(payload.bytes) || Number(payload.bytes) <= 0
        || typeof payload.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(payload.sha256)) return null;
    return {
        ...identity, downloadUrl: `${DESKTOP_RELEASE_ORIGIN}${payload.downloadPath}`,
        bytes: Number(payload.bytes), sha256: payload.sha256,
    };
};

/** A new installation is a different artifact from an existing installation's update. */
export const parseDesktopInstallRelease = (value: unknown): DesktopInstallRelease | null => {
    const identity = parseDesktopReleaseIdentity(value);
    if (!identity) return null;
    const payload = value as Record<string, unknown>;
    if (payload.schemaVersion !== 1 || payload.type !== 'portable-install'
        || payload.origin !== DESKTOP_RELEASE_ORIGIN
        || payload.downloadPath !== `/downloads/lmo_audio_install_${identity.commit}.zip`
        || !Number.isSafeInteger(payload.bytes) || Number(payload.bytes) <= 0
        || typeof payload.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(payload.sha256)) return null;
    const release: DesktopInstallRelease = {
        ...identity, downloadUrl: `${DESKTOP_RELEASE_ORIGIN}${payload.downloadPath}`,
        bytes: Number(payload.bytes), sha256: payload.sha256,
    };
    if (typeof payload.version === 'string' && productVersionPattern.test(payload.version)) {
        release.version = payload.version;
    }
    return release;
};

export type DesktopInstallLookup =
    | { status: 'available'; release: DesktopInstallRelease; reviewTrial?: boolean; reviewTrialBytes?: number;
        reviewTrialVersion?: string; reviewTrialGeneratedAt?: string }
    | { status: 'unpublished' | 'error' };

/** Read public metadata only; the archive is requested by the user's separate download click. */
export const fetchDesktopInstallRelease = async (signal?: AbortSignal): Promise<DesktopInstallLookup> => {
    const feedOrigin = globalThis.location?.origin === 'https://nifs-lmo.pages.dev'
        ? 'https://nifs-lmo.pages.dev' : DESKTOP_RELEASE_ORIGIN;
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt += 1) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal?.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, 5000);
        try {
            const response = await fetch(`${feedOrigin}/downloads/desktop-install-beta.json`, {
                signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
                referrerPolicy: 'no-referrer',
            });
            if (response.status >= 500) continue;
            if (response.status === 404) return { status: 'unpublished' };
            if (!response.ok) return { status: 'error' };
            const release = parseDesktopInstallRelease(await response.json());
            if (release && response.headers?.get('X-Review-Trial') === 'available') {
                const rawBytes = response.headers.get('X-Review-Trial-Bytes');
                const bytes = rawBytes && /^[1-9]\d*$/.test(rawBytes) ? Number(rawBytes) : null;
                const version = response.headers.get('X-Review-Trial-Version');
                const generatedAt = response.headers.get('X-Review-Trial-Built-At');
                return { status: 'available', release, reviewTrial: true,
                    ...(bytes !== null && Number.isSafeInteger(bytes) ? { reviewTrialBytes: bytes } : {}),
                    ...(isReviewReleaseVersion(version) ? { reviewTrialVersion: version } : {}),
                    ...(isBuildTimestamp(generatedAt) ? { reviewTrialGeneratedAt: generatedAt } : {}),
                };
            }
            return release ? { status: 'available', release } : { status: 'error' };
        } catch (error) {
            if (!controller.signal.aborted && !(error instanceof TypeError)) return { status: 'error' };
        } finally {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abort);
            abort();
        }
    }
    return { status: 'error' };
};

/** Only public release metadata leaves the app. Local credentials and meeting data are never sent. */
export const fetchDesktopRelease = async (signal?: AbortSignal): Promise<DesktopRelease | null> => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) controller.abort();
    const timeout = setTimeout(abort, 5000);
    try {
        const response = await fetch(`${DESKTOP_RELEASE_ORIGIN}/downloads/desktop-beta.json`, {
            signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
            referrerPolicy: 'no-referrer',
        });
        if (!response.ok) return null;
        return parseDesktopRelease(await response.json());
    } catch {
        return null;
    } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
    }
};
