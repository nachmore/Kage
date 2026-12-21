import { installFileTextBroker, isWindowShown } from '../../shared/extension-file-text.js';
import { EVT } from '../../shared/events.js';
import { installComposerUndo } from '../../shared/composer-undo.js';
import { isMac } from '../../shared/shortcuts.js';
import { HOST_FEATURE_FILE_TEXT, HOST_FEATURE_VIEWS } from '../../shared/extension-sandbox-host.js';

export function createLifecycleMixin(dependencies) {
    const {
        initMarkdown,
        setAppIconInvoke,
        handlePasteEvent,
        setupDragDrop,
        renderAttachmentPreviews,
        loadSlashCommands,
        stripKageTags,
        t,
        ExtensionManager,
        unifiedSearch,
        loadFrecency,
        setExtensionManager,
        cmdOrCtrlPressed,
        setupRtlDetection,
    } = dependencies;
    return class {
        async init() {
            initMarkdown();
            setAppIconInvoke(this.invoke);
            this.cacheElements();
            this.setupSpeech();
            this.setupEventListeners();
            this.setupStreamingListeners();
            this._listenForInitialMessageSession();
            this._listenForOpenSession();
            // Load user info early — before any of the awaits below — so that
            // historical messages rendered by displaySession (triggered either
            // from this init or from the tauri://focus listener in main.js)
            // see populated `this.userInfo` and produce the avatar instead of
            // a `?` fallback. Symptom pre-fix: chat opened, focus listener
            // raced ahead of loadUserInfo, displaySession rendered all user
            // messages with `?` in the avatar slot, and there was no
            // re-render once userInfo arrived a few ms later.
            await this.loadUserInfo();
            await this.loadFloatingSessionId();
            await this.loadCurrentSessionId();
            // Peer chat windows (`chat-<uuid>`) have no pinned session
            // until they bootstrap one — load from URL or create fresh.
            await this._bootstrapChatPeerSession();
            // The auto-select below paints the window's session only while
            // nothing changed the view since (a selection, New Chat, a
            // turn started by open in chat during the rest of init).
            const viewGen = this._viewGen;
            await this.loadActionButtonConfig();
            await loadSlashCommands(this.invoke);
            await this.loadShortcuts();

            // Initialize extension manager for search. Chat windows open
            // extension views too (docs/design/EXTENSION_VIEWS.md §9.4), and
            // their sandboxes hear of storage changes made elsewhere. A file
            // dialog an extension opens here is attached to this window
            // (EXTENSION_FILE_TEXT §5.3); a hidden one refuses to ask.
            installFileTextBroker({
                listen: this.listen,
                isVisible: () => isWindowShown(this.appWindow),
            });
            this.extensionManager = new ExtensionManager(this.invoke, {
                hostFeatures: [HOST_FEATURE_VIEWS, HOST_FEATURE_FILE_TEXT],
                resultSource: 'chat',
                listen: this.listen,
                windowLabel: this.windowLabel,
            });
            await this.extensionManager.initialize();
            setExtensionManager(this.extensionManager);
            await loadFrecency(this.invoke);

            // Load sessions in background — don't block init
            this.loadSessions();

            await this.checkConnection();
            this.setupNetworkMonitor();

            // Load toolbar data in background
            this.loadModels();
            this.refreshContextUsage();

            console.log('[CHAT] Init - currentAcpSessionId:', this.currentAcpSessionId);
            console.log('[CHAT] Init - floatingSessionId:', this.floatingSessionId);
            console.log('[CHAT] Init - sessions count:', this.sessions.length);
            console.log(
                '[CHAT] Init - session IDs:',
                this.sessions.map((s) => s.session_id)
            );

            // Auto-select the current ACP session if one exists
            if (this.currentAcpSessionId && this._viewIs(viewGen)) await this._showCurrentSession();

            // Publish the extension tool definitions (or "no tools") to the
            // backend, and again whenever they change. The backend attaches
            // them to this window's next prompt on each session that doesn't
            // have them yet.
            this.extensionToolController.startSteering();

            this._focusChatInput();

            // RTL detection — flip input and message layout when first char is RTL
            const chatInputWrapper = this.elements.chatInput?.closest('.chat-input-wrapper');
            setupRtlDetection(
                this.elements.chatInput,
                chatInputWrapper,
                this.elements.messagesArea
            );

            console.log('Chat app initialized');
        }

        /**
         * Show the window's session (`currentAcpSessionId`) as selected: its
         * sidebar entry (a synthetic one while it isn't on disk), its
         * transcript, and its title in the header. At init, on focus, and
         * when a sign-in recovers the window's first session. A view change
         * of its own (_beginViewChange): after each await it first checks
         * that nothing changed the view since (a selection, New Chat, a turn
         * started here or mirrored from Floating): a late reply for a
         * session the user left, or one a turn has taken over, paints
         * nothing.
         *
         * The composer stays off until the transcript is painted, as during
         * any session switch (the view change is pending; sendMessage
         * refuses meanwhile): displaySession replaces the messages area, so
         * a turn started before it would lose its bubble and its reply. A
         * view change made meanwhile owns the composer from then on.
         */
        async _showCurrentSession() {
            const sid = this.currentAcpSessionId;
            if (!sid) return;
            const before = this.activeSessionId ?? null;
            const gen = this._beginViewChange();
            this.elements.chatInput.disabled = true;
            this.elements.sendBtn.disabled = true;
            try {
                await this._paintCurrentSession(sid, gen, before);
            } finally {
                this._endViewChange(gen);
                if (this._viewIs(gen)) {
                    this.elements.chatInput.disabled = !!this.isWaitingForResponse;
                    this.elements.sendBtn.disabled = false;
                }
            }
        }

        /** _showCurrentSession's sidebar entry, transcript and header for `sid`. */
        async _paintCurrentSession(sid, gen, before) {
            // Ensure sessions are loaded before trying to find the current one
            if (this.sessions.length === 0) {
                await this.loadSessions();
                const moved =
                    !this._viewIs(gen) ||
                    this.currentAcpSessionId !== sid ||
                    (this.activeSessionId ?? null) !== before;
                if (moved) return;
            }
            const exists = this.sessions.find((s) => s.session_id === sid);
            if (!exists) {
                // Session not on disk yet — add a synthetic entry so it appears in the list
                console.log('[CHAT] Current session not on disk, adding synthetic entry:', sid);
                const synthetic = {
                    session_id: sid,
                    title: t('chat.session.current_title'),
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                };
                this.sessions.unshift(synthetic);
            }
            // Select it — load from disk if available, otherwise just mark it active
            this.activeSessionId = sid;
            this.renderSessionList();
            try {
                const sessionData = await this.invoke('load_session', { sessionId: sid });
                if (!this._isShowing(sid, gen)) {
                    console.log('[CHAT] Not painting a session no longer shown:', sid);
                    return;
                }
                this._transcriptOf = sid;
                await this.displaySession(sessionData);
            } catch (e) {
                if (!this._isShowing(sid, gen)) return;
                console.log('[CHAT] Could not load session from disk (may be new):', e);
                // Session is new / not on disk — just show empty chat
                this._transcriptOf = sid;
                this.elements.messagesArea.innerHTML = `<div class="message-placeholder">${t('chat.placeholder.continue')}</div>`;
            }
            if (!this._isShowing(sid, gen)) return;
            this.elements.chatHeaderTitle.textContent =
                stripKageTags(exists?.title) || t('chat.session.current_title');
        }

        /**
         * Whether the window still shows `sid` as when a paint of it began
         * (`gen`: the view generation then): no view change since, and it
         * is the session shown.
         */
        _isShowing(sid, gen) {
            return this._viewIs(gen) && this.activeSessionId === sid;
        }

        /**
         * open_chat_with_message created (and pinned) a session because this
         * window had none. Adopt it so the reply — which streams under that
         * id — renders here instead of being filed as another session's
         * background activity, leaving the typing indicator up forever.
         */
        _listenForInitialMessageSession() {
            this.listen('initial_message_session', (event) => {
                const sid = event?.payload?.sessionId;
                if (!sid || sid === this.activeSessionId) return;
                this._adoptOpenedChatSession(sid);
            });
        }

        /**
         * Take `sid`, a session made for the prompt open_chat_with_message
         * brought here (by the backend, or after a sign-in when the backend
         * couldn't), as the window's: the turn recorded without a session
         * is on it, and the sidebar and header name it. The transcript (the
         * user's message, its reply streaming) stays as it is. A view
         * change: a New Chat or selection still in flight changes nothing
         * when it answers, and the window is pinned to `sid` (such a switch
         * may have landed on the backend after the pin it made for `sid`).
         */
        _adoptOpenedChatSession(sid) {
            this._bumpViewGen();
            // The turn initial_message recorded before the session
            // existed is on this session now.
            this._adoptTurnSession?.(sid);
            this._nameShownSession(sid);
            this._repinWindowSession();
        }

        /**
         * `sid` (a session that is set up, or null for a new chat) is the
         * window's: its sidebar entry (a synthetic one while it isn't on
         * disk) is selected and the header names it.
         */
        _nameShownSession(sid) {
            this.activeSessionId = sid;
            this.currentAcpSessionId = sid;
            const existing = sid ? this.sessions.find((s) => s.session_id === sid) : null;
            if (sid && !existing) {
                const now = new Date().toISOString();
                this.sessions.unshift({
                    session_id: sid,
                    title: t('chat.session.current_title'),
                    created_at: now,
                    updated_at: now,
                });
            }
            this.renderSessionList();
            // Match the init-time auto-select: the header names the
            // adopted session rather than keeping a stale title.
            this.elements.chatHeaderTitle.textContent = sid
                ? stripKageTags(existing?.title) || t('chat.session.current_title')
                : t('chat.header.default_title');
        }

        /**
         * open_chat_with_message sends its prompt on `sid` (main's backend
         * pin, or null when it has none and makes one), which is not the
         * session the window shows, or the window's view change (a
         * selection, New Chat, a paint) is still under way; or a prompt
         * sent from Floating on `sid`, the session shown, arrives while
         * one is. Show `sid` instead, so the prompt and its reply render
         * where they went (the caller adds the bubble and the stream).
         * Supersedes that view change: its late answer paints, pins and
         * adopts nothing, and a switch that still lands pins the window back
         * to `sid` (_supersededPin). The transcript on screen stays when it
         * is still `sid`'s (the selection hadn't painted its own; a batched
         * paint of it still in flight finishes now, before the bubble),
         * else it gives way to the turn; the session's earlier messages
         * show when it is selected again.
         */
        _showTurnSession(sid) {
            if (this._transcriptOf === sid) this._finishDisplaySessionRender();
            this._bumpViewGen();
            // Detach from a stream on screen, as selectSession does.
            if (this.isWaitingForResponse) {
                this.hideTypingIndicator();
                this.currentStreamingMessage = null;
                this.currentStreamingContent = '';
                this.isWaitingForResponse = false;
            }
            if (this._transcriptOf !== sid) {
                this._cancelDisplaySessionRender();
                this.messages = [];
                this.elements.messagesArea.innerHTML = '';
                this._transcriptOf = sid;
            }
            this.elements.errorContainer.innerHTML = '';
            this._clearAgentSignInSlot?.();
            if (sid) {
                this._seenSessionIds.add(sid);
                this.streamRegistry.markRead(sid);
            }
            if (window.ChatPermissions) window.ChatPermissions.onSessionSwitch(sid);
            this._nameShownSession(sid);
            this.elements.chatInput.disabled = false;
            this.elements.chatInput.placeholder = t('chat.placeholder.type_message');
            this.elements.sendBtn.disabled = false;
        }

        /**
         * `>chats` (and the launcher's expand button / mascot double-click)
         * opens this window on the default session: the one the floating
         * launcher is on. The backend sends its id once the window is shown.
         * The launcher's Ctrl+F / ⌘F then opens the find bar too.
         * Only the window the payload names acts on either.
         */
        _listenForOpenSession() {
            this.listen(EVT.CHAT_OPEN_SESSION, (event) => {
                const { sessionId, label } = event?.payload || {};
                if (!sessionId || label !== this.windowLabel) return;
                this.openDefaultSession(sessionId).catch((e) =>
                    console.error('[CHAT] Failed to open the default session:', e)
                );
            });
            this.listen(EVT.CHAT_OPEN_FIND, (event) => {
                if (event?.payload?.label !== this.windowLabel) return;
                this.findBar?.open();
            });
        }

        /**
         * Focus the chat input, unless the find bar has focus: a session
         * switch landing (the launcher's Ctrl+F opens the bar first) or a
         * reply finishing must not take it from the field.
         */
        _focusChatInput() {
            const bar = this.findBar?.bar;
            if (bar && !bar.hidden && bar.contains(document.activeElement)) return;
            this.elements.chatInput.focus();
        }

        /** Show `sessionId`, the launcher's session, as this window's chat. */
        async openDefaultSession(sessionId) {
            this.floatingSessionId = sessionId;
            if (!this.sessions.some((s) => s.session_id === sessionId)) {
                // A view change while the list loads (the user picked a
                // session, a turn started) wins over this one.
                const gen = this._viewGen;
                await this.loadSessions();
                if (!this._viewIs(gen)) return;
            }
            if (!this.sessions.some((s) => s.session_id === sessionId)) {
                // Not on disk yet (nothing sent in it): list it, as init does
                // for this window's own new session.
                const now = new Date().toISOString();
                this.sessions.unshift({
                    session_id: sessionId,
                    title: t('chat.session.current_title'),
                    created_at: now,
                    updated_at: now,
                });
            }
            this.renderSessionList();
            if (sessionId === this.activeSessionId) return;
            const selecting = this.selectSession(sessionId, { emptyIfNew: true });
            // The selection's own view change (it begins before its first await).
            const gen = this._viewGen;
            await selecting;
            if (!this._viewIs(gen) || this.activeSessionId !== sessionId) return;
            const session = this.sessions.find((s) => s.session_id === sessionId);
            this.elements.chatHeaderTitle.textContent =
                stripKageTags(session?.title) || t('chat.session.current_title');
        }

        cacheElements() {
            this.elements = {
                chatInput: document.getElementById('chatInput'),
                sendBtn: document.getElementById('sendBtn'),
                messagesArea: document.getElementById('messagesArea'),
                sessionList: document.getElementById('sessionList'),
                sessionSearch: document.getElementById('sessionSearch'),
                newSessionBtn: document.getElementById('newSessionBtn'),
                newWindowBtn: document.getElementById('newWindowBtn'),
                settingsBtn: document.getElementById('settingsBtn'),
                connectionStatus: document.getElementById('connectionStatus'),
                chatHeaderTitle: document.getElementById('chatHeaderTitle'),
                chatHeaderTitleInput: document.getElementById('chatHeaderTitleInput'),
                chatExportBtn: document.getElementById('chatExportBtn'),
                errorContainer: document.getElementById('errorContainer'),
                chatSuggestions: document.getElementById('chatSuggestions'),
                attachmentPreviews: document.getElementById('attachmentPreviews'),
                chatMain: document.querySelector('.chat-main'),
                attachFileBtn: document.getElementById('attachFileBtn'),
                attachImageBtn: document.getElementById('attachImageBtn'),
                fileInput: document.getElementById('fileInput'),
                imageInput: document.getElementById('imageInput'),
                contextPercent: document.getElementById('contextPercent'),
                modelSelector: document.getElementById('modelSelector'),
                modelName: document.getElementById('modelName'),
                modelDropdown: document.getElementById('modelDropdown'),
                chatSpeechBtn: document.getElementById('chatSpeechBtn'),
                chatSpeechWave: document.getElementById('chatSpeechWave'),
            };
        }

        setupEventListeners() {
            this.setupScrollTracking();

            this.elements.chatInput.addEventListener('input', () => {
                this.elements.chatInput.style.height = 'auto';
                this.elements.chatInput.style.height =
                    Math.min(this.elements.chatInput.scrollHeight, 120) + 'px';
                this._tabCycleActive = false;
                // Debounce: every keystroke would otherwise trigger a fresh
                // unifiedSearch (3+ IPC roundtrips: shortcuts, frecency, file
                // search). Coalesce into one query 100ms after the user
                // stops typing — matches the floating window's debounce
                // policy. Empty input clears immediately so the suggestions
                // panel doesn't linger after the field is cleared.
                if (this._suggestionsDebounce) {
                    clearTimeout(this._suggestionsDebounce);
                    this._suggestionsDebounce = null;
                }
                if (!this.elements.chatInput.value.trim()) {
                    this.updateSuggestions(); // sync clear
                } else {
                    this._suggestionsDebounce = setTimeout(() => {
                        this._suggestionsDebounce = null;
                        this.updateSuggestions();
                    }, 100);
                }
            });

            this.elements.chatInput.addEventListener('keydown', async (e) => {
                if (e.key === 'Tab') {
                    e.preventDefault();
                    if (this.currentSuggestions.length > 0) {
                        // Cycle through suggestions on repeated Tab presses
                        if (this._tabCycleActive) {
                            this._tabCycleIndex =
                                (this._tabCycleIndex + 1) % this.currentSuggestions.length;
                        } else {
                            this._tabCycleIndex = 0;
                            this._tabCycleActive = true;
                        }
                        const pick = this.currentSuggestions[this._tabCycleIndex];
                        if (pick.type === 'command') {
                            this.elements.chatInput.value = '>' + pick.name + ' ';
                        } else if (pick.type === 'slash') {
                            this.elements.chatInput.value = pick.name + ' ';
                        }
                        this.suggestionIndex = this._tabCycleIndex;
                        this.renderSuggestions();
                    }
                } else if (e.key === 'ArrowDown' && this.currentSuggestions.length > 0) {
                    e.preventDefault();
                    this.suggestionIndex =
                        (this.suggestionIndex + 1) % this.currentSuggestions.length;
                    this.renderSuggestions();
                } else if (e.key === 'ArrowUp' && this.currentSuggestions.length > 0) {
                    e.preventDefault();
                    this.suggestionIndex =
                        this.suggestionIndex <= 0
                            ? this.currentSuggestions.length - 1
                            : this.suggestionIndex - 1;
                    this.renderSuggestions();
                } else if (e.key === 'Escape' && this.currentSuggestions.length > 0) {
                    e.preventDefault();
                    this.clearSuggestions();
                } else if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    await this.handleEnterKey();
                }
            });

            this.elements.sendBtn.addEventListener('click', () => {
                if (this.isWaitingForResponse) {
                    this.stopGenerating();
                } else {
                    this.sendMessage();
                }
            });
            this.elements.newSessionBtn.addEventListener('click', () => this.createNewSession());
            if (this.elements.newWindowBtn) {
                this.elements.newWindowBtn.addEventListener('click', () =>
                    this.openNewChatWindow()
                );
            }
            // Ctrl/Cmd+Shift+N — spawn a new chat window pinned to a fresh session
            document.addEventListener('keydown', (e) => {
                if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'n') {
                    e.preventDefault();
                    this.openNewChatWindow();
                }
            });

            // Session search — load all sessions when user starts searching
            this.elements.sessionSearch.addEventListener('input', () => {
                const query = (this.elements.sessionSearch?.value || '').trim();
                if (query && !this._sessionsFullyLoaded) {
                    this.loadSessions(true);
                } else {
                    this.renderSessionList();
                }
            });

            // Lazy-load more sessions on scroll
            this.elements.sessionList?.addEventListener('scroll', () => {
                const el = this.elements.sessionList;
                if (el.scrollTop + el.clientHeight >= el.scrollHeight - 100) {
                    this.loadMoreSessions();
                }
            });

            // Reload slash commands when input is focused (may not have been available at init)
            this.elements.chatInput.addEventListener('focus', () => {
                loadSlashCommands(this.invoke);
            });

            this.elements.settingsBtn.addEventListener('click', async () => {
                await this.invoke('open_settings_window');
            });

            // Paste handler for images
            this.elements.chatInput.addEventListener('paste', (e) =>
                handlePasteEvent(e, this.attachmentManager)
            );

            // Export the current chat to a Markdown file the user picks.
            this.elements.chatExportBtn?.addEventListener('click', () =>
                this.exportChatAsMarkdown()
            );

            // Find in chat: the header's magnifier, Ctrl+F / ⌘F (app/find-bar.js).
            this._setupFindBar();

            // Double-click header title to rename session
            this.elements.chatHeaderTitle.addEventListener('dblclick', () => this.startTitleEdit());
            this.elements.chatHeaderTitleInput.addEventListener('blur', () =>
                this.finishTitleEdit()
            );
            this.elements.chatHeaderTitleInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.finishTitleEdit();
                }
                if (e.key === 'Escape') {
                    this.cancelTitleEdit();
                }
            });

            // Drag-and-drop for files on the main chat area
            setupDragDrop(this.elements.chatMain, this.elements.chatMain, this.attachmentManager);

            // ⌘Z/Ctrl+Z undoes attachments and typing in the order they happened.
            this.composerUndo = installComposerUndo(
                this.elements.chatInput,
                this.attachmentManager,
                { isMac: isMac() }
            );

            // Re-render previews when attachments change
            this.attachmentManager.onChange((attachments) => {
                renderAttachmentPreviews(
                    this.elements.attachmentPreviews,
                    attachments,
                    this.attachmentManager
                );
            });

            // Toolbar: attach file
            this.elements.attachFileBtn.addEventListener('click', () =>
                this.elements.fileInput.click()
            );
            this.elements.fileInput.addEventListener('change', (e) => this.handleFileAttach(e));

            // Toolbar: attach image
            this.elements.attachImageBtn.addEventListener('click', () =>
                this.elements.imageInput.click()
            );
            this.elements.imageInput.addEventListener('change', (e) => this.handleImageAttach(e));

            // Toolbar: model selector
            this.elements.modelSelector.addEventListener('click', () => this.toggleModelDropdown());
            document.addEventListener('click', (e) => {
                if (
                    !this.elements.modelSelector.contains(e.target) &&
                    !this.elements.modelDropdown.contains(e.target)
                ) {
                    this.elements.modelDropdown.style.display = 'none';
                }
            });

            // Image lightbox — click any message image to zoom
            const lightbox = document.getElementById('imageLightbox');
            const lightboxImg = document.getElementById('lightboxImg');

            this.elements.messagesArea.addEventListener('click', (e) => {
                if (e.target.classList.contains('message-attachment-img')) {
                    lightboxImg.src = e.target.src;
                    lightbox.style.display = 'flex';
                }
            });

            lightbox.addEventListener('click', () => {
                lightbox.style.display = 'none';
                lightboxImg.src = '';
            });

            document.addEventListener('keydown', (e) => {
                // Escape — stop speech/TTS, then stop generating, or close lightbox
                if (e.key === 'Escape') {
                    if (lightbox.style.display !== 'none') {
                        lightbox.style.display = 'none';
                        lightboxImg.src = '';
                        return;
                    }
                    if (this.speech?.isActive) {
                        e.preventDefault();
                        this.speech.stop();
                        this.speech.cancelSpeech();
                        return;
                    }
                    if (this.isWaitingForResponse) {
                        e.preventDefault();
                        this.stopGenerating();
                        return;
                    }
                }
                // Ctrl/⌘+N — new session
                if (cmdOrCtrlPressed(e) && e.key === 'n') {
                    e.preventDefault();
                    this.createNewSession();
                    return;
                }
                // Ctrl/⌘+, — open settings
                if (cmdOrCtrlPressed(e) && e.key === ',') {
                    e.preventDefault();
                    this.invoke('open_settings_window');
                    return;
                }
                // Ctrl/⌘+W — hide window
                if (cmdOrCtrlPressed(e) && e.key === 'w') {
                    e.preventDefault();
                    this.appWindow.close();
                    return;
                }
                // Ctrl/⌘+Shift+C — copy last response
                if (cmdOrCtrlPressed(e) && e.shiftKey && e.key === 'C') {
                    e.preventDefault();
                    // While a reply streams, copy the live text; once it
                    // completes, currentStreamingContent is reset, so fall
                    // back to the last finished assistant message.
                    const text =
                        this.currentStreamingContent ||
                        [...(this.messages || [])].reverse().find((m) => m.role === 'assistant')
                            ?.content;
                    if (text) {
                        navigator.clipboard.writeText(text).catch(() => {});
                    }
                    return;
                }
            });
        }
    };
}
