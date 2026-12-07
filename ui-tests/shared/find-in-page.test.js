/**
 * The find-in-page engine (shared/find-in-page.js) behind the chat
 * window's find bar:
 *
 *   - matches span adjacent inline text nodes (Prism tokens, <strong>,
 *     links) but never two blocks (paragraphs, list items, messages, <br>);
 *   - case folding maps every match back to the right text node offsets,
 *     also where folding changes the length (ß → ss, İ → i);
 *   - hidden text (display: none, [hidden], aria-hidden, <script>, SVG,
 *     caller chrome) isn't searched, but text in a closed <details> or a
 *     collapsed section the caller names is, with what to open;
 *   - both highlighters: the CSS Custom Highlight API (stubbed here: jsdom
 *     has none) and <mark> elements, which leave the page exactly as it
 *     was (same text nodes, same data) when cleared.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
    CssHighlighter,
    MATCH_LIMIT,
    MarkHighlighter,
    createHighlighter,
    paintWindow,
} from '../../ui/js/shared/find-highlight.js';
import {
    COLLECT_LIMIT,
    FindTextIndex,
    findMatches,
    firstMatchFrom,
    foldText,
    matchStart,
    rangeOf,
    revealersOf,
} from '../../ui/js/shared/find-in-page.js';

afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    delete window.CSS;
    delete window.Highlight;
});

/** A root holding `html`, with `css` in the page. */
function page(html, css = '') {
    if (css) {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
    }
    const root = document.createElement('div');
    root.id = 'root';
    root.innerHTML = html;
    document.body.appendChild(root);
    return root;
}

function search(root, query, { matchCase = false, limit, skip, revealers } = {}) {
    const index = new FindTextIndex(root, { skip, revealers });
    const needle = foldText(query, { matchCase });
    return { index, ...findMatches(index.blocks(), needle, { matchCase, limit }) };
}

/** The text each match covers, read back from the DOM. */
const texts = (matches) => matches.map((m) => rangeOf(m).toString());

describe('matching across nodes and blocks', () => {
    it('matches across adjacent inline nodes', () => {
        const root = page(
            '<p>say <strong>hel</strong><a href="#">lo wo</a>rld</p>' +
                '<pre><code><span class="token keyword">const</span> <span class="token">answer</span> = 42;</code></pre>'
        );
        expect(texts(search(root, 'hello world').matches)).toEqual(['hello world']);
        expect(texts(search(root, 'const answer =').matches)).toEqual(['const answer =']);
        const [m] = search(root, 'lo wo').matches;
        expect(m.startNode).toBe(m.endNode);
        const [cross] = search(root, 'hello').matches;
        expect(cross.startNode.data).toBe('hel');
        expect(cross.endNode.data).toBe('lo wo');
        expect(cross.endOffset).toBe(2);
    });

    it('never matches across two blocks', () => {
        const root = page(
            '<p>foo</p><p>bar</p>' +
                '<ul><li>alpha</li><li>beta</li></ul>' +
                '<div>one<div>two</div></div>' +
                '<p>left<br>right</p>' +
                '<div class="message">end</div><div class="message">start</div>'
        );
        for (const q of ['foobar', 'foo bar', 'alphabeta', 'onetwo', 'leftright', 'endstart']) {
            expect(search(root, q).matches).toHaveLength(0);
        }
        expect(texts(search(root, 'beta').matches)).toEqual(['beta']);
    });

    it('collapses white space as it renders, except where it is kept', () => {
        const root = page('<p>foo\n   bar</p><pre>baz   qux</pre><p>a b</p>');
        expect(texts(search(root, 'foo bar').matches)).toEqual(['foo\n   bar']);
        expect(search(root, 'baz qux').matches).toHaveLength(0);
        expect(texts(search(root, 'baz   qux').matches)).toEqual(['baz   qux']);
        // A no-break space matches a space.
        expect(texts(search(root, 'a b').matches)).toEqual(['a b']);
    });

    it('finds every occurrence, in document order, without overlaps', () => {
        const root = page('<p>aaaa</p><p>xa</p>');
        const { matches } = search(root, 'aa');
        expect(matches).toHaveLength(2);
        expect(matches.map((m) => m.startOffset)).toEqual([0, 2]);
        expect(search(root, 'a').matches).toHaveLength(5);
    });

    it('stops at the limit and says so', () => {
        const root = page(`<p>${'ab '.repeat(30)}</p>`);
        const { matches, capped } = search(root, 'ab', { limit: 10 });
        expect(matches).toHaveLength(10);
        expect(capped).toBe(true);
        expect(search(root, 'ab').capped).toBe(false);
        expect(COLLECT_LIMIT).toBeGreaterThan(MATCH_LIMIT);
    });

    it('never joins the text on both sides of a skipped element that takes room', () => {
        const root = page(
            '<p>Open <img alt=""> Safari</p><p>foo<svg><text>bar</text></svg>baz</p>' +
                '<p>see <span aria-hidden="true">x²</span> here</p>' +
                '<p>left<span class="chrome">mid</span>right</p>' +
                '<p>in<script>x</script>line</p>'
        );
        const skip = (el) => el.classList.contains('chrome');
        expect(search(root, 'open safari').matches).toHaveLength(0);
        expect(search(root, 'foobaz').matches).toHaveLength(0);
        expect(search(root, 'see here').matches).toHaveLength(0);
        expect(search(root, 'leftright', { skip }).matches).toHaveLength(0);
        // Not rendered at all: no gap.
        expect(search(root, 'inline').matches).toHaveLength(1);
    });
});

describe('paint window', () => {
    it('is everything under the limit, else the limit around the current match', () => {
        expect(paintWindow(5, 2, 10)).toEqual([0, 5]);
        expect(paintWindow(100, 0, 10)).toEqual([0, 10]);
        expect(paintWindow(100, 50, 10)).toEqual([45, 55]);
        expect(paintWindow(100, 99, 10)).toEqual([90, 100]);
        expect(paintWindow(100, -1, 10)).toEqual([0, 10]);
    });

    it('both highlighters paint another window when the current match leaves it', () => {
        const root = page(`<p>${'ab '.repeat(20)}</p>`);
        const before = root.innerHTML;
        const { matches } = search(root, 'ab');
        const marks = new MarkHighlighter(document);
        marks.paint(matches, 0, 4);
        expect(root.querySelectorAll('mark')).toHaveLength(4);
        marks.setCurrent(19);
        expect(root.querySelectorAll('mark')).toHaveLength(4);
        expect(marks.elementOf(19).classList.contains('kage-find-current')).toBe(true);
        marks.clear();
        expect(root.innerHTML).toBe(before);
        expect(root.querySelector('p').childNodes).toHaveLength(1);

        const registry = new Map();
        window.CSS = { highlights: registry };
        window.Highlight = class {
            constructor(...ranges) {
                this.ranges = new Set(ranges);
            }
            add(r) {
                this.ranges.add(r);
            }
        };
        const css = new CssHighlighter(document);
        css.paint(matches, 0, 4);
        expect(registry.get('kage-find').ranges.size).toBe(4);
        const first = registry.get('kage-find');
        css.setCurrent(2);
        expect(registry.get('kage-find')).toBe(first);
        css.setCurrent(19);
        expect(registry.get('kage-find')).not.toBe(first);
        expect([...registry.get('kage-find').ranges].map((r) => r.startOffset)).toContain(57);
    });
});

describe('case folding', () => {
    it('is case-insensitive unless matching case', () => {
        const root = page('<p>Hello HELLO hello</p>');
        expect(search(root, 'hello').matches).toHaveLength(3);
        expect(search(root, 'HeLLo').matches).toHaveLength(3);
        expect(texts(search(root, 'HELLO', { matchCase: true }).matches)).toEqual(['HELLO']);
    });

    it('maps offsets back where folding makes the text longer (ß → ss)', () => {
        const root = page('<p>Die Straße und mehr</p>');
        // "ss" in the folded text is the one character ß.
        expect(texts(search(root, 'strasse').matches)).toEqual(['Straße']);
        expect(texts(search(root, 'STRASSE').matches)).toEqual(['Straße']);
        // After the expansion the offsets still land on the right text.
        expect(texts(search(root, 'und').matches)).toEqual(['und']);
        const [und] = search(root, 'und').matches;
        expect(und.startOffset).toBe('Die Straße '.length);
        // Half of an expansion is the whole character, counted once.
        expect(texts(search(root, 's').matches)).toEqual(['S', 'ß']);
        // Matching case: ß is only ß.
        expect(search(root, 'strasse', { matchCase: true }).matches).toHaveLength(0);
    });

    it('folds İ to i, with the offsets after it right', () => {
        const root = page('<p>xİstanbul and İzmir</p>');
        expect(texts(search(root, 'istanbul').matches)).toEqual(['İstanbul']);
        expect(texts(search(root, 'İSTANBUL').matches)).toEqual(['İstanbul']);
        const [stan] = search(root, 'stan').matches;
        expect(stan.startOffset).toBe(2);
        expect(stan.endOffset).toBe(6);
        expect(texts(search(root, 'zmir').matches)).toEqual(['zmir']);
    });

    it('folds final sigma and other expansions (ﬁ → fi)', () => {
        const root = page('<p>ΟΔΟΣ οδος</p><p>ﬁle</p>');
        expect(search(root, 'οδοσ').matches).toHaveLength(2);
        expect(texts(search(root, 'file').matches)).toEqual(['ﬁle']);
    });

    it('maps offsets across nodes after an expansion in an earlier node', () => {
        const root = page('<p>Maß<b>stab</b> ok</p>');
        const [m] = search(root, 'massstab').matches;
        expect(rangeOf(m).toString()).toBe('Maßstab');
        expect(m.startOffset).toBe(0);
        expect(m.endNode.data).toBe('stab');
        expect(m.endOffset).toBe(4);
    });

    it('folds the query the way it folds the page', () => {
        expect(foldText('  Foo   BAR ')).toBe('  foo   bar ');
        expect(foldText('  Foo \n BAR ', { collapse: true })).toBe(' foo bar ');
        expect(foldText('Foo', { matchCase: true })).toBe('Foo');
        expect(foldText('')).toBe('');
    });
});

describe('what is searched', () => {
    it('skips hidden and decorative text', () => {
        const root = page(
            '<p>visible</p>' +
                '<p class="gone">secret one</p>' +
                '<p hidden>secret two</p>' +
                '<p aria-hidden="true">secret three</p>' +
                '<p style="display:none">secret four</p>' +
                '<p style="visibility:hidden">secret five</p>' +
                '<script>var secret = 6;</script><style>.secret{}</style>' +
                '<svg><text>secret svg</text></svg>' +
                '<p>in<span class="gone">secret</span>line</p>' +
                '<div class="chrome">secret chrome</div>' +
                '<textarea>secret field</textarea>',
            '.gone { display: none; }'
        );
        const skip = (el) => el.matches('.chrome');
        expect(search(root, 'secret', { skip }).matches).toHaveLength(0);
        // Hidden inline text drops out of its line, as it renders: the
        // match runs from "in" to "line" (only those pieces are painted).
        const inline = search(root, 'inline', { skip }).matches;
        expect(inline).toHaveLength(1);
        expect([inline[0].startNode.data, inline[0].endNode.data]).toEqual(['in', 'line']);
        expect(search(root, 'visible', { skip }).matches).toHaveLength(1);
    });

    it('counts a closed <details> body, with the details to open', () => {
        const root = page(
            '<details><summary>Tool output</summary><pre>needle in a closed box</pre></details>' +
                '<details open><summary>Open</summary><p>needle in an open box</p></details>'
        );
        const { matches } = search(root, 'needle');
        expect(matches).toHaveLength(2);
        const closed = root.querySelector('details:not([open])');
        expect(revealersOf(matches[0]).map((r) => r.el)).toEqual([closed]);
        expect(revealersOf(matches[1])).toEqual([]);
        // The summary itself shows without opening anything.
        expect(revealersOf(search(root, 'tool output').matches[0])).toEqual([]);
        revealersOf(matches[0])[0].open(closed);
        expect(closed.open).toBe(true);
    });

    it('counts a collapsed section the caller names, and opens it', () => {
        const root = page(
            '<div class="steering-message collapsed"><div class="steering-header">Context</div>' +
                '<div class="steering-body"><div class="steering-content">hidden context</div>' +
                '<div class="diagram-source">graph never</div></div></div>',
            '.steering-message.collapsed .steering-body { display: none; } .diagram-source { display: none; }'
        );
        const revealers = [
            {
                part: '.steering-body',
                container: '.steering-message.collapsed',
                open: (el) => el.classList.remove('collapsed'),
            },
        ];
        expect(search(root, 'hidden context').matches).toHaveLength(0);
        const [m] = search(root, 'hidden context', { revealers }).matches;
        const [opener] = revealersOf(m);
        expect(opener.el).toBe(root.firstChild);
        // Hidden on its own account: still not searched.
        expect(search(root, 'graph', { revealers }).matches).toHaveLength(0);
        opener.open(opener.el);
        expect(root.firstChild.classList.contains('collapsed')).toBe(false);
    });
});

describe('FindTextIndex caching', () => {
    it('reuses a segment until a mutation in it', async () => {
        const root = page('<div class="message"><p>first</p></div><div class="message"><p>second</p></div>');
        const index = new FindTextIndex(root);
        const observer = new MutationObserver(() => {});
        observer.observe(root, { childList: true, subtree: true, characterData: true });
        const before = index.blocks();
        expect(index.blocks()[0]).toBe(before[0]);
        root.children[1].querySelector('p').textContent = 'changed';
        expect(index.handleMutations(observer.takeRecords())).toBe(true);
        const after = index.blocks();
        expect(after[0]).toBe(before[0]);
        expect(after[1]).not.toBe(before[1]);
        expect(findMatches(after, 'changed').matches).toHaveLength(1);
        // A new child of the root is collected; a removed one drops out.
        root.firstElementChild.remove();
        root.insertAdjacentHTML('beforeend', '<div class="message"><p>third</p></div>');
        index.handleMutations(observer.takeRecords());
        expect(findMatches(index.blocks(), 'first').matches).toHaveLength(0);
        expect(findMatches(index.blocks(), 'third').matches).toHaveLength(1);
        observer.disconnect();
    });
});

describe('positions', () => {
    it('finds the first match at or after a position', () => {
        const root = page('<p>a x</p><p>b x</p><p>c x</p>');
        const { matches } = search(root, 'x');
        expect(firstMatchFrom(matches, matchStart(matches[1]))).toBe(1);
        const b = root.children[1].firstChild;
        expect(firstMatchFrom(matches, { node: b, offset: 0 })).toBe(1);
        expect(firstMatchFrom(matches, { node: root.children[2].firstChild, offset: 3 })).toBe(3);
        const detached = document.createTextNode('gone');
        expect(firstMatchFrom(matches, { node: detached, offset: 0 })).toBe(-1);
    });
});

describe('MarkHighlighter (no Highlight API)', () => {
    const html =
        '<div class="message"><p>The <strong>quick</strong> brown fox; quick quick.</p>' +
        '<pre><code><span class="token">qu</span>ick()</code></pre></div>';

    it('is what createHighlighter picks without CSS.highlights', () => {
        expect(createHighlighter(document)).toBeInstanceOf(MarkHighlighter);
    });

    it('wraps every match, marks the current one, and restores the page exactly', () => {
        const root = page(html);
        const before = root.innerHTML;
        const nodes = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) nodes.push([walker.currentNode, walker.currentNode.data]);
        const { matches } = search(root, 'quick');
        expect(matches).toHaveLength(4);
        const hl = new MarkHighlighter(document);
        hl.paint(matches, 1);
        const marks = root.querySelectorAll('mark.kage-find-mark');
        // The match spanning two Prism tokens is two marks.
        expect(marks).toHaveLength(5);
        expect(root.querySelectorAll('mark.kage-find-current')).toHaveLength(1);
        expect(hl.elementOf(1).textContent).toBe('quick');
        // The text itself (copy, speak, export read it) is unchanged.
        expect(root.textContent).toBe(page(html).textContent);
        document.body.lastChild.remove();
        hl.setCurrent(3);
        expect([...root.querySelectorAll('mark.kage-find-current')].map((m) => m.textContent)).toEqual([
            'qu',
            'ick',
        ]);
        hl.clear();
        expect(root.innerHTML).toBe(before);
        // The same text nodes, with the same data: nothing holding one (the
        // index, a renderer) sees a difference.
        const after = [];
        const walker2 = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker2.nextNode()) after.push([walker2.currentNode, walker2.currentNode.data]);
        expect(after).toEqual(nodes);
        expect(findMatches(new FindTextIndex(root).blocks(), 'quick').matches).toHaveLength(4);
    });

    it('wraps several matches in one text node in any order of offsets', () => {
        const root = page('<p>xAxAx</p>');
        const text = root.querySelector('p').firstChild;
        const { matches } = search(root, 'a');
        const hl = new MarkHighlighter(document);
        hl.paint(matches, 0);
        expect(root.querySelector('p').innerHTML).toBe(
            'x<mark class="kage-find-mark kage-find-current">A</mark>x<mark class="kage-find-mark">A</mark>x'
        );
        hl.clear();
        expect(root.querySelector('p').childNodes).toHaveLength(1);
        expect(root.querySelector('p').firstChild).toBe(text);
        expect(text.data).toBe('xAxAx');
    });

    it('sweeps marks something re-created from serialised HTML', () => {
        const root = page('<p>one two</p>');
        const hl = new MarkHighlighter(document);
        hl.paint(search(root, 'two').matches, 0);
        const p = root.querySelector('p');
        p.innerHTML = p.innerHTML; // an innerHTML round trip (app icons, formatters)
        hl.clear();
        expect(p.querySelector('mark')).not.toBeNull();
        hl.sweep(root);
        expect(p.querySelector('mark')).toBeNull();
        expect(p.innerHTML).toBe('one two');
        expect(p.childNodes).toHaveLength(1);
    });

    it('survives its marks being removed with the content around them', () => {
        const root = page('<div class="message"><p>stream stream</p></div>');
        const hl = new MarkHighlighter(document);
        hl.paint(search(root, 'stream').matches, 0);
        root.firstChild.innerHTML = '<p>re-rendered stream</p>';
        expect(() => hl.clear()).not.toThrow();
        expect(root.innerHTML).toBe('<div class="message"><p>re-rendered stream</p></div>');
    });
});

describe('CssHighlighter (Highlight API)', () => {
    class FakeHighlight {
        constructor(...ranges) {
            this.ranges = new Set(ranges);
            this.priority = 0;
        }
        add(r) {
            this.ranges.add(r);
        }
    }

    function stubHighlights() {
        const registry = new Map();
        window.CSS = { highlights: registry };
        window.Highlight = FakeHighlight;
        return registry;
    }

    it('is what createHighlighter picks with CSS.highlights, and never touches the DOM', () => {
        const registry = stubHighlights();
        const root = page('<p>alpha <em>beta</em> alpha</p>');
        const before = root.innerHTML;
        const hl = createHighlighter(document);
        expect(hl).toBeInstanceOf(CssHighlighter);
        expect(hl.mutatesDom).toBe(false);
        const { matches } = search(root, 'alpha');
        hl.paint(matches, 1);
        expect(root.innerHTML).toBe(before);
        const all = registry.get('kage-find');
        const current = registry.get('kage-find-current');
        expect(all.ranges.size).toBe(2);
        expect(current.ranges.size).toBe(1);
        expect(current.priority).toBeGreaterThan(all.priority);
        const [r] = [...current.ranges];
        // StaticRange where the engine has it (jsdom does).
        expect(r.startContainer).toBe(matches[1].startNode);
        expect(r.startOffset).toBe(matches[1].startOffset);
        hl.setCurrent(0);
        expect([...registry.get('kage-find-current').ranges][0].startOffset).toBe(0);
        expect(hl.elementOf(0)).toBe(root.querySelector('p'));
        hl.clear();
        expect(registry.has('kage-find')).toBe(false);
        expect(registry.has('kage-find-current')).toBe(false);
    });

    it('falls back to live ranges where a Highlight takes no StaticRange', () => {
        const registry = stubHighlights();
        window.Highlight = class extends FakeHighlight {
            constructor(...ranges) {
                if (ranges.some((r) => r instanceof StaticRange)) throw new TypeError('no');
                super(...ranges);
            }
            add(r) {
                if (r instanceof StaticRange) throw new TypeError('no');
                super.add(r);
            }
        };
        const root = page('<p>gamma</p>');
        const hl = createHighlighter(document);
        hl.paint(search(root, 'gamma').matches, 0);
        const [r] = [...registry.get('kage-find').ranges];
        expect(r).toBeInstanceOf(Range);
    });
});
