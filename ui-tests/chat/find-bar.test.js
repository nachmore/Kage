/**
 * Find in chat (chat/app/find-bar.js), on the real chat window markup
 * (ui/index.html):
 *
 *   - F1: opening — the header button, Ctrl+F (Windows / Linux), ⌘F (Mac)
 *     from any field; again while open goes back to the field; a one-line
 *     selection in the transcript becomes the query.
 *   - F2: searching and moving — typing searches after a pause; Enter /
 *     Shift+Enter / F3 / Ctrl+G move with wrap-around; the counter; match
 *     case; Enter never reaches the chat.
 *   - F3: closing — Escape only from inside the bar; highlights go, the
 *     transcript is as it was, focus goes back.
 *   - F4: the transcript changing under the bar — streamed text, a session
 *     switch, New Chat: searched again, the current match kept, nothing
 *     scrolled; the bar's own marks never trigger a search.
 *   - F5: earlier messages not rendered yet — counted, and reached by
 *     going back from the first match (or past the last).
 *   - F6: collapsed sections open when their match is shown; scrolling.
 *   - F7: the Highlight API path leaves the transcript's DOM alone.
 *   - F8: in the chat window — Escape in the bar doesn't stop a reply,
 *     Escape elsewhere still does; Ctrl+F from the chat input; the
 *     earlier messages of a long session (session-history's load earlier).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { marked } from 'marked';
import * as i18n from '../../ui/js/shared/i18n.js';
import { initEnglish, repoRoot } from '../helpers/sync-i18n.js';

vi.mock('../../ui/js/shared/network.js', async (importOriginal) => ({
    ...(await importOriginal()),
    checkOnError: async () => true,
    checkOnline: async () => true,
}));

const INDEX_HTML = readFileSync(path.join(repoRoot, 'ui/index.html'), 'utf8');

let ChatFindBar;
let ChatApp;
beforeAll(async () => {
    globalThis.marked = marked;
    await initEnglish(i18n);
    ({ ChatFindBar } = await import('../../ui/js/chat/app/find-bar.js'));
    ({ ChatApp } = await import('../../ui/js/chat/app.js'));
});

const cleanups = [];
afterEach(() => {
    while (cleanups.length) cleanups.pop()();
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    document.getSelection()?.removeAllRanges();
    delete window.CSS;
    delete window.Highlight;
    vi.restoreAllMocks();
});

/** The chat window's body, from index.html. */
function loadChatDom() {
    const parsed = new DOMParser().parseFromString(INDEX_HTML, 'text/html');
    document.body.innerHTML = parsed.body.innerHTML;
    for (const s of document.body.querySelectorAll('script')) s.remove();
}

const $ = (id) => document.getElementById(id);

/** A find bar on the chat markup. */
function makeBar({ mac = false, host = {}, limit, collectLimit } = {}) {
    loadChatDom();
    const fb = new ChatFindBar({
        root: $('messagesArea'),
        bar: $('chatFindBar'),
        input: $('chatFindInput'),
        count: $('chatFindCount'),
        earlierBtn: $('chatFindEarlier'),
        prevBtn: $('chatFindPrev'),
        nextBtn: $('chatFindNext'),
        caseBtn: $('chatFindCase'),
        closeBtn: $('chatFindClose'),
        toggleBtn: $('chatFindBtn'),
        host: { focusFallback: () => $('chatInput'), ...host },
        mac,
        limit,
        collectLimit,
    });
    fb.install();
    cleanups.push(() => fb.destroy());
    $('messagesArea').innerHTML = '';
    return fb;
}

/** A transcript message, with the chrome a real one has. */
function addMessage(html, role = 'assistant') {
    const el = document.createElement('div');
    el.className = `message ${role}`;
    el.innerHTML =
        `<div class="message-avatar">ON</div><div class="message-bubble">` +
        `<div class="message-content">${html}</div>` +
        `<div class="message-actions"><button class="msg-action-btn">Copy</button>` +
        `<span class="msg-timestamp">10:42 apple</span></div></div>`;
    $('messagesArea').appendChild(el);
    return el;
}

function press(target, init) {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
}

const flushMicrotasks = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** Type `text` into the find field and let the search run. */
function type(text) {
    const input = $('chatFindInput');
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    vi.advanceTimersByTime(150);
}

/** Let mutation records arrive and the live re-run fire. */
async function settle() {
    await flushMicrotasks();
    vi.advanceTimersByTime(300);
    await flushMicrotasks();
}

const counter = () => $('chatFindCount').querySelector('.chat-find-count-text').textContent;
const currentText = () =>
    [...document.querySelectorAll('#messagesArea mark.kage-find-current')]
        .map((m) => m.textContent)
        .join('');

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

describe('F1: opening', () => {
    it('the header button toggles the bar', () => {
        const fb = makeBar();
        const btn = $('chatFindBtn');
        expect($('chatFindBar').hidden).toBe(true);
        btn.click();
        expect(fb.isOpen).toBe(true);
        expect($('chatFindBar').hidden).toBe(false);
        expect(btn.getAttribute('aria-expanded')).toBe('true');
        expect(document.activeElement).toBe($('chatFindInput'));
        btn.click();
        expect(fb.isOpen).toBe(false);
        expect($('chatFindBar').hidden).toBe(true);
        expect(btn.getAttribute('aria-expanded')).toBe('false');
    });

    it('labels show the platform keys', () => {
        makeBar({ mac: false });
        expect($('chatFindBtn').title).toBe('Find in chat (Ctrl+F)');
        expect($('chatFindNext').getAttribute('aria-label')).toBe('Next match (Enter)');
        expect($('chatFindPrev').title).toBe('Previous match (Shift+Enter)');
        expect($('chatFindClose').title).toBe('Close (Esc)');
        document.body.innerHTML = '';
        makeBar({ mac: true });
        expect($('chatFindBtn').title).toBe('Find in chat (⌘F)');
        expect($('chatFindBtn').dataset.i18nArgs).toBe('{"shortcut":"⌘F"}');
        expect($('chatFindPrev').title).toBe('Previous match (⇧⏎)');
    });

    it('Ctrl+F on Windows / Linux opens it from any field, and only Ctrl', () => {
        const fb = makeBar({ mac: false });
        for (const id of ['chatInput', 'chatHeaderTitleInput', 'sessionSearch']) {
            $(id).style.display = '';
            $(id).focus();
            expect(press($(id), { key: 'f', code: 'KeyF', metaKey: true }).defaultPrevented).toBe(
                false
            );
            expect(fb.isOpen).toBe(false);
            const e = press($(id), { key: 'f', code: 'KeyF', ctrlKey: true });
            expect(e.defaultPrevented).toBe(true);
            expect(fb.isOpen).toBe(true);
            expect(document.activeElement).toBe($('chatFindInput'));
            fb.close();
        }
        // Nothing focused.
        document.activeElement?.blur();
        expect(press(document.body, { key: 'f', ctrlKey: true }).defaultPrevented).toBe(true);
        expect(fb.isOpen).toBe(true);
    });

    it('⌘F on a Mac opens it from any field; Ctrl+F only outside text fields', () => {
        const fb = makeBar({ mac: true });
        $('chatInput').focus();
        expect(press($('chatInput'), { key: 'f', code: 'KeyF', metaKey: true }).defaultPrevented).toBe(
            true
        );
        expect(fb.isOpen).toBe(true);
        fb.close();
        // Ctrl+F in a text field moves the caret on a Mac: not ours.
        $('chatInput').focus();
        expect(press($('chatInput'), { key: 'f', ctrlKey: true }).defaultPrevented).toBe(false);
        expect(fb.isOpen).toBe(false);
        document.activeElement?.blur();
        expect(press(document.body, { key: 'f', ctrlKey: true }).defaultPrevented).toBe(true);
        expect(fb.isOpen).toBe(true);
    });

    it('F3 opens it too, with the last query; Ctrl+G does nothing while closed', () => {
        const fb = makeBar();
        addMessage('<p>kiwi and kiwi</p>');
        expect(press(document.body, { key: 'g', ctrlKey: true }).defaultPrevented).toBe(false);
        expect(press(document.body, { key: 'F3' }).defaultPrevented).toBe(true);
        expect(fb.isOpen).toBe(true);
        type('kiwi');
        fb.close();
        press(document.body, { key: 'F3' });
        expect(fb.isOpen).toBe(true);
        expect(counter()).toBe('1 of 2');
    });

    it('works on a non-Latin keyboard layout (the key position)', () => {
        const fb = makeBar({ mac: false });
        press(document.body, { key: 'а', code: 'KeyF', ctrlKey: true });
        expect(fb.isOpen).toBe(true);
    });

    it('pressed again while open, goes back to the field with its text selected', () => {
        const fb = makeBar();
        addMessage('<p>alpha beta</p>');
        fb.open();
        type('beta');
        $('chatInput').focus();
        press($('chatInput'), { key: 'f', ctrlKey: true });
        expect(document.activeElement).toBe($('chatFindInput'));
        const input = $('chatFindInput');
        expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);
        expect(fb.isOpen).toBe(true);
    });

    it('a one-line selection in the transcript becomes the query', () => {
        const fb = makeBar();
        const msg = addMessage('<p>the quick brown fox</p><pre>quick again\nand again</pre>');
        const text = msg.querySelector('p').firstChild;
        const range = document.createRange();
        range.setStart(text, 4);
        range.setEnd(text, 9);
        document.getSelection().addRange(range);
        fb.open();
        expect($('chatFindInput').value).toBe('quick');
        expect(counter()).toBe('1 of 2');
        // A multi-line selection doesn't.
        fb.close();
        $('chatFindInput').value = '';
        document.getSelection().removeAllRanges();
        const both = document.createRange();
        both.selectNodeContents(msg.querySelector('pre'));
        document.getSelection().addRange(both);
        fb.open();
        expect($('chatFindInput').value).toBe('');
        // Nor one outside the transcript.
        fb.close();
        document.getSelection().removeAllRanges();
        const outside = document.createRange();
        outside.selectNodeContents($('chatHeaderTitle'));
        document.getSelection().addRange(outside);
        fb.open();
        expect($('chatFindInput').value).toBe('');
    });
});

describe('F2: searching and moving', () => {
    function threeMatches() {
        const fb = makeBar();
        addMessage('<p>Apple pie</p>', 'user');
        addMessage('<p>An <strong>ap</strong>ple a day</p><pre><code>apple()</code></pre>');
        fb.open();
        return fb;
    }

    it('searches after a pause, counts, and skips the chat chrome', () => {
        const fb = threeMatches();
        const input = $('chatFindInput');
        input.value = 'apple';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(fb.state.matches).toHaveLength(0);
        vi.advanceTimersByTime(50);
        expect(fb.state.matches).toHaveLength(0);
        vi.advanceTimersByTime(60);
        // Not the "apple" in the timestamps' chrome.
        expect(fb.state.matches).toHaveLength(3);
        expect(counter()).toBe('1 of 3');
        expect(currentText()).toBe('Apple');
        expect($('chatFindNext').getAttribute('aria-disabled')).toBe('false');
    });

    it('Enter / Shift+Enter / F3 / Ctrl+G move with wrap-around', () => {
        const fb = threeMatches();
        type('apple');
        const input = $('chatFindInput');
        press(input, { key: 'Enter' });
        expect(counter()).toBe('2 of 3');
        expect(currentText()).toBe('apple');
        press(input, { key: 'Enter' });
        expect(counter()).toBe('3 of 3');
        press(input, { key: 'Enter' });
        expect(counter()).toBe('1 of 3');
        press(input, { key: 'Enter', shiftKey: true });
        expect(counter()).toBe('3 of 3');
        // Anywhere while open.
        $('chatInput').focus();
        press($('chatInput'), { key: 'F3' });
        expect(counter()).toBe('1 of 3');
        press($('chatInput'), { key: 'F3', shiftKey: true });
        expect(counter()).toBe('3 of 3');
        press(document.body, { key: 'g', ctrlKey: true });
        expect(counter()).toBe('1 of 3');
        press(document.body, { key: 'G', ctrlKey: true, shiftKey: true });
        expect(counter()).toBe('3 of 3');
        $('chatFindNext').click();
        expect(counter()).toBe('1 of 3');
        $('chatFindPrev').click();
        expect(counter()).toBe('3 of 3');
        expect(fb.state.current).toBe(2);
    });

    it('⌘G / ⌘⇧G on a Mac', () => {
        const fb = makeBar({ mac: true });
        addMessage('<p>one two one</p>');
        fb.open();
        type('one');
        press(document.body, { key: 'g', metaKey: true });
        expect(counter()).toBe('2 of 2');
        press(document.body, { key: 'g', metaKey: true, shiftKey: true });
        expect(counter()).toBe('1 of 2');
    });

    it('Enter right after typing takes the new query first', () => {
        const fb = threeMatches();
        const input = $('chatFindInput');
        input.value = 'apple';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        press(input, { key: 'Enter' });
        expect(fb.state.matches).toHaveLength(3);
        expect(counter()).toBe('2 of 3');
    });

    it('Enter in the field never reaches the chat; an IME Enter does nothing', () => {
        threeMatches();
        type('apple');
        const heard = vi.fn();
        document.addEventListener('keydown', heard);
        cleanups.push(() => document.removeEventListener('keydown', heard));
        const e = press($('chatFindInput'), { key: 'Enter' });
        expect(e.defaultPrevented).toBe(true);
        expect(heard).not.toHaveBeenCalled();
        expect(counter()).toBe('2 of 3');
        press($('chatFindInput'), { key: 'Enter', isComposing: true });
        expect(counter()).toBe('2 of 3');
    });

    it('no match: says so, and the field shows it', () => {
        threeMatches();
        type('banana');
        expect(counter()).toBe('No results');
        expect($('chatFindBar').classList.contains('chat-find-none')).toBe(true);
        expect($('chatFindNext').getAttribute('aria-disabled')).toBe('true');
        press($('chatFindInput'), { key: 'Enter' });
        expect(counter()).toBe('No results');
        type('');
        expect(counter()).toBe('');
        expect($('chatFindCount').classList.contains('chat-find-idle')).toBe(true);
        expect($('chatFindBar').classList.contains('chat-find-none')).toBe(false);
    });

    it('match case', () => {
        const fb = threeMatches();
        type('Apple');
        expect(fb.state.matches).toHaveLength(3);
        $('chatFindCase').click();
        expect($('chatFindCase').getAttribute('aria-pressed')).toBe('true');
        expect(fb.state.matches).toHaveLength(1);
        expect(counter()).toBe('1 of 1');
        $('chatFindCase').click();
        expect(fb.state.matches).toHaveLength(3);
    });

    it('refining the query stays at the current match', () => {
        const fb = makeBar();
        addMessage('<p>cat</p>');
        addMessage('<p>category</p>');
        addMessage('<p>cat again</p>');
        fb.open();
        type('cat');
        press($('chatFindInput'), { key: 'Enter' });
        expect(counter()).toBe('2 of 3');
        type('categ');
        expect(counter()).toBe('1 of 1');
        type('cat');
        // From "categ" at match 2: still there.
        expect(counter()).toBe('2 of 3');
    });

    it('paints at most the limit, around the current match, and counts and reaches them all', () => {
        makeBar({ limit: 3 });
        addMessage('<p>x x x x x</p>');
        $('chatFindBtn').click();
        type('x');
        expect(counter()).toBe('1 of 5');
        expect(document.querySelectorAll('#messagesArea mark')).toHaveLength(3);
        press($('chatFindInput'), { key: 'Enter', shiftKey: true });
        expect(counter()).toBe('5 of 5');
        expect(document.querySelectorAll('#messagesArea mark')).toHaveLength(3);
        expect(currentText()).toBe('x');
        $('chatFindClose').click();
        expect($('messagesArea').querySelector('p').innerHTML).toBe('x x x x x');
    });

    it('collects up to the safety cap and shows it is capped', () => {
        makeBar({ collectLimit: 3 });
        addMessage('<p>x x x x x</p>');
        $('chatFindBtn').click();
        type('x');
        expect(counter()).toBe('1 of 3+');
    });
});

describe('F3: closing', () => {
    it('Escape from inside the bar closes it and gives focus back', () => {
        const fb = makeBar();
        const msg = addMessage('<p>Some <em>needle</em> text, needle.</p>');
        const before = $('messagesArea').innerHTML;
        $('chatInput').focus();
        press($('chatInput'), { key: 'f', ctrlKey: true });
        type('needle');
        expect($('messagesArea').querySelectorAll('mark')).toHaveLength(2);
        const e = press($('chatFindInput'), { key: 'Escape' });
        expect(e.defaultPrevented).toBe(true);
        expect(fb.isOpen).toBe(false);
        expect(document.activeElement).toBe($('chatInput'));
        // Every mark gone, the transcript as it was.
        expect($('messagesArea').innerHTML).toBe(before);
        expect(msg.querySelector('em').firstChild.data).toBe('needle');
        expect(counter()).toBe('');
        // The query stays for next time.
        fb.open();
        expect($('chatFindInput').value).toBe('needle');
        expect(counter()).toBe('1 of 2');
    });

    it('Escape outside the bar leaves it open', () => {
        const fb = makeBar();
        fb.open();
        $('chatInput').focus();
        const e = press($('chatInput'), { key: 'Escape' });
        expect(e.defaultPrevented).toBe(false);
        expect(fb.isOpen).toBe(true);
    });

    it('focus goes to the chat input when what had it is gone', () => {
        const fb = makeBar();
        const title = $('chatHeaderTitleInput');
        title.style.display = '';
        title.focus();
        fb.open();
        title.remove();
        $('chatFindClose').click();
        expect(document.activeElement).toBe($('chatInput'));
    });

    it("doesn't take focus back from where the user moved it", () => {
        const fb = makeBar();
        $('chatInput').focus();
        fb.open();
        $('sessionSearch').focus();
        fb.close();
        expect(document.activeElement).toBe($('sessionSearch'));
    });
});

describe('F4: the transcript changing under the bar', () => {
    it('streamed text is searched again: the current match stays, nothing scrolls', async () => {
        const fb = makeBar();
        addMessage('<p>token one</p>');
        const reply = addMessage('<p>token two</p>');
        fb.open();
        type('token');
        press($('chatFindInput'), { key: 'Enter' });
        expect(counter()).toBe('2 of 2');
        const scrolled = vi.spyOn(fb, '_scrollTo');
        // The reply streams on (markdown re-rendered into the same element).
        reply.querySelector('.message-content').innerHTML = '<p>token two, token three</p>';
        addMessage('<p>token four</p>');
        await settle();
        expect(fb.state.matches).toHaveLength(4);
        // The second match is gone with its node: kept by position.
        expect(counter()).toBe('2 of 4');
        expect(scrolled).not.toHaveBeenCalled();
        // An earlier, untouched match stays exactly.
        press($('chatFindInput'), { key: 'Enter', shiftKey: true });
        expect(counter()).toBe('1 of 4');
        addMessage('<p>token five</p>');
        await settle();
        expect(counter()).toBe('1 of 5');
        expect(scrolled).toHaveBeenCalledTimes(1);
    });

    it('a reply re-rendered in place keeps the index when every match was in it', async () => {
        const fb = makeBar();
        addMessage('<p>what is a kiwi?</p>');
        const reply = addMessage('<p>bird bird bird bird bird</p>');
        fb.open();
        type('bird');
        press($('chatFindInput'), { key: 'Enter' });
        press($('chatFindInput'), { key: 'Enter' });
        expect(counter()).toBe('3 of 5');
        const scrolled = vi.spyOn(fb, '_scrollTo');
        // The final render rebuilds the whole message body: every old node goes.
        reply.querySelector('.message-content').innerHTML = '<p>bird bird <em>bird</em> bird bird</p>';
        await settle();
        expect(counter()).toBe('3 of 5');
        expect(scrolled).not.toHaveBeenCalled();
    });

    it('a session switch or New Chat clears and searches again', async () => {
        const fb = makeBar();
        addMessage('<p>lemon</p>');
        fb.open();
        type('lemon');
        expect(counter()).toBe('1 of 1');
        $('messagesArea').innerHTML =
            '<div class="message-placeholder">Start a conversation with Kage... lemon</div>';
        await settle();
        expect(counter()).toBe('No results');
        addMessage('<p>lemon tart</p>');
        addMessage('<p>lemon curd</p>');
        await settle();
        expect(counter()).toBe('1 of 2');
    });

    it("the bar's own marks never trigger a search", async () => {
        const fb = makeBar();
        addMessage('<p>loop loop loop</p>');
        fb.open();
        const search = vi.spyOn(fb, '_search');
        type('loop');
        expect(search).toHaveBeenCalledTimes(1);
        press($('chatFindInput'), { key: 'Enter' });
        await settle();
        await settle();
        expect(search).toHaveBeenCalledTimes(1);
    });

    it('closed, it watches nothing', async () => {
        const fb = makeBar();
        addMessage('<p>quiet</p>');
        fb.open();
        type('quiet');
        fb.close();
        const search = vi.spyOn(fb, '_search');
        addMessage('<p>quiet again</p>');
        await settle();
        expect(search).not.toHaveBeenCalled();
        expect($('messagesArea').querySelector('mark')).toBeNull();
    });
});

describe('F5: earlier messages not rendered yet', () => {
    function withEarlier(items) {
        const area = () => $('messagesArea');
        let earlier = items;
        const host = {
            earlierItems: () => earlier,
            loadEarlier: vi.fn(() => {
                if (!earlier) return false;
                const holder = document.createDocumentFragment();
                for (const item of earlier) {
                    const el = document.createElement('div');
                    el.className = 'message user';
                    el.innerHTML = `<div class="message-content">${item.text}</div>`;
                    holder.appendChild(el);
                }
                earlier = null;
                area().querySelector('.load-earlier-btn')?.remove();
                area().prepend(holder);
                return true;
            }),
        };
        const fb = makeBar({ host });
        const btn = document.createElement('button');
        btn.className = 'load-earlier-btn';
        btn.textContent = 'Load 3 earlier messages (needle)';
        area().appendChild(btn);
        addMessage('<p>shown needle one</p>');
        addMessage('<p>shown needle two</p>');
        fb.open();
        return { fb, host };
    }

    const EARLIER = [
        { type: 'user', text: 'old needle A' },
        { type: 'assistant', text: 'nothing here' },
        { type: 'assistant', text: '**old** needle B' },
    ];

    it('says the earlier messages match too', () => {
        withEarlier(EARLIER);
        type('needle');
        expect(counter()).toBe('1 of 2');
        expect($('chatFindEarlier').hidden).toBe(false);
        expect($('chatFindCount').textContent).toContain('More in earlier messages');
        type('old needle');
        // Only there (once markdown is read as text): none shown yet.
        expect(counter()).toBe('0 of 0');
        expect($('chatFindEarlier').hidden).toBe(false);
        expect($('chatFindNext').getAttribute('aria-disabled')).toBe('false');
        type('two');
        expect($('chatFindEarlier').hidden).toBe(true);
    });

    it('going back from the first match renders them and lands just before it', () => {
        const { fb, host } = withEarlier(EARLIER);
        type('needle');
        expect(counter()).toBe('1 of 2');
        press($('chatFindInput'), { key: 'Enter', shiftKey: true });
        expect(host.loadEarlier).toHaveBeenCalledTimes(1);
        expect(fb.state.matches).toHaveLength(4);
        expect(counter()).toBe('2 of 4');
        expect(currentText()).toBe('needle');
        const messageOf = (m) => m.startNode.parentElement.closest('.message').textContent;
        expect(messageOf(fb.state.matches[1])).toBe('**old** needle B');
        expect($('chatFindEarlier').hidden).toBe(true);
        // Now they're all on the page: going back wraps as usual.
        press($('chatFindInput'), { key: 'Enter', shiftKey: true });
        press($('chatFindInput'), { key: 'Enter', shiftKey: true });
        expect(counter()).toBe('4 of 4');
    });

    it('going past the last match wraps into them, at the first', () => {
        const { fb, host } = withEarlier(EARLIER);
        type('needle');
        press($('chatFindInput'), { key: 'Enter' });
        expect(counter()).toBe('2 of 2');
        press($('chatFindInput'), { key: 'Enter' });
        expect(host.loadEarlier).toHaveBeenCalledTimes(1);
        expect(counter()).toBe('1 of 4');
        expect(fb.state.matches[0].startNode.parentElement.closest('.message').textContent).toBe(
            'old needle A'
        );
    });

    it('the note itself shows them, from no match on screen too', () => {
        const { host } = withEarlier(EARLIER);
        type('old needle');
        $('chatFindEarlier').click();
        expect(host.loadEarlier).toHaveBeenCalledTimes(1);
        expect(counter()).toBe('1 of 1');
        expect($('chatFindEarlier').hidden).toBe(true);
    });
});

describe('F6: showing the match', () => {
    it('opens a closed <details> and a collapsed section holding it', () => {
        const fb = makeBar();
        const style = document.createElement('style');
        style.textContent = '.steering-message.collapsed .steering-body { display: none; }';
        document.head.appendChild(style);
        const steering = document.createElement('div');
        steering.className = 'steering-message collapsed';
        steering.innerHTML =
            '<div class="steering-header"><span class="steering-label">Context</span></div>' +
            '<div class="steering-body"><div class="steering-content">secret plan</div></div>';
        $('messagesArea').appendChild(steering);
        const msg = addMessage(
            '<details class="kd-tool-details"><summary>Tool output</summary><pre>secret output</pre></details>'
        );
        fb.open();
        type('secret');
        expect(counter()).toBe('1 of 2');
        // The first match is shown: its section opens.
        expect(steering.classList.contains('collapsed')).toBe(false);
        expect(msg.querySelector('details').open).toBe(false);
        press($('chatFindInput'), { key: 'Enter' });
        expect(msg.querySelector('details').open).toBe(true);
    });

    it('scrolls the transcript to centre a match out of view, then lets auto-scroll know', () => {
        const afterScroll = vi.fn();
        const fb = makeBar({ host: { afterScroll } });
        addMessage('<p>far away</p>');
        addMessage('<p>far below</p>');
        const area = $('messagesArea');
        let top = 0;
        Object.defineProperty(area, 'scrollTop', {
            get: () => top,
            set: (v) => {
                top = v;
            },
            configurable: true,
        });
        Object.defineProperty(area, 'clientHeight', { value: 300, configurable: true });
        area.getBoundingClientRect = () => ({ top: 100, bottom: 400, left: 0, right: 500 });
        fb.open();
        const rects = [
            { top: 150, bottom: 170, left: 10, right: 50, width: 40, height: 20 },
            { top: 1100, bottom: 1120, left: 10, right: 50, width: 40, height: 20 },
        ];
        fb.highlighter.rectOf = (i) => rects[i];
        type('far');
        // In view (below the bar): no scroll.
        expect(top).toBe(0);
        press($('chatFindInput'), { key: 'Enter' });
        // 1100 - 100 - (300 - 20) / 2 = 860
        expect(top).toBe(860);
        expect(afterScroll).toHaveBeenCalled();
        expect(area.getAttribute('style')).toBeNull();
    });
});

describe('F7: with the Highlight API', () => {
    it('paints without touching the transcript, and clears on close', async () => {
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
        const fb = makeBar();
        addMessage('<p>ruby <b>ru</b>by</p>');
        const before = $('messagesArea').innerHTML;
        fb.open();
        type('ruby');
        expect(counter()).toBe('1 of 2');
        expect(registry.get('kage-find').ranges.size).toBe(2);
        expect(registry.get('kage-find-current').ranges.size).toBe(1);
        press($('chatFindInput'), { key: 'Enter' });
        const [cur] = [...registry.get('kage-find-current').ranges];
        expect(cur.startContainer.data).toBe('ru');
        expect($('messagesArea').innerHTML).toBe(before);
        addMessage('<p>ruby again</p>');
        await settle();
        expect(counter()).toBe('2 of 3');
        fb.close();
        expect(registry.size).toBe(0);
    });
});

describe('F8: in the chat window', () => {
    /** A chat window on the full markup, its listeners wired as at startup. */
    function chatWindow() {
        loadChatDom();
        const invoke = vi.fn(async (cmd) => {
            if (cmd === 'get_session_stream_snapshot') return { inFlight: false };
            if (cmd === 'get_config') return {};
            return null;
        });
        window.__TAURI__ = { core: { invoke }, event: { emit: vi.fn() } };
        cleanups.push(() => {
            delete window.__TAURI__;
        });
        const appWindow = { label: 'main', listen: vi.fn(async () => () => {}), close: vi.fn() };
        const app = new ChatApp(invoke, appWindow, vi.fn(async () => () => {}));
        app.cacheElements();
        app.setupEventListeners();
        cleanups.push(() => app.findBar?.destroy());
        app.scrollToBottom = vi.fn();
        app.showSuggestionChips = vi.fn();
        app.renderSessionList = vi.fn();
        return app;
    }

    it('Escape in the bar closes it without stopping the reply; elsewhere it stops it', () => {
        const app = chatWindow();
        app.isWaitingForResponse = true;
        app.stopGenerating = vi.fn();
        $('chatInput').disabled = false;
        $('chatInput').focus();
        press($('chatInput'), { key: 'f', ctrlKey: true });
        expect(app.findBar.isOpen).toBe(true);
        press($('chatFindInput'), { key: 'Escape' });
        expect(app.findBar.isOpen).toBe(false);
        expect(app.stopGenerating).not.toHaveBeenCalled();
        app.findBar.open();
        $('chatInput').focus();
        press($('chatInput'), { key: 'Escape' });
        expect(app.stopGenerating).toHaveBeenCalledTimes(1);
        expect(app.findBar.isOpen).toBe(true);
    });

    it("a reply's queued scroll to the bottom yields to a scroll away from it", async () => {
        vi.useRealTimers();
        const app = chatWindow();
        const area = $('messagesArea');
        const scrollTo = vi.fn();
        area.scrollTo = scrollTo;
        const metrics = { scrollHeight: 2000, clientHeight: 300, scrollTop: 1700 };
        for (const key of Object.keys(metrics)) {
            Object.defineProperty(area, key, {
                get: () => metrics[key],
                set: (v) => {
                    metrics[key] = v;
                },
                configurable: true,
            });
        }
        const scrollToBottom = ChatApp.prototype.scrollToBottom;
        app._syncAutoScroll();
        expect(app._autoScrollEnabled).toBe(true);
        scrollToBottom.call(app);
        // Find in chat scrolls to a match far above before the frame.
        metrics.scrollTop = 400;
        app._syncAutoScroll();
        expect(app._autoScrollEnabled).toBe(false);
        await new Promise((r) => requestAnimationFrame(() => r()));
        expect(scrollTo).not.toHaveBeenCalled();
        // A forced one (the user's own send) still goes.
        scrollToBottom.call(app, true);
        await new Promise((r) => requestAnimationFrame(() => r()));
        expect(scrollTo).toHaveBeenCalledTimes(1);
        // Back at the bottom, it sticks again, as a scroll there does.
        metrics.scrollTop = 1690;
        area.dispatchEvent(new Event('scroll'));
        expect(app._autoScrollEnabled).toBe(true);
    });

    it('Enter in the find field sends nothing', () => {
        const app = chatWindow();
        app.sendMessage = vi.fn();
        app.handleEnterKey = vi.fn();
        $('chatInput').value = 'a draft';
        $('chatFindBtn').click();
        $('chatFindInput').value = 'x';
        press($('chatFindInput'), { key: 'Enter' });
        expect(app.sendMessage).not.toHaveBeenCalled();
        expect(app.handleEnterKey).not.toHaveBeenCalled();
        expect($('chatInput').value).toBe('a draft');
    });

    it("reaches a long session's unrendered head through load earlier", async () => {
        vi.useRealTimers();
        const app = chatWindow();
        const messages = Array.from({ length: 105 }, (_, i) => ({
            kind: 'Prompt',
            message_id: `m-${i}`,
            content: [{ kind: 'text', data: i === 2 ? 'the rare word' : `prompt ${i}` }],
        }));
        await app.displaySession({ messages });
        expect(document.querySelector('.load-earlier-btn')).not.toBeNull();
        expect(app.earlierHistory()?.items).toHaveLength(5);
        const fb = app.findBar;
        fb.open();
        $('chatFindInput').value = 'rare';
        $('chatFindInput').dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 150));
        expect(counter()).toBe('0 of 0');
        expect($('chatFindEarlier').hidden).toBe(false);
        press($('chatFindInput'), { key: 'Enter', shiftKey: true });
        expect(document.querySelector('.load-earlier-btn')).toBeNull();
        expect(app.earlierHistory()).toBeNull();
        expect(counter()).toBe('1 of 1');
        expect(currentText()).toBe('rare');
        // The transcript's own record of messages stays in order.
        expect(app.messages).toHaveLength(105);
        expect(app.messages[2].content).toBe('the rare word');
        fb.close();
        expect(document.querySelector('#messagesArea mark')).toBeNull();
    });

    it('loadEarlierMessages is what the button does, once', async () => {
        vi.useRealTimers();
        const app = chatWindow();
        const messages = Array.from({ length: 101 }, (_, i) => ({
            kind: 'Prompt',
            message_id: `m-${i}`,
            content: [{ kind: 'text', data: `prompt ${i}` }],
        }));
        await app.displaySession({ messages });
        expect(app.loadEarlierMessages()).toBe(true);
        expect(app.loadEarlierMessages()).toBe(false);
        expect(document.querySelectorAll('#messagesArea .message.user')).toHaveLength(101);
        expect(app.messages[0].content).toBe('prompt 0');
        // A new transcript has no earlier history.
        await app.displaySession({ messages: messages.slice(0, 102) });
        expect(app.earlierHistory()?.items).toHaveLength(1);
        app.elements.messagesArea.innerHTML = '';
        expect(app.earlierHistory()).toBeNull();
    });
});

describe('F9: details', () => {
    it("doesn't search screen-reader twins; does search their visible aria-hidden copy", () => {
        const fb = makeBar();
        addMessage(
            '<div class="tool-call-meta"><span aria-hidden="true">+12 −3</span>' +
                '<span class="tool-sr-only">12 lines added, 3 removed</span></div>' +
                '<div class="tool-diff-line"><span class="tool-sr-only">Added:</span>' +
                '<span class="tool-diff-text">const a = 1;</span></div>'
        );
        fb.open();
        type('added');
        expect(counter()).toBe('No results');
        type('+12');
        expect(counter()).toBe('1 of 1');
    });

    it('starts at a match in view, reading a hidden match as its collapsed section', () => {
        const fb = makeBar();
        const style = document.createElement('style');
        style.textContent = '.steering-message.collapsed .steering-body { display: none; }';
        document.head.appendChild(style);
        const above = addMessage('<p>deploy above</p>');
        const seen = addMessage('<p>deploy here</p>');
        const steering = document.createElement('div');
        steering.className = 'steering-message collapsed';
        steering.innerHTML =
            '<div class="steering-header">Context</div>' +
            '<div class="steering-body"><div class="steering-content">deploy hidden</div></div>';
        $('messagesArea').appendChild(steering);
        const below = addMessage('<p>deploy below</p>');
        const area = $('messagesArea');
        area.getBoundingClientRect = () => ({ top: 100, bottom: 400, left: 0, right: 500 });
        const box = (top) => ({ top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20 });
        const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
        const tops = new Map([
            [above, 20],
            [seen, 150],
            [steering, 300],
            [below, 900],
        ]);
        steering.getBoundingClientRect = () => box(300);
        const proto = window.Range.prototype;
        const had = Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect');
        proto.getBoundingClientRect = function () {
            const msg = this.startContainer.parentElement.closest('.message, .steering-message');
            if (msg === steering) return zero;
            return box(tops.get(msg));
        };
        cleanups.push(() => {
            if (had) Object.defineProperty(proto, 'getBoundingClientRect', had);
            else delete proto.getBoundingClientRect;
        });
        fb.highlighter.rectOf = () => box(150);
        fb.open();
        type('deploy');
        expect(counter()).toBe('2 of 4');
        expect(steering.classList.contains('collapsed')).toBe(true);
    });

    it('a selection makes the selected occurrence current', () => {
        const fb = makeBar();
        addMessage('<p>quick one</p>');
        const second = addMessage('<p>quick two</p>');
        const text = second.querySelector('p').firstChild;
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 5);
        document.getSelection().addRange(range);
        fb.open();
        expect($('chatFindInput').value).toBe('quick');
        expect(counter()).toBe('2 of 2');
    });

    it('using "More in earlier messages" from the keyboard leaves focus in the field', () => {
        let earlier = [{ type: 'user', text: 'old needle' }];
        const fb = makeBar({
            host: {
                earlierItems: () => earlier,
                loadEarlier: () => {
                    if (!earlier) return false;
                    earlier = null;
                    addMessage('<p>old needle</p>');
                    return true;
                },
            },
        });
        fb.open();
        type('needle');
        $('chatFindEarlier').focus();
        $('chatFindEarlier').click();
        expect(counter()).toBe('1 of 1');
        expect($('chatFindEarlier').hidden).toBe(true);
        expect(document.activeElement).toBe($('chatFindInput'));
    });

    it("an earlier turn's tool and source chips count as earlier matches", () => {
        const fb = makeBar({
            host: {
                earlierItems: () => [
                    {
                        type: 'assistant',
                        text: '',
                        tools: {
                            toolUsages: [{ toolCallId: 't1', title: 'read_migrations', kind: 'read' }],
                            toolSources: [],
                        },
                    },
                ],
            },
        });
        addMessage('<p>nothing</p>');
        fb.open();
        type('read_migrations');
        expect($('chatFindEarlier').hidden).toBe(false);
    });

    it("an IME's Escape neither closes the bar nor reaches the document", () => {
        const fb = makeBar();
        const seen = vi.fn();
        document.addEventListener('keydown', seen);
        cleanups.push(() => document.removeEventListener('keydown', seen));
        fb.open();
        press($('chatFindInput'), { key: 'Escape', isComposing: true });
        press($('chatFindInput'), { key: 'Escape', keyCode: 229 });
        expect(fb.isOpen).toBe(true);
        expect(seen).not.toHaveBeenCalled();
    });

    it('leaves the keys alone while the image lightbox is open', () => {
        let blocked = true;
        const fb = makeBar({ host: { blocked: () => blocked } });
        press(document.body, { key: 'f', ctrlKey: true });
        expect(fb.isOpen).toBe(false);
        blocked = false;
        press(document.body, { key: 'f', ctrlKey: true });
        blocked = true;
        const seen = vi.fn();
        document.addEventListener('keydown', seen);
        cleanups.push(() => document.removeEventListener('keydown', seen));
        press($('chatFindInput'), { key: 'Escape' });
        expect(fb.isOpen).toBe(true);
        expect(seen).toHaveBeenCalled();
    });

    it('Ctrl+Ü (KeyG on Turkish-F) is not Ctrl+G', () => {
        const fb = makeBar();
        addMessage('<p>a a</p>');
        fb.open();
        type('a');
        press($('chatFindInput'), { key: 'ü', code: 'KeyG', ctrlKey: true });
        expect(counter()).toBe('1 of 2');
        press($('chatFindInput'), { key: 'g', code: 'KeyG', ctrlKey: true });
        expect(counter()).toBe('2 of 2');
    });

    it("a new transcript doesn't keep the old one's match index; live counts aren't announced", async () => {
        const fb = makeBar();
        for (let i = 0; i < 5; i++) addMessage('<p>alpha</p>');
        fb.open();
        type('alpha');
        press($('chatFindInput'), { key: 'Enter' });
        press($('chatFindInput'), { key: 'Enter' });
        expect(counter()).toBe('3 of 5');
        $('messagesArea').innerHTML = '';
        for (let i = 0; i < 8; i++) addMessage('<p>alpha</p>');
        await settle();
        expect(counter()).toBe('1 of 8');
        expect($('chatFindCount').getAttribute('aria-live')).toBe('off');
        press($('chatFindInput'), { key: 'Enter' });
        expect($('chatFindCount').getAttribute('aria-live')).toBe('polite');
    });
});
