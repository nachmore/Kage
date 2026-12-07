/**
 * Ctrl+F / ⌘F in the launcher opens the full chat on the launcher's
 * session with its find bar open (`open_chat_window` with `openFind`);
 * the expand button and Ctrl+E open it without.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../ui/js/shared/i18n.js', async (importOriginal) => ({
    ...(await importOriginal()),
    t: (key) => key,
}));

const { LifecycleEventsMethods } = await import('../../ui/js/floating/app/lifecycle-events.js');
const { ResponseUiMethods } = await import('../../ui/js/floating/app/response-ui.js');

function press(init) {
    const app = { handleExpandClick: vi.fn(), invoke: vi.fn(), appWindow: { hide: vi.fn() } };
    const e = new KeyboardEvent('keydown', { cancelable: true, ...init });
    LifecycleEventsMethods.handleGlobalKeyDown.call(app, e);
    return { app, e };
}

describe("the launcher's Ctrl+F", () => {
    it('opens the full chat with find', () => {
        const { app, e } = press({ key: 'f', ctrlKey: true });
        expect(e.defaultPrevented).toBe(true);
        expect(app.handleExpandClick).toHaveBeenCalledWith({ find: true });
    });

    it('Ctrl+E still opens it without', () => {
        const { app } = press({ key: 'e', ctrlKey: true });
        expect(app.handleExpandClick).toHaveBeenCalledWith();
    });

    it('is not Ctrl+Shift+F or a plain f', () => {
        expect(press({ key: 'F', ctrlKey: true, shiftKey: true }).app.handleExpandClick).not.toHaveBeenCalled();
        expect(press({ key: 'f' }).app.handleExpandClick).not.toHaveBeenCalled();
    });

    it('asks open_chat_window for the default session, and find only when asked', async () => {
        const app = { invoke: vi.fn(async () => null), appWindow: { hide: vi.fn(async () => {}) } };
        await ResponseUiMethods.handleExpandClick.call(app, { find: true });
        expect(app.invoke).toHaveBeenCalledWith('open_chat_window', {
            showDefaultSession: true,
            openFind: true,
        });
        expect(app.appWindow.hide).toHaveBeenCalled();
        await ResponseUiMethods.handleExpandClick.call(app);
        expect(app.invoke).toHaveBeenLastCalledWith('open_chat_window', {
            showDefaultSession: true,
            openFind: false,
        });
    });
});
