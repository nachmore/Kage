export function createSessionHistoryMixin(dependencies) {
    const {
        renderMarkdown,
        attachmentPreviewHtml,
        sessionImageToDataUrl,
        stripKageTags,
        errLabel,
        t,
        buildRenderQueue,
        formatDuration,
        renderToolSources,
        attachSourceClickHandler,
    } = dependencies;
    return class {
        /**
         * @param {string} sessionId
         * @param {{force?: boolean}} [opts] `force` re-renders the session
         *   even when it's already active (e.g. after the Other Agents view
         *   painted over the transcript). The ACP switch is skipped then —
         *   the backend is already on this session.
         *   `emptyIfNew` shows an empty conversation instead of an error when
         *   the session has nothing on disk yet (the launcher's fresh session).
         */
        async selectSession(sessionId, { force = false, emptyIfNew = false } = {}) {
            const sameSession = sessionId === this.activeSessionId;
            if (sameSession && !force) return;

            // A view change: whatever was in flight for the old view (a
            // selection, a New Chat, a paint, a pin read) is superseded, and
            // this one is in turn superseded by the next event that changes
            // what the window shows or starts a turn in it.
            const gen = this._beginViewChange();
            try {
                await this._runSelection(sessionId, gen, { sameSession, emptyIfNew });
            } finally {
                this._endViewChange(gen);
            }
        }

        /** selectSession's transcript, stream attach and switch, under `gen`. */
        async _runSelection(sessionId, gen, { sameSession, emptyIfNew }) {
            // Overlapping view changes resolve their IPCs in any order: a
            // superseded one bails instead of painting its transcript,
            // pinning or adopting its id over the newer one.
            const isStale = () => !this._viewIs(gen) || this.activeSessionId !== sessionId;

            // Switching AWAY from a mid-stream session: detach the viewport
            // without touching the turn. The agent keeps working; the
            // registry keeps its 'streaming' badge; the backend accumulator
            // keeps the text for switch-back. Only the window-local render
            // state is dropped.
            if (this.isWaitingForResponse) {
                this.hideTypingIndicator();
                this.currentStreamingMessage = null;
                this.currentStreamingContent = '';
                this.isWaitingForResponse = false;
                // Drop stop-mode; the forced same-session path below may
                // return without touching the input again.
                this.updateInputState();
            }

            // Mark as seen (removes the "new" indicator)
            this._seenSessionIds.add(sessionId);

            this.activeSessionId = sessionId;
            if (!sameSession) {
                // The old pin is no longer ours. Re-set once the new session
                // is pinned (_onSessionSwitched).
                this.currentAcpSessionId = null;
            }
            // Entering the session consumes its unread badge (if any).
            this.streamRegistry.markRead(sessionId);
            this.renderSessionList();

            // Clear any previous error
            this.elements.errorContainer.innerHTML = '';
            // and a finished sign-in's status (one still going stays).
            this._clearAgentSignInSlot?.();

            // Hide/show permission modal based on which session is active
            if (window.ChatPermissions) {
                window.ChatPermissions.onSessionSwitch(sessionId);
            }

            // Load and display session messages from files immediately
            let rendered = Promise.resolve();
            try {
                const sessionData = await this.invoke('load_session', { sessionId });
                if (isStale()) return;
                this._transcriptOf = sessionId;
                rendered = this.displaySession(sessionData);
            } catch (error) {
                if (isStale()) return;
                if (emptyIfNew) {
                    console.log('[CHAT] Session not on disk yet, showing it empty:', sessionId);
                    this._transcriptOf = sessionId;
                    this.elements.messagesArea.innerHTML = `<div class="message-placeholder">${t('chat.placeholder.continue')}</div>`;
                } else {
                    console.error('Failed to load session files:', error);
                    this.showError(errLabel(t('chat.error.failed_load_session'), error));
                }
            }

            // A "streaming" mark can outlive any turn: a chunk or tool update
            // that wasn't part of one (e.g. around a session reload after an
            // update) marks the session live and nothing ever completes it.
            // Ask the backend before attaching, so the window doesn't sit on
            // a typing indicator and a Stop button for a turn that isn't there.
            if (
                this.streamRegistry.isStreaming(sessionId) &&
                !(await this._turnInFlight(sessionId))
            ) {
                if (isStale()) return;
                console.warn(
                    '[CHAT] No turn in flight on',
                    sessionId,
                    '- clearing a stale streaming mark'
                );
                this.streamRegistry.fail(sessionId);
                this.renderSessionList();
            }
            if (isStale()) return;

            // Mid-stream switch-in: the session is already live in the agent
            // process — do NOT `switch_acp_session` (its session/load would
            // both be redundant and drop live chunks while the replay guard
            // is up). Pin the window, re-attach to the stream, and render
            // the text streamed so far from the backend accumulator.
            if (this.streamRegistry.isStreaming(sessionId)) {
                this.currentAcpSessionId = sessionId;
                this._pinWindow(sessionId);
                // History renders in rAF batches; attaching before the last
                // batch lands would bury the live bubble mid-transcript.
                await rendered;
                if (isStale()) return;
                await this._attachToLiveStream(sessionId, isStale);
                if (isStale()) return;
                this.isConnected = true;
                this.updateConnectionStatus();
                this.elements.chatInput.disabled = false;
                this.elements.chatInput.placeholder = t('chat.placeholder.type_message');
                this.elements.sendBtn.disabled = false;
                return;
            }

            // Forced re-render of the already-active session: don't churn
            // switch_acp_session if the backend is already pinned for this
            // view (`currentAcpSessionId` is nulled on every transition and
            // only re-set once a pin lands). A switch to it still in flight
            // is shared (_switchAcpSession): this selection, which
            // superseded the one that started it, applies its result.
            if (sameSession && this.currentAcpSessionId) return;

            // Show connecting state in the input
            this.elements.chatInput.disabled = true;
            this.elements.chatInput.placeholder = t('chat.placeholder.connecting');
            this.elements.sendBtn.disabled = true;

            try {
                const adoptedId = await this._switchAcpSession(sessionId);
                if (isStale()) {
                    // The backend pinned this window to `adoptedId`; the
                    // window shows another session now.
                    this._supersededPin(adoptedId);
                    return;
                }
                console.log('ACP session switched to:', adoptedId);
                this._onSessionSwitched(adoptedId);
            } catch (error) {
                // A superseded failure must not lock the input of the newer
                // view, nor show its error there.
                if (isStale()) return;
                console.error('Failed to switch ACP session:', error);
                this._onSessionSwitchFailed(sessionId, error);
            }
        }

        /** The window's session `id` is set up: ready to send. */
        _onSessionSwitched(id) {
            this._setupFailedSessionId = null;
            this.currentAcpSessionId = id;
            this.isConnected = true;
            this.updateConnectionStatus();
            this.elements.chatInput.disabled = false;
            this.elements.chatInput.placeholder = t('chat.placeholder.type_message');
            this.elements.sendBtn.disabled = false;
            this.elements.chatInput.focus();
        }

        /**
         * Switching to `sessionId` failed with `error`: show why (a
         * signed-out agent's error offers Sign in, which switches again
         * after it) and keep the input off.
         *
         * The backend keeps the window pinned to the session it had (a
         * refused switch pins nothing), one that is set up, and the window
         * never pins `sessionId` while it isn't (`_setupFailedSessionId`,
         * _repinWindowSession), nor holds any session as its own while it
         * shows `sessionId`: `currentAcpSessionId` goes back to null (an
         * older id a focus refresh read meanwhile included), and
         * loadCurrentSessionId doesn't read the pin into it. A prompt the
         * backend sends for the window on its pin (inline assist's open in
         * chat) must not go to a session the agent never loaded. That
         * prompt names the session it went to (initial_message), and the
         * window shows it.
         */
        _onSessionSwitchFailed(sessionId, error) {
            if (this.activeSessionId === sessionId) {
                this._setupFailedSessionId = sessionId;
                this.currentAcpSessionId = null;
            }
            const msg = this.formatError(error);
            const isLocked =
                msg.includes('active in another process') || msg.includes('Session is active');
            if (isLocked) {
                const pidMatch = msg.match(/PID\s+(\d+)/);
                this.showSessionLocked(sessionId, pidMatch ? pidMatch[1] : null);
            } else {
                this._showSessionSetupError(msg, error, {
                    sessionId,
                    retry: (outcome) => this._retrySessionSwitch(sessionId, outcome),
                });
            }
            this.isConnected = false;
            this.updateConnectionStatus();
            // Keep input disabled on session error
            this.elements.chatInput.disabled = true;
            this.elements.chatInput.placeholder = isLocked
                ? t('chat.placeholder.session_readonly')
                : t('chat.placeholder.session_unavailable');
            this.elements.sendBtn.disabled = true;
        }

        /**
         * After a restart (sign-in or Reconnect) under a failed switch to
         * `sessionId`: use the session the restart reloaded, else switch
         * again. Resolves to the session id (null when the window moved on);
         * a failure is shown again and thrown.
         */
        async _retrySessionSwitch(sessionId, outcome) {
            if (outcome?.sessionReloaded && outcome.sessionId) {
                // reconnect_acp loaded it and pinned the window to it.
                this._adoptReconnectSession(outcome.sessionId);
                this._onSessionSwitched(this.activeSessionId);
                return this.activeSessionId;
            }
            const gen = this._viewGen;
            const moved = () => !this._viewIs(gen) || this.activeSessionId !== sessionId;
            try {
                const id = await this._switchAcpSession(sessionId);
                if (moved()) {
                    this._supersededPin(id);
                    return null;
                }
                this._onSessionSwitched(id);
                return id;
            } catch (error) {
                console.error('Failed to switch ACP session again:', error);
                if (!moved()) this._onSessionSwitchFailed(sessionId, error);
                throw error;
            }
        }

        /**
         * Re-attach the viewport to a turn that's already in flight on
         * `sessionId`. Seeds the transcript with the user prompt that started
         * the turn and the streaming message with the text streamed so far
         * (both peeked from the backend — disk only has completed turns) plus
         * any tool chips the registry tracked while the session was
         * backgrounded, then lets the normal chunk stream continue rendering
         * from that point.
         */
        async _attachToLiveStream(sessionId, isStale = () => false) {
            // Restore tool chips tracked while backgrounded.
            const entry = this.streamRegistry.get(sessionId);
            if (entry) {
                this.toolUsages = entry.toolUsages;
                this.toolSources = entry.toolSources;
                this._toolCallIds = entry._toolCallIds;
                this._sourceDomains = entry._sourceDomains;
            }

            let snapshot = '';
            let prompt = null;
            try {
                const peek = await this.invoke('get_session_stream_snapshot', { sessionId });
                snapshot = peek?.text || '';
                prompt = peek?.prompt || null;
            } catch (e) {
                console.warn('[chat] stream snapshot failed, attaching empty:', e);
            }

            // The stream may have completed while we awaited the snapshot —
            // the accumulator is evicted on MESSAGE_COMPLETE, and our
            // complete listener consumed the registry entry. displaySession
            // already painted the final text from disk in that case.
            if (!this.streamRegistry.isStreaming(sessionId)) return;
            // The user may have switched elsewhere during the snapshot await.
            if (isStale()) return;

            // The user's own message isn't on disk until the turn completes —
            // paint it from the in-flight record so switching away and back
            // mid-turn doesn't make the prompt vanish.
            const promptText = prompt ? this.appendPromptContext(prompt) : '';
            if (promptText) {
                this.elements.messagesArea.appendChild(
                    this.createMessageElement('user', promptText)
                );
            }

            // The backend accumulator runs AHEAD of the emitted chunk stream
            // (accumulate happens before the batcher flush), so the first
            // chunk after attach can duplicate the snapshot's tail. The
            // chunk listener trims that overlap once.
            this._trimNextChunkOverlap = true;
            this.currentStreamingContent = snapshot;
            this.isWaitingForResponse = true;
            this._streamStartTime = entry?.startedAt || Date.now();
            this.updateInputState();
            this.currentStreamingMessage = this.createMessageElement('assistant', '');
            this.elements.messagesArea.appendChild(this.currentStreamingMessage);
            if (snapshot) {
                const contentDiv = this.currentStreamingMessage.querySelector('.message-content');
                renderMarkdown(snapshot, contentDiv, true);
            } else {
                this.showTypingIndicator();
            }
            this.scrollToBottom(true);
        }

        /**
         * Whether the backend has a turn running on `sessionId`. When it
         * can't say (an older backend, or the call failed), assume it does:
         * that keeps today's behaviour of attaching to the stream.
         */
        async _turnInFlight(sessionId) {
            try {
                const peek = await this.invoke('get_session_stream_snapshot', { sessionId });
                return peek?.inFlight !== false;
            } catch {
                return true;
            }
        }

        // ── View generation ──
        //
        // `_viewGen` is bumped by every event that changes what the window
        // shows or starts a turn in it: a selection, New Chat, the
        // bootstrap, the current session's paint, open in chat
        // (initial_message, initial_message_session), the floating mirror's
        // turn, a local send (startStreaming), a migration or recovery the
        // window adopts, and the sign-in's own session changes. Every async
        // continuation that writes `activeSessionId` / `currentAcpSessionId`,
        // pins the window, paints a transcript or header, or reads the
        // backend pin captures it before its await and applies its result
        // only while it is unchanged; a superseded result changes nothing
        // (_supersededPin pins the window back to what it shows).

        /** Bump the view generation (see above) and return it. */
        _bumpViewGen() {
            this._viewGen = (this._viewGen || 0) + 1;
            return this._viewGen;
        }

        /** Whether nothing changed the view since `gen` was taken. */
        _viewIs(gen) {
            return (gen || 0) === (this._viewGen || 0);
        }

        /**
         * A view change with async work to come (a selection, New Chat,
         * the bootstrap, the current session's paint): bumps the
         * generation, and until _endViewChange (or the next bump) it is
         * pending: sendMessage refuses (the change would paint over the
         * turn), the backend pin isn't read, and open in chat or a floating
         * turn supersedes it (_showTurnSession) instead of landing in it.
         */
        _beginViewChange() {
            const gen = this._bumpViewGen();
            this._viewPending = gen;
            return gen;
        }

        /** The view change `gen` (_beginViewChange) is done. */
        _endViewChange(gen) {
            if (this._viewPending === gen) this._viewPending = null;
        }

        /** Whether the latest view change still has async work under way. */
        _viewChangePending() {
            return this._viewPending != null && this._viewIs(this._viewPending);
        }

        /**
         * Track `promise`, a change of the backend's window → session pin
         * (switch_acp_session, set_window_session), so a pin read that
         * overlaps it is discarded (loadCurrentSessionId).
         */
        _pinChange(promise) {
            this._pinsInFlight = (this._pinsInFlight || 0) + 1;
            this._pinGen = (this._pinGen || 0) + 1;
            const settle = () => {
                this._pinsInFlight--;
            };
            return Promise.resolve(promise).then(
                (value) => {
                    settle();
                    return value;
                },
                (error) => {
                    settle();
                    throw error;
                }
            );
        }

        /** Whether no pin change is in flight (see _pinChange). */
        _pinsSettled() {
            return !this._pinsInFlight;
        }

        /**
         * `switch_acp_session` to `sessionId` (null: a new session), which
         * pins the window to the session it answers with. A switch to the
         * session the latest one in flight is for is shared, not sent again:
         * a forced re-render of a session whose selection it superseded
         * applies that switch's result.
         */
        _switchAcpSession(sessionId) {
            const latest = this._pendingSwitch;
            if (sessionId && latest?.sessionId === sessionId) return latest.promise;
            const promise = this._pinChange(this.invoke('switch_acp_session', { sessionId }));
            const entry = { sessionId, promise };
            this._pendingSwitch = entry;
            const clear = () => {
                if (this._pendingSwitch === entry) this._pendingSwitch = null;
            };
            promise.then(clear, clear);
            return promise;
        }

        /** Pin the backend window → session map to `sessionId`. */
        _pinWindow(sessionId) {
            this._pinChange(
                this.invoke('set_window_session', {
                    label: this.windowLabel,
                    sessionId,
                })
            ).catch(() => {});
        }

        /**
         * A superseded switch landed: the backend pinned the window to
         * `landedId`. Where that is not what the window shows, pin it back
         * (_repinWindowSession).
         */
        _supersededPin(landedId) {
            if (landedId !== this.activeSessionId) this._repinWindowSession();
        }

        /**
         * Re-pin the backend window→session map to the current view, unless
         * the window's switch to it was refused (_onSessionSwitchFailed):
         * the backend then keeps the session it has pinned, which is set up.
         * Nor while the latest switch is for that session: it pins the
         * window when it lands, and if it is refused the pin must stay on
         * the session that is set up.
         */
        _repinWindowSession() {
            const sid = this.activeSessionId;
            if (!sid) return;
            if (sid === this._setupFailedSessionId) return;
            if (this._pendingSwitch?.sessionId === sid) return;
            // A view change still under way (a selection loading its
            // history, before its own switch has even started) pins the
            // window itself when it lands; pinning now could pin a session
            // whose switch is then refused.
            if (this._viewChangePending()) return;
            this._pinWindow(sid);
        }

        /**
         * Stop an in-flight batched history render and settle its promise
         * (so awaiters don't hang on a render that will never finish).
         */
        _cancelDisplaySessionRender() {
            if (this._displaySessionRafId) {
                cancelAnimationFrame(this._displaySessionRafId);
                this._displaySessionRafId = null;
            }
            this._displaySessionFinish = null;
            const resolve = this._displaySessionResolve;
            this._displaySessionResolve = null;
            resolve?.();
        }

        /**
         * Render what is left of an in-flight batched history render now,
         * so a message appended next (a prompt, its reply) lands after the
         * whole transcript, not between its batches.
         */
        _finishDisplaySessionRender() {
            this._displaySessionFinish?.();
        }

        /**
         * Render a session transcript. Returns a promise that resolves once
         * the last rAF batch has landed (or the render is superseded).
         */
        displaySession(sessionData) {
            // Callers check their view generation before painting (their
            // load_session answer may be superseded); the batches below
            // check it too.
            // Cancel any previous in-flight batch render before clearing the
            // area, so its remaining batches can't append into this view.
            this._cancelDisplaySessionRender();
            // Loading/switching a session starts the user at the bottom.
            this._autoScrollEnabled = true;
            this.messages = [];
            // The last session's unrendered head goes with its transcript.
            this._earlierHistory = null;
            this.elements.messagesArea.innerHTML = '';
            this.toolSources = [];
            this.toolUsages = [];
            this._toolCallIds = new Set();
            this._sourceDomains = new Set();
            const timestamps = sessionData.message_timestamps || {};
            const durations = sessionData.message_durations || {};

            if (!sessionData.messages || sessionData.messages.length === 0) {
                this.elements.messagesArea.innerHTML = `<div class="message-placeholder">${t('chat.placeholder.empty_session')}</div>`;
                return Promise.resolve();
            }

            // Phase 1: parse messages into lightweight render instructions (no DOM work)
            const fullQueue = this._buildRenderQueue(sessionData.messages, timestamps, durations);

            if (fullQueue.length === 0) {
                this.elements.messagesArea.innerHTML = `<div class="message-placeholder">${t('chat.placeholder.empty_session')}</div>`;
                return Promise.resolve();
            }

            // Cap the initial render: a long session (hundreds–thousands of
            // turns) would otherwise materialize the whole transcript in the
            // DOM — unbounded memory/layout cost, each assistant message
            // paying markdown/Prism/mermaid parsing. Older items render on
            // demand via the "load earlier" affordance.
            const INITIAL_RENDER_CAP = 100;
            let renderQueue = fullQueue;
            if (fullQueue.length > INITIAL_RENDER_CAP) {
                const hiddenItems = fullQueue.slice(0, fullQueue.length - INITIAL_RENDER_CAP);
                renderQueue = fullQueue.slice(fullQueue.length - INITIAL_RENDER_CAP);
                this._appendLoadEarlierButton(hiddenItems);
            }

            // Phase 2: render in batches to avoid blocking the main thread
            const BATCH_SIZE = 10;
            let idx = 0;
            let resolveRender;
            const done = new Promise((resolve) => {
                resolveRender = resolve;
            });
            this._displaySessionResolve = resolveRender;

            const settle = () => {
                if (this._displaySessionFinish === finish) this._displaySessionFinish = null;
                if (this._displaySessionResolve === resolveRender) {
                    this._displaySessionResolve = null;
                }
                resolveRender();
            };
            // A turn is starting (_finishDisplaySessionRender): the rest of
            // the history goes in now, with no suggestion chips under it.
            const finish = () => {
                if (this._displaySessionRafId) {
                    cancelAnimationFrame(this._displaySessionRafId);
                    this._displaySessionRafId = null;
                }
                for (; idx < renderQueue.length; idx++) {
                    this._renderQueueItem(renderQueue[idx]);
                }
                settle();
            };
            this._displaySessionFinish = finish;

            // A view change since (a selection, New Chat, a turn starting:
            // _showTurnSession and startStreaming finish a render they keep
            // first) stops the batches: the rest, and the header and chips
            // at the end, are no longer this view's.
            const gen = this._viewGen;
            const renderBatch = () => {
                if (!this._viewIs(gen)) {
                    this._displaySessionRafId = null;
                    settle();
                    return;
                }
                const end = Math.min(idx + BATCH_SIZE, renderQueue.length);
                for (; idx < end; idx++) {
                    this._renderQueueItem(renderQueue[idx]);
                }
                if (idx < renderQueue.length) {
                    this._displaySessionRafId = requestAnimationFrame(renderBatch);
                } else {
                    this._displaySessionRafId = null;
                    // All messages rendered — finalize
                    const session = this.sessions.find(
                        (s) => s.session_id === this.activeSessionId
                    );
                    if (session) {
                        this.elements.chatHeaderTitle.textContent =
                            stripKageTags(session.title) || t('chat.session.fallback_title');
                    }
                    this.scrollToBottom(true);
                    // Mid-stream: chips belong after the live reply, which
                    // MESSAGE_COMPLETE will add — not above the bubble.
                    const live =
                        this.isWaitingForResponse ||
                        this.streamRegistry?.isStreaming(this.activeSessionId);
                    if (this.messages.length > 0 && !live) {
                        this.showSuggestionChips();
                    }
                    settle();
                }
            };

            // Update header title immediately (don't wait for batches)
            const session = this.sessions.find((s) => s.session_id === this.activeSessionId);
            if (session) {
                this.elements.chatHeaderTitle.textContent =
                    stripKageTags(session.title) || t('chat.session.fallback_title');
            }

            renderBatch();
            return done;
        }

        /**
         * Prepend a "load earlier messages" button holding the un-rendered
         * head of the transcript. Clicking renders those items above the
         * existing ones, preserving the scroll position.
         */
        _appendLoadEarlierButton(hiddenItems) {
            const area = this.elements.messagesArea;
            const btn = document.createElement('button');
            btn.className = 'load-earlier-btn';
            btn.textContent = t('chat.transcript.load_earlier', { count: hiddenItems.length });
            const earlier = { items: hiddenItems, button: btn, area };
            btn.addEventListener('click', () => this._renderEarlierMessages(earlier));
            this._earlierHistory = earlier;
            area.appendChild(btn);
        }

        /**
         * The transcript's unrendered head (`{ items }`, render queue items
         * with `type` and `text`) while its "load earlier" button is on
         * screen, else null. Find in chat counts its matches.
         */
        earlierHistory() {
            const earlier = this._earlierHistory;
            if (!earlier) return null;
            if (earlier.button.parentNode !== this.elements.messagesArea) {
                // Its transcript was replaced (New Chat, Other Agents): let it go.
                if (!earlier.button.isConnected) this._earlierHistory = null;
                return null;
            }
            return earlier;
        }

        /**
         * Render the transcript's unrendered head now, as its button does.
         * Returns whether there was one.
         */
        loadEarlierMessages() {
            const earlier = this.earlierHistory();
            if (!earlier) return false;
            this._renderEarlierMessages(earlier);
            return true;
        }

        /**
         * Render `earlier`'s items above the existing ones, preserving the
         * scroll position.
         */
        _renderEarlierMessages(earlier) {
            const { items, button, area } = earlier;
            if (!button.isConnected) return;
            button.remove();
            if (this._earlierHistory === earlier) this._earlierHistory = null;
            // Render into a detached holder (the render helpers append to
            // this.elements.messagesArea, so point it at the holder for
            // the duration), then prepend the results in order.
            const holder = document.createElement('div');
            const prevMessages = this.messages;
            this.messages = [];
            this.elements.messagesArea = holder;
            try {
                for (const item of items) {
                    this._renderQueueItem(item);
                }
            } finally {
                this.elements.messagesArea = area;
            }
            // Keep this.messages in transcript order.
            this.messages = [...this.messages, ...prevMessages];
            const prevScrollHeight = area.scrollHeight;
            area.prepend(...holder.childNodes);
            // Hold the viewport on the message the user was looking at, at
            // once (smooth, find in chat's next scroll would misread it).
            const behavior = area.style.scrollBehavior;
            area.style.scrollBehavior = 'auto';
            area.scrollTop += area.scrollHeight - prevScrollHeight;
            area.style.scrollBehavior = behavior;
        }

        /**
         * Parse session messages into a lightweight render queue.
         * No DOM work — just data extraction.
         */
        _buildRenderQueue(messages, timestamps, durations) {
            return buildRenderQueue(messages, timestamps, durations, sessionImageToDataUrl);
        }

        /**
         * Render a single item from the render queue into the DOM.
         */
        _renderQueueItem(item) {
            switch (item.type) {
                case 'steering': {
                    const steeringEl = this.createSteeringSection((contentEl) =>
                        renderMarkdown(item.text, contentEl)
                    );
                    this.elements.messagesArea.appendChild(steeringEl);
                    break;
                }
                case 'steering_ack': {
                    const lastSteering = this.elements.messagesArea.querySelector(
                        '.steering-message:last-of-type'
                    );
                    if (lastSteering) {
                        const ackEl = document.createElement('div');
                        ackEl.className = 'steering-ack';
                        ackEl.textContent = '↩ ' + item.text;
                        lastSteering.querySelector('.steering-body').appendChild(ackEl);
                    }
                    break;
                }
                case 'user':
                    this.addMessageFromHistory('user', item.text, item.snapshots, item.meta);
                    break;
                case 'assistant':
                    this.addMessageFromHistory('assistant', item.text, null, item.meta, item.tools);
                    break;
            }
        }

        /**
         * `tools` (assistant only): the response's tool calls rebuilt from
         * the session log (`{ toolUsages, toolSources }`, see
         * shared/tool-call-history.js) — drawn as the same chip row a live
         * response gets.
         */
        addMessageFromHistory(role, text, imageSnapshots, meta, tools = null) {
            // Injected context goes in its own section, ahead of the bubble.
            const displayText = role === 'user' && text ? this.appendPromptContext(text) : text;
            const msgEl = this.createMessageElement(role, '');
            const contentDiv = msgEl.querySelector('.message-content');
            if (role === 'assistant') {
                if (text) renderMarkdown(text, contentDiv);
                const usages = tools?.toolUsages || [];
                const sources = tools?.toolSources || [];
                if (usages.length || sources.length) {
                    const sourcesEl = document.createElement('div');
                    sourcesEl.className = 'tool-sources';
                    contentDiv.appendChild(sourcesEl);
                    // Drawn whole: a command the agent's sandbox blocked
                    // opens its list so the notice shows (live turns do it
                    // when the turn ends).
                    renderToolSources(sourcesEl, usages, sources, { revealSandboxBlocked: true });
                    attachSourceClickHandler(sourcesEl, this.invoke);
                }
            } else {
                if (displayText) contentDiv.textContent = displayText;
            }
            if (imageSnapshots && imageSnapshots.length > 0) {
                contentDiv.insertAdjacentHTML('beforeend', attachmentPreviewHtml(imageSnapshots));
            }
            // Set timestamp and duration from session metadata
            if (meta) {
                const ts = msgEl.querySelector('.msg-timestamp');
                if (ts && meta.timestamp) {
                    const date = new Date(meta.timestamp);
                    if (!Number.isNaN(date)) {
                        let label = date.toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                        });
                        if (role === 'assistant' && meta.durationSecs) {
                            label += ` (${this._formatDuration(meta.durationSecs)})`;
                        }
                        ts.textContent = label;
                    }
                }
            }
            this.elements.messagesArea.appendChild(msgEl);
            // A tools-only reply has no text to export, copy or read back.
            if (text || role !== 'assistant') this.messages.push({ role, content: text });
        }

        _formatDuration(totalSecs) {
            return formatDuration(totalSecs);
        }

        /**
         * Spawn a new peer chat window pinned to a fresh session. Different
         * from `createNewSession`, which swaps the *current* window's
         * session in place.
         */
    };
}
