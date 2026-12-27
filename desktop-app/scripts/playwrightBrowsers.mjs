// Point Playwright at this repository's browser cache (<repo>/.cache/ms-playwright) unless the
// caller already chose one. The repository folder name differs between PCs, so no absolute path.
// Playwright reads this variable when it is first imported: import this module before 'playwright'.
import { fileURLToPath } from 'node:url';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL('../../.cache/ms-playwright', import.meta.url));

// An engine installed on this PC must never answer a test. Requests a test leaves unanswered fail as if no
// engine were running; answers given with page.route still work, because they come before the network.
const { chromium } = await import('playwright');
const launch = chromium.launch.bind(chromium);
chromium.launch = async (options = {}) => {
  const browser = await launch({
    ...options, args: [...(options.args ?? []), '--host-resolver-rules=MAP 127.0.0.1:17863 ~NOTFOUND'],
  });
  const coverage = process.env.BUTTON_COVERAGE_DIR;
  return coverage ? (await import('./buttonCoverage.mjs')).recordButtonCoverage(browser, coverage) : browser;
};
