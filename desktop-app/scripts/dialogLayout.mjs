import assert from 'node:assert/strict';

// Only use for short states. A long list or a small viewport may legitimately scroll.
export async function assertNoDialogScroll(dialog) {
  const overflow = await dialog.evaluate(root => [root, ...root.querySelectorAll('*')]
    .filter(el => el === root || /auto|scroll/.test(getComputedStyle(el).overflowY))
    .filter(el => el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)
    .map(el => [el.tagName, el.className, el.scrollHeight - el.clientHeight, el.scrollWidth - el.clientWidth]));
  assert.deepEqual(overflow, [], 'short dialog content should fit without scrolling');
}
