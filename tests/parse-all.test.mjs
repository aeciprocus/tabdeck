// Every shipped .js file must parse. The background module graph is covered by
// smoke-import.test.mjs (which actually evaluates it), but the classic scripts
// — content.js, popup.js, the overlay/renderer/shared files — are loaded by
// Chrome via <script src> or content_scripts and were never parsed by any test.
//
// This exists because a stray backtick inside a CSS comment, sitting in the
// middle of content.js's big style template literal, closed the template early
// and broke the whole content script at parse time. Nothing failed in CI; it
// only showed up as "Unexpected identifier 'button'" in the browser console,
// with the overlay silently dead on every page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Third-party and build output are not ours to police; tests are already run.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'vendor', 'tests', 'icons', 'assets']);

function shippedScripts(dir = repoRoot) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            out.push(...shippedScripts(join(dir, entry.name)));
        } else if (entry.name.endsWith('.js')) {
            out.push(join(dir, entry.name));
        }
    }
    return out;
}

const scripts = shippedScripts();

// Guard the guard: if the walk silently stops finding files (renamed dirs, a
// bad skip rule), the suite would pass while checking nothing.
test('finds the shipped scripts to check', () => {
    assert.ok(scripts.length >= 25, `only found ${scripts.length} scripts to parse`);
    const names = scripts.map(f => relative(repoRoot, f));
    for (const required of ['content.js', 'popup.js', 'background/index.js']) {
        assert.ok(names.includes(required), `${required} missing from parse check`);
    }
});

// `node --check` auto-detects CommonJS vs ES module syntax, so the same call
// covers both the classic scripts and the background modules.
for (const file of scripts) {
    const name = relative(repoRoot, file);
    test(`parses: ${name}`, () => {
        try {
            execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
        } catch (err) {
            assert.fail(`${name} failed to parse:\n${err.stderr?.toString() ?? err.message}`);
        }
    });
}
