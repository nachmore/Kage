/**
 * Find in page — the engine behind the chat window's find bar
 * (chat/app/find-bar.js). DOM-generic: it knows nothing about chats.
 *
 *   - FindTextIndex: the visible text under a root element, as "blocks"
 *     (runs of text a match may span: adjacent inline text nodes, never
 *     across block boundaries), cached per child of the root and
 *     invalidated from MutationObserver records.
 *   - foldText / findMatches: case-insensitive (or exact) matching over
 *     the blocks, mapping every match back to text node offsets even where
 *     folding changes the length of the text (ß → ss, ﬁ → fi).
 *   - createHighlighter (find-highlight.js): paints the matches with the
 *     CSS Custom Highlight API where the webview has it, else with <mark>
 *     elements that are fully undone (the original text nodes come back,
 *     with their data) before every new search and on close.
 *
 * What counts as visible: rendered text, skipping <script>/<style>/<svg>/
 * <math>/form controls, `aria-hidden="true"` decoration (unless the caller
 * names it as `shown`), elements a caller marks as chrome (`skip`), and
 * anything `display: none` or not visible. A skipped element that is
 * rendered ends the run of text, so a match never spans it.
 * Text in a closed <details>, or in a hidden part of a collapsible the
 * caller names (`revealers`), counts: its block carries the containers to
 * open before the match is shown (browsers open a closed <details> too).
 */

/**
 * A safety cap on collecting (memory, for a one-letter query over a huge
 * page): matches beyond it aren't collected and the count shows "100000+".
 */
export const COLLECT_LIMIT = 100000;

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

// Elements whose content is never searched: not rendered as text, form
// controls (their value isn't in text nodes), embedded documents, and
// SVG / MathML (diagrams; KaTeX's visible half is aria-hidden anyway).
const SKIP_TAGS = new Set([
    'script',
    'style',
    'noscript',
    'template',
    'svg',
    'math',
    'textarea',
    'input',
    'select',
    'option',
    'iframe',
    'canvas',
    'object',
    'embed',
    'video',
    'audio',
    'img',
]);

// Of those, the ones that take up room in the text: a match never joins
// the text on both sides of one (browsers put U+FFFC there).
const REPLACED_TAGS = new Set([
    'svg',
    'math',
    'textarea',
    'input',
    'select',
    'iframe',
    'canvas',
    'object',
    'embed',
    'video',
    'audio',
    'img',
]);

// ── Folding ────────────────────────────────────────────────────────────

const NBSP = '\u00a0';

// Collapsible white space (CSS white-space: normal / nowrap).
const SPACE_RUN = /[\t\n\r\f]| {2}/;

function isCollapsible(code) {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/**
 * One character, case-folded: full case folding is what
 * toUpperCase().toLowerCase() gives (ß → ss, ﬁ → fi, ς → σ), with "İ"
 * folded to a plain "i" so "istanbul" finds "İstanbul". A no-break space
 * matches a space.
 */
function foldChar(ch) {
    if (ch === NBSP) return ' ';
    const f = ch.toUpperCase().toLowerCase();
    if (f.length === 2 && f.charCodeAt(0) === 0x69 && f.charCodeAt(1) === 0x307) return 'i';
    return f;
}

/**
 * Fold `data` (one text node's text) for matching. Returns the folded
 * text and, where it isn't 1:1 with `data`, the original offsets of each
 * folded UTF-16 unit (`src[k]` .. `srcEnd[k]`). `collapse`: white space
 * runs collapse to one space (`prevSpace`: the text before ended in one).
 */
function foldPiece(data, matchCase, collapse, prevSpace) {
    let fast = !(collapse && (SPACE_RUN.test(data) || (prevSpace && data.charCodeAt(0) === 32)));
    let folded = data;
    if (fast && !matchCase) {
        folded = data.toUpperCase().toLowerCase();
        // Every case mapping that changes the length expands (ß → SS,
        // İ → i̇), so the same length means a 1:1 mapping.
        if (folded.length !== data.length) fast = false;
    }
    if (fast) {
        if (matchCase) folded = folded.replace(/\u00a0/g, ' ');
        // The whole-string lowercase applies the final-sigma rule; the
        // per-character fold never yields ς.
        else folded = folded.replace(/[\u00a0\u03c2]/g, (c) => (c === NBSP ? ' ' : '\u03c3'));
        return {
            text: folded,
            src: null,
            srcEnd: null,
            endsInSpace: collapse && data.charCodeAt(data.length - 1) === 32,
        };
    }
    let text = '';
    const src = [];
    const srcEnd = [];
    let space = prevSpace;
    for (let i = 0; i < data.length; ) {
        const code = data.charCodeAt(i);
        if (collapse && isCollapsible(code)) {
            let j = i + 1;
            while (j < data.length && isCollapsible(data.charCodeAt(j))) j++;
            if (!space) {
                text += ' ';
                src.push(i);
                srcEnd.push(j);
                space = true;
            }
            i = j;
            continue;
        }
        space = false;
        const width = code >= 0xd800 && code <= 0xdbff && i + 1 < data.length ? 2 : 1;
        const ch = data.slice(i, i + width);
        const f = matchCase ? (ch === NBSP ? ' ' : ch) : foldChar(ch);
        for (let k = 0; k < f.length; k++) {
            src.push(i);
            srcEnd.push(i + width);
        }
        text += f;
        i += width;
    }
    return { text, src, srcEnd, endsInSpace: collapse && space };
}

/**
 * `text` folded the way the page is: case-folded unless `matchCase`, and
 * with `collapse` its white space runs collapsed as in a paragraph. For
 * the query (whose spaces are kept, so indented code still matches), and
 * for text that isn't on the page (the transcript's unrendered head).
 */
export function foldText(text, { matchCase = false, collapse = false } = {}) {
    if (!text) return '';
    return foldPiece(String(text), matchCase, collapse, false).text;
}

/** A block's text folded for `matchCase`, cached on the block. */
function foldBlock(block, matchCase) {
    const key = matchCase ? 'cs' : 'ci';
    if (block[key]) return block[key];
    let text = '';
    const n = block.pieces.length;
    const starts = new Array(n);
    const src = new Array(n);
    const srcEnd = new Array(n);
    let prevSpace = false;
    for (let i = 0; i < n; i++) {
        const { node, collapse } = block.pieces[i];
        const r = foldPiece(node.data, matchCase, collapse, prevSpace);
        starts[i] = text.length;
        src[i] = r.src;
        srcEnd[i] = r.srcEnd;
        text += r.text;
        prevSpace = r.endsInSpace;
    }
    const folded = { text, starts, src, srcEnd };
    block[key] = folded;
    return folded;
}

// ── Collecting the visible text ────────────────────────────────────────

/**
 * The visible text under a root element, in blocks. Each direct child of
 * the root is a segment whose blocks are cached until a mutation inside
 * it (handleMutations) or invalidate() drops them.
 *
 * Options:
 *   - `skip(el)`: true for elements whose text isn't searched (chrome).
 *   - `shown(el)`: true for an `aria-hidden` element whose text is on
 *     screen and searched (a visible copy of a screen-reader label).
 *   - `revealers`: collapsibles whose hidden part still counts, as
 *     `{ part, container, open }`: an element matching the selector `part`
 *     that is display: none inside an element matching `container` is
 *     shown by `open(container)`.
 */
export class FindTextIndex {
    constructor(root, { skip = null, shown = null, revealers = [] } = {}) {
        this.root = root;
        this._skip = skip;
        this._shown = shown;
        this._revealers = revealers;
        this._segments = new Map();
    }

    /** Every block under the root, in document order. */
    blocks() {
        const out = [];
        const seen = new Set();
        for (const child of this.root.childNodes) {
            seen.add(child);
            let blocks = this._segments.get(child);
            if (!blocks) {
                blocks = this._collect(child);
                this._segments.set(child, blocks);
            }
            for (const b of blocks) out.push(b);
        }
        // Children no longer under the root.
        for (const node of this._segments.keys()) {
            if (!seen.has(node)) this._segments.delete(node);
        }
        return out;
    }

    /** Drop the cached text of the segment holding `node` (all, without one). */
    invalidate(node = null) {
        if (!node) {
            this._segments.clear();
            return;
        }
        const seg = this._segmentOf(node);
        if (seg) this._segments.delete(seg);
    }

    /**
     * Apply MutationObserver records: the segments they touch are
     * collected again. Returns whether any touched the root's content.
     */
    handleMutations(records) {
        let changed = false;
        for (const r of records) {
            if (r.target === this.root) {
                changed = true;
                // The root's own attributes (a class, its direction) can
                // change what is visible anywhere under it.
                if (r.type === 'attributes') this._segments.clear();
                continue;
            }
            const seg = this._segmentOf(r.target);
            if (!seg) continue;
            this._segments.delete(seg);
            changed = true;
        }
        return changed;
    }

    /** The child of the root that holds `node`, or null. */
    _segmentOf(node) {
        let n = node;
        while (n && n.parentNode !== this.root) n = n.parentNode;
        return n || null;
    }

    _collect(segment) {
        const view = this.root.ownerDocument?.defaultView;
        const ctx = {
            segment,
            view,
            blocks: [],
            cur: { pieces: [], reveal: NO_REVEAL, hasText: false },
        };
        this._visit(segment, ctx, true, NO_REVEAL);
        this._break(ctx, NO_REVEAL);
        return ctx.blocks;
    }

    _break(ctx, reveal) {
        const cur = ctx.cur;
        if (cur.pieces.length && cur.hasText) ctx.blocks.push(cur);
        ctx.cur = { pieces: [], reveal, hasText: false };
    }

    _addText(node, ctx, collapse, reveal) {
        // Text whose way to be shown differs is its own block.
        if (ctx.cur.reveal !== reveal) this._break(ctx, reveal);
        ctx.cur.pieces.push({ node, collapse });
        if (!ctx.cur.hasText && /\S/.test(node.data)) ctx.cur.hasText = true;
    }

    _visit(node, ctx, collapse, reveal) {
        if (node.nodeType === TEXT_NODE) {
            if (node.data) this._addText(node, ctx, collapse, reveal);
            return;
        }
        if (node.nodeType !== ELEMENT_NODE) return;
        const el = node;
        const name = el.localName;
        if (SKIP_TAGS.has(name)) {
            if (REPLACED_TAGS.has(name)) this._break(ctx, reveal);
            return;
        }
        if (name === 'br') {
            this._break(ctx, reveal);
            return;
        }
        const style = ctx.view?.getComputedStyle?.(el);
        const skipped =
            (el.getAttribute('aria-hidden') === 'true' && !this._shown?.(el)) || this._skip?.(el);
        if (skipped) {
            if (style?.display !== 'none') this._break(ctx, reveal);
            return;
        }
        let chain = reveal;
        let display = style?.display || '';
        if (display === 'none') {
            const opener = this._revealerFor(el, ctx.segment);
            if (!opener) return;
            chain = [...reveal, opener];
            display = 'block';
        }
        const visibility = style?.visibility;
        if (visibility === 'hidden' || visibility === 'collapse') return;
        if (style?.contentVisibility === 'hidden') return;
        let keepSpace = !collapse;
        const ws = style?.whiteSpace || '';
        if (ws) keepSpace = /^pre|^break-spaces/.test(ws);
        else if (name === 'pre' || name === 'listing' || name === 'xmp') keepSpace = true;
        const inline = display === 'inline' || display === 'contents' || display === '';
        if (!inline) this._break(ctx, chain);
        if (name === 'details' && !el.open) {
            // The first <summary> shows; the rest opens with the details.
            const hidden = [...chain, { el, open: openDetails }];
            let summary = false;
            for (const child of el.childNodes) {
                if (!summary && child.nodeType === ELEMENT_NODE && child.localName === 'summary') {
                    summary = true;
                    this._visit(child, ctx, !keepSpace, chain);
                    this._break(ctx, chain);
                } else {
                    this._visit(child, ctx, !keepSpace, hidden);
                }
            }
        } else {
            for (const child of el.childNodes) this._visit(child, ctx, !keepSpace, chain);
        }
        if (!inline) this._break(ctx, reveal);
    }

    /** The collapsible that shows the hidden `el`, as `{ el, open }`, or null. */
    _revealerFor(el, segment) {
        for (const r of this._revealers) {
            if (!el.matches?.(r.part)) continue;
            const container = el.closest?.(r.container);
            if (container && (container === segment || segment.contains(container))) {
                return { el: container, open: r.open };
            }
        }
        return null;
    }
}

const NO_REVEAL = Object.freeze([]);

function openDetails(el) {
    el.open = true;
}

// ── Matching ───────────────────────────────────────────────────────────

/** Index of the last entry of sorted `starts` that is <= `k`. */
function pieceAt(starts, k) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= k) lo = mid;
        else hi = mid - 1;
    }
    return lo;
}

/**
 * The matches of `needle` (already folded with foldText) in `blocks`, in
 * document order, at most `limit` (`capped` when there were more). A
 * match: `{ block, startPiece, startNode, startOffset, endPiece, endNode,
 * endOffset }` — offsets into the original text nodes.
 */
export function findMatches(blocks, needle, { matchCase = false, limit = COLLECT_LIMIT } = {}) {
    const matches = [];
    if (!needle) return { matches, capped: false };
    for (const block of blocks) {
        const f = foldBlock(block, matchCase);
        let from = 0;
        let lastPiece = -1;
        let lastOffset = 0;
        for (;;) {
            const s = f.text.indexOf(needle, from);
            if (s < 0) break;
            const e = s + needle.length;
            const sp = pieceAt(f.starts, s);
            const ep = pieceAt(f.starts, e - 1);
            const sl = s - f.starts[sp];
            const el = e - 1 - f.starts[ep];
            const startOffset = f.src[sp] ? f.src[sp][sl] : sl;
            const endOffset = f.srcEnd[ep] ? f.srcEnd[ep][el] : el + 1;
            // A match inside one expanded character ("s" in "ß") maps to
            // the same original text as the one before it: count it once.
            if (sp < lastPiece || (sp === lastPiece && startOffset < lastOffset)) {
                from = s + 1;
                continue;
            }
            if (matches.length >= limit) return { matches, capped: true };
            matches.push({
                block,
                startPiece: sp,
                startNode: block.pieces[sp].node,
                startOffset,
                endPiece: ep,
                endNode: block.pieces[ep].node,
                endOffset,
            });
            lastPiece = ep;
            lastOffset = endOffset;
            from = e;
        }
    }
    return { matches, capped: false };
}

/**
 * Compare two text positions `{ node, offset }` in document order:
 * negative when `a` comes first, 0 when equal. NaN when they can't be
 * compared (one is no longer in the same tree).
 */
export function comparePositions(a, b) {
    if (a.node === b.node) return a.offset - b.offset;
    const rel = a.node.compareDocumentPosition(b.node);
    if (rel & 1) return Number.NaN; // DOCUMENT_POSITION_DISCONNECTED
    if (rel & 4) return -1; // b follows a
    if (rel & 2) return 1; // b precedes a
    return Number.NaN;
}

/** Where `match` starts, as a position for comparePositions. */
export function matchStart(match) {
    return { node: match.startNode, offset: match.startOffset };
}

/**
 * Index of the first match that starts at or after `pos` (matches.length
 * when none does); -1 when `pos` can't be compared with them.
 */
export function firstMatchFrom(matches, pos) {
    let lo = 0;
    let hi = matches.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const c = comparePositions(matchStart(matches[mid]), pos);
        if (Number.isNaN(c)) return -1;
        if (c < 0) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * The containers to open, outermost first, for `match` to be shown (a
 * closed <details>, a collapsed section), as `{ el, open }`.
 */
export function revealersOf(match) {
    return match?.block?.reveal || NO_REVEAL;
}

/** A live Range over `match`, or null when its nodes changed under it. */
export function rangeOf(match, doc = match.startNode.ownerDocument) {
    try {
        const r = doc.createRange();
        r.setStart(match.startNode, match.startOffset);
        r.setEnd(match.endNode, match.endOffset);
        return r;
    } catch {
        return null;
    }
}
