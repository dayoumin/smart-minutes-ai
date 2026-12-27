// Records which controls the simulations show and which of them they really press.
// playwrightBrowsers.mjs turns it on when BUTTON_COVERAGE_DIR is set.
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const watchControls = () => {
  const CONTROLS = 'button, a[href], select, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], input[type="checkbox"], input[type="radio"]';
  const clean = text => (text ?? '').replace(/\s+/g, ' ').trim();
  const labelOf = element => {
    const labelled = element.getAttribute('aria-labelledby')?.split(' ').map(id => document.getElementById(id)?.textContent).join(' ');
    return clean(element.getAttribute('aria-label') || labelled || element.labels?.[0]?.textContent
      || (element.tagName === 'SELECT' ? '' : element.textContent) || element.title);
  };
  const placeOf = element => {
    const box = element.closest('dialog, [role="dialog"], [role="alertdialog"], [role="menu"]');
    if (box) {
      const title = box.getAttribute('aria-label') || document.getElementById(box.getAttribute('aria-labelledby') ?? '')?.textContent;
      return clean(title) || box.getAttribute('role') || 'dialog';
    }
    return element.closest('aside[data-settings-focus-scope], .barorok-navigation') ? '왼쪽 메뉴' : '본문';
  };
  const describe = element => ({
    place: placeOf(element), label: labelOf(element), kind: element.getAttribute('role') || element.type || element.tagName.toLowerCase(),
  });
  const sent = new Set();
  const send = (event, element) => {
    const entry = { event, ...describe(element) };
    const key = JSON.stringify(entry);
    if (!entry.label || sent.has(key)) return;
    sent.add(key);
    void window.__recordControl?.(entry);
  };
  let queued = false;
  const scan = () => {
    queued = false;
    for (const element of document.querySelectorAll(CONTROLS)) {
      if (element.disabled || element.getAttribute('aria-disabled') === 'true' || element.closest('[inert]')) continue;
      if (element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden') send('shown', element);
    }
  };
  const queue = () => { if (!queued) { queued = true; setTimeout(scan, 50); } };
  const pressed = event => {
    const element = event.target instanceof Element ? event.target.closest(CONTROLS) : null;
    if (element && element.getAttribute('aria-disabled') !== 'true') send('pressed', element);
  };
  document.addEventListener('click', pressed, true);
  document.addEventListener('change', pressed, true);
  new MutationObserver(queue).observe(document, { subtree: true, childList: true, attributes: true });
  queue();
};

export const recordButtonCoverage = (browser, directory) => {
  const entries = new Map();
  // browser.newPage opens its own context through newContext, so this covers both.
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async options => {
    const context = await newContext(options);
    await context.exposeBinding('__recordControl', (_source, entry) => { entries.set(JSON.stringify(entry), entry); });
    await context.addInitScript(watchControls);
    return context;
  };
  process.once('exit', () => {
    mkdirSync(directory, { recursive: true });
    const script = basename(process.argv[1] ?? 'unknown', '.mjs');
    const name = [script, ...process.argv.slice(2), process.pid].join('-').replace(/[^\w-]/g, '_');
    writeFileSync(join(directory, `${name}.json`), JSON.stringify({ script, entries: [...entries.values()] }));
  });
  return browser;
};
