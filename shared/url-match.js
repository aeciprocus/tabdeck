// shared/url-match.js — whitelist/blacklist hostname matching.
// A pattern is a domain (case-insensitive). It matches that host and every
// subdomain of it — "youtube.com" matches www.youtube.com and
// music.youtube.com, but not notyoutube.com. A leading "www." or "*." on the
// pattern is ignored.

export function urlHostname(url) {
    if (!url) return '';
    // "youtube.com." (fully-qualified, trailing dot) is the same site.
    try { return new URL(url).hostname.toLowerCase().replace(/\.+$/, ''); } catch (_) { return ''; }
}

// Chrome reports internationalised hosts in punycode ("xn--bcher-kva.de"), so
// a pattern typed as "bücher.de" has to be compared in that form too.
function toAsciiHost(p) {
    if (/^[\x00-\x7f]*$/.test(p)) return p;
    try { return new URL('http://' + p).hostname.toLowerCase(); } catch (_) { return p; }
}

export function hostMatchesPattern(host, pattern) {
    if (!host || !pattern) return false;
    const p = toAsciiHost(String(pattern).trim().toLowerCase()
        .replace(/^(\*\.|www\.)/, '').replace(/\.+$/, ''));
    if (!p) return false;
    const h = String(host).toLowerCase().replace(/\.+$/, '');
    // A bare word ("youtube") matches any host with that label.
    if (!p.includes('.')) return h.split('.').includes(p);
    return h === p || h.endsWith('.' + p);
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
