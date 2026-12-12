import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { runtimeStyleProperties } from './runtimeStyleProperties.mjs';

// Static style checks the browser never reports (N3-DS-3 follow-up):
// - a custom property used without a fallback must be defined somewhere, because an undefined
//   variable turns the whole declaration invalid (an outline shorthand silently becomes none, N3-DS-1);
// - one selector should not be split into several rules in the same context, where a later edit to
//   one copy quietly loses to the other.
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = join(appRoot, 'src');
// Selectors intentionally declared more than once: primitive and semantic token groups.
const SPLIT_ALLOWED = new Set([':root']);

const listFiles = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true }))
    .map(entry => entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)]))).flat();
const files = (await listFiles(srcRoot)).filter(file => /\.(css|tsx?)$/.test(file));

const defined = new Set();
const used = new Map();
const splitRules = [];
for (const file of files) {
    const text = await readFile(file, 'utf8');
    const name = relative(appRoot, file).split(sep).join('/');
    if (file.endsWith('.css')) {
        const ast = postcss.parse(text, { from: file });
        ast.walkDecls(decl => { if (decl.prop.startsWith('--')) defined.add(decl.prop); });
        const seen = new Map();
        ast.walkRules(rule => {
            const context = [];
            for (let parent = rule.parent; parent && parent.type !== 'root'; parent = parent.parent) {
                context.unshift(parent.type === 'atrule' ? `@${parent.name} ${parent.params}` : parent.selector);
            }
            const selector = rule.selector.replace(/\s+/g, ' ').trim();
            if (SPLIT_ALLOWED.has(selector)) return;
            const key = `${context.join(' > ')} :: ${selector}`;
            seen.set(key, [...(seen.get(key) ?? []), rule.source.start.line]);
        });
        for (const [key, lines] of seen) if (lines.length > 1) splitRules.push(`${name}:${lines.join(',')} ${key}`);
    } else {
        // Inline styles and Tailwind arbitrary values can define variables too.
        for (const match of text.matchAll(/['"](--[\w-]+)['"]\s*:/g)) defined.add(match[1]);
        if (text.includes('setProperty')) {
            for (const property of runtimeStyleProperties(file, text)) defined.add(property);
        }
    }
    const uses = [
        ...[...text.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)].filter(match => !match[2]).map(match => match[1]),
        ...[...text.matchAll(/-\((--[\w-]+)\)/g)].map(match => match[1]), // Tailwind v4 shorthand, e.g. text-(--text-muted)
    ];
    for (const variable of uses) used.set(variable, [...new Set([...(used.get(variable) ?? []), name])]);
}

const missing = [...used].filter(([variable]) => !defined.has(variable) && !variable.startsWith('--tw-'))
    .map(([variable, where]) => `${variable} (${where.join(', ')})`);
assert.deepEqual(missing, [], 'every custom property used without a fallback is defined');
assert.deepEqual(splitRules, [], 'no selector is split into several rules in one context');
console.log(`ok - css tokens: ${defined.size} defined, ${used.size} used without fallback, no split selectors`);
