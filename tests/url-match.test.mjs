import test from 'node:test';
import assert from 'node:assert/strict';
import {
    urlHostname, hostMatchesPattern, urlMatchesAnyPattern, findBlacklistEntry,
} from '../shared/url-match.js';

test('urlHostname extracts lowercase hostname, empty on garbage', () => {
    assert.equal(urlHostname('https://WWW.YouTube.com/watch?v=x'), 'www.youtube.com');
    assert.equal(urlHostname('http://127.0.0.1:8765/'), '127.0.0.1');
    assert.equal(urlHostname('not a url'), '');
    assert.equal(urlHostname(''), '');
    assert.equal(urlHostname(null), '');
});

test('patterns are case-insensitive', () => {
    assert.ok(hostMatchesPattern('music.youtube.com', 'youtube.com'));
    assert.ok(hostMatchesPattern('www.youtube.com', 'YouTube.com'));
    assert.ok(!hostMatchesPattern('example.com', 'youtube.com'));
    assert.ok(!hostMatchesPattern('', 'youtube.com'));
    assert.ok(!hostMatchesPattern('example.com', ''));
});

test('urlMatchesAnyPattern matches subdomains without wildcards', () => {
    const patterns = ['youtube.com', 'reddit.com'];
    assert.ok(urlMatchesAnyPattern('https://m.youtube.com/feed', patterns));
    assert.ok(urlMatchesAnyPattern('https://old.reddit.com/r/Anki', patterns));
    assert.ok(!urlMatchesAnyPattern('https://news.ycombinator.com', patterns));
    assert.ok(!urlMatchesAnyPattern('https://youtube.com', []));
    assert.ok(!urlMatchesAnyPattern('https://youtube.com', undefined));
});

test('a pattern matches its domain and subdomains only', () => {
    assert.ok(!hostMatchesPattern('notyoutube.com', 'youtube.com'));
    assert.ok(!hostMatchesPattern('netflix.com', 'x.com'));
    assert.ok(!hostMatchesPattern('reddit.com', 't.co'));
    assert.ok(!hostMatchesPattern('google.com.evil.io', 'google.com'));
    assert.ok(hostMatchesPattern('x.com', 'x.com'));
    assert.ok(hostMatchesPattern('www.youtube.com', 'www.youtube.com'));
    assert.ok(hostMatchesPattern('m.youtube.com', '*.youtube.com'));
    assert.ok(hostMatchesPattern('youtube.com', 'www.youtube.com'));
    assert.ok(hostMatchesPattern('www.youtube.com', 'youtube'));
    assert.ok(!hostMatchesPattern('notyoutube.com', 'youtube'));
});

test('findBlacklistEntry returns first matching entry or null', () => {
    const entries = [
        { pattern: 'youtube.com', quota: 5, durationMinutes: 30 },
        { pattern: 'reddit.com', quota: 3, durationMinutes: 15 },
    ];
    assert.equal(findBlacklistEntry('https://www.reddit.com/', entries), entries[1]);
    assert.equal(findBlacklistEntry('https://example.com/', entries), null);
    assert.equal(findBlacklistEntry('https://reddit.com/', []), null);
    assert.equal(findBlacklistEntry('', entries), null);
});
