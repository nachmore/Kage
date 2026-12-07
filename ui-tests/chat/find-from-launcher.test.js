/**
 * The launcher's Ctrl+F / ⌘F opens the chat window with its find bar open
 * and focused: the backend sends `chat_open_find` to main after
 * `chat_open_session`. Only the window the payload names acts on it, and
 * the session switch that lands afterwards leaves focus in the bar.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { marked } from 'marked';
import * as i18n from '../../ui/js/shared/i18n.js';
import { EVT } from '../../ui/js/shared/events.js';
import { initEnglish, repoRoot } from '../helpers/sync-i18n.js';

vi.mock('../../ui/js/shared/network.js', async (importOriginal) => ({
    ...(await importOriginal()),
    checkOnError: async () => true,
    checkOnline: async () => true,
}));

const INDEX_HTML = readFileSync(path.join(repoRoot, 'ui/index.html'), 'utf8');

let ChatApp;
beforeAll(async () => {
    globalThis.marked = marked;
    await initEnglish(i18n);
    ({ ChatApp } = await import('../../ui/js/chat/app.js'));
});

let app = null;
afterEach(() => {
    app?.findBar?.destroy();
    app = null;
    delete window.__TAURI__;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

const $ = (id) => document.getElementById(id);

/** A chat window labelled `label` on the full markup, its listeners wired. */
function chatWindow(label = 'main') {
    const parsed = new DOMParser().parseFromString(INDEX_HTML, 'text/html');
    document.body.innerHTML = parsed.body.innerHTML;
    for (const s of document.body.querySelectorAll('script')) s.remove();
    const invoke = vi.fn(async (cmd) => {
        if (cmd === 'get_session_stream_snapshot') return { inFlight: false };
        if (cmd === 'get_config') return {};
        return null;
    });
    window.__TAURI__ = { core: { invoke }, event: { emit: vi.fn() } };
    const handlers = {};
    const listen = vi.fn(async (name, cb) => {
        handlers[name] = cb;
        return () => {};
    });
    app = new ChatApp(invoke, { label, listen: vi.fn(async () => () => {}) }, listen);
    app.windowLabel = label;
    app.cacheElements();
    app.setupEventListeners();
    app._listenForOpenSession();
    app.scrollToBottom = vi.fn();
    app.renderSessionList = vi.fn();
    return { app, openFind: (payload) => handlers[EVT.CHAT_OPEN_FIND]({ payload }) };
}

describe("find from the launcher's Ctrl+F", () => {
    it('opens the find bar in main, focused', () => {
        const { app, openFind } = chatWindow();
        openFind({ label: 'main' });
        expect(app.findBar.isOpen).toBe(true);
        expect(document.activeElement).toBe($('chatFindInput'));
    });

    it('is ignored by a window it was not meant for', () => {
        const { app, openFind } = chatWindow('chat-1234');
        openFind({ label: 'main' });
        expect(app.findBar.isOpen).toBe(false);
    });

    it("the session switch landing afterwards doesn't take focus from the bar", () => {
        const { app, openFind } = chatWindow();
        openFind({ label: 'main' });
        app._onSessionSwitched('s-1');
        expect(document.activeElement).toBe($('chatFindInput'));
        expect($('chatInput').disabled).toBe(false);
    });

    it('a session switch still focuses the chat input when the bar is closed', () => {
        const { app } = chatWindow();
        $('sessionSearch').focus();
        app._onSessionSwitched('s-1');
        expect(document.activeElement).toBe($('chatInput'));
    });
});
