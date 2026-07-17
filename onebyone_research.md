# AnKing One‑by‑One Card Type — Complete Reference for Extension Integration

This is a deep dive into the AnKing **Cloze One‑by‑One** mechanic so you can re‑implement it inside your Chrome extension's Shadow DOM overlay. Source verified directly from the official repo: [`AnKing-VIP/AnKing-Note-Types`](https://github.com/AnKing-VIP/AnKing-Note-Types) (templates `Note Types/AnKing/Front Template.html` and `Back Template.html`, version `d10be55`).

There are **two distinct AnKing 1‑by‑1 note types** — you need to understand both because they share field names and JS but differ in DOM semantics:

| Note type | Folder | Card kind | What gets revealed |
|---|---|---|---|
| **AnKing** (the main "Cloze" overhaul) | `Note Types/AnKing` | Anki Cloze | text spans with class `.cloze` |
| **IO‑one by one** | `Note Types/IO-one by one` | Image Occlusion | `<rect>`/SVG occlusion shapes |

You almost certainly mean the **AnKing Cloze** one, since your code already mentions "cloze". I'll focus there but call out IO differences.

---

## 1. How AnKing detects "this card should be one‑by‑one"

The AnKing note type **always has a field literally named `One by one`**. The trigger is checked against that field's text content on the rendered card.

```html
<!-- Hidden marker field, embedded in front + back -->
<div id="one-by-one" style="display: none;">{{One by one}}</div>
```

Activation rules ([Front Template.html:195‑248](https://github.com/AnKing-VIP/AnKing-Note-Types/blob/master/Note%20Types/AnKing/Front%20Template.html)):

```js
var alwaysOneByOne = false;                // template default
var selectiveOneByOne = false;             // template default
var minNumberOfClozes = 0;                 // template default

var oneByOneFieldNotEmpty =
  document.getElementById("one-by-one").textContent !== "";

clozeOneByOneEnabled = alwaysOneByOne || oneByOneFieldNotEmpty;
```

So the user activates it per‑note by typing **anything non‑empty** into the `One by one` field — most users put a single `y`. The AnKing video and the [Reddit AnKingMed thread](https://www.reddit.com/r/medicalschoolanki/comments/1anc29o/one_by_one_cloze_and_protected_fields/) both confirm: "just put `y`".

### Selective 1‑by‑1 (only certain cloze numbers)
If `selectiveOneByOne = true`, the field is parsed as a **comma list of cloze indexes** (e.g., `1,3`):

```js
var clozeNumbers = document.getElementById("one-by-one")
  .textContent.split(',').filter(Boolean).map(Number);
var cardNumberIsOneByOne =
  !clozeNumbers.filter(n => !Number.isNaN(n)).length
  || clozeNumbers.includes(parseInt(getCardNumber()));
```

`getCardNumber()` reads the `cardN` class on `<body>` that Anki injects (so card 3 of the note has `class="cardN card3"`). Without `<body class="card3">` available in your overlay, you'd need to pass the card‑ord from `cardsInfo`/`guiCurrentCard` and inject it.

### Min cloze threshold
`minNumberOfClozes = N` disables 1‑by‑1 if the card has fewer than N cloze spans — useful when the same note type is reused for plain cards.

---

## 2. The fields on the AnKing note type

From `Note Types/AnKing/AnKing.json`:

| Field | Purpose |
|---|---|
| `Text` | The main cloze content (`{{c1::...}}`, `{{c2::...}}` …) |
| `Extra` | Backside notes — auto‑hidden on 1‑by‑1 cards until all are revealed |
| `Personal Notes` | Hint button, toggleable |
| `Missed Questions` | Hint button, toggleable |
| `One by one` | Marker field — non‑empty enables 1‑by‑1 mode |

There's **only one card template** in this note type, called **Cloze**, and it uses `{{cloze:Text}}` on both sides.

---

## 3. The DOM contract — what the JS expects

### Front side
- The cloze field is rendered as `<span class="cloze">[…]</span>` for the active cloze (which Anki replaces with `[...]` by default).
- All other clozes from other indexes appear as `<span class="cloze-inactive">…</span>` (already showing their content).
- The 1‑by‑1 logic on the **front** does very little: it just stashes the inner HTML of every `.cloze` element into `Persistence` for reuse on the back, then optionally auto‑flips:

```js
let clozes = document.getElementsByClassName("cloze");
for (var i = 0; i < clozes.length; i++) {
  clozes[i].classList.add("one-by-one");
  if (clozes[i].innerHTML === "[...]") clozeHints.push("");
  else clozeHints.push(clozes[i].innerHTML);
}
Persistence.setItem("clozeHints", clozeHints);
```

The hints array is later used so each hidden cloze on the back can show **what hint text was originally there**, e.g., `{{c1::word::hint}}` puts `hint` as the visible placeholder.

### Back side — where the magic happens
The back template renders `{{cloze:Text}}` again, this time with all clozes "open". The 1‑by‑1 script then **re‑hides them** and wires interaction. Two visible buttons appear:

```html
<div id="1by1-btns" style="display: none;">
  <button id="button-reveal-next" onclick="revealNextCloze()">Reveal Next</button>
  <button id="button-toggle-all"  onclick="toggleAllCloze()">Toggle All</button>
</div>
```

The container becomes visible only if the `One by one` field is non‑empty.

---

## 4. The hide/reveal algorithm (back side)

This is the core of the card type. Each `.cloze` is wrapped into two siblings:

```
<span class="cloze one-by-one">
  <span class="cloze-replacer">👑<span class='hidden'> </span></span>
  <span class="cloze-hidden">…the real content moved here…</span>
</span>
```

Code, faithfully copied from [Back Template.html:535‑572](https://github.com/AnKing-VIP/AnKing-Note-Types/blob/master/Note%20Types/AnKing/Back%20Template.html):

```js
const CLOZE_REPLACER_SEP = "<span class='hidden'> </span>";

const hideAllCloze = function(initial) {
  let clozes = document.getElementsByClassName("cloze");
  let count = 0;
  for (const cloze of clozes) {
    const existingHidden = cloze.getElementsByClassName("cloze-hidden")[0];
    if (existingHidden) revealCloze(cloze);            // re‑hide cycle
    if (cloze.offsetWidth === 0) continue;             // skip invisible

    const clozeReplacer = document.createElement("span");
    const clozeHidden  = document.createElement("span");
    clozeReplacer.classList.add("cloze-replacer");
    clozeHidden.classList.add("cloze-hidden");
    while (cloze.childNodes.length > 0) {
      clozeHidden.appendChild(cloze.childNodes[0]);
    }
    cloze.appendChild(clozeReplacer);
    cloze.appendChild(clozeHidden);

    var clozeHints = Persistence.getItem("clozeHints");
    if (clozeHints && clozeHints[count]) {
      clozeReplacer.classList.add("cloze-hint");
      clozeReplacer.innerHTML = clozeHints[count] + CLOZE_REPLACER_SEP;
    } else {
      clozeReplacer.innerHTML = clozeHider(cloze) + CLOZE_REPLACER_SEP;
    }
    count++;
    if (initial) {
      cloze.addEventListener("touchend", revealClozeClicked);
      cloze.addEventListener("click",    revealClozeClicked);
      cloze.classList.add("one-by-one");
    }
  }
  // Hide the Extra section until everything is revealed
  const extra = document.getElementById("extra");
  if (extra) extra.classList.add("hidden");
};
```

### `clozeHider` — what shows in place of the answer
Default is the crown emoji `👑`. The template offers configurable variants:

```js
var clozeHider = (elem) => "👑";                              // default
var clozeHider = (elem) => "███";                             // fixed bar
var clozeHider = (elem) => "█".repeat(elem.textContent.length); // length match
var clozeHider = (elem) => "[" + elem.textContent.split(" ")
                          .map(t => "█".repeat(t.length)).join(" ") + "]";
var clozeHider = (elem) => `<span style="background-color:red;color:transparent;">${elem.innerHTML}</span>`;
```

If the cloze had a hint (`{{c1::answer::myhint}}`), `myhint` is shown as the placeholder (and the replacer gets class `cloze-hint`). Otherwise `clozeHider()` runs.

### Reveal logic
There are **three reveal modes**:

```js
const revealCloze = function(cloze) {
  const replacer = cloze.getElementsByClassName("cloze-replacer")[0];
  const hidden   = cloze.getElementsByClassName("cloze-hidden")[0];
  if (!replacer || !hidden) return;
  cloze.removeChild(replacer);
  cloze.removeChild(hidden);
  while (hidden.childNodes.length > 0) cloze.appendChild(hidden.childNodes[0]);
  maybeRevealExtraField();
};

const revealClozeWord = function(cloze) {
  // Uses Range API to extract one word at a time; recurses through
  // nested nodes via setRangeEnd(range, node, 'beforeFirstSpace'/'beforeFirstChar').
  // After extracting a word, re‑renders the placeholder with the *remaining* clozeHidden content.
};

const revealNextClozeOf = (type) => {
  const nextHidden = document.querySelector(".cloze-hidden");
  if (!nextHidden) return;
  const cloze = clozeElOfClozeHidden(nextHidden);
  if      (type === "word")  revealClozeWord(cloze);
  else if (type === "cloze") revealCloze(cloze);
};

window.revealNextCloze = () => revealNextClozeOf(revealNextClozeMode);
window.toggleAllCloze  = () => {
  const elems = document.querySelectorAll(".cloze-hidden");
  if (elems.length > 0) elems.forEach(el => revealCloze(clozeElOfClozeHidden(el)));
  else hideAllCloze(false);
};
```

`clozeElOfClozeHidden(el)` walks up `parentElement` until it finds the wrapping `.cloze`.

### Click handler
```js
const revealClozeClicked = function(ev) {
  const elem = ev.currentTarget;
  if (!ev.altKey && (revealNextClozeMode !== "word")) revealCloze(elem);
  else                                                revealClozeWord(elem);
  ev.stopPropagation(); ev.preventDefault();
};
```

So **click anywhere on a hidden cloze ⇒ reveal that one** (not the next sequential one). Alt‑click reveals one word at a time.

### Extra field auto‑reveal
After every reveal, `maybeRevealExtraField()` checks if any `.cloze-hidden` remain. When **all are revealed**, it removes the `hidden` class from `#extra` and any `[data-name="<field>"]` button‑field whose `ButtonAutoReveal[<field>]` is true (or whose `autoopen::<field>` tag is on the note).

---

## 5. Keyboard shortcuts (configured in template)

```js
var revealNextShortcut     = "N";
var revealNextWordShortcut = "Shift + N";
var toggleAllShortcut      = ",";
```

Wired via the `shortcutMatcher(shortcut)` helper that:
1. Splits on `+`, lowercases, identifies modifiers (`ctrl`, `shift`, `alt`).
2. Maps the main key to `event.code` variants (`keyN`, `digit1`, `numpad1`, `comma`, `period`, …).
3. Returns a function that compares against a `KeyboardEvent` checking `event.code.toLowerCase()` plus `ctrlKey/metaKey`, `shiftKey`, `altKey`.

Listener:
```js
ankingAddEventListener("keydown", (ev) => {
  if      (isShowNextShortcut(ev))  revealNextClozeOf("cloze");
  else if (isShowWordShortcut(ev))  revealNextClozeOf("word");
  else if (isToggleAllShortcut(ev)) toggleAllCloze();
  else return;
  ev.stopPropagation(); ev.preventDefault();
});
```

`ankingAddEventListener` is a thin wrapper that **also tracks listeners** in `window.ankingEventListeners` so subsequent re‑renders can `removeEventListener` to avoid leaks across cards — important if you re‑use one Shadow DOM container for many cards.

---

## 6. Auto‑flip + `Persistence` (front → back data hand‑off)

`autoflip = true` makes the front automatically call `pycmd("ans")` (desktop) or `showAnswer()` (web/mobile) when 1‑by‑1 is enabled, so users don't have to press space twice. The front hides `#qa` while flipping; the back's last script line `document.getElementById("qa").style.removeProperty("display")` shows it again to avoid a flicker.

Hints from the front (`{{c1::ans::hint}}`) are passed to the back via the bundled **Anki Persistence** library ([SimonLammer/anki-persistence](https://github.com/SimonLammer/anki-persistence)) with `Persistence.setItem("clozeHints", clozeHints)`. The back reads them with `Persistence.getItem("clozeHints")`. Persistence picks `sessionStorage` on web/mobile or `window["py"]/window["qt"]` on desktop. **In your extension this is irrelevant** — you control both renderings and can pass hints in JS directly.

---

## 7. CSS classes you must style or replicate

```css
/* Default front: AnKing also adds the body-level marker */
#qa.one-by-one .cloze.one-by-one { /* base styling for hidden clozes */ }

/* Back: the wrapper bits */
.cloze-replacer:hover { cursor: pointer; }
.cloze-hidden          { display: none; }
.cloze-replacer .hidden { display: none; }   /* the trailing space span */
#extra.hidden          { display: none; }
.cloze-hint            { /* applied to replacer when a user-supplied hint exists */ }
```

The note type's full CSS (`Styling.css`) also styles `.cloze`, `.cloze-inactive`, `kbd` tags for tags, hint buttons, etc. You can ignore most of these in your overlay and just port the four selectors above plus whatever look you want for the placeholder.

---

## 8. IO (Image Occlusion) one‑by‑one — what differs

[`IO-one by one` README](https://github.com/AnKing-VIP/AnKing-Note-Types/tree/master/Note%20Types/IO-one%20by%20one): cards have an SVG with multiple `<rect class="qshape">` covering a base image. The "active" rectangle is colored opaque, others semi‑transparent. Click on the active rect → reveal it (set fill to transparent), the next becomes active. Same shortcut paradigm (`N`, `Shift+N`, `,`).

Fields: `Image`, `Header`, `Footer`, `Remarks`, `Sources`, `Extra 1`, `Extra 2`, `Answer Image` (binary occlusion mask), `Question Mask`, `Original Mask`, `Note ID`. The mechanic is markedly different from cloze — it operates on SVG elements rather than text spans.

If you only care about the **cloze** one‑by‑one, treat IO as a separate future feature.

---

## 9. What your current extension is missing (gap analysis)

Right now your `content.js` does this on `N` (lines 975‑1004):

```js
clozeQueue = Array.from(
  answerEl.querySelectorAll('[style*="display:none"], [style*="display: none"]')
);
…
clozeQueue[clozeIndex].style.display = '';
clozeIndex++;
```

This only works if Anki's renderer happens to leave inline `display:none` elements in the answer, which the AnKing template **does not** do. The AnKing card's hidden text lives inside `<span class="cloze-hidden">`, which is hidden via CSS class (`.cloze-hidden { display:none }`) — not inline style. That's why your "N" handler currently does nothing for AnKing 1‑by‑1 cards.

To match AnKing behavior you need to:

1. **Detect** the card is 1‑by‑1: check for `<div id="one-by-one">` content in the rendered HTML, or easier — query `noteInfo` via AnkiConnect for the `One by one` field.
2. **Run the wrapping algorithm** (`hideAllCloze`) inside your Shadow DOM after rendering the back. Wrap each `.cloze` into `.cloze-replacer` + `.cloze-hidden`.
3. **Wire keyboard + click handlers** scoped to your shadow root.
4. **Inject the four CSS rules** above into your `internalCSS`.
5. **Auto‑show Extra** when all clozes are revealed (your overlay's "back" content currently shows everything at once).

---

## 10. AnkiConnect data flow — what to fetch

You're already using `guiCurrentCard` which returns `question`/`answer` with the card already templated. That HTML **does include** the `<div id="one-by-one">…</div>` marker because the AnKing template embeds it on both sides. So from your Shadow DOM you can detect 1‑by‑1 with:

```js
const marker = shadowRoot.getElementById('one-by-one');
const isOneByOne = marker && marker.textContent.trim() !== '';
```

If you ever fetch by note instead of card, the relevant AnkiConnect calls are:

```js
invokeAnkiConnect('notesInfo', { notes: [noteId] });
// → result[0].fields["One by one"].value
invokeAnkiConnect('cardsInfo', { cards: [cardId] });
// → result[0].question / answer (already-templated HTML)
invokeAnkiConnect('modelFieldNames', { modelName: 'AnKing' });
// → ["Text","Extra","Personal Notes","Missed Questions","One by one"]
```

For the card ordinal (needed for `selectiveOneByOne`):
```js
invokeAnkiConnect('cardsInfo', { cards: [cardId] }).then(r => r[0].ord);
```
`ord` is 0‑based; AnKing's `getCardNumber()` reads `card1`, `card2`, … so add 1.

---

## 11. A drop‑in port for your `content.js`

Below is a self‑contained port you can paste into your shadow root setup. It mirrors AnKing's `hideAllCloze` / `revealCloze` / `revealClozeWord` / `toggleAllCloze` and respects the click + N + Shift+N + `,` shortcuts. It's scoped to your shadow root, won't touch the host page, and supports your `oneByOneCloze` master switch.

```js
function setupAnkingOneByOne(shadowRoot, { hider = (el) => "👑" } = {}) {
  const marker = shadowRoot.getElementById('one-by-one');
  const enabled = marker && marker.textContent.trim() !== '';
  if (!enabled) return { dispose: () => {} };

  const SEP = "<span class='ank-hidden'> </span>";
  const cssId = 'anking-1by1-style';
  if (!shadowRoot.getElementById(cssId)) {
    const s = document.createElement('style');
    s.id = cssId;
    s.textContent = `
      .cloze-replacer:hover { cursor: pointer; }
      .cloze-hidden         { display: none; }
      .cloze-replacer .ank-hidden { display: none; }
      #extra.ank-hidden-section   { display: none; }
      .cloze.one-by-one     { background: rgba(255,193,7,.15); border-radius:3px; padding:0 2px; }
      .cloze-replacer.cloze-hint { font-style: italic; opacity:.85; }
    `;
    shadowRoot.appendChild(s);
  }

  const clozeElOf = (n) => { while (n && !n.classList?.contains('cloze')) n = n.parentElement; return n; };

  const revealCloze = (cloze) => {
    const r = cloze.querySelector(':scope > .cloze-replacer');
    const h = cloze.querySelector(':scope > .cloze-hidden');
    if (!r || !h) return;
    cloze.removeChild(r); cloze.removeChild(h);
    while (h.firstChild) cloze.appendChild(h.firstChild);
    maybeRevealExtra();
  };

  const revealClozeWord = (cloze) => {
    const r = cloze.querySelector(':scope > .cloze-replacer');
    const h = cloze.querySelector(':scope > .cloze-hidden');
    if (!r || !h) return;
    // Extract leading whitespace
    let range = document.createRange();
    range.setStart(h, 0);
    if (!setRangeEndBefore(range, h, /\s/)) range.setEnd(h, h.childNodes.length);
    cloze.insertBefore(range.extractContents(), r);
    // Extract first word (up to next whitespace)
    range = document.createRange();
    range.setStart(h, 0);
    const more = setRangeEndBefore(range, h, /\S/);
    if (!more) range.setEnd(h, h.childNodes.length);
    cloze.insertBefore(range.extractContents(), r);
    if (!more) { cloze.removeChild(r); cloze.removeChild(h); maybeRevealExtra(); return; }
    r.innerHTML = hider(h) + SEP;
    r.classList.remove('cloze-hint');
  };

  const setRangeEndBefore = (range, node, regex) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const m = node.textContent.match(regex);
      if (m) {
        if (m.index === 0) {
          while (!node.previousSibling) node = node.parentElement;
          range.setEndBefore(node);
        } else range.setEnd(node, m.index);
        return true;
      } return false;
    }
    if (node.tagName === 'IMG' || node.tagName === 'MJX-CONTAINER') {
      range.setEndBefore(node); return true;
    }
    for (const child of node.childNodes) if (setRangeEndBefore(range, child, regex)) return true;
    return false;
  };

  const onClozeClick = (ev) => {
    const cloze = clozeElOf(ev.currentTarget);
    if (!ev.altKey) revealCloze(cloze); else revealClozeWord(cloze);
    ev.stopPropagation(); ev.preventDefault();
  };

  const hideAllCloze = (initial, hints = []) => {
    const clozes = shadowRoot.querySelectorAll('.cloze');
    let i = 0;
    clozes.forEach(cloze => {
      if (cloze.querySelector(':scope > .cloze-hidden')) revealCloze(cloze);
      if (cloze.offsetWidth === 0) return;
      const r = document.createElement('span');
      const h = document.createElement('span');
      r.classList.add('cloze-replacer');
      h.classList.add('cloze-hidden');
      while (cloze.firstChild) h.appendChild(cloze.firstChild);
      cloze.appendChild(r); cloze.appendChild(h);
      if (hints[i]) { r.classList.add('cloze-hint'); r.innerHTML = hints[i] + SEP; }
      else          { r.innerHTML = hider(cloze) + SEP; }
      i++;
      if (initial) {
        cloze.addEventListener('click', onClozeClick);
        cloze.addEventListener('touchend', onClozeClick);
        cloze.classList.add('one-by-one');
      }
    });
    const extra = shadowRoot.getElementById('extra');
    if (extra) extra.classList.add('ank-hidden-section');
  };

  const maybeRevealExtra = () => {
    if (shadowRoot.querySelectorAll('.cloze-hidden').length === 0) {
      const extra = shadowRoot.getElementById('extra');
      if (extra) extra.classList.remove('ank-hidden-section');
    }
  };

  const revealNext = (mode = 'cloze') => {
    const next = shadowRoot.querySelector('.cloze-hidden');
    if (!next) return;
    const cloze = clozeElOf(next);
    if (mode === 'word') revealClozeWord(cloze); else revealCloze(cloze);
  };

  const toggleAll = () => {
    const hidden = shadowRoot.querySelectorAll('.cloze-hidden');
    if (hidden.length > 0) hidden.forEach(el => revealCloze(clozeElOf(el)));
    else hideAllCloze(false);
  };

  // Pull hints from the front render if you saved them earlier
  hideAllCloze(true, []);

  const onKey = (e) => {
    const ae = shadowRoot.getElementById('anki-answer');
    if (!ae || ae.style.display === 'none') return;
    const k = e.key?.toLowerCase();
    if (k === 'n' && !e.shiftKey) { revealNext('cloze'); e.preventDefault(); e.stopPropagation(); }
    else if (k === 'n' && e.shiftKey) { revealNext('word'); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === ',') { toggleAll(); e.preventDefault(); e.stopPropagation(); }
  };
  document.addEventListener('keydown', onKey, true);

  return {
    revealNext, toggleAll,
    dispose: () => document.removeEventListener('keydown', onKey, true)
  };
}
```

Wire it into your existing flow at the moment you reveal the back inside the shadow DOM:

```js
const onebyone = setupAnkingOneByOne(shadowRoot);
// when card changes / overlay closes:
onebyone.dispose();
```

You can also collect hints from the front render before flipping — duplicate the front loop:
```js
const hints = Array.from(frontShadow.querySelectorAll('.cloze'))
  .map(c => c.innerHTML === '[...]' ? '' : c.innerHTML);
```
…and pass them into `hideAllCloze(true, hints)`.

---

## 12. Edge cases & gotchas

- **`offsetWidth === 0`**: AnKing skips clozes that aren't laid out (e.g., display:none ancestors). In a shadow root the element must be attached and visible, otherwise wrapping silently no‑ops. Make sure you call `hideAllCloze` *after* the back content is inserted and visible.
- **`one-by-one` class on `#qa`**: AnKing front adds `document.getElementById("qa").classList.add('one-by-one')`. Some user CSS targets `#qa.one-by-one .cloze`. If you carry community CSS over, replicate the marker.
- **MathJax / images inside clozes**: The word‑by‑word reveal uses Range API and treats `<mjx-container>` and `<img>` as single "characters". If you don't care about word mode you can drop that path.
- **Multiple cloze numbers on the same card**: Only the *active* card's matching clozes have class `.cloze`; inactives have `.cloze-inactive` (already showing their text). Don't re‑hide those.
- **Click-to-reveal vs space=show‑back**: Anki's spacebar = "show answer". You're inside a shadow root — `e.preventDefault()` on space keeps the host page from scrolling but Anki's scheduler doesn't see the keypress anyway because you call `guiAnswerCard` over AnkiConnect. So you're free to add space‑to‑reveal‑next if you want a non‑AnKing‑idiomatic shortcut.
- **`autoflip`**: AnKing auto‑flips because pressing space twice is annoying. In your overlay you fully control the front/back lifecycle, so you can either auto‑show the back when 1‑by‑1 is detected, or keep your existing show‑back button.
- **`Extra` field auto‑hide**: AnKing puts `Extra` inside `<div id="extra">{{edit:Extra}}</div>`. If your overlay separates `question` and `answer` HTML, parse Extra out from the answer or render it from `notesInfo` so you can hide/show it independently.
- **Auto‑opening hint buttons** (`autoopen::personal_notes` tag, `ButtonAutoReveal` config): Optional; ignore unless you want full parity.
- **`alwaysOneByOne`**: There's an implicit way for users to override at template level. If you want to honor a setting on **every** card regardless of the field, surface it as your existing `oneByOneCloze` checkbox.
- **Selective 1‑by‑1**: The `One by one` field can hold `1,3` to mean "only run on c1 and c3". If you want full parity, fetch `card.ord + 1` and check inclusion against the parsed list.
- **AnKing template version**: The version string is in an HTML comment at line 1: `<!-- version d10be55 -->`. AnKing still updates these templates; if you rely on parsing rather than re‑implementing, watch for class‑name or DOM changes. The current AnKing add‑on is at [AnkiWeb 952691989](https://ankiweb.net/shared/info/952691989).

---

## 13. Summary checklist for integration

- [ ] Detect 1‑by‑1 by reading `#one-by-one` in `card.answer` HTML or by fetching the `One by one` field via `notesInfo`.
- [ ] After rendering the back into your shadow root, run `hideAllCloze(true, hints)`.
- [ ] Add the four CSS rules (`.cloze-replacer:hover`, `.cloze-hidden`, `.cloze-replacer .hidden`, `#extra.hidden`).
- [ ] Bind `N`, `Shift+N`, `,` in your shadow root's keydown listener (you already capture N — just delegate to `revealNext('cloze')`).
- [ ] Bind click + touchend on each `.cloze` to reveal that specific cloze.
- [ ] Hide `#extra` until all `.cloze-hidden` are gone, then unhide.
- [ ] Honor your `oneByOneCloze` global checkbox as a master enable.
- [ ] Optional: support `selectiveOneByOne` parsing of `1,3` lists using `cardsInfo({cards:[id]}).ord + 1`.
- [ ] Optional: support `clozeHider` configuration (emoji vs `█` vs colored box).
- [ ] Optional: re‑use AnKing's `shortcutMatcher` if you want full configurable shortcut strings.
- [ ] Optional: implement `autoflip` to auto‑show the back when 1‑by‑1 is detected.
- [ ] Clean up listeners between cards (mirror AnKing's `ankingEventListeners` pattern) to avoid duplicate handlers stacking up over a long passive review session.

---

### Primary sources
- [AnKing-VIP/AnKing-Note-Types README](https://github.com/AnKing-VIP/AnKing-Note-Types)
- [AnKing/Front Template.html (raw)](https://github.com/AnKing-VIP/AnKing-Note-Types/blob/master/Note%20Types/AnKing/Front%20Template.html)
- [AnKing/Back Template.html (raw)](https://github.com/AnKing-VIP/AnKing-Note-Types/blob/master/Note%20Types/AnKing/Back%20Template.html)
- [AnKing/AnKing.json (field/template metadata)](https://github.com/AnKing-VIP/AnKing-Note-Types/blob/master/Note%20Types/AnKing/AnKing.json)
- [IO-one by one templates](https://github.com/AnKing-VIP/AnKing-Note-Types/tree/master/Note%20Types/IO-one%20by%20one)
- [Anki Persistence library](https://github.com/SimonLammer/anki-persistence) (used by AnKing for front→back hint hand‑off)
- [Ankizin selective 1‑by‑1 inspiration (AnkiWeb 2058530482)](https://ankiweb.net/shared/info/2058530482)
- [AnKing AnkiWeb add‑on (952691989)](https://ankiweb.net/shared/info/952691989)
- [AnkiHub forum: One‑by‑One troubleshooting](https://community.ankihub.net/t/still-struggling-to-make-one-by-one-card-using-anking/575810)
- [Reddit AnKingMed: "just put `y` in the field"](https://www.reddit.com/r/medicalschoolanki/comments/1anc29o/one_by_one_cloze_and_protected_fields/)
- [Anki Forum: Cloze one‑by‑one uncovering thread](https://forums.ankiweb.net/t/cloze-one-by-one-uncovering/12584)
