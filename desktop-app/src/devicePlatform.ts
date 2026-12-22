export const browserPlatform = (): string => {
    const { userAgentData } = navigator as Navigator & { userAgentData?: { platform?: string } };
    return userAgentData?.platform || navigator.platform || '';
};

/** The connection program and the desktop app are Windows builds. An unknown platform is not turned away. */
export const canRunWindowsPrograms = (platform: string = browserPlatform()): boolean =>
    !/^(mac|ios|iphone|ipad|ipod|android|linux|chrom(e|ium) ?os|cros|freebsd)/i.test(platform);
