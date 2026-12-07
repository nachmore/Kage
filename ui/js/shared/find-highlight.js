/**
 * Painting find-in-page matches (find-in-page.js): the CSS Custom
 * Highlight API where the webview has it, else <mark> elements. At most
 * MATCH_LIMIT matches are painted at once, around the current one.
 */

import { rangeOf } from './find-in-page.js';

/**
 * At most this many matches are painted at once: a window around the
 * current one, moved when the current one leaves it. Every match is still
 * collected, counted and reachable.
 */
export const MATCH_LIMIT = 1000;

const TEXT_NODE = 3;

// ── Highlighting ───────────────────────────────────────────────────────

/**
 * The matches painted for `current` out of `n`: at most `limit`, centred
 * on it where they can be, as `[lo, hi)`.
 */
export function paintWindow(n, current, limit = MATCH_LIMIT) {
    if (!(limit < n)) return [0, n];
    const c = Math.max(0, Math.min(current, n - 1));
    const lo = Math.max(0, Math.min(c - Math.floor(limit / 2), n - limit));
    return [lo, lo + limit];
}

function outsideWindow(h, i) {
    return !!h._matches[i] && (i < h._lo || i >= h._hi);
}

/**
 * A highlighter for `doc`: the CSS Custom Highlight API where the webview
 * has it (nothing in the page changes), else <mark> elements.
 *
 * Both: `paint(matches, current, limit)` shows the matches (at most `limit`
 * of them, around the current one: see paintWindow) and the current one,
 * `setCurrent(current)` moves the current one (painting another window
 * when it is outside this one), `clear()` takes everything off,
 * `rectOf(i)` / `elementOf(i)` locate match `i` (the current one at least
 * is painted), and `mutatesDom` says whether painting changes the page's
 * DOM.
 */
export function createHighlighter(doc, opts = {}) {
    const win = doc.defaultView;
    if (!opts.forceMarks && win?.CSS?.highlights && typeof win.Highlight === 'function') {
        return new CssHighlighter(doc, opts);
    }
    return new MarkHighlighter(doc, opts);
}

/** The CSS Custom Highlight API: one highlight for all, one for the current. */
export class CssHighlighter {
    constructor(doc, { name = 'kage-find', currentName = 'kage-find-current' } = {}) {
        this.doc = doc;
        this.win = doc.defaultView;
        this.name = name;
        this.currentName = currentName;
        this.mutatesDom = false;
        this._matches = [];
        this._limit = MATCH_LIMIT;
        this._lo = 0;
        this._hi = 0;
        // StaticRanges don't track DOM mutations (thousands of live ranges
        // would slow down every edit of the page); a stale one is simply
        // not painted, and the search runs again on the mutation.
        this._static = this._staticRangesWork();
    }

    _staticRangesWork() {
        const { StaticRange, Highlight } = this.win;
        if (typeof StaticRange !== 'function') return false;
        try {
            const body = this.doc.body || this.doc.documentElement;
            const r = new StaticRange({
                startContainer: body,
                startOffset: 0,
                endContainer: body,
                endOffset: 0,
            });
            new Highlight(r);
            return true;
        } catch {
            return false;
        }
    }

    _range(m) {
        if (this._static) {
            try {
                return new this.win.StaticRange({
                    startContainer: m.startNode,
                    startOffset: m.startOffset,
                    endContainer: m.endNode,
                    endOffset: m.endOffset,
                });
            } catch {
                return null;
            }
        }
        return rangeOf(m, this.doc);
    }

    paint(matches, current, limit = MATCH_LIMIT) {
        this._matches = matches;
        this._limit = limit;
        this._paintWindow(current);
        this.setCurrent(current);
    }

    _paintWindow(current) {
        const [lo, hi] = paintWindow(this._matches.length, current, this._limit);
        this._lo = lo;
        this._hi = hi;
        const all = new this.win.Highlight();
        for (let i = lo; i < hi; i++) {
            const r = this._range(this._matches[i]);
            if (r) all.add(r);
        }
        all.priority = 0;
        this.win.CSS.highlights.set(this.name, all);
    }

    setCurrent(current) {
        if (outsideWindow(this, current)) this._paintWindow(current);
        const m = this._matches[current];
        const r = m ? this._range(m) : null;
        if (!r) {
            this.win.CSS.highlights.delete(this.currentName);
            return;
        }
        const hl = new this.win.Highlight(r);
        hl.priority = 1;
        this.win.CSS.highlights.set(this.currentName, hl);
    }

    clear() {
        this._matches = [];
        this._lo = 0;
        this._hi = 0;
        this.win.CSS.highlights.delete(this.name);
        this.win.CSS.highlights.delete(this.currentName);
    }

    /** Nothing to sweep: the page's DOM is never changed. */
    sweep() {}

    rectOf(i) {
        const m = this._matches[i];
        const r = m ? rangeOf(m, this.doc) : null;
        return r?.getBoundingClientRect?.() || null;
    }

    elementOf(i) {
        return this._matches[i]?.startNode?.parentElement || null;
    }
}

/**
 * <mark> elements, for webviews without the Highlight API (older WebKit).
 * Painting splits text nodes; clear() puts the original nodes back with
 * their original text, so the page (and the index's node references) are
 * as before. Marks that something re-serialised (innerHTML round trip) are
 * found by class and unwrapped too.
 */
export class MarkHighlighter {
    constructor(doc, { markClass = 'kage-find-mark', currentClass = 'kage-find-current' } = {}) {
        this.doc = doc;
        this.markClass = markClass;
        this.currentClass = currentClass;
        this.mutatesDom = true;
        this._matches = [];
        this._limit = MATCH_LIMIT;
        this._lo = 0;
        this._hi = 0;
        this._marks = [];
        this._created = [];
        this._current = -1;
    }

    paint(matches, current, limit = MATCH_LIMIT) {
        this.clear();
        this._matches = matches;
        this._limit = limit;
        this._wrapWindow(current);
        this.setCurrent(current);
    }

    _wrapWindow(current) {
        const [lo, hi] = paintWindow(this._matches.length, current, this._limit);
        this._lo = lo;
        this._hi = hi;
        this._marks = [];
        // Last match first: splitting a text node keeps the original node
        // as its head, so the offsets of every earlier match stay valid.
        for (let i = hi - 1; i >= lo; i--) {
            this._marks[i] = this._wrap(this._matches[i]);
        }
        this._current = -1;
    }

    _wrap(m) {
        const marks = [];
        const pieces = m.block.pieces;
        for (let p = m.endPiece; p >= m.startPiece; p--) {
            const node = pieces[p].node;
            if (!node.parentNode) continue;
            const a = p === m.startPiece ? m.startOffset : 0;
            const b = p === m.endPiece ? m.endOffset : node.data.length;
            if (a >= b || b > node.data.length) continue;
            if (b < node.data.length) this._created.push(node.splitText(b));
            let target = node;
            if (a > 0) {
                target = node.splitText(a);
                this._created.push(target);
            }
            const mark = this.doc.createElement('mark');
            mark.className = this.markClass;
            target.parentNode.insertBefore(mark, target);
            mark.appendChild(target);
            marks.unshift(mark);
        }
        return marks;
    }

    setCurrent(current) {
        if (outsideWindow(this, current)) {
            // The original text nodes come back first: the matches'
            // offsets are into them.
            this._unwrapAll();
            this._wrapWindow(current);
        }
        for (const mark of this._marks[this._current] || []) {
            mark.classList.remove(this.currentClass);
        }
        this._current = current;
        for (const mark of this._marks[current] || []) mark.classList.add(this.currentClass);
    }

    clear() {
        this._unwrapAll();
        this._matches = [];
        this._lo = 0;
        this._hi = 0;
    }

    _unwrapAll() {
        for (let i = this._lo; i < this._hi; i++) {
            for (const mark of this._marks[i] || []) unwrap(mark);
        }
        // Put each split-off piece back into the node before it (the
        // original node, or a piece that goes back into it in turn).
        for (const node of this._created) {
            const prev = node.previousSibling;
            if (node.parentNode && prev && prev.nodeType === TEXT_NODE) {
                prev.appendData(node.data);
                node.remove();
            }
        }
        this._marks = [];
        this._created = [];
        this._current = -1;
    }

    /**
     * Unwrap any mark of ours left under `root`: one that something
     * re-created from serialised HTML (an innerHTML round trip) isn't
     * tracked by clear().
     */
    sweep(root) {
        for (const mark of root.querySelectorAll(`mark.${this.markClass}`)) {
            const parent = mark.parentNode;
            unwrap(mark);
            parent?.normalize();
        }
    }

    rectOf(i) {
        return this._marks[i]?.[0]?.getBoundingClientRect?.() || null;
    }

    elementOf(i) {
        return this._marks[i]?.[0] || null;
    }
}

function unwrap(mark) {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove();
}
