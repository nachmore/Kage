/**
 * One undo history for a composer: its text and its attachments together.
 *
 * The textarea's own undo only knows about text, so ⌘Z/Ctrl+Z right after
 * attaching a file undid the typing before it and left the attachment.
 * This keeps a single stack of snapshots ({ text, selection, attachments })
 * in the order things happened — typing, attach, more typing — and takes
 * over undo/redo for the textarea: ⌘Z/Ctrl+Z, ⇧⌘Z/Ctrl+Shift+Z/Ctrl+Y, and
 * the native `historyUndo`/`historyRedo` input events (Edit menu).
 *
 * Typing coalesces into one step the way native undo does: a run of
 * inserts (or of deletes) at the caret, with no pause longer than
 * `TYPING_GROUP_MS`. Pastes, drops, line breaks and attachment changes are
 * steps of their own. Clearing the attachments (a send, or the launcher's
 * reset) or a programmatic change to the text starts a fresh history.
 */

const TYPING_GROUP_MS = 1000;
const MAX_STEPS = 200;

/** Input types that always start a step of their own. */
const STANDALONE = new Set([
    'insertFromPaste',
    'insertFromDrop',
    'insertFromYank',
    'insertReplacementText',
    'insertLineBreak',
    'insertParagraph',
    'deleteByCut',
    'deleteByDrag',
]);

function kindOf(inputType) {
    if (inputType.startsWith('delete')) return 'delete';
    return 'insert';
}

/**
 * @param {HTMLTextAreaElement | HTMLInputElement} input
 * @param {import('./attachments.js').AttachmentManager} manager
 * @param {{ isMac?: boolean, now?: () => number }} [opts]
 * @returns {{ undo: () => boolean, redo: () => boolean, reset: () => void, destroy: () => void }}
 */
export function installComposerUndo(input, manager, opts = {}) {
    const isMac = opts.isMac ?? /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || '');
    const now = opts.now ?? (() => Date.now());

    /** @type {Array<{text: string, start: number, end: number, attachments: any[]}>} */
    let undoStack = [];
    let redoStack = [];
    /** Last state we saw; tells user edits from programmatic ones. */
    let known = snapshot();
    /** The typing run the next input may join. */
    let group = null;
    let applying = false;

    function snapshot() {
        return {
            text: input.value,
            start: input.selectionStart ?? input.value.length,
            end: input.selectionEnd ?? input.value.length,
            attachments: [...manager.attachments],
        };
    }

    function reset() {
        undoStack = [];
        redoStack = [];
        group = null;
        known = snapshot();
    }

    /** Text changed without an input event we saw: a fresh history. */
    function syncExternal() {
        if (input.value !== known.text) reset();
    }

    function push(state) {
        undoStack.push(state);
        if (undoStack.length > MAX_STEPS) undoStack.shift();
        redoStack = [];
    }

    function apply(state) {
        applying = true;
        try {
            input.value = state.text;
            try {
                input.setSelectionRange(state.start, state.end);
            } catch {
                // Not focusable right now; the text is what matters.
            }
            manager.restore(state.attachments);
            // Let the window react as it does to typing (resize, suggestions).
            input.dispatchEvent(new Event('input', { bubbles: true }));
        } finally {
            applying = false;
        }
        group = null;
        known = snapshot();
    }

    function undo() {
        syncExternal();
        const prev = undoStack.pop();
        if (!prev) return false;
        redoStack.push(snapshot());
        apply(prev);
        return true;
    }

    function redo() {
        syncExternal();
        const next = redoStack.pop();
        if (!next) return false;
        undoStack.push(snapshot());
        apply(next);
        return true;
    }

    const onBeforeInput = (e) => {
        if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
            e.preventDefault();
            if (e.inputType === 'historyUndo') undo();
            else redo();
            return;
        }
        if (applying || e.isComposing) return;
        syncExternal();
        const t = now();
        const kind = kindOf(e.inputType || '');
        const caret = input.selectionStart;
        const collapsed = input.selectionStart === input.selectionEnd;
        const joins =
            group &&
            !STANDALONE.has(e.inputType) &&
            collapsed &&
            group.kind === kind &&
            group.caret === caret &&
            t - group.at <= TYPING_GROUP_MS;
        if (!joins) push(known);
        group = STANDALONE.has(e.inputType) ? null : { kind, caret, at: t };
    };

    const onInput = () => {
        if (applying) return;
        if (group) {
            group.caret = input.selectionStart;
            group.at = now();
        }
        known = snapshot();
    };

    // An IME composition is one step.
    const onCompositionStart = () => {
        syncExternal();
        push(known);
        group = null;
    };

    const onKeyDown = (e) => {
        const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
        if (!mod || e.altKey) return;
        const key = (e.key || '').toLowerCase();
        const isUndo = key === 'z' && !e.shiftKey;
        const isRedo = (key === 'z' && e.shiftKey) || (!isMac && key === 'y' && !e.shiftKey);
        if (!isUndo && !isRedo) return;
        // Always ours: the native stack doesn't know about attachments, and
        // falling through to it would undo past them.
        e.preventDefault();
        e.stopPropagation();
        if (isUndo) undo();
        else redo();
    };

    const onAttachmentsChange = (_attachments, reason) => {
        if (applying) return;
        if (reason === 'clear') {
            reset();
            return;
        }
        syncExternal();
        if (reason === 'add' || reason === 'remove') {
            push(known);
            group = null;
        }
        known = snapshot();
    };

    input.addEventListener('beforeinput', onBeforeInput);
    input.addEventListener('input', onInput);
    input.addEventListener('compositionstart', onCompositionStart);
    input.addEventListener('keydown', onKeyDown);
    const offChange = manager.onChange(onAttachmentsChange);

    return {
        undo,
        redo,
        reset,
        destroy() {
            input.removeEventListener('beforeinput', onBeforeInput);
            input.removeEventListener('input', onInput);
            input.removeEventListener('compositionstart', onCompositionStart);
            input.removeEventListener('keydown', onKeyDown);
            offChange?.();
        },
    };
}
