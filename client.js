window.__ModuleLoader__.load({
  id: "dsh-session-call",
  /**
   * Client half of the cross-session call channel: the **UI plane** of
   * DESIGN.md §1.1/§4.2.
   *
   * Why this half exists: the model plane (`followup`) only reaches a callee at
   * its *next* turn, and a callee that is mid-turn may be minutes away
   * (§1.3 boundary 2). The ring, the countdown, the accept/reject buttons and
   * the in-call chip therefore must not depend on the callee's model — they read
   * Host state directly.
   *
   * Transport (the part that used to be a guess): a browser cannot reach the
   * Host's in-process `sessionCall` service, so this half talks through the
   * plugin's Typert face — `ctx.remote.$mount(TYPERT_REMOTE)` then
   * `ctx.get("remote.sessionCall")`, the same shape `dsh-message-edit` uses.
   * Rings arrive by **bounded polling** of `sessionCall.state(sessionId)`
   * (800 ms while something is pending, a 5 s heartbeat when idle) rather than by
   * server push: that keeps the human-side compensation independent of both the
   * callee's model and any new push channel.
   *
   * Identity: the slot's `inject: (sessionId) => ({sessionId})` is the only
   * source of "which session am I" — this module never reads `ctx.sessions`
   * before injection, and carries no global fallback.
   *
   * Layout: pure reducer + selectors (no React, no DSH imports, exercised by
   * `test/smoke.mjs`), thin React views over that state, and `apply()` which
   * mounts the face, starts the poll and registers the slots. Everything with a
   * side effect lives inside `apply` and is returned to `ctx.effect`.
   */
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    /** Locale namespace for every visible string (ui-plugin.md). */
    const NS = "session-call";
    /** Slot candidates from DESIGN.md §4.2 — resolved at runtime, never assumed. */
    // Slot choice is a correctness matter, not cosmetics: an occupant receives
    // its Session identity through the slot's `inject`, and a root-scope slot
    // (`shell.overlay`) has none — `noteSession(undefined)` then never starts a
    // poll, so the banner renders empty forever. Both seats below are
    // session-scoped, which is what carries `sessionId` into the component.
    const RING_SLOT = "conversation.input.overlay";
    const DOCK_SLOT = "conversation.composer.dock";
    /** Poll cadence: fast while a call needs attention, slow when idle. */
    const POLL_ACTIVE_MS = 800;
    const POLL_IDLE_MS = 5000;
    /** How often the countdown re-renders while a call is ringing. */
    const TICK_MS = 1000;

    /**
     * The client side of the Typert face declared in `lib/typert.host.js`.
     *
     * Every descriptor carries a `result` codec — the gateway reads
     * `descriptor.result.mode` and the reply is decoded through it, so a Host
     * answer that does not match the declared shape fails at the boundary
     * instead of flowing into the view as `undefined`.
     */
    const TYPERT_REMOTE = {
      package: "dsh-session-call",
      descriptors: [
        {
          id: "dsh-session-call#sessionCall/state",
          service: "sessionCall",
          namespace: "sessionCall",
          method: "state",
          invocation: { kind: "direct" },
          parameters: [{ name: "sessionId", wire: "sessionId", source: "json", codec: stringCodec() }],
          result: stateCodec(),
        },
        {
          id: "dsh-session-call#sessionCall/answer",
          service: "sessionCall",
          namespace: "sessionCall",
          method: "answer",
          invocation: { kind: "direct" },
          parameters: [
            { name: "sessionId", wire: "sessionId", source: "json", codec: stringCodec() },
            { name: "callId", wire: "callId", source: "json", codec: stringCodec() },
            { name: "decision", wire: "decision", source: "json", codec: stringCodec() },
            { name: "reason", wire: "reason", source: "json", codec: optionalStringCodec() },
          ],
          result: transitionCodec(),
        },
        {
          id: "dsh-session-call#sessionCall/send",
          service: "sessionCall",
          namespace: "sessionCall",
          method: "send",
          invocation: { kind: "direct" },
          parameters: [
            { name: "sessionId", wire: "sessionId", source: "json", codec: stringCodec() },
            { name: "callId", wire: "callId", source: "json", codec: stringCodec() },
            { name: "text", wire: "text", source: "json", codec: stringCodec() },
          ],
          result: transitionCodec(),
        },
        {
          id: "dsh-session-call#sessionCall/hangup",
          service: "sessionCall",
          namespace: "sessionCall",
          method: "hangup",
          invocation: { kind: "direct" },
          parameters: [
            { name: "sessionId", wire: "sessionId", source: "json", codec: stringCodec() },
            { name: "callId", wire: "callId", source: "json", codec: stringCodec() },
            { name: "reason", wire: "reason", source: "json", codec: optionalStringCodec() },
          ],
          result: transitionCodec(),
        },
      ],
    };

    /**
     * Minimal strict codec for the client face (mirrors the host codecs).
     * @returns {object} codec.
     */
    function stringCodec() {
      const check = (value) => {
        if (typeof value !== "string") throw new TypeError("expected string");
        return value;
      };
      return { mode: "strict", create: () => check, schema: check, encode: check, decode: check };
    }

    /**
     * Result codec for `state()`: a snapshot with a calls array and counters.
     * @returns {object} codec with `decode`.
     */
    function stateCodec() {
      const check = (value) => {
        if (value === null || typeof value !== "object") throw new TypeError("expected a state snapshot");
        if (!Array.isArray(value.calls)) throw new TypeError("expected a calls array");
        if (!Number.isSafeInteger(value.unread)) throw new TypeError("expected an unread total");
        return value;
      };
      return { mode: "strict", typeSymbol: "SessionCallSnapshot", create: () => check, decode: check };
    }

    /**
     * Result codec for a transition acknowledgement.
     * @returns {object} codec with `decode`.
     */
    function transitionCodec() {
      const check = (value) => {
        if (value === null || typeof value !== "object") throw new TypeError("expected a transition result");
        if (typeof value.callId !== "string" || value.callId === "") throw new TypeError("expected callId");
        if (typeof value.state !== "string" || value.state === "") throw new TypeError("expected a state");
        return value;
      };
      return { mode: "strict", typeSymbol: "CallTransition", create: () => check, decode: check };
    }

    /**
     * Optional string codec: absent means "not provided".
     * @returns {object} codec.
     */
    function optionalStringCodec() {
      const check = (value) => {
        if (value !== undefined && typeof value !== "string") throw new TypeError("expected string or undefined");
        return value;
      };
      return { mode: "strict", create: () => check, schema: check, encode: check, decode: check };
    }

    // ------------------------------------------------------------ pure state

    /**
     * Empty view state: calls keyed by `callId`, in arrival order.
     * @returns {{calls: object, order: string[]}} state.
     */
    function createUiState() {
      return { calls: {}, order: [], unread: 0 };
    }

    /**
     * Fold one Host push event into the view state.
     *
     * Message events for an unknown call are dropped on purpose: an event with
     * no `call/state` predecessor belongs to a call this client never joined
     * (a stale tab), and inventing an entry for it would show a phantom call.
     * @param {{calls: object, order: string[]}} state - previous state.
     * @param {object} event - `call/state` or `call/message`.
     * @returns {{calls: object, order: string[]}} next state.
     */
    function applyEvent(state, event) {
      if (event === null || typeof event !== "object") return state;
      const callId = event.callId;
      if (typeof callId !== "string" || callId === "") return state;
      const previous = state.calls[callId];

      if (event.type === "call/state") {
        const base = previous ?? { callId, messages: [], unread: 0, role: event.role, at: event.at };
        const next = {
          ...base,
          callId,
          role: event.role ?? base.role,
          state: event.state,
          peer: event.peer ?? base.peer,
          at: event.at ?? base.at,
        };
        if (event.outcome !== undefined) next.outcome = event.outcome;
        if (event.state === "ringing") {
          if (event.ringExpiresAt !== undefined) next.ringExpiresAt = event.ringExpiresAt;
          if (event.offer !== undefined) next.offer = event.offer;
        } else {
          // Leaving `ringing` clears the countdown so no stale timer survives.
          delete next.ringExpiresAt;
        }
        if (previous === undefined) state.order.push(callId);
        return { calls: { ...state.calls, [callId]: next }, order: state.order, unread: state.unread };
      }

      if (event.type === "call/message") {
        if (previous === undefined) return state;
        const message = { seq: event.seq, from: event.from, text: event.text, at: event.at };
        const messages = [...previous.messages, message];
        // Unread counts what the *other* side said, so the chip badge matches
        // what `call_list` reports for this participant.
        const unread = event.from === previous.role ? previous.unread : previous.unread + 1;
        return {
          calls: { ...state.calls, [callId]: { ...previous, messages, unread } },
          order: state.order,
          unread: state.unread + (event.from === previous.role ? 0 : 1),
        };
      }

      return state;
    }

    /**
     * Replace the view with a `sessionCall.state()` snapshot.
     *
     * Polling is the transport, so the snapshot is authoritative for *which*
     * calls exist and their state; message transcripts are merged by `seq` to
     * keep any message that arrived between the poll and the render.
     * @param {{calls: object, order: string[]}} state - previous state.
     * @param {{calls: Array<object>}} snapshot - poll answer.
     * @returns {{calls: object, order: string[], unread: number}} next state.
     */
    function mergeSnapshot(state, snapshot) {
      if (snapshot === null || typeof snapshot !== "object" || !Array.isArray(snapshot.calls)) return state;
      const calls = {};
      const order = [];
      for (const row of snapshot.calls) {
        if (row === null || typeof row !== "object" || typeof row.callId !== "string") continue;
        const previous = state.calls[row.callId];
        const merged = [];
        const seen = new Set();
        for (const message of previous?.messages ?? []) {
          merged.push(message);
          seen.add(message.seq);
        }
        for (const message of row.messages ?? []) {
          if (seen.has(message.seq)) continue;
          merged.push({ seq: message.seq, from: message.from, text: message.text, at: message.at });
          seen.add(message.seq);
        }
        merged.sort((a, b) => a.seq - b.seq);
        const entry = {
          callId: row.callId,
          role: row.role,
          peer: row.peer,
          state: row.state,
          messages: merged,
          unread: row.unread ?? 0,
          at: previous?.at,
        };
        if (row.ringExpiresAt !== undefined) entry.ringExpiresAt = row.ringExpiresAt;
        if (previous?.outcome !== undefined) entry.outcome = previous.outcome;
        calls[row.callId] = entry;
        order.push(row.callId);
      }
      // Keep terminal calls the snapshot no longer lists, so a "已挂断" chip can
      // still render its last state until the user dismisses it.
      for (const callId of state.order) {
        if (calls[callId] !== undefined) continue;
        const previous = state.calls[callId];
        if (previous === undefined) continue;
        calls[callId] = previous;
        order.push(callId);
      }
      const unread = order.reduce((total, callId) => total + (calls[callId].unread ?? 0), 0);
      return { calls, order, unread };
    }

    /**
     * Mark one call read (the chip was opened).
     * @param {{calls: object, order: string[]}} state - previous state.
     * @param {string} callId - target call.
     * @returns {{calls: object, order: string[]}} next state.
     */
    function markRead(state, callId) {
      const entry = state.calls[callId];
      if (entry === undefined || entry.unread === 0) return state;
      return {
        calls: { ...state.calls, [callId]: { ...entry, unread: 0 } },
        order: state.order,
        unread: Math.max(0, (state.unread ?? 0) - entry.unread),
      };
    }

    /**
     * The incoming-call banner: calls this session must answer (被叫 ringing).
     * @param {{calls: object, order: string[]}} state - view state.
     * @returns {object|undefined} the oldest ringing call for this callee.
     */
    function incomingCall(state) {
      for (const callId of state.order) {
        const entry = state.calls[callId];
        if (entry !== undefined && entry.state === "ringing" && entry.role === "callee") return entry;
      }
      return undefined;
    }

    /**
     * Chips the user keeps in view: outgoing rings and connected calls.
     * @param {{calls: object, order: string[]}} state - view state.
     * @returns {Array<object>} chip entries.
     */
    function activeChips(state) {
      const out = [];
      for (const callId of state.order) {
        const entry = state.calls[callId];
        if (entry === undefined) continue;
        if (entry.state === "active" || (entry.state === "ringing" && entry.role === "caller")) out.push(entry);
      }
      return out;
    }

    /**
     * Unread messages across every live call (the chip badge).
     * @param {{calls: object, order: string[]}} state - view state.
     * @returns {number} unread total.
     */
    function unreadTotal(state) {
      let total = 0;
      for (const callId of state.order) total += state.calls[callId]?.unread ?? 0;
      return total;
    }

    /**
     * Whether a poll should run fast: something is ringing or connected.
     * @param {{calls: object, order: string[]}} state - view state.
     * @returns {boolean} true when the fast cadence applies.
     */
    function needsAttention(state) {
      return incomingCall(state) !== undefined || activeChips(state).length > 0;
    }

    /**
     * Remaining ring time as `m:ss`, or `0:00` once expired.
     * @param {string|undefined} expiresAt - ISO expiry from `call/state`.
     * @param {number} now - current epoch ms.
     * @returns {string} countdown text.
     */
    function countdown(expiresAt, now) {
      const expires = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
      if (!Number.isFinite(expires)) return "--:--";
      const remaining = Math.max(0, expires - now);
      const seconds = Math.floor(remaining / 1000);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }

    /**
     * Minimal external store: one snapshot for both views, one subscription
     * each, and a defensive listener loop (a throwing view never breaks the
     * poll).
     * @param {object} logger - logger used for listener failures.
     * @returns {object} `{get, set, subscribe, listenerCount}`.
     */
    function createStore(logger) {
      let state = createUiState();
      const listeners = new Set();
      /** Sessions the rendered slots reported; the poll asks for these. */
      const sessions = new Set();
      return {
        /**
         * Record the session a slot renders for. Called from render because the
         * slot's `inject` is the only trustworthy source of "which session am I".
         * @param {string} sessionId - rendered session.
         * @returns {void}
         */
        noteSession(sessionId) {
          if (typeof sessionId !== "string" || sessionId === "" || sessions.has(sessionId)) return;
          sessions.add(sessionId);
          // A freshly mounted slot means a session we have never polled for: ask
          // for a state read right away instead of waiting for the idle timer.
          if (typeof this.onNewSession === "function") this.onNewSession(sessionId);
        },
        /** @returns {string[]} sessions seen so far. */
        sessions: () => [...sessions],
        get: () => state,
        set(next) {
          if (next === state) return;
          state = next;
          for (const listener of [...listeners]) {
            try {
              listener(state);
            } catch (error) {
              logger?.warn?.(`session-call: view listener threw: ${String(error)}`);
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        listenerCount: () => listeners.size,
      };
    }

    // ------------------------------------------------------------ transport

    /**
     * Resolve the Host face into a callable transport.
     *
     * `$mount` publishes the namespace as the plain property `remote.sessionCall`
     * — it is NOT a Cordis service key, so `ctx.inject(["remote.sessionCall"], …)`
     * never resolves (that mistake left the transport null forever and the
     * banner silently empty). Read it with `ctx.get` and retry briefly, because
     * publication can trail the mount. Every reply is decoded through the
     * descriptor's `result` codec, so a Host answer that does not match the
     * declared shape throws at the boundary.
     * @param {object} ctx - client context.
     * @param {(transport: object|null) => void} onReady - called once with the
     *   transport, or with `null` when no face is reachable.
     * @returns {void}
     */
    function mountTransport(ctx, onReady) {
      /** Decode one reply through the descriptor that produced it. */
      const decodeWith = (method, value) => {
        const descriptor = TYPERT_REMOTE.descriptors.find((entry) => entry.method === method);
        return descriptor?.result?.decode ? descriptor.result.decode(value) : value;
      };

      /** Wrap one resolved namespace. */
      const wrap = (service) => ({
        kind: "remote",
        state: async (sessionId) => decodeWith("state", await service.state(sessionId)),
        answer: async (sessionId, callId, decision, reason) =>
          decodeWith("answer", await service.answer(sessionId, callId, decision, reason)),
        send: async (sessionId, callId, text) => decodeWith("send", await service.send(sessionId, callId, text)),
        hangup: async (sessionId, callId, reason) => decodeWith("hangup", await service.hangup(sessionId, callId, reason)),
      });

      void (async () => {
        const remote = ctx?.remote;
        if (remote !== undefined && typeof remote.$mount === "function") {
          try {
            await remote.$mount(TYPERT_REMOTE);
          } catch (error) {
            ctx?.logger?.warn?.(`session-call: mounting the sessionCall face failed: ${String(error)}`);
          }
        }
        // Read the namespace the way the working plugins do: `$mount` publishes
        // `remote.<name>` as a plain property, NOT a Cordis service key. Waiting
        // on `ctx.inject(["remote.sessionCall"])` therefore never resolves and
        // leaves the transport null forever — the banner then renders empty with
        // no error anywhere. Retry briefly because publication can trail mount.
        const read = () => {
          try {
            return typeof ctx?.get === "function" ? ctx.get("remote.sessionCall") : undefined;
          } catch (_) {
            return undefined;
          }
        };
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const service = read();
          if (service !== undefined && service !== null && typeof service.state === "function") {
            onReady(wrap(service));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        // The caller reports this once (`no Host face reachable`); do not log
        // twice for one degradation.
        onReady(null);
      })();
    }

    // ------------------------------------------------------------ views

    /**
     * Bind visible text through the Client locale when it is available.
     * @param {object} ctx - client context.
     * @returns {(key: string, vars?: object) => string} translator.
     */
    function createTranslator(ctx) {
      try {
        if (ctx?.locale?.bind) {
          const bound = ctx.locale.bind(NS);
          if (typeof bound === "function") return bound;
        }
      } catch (_) {
        /* fall through to the literal dictionary */
      }
      return (key, vars) => {
        const table = {
          incoming: "来电",
          calling: "呼叫中…",
          connected: "通话中",
          accept: "接听",
          reject: "拒接",
          hangup: "挂断",
          send: "发送",
          offer: "留言",
          unread: "未读",
          noPeer: "未知会话",
          degraded: "通话推送不可用（仅模型平面可用）",
        };
        const base = table[key] ?? key;
        if (vars === undefined) return base;
        return base.replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
      };
    }

    /**
     * Incoming-call banner (被叫振铃横幅): caller, offer, countdown, and the two
     * buttons that resolve the ring from the human side.
     * @param {object} props - `{entry, now, t, onAnswer}`.
     * @returns {object} React element.
     */
    function RingBanner({ entry, now, t, onAnswer }) {
      const peer = entry.peer ?? {};
      const title = typeof peer.title === "string" && peer.title !== "" ? peer.title : t("noPeer");
      return h(
        "div",
        { className: "dsc_ring", "data-call-id": entry.callId, "data-call-state": "ringing", role: "status" },
        h("div", { className: "dsc_ring_title" }, `${t("incoming")}：${title}`),
        entry.offer !== undefined && entry.offer !== ""
          ? h("div", { className: "dsc_ring_offer" }, `${t("offer")}：${entry.offer}`)
          : null,
        h("div", { className: "dsc_ring_clock" }, countdown(entry.ringExpiresAt, now)),
        h(
          "div",
          { className: "dsc_ring_actions" },
          h("button", { type: "button", className: "dsc_accept", onClick: () => onAnswer(entry.callId, "accept") }, t("accept")),
          h("button", { type: "button", className: "dsc_reject", onClick: () => onAnswer(entry.callId, "reject") }, t("reject")),
        ),
      );
    }

    /**
     * One message row inside the chip.
     * @param {object} props - `{message, t}`.
     * @returns {object} React element.
     */
    function MessageRow({ message }) {
      return h(
        "div",
        { className: "dsc_msg", "data-seq": String(message.seq), "data-from": message.from },
        h("span", { className: "dsc_msg_from" }, message.from === "caller" ? "→" : "←"),
        h("span", { className: "dsc_msg_text" }, message.text),
      );
    }

    /**
     * One call chip: outgoing ring, connected call, unread badge, the transcript,
     * a composer and hangup. The composer is what makes `service.send` a real
     * path rather than a dead button.
     * @param {object} props - `{entry, t, onHangup, onSend, onOpen}`.
     * @returns {object} React element.
     */
    function CallChip({ entry, t, onHangup, onSend, onOpen }) {
      const peer = entry.peer ?? {};
      const title = typeof peer.title === "string" && peer.title !== "" ? peer.title : t("noPeer");
      const label = entry.state === "active" ? t("connected") : t("calling");
      const [draft, setDraft] = React.useState("");
      const messages = Array.isArray(entry.messages) ? entry.messages : [];
      const submit = () => {
        const text = String(draft ?? "").trim();
        if (text === "") return;
        onSend(entry.callId, text);
        setDraft("");
      };
      return h(
        "div",
        { className: "dsc_chip", "data-call-id": entry.callId, "data-call-state": entry.state },
        h(
          "div",
          { className: "dsc_chip_head" },
          h("span", { className: "dsc_chip_label" }, `${label} · ${title}`),
          entry.unread > 0 ? h("span", { className: "dsc_chip_badge" }, `${t("unread")} ${entry.unread}`) : null,
          h("button", { type: "button", className: "dsc_chip_open", onClick: () => onOpen(entry.callId) }, t("send")),
          h("button", { type: "button", className: "dsc_chip_hangup", onClick: () => onHangup(entry.callId) }, t("hangup")),
        ),
        messages.length === 0
          ? null
          : h("div", { className: "dsc_msgs" }, messages.map((message) => h(MessageRow, { key: message.seq, message }))),
        entry.state === "active"
          ? h(
            "div",
            { className: "dsc_composer" },
            h("input", {
              className: "dsc_input",
              value: draft,
              placeholder: t("send"),
              onChange: (event) => setDraft(event?.target?.value ?? ""),
              onKeyDown: (event) => {
                if (event?.key === "Enter") submit();
              },
            }),
            h("button", { type: "button", className: "dsc_send", onClick: submit }, t("send")),
          )
          : null,
      );
    }

    /**
     * Wrap one view over the shared store: subscribe on mount, re-render on
     * every poll, and tick once a second only while something is ringing.
     * @param {object} store - view store.
     * @param {(props: object) => object} view - pure view function.
     * @returns {Function} React component.
     */
    function connected(store, view) {
      return function CallView(props) {
        // The render is where the slot hands over the session identity.
        if (props !== null && typeof props === "object") store.noteSession(props.sessionId);
        const [state, setState] = React.useState(store.get());
        const [now, setNow] = React.useState(() => Date.now());
        React.useEffect(() => store.subscribe(setState), []);
        const ringing = incomingCall(state) !== undefined;
        React.useEffect(() => {
          if (!ringing) return undefined;
          const timer = setInterval(() => setNow(Date.now()), TICK_MS);
          return () => clearInterval(timer);
        }, [ringing]);
        return view({ ...props, state, now });
      };
    }

    /**
     * Styles. Theme tokens only, so both light and dark inherit correctly
     * (ui-plugin.md: inherit the host theme).
     */
    const CSS = [
      ".dsc_ring{position:relative;display:flex;flex-direction:column;gap:6px;margin:8px 20px;padding:10px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;box-shadow:0 4px 16px rgba(0,0,0,.16)}",
      ".dsc_ring_title{font-weight:600}",
      ".dsc_ring_offer{color:var(--dsw-alias-label-secondary);font-size:13px;overflow-wrap:anywhere}",
      ".dsc_ring_clock{color:var(--dsw-alias-label-caption);font-size:12px;font-variant-numeric:tabular-nums}",
      ".dsc_ring_actions{display:flex;gap:8px}",
      ".dsc_accept,.dsc_reject,.dsc_chip_open,.dsc_chip_hangup,.dsc_send{cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:4px 12px;font:inherit}",
      ".dsc_accept{background:var(--dsw-alias-state-business-primary);color:#fff}",
      ".dsc_chips{display:flex;flex-direction:column;gap:8px;margin:8px 20px}",
      ".dsc_chip{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px;padding:8px 10px}",
      ".dsc_chip_head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dsc_chip_label{font-weight:600;margin-right:auto}",
      ".dsc_chip_badge{border-radius:999px;background:var(--dsw-alias-state-error-primary);color:#fff;padding:0 6px;font-size:11px}",
      ".dsc_msgs{display:flex;flex-direction:column;gap:2px;max-height:180px;overflow:auto;margin-top:6px}",
      ".dsc_msg{display:flex;gap:6px;align-items:baseline}",
      ".dsc_msg_from{color:var(--dsw-alias-label-caption)}",
      ".dsc_msg_text{white-space:pre-wrap;overflow-wrap:anywhere}",
      ".dsc_composer{display:flex;gap:6px;margin-top:6px}",
      ".dsc_input{flex:1;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:4px 8px;font:inherit}",
    ].join("");

    /**
     * Install the stylesheet once and hand back its removal (ui-plugin.md:
     * register styles inside `apply` and return the cleanup).
     * @returns {() => void} cleanup.
     */
    function ensureStyles() {
      try {
        if (typeof document === "undefined") return () => {};
        const tagId = "dsh-session-call/styles.css";
        const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`);
        if (existing !== null) return () => {};
        const tag = document.createElement("style");
        tag.dataset.plugin = "dsh-session-call";
        tag.dataset.pluginCss = tagId;
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => {
          try {
            tag.remove?.();
          } catch (_) {
            /* already gone */
          }
        };
      } catch (_) {
        return () => {};
      }
    }

    /**
     * Register the banner and the chips on whichever slots this deployment
     * actually has. A missing slot is not an error: the ring only loses its
     * surface, and the log says so (§4.2 slot names are candidates).
     * @param {object} ctx - client context.
     * @param {object} store - view store.
     * @param {(key: string, vars?: object) => string} t - translator.
     * @param {() => object|null} transportOf - current transport (null before mount).
     * @returns {Array<() => void>} disposers.
     */
    function registerViews(ctx, store, t, transportOf) {
      const disposers = [];
      const answer = (sessionId, callId, decision) => transportOf()?.answer?.(sessionId, callId, decision);
      const hangup = (sessionId, callId) => transportOf()?.hangup?.(sessionId, callId);
      const send = (sessionId, callId, text) => transportOf()?.send?.(sessionId, callId, text);

      const slots = [
        {
          slot: RING_SLOT,
          id: "session-call-ring",
          order: 1,
          component: connected(store, ({ state, now, sessionId }) => {
            const entry = incomingCall(state);
            return entry === undefined
              ? null
              : h(RingBanner, {
                entry,
                now,
                t,
                onAnswer: (callId, decision) => answer(sessionId, callId, decision),
              });
          }),
        },
        {
          slot: DOCK_SLOT,
          id: "session-call-chip",
          order: 1,
          component: connected(store, ({ state, sessionId }) => {
            const chips = activeChips(state);
            if (chips.length === 0) return null;
            return h(
              "div",
              { className: "dsc_chips", "data-unread": String(unreadTotal(state)) },
              chips.map((entry) =>
                h(CallChip, {
                  key: entry.callId,
                  entry,
                  t,
                  onHangup: (callId) => hangup(sessionId, callId),
                  onSend: (callId, text) => send(sessionId, callId, text),
                  onOpen: (callId) => store.set(markRead(store.get(), callId)),
                }),
              ),
            );
          }),
        },
      ];

      for (const entry of slots) {
        try {
          if (typeof ctx?.slots?.inject !== "function" || typeof ctx?.slots?.register !== "function") break;
          ctx.slots.inject(entry.slot, () =>
            ctx.slots.register(
              {
                name: entry.slot,
                id: entry.id,
                order: entry.order,
                locale: NS,
                // The slot is where "which session am I" comes from: the
                // registry calls this with the rendered session id and the
                // component receives it as a prop.
                inject: (sessionId) => ({ sessionId }),
              },
              entry.component,
            ),
          );
          disposers.push(() => {});
        } catch (error) {
          ctx?.logger?.warn?.(`session-call: slot ${entry.slot} unavailable: ${String(error)}`);
        }
      }
      return disposers;
    }

    /**
     * Client entry.
     * @param {object} ctx - client context.
     * @returns {void}
     */
    function apply(ctx) {
      const store = createStore(ctx?.logger);
      const t = createTranslator(ctx);
      /** Resolved once; the views read it through this closure. */
      let transport = null;
      /** Set by the poll effect so a new slot can request an immediate read. */
      let requestPoll = () => {};

      ctx.effect(ensureStyles, "session-call: styles");

      ctx.effect(() => {
        let stopped = false;
        let timer = null;

        const poll = async () => {
          if (stopped) return;
          const current = transport;
          if (current === null) return;
          const target = store.sessions();
          if (target.length > 0) {
            try {
              for (const sessionId of target) {
                const snapshot = await current.state(sessionId);
                if (stopped) return;
                store.set(mergeSnapshot(store.get(), snapshot));
              }
            } catch (error) {
              ctx?.logger?.warn?.(`session-call: poll failed: ${String(error)}`);
            }
          }
          if (stopped) return;
          const delay = needsAttention(store.get()) ? POLL_ACTIVE_MS : POLL_IDLE_MS;
          timer = setTimeout(() => void poll(), delay);
        };

        mountTransport(ctx, (resolved) => {
          if (stopped) return;
          if (resolved === null) {
            // Honest degradation: no ring surface, model plane untouched.
            ctx?.logger?.warn?.("session-call: no Host face reachable; ringing UI disabled");
            return;
          }
          transport = resolved;
          void poll();
        });

        // First render of a slot triggers the first read, so nothing depends on
        // the timer firing before the banner can appear.
        requestPoll = () => {
          if (stopped) return;
          if (timer !== null) clearTimeout(timer);
          timer = null;
          void poll();
        };

        return () => {
          stopped = true;
          requestPoll = () => {};
          if (timer !== null) clearTimeout(timer);
        };
      }, "session-call: poll");

      store.onNewSession = () => requestPoll();
      const disposers = registerViews(ctx, store, t, () => transport);
      ctx.effect(() => () => {
        for (const dispose of disposers) {
          try {
            dispose?.();
          } catch (_) {
            /* contained */
          }
        }
      }, "session-call: views");
    }

    return {
      inject: ["slots", "sessions", "locale", "remote"],
      apply,
      TYPERT_REMOTE,
      /** Pure surface used by `test/smoke.mjs`; no DSH state involved. */
      __internals: {
        NS,
        RING_SLOT,
        DOCK_SLOT,
        POLL_ACTIVE_MS,
        POLL_IDLE_MS,
        createUiState,
        applyEvent,
        mergeSnapshot,
        markRead,
        incomingCall,
        activeChips,
        unreadTotal,
        needsAttention,
        countdown,
        createStore,
        createTranslator,
        mountTransport,
        RingBanner,
        CallChip,
        MessageRow,
      },
    };
  },
});
