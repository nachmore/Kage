/**
 * What the chat window's find bar (find-bar.js) knows about the chat:
 * which parts of the transcript are searched, the text of its unrendered
 * head, its keys, and scrolling a match into view.
 */

import { renderSourceChipsHtml, renderToolChipsHtml } from '../../shared/streaming-utils.js';
import { foldText, rangeOf, revealersOf } from '../../shared/find-in-page.js';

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
    // Screen-reader twins of what is on screen (clipped to 1px).
    '.tool-sr-only',
    // A terminal redraws its rows all the time and reads out on its own.
    '.xterm',
    '[data-find-skip]',
].join(', ');

/** Text that is on screen but aria-hidden (its screen-reader twin isn't searched). */
export const CHAT_FIND_SHOWN = ['.tool-call-meta > [aria-hidden="true"]', '.shell-cmd-code'].join(
    ', '
);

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

/** Markdown punctuation, for the plain-text reading of unrendered messages. */
function plainMarkdown(text) {
    return text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_~`#>|]+/g, '');
}

/**
 * The text an unrendered item's tool and source chips will show: the chip
 * row's HTML read in an inert <template> (nothing loads), plus the titles
 * of the commands and tool calls listed under it.
 */
function chipText(tools, doc) {
    const usages = Array.isArray(tools?.toolUsages) ? tools.toolUsages : [];
    const sources = Array.isArray(tools?.toolSources) ? tools.toolSources : [];
    if (!usages.length && !sources.length) return '';
    const parts = [];
    try {
        const tpl = doc.createElement('template');
        tpl.innerHTML =
            renderToolChipsHtml(usages.filter((u) => u?.title && !u.shell && !u.call)) +
            renderSourceChipsHtml(sources);
        parts.push(tpl.content.textContent);
    } catch (e) {
        console.warn('[find] reading tool chips failed:', e);
    }
    for (const u of usages) {
        if (typeof u?.title === 'string') parts.push(u.title);
        for (const sub of [u?.shell, u?.call]) {
            if (!sub || typeof sub !== 'object') continue;
            for (const v of Object.values(sub)) if (typeof v === 'string') parts.push(v);
        }
    }
    return parts.join('\n');
}

/**
 * The unrendered head's text, folded for `matchCase`: each item's text as
 * written (code keeps its spaces) and as prose renders, and its chips.
 */
export function foldEarlierItems(items, matchCase, doc = document) {
    const texts = [];
    for (const item of items) {
        const text = typeof item?.text === 'string' ? item.text : '';
        if (text) {
            texts.push(foldText(text, { matchCase }));
            texts.push(foldText(plainMarkdown(text), { matchCase, collapse: true }));
        }
        const chips = chipText(item?.tools, doc);
        if (chips) texts.push(foldText(chips, { matchCase, collapse: true }));
    }
    return texts;
}

/** The letter a key event is for, on any keyboard layout. */
export function letterOf(e) {
    const key = (e.key || '').toLowerCase();
    if (/^[a-z]$/.test(key)) return key;
    // A Latin letter of its own (ü, ç): that letter, not the key's place.
    if (key.length === 1 && /\p{Script=Latin}/u.test(key)) return key;
    // A non-Latin layout (Cyrillic, Hebrew, …): the key's position.
    if (typeof e.code === 'string' && /^Key[A-Z]$/.test(e.code))
        return e.code.slice(3).toLowerCase();
    return key;
}

/**
 * A one-line selection (at most `max` long) in `root`: `{ text, start }`,
 * `start` a text position where it begins; else null.
 */
export function selectionIn(root, doc, max) {
    const sel = doc.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return null;
    const text = sel.toString().trim();
    if (!text || text.length > max || /[\r\n]/.test(text)) return null;
    let node = range.startContainer;
    let offset = range.startOffset;
    // In an element: the child it starts at.
    if (node.nodeType !== 3 && node.childNodes[offset]) {
        node = node.childNodes[offset];
        offset = 0;
    }
    return { text, start: { node, offset } };
}

/** The child of `root` holding `node` (its message), else null. */
export function messageOf(node, root) {
    let n = node;
    while (n && n.parentNode !== root) n = n.parentNode;
    return n || null;
}

export function isTextField(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const name = el.localName;
    if (name === 'textarea') return true;
    if (name !== 'input') return false;
    return !/^(button|checkbox|radio|range|color|file|submit|reset|image)$/i.test(el.type || '');
}

/** Scroll `el` to `value` on `axis` ('scrollTop' / 'scrollLeft') at once, even under smooth CSS scrolling. */
export function scrollAtOnce(el, axis, value) {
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

const hasBox = (r) => !!r && (r.width > 0 || r.height > 0);

/**
 * Where `match` is on screen, for comparing with the view: its own rect,
 * or, when it has none (it is in a collapsed section), the rect of what
 * shows in its place (the section, or the nearest ancestor with a box).
 * Null without layout.
 */
export function visibleRectOf(match, root, doc) {
    const range = rangeOf(match, doc);
    if (typeof range?.getBoundingClientRect !== 'function') return null;
    const rect = range.getBoundingClientRect();
    if (hasBox(rect)) return rect;
    const outer = revealersOf(match)[0]?.el?.getBoundingClientRect?.();
    if (hasBox(outer)) return outer;
    for (let el = match.startNode.parentElement; el && el !== root; el = el.parentElement) {
        const box = el.getBoundingClientRect();
        if (hasBox(box)) return box;
    }
    return rect;
}

/**
 * Scroll match `i` (painted by `highlighter`) into view: inside any
 * scrolling box around it (a wide code block, a long steering section),
 * then `root`, which centres it unless it is in view already (below
 * `bar`). Returns whether it could be located.
 */
export function scrollMatchIntoView({ root, bar, highlighter, i, doc }) {
    let rect = highlighter.rectOf(i);
    if (!hasBox(rect)) return false;
    const view = doc.defaultView;
    const margin = 8;
    for (let el = highlighter.elementOf(i); el && el !== root; el = el.parentElement) {
        if (!root.contains(el)) return false;
        const box = el.getBoundingClientRect();
        if (scrollsOn(el, 'x', view)) {
            if (rect.left < box.left) {
                scrollAtOnce(el, 'scrollLeft', el.scrollLeft - (box.left - rect.left) - margin);
            } else if (rect.right > box.right) {
                scrollAtOnce(el, 'scrollLeft', el.scrollLeft + (rect.right - box.right) + margin);
            }
        }
        if (scrollsOn(el, 'y', view)) {
            if (rect.top < box.top) {
                scrollAtOnce(el, 'scrollTop', el.scrollTop - (box.top - rect.top) - margin);
            } else if (rect.bottom > box.bottom) {
                scrollAtOnce(el, 'scrollTop', el.scrollTop + (rect.bottom - box.bottom) + margin);
            }
        }
        rect = highlighter.rectOf(i) || rect;
    }
    const area = root.getBoundingClientRect();
    const barBottom = bar.hidden ? area.top : bar.getBoundingClientRect().bottom;
    const top = Math.max(area.top, barBottom) + margin;
    const bottom = area.bottom - margin;
    if (rect.top < top || rect.bottom > bottom) {
        const target =
            root.scrollTop + (rect.top - area.top) - (root.clientHeight - rect.height) / 2;
        scrollAtOnce(root, 'scrollTop', Math.max(0, target));
    } else {
        // Still in view: settle any smooth scroll already under way, so
        // it can't carry the match off screen afterwards.
        scrollAtOnce(root, 'scrollTop', root.scrollTop);
    }
    return true;
}
