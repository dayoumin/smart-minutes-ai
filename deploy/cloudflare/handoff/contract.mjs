export const audience = 'https://barorok-release-handoff.ecomarin.workers.dev';
export const issuer = 'https://token.actions.githubusercontent.com';
export const partSize = 8 * 1024 * 1024;
export const limits = new Map([['web.zip', 64 * 1024 * 1024], ['engine.exe', 1024 * 1024 * 1024]]);
export const sha256Pattern = /^[a-f0-9]{64}$/;
export const sessionPattern = /^[a-f0-9-]{36}$/;
