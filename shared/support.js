// shared/support.js — the project's public contact points, in ONE place.
//
// DUAL-CONTEXT FILE (see background/anki/client.js for the contract): classic
// <script> for popup.html / setup.html / disclosure.html, side-effect import for
// the worker. Attaches `Support` to globalThis; must not use `export`.
//
// All three values are filled (2026-07-27). They are mirrored in
// docs/STORE_LISTING.md ("Support email", "Privacy-policy URL") and in the
// contact line of PRIVACY.md — the Chrome Web Store listing, the policy, and
// this file must all agree, so change them here and mirror into those docs.
//
// Every consumer degrades gracefully on an empty string: the UI hides the link
// rather than shipping a dead one. Nothing here is ever contacted automatically
// — the user clicks, and the diagnostics report is pasted by hand.
(() => {
    const Support = {
        // Public support / bug-report address. A dedicated address, not a
        // personal inbox: it goes in a public store listing and a public privacy
        // policy, where it will be scraped.
        EMAIL: 'tabdeckanki@gmail.com',

        // Hosted, publicly reachable copy of PRIVACY.md. The Web Store requires
        // a URL, not a file. This points at the file in the public repo rather
        // than a gist on purpose: a reviewer (or a redditor) can see it belongs
        // to this project, and it updates in the same commit as the source.
        PRIVACY_URL: 'https://github.com/aeciprocus/tabdeck/blob/main/PRIVACY.md',

        // Where "Report a bug" goes — for the alpha this is the Google Form
        // (no account needed, structured answers, and a textarea the tester can
        // paste the diagnostics blob into). Falls back to a pre-addressed mail
        // draft when empty, so EMAIL alone is a working configuration.
        BUG_REPORT_URL: 'https://forms.gle/v5PjSbbzqMCqbeU77',
    };

    // The single accessor every surface uses, so the fallback order lives here
    // rather than in each caller: form → mailto → nothing (link hidden).
    Support.bugReportHref = function bugReportHref(subject = 'Bug report') {
        if (Support.BUG_REPORT_URL) return Support.BUG_REPORT_URL;
        if (Support.EMAIL) {
            // The diagnostics report is far too long for a mailto body (URLs cap
            // out around 2 KB), so the popup puts it on the clipboard and the
            // body just tells the tester where to paste it.
            const body = [
                'What happened:',
                '',
                'What you expected:',
                '',
                'Steps to reproduce:',
                '',
                '--- paste your diagnostics below (already on your clipboard) ---',
                '',
            ].join('\n');
            return `mailto:${Support.EMAIL}?subject=${encodeURIComponent(subject)}`
                + `&body=${encodeURIComponent(body)}`;
        }
        return '';
    };

    globalThis.Support = Support;
})();
