// Pre-release audit: URL pattern matching + schedule-slot edge cases.
// Tests marked "BUG" are expected to FAIL until the product is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { hostMatchesPattern, urlMatchesAnyPattern, findBlacklistEntry } =
    await import('../shared/url-match.js');
await import('../shared/focus-profiles.js');
const FP = globalThis.FocusProfiles;

const BL = [{ pattern: 'youtube.com', quota: 5, durationMinutes: 30 }];

test('blacklist: ports, userinfo, case, subdomains and paths still match', () => {
    for (const url of [
        'https://youtube.com:8443/watch',
        'https://user:pw@www.youtube.com/',
        'HTTPS://WWW.YouTube.COM/feed',
        'https://m.music.youtube.com/x?y#z',
    ]) assert.ok(findBlacklistEntry(url, BL), url);
});

test('blacklist: look-alike hosts and non-web URLs do not match', () => {
    for (const url of [
        'https://notyoutube.com/',
        'https://youtube.com.evil.example/',
        'https://example.com/?u=youtube.com',
        'chrome://extensions/',
        'about:blank',
        '',
    ]) assert.equal(findBlacklistEntry(url, BL), null, url);
});

test('BUG blacklist: a trailing-dot FQDN (youtube.com.) must still be gated', () => {
    // https://www.youtube.com./ loads the same site; the hostname Chrome
    // reports keeps the dot, so the gate is skipped entirely.
    assert.ok(findBlacklistEntry('https://www.youtube.com./watch?v=1', BL),
        'www.youtube.com. escaped the blacklist');
    assert.ok(findBlacklistEntry('https://youtube.com./', BL),
        'youtube.com. escaped the blacklist');
});

test('BUG blacklist: a Unicode (IDN) pattern must match the punycode host Chrome reports', () => {
    // new URL() always yields xn--…; a pattern stored as typed never matches.
    // (The popup silently drops such a line; settings import stores it as-is.)
    assert.equal(new URL('https://bücher.example/').hostname, 'xn--bcher-kva.example');
    assert.ok(hostMatchesPattern('xn--bcher-kva.example', 'bücher.example'));
});

test('whitelist: a trailing-dot host is the same site as without the dot', () => {
    // One matcher serves both lists, and "docs.google.com." IS docs.google.com.
    assert.equal(urlMatchesAnyPattern('https://docs.google.com./', ['docs.google.com']), true);
});

test('bare-word pattern matches a label anywhere, including under a foreign domain', () => {
    // Documented behaviour, pinned here because it is also an exemption
    // surface: whitelisting "docs" exempts docs.<anything>.
    assert.equal(hostMatchesPattern('docs.evil.example', 'docs'), true);
    assert.equal(hostMatchesPattern('mydocs.example', 'docs'), false);
});

// --- schedule slots ---------------------------------------------------
const grid = () => Array.from({ length: 7 }, () => Array(48).fill(false));

test('slot mapping at midnight / week wrap / half-hour edges', () => {
    const g = grid();
    g[6][47] = 'a';   // Saturday 23:30–24:00
    g[0][0] = 'b';    // Sunday 00:00–00:30
    assert.equal(FP.slotProfileId(g, new Date(2026, 11, 19, 23, 59, 59, 999)), 'a');
    assert.equal(FP.slotProfileId(g, new Date(2026, 11, 20, 0, 0, 0, 0)), 'b');
    assert.equal(FP.slotProfileId(g, new Date(2026, 11, 20, 0, 29, 59)), 'b');
    assert.equal(FP.slotProfileId(g, new Date(2026, 11, 20, 0, 30, 0)), null);
    assert.equal(FP.slotProfileId(g, new Date(2026, 11, 19, 23, 29, 59)), null);
});

test('legacy `true` cell and a cell pointing at a deleted profile both still block', () => {
    const g = grid();
    g[3][10] = true;
    g[3][11] = 'gone';
    const at = (m) => new Date(2026, 6, 15, 5, m); // Wednesday
    assert.equal(FP.slotProfileId(g, at(0)), 'default');
    assert.equal(FP.slotProfileId(g, at(30)), 'gone');
    const profiles = FP.normalizeProfiles([{ id: 'x', name: 'X', cards: 7, minutes: 2 }]);
    assert.equal(FP.profileById(profiles, 'gone').cards, 7, 'falls back to the first profile');
});

test('profile sanitising: quota and break are clamped to sane values', () => {
    const [p] = FP.normalizeProfiles([{ id: 'x', cards: -4, minutes: 0, seconds: 5 }]);
    assert.equal(p.cards, 1);
    assert.equal(FP.breakSeconds(p), 60);
    const [q] = FP.normalizeProfiles([{ id: 'y', cards: '1e9', minutes: 'abc', seconds: 99 }]);
    assert.ok(q.cards >= 1 && q.cards <= 999);
    assert.equal(q.minutes, 5);
    assert.equal(q.seconds, 59);
});
