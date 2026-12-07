/**
 * Find in chat: the find bar over the chat window's transcript (#chatFindBar,
 * opened by the header's magnifier, Ctrl+F or ⌘F). The matching and the
 * highlighting are shared/find-in-page.js; this is the bar, its keys, and
 * what the chat window adds:
 *
 *   - The transcript changes under the bar (a reply streams in, another
 *     session or a New Chat replaces it, earlier messages load): a
 *     MutationObserver runs the search again, keeping the current match
 *     where it still exists and never scrolling. Only typing a query and
 *     moving between matches scroll.
 *   - A long session renders only its last messages; the rest wait behind
 *     "load earlier" (app/session-history.js). Their text is searched too:
 *     "More in earlier messages" says they match, and going past the first
 *     (or last) match shown renders them and continues there.
 *   - Kage's own chrome in the transcript (timestamps, copy buttons, code
 *     block headers, placeholders) isn't searched.
 *
 * Keys: Enter / Shift+Enter in the field, F3 / Shift+F3 and ⌘G / ⌘⇧G
 * (Ctrl+G / Ctrl+Shift+G elsewhere) anywhere while the bar is open (F3
 * opens it too); Escape closes it only from inside the bar (elsewhere
 * Escape still stops a reply). On a Mac, Ctrl+F in a text field stays the
 * caret's "forward one character"; ⌘F works everywhere.
 */

import { t } from '../../shared/i18n.js';
import { cmdOrCtrlPressed, isMac, platformKeyLabel } from '../../shared/shortcuts.js';
import {
    FindTextIndex,
    MATCH_LIMIT,
    createHighlighter,
    findMatches,
    firstMatchFrom,
    foldText,
    matchStart,
    rangeOf,
    revealersOf,
} from '../../shared/find-in-page.js';

/** Typing settles for this long before the search runs. */
const TYPE_DELAY_MS = 100;
/** A transcript changing under the bar is searched again at most this often. */
const LIVE_DELAY_MS = 200;
/** A selection longer than this doesn't become the query. */
const MAX_PREFILL = 200;

/** Kage's own chrome in the transcript: never searched. */
export const CHAT_FIND_SKIP = [
    '.message-actions',
    '.message-avatar',
    '.code-block-header',
    '.load-earlier-btn',
    '.typing-indicator',
    '.streaming-indicator',
    '.tool-running-indicator',
    '.message-placeholder',
    '.kd-loading',
    // A terminal redraws its rows all the time and reads out on its own.
    '.xterm',
    '[data-find-skip]',
].join(', ');

/** Collapsed sections in the transcript whose text counts (see FindTextIndex). */
export const CHAT_FIND_REVEALERS = Object.freeze([
    {
        part: '.steering-body',
        container: '.steering-message.collapsed',
        open: (el) => el.classList.remove('collapsed'),
    },
    {
        part: '.taskplan-detail',
        container: '.taskplan-collapsible.taskplan-collapsed',
        open: (el) => el.classList.remove('taskplan-collapsed'),
    },
]);

const OBSERVED_ATTRIBUTES = ['class', 'hidden', 'open', 'style', 'aria-hidden'];

/** Markdown punctuation, for the plain-text reading of unrendered messages. */
function plainMarkdown(text) {
    return text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_~`#>|]+/g, '');
}

/** The letter a key event is for, on any keyboard layout. */
function letterOf(e) {
    const key = (e.key || '').toLowerCase();
    if (/^[a-z]$/.test(key)) return key;
    // A non-Latin layout (Cyrillic, Hebrew, …): the key's position.
    if (typeof e.code === 'string' && /^Key[A-Z]$/.test(e.code))
        return e.code.slice(3).toLowerCase();
    return key;
}

function isTextField(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const name = el.localName;
    if (name === 'textarea') return true;
    if (name !== 'input') return false;
    return !/^(button|checkbox|radio|range|color|file|submit|reset|image)$/i.test(el.type || '');
}

/** Set `el`'s translated attributes from its data-i18n-* keys and args. */
function translateAttributes(el) {
    if (!el) return;
    let args;
    try {
        args = el.dataset.i18nArgs ? JSON.parse(el.dataset.i18nArgs) : undefined;
    } catch {
        args = undefined;
    }
    if (el.dataset.i18nTitle) el.setAttribute('title', t(el.dataset.i18nTitle, args));
    if (el.dataset.i18nAriaLabel) el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel, args));
    if (el.dataset.i18nPlaceholder) {
        el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder, args));
    }
}

/** Scroll `el` to `value` on `axis` ('scrollTop' / 'scrollLeft') at once, even under smooth CSS scrolling. */
function scrollAtOnce(el, axis, value) {
    const hadStyle = el.hasAttribute('style');
    const before = el.style.scrollBehavior;
    el.style.scrollBehavior = 'auto';
    el[axis] = value;
    el.style.scrollBehavior = before;
    if (!hadStyle && !el.getAttribute('style')) el.removeAttribute('style');
}

/** Whether `el` scrolls on `axis` ('x' / 'y') and has something to scroll. */
function scrollsOn(el, axis, view) {
    const style = view?.getComputedStyle?.(el);
    const overflow = axis === 'x' ? style?.overflowX : style?.overflowY;
    if (!/(auto|scroll|overlay)/.test(overflow || '')) return false;
    return axis === 'x'
        ? el.scrollWidth > el.clientWidth + 1
        : el.scrollHeight > el.clientHeight + 1;
}

/**
 * The find bar. `root` is the transcript (#messagesArea); the elements are
 * the bar's (index.html). `host` is what the chat window lends it:
 *
 *   - `earlierItems()`: the unrendered head of the transcript (items with
 *     `text`), or null.
 *   - `loadEarlier()`: render it now; returns whether there was one.
 *   - `focusFallback()`: where focus goes on close when what had it before
 *     opening is gone (the chat input).
 *   - `afterScroll()`: called right after the bar scrolled the transcript.
 *
 * `mac` picks the keys (⌘ and ⌘G on a Mac).
 */
export class ChatFindBar {
    constructor({
        root,
        bar,
        input,
        count,
        earlierBtn,
        prevBtn,
        nextBtn,
        caseBtn,
        closeBtn,
        toggleBtn = null,
        host = {},
        mac = isMac(),
        doc = document,
        highlighter = null,
        limit = MATCH_LIMIT,
    }) {
        this.root = root;
        this.bar = bar;
        this.input = input;
        this.count = count;
        this.earlierBtn = earlierBtn;
        this.prevBtn = prevBtn;
        this.nextBtn = nextBtn;
        this.caseBtn = caseBtn;
        this.closeBtn = closeBtn;
        this.toggleBtn = toggleBtn;
        this.host = host;
        this.doc = doc;
        this._mac = mac;
        this._limit = limit;
        this.highlighter = highlighter || createHighlighter(doc);
        this.index = new FindTextIndex(root, {
            skip: (el) => el.matches(CHAT_FIND_SKIP),
            revealers: CHAT_FIND_REVEALERS,
        });
        this._open = false;
        this._matchCase = false;
        this._matches = [];
        this._capped = false;
        this._current = -1;
        // Where the search goes on from when the query changes: the
        // current match's start, kept while the bar is open.
        this._anchor = null;
        this._earlierHit = false;
        this._earlierFold = null;
        this._typeTimer = null;
        this._liveTimer = null;
        this._observer = null;
        this._returnFocus = null;
        this._installed = false;
    }

    get isOpen() {
        return this._open;
    }

    /** The matches shown, and which is current (-1: none). For tests. */
    get state() {
        return {
            matches: this._matches,
            current: this._current,
            capped: this._capped,
            earlier: this._earlierHit,
        };
    }

    install() {
        if (this._installed) return;
        this._installed = true;
        this._applyLabels();
        this.toggleBtn?.addEventListener('click', () => this.toggle());
        this.input.addEventListener('input', () => this._scheduleTyped());
        this.input.addEventListener('keydown', (e) => this._onInputKey(e));
        this.bar.addEventListener('keydown', (e) => this._onBarKey(e));
        this.prevBtn.addEventListener('click', () => this.prev());
        this.nextBtn.addEventListener('click', () => this.next());
        this.closeBtn.addEventListener('click', () => this.close());
        this.caseBtn.addEventListener('click', () => this.toggleMatchCase());
        this.earlierBtn.addEventListener('click', () => this._enterEarlier(-1));
        // The step buttons leave focus in the field, so typing goes on.
        for (const btn of [this.prevBtn, this.nextBtn, this.caseBtn, this.earlierBtn]) {
            btn.addEventListener('mousedown', (e) => {
                if (this.doc.activeElement === this.input) e.preventDefault();
            });
        }
        this._docListeners = [
            ['keydown', (e) => this._onDocumentKey(e)],
            // Language change: the static pass re-translates the labels
            // (their data-i18n-args hold the keys); the count is ours.
            ['kage:i18n-changed', () => this._render()],
        ];
        for (const [type, fn] of this._docListeners) this.doc.addEventListener(type, fn);
    }

    /** Close, and stop listening to the document. */
    destroy() {
        this.close();
        for (const [type, fn] of this._docListeners || []) this.doc.removeEventListener(type, fn);
        this._docListeners = [];
        this._clearTimers();
        this._disconnect();
    }

    /** Labels with this platform's keys. */
    _applyLabels() {
        const keys = (label) => platformKeyLabel(label, this._mac);
        const withKey = (el, label) => {
            if (!el) return;
            el.dataset.i18nArgs = JSON.stringify({ shortcut: keys(label) });
            translateAttributes(el);
        };
        withKey(this.toggleBtn, 'Ctrl+F');
        withKey(this.prevBtn, 'Shift+Enter');
        withKey(this.nextBtn, 'Enter');
        withKey(this.closeBtn, 'Esc');
        translateAttributes(this.bar);
        translateAttributes(this.input);
        translateAttributes(this.caseBtn);
    }

    toggle() {
        if (this._open) this.close();
        else this.open();
    }

    /**
     * Open the bar (or, when it is open, go back to its field) with the
     * field's text selected. A one-line selection in the transcript
     * becomes the query, as in a browser.
     */
    open() {
        const selected = this._selectedText();
        if (!this._open) {
            const active = this.doc.activeElement;
            this._returnFocus =
                active && active !== this.doc.body && !this.bar.contains(active) ? active : null;
            this._open = true;
            this.bar.hidden = false;
            this.toggleBtn?.setAttribute('aria-expanded', 'true');
            this._connect();
            if (selected) this.input.value = selected;
            if (this.input.value) this._runNow('typed');
            else this._render();
        } else if (selected && selected !== this.input.value) {
            this.input.value = selected;
            this._runNow('typed');
        }
        this.input.focus();
        this.input.select();
    }

    /**
     * Close the bar: every highlight goes, the transcript is as it was, and
     * focus goes back to where it was before the bar opened (when it is
     * still in the bar). The query stays for next time.
     */
    close() {
        if (!this._open) return;
        const active = this.doc.activeElement;
        const refocus = !active || active === this.doc.body || this.bar.contains(active);
        this._open = false;
        this._clearTimers();
        this._own(() => {
            this.highlighter.clear();
            this.highlighter.sweep(this.root);
        });
        this._disconnect();
        this.index.invalidate();
        this._matches = [];
        this._current = -1;
        this._capped = false;
        this._anchor = null;
        this._earlierHit = false;
        this._earlierFold = null;
        this.bar.hidden = true;
        this.toggleBtn?.setAttribute('aria-expanded', 'false');
        this._render();
        const back = this._returnFocus;
        this._returnFocus = null;
        if (refocus && !(back?.isConnected && this._focus(back))) {
            this._focus(this.host.focusFallback?.());
        }
    }

    next() {
        this._step(1);
    }

    prev() {
        this._step(-1);
    }

    toggleMatchCase() {
        this._matchCase = !this._matchCase;
        this.caseBtn.setAttribute('aria-pressed', String(this._matchCase));
        if (this._open) this._runNow('typed');
    }

    // ── Keys ──

    _onInputKey(e) {
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
        // Never the chat's Enter: the field is the bar's.
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) this.prev();
        else this.next();
    }

    _onBarKey(e) {
        if (e.key !== 'Escape' || e.isComposing) return;
        // Ahead of the document's Escape, which would stop the reply.
        e.preventDefault();
        e.stopPropagation();
        this.close();
    }

    _onDocumentKey(e) {
        if (e.defaultPrevented || e.altKey) return;
        const letter = letterOf(e);
        if (letter === 'f' && !e.shiftKey && cmdOrCtrlPressed(e, this._mac)) {
            // On a Mac, Ctrl+F in a text field moves the caret forward a
            // character; ⌘F is find there.
            if (this._mac && !e.metaKey && isTextField(e.target)) return;
            e.preventDefault();
            this.open();
            return;
        }
        if (e.key === 'F3' && !e.ctrlKey && !e.metaKey) {
            // Closed, F3 opens the bar (as in a browser), with the last query.
            e.preventDefault();
            if (this._open) this._step(e.shiftKey ? -1 : 1);
            else this.open();
            return;
        }
        if (!this._open) return;
        if (letter === 'g' && cmdOrCtrlPressed(e, this._mac)) {
            e.preventDefault();
            this._step(e.shiftKey ? -1 : 1);
        }
    }

    // ── Searching ──

    _scheduleTyped() {
        clearTimeout(this._typeTimer);
        this._typeTimer = null;
        if (!this.input.value) {
            this._runNow('typed');
            return;
        }
        this._typeTimer = setTimeout(() => {
            this._typeTimer = null;
            this._runNow('typed');
        }, TYPE_DELAY_MS);
    }

    _scheduleLive() {
        if (this._liveTimer || this._typeTimer) return;
        this._liveTimer = setTimeout(() => {
            this._liveTimer = null;
            this._runNow('live');
        }, LIVE_DELAY_MS);
    }

    _clearTimers() {
        clearTimeout(this._typeTimer);
        clearTimeout(this._liveTimer);
        this._typeTimer = null;
        this._liveTimer = null;
    }

    _runNow(mode, pick = null) {
        this._clearTimers();
        if (!this._open) return;
        this._search(mode, pick);
    }

    /**
     * Search the transcript for the query. `mode`: 'typed' (a new query or
     * match case: the match at or after the current one, else the one
     * nearest the view, scrolled to), 'live' (the transcript changed: the
     * same match where it still exists, nothing scrolls), 'nav' (with
     * `pick(matches)` choosing the current one, scrolled to).
     */
    _search(mode, pick = null) {
        const needle = foldText(this.input.value, { matchCase: this._matchCase });
        const prev = this._matches[this._current] || null;
        const from = prev ? matchStart(prev) : this._anchor;
        const oldIndex = this._current;
        // Marks come out first: the index reads the original text nodes.
        this._own(() => {
            this.highlighter.clear();
            this.highlighter.sweep(this.root);
        });
        if (!needle) {
            this._matches = [];
            this._current = -1;
            this._capped = false;
            this._earlierHit = false;
            this._render();
            return;
        }
        const { matches, capped } = findMatches(this.index.blocks(), needle, {
            matchCase: this._matchCase,
            limit: this._limit,
        });
        let current;
        if (pick) current = pick(matches);
        else if (mode === 'live') current = this._sameMatch(matches, prev, from, oldIndex);
        else current = this._matchFrom(matches, from);
        this._matches = matches;
        this._capped = capped;
        this._current = matches.length ? Math.max(0, Math.min(current, matches.length - 1)) : -1;
        this._earlierHit = this._earlierHas(needle);
        this._own(() => this.highlighter.paint(matches, this._current));
        // Mutations seen while searching are in this result already.
        clearTimeout(this._liveTimer);
        this._liveTimer = null;
        this._keepAnchor();
        this._render();
        if (mode !== 'live') this._show();
    }

    /** A live re-run's current match: the one before, else where it was. */
    _sameMatch(matches, prev, from, oldIndex) {
        if (!matches.length) return -1;
        if (prev) {
            const same = matches.findIndex(
                (m) => m.startNode === prev.startNode && m.startOffset === prev.startOffset
            );
            if (same >= 0) return same;
        }
        if (from?.node?.isConnected) {
            const i = firstMatchFrom(matches, from);
            if (i >= 0) return i;
        }
        if (oldIndex >= 0) return oldIndex;
        return this._nearestView(matches);
    }

    /** A new query's current match: at or after `from`, else nearest the view. */
    _matchFrom(matches, from) {
        if (!matches.length) return -1;
        if (from?.node?.isConnected) {
            const i = firstMatchFrom(matches, from);
            if (i >= 0) return i;
        }
        return this._nearestView(matches);
    }

    /**
     * The first match not above the top of the transcript's view, else the
     * last one (all are above). Matches run top to bottom in document
     * order, so a binary search reads O(log n) rects. Without layout (no
     * rects), the first match.
     */
    _nearestView(matches) {
        const top = this.root.getBoundingClientRect?.().top;
        if (typeof top !== 'number') return 0;
        let lo = 0;
        let hi = matches.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            const rect = rangeOf(matches[mid], this.doc)?.getBoundingClientRect?.();
            if (!rect) return 0;
            if (rect.bottom <= top) lo = mid + 1;
            else hi = mid;
        }
        return Math.min(lo, matches.length - 1);
    }

    _keepAnchor() {
        const m = this._matches[this._current];
        if (m) this._anchor = matchStart(m);
    }

    /**
     * Whether the transcript's unrendered head has the query, reading its
     * text both as written and without markdown punctuation (the rendered
     * text is in between). A hint, so it errs towards yes.
     */
    _earlierHas(needle) {
        const items = this.host.earlierItems?.();
        if (!items?.length) return false;
        if (this._earlierFold?.items !== items) this._earlierFold = { items };
        const key = this._matchCase ? 'cs' : 'ci';
        if (!this._earlierFold[key]) {
            const matchCase = this._matchCase;
            const texts = [];
            for (const item of items) {
                const text = typeof item?.text === 'string' ? item.text : '';
                if (!text) continue;
                // As written (code keeps its spaces), and as prose renders.
                texts.push(foldText(text, { matchCase }));
                texts.push(foldText(plainMarkdown(text), { matchCase, collapse: true }));
            }
            this._earlierFold[key] = texts;
        }
        return this._earlierFold[key].some((text) => text.includes(needle));
    }

    // ── Moving between matches ──

    _step(dir) {
        if (!this._open) return;
        // What was typed (or streamed in) so far counts first.
        if (this._typeTimer) this._runNow('typed');
        else if (this._liveTimer) this._runNow('live');
        const shown = this._matches.length;
        const atEdge = shown === 0 || (dir < 0 ? this._current <= 0 : this._current >= shown - 1);
        if (atEdge && this._earlierHit && this._enterEarlier(dir)) return;
        // (A failed _enterEarlier searched again.)
        const n = this._matches.length;
        if (!n) return;
        this._current = (Math.max(this._current, 0) + dir + n) % n;
        this._own(() => this.highlighter.setCurrent(this._current));
        this._keepAnchor();
        this._render();
        this._show();
    }

    /**
     * Render the transcript's earlier messages and go to their matches:
     * going back (`dir` < 0) lands on the one just before the first match
     * shown so far, going forward (wrapping past the last) on the first.
     * Returns false when there was nothing to render.
     */
    _enterEarlier(dir) {
        if (!this._open) return false;
        const first = this._matches[0] ? matchStart(this._matches[0]) : null;
        this._own(() => this.highlighter.clear());
        let loaded = false;
        try {
            loaded = !!this.host.loadEarlier?.();
        } catch (e) {
            console.warn('[find] rendering earlier messages failed:', e);
        }
        if (!loaded) {
            this._earlierHit = false;
            this._search('live');
            return false;
        }
        this._search('nav', (matches) => {
            if (dir > 0 || !matches.length) return 0;
            const k = first ? firstMatchFrom(matches, first) : matches.length;
            return k > 0 ? k - 1 : matches.length - 1;
        });
        return true;
    }

    /** Show the current match: open what hides it, then scroll to it. */
    _show() {
        const m = this._matches[this._current];
        if (!m) return;
        const openers = revealersOf(m);
        if (openers.length) {
            this._own(() => {
                for (const o of openers) o.open(o.el);
            });
            const opened = new Set(openers.map((o) => o.el));
            for (const el of opened) this.index.invalidate(el);
            for (const x of this._matches) {
                if (x.block.reveal.some((o) => opened.has(o.el))) {
                    x.block.reveal = x.block.reveal.filter((o) => !opened.has(o.el));
                }
            }
        }
        // Scrolling at once sets (and resets) an inline style: ours too.
        this._own(() => this._scrollTo(this._current));
    }

    /**
     * Scroll match `i` into view: inside any scrolling box around it (a
     * wide code block, a long steering section), then the transcript, which
     * centres it unless it is in view already (below the bar).
     */
    _scrollTo(i) {
        let rect = this.highlighter.rectOf(i);
        if (!rect || (!rect.width && !rect.height)) return;
        const view = this.doc.defaultView;
        const margin = 8;
        for (
            let el = this.highlighter.elementOf(i);
            el && el !== this.root;
            el = el.parentElement
        ) {
            if (!this.root.contains(el)) return;
            const box = el.getBoundingClientRect();
            if (scrollsOn(el, 'x', view)) {
                if (rect.left < box.left) {
                    scrollAtOnce(el, 'scrollLeft', el.scrollLeft - (box.left - rect.left) - margin);
                } else if (rect.right > box.right) {
                    scrollAtOnce(
                        el,
                        'scrollLeft',
                        el.scrollLeft + (rect.right - box.right) + margin
                    );
                }
            }
            if (scrollsOn(el, 'y', view)) {
                if (rect.top < box.top) {
                    scrollAtOnce(el, 'scrollTop', el.scrollTop - (box.top - rect.top) - margin);
                } else if (rect.bottom > box.bottom) {
                    scrollAtOnce(
                        el,
                        'scrollTop',
                        el.scrollTop + (rect.bottom - box.bottom) + margin
                    );
                }
            }
            rect = this.highlighter.rectOf(i) || rect;
        }
        const area = this.root.getBoundingClientRect();
        const barBottom = this.bar.hidden ? area.top : this.bar.getBoundingClientRect().bottom;
        const top = Math.max(area.top, barBottom) + margin;
        const bottom = area.bottom - margin;
        if (rect.top < top || rect.bottom > bottom) {
            const target =
                this.root.scrollTop +
                (rect.top - area.top) -
                (this.root.clientHeight - rect.height) / 2;
            scrollAtOnce(this.root, 'scrollTop', Math.max(0, target));
        }
        this.host.afterScroll?.();
    }

    // ── The bar ──

    _render() {
        const query = this.input.value;
        const n = this._matches.length;
        const searching = this._open && !!foldText(query);
        let text = '';
        if (searching) {
            if (!n && !this._earlierHit) {
                text = t('chat.find.no_results');
            } else {
                const vars = { current: this._current + 1, total: n };
                text = this._capped
                    ? t('chat.find.count_capped', vars)
                    : t('chat.find.count', vars);
            }
        }
        const earlier = searching && this._earlierHit;
        const visible = this.count.querySelector('.chat-find-count-text');
        const spoken = this.count.querySelector('.chat-find-count-earlier');
        if (visible) visible.textContent = text;
        else this.count.textContent = text;
        if (spoken) spoken.textContent = earlier ? t('chat.find.earlier') : '';
        this.count.classList.toggle('chat-find-idle', !text);
        this.earlierBtn.hidden = !earlier;
        this.bar.classList.toggle('chat-find-none', searching && !n && !earlier);
        const canStep = searching && (n > 0 || earlier);
        for (const btn of [this.prevBtn, this.nextBtn]) {
            btn.setAttribute('aria-disabled', String(!canStep));
        }
    }

    _selectedText() {
        const sel = this.doc.getSelection?.();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
        const range = sel.getRangeAt(0);
        if (!this.root.contains(range.commonAncestorContainer)) return '';
        const text = sel.toString().trim();
        if (!text || text.length > MAX_PREFILL || /[\r\n]/.test(text)) return '';
        return text;
    }

    _focus(el) {
        if (!el || typeof el.focus !== 'function' || el.disabled) return false;
        el.focus({ preventScroll: true });
        return this.doc.activeElement === el;
    }

    // ── Watching the transcript ──

    _connect() {
        if (this._observer || typeof MutationObserver !== 'function') return;
        this._observer = new MutationObserver((records) => this._onMutations(records));
        this._observer.observe(this.root, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: OBSERVED_ATTRIBUTES,
        });
    }

    _disconnect() {
        this._observer?.disconnect();
        this._observer = null;
    }

    _onMutations(records) {
        if (!records.length || !this._open) return;
        if (!this.index.handleMutations(records)) return;
        if (foldText(this.input.value)) this._scheduleLive();
    }

    /**
     * Run `fn`, the bar's own change to the transcript (marks, opening a
     * section): what changed before it still counts, what it changes
     * doesn't trigger another search.
     */
    _own(fn) {
        if (this._observer) this._onMutations(this._observer.takeRecords());
        try {
            fn();
        } finally {
            this._observer?.takeRecords();
        }
    }
}

/**
 * The chat window's find bar (`this.findBar`), wired to the transcript and
 * its "load earlier" history (app/session-history.js).
 */
export function createFindBarMixin() {
    return class {
        _setupFindBar() {
            if (this.findBar) return;
            const $ = (id) => document.getElementById(id);
            const bar = $('chatFindBar');
            const root = this.elements?.messagesArea;
            if (!bar || !root) return;
            this.findBar = new ChatFindBar({
                root,
                bar,
                input: $('chatFindInput'),
                count: $('chatFindCount'),
                earlierBtn: $('chatFindEarlier'),
                prevBtn: $('chatFindPrev'),
                nextBtn: $('chatFindNext'),
                caseBtn: $('chatFindCase'),
                closeBtn: $('chatFindClose'),
                toggleBtn: $('chatFindBtn'),
                host: {
                    earlierItems: () => this.earlierHistory?.()?.items ?? null,
                    loadEarlier: () => this.loadEarlierMessages?.() ?? false,
                    focusFallback: () => this.elements.chatInput,
                    afterScroll: () => this._syncAutoScroll?.(),
                },
            });
            this.findBar.install();
        }
    };
}
