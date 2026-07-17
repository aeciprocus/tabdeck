// shared/url-match.js — whitelist/blacklist hostname matching.
// Patterns are hostname substrings (case-insensitive). We extract the URL's
// hostname and check whether the pattern appears in it — so "youtube.com"
// matches www.youtube.com / m.youtube.com / music.youtube.com without needing
// wildcards.

export function urlHostname(url) {
    if (!url) return '';
    try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}

export function hostMatchesPattern(host, pattern) {
    if (!host || !pattern) return false;
    return host.includes(String(pattern).toLowerCase());
}

export function urlMatchesAnyPattern(url, patterns) {
    if (!Array.isArray(patterns) || patterns.length === 0) return false;
    const host = urlHostname(url);
    if (!host) return false;
    return patterns.some(p => hostMatchesPattern(host, p));
}

export function findBlacklistEntry(url, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const host = urlHostname(url);
    if (!host) return null;
    return entries.find(e => hostMatchesPattern(host, e.pattern)) || null;
}
