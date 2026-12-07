/**
 * Ctrl+F / ⌘F, shared by the chat window's find bar and the launcher
 * (which opens the chat with it): any keyboard layout; on a Mac, Ctrl+F
 * in a text field is the caret's "forward a character", not find.
 */
import { describe, expect, it } from 'vitest';
import { isFindShortcut, letterOf } from '../../ui/js/shared/shortcuts.js';

const key = (init, target = document.body) => {
    const e = new KeyboardEvent('keydown', init);
    Object.defineProperty(e, 'target', { value: target });
    return e;
};

describe('isFindShortcut', () => {
    it('is Ctrl+F on Windows / Linux, not ⌘F there', () => {
        expect(isFindShortcut(key({ key: 'f', ctrlKey: true }), false)).toBe(true);
        expect(isFindShortcut(key({ key: 'F', ctrlKey: true }), false)).toBe(true);
        expect(isFindShortcut(key({ key: 'f', metaKey: true }), false)).toBe(false);
    });

    it('is ⌘F on a Mac, and Ctrl+F there only outside a text field', () => {
        const field = document.createElement('textarea');
        expect(isFindShortcut(key({ key: 'f', metaKey: true }, field), true)).toBe(true);
        expect(isFindShortcut(key({ key: 'f', ctrlKey: true }), true)).toBe(true);
        expect(isFindShortcut(key({ key: 'f', ctrlKey: true }, field), true)).toBe(false);
    });

    it('is not Shift, Alt or another letter with it', () => {
        expect(isFindShortcut(key({ key: 'F', ctrlKey: true, shiftKey: true }), false)).toBe(false);
        expect(isFindShortcut(key({ key: 'f', ctrlKey: true, altKey: true }), false)).toBe(false);
        expect(isFindShortcut(key({ key: 'g', ctrlKey: true }), false)).toBe(false);
        expect(isFindShortcut(key({ key: 'f' }), false)).toBe(false);
    });

    it('is the F key on a non-Latin layout', () => {
        expect(isFindShortcut(key({ key: 'а', code: 'KeyF', ctrlKey: true }), false)).toBe(true);
        expect(letterOf(key({ key: 'כ', code: 'KeyF' }))).toBe('f');
    });
});
