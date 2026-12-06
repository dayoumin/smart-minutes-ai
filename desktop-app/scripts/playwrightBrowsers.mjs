// Point Playwright at this repository's browser cache (<repo>/.cache/ms-playwright) unless the
// caller already chose one. The repository folder name differs between PCs, so no absolute path.
// Playwright reads this variable when it is first imported: import this module before 'playwright'.
import { fileURLToPath } from 'node:url';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL('../../.cache/ms-playwright', import.meta.url));
