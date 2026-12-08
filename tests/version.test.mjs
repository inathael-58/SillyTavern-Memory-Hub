// Run: node --test tests/*.mjs
// The update toast compares manifest.json with the VERSION the loaded code reports.
// If they differ, every reload still shows the old number and the toast loops forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
const code = readFileSync(new URL('index.js', root), 'utf8');

test('index.js VERSION matches manifest.json version', () => {
    const m = code.match(/const VERSION = '([^']+)'/);
    assert.ok(m, 'VERSION constant not found in index.js');
    assert.equal(m[1], manifest.version);
});
