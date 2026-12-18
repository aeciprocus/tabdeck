// Loaded immediately before vendor/katex/katex.min.js (see manifest.json).
//
// On pages without a doctype (quirks mode) KaTeX logs a console warning the
// moment it loads — on every such page, card or no card — and Chrome files it
// under this extension's errors. Swallow that one message, once, then put
// console.warn back. This is the isolated world's console wrapper; the page's
// own console is untouched.
(() => {
    if (document.compatMode === 'CSS1Compat') return;
    const warn = console.warn;
    console.warn = function (msg) {
        if (typeof msg === 'string' && msg.includes("KaTeX doesn't work in quirks mode")) {
            console.warn = warn;
            return;
        }
        return warn.apply(this, arguments);
    };
})();
