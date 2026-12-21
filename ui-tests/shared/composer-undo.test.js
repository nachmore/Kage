import { beforeEach, describe, expect, it } from 'vitest';
import { AttachmentManager } from '../../ui/js/shared/attachments.js';
import { installComposerUndo } from '../../ui/js/shared/composer-undo.js';

let clock;
let input;
let manager;
let undo;

/** Type `text` at the caret as one native insert. */
function type(text, inputType = 'insertText') {
    const before = new InputEvent('beforeinput', { inputType, data: text, cancelable: true });
    input.dispatchEvent(before);
    const pos = input.selectionStart;
    input.value = input.value.slice(0, pos) + text + input.value.slice(input.selectionEnd);
    input.setSelectionRange(pos + text.length, pos + text.length);
    input.dispatchEvent(new InputEvent('input', { inputType, data: text }));
}

function key(k, { shift = false } = {}) {
    const e = new KeyboardEvent('keydown', {
        key: k,
        metaKey: true,
        shiftKey: shift,
        cancelable: true,
        bubbles: true,
    });
    input.dispatchEvent(e);
    return e;
}

const names = () => manager.attachments.map((a) => a.name);

beforeEach(() => {
    clock = 0;
    document.body.innerHTML = '<textarea id="t"></textarea>';
    input = document.getElementById('t');
    input.focus();
    manager = new AttachmentManager();
    undo = installComposerUndo(input, manager, { isMac: true, now: () => clock });
});

describe('composer undo', () => {
    it('⌘Z right after attaching removes the attachment, then undoes the typing', () => {
        type('hello');
        manager.addFile('/tmp/a.txt', 'a.txt');
        expect(names()).toEqual(['a.txt']);

        const e = key('z');
        expect(e.defaultPrevented).toBe(true);
        expect(names()).toEqual([]);
        expect(input.value).toBe('hello');

        key('z');
        expect(input.value).toBe('');
    });

    it('undoes typing, attach, typing in order, and redoes them', () => {
        type('one');
        manager.addFile('/tmp/a.txt', 'a.txt');
        clock += 5000;
        type(' two');

        key('z');
        expect(input.value).toBe('one');
        expect(names()).toEqual(['a.txt']);
        key('z');
        expect(names()).toEqual([]);
        expect(input.value).toBe('one');
        key('z');
        expect(input.value).toBe('');

        key('z', { shift: true });
        expect(input.value).toBe('one');
        expect(names()).toEqual([]);
        key('z', { shift: true });
        expect(names()).toEqual(['a.txt']);
        key('z', { shift: true });
        expect(input.value).toBe('one two');
    });

    it('a quick run of typing is one step; a pause starts another', () => {
        type('a');
        clock += 100;
        type('b');
        clock += 2000;
        type('c');
        key('z');
        expect(input.value).toBe('ab');
        key('z');
        expect(input.value).toBe('');
    });

    it('undoing a removed attachment brings it back', () => {
        manager.addFile('/tmp/a.txt', 'a.txt');
        manager.addFile('/tmp/b.txt', 'b.txt');
        manager.removeAt(0);
        key('z');
        expect(names()).toEqual(['a.txt', 'b.txt']);
    });

    it('a send (clear) starts a fresh history', () => {
        type('hi');
        manager.addFile('/tmp/a.txt', 'a.txt');
        input.value = '';
        manager.clear();
        key('z');
        expect(input.value).toBe('');
        expect(names()).toEqual([]);
    });

    it('the Edit menu (historyUndo) goes through the same stack', () => {
        type('x');
        manager.addFile('/tmp/a.txt', 'a.txt');
        const e = new InputEvent('beforeinput', { inputType: 'historyUndo', cancelable: true });
        input.dispatchEvent(e);
        expect(e.defaultPrevented).toBe(true);
        expect(names()).toEqual([]);
        expect(input.value).toBe('x');
    });

    it('a new edit after an undo drops the redo branch', () => {
        type('a');
        manager.addFile('/tmp/a.txt', 'a.txt');
        key('z');
        clock += 5000;
        type('b');
        key('z', { shift: true });
        expect(names()).toEqual([]);
        expect(input.value).toBe('ab');
    });
});
