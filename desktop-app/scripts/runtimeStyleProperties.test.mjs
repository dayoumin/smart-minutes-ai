import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeStyleProperties } from './runtimeStyleProperties.mjs';

test('counts measured DOM properties without accepting comments, removals or other setters', () => {
    const props = runtimeStyleProperties('Hint.tsx', `
        // node.style.setProperty('--comment', 'red')
        const hint = <span ref={node => node.style.setProperty('--tip', x + 'px')} />;
        node.style.setProperty('--empty', '');
        node.style.setProperty('--removed', null);
        node.style.setProperty(variable, 'blue');
        settings.setProperty('--unrelated', 'blue');
    `);
    assert.deepEqual([...props], ['--tip']);
});
