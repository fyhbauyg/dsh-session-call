/**
 * Cross-session call hub: the DESIGN.md §2 state machine.
 *
 * The hub is runtime-agnostic. Every external effect travels through an
 * injected port, so the exact same code that runs inside the DSH Host is
 * driven by plain-`node` tests with fake timers, fake delivery and a
 * memory storage:
 *
 *   - `storage`   `{load, put, remove}` — durable call records (§1.3 boundary 5)
 *   - `deliver`   model-plane signal delivery (resolveAgent + followup + flush)
 *   - `push`      UI-plane event delivery (Host → Client `call/state`/`call/message`)
 *   - `listSessions` / `isArchived` — target validation (§2.3 step 1)
 *   - `now` / `randomUUID` / `setTimeout` / `clearTimeout` — injectable clock
 *
 * All public operations run on one promise chain, which is what makes
 * "先到先得" (first transition wins) and in-call message ordering hold even
 * when callers race (DESIGN.md §2.1, §2.3 step 5).
 * @module dsh-session-call/hub
 */
import { randomUUID } from "node:crypto";
import {
  CallError,
  MAX_TERMINATED_CALLS,
  MSG_BATCH_MAX_MS,
  MSG_BATCH_MS,
  MSG_KEEP,
  MSG_MAX_CHARS,
  RING_EXTEND_MAX,
  RING_RESEND_MAX,
  clampRetentionDays,
  clampRingTimeout,
  formatConnected,
  formatHangup,
  formatMsg,
  formatRing,
  iso,
  makeCallId,
} from "./protocol.js";

const DAY_MS = 86_400_000;

/**
 * How long a Client poll keeps that session's UI counted as "live".
 *
 * The Client half polls on a bounded cadence (800 ms while something needs
 * attention, 5 s when idle), so three idle cadences is a safe freshness window.
 */
const UI_POLL_FRESH_MS = 15_000;
/** Upper bound on tracked sessions, so a long-lived Host cannot grow forever. */
const UI_POLL_TRACKED_MAX = 256;

/**
 * Substrings that mean "the target session cannot be resumed any more", as
 * opposed to "the session exists but nobody is listening right now".
 */
const UNRESUMABLE_CODES = ["cannot resolve", "resolve failed", "not found", "not_found", "enoent"];

/** One side of a call, from the record's point of view. */
function sideOf(call, sessionId) {
  if (call.caller.sessionId === sessionId) return "caller";
  if (call.callee.sessionId === sessionId) return "callee";
  return null;
}

/**
 * Coerce one persisted record into a well-formed call, or `undefined` when
 * the core identity is unusable. Defensive: storage may hold a record
 * written by an older shape.
 * @param {unknown} raw - stored value.
 * @returns {object|undefined} normalized record.
 */
function normalizeRecord(raw) {
  if (raw === null || typeof raw !== "object") return undefined;
  const call = raw;
  if (typeof call.callId !== "string" || call.callId === "") return undefined;
  if (!["ringing", "active", "ended"].includes(call.state)) return undefined;
  if (call.caller === null || typeof call.caller !== "object" || typeof call.caller.sessionId !== "string") return undefined;
  if (call.callee === null || typeof call.callee !== "object" || typeof call.callee.sessionId !== "string") return undefined;
  const messages = Array.isArray(call.messages)
    ? call.messages.filter(
        (m) => m !== null && typeof m === "object"
          && Number.isSafeInteger(m.seq) && typeof m.text === "string"
          && (m.from === "caller" || m.from === "callee"),
      )
    : [];
  const unread = call.unread !== null && typeof call.unread === "object" ? call.unread : {};
  return {
    ...call,
    title: undefined,
    offer: typeof call.offer === "string" ? call.offer : "",
    seq: Number.isSafeInteger(call.seq) ? call.seq : messages.length,
    messages,
    unread: {
      caller: Number.isSafeInteger(unread.caller) ? unread.caller : 0,
      callee: Number.isSafeInteger(unread.callee) ? unread.callee : 0,
    },
    ringResend: Number.isSafeInteger(call.ringResend) ? call.ringResend : 0,
    ringDelivered: call.ringDelivered === true,
    // A stored timestamp that is not a finite number cannot drive a timer or an
    // ISO field. `0` reads as "already expired", so recovery resolves the call
    // instead of arming a `NaN` delay or throwing on `toISOString`.
    createdAt: Number.isFinite(call.createdAt) ? call.createdAt : 0,
    ringExpiresAt: Number.isFinite(call.ringExpiresAt) ? call.ringExpiresAt : 0,
    ...(Number.isFinite(call.acceptedAt) ? { acceptedAt: call.acceptedAt } : {}),
    ...(Number.isFinite(call.endedAt) ? { endedAt: call.endedAt } : {}),
  };
}

export class CallHub {
  /** Tail of the global operation chain; every public op appends here. */
  #chain = Promise.resolve();
  /** Single-flight load+recover promise (idempotent). */
  #init = null;
  /** Live ring timers keyed by callId — cleared on every leaving-ringing transition. */
  #timers = new Map();
  /** Per-call model-plane delivery tails: ordering per call, not across calls. */
  #deliveryTails = new Map();
  /**
   * Coalescing buffer for `MSG` wake-ups, keyed by `callId\u0000sessionId`.
   * A burst of messages must not become a burst of turns.
   */
  #pendingNotices = new Map();
  /** Set by dispose(); after it, no new ring timers arm. */
  #disposed = false;
  /** Client subscribers that accepted the last `call/message` push (diagnostics). */
  #lastPushCount = 0;
  /** Per-session last Client poll time — proof a page is live without a subscription. */
  uiPollAt = new Map();

  /**
   * @param {object} deps - injected ports (see module doc).
   * @param {object} [deps.config] - `{ringTimeoutMs, retentionDays, notifyMode}` (§2.4).
   */
  constructor(deps) {
    if (deps === null || typeof deps !== "object") throw new TypeError("CallHub requires deps");
    for (const key of ["storage", "deliver", "push", "listSessions", "isArchived"]) {
      if (deps[key] === undefined) throw new TypeError(`CallHub missing port: ${key}`);
    }
    this.deps = deps;
    this.storage = deps.storage;
    this.ringTimeoutMs = clampRingTimeout(deps.config?.ringTimeoutMs);
    this.retentionDays = clampRetentionDays(deps.config?.retentionDays);
    /**
     * Which signals are allowed to *wake* the peer's model:
     *   - `quiet`    (default) RING and MSG wake; state-only notices never do
     *   - `wake-all` every signal wakes (the pre-`quiet` behaviour)
     *   - `off`      the model plane is never woken; the record and the UI plane
     *                still carry everything (catch-up on the peer's next turn)
     * Direct hub construction defaults to `wake-all` so the unit suites keep
     * describing the transport rather than the policy.
     */
    this.notifyMode = deps.config?.notifyMode ?? "wake-all";
    /**
     * Whether a sender may interrupt this deployment's sessions mid-turn:
     *   - `always` (default) — honour a requested `steer` (next-step delivery)
     *   - `queue`            — downgrade every steer to `followup` (next-turn)
     * Urgency is the sender's to claim; permission is the receiver's to give,
     * so this is read at the delivery choke point (`#deliver`), not at the tool.
     */
    this.wakePolicy = deps.config?.wakePolicy ?? "always";
    this.noticeWindowMs = deps.noticeWindowMs ?? MSG_BATCH_MS;
    this.noticeMaxMs = deps.noticeMaxMs ?? MSG_BATCH_MAX_MS;
    this.logger = deps.logger ?? { warn() {}, info() {}, error() {} };
    /** Live records keyed by callId (§3.1 — everything is keyed by callId). */
    this.calls = new Map();
    this.now = deps.now ?? (() => Date.now());
    this.uuid = deps.uuid ?? randomUUID;
    this.setTimeout = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimeout = deps.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));
  }

  /**
   * Should a signal of `kind` wake the recipient's model?
   * @param {"ring"|"msg"|"state"} kind - signal class.
   * @returns {boolean} true when the model plane may be woken.
   */
  #wakeable(kind) {
    if (this.notifyMode === "off") return false;
    if (kind === "state") return this.notifyMode === "wake-all";
    return true;
  }

  /**
   * Route one signal through the notification policy (see `notifyMode`).
   *
   * State transitions used to wake the peer's model too, which meant one turn
   * per `CONNECTED`/`HANGUP` — an event storm instead of a channel. They now
   * stay inside the record and the UI plane; only RING and (coalesced) MSG
   * wake a model.
   * @param {"ring"|"msg"|"state"} kind - signal class.
   * @param {string} callId - owning call.
   * @param {string} sessionId - recipient.
   * @param {string} text - signal text.
   * @param {boolean} [steer] - ask for next-step delivery (interrupt a busy
   *   callee). Still subject to `wakePolicy` at the `#deliver` choke point.
   * @returns {Promise<void>} resolution; never rejects.
   */
  #notify(kind, callId, sessionId, text, steer = false) {
    if (!this.#wakeable(kind)) return Promise.resolve();
    // A message is only worth a wake while the call is still up; see
    // `#queueDelivery({requireActive:true})`.
    const options = kind === "msg" ? { requireActive: true, steer } : { steer };
    if (kind === "msg" && this.notifyMode === "quiet") return this.#coalesce(callId, sessionId, text, steer);
    return this.#queueDelivery(callId, sessionId, text, options);
  }

  /**
   * Batch MSG signals inside one short window so consecutive messages arrive as
   * one injected turn instead of one turn each.
   * @param {string} callId - owning call.
   * @param {string} sessionId - recipient.
   * @param {string} text - signal text.
   * @param {boolean} [steer] - this message asked to interrupt; a batch is
   *   steered when *any* member asked (urgency wins over politeness).
   * @returns {Promise<void>} resolution once buffered (delivery happens later).
   */
  #coalesce(callId, sessionId, text, steer = false) {
    const key = `${callId}\u0000${sessionId}`;
    const now = this.now();
    let entry = this.#pendingNotices.get(key);
    if (entry === undefined) {
      entry = { callId, sessionId, lines: [], timer: null, firstAt: now, steer: false };
      this.#pendingNotices.set(key, entry);
    }
    entry.lines.push(text);
    entry.steer = entry.steer || steer === true;
    // Sliding debounce: every new message pushes the deadline out, so a burst
    // typed a second or two apart still lands as one wake. The ceiling keeps a
    // continuously busy conversation from being starved of delivery.
    if (entry.timer !== null) this.clearTimeout(entry.timer);
    const remainingCap = Math.max(0, this.noticeMaxMs - (now - entry.firstAt));
    const wait = Math.min(this.noticeWindowMs, remainingCap);
    entry.timer = this.setTimeout(() => {
      this.#flushNotice(key);
    }, wait);
    return Promise.resolve();
  }

  /**
   * Deliver one buffered notice group now.
   * @param {string} key - `callId\u0000sessionId`.
   * @returns {void}
   */
  #flushNotice(key) {
    const entry = this.#pendingNotices.get(key);
    if (entry === undefined) return;
    this.#pendingNotices.delete(key);
    if (entry.timer !== null) this.clearTimeout(entry.timer);
    const merged = entry.lines.length === 1
      ? entry.lines[0]
      : `${entry.lines.join("\n")}\n(${entry.lines.length} messages batched in one wake)`;
    void this.#queueDelivery(entry.callId, entry.sessionId, merged, {
      requireActive: true,
      steer: entry.steer === true,
    });
  }

  /**
   * Drop every buffered notice belonging to one call.
   *
   * A delivery that already passed its state check has woken a model — there is
   * no way to un-wake it, but a message still sitting in the coalescing buffer
   * can be dropped the moment the call ends, which is exactly the "sent, then
   * hung up immediately" case that used to produce one last spurious turn.
   * @param {string} callId - call that just reached a terminal state.
   * @returns {void}
   */
  #cancelNotices(callId) {
    const prefix = `${callId}\u0000`;
    for (const [key, entry] of [...this.#pendingNotices.entries()]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.timer !== null) this.clearTimeout(entry.timer);
      this.#pendingNotices.delete(key);
    }
  }

  /**
   * Load persisted records and run crash recovery (§1.3 boundary 5).
   * Idempotent; every public operation awaits it before touching state.
   * @returns {Promise<void>} resolution after recovery completes.
   */
  whenReady() {
    this.#init ??= this.#loadAndRecover();
    return this.#init;
  }

  /**
   * Append one operation to the global chain. Serialization is what makes
   * first-transition-wins and message ordering hold under concurrency.
   * @param {() => Promise<unknown>} fn - operation body.
   * @returns {Promise<unknown>} operation result (rejections pass through).
   */
  #run(fn) {
    const task = this.#chain.then(fn, fn);
    this.#chain = task.then(() => undefined, () => undefined);
    return task;
  }

  /**
   * Await the current chain — test helper so fake-timer advances can settle.
   * @returns {Promise<void>} resolution when queued operations drained.
   */
  async settle() {
    for (let i = 0; i < 4; i += 1) await this.#chain;
  }

  /**
   * Introspection for tests and diagnostics.
   * @returns {{calls: number, ringing: number, active: number, ended: number, timers: number}} counts.
   */
  stats() {
    let ringing = 0;
    let active = 0;
    let ended = 0;
    for (const call of this.calls.values()) {
      if (call.state === "ringing") ringing += 1;
      else if (call.state === "active") active += 1;
      else ended += 1;
    }
    return { calls: this.calls.size, ringing, active, ended, timers: this.#timers.size };
  }

  /**
   * Clear every timer and refuse new ones. In-flight operations finish, but
   * nothing keeps the process alive after unload (no leaked timers).
   */
  dispose() {
    this.#disposed = true;
    for (const callId of [...this.#timers.keys()]) this.#clearTimer(callId);
    for (const entry of this.#pendingNotices.values()) {
      if (entry.timer !== null) this.clearTimeout(entry.timer);
    }
    this.#pendingNotices.clear();
  }

  // ---------------------------------------------------------------- ports

  /**
   * @param {string} sessionId - target session.
   * @param {string} text - signal text (§3.4).
   * @returns {Promise<void>} model-plane delivery; rejects when unreachable.
   */
  #deliver(sessionId, text, options = {}) {
    // One choke point for the receiver's say: a sender may *ask* to interrupt,
    // but `wakePolicy: "queue"` downgrades every steer to a plain followup.
    return this.deps.deliver(sessionId, text, {
      ...options,
      steer: options.steer === true && this.wakePolicy !== "queue",
    });
  }

  /**
   * Does an error string look like "this session cannot be resumed"?
   * @param {unknown} value - error code or message captured at RING time.
   * @param {string[]} needles - lowercase substrings to look for.
   * @returns {boolean} true when one matches.
   */
  #hasCode(value, needles) {
    if (typeof value !== "string") return false;
    const lower = value.toLowerCase();
    return needles.some((needle) => lower.includes(needle));
  }

  /**
   * Queue one model-plane signal **after** the state transition that produced
   * it has been applied and persisted.
   *
   * Delivery is the slow part (it may resume a cold session, write a log and
   * flush it), and it used to run inside the global operation chain, so one
   * unreachable peer delayed every other call's `list`/`send`/`hangup`. State
   * now commits first and the signal rides a per-`callId` tail: ordering is
   * preserved where it matters (messages of one call arrive in `seq` order)
   * without serializing unrelated calls.
   * @param {string} callId - call whose ordering the signal belongs to.
   * @param {string} sessionId - recipient.
   * @param {string} text - signal text.
   * @returns {Promise<void>} resolution once this signal settled (never rejects).
   */
  #queueDelivery(callId, sessionId, text, options = {}) {
    const tail = this.#deliveryTails.get(callId) ?? Promise.resolve();
    const run = async () => {
      // A message that reached the queue while the call was live can become
      // pointless by the time it actually runs (the call ended meanwhile).
      // Waking a model to read a message from an ended call costs a whole turn
      // and tells it nothing it cannot read from `call_list`.
      const isCurrent = () => {
        if (this.#disposed) return false;
        if (options.requireActive !== true) return true;
        return this.calls.get(callId)?.state === "active";
      };
      if (!isCurrent()) return;
      // resolveAgent and the message-factory import can both suspend. The port
      // must check this predicate again immediately before followup, otherwise
      // a hangup during that suspension still injects a stale MSG.
      await this.#deliver(sessionId, text, { isCurrent, steer: options.steer === true });
    };
    const next = tail.then(run, run).catch((error) => {
      // The record and the UI plane already carry the change; the peer's model
      // catches up through `call_list` on its next turn (catch-up rule).
      this.logger.warn(`session-call: signal to ${sessionId} for ${callId} failed: ${String(error)}`);
    });
    this.#deliveryTails.set(callId, next);
    void next.then(() => {
      if (this.#deliveryTails.get(callId) === next) this.#deliveryTails.delete(callId);
    });
    return next;
  }

  /**
   * Wait for every queued signal. Used by unload (nothing keeps running after
   * disposal) and by the tests before asserting on the delivery log.
   * @returns {Promise<void>} resolution when all tails are drained.
   */
  async drainDeliveries() {
    // Coalesced MSG notices are still sitting on a timer at this point; flush
    // them now so "drain" really means "nothing is left in flight".
    for (const key of [...this.#pendingNotices.keys()]) this.#flushNotice(key);
    for (let round = 0; round < 8; round += 1) {
      const tails = [...this.#deliveryTails.values()];
      if (tails.length === 0) return;
      await Promise.allSettled(tails);
    }
  }

  /**
   * Push one UI-plane event to one session; failures are contained — the UI
   * plane is a compensation channel, never a reason to fail a transition.
   *
   * The port may report how many subscribers actually accepted the event
   * (`service.emit` returns that count, `index.js` passes it through). A
   * reported `0`/`false` therefore means *nobody is listening*, which is what
   * lets `dial` tell a real ring from an imagined one instead of trusting a
   * push that reached no client. An unspecified return value counts as
   * delivered, so a port that does not measure still works.
   * @param {string} sessionId - recipient.
   * @param {object} event - `call/state` or `call/message` payload.
   * @returns {boolean} whether the push reached at least one client.
   */
  #pushOne(sessionId, event) {
    try {
      const delivered = this.deps.push(sessionId, event);
      if (!(delivered === false || delivered === 0)) return true;
    } catch (error) {
      this.logger.warn(`session-call: UI push to ${sessionId} failed: ${String(error)}`);
    }
    // No push subscriber is NOT the same as "no client". The Client half polls
    // `pendingFor` (see `#noteUiPoll`), so a recent poll is proof of a live page
    // — otherwise every poll-only deployment looks deaf to `dial`.
    return this.#uiPolledRecently(sessionId);
  }

  /**
   * Record that one session's Client asked for state just now.
   * @param {string} sessionId - polling session.
   * @returns {void}
   */
  #noteUiPoll(sessionId) {
    if (typeof sessionId !== "string" || sessionId === "") return;
    this.uiPollAt.set(sessionId, this.now());
    // Bound the map: a long-lived Host must not accumulate every session ever.
    if (this.uiPollAt.size > UI_POLL_TRACKED_MAX) {
      const oldest = [...this.uiPollAt.entries()].sort((a, b) => a[1] - b[1]).slice(0, 32);
      for (const [key] of oldest) this.uiPollAt.delete(key);
    }
  }

  /**
   * Whether a Client asked for this session's state within the freshness window.
   *
   * The Client's idle cadence is 5 s, so a poll older than ~3 cadences means the
   * page is gone (closed, navigated away, or asleep).
   * @param {string} sessionId - session to test.
   * @returns {boolean} true when a poll is recent enough to count as live.
   */
  #uiPolledRecently(sessionId) {
    const at = this.uiPollAt.get(sessionId);
    if (typeof at !== "number") return false;
    return this.now() - at <= UI_POLL_FRESH_MS;
  }

  /**
   * Push `call/state` to BOTH sides, each seeing the other as `peer` (§4.1).
   * @param {object} call - call record.
   * @param {object} [extra] - extra payload fields (ringExpiresAt/offer on ring).
   * @returns {{caller: boolean, callee: boolean}} per-side delivery.
   */
  #pushState(call, extra = {}) {
    const at = iso(this.now());
    const sides = [
      ["caller", call.caller, call.callee],
      ["callee", call.callee, call.caller],
    ];
    const result = { caller: false, callee: false };
    for (const [role, me, peer] of sides) {
      const event = {
        type: "call/state",
        callId: call.callId,
        state: call.state,
        role,
        peer: { sessionId: peer.sessionId, title: peer.title ?? peer.sessionId },
        at,
        ...extra,
      };
      if (call.outcome !== undefined) event.outcome = call.outcome;
      result[role] = this.#pushOne(me.sessionId, event);
    }
    return result;
  }

  /**
   * Push `call/message` to both sides (§4.1).
   * @param {object} call - call record.
   * @param {{seq: number, from: string, text: string, at: string}} msg - message.
   */
  /**
   * Fan one `call/message` to both sides and record how many Client
   * subscribers accepted it, so `send` can report real delivery instead of a
   * fixed label.
   * @param {object} call - call record.
   * @param {object} msg - the message just appended.
   * @returns {number} subscribers that accepted the event (0 = no Client live).
   */
  #pushMessage(call, msg) {
    const event = {
      type: "call/message",
      callId: call.callId,
      seq: msg.seq,
      from: msg.from,
      text: msg.text,
      at: msg.at,
    };
    let accepted = 0;
    for (const sessionId of [call.caller.sessionId, call.callee.sessionId]) {
      try {
        const delivered = this.deps.push(sessionId, event);
        if (typeof delivered === "number") accepted += delivered;
        else if (delivered !== false && delivered !== 0) accepted += 1;
      } catch (error) {
        this.logger.warn(`session-call: UI push to ${sessionId} failed: ${String(error)}`);
      }
    }
    this.#lastPushCount = accepted;
    return accepted;
  }

  /** Persist one record; persistence failures are logged, never thrown. */
  async #persist(call) {
    try {
      await this.storage.put(call);
    } catch (error) {
      this.logger.warn(`session-call: persist ${call.callId} failed: ${String(error)}`);
    }
  }

  /** Drop one record from storage (dial rollback, sweep). */
  async #forget(callId) {
    try {
      await this.storage.remove(callId);
    } catch (error) {
      this.logger.warn(`session-call: remove ${callId} failed: ${String(error)}`);
    }
  }

  // ---------------------------------------------------------------- ring timer

  /**
   * Arm (or re-arm) the RING timeout for one ringing call (§2.4).
   * @param {object} call - ringing record; `ringExpiresAt` drives the delay.
   */
  #armRing(call) {
    if (this.#disposed) return;
    const remaining = call.ringExpiresAt - this.now();
    // A non-finite delay would make `setTimeout` fire on the next tick, turning
    // a malformed record into an instant missed call; clamp instead.
    const delay = Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
    const handle = this.setTimeout(() => {
      void this.#run(() => this.#onRingTimeout(call.callId));
    }, delay);
    this.#timers.set(call.callId, handle);
  }

  /**
   * Clear one call's ring timer if armed.
   * @param {string} callId - target call.
   */
  #clearTimer(callId) {
    const handle = this.#timers.get(callId);
    if (handle === undefined) return;
    this.#timers.delete(callId);
    try {
      this.clearTimeout(handle);
    } catch (error) {
      this.logger.warn(`session-call: clearTimeout ${callId} failed: ${String(error)}`);
    }
  }

  // ---------------------------------------------------------------- transitions

  /**
   * End a call: terminal transition + notify the survivor + push both sides
   * + retention sweep (§2.1 `ended` row).
   * @param {object} call - call record (ringing or active).
   * @param {string} outcome - `rejected|missed|hangup-by-caller|hangup-by-callee|peer-lost`.
   * @param {string|undefined} reason - optional detail.
   * @param {string|null} notifySessionId - session whose model gets HANGUP, or null.
   * @returns {Promise<void>} resolution after notify+persist.
   */
  async #end(call, outcome, reason, notifySessionId) {
    call.state = "ended";
    call.outcome = outcome;
    if (reason !== undefined && reason !== null && reason !== "") call.reason = reason;
    call.endedAt = this.now();
    this.#clearTimer(call.callId);
    // Cancel buffered MSG wakes before anything else: once the call is over no
    // message in it is worth a turn (the record still carries them).
    this.#cancelNotices(call.callId);
    await this.#persist(call);
    if (notifySessionId !== null && notifySessionId !== undefined) {
      this.#notify("state", call.callId, notifySessionId, formatHangup({ callId: call.callId, outcome, reason: call.reason }));
    }
    this.#pushState(call);
    await this.#sweep();
  }

  /**
   * RING timeout fired: still-ringing calls become `missed` (§2.3 step 7).
   * @param {string} callId - timed-out call.
   * @returns {Promise<void>} resolution after the transition.
   */
  async #onRingTimeout(callId) {
    if (this.#disposed) return;
    const call = this.calls.get(callId);
    this.#timers.delete(callId);
    if (call === undefined || call.state !== "ringing") return;
    // A callee in the middle of its own turn has not even seen the RING yet:
    // the signal queues behind that turn. Judging the call `missed` here would
    // punish cooperation, so the window is extended while it stays busy — up to
    // `RING_EXTEND_MAX` times, after which an abandoned call really does end.
    const extended = Number.isSafeInteger(call.ringExtensions) ? call.ringExtensions : 0;
    if (extended < RING_EXTEND_MAX) {
      let busy = false;
      try {
        const rows = await this.deps.listSessions();
        busy = rows.find((row) => row.sessionId === call.callee.sessionId)?.running === true;
      } catch (error) {
        this.logger.warn(`session-call: callee status check failed for ${call.callId}: ${String(error)}`);
      }
      if (busy) {
        call.ringExtensions = extended + 1;
        call.ringExpiresAt = this.now() + this.ringTimeoutMs;
        await this.#persist(call);
        this.#armRing(call);
        // Keep the caller's chip alive: the UI plane shows a fresh countdown.
        this.#pushState(call, { ringExpiresAt: iso(call.ringExpiresAt), offer: call.offer, extended: true });
        return;
      }
    }
    await this.#end(call, "missed", undefined, call.caller.sessionId);
  }

  /**
   * Retention: drop terminal records past `retentionDays`, then cap the
   * terminal set at `MAX_TERMINATED_CALLS`, oldest first (§2.4).
   */
  async #sweep() {
    const now = this.now();
    const cutoff = now - this.retentionDays * DAY_MS;
    const ended = [...this.calls.values()].filter((c) => c.state === "ended");
    for (const call of ended) {
      if ((call.endedAt ?? 0) < cutoff) {
        this.calls.delete(call.callId);
        await this.#forget(call.callId);
      }
    }
    const remaining = [...this.calls.values()]
      .filter((c) => c.state === "ended")
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    if (remaining.length > MAX_TERMINATED_CALLS) {
      for (const call of remaining.slice(0, remaining.length - MAX_TERMINATED_CALLS)) {
        this.calls.delete(call.callId);
        await this.#forget(call.callId);
      }
    }
  }

  /** Hydrate storage and run §1.3 boundary-5 recovery (called once). */
  async #loadAndRecover() {
    let records = [];
    try {
      records = (await this.storage.load()) ?? [];
    } catch (error) {
      this.logger.warn(`session-call: storage load failed: ${String(error)}`);
    }
    for (const raw of records) {
      const call = normalizeRecord(raw);
      if (call !== undefined) this.calls.set(call.callId, call);
    }
    const now = this.now();
    for (const call of [...this.calls.values()]) {
      if (call.state === "active") {
        // Boundary 5: an active call survives the restart and stays usable.
        call.recovered = true;
        await this.#persist(call);
        continue;
      }
      if (call.state !== "ringing") continue;
      if (now >= call.ringExpiresAt) {
        // The RING window elapsed while the Host was down: missed, notify A.
        await this.#end(call, "missed", undefined, call.caller.sessionId);
        continue;
      }
      if (call.ringDelivered !== true && call.ringResend < RING_RESEND_MAX) {
        // Unconfirmed RING: resend once per recovery, same callId/expiresAt
        // (idempotent — the callee's answer still keys off callId).
        call.ringResend += 1;
        try {
          await this.#deliver(
            call.callee.sessionId,
            formatRing({
              callId: call.callId,
              fromSessionId: call.caller.sessionId,
              fromTitle: call.caller.title,
              expiresAt: iso(call.ringExpiresAt),
              offer: call.offer,
            }),
            // A RING is the one signal that is always worth interrupting for:
            // the callee has to learn about the call before its window expires.
            { steer: true },
          );
          call.ringDelivered = true;
          await this.#persist(call);
        } catch (error) {
          this.logger.warn(`session-call: RING resend for ${call.callId} failed: ${String(error)}`);
        }
      }
      // Re-push the ringing UI state: the Client lost its view in the restart.
      this.#pushState(call, { ringExpiresAt: iso(call.ringExpiresAt), offer: call.offer });
      this.#armRing(call);
    }
    await this.#sweep();
  }

  // ---------------------------------------------------------------- tools

  /**
   * `call.sessions` — visible sessions, excluding the caller (§3.2).
   * @param {string} from - initiating session id.
   * @returns {Promise<{sessions: Array<{sessionId: string, title: string, running: boolean}>}>} list.
   */
  sessions(from) {
    return this.#run(async () => {
      await this.whenReady();
      const rows = await this.deps.listSessions();
      return {
        sessions: rows
          .filter((row) => row.sessionId !== from)
          .map((row) => ({
            sessionId: row.sessionId,
            title: row.title ?? row.sessionId,
            running: row.running === true,
            agentAvailable: row.agentAvailable === true,
            ...(row.updatedAt === undefined ? {} : { idleMs: Math.max(0, this.now() - row.updatedAt) }),
          })),
      };
    });
  }

  /**
   * `call.status` — "is this peer free right now?" without dialing.
   *
   * `call_sessions` only says whether an Agent exists; that is not enough to
   * decide whether a RING will be answered: a session in the middle of its own
   * turn has a live Agent and cannot answer until that turn ends. This reads
   * the same snapshot the call path uses (`running`, `agentAvailable`,
   * `updatedAt`) plus the call bookkeeping, so a caller can pick a peer that
   * can actually pick up.
   * @param {{from: string, sessionId?: string, runningOnly?: boolean}} req - status request.
   * @returns {Promise<object>} one session or a filtered list with counts.
   */
  status({ from, sessionId, runningOnly = false } = {}) {
    return this.#run(async () => {
      await this.whenReady();
      const rows = await this.deps.listSessions();
      const now = this.now();
      const describe = (row) => {
        const mine = [...this.calls.values()].find(
          (call) => (call.state === "ringing" || call.state === "active")
            && (call.caller.sessionId === row.sessionId || call.callee.sessionId === row.sessionId),
        );
        const out = {
          sessionId: row.sessionId,
          title: row.title ?? row.sessionId,
          busy: row.running === true,
          running: row.running === true,
          agentAvailable: row.agentAvailable === true,
          // Whether anything can actually receive a signal right now. `pendingCall`
          // and `agentAvailable` alone cannot answer "will my RING land?", which is
          // what a caller needs before dialing (see `#uiPolledRecently`).
          reachable: row.agentAvailable === true || this.#uiPolledRecently(row.sessionId),
          clientLive: this.#uiPolledRecently(row.sessionId),
          idleMs: row.updatedAt === undefined ? undefined : Math.max(0, now - row.updatedAt),
          ...(row.updatedAt === undefined ? {} : { lastActiveAt: iso(row.updatedAt) }),
          ...(row.blank === true ? { blank: true } : {}),
          ...(row.origin === undefined ? {} : { origin: row.origin }),
          ...(row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId }),
        };
        if (mine !== undefined) {
          out.pendingCall = {
            callId: mine.callId,
            state: mine.state,
            role: mine.caller.sessionId === row.sessionId ? "caller" : "callee",
          };
        }
        return out;
      };
      if (typeof sessionId === "string" && sessionId !== "") {
        const row = rows.find((candidate) => candidate.sessionId === sessionId);
        if (row === undefined) throw new CallError("CALL_TARGET_UNKNOWN", sessionId);
        const archived = await this.deps.isArchived(sessionId);
        // Reported so a caller learns *before* dialing whether a `steer`
        // request will be honoured or downgraded (see `wakePolicy`).
        return { session: { ...describe(row), archived }, wakePolicy: this.wakePolicy };
      }
      const visible = rows.filter((row) => row.sessionId !== from);
      const selected = runningOnly === true ? visible.filter((row) => row.running === true) : visible;
      return {
        wakePolicy: this.wakePolicy,
        counts: {
          visible: visible.length,
          busy: visible.filter((row) => row.running === true).length,
          idle: visible.filter((row) => row.running !== true).length,
          // How many of the visible sessions a RING could actually reach. Dialing
          // the rest burns a 120 s window to learn they were deaf anyway.
          reachable: visible.filter(
            (row) => row.agentAvailable === true || this.#uiPolledRecently(row.sessionId),
          ).length,
        },
        sessions: selected.map(describe),
      };
    });
  }

  /**
   * `call.dial` — validate the target, create the ringing record, drive both
   * signaling planes, arm the RING timer (§2.3 step 1).
   *
   * Compensation (§1.3 boundary 2): a failed model-plane wake does NOT fail
   * the dial while the callee's UI plane still rang — the human can answer
   * and the callee's model catches up through `call.list`. Only when neither
   * plane reached the callee is the call rolled back and CALL_DELIVERY_FAILED
   * thrown (implementation-defined transport code; the spec table covers
   * addressing errors only).
   * @param {{from: string, to: string, offer?: string}} req - dial request.
   * @returns {Promise<{callId: string, state: string, ringExpiresMs: number, peer: {sessionId: string, title: string}}>} ringing result.
   */
  dial({ from, to, offer, allowBlank = false }) {
    return this.#run(async () => {
      await this.whenReady();
      if (typeof from !== "string" || from === "") throw new CallError("CALL_DENIED", "no initiating session");
      if (typeof to !== "string" || to === "") throw new CallError("CALL_TARGET_UNKNOWN", String(to));
      if (to === from) throw new CallError("CALL_TARGET_SELF", "cannot call your own session");
      if (offer !== undefined && offer !== null && typeof offer !== "string") {
        throw new CallError("CALL_INVALID_ARGS", "offer must be a string");
      }
      if (typeof offer === "string" && offer.length > MSG_MAX_CHARS) {
        throw new CallError("CALL_SEND_TOO_LARGE", `offer exceeds ${MSG_MAX_CHARS} characters`);
      }
      const rows = await this.deps.listSessions();
      const target = rows.find((row) => row.sessionId === to);
      if (target === undefined) throw new CallError("CALL_TARGET_UNKNOWN", to);
      // A never-used session has no history to speak of, and `resolveAgent` on it
      // MATERIALISES one: the Host creates an agent, the row turns into a live
      // session, and the "callee" starts working on an empty context. Dialing it
      // therefore spawns a session instead of talking to one — refuse by default.
      // `allowBlank: true` is the explicit opt-in for callers that really mean it.
      if (target.blank === true && allowBlank !== true) {
        throw new CallError(
          "CALL_TARGET_BLANK",
          `${to} has never been used; dialing it would create a new session`,
        );
      }
      if (await this.deps.isArchived(to)) throw new CallError("CALL_TARGET_ARCHIVED", to);
      const self = rows.find((row) => row.sessionId === from);
      const now = this.now();
      const call = {
        callId: makeCallId(this.uuid()),
        caller: { sessionId: from, title: self?.title ?? from },
        callee: { sessionId: to, title: target.title ?? to },
        offer: typeof offer === "string" ? offer : "",
        state: "ringing",
        seq: 0,
        messages: [],
        unread: { caller: 0, callee: 0 },
        createdAt: now,
        ringExpiresAt: now + this.ringTimeoutMs,
        ringResend: 0,
        ringDelivered: false,
      };
      this.calls.set(call.callId, call);
      await this.#persist(call);

      const ringText = formatRing({
        callId: call.callId,
        fromSessionId: from,
        fromTitle: call.caller.title,
        expiresAt: iso(call.ringExpiresAt),
        offer: call.offer,
      });
      // Model plane: wake the callee's model with the RING (§1.1). A RING is
      // the one signal that always has to wake a model — unless the operator
      // switched the model plane off entirely (`notifyMode: "off"`), in which
      // case the UI plane alone must carry the call.
      let modelOk = false;
      if (this.#wakeable("ring")) {
        try {
          // A RING is the one signal that is always worth interrupting for: the
          // callee has to learn about the call before its window expires.
          // `wakePolicy: "queue"` still downgrades this at the choke point.
          await this.#deliver(to, ringText, { steer: true });
          modelOk = true;
          call.ringDelivered = true;
          await this.#persist(call);
        } catch (error) {
          this.logger.warn(`session-call: RING model delivery to ${to} failed: ${String(error)}`);
          call.ringError = String(error?.code ?? error);
        }
      }
      // UI plane: ring the callee's client regardless (boundary-2 compensation).
      // The push returns per-side delivery, so `ui.callee` is a real "a client
      // is there" answer rather than "push was called".
      let ui = { caller: false, callee: false };
      try {
        ui = this.#pushState(call, { ringExpiresAt: iso(call.ringExpiresAt), offer: call.offer });
      } catch (error) {
        this.logger.warn(`session-call: RING UI push failed: ${String(error)}`);
      }
      if (!modelOk && !ui.callee) {
        // Neither plane reached the callee: nobody can perceive this call, so
        // the record is rolled back. Any side that already saw `call/state`
        // (the caller's "calling…" chip) must be told it failed — otherwise a
        // rolled-back call leaves a UI that rings forever with no record behind
        // it. This is the `delivery-failed` terminal outcome.
        this.calls.delete(call.callId);
        await this.#forget(call.callId);
        call.state = "ended";
        call.outcome = "delivery-failed";
        call.endedAt = this.now();
        for (const [role, reached] of Object.entries(ui)) {
          if (reached !== true) continue;
          const me = role === "caller" ? call.caller : call.callee;
          const peer = role === "caller" ? call.callee : call.caller;
          this.#pushOne(me.sessionId, {
            type: "call/state",
            callId: call.callId,
            state: "ended",
            outcome: "delivery-failed",
            role,
            peer: { sessionId: peer.sessionId, title: peer.title ?? peer.sessionId },
            at: iso(call.endedAt),
          });
        }
        // Distinguish "the target session cannot be resumed any more" from
        // "nobody is listening right now" — they call for different fixes and
        // used to share one opaque message.
        const unreachable = this.#hasCode(call.ringError, UNRESUMABLE_CODES);
        throw new CallError(
          unreachable ? "CALL_TARGET_UNRESUMABLE" : "CALL_TARGET_NO_PLANE",
          `neither signaling plane reached ${to}${unreachable ? " (session cannot be resumed)" : " (no model and no client)"}`,
        );
      }
      this.#armRing(call);
      return {
        callId: call.callId,
        state: "ringing",
        ringExpiresMs: this.ringTimeoutMs,
        peer: {
          sessionId: call.callee.sessionId,
          title: call.callee.title,
          // A busy peer still rings, but its answer waits for the current turn.
          busy: target.running === true,
        },
        // Measured, not assumed. `ringing` only means the call was created; these
        // two fields say what actually reached the callee. `model: "inbox"` means
        // the RING was spliced into the callee agent's inbox (it may still be
        // suspended and never read it); `client` means a Client page polled this
        // session recently, so its UI plane has somewhere to draw.
        delivery: {
          model: modelOk ? "inbox" : "none",
          client: ui.callee === true,
        },
      };
    });
  }

  /**
   * `call.answer` — callee-only accept/reject (§2.3 steps 3–4).
   *
   * First transition wins: a repeat decision on a non-ringing call returns
   * `alreadyApplied` instead of erroring (§2.1 idempotency), except that a
   * decision that was never applied to an already-ended call is
   * CALL_INVALID_STATE — that is the §2.3 step-7 late-answer case.
   * @param {{from: string, callId: string, decision: 'accept'|'reject', reason?: string}} req - answer request.
   * @returns {Promise<{callId: string, state: string, alreadyApplied?: boolean}>} result.
   */
  answer({ from, callId, decision, reason }) {
    return this.#run(async () => {
      await this.whenReady();
      const call = this.calls.get(callId);
      if (call === undefined) throw new CallError("CALL_NOT_FOUND", callId);
      if (from !== call.callee.sessionId) throw new CallError("CALL_DENIED", "only the callee may answer");
      if (decision !== "accept" && decision !== "reject") {
        throw new CallError("CALL_INVALID_ARGS", `unknown decision ${String(decision)}`);
      }
      if (call.state !== "ringing") {
        // Idempotent repeat of an applied decision; a never-applied decision
        // against an ended call is the late-answer case (step 7).
        if (call.state === "ended" && call.appliedDecision !== decision) {
          throw new CallError("CALL_INVALID_STATE", `call already ended (${call.outcome ?? "unknown"})`);
        }
        return { callId: call.callId, state: call.state, alreadyApplied: true };
      }
      if (decision === "accept") {
        call.state = "active";
        call.acceptedAt = this.now();
        call.appliedDecision = "accept";
        this.#clearTimer(call.callId);
        await this.#persist(call);
        // State is committed; the signal rides this call's own queue so a slow
        // wake cannot hold up any other call's operations.
        this.#notify("state", call.callId, call.caller.sessionId, formatConnected({ callId: call.callId, at: iso(call.acceptedAt) }));
        this.#pushState(call);
        return { callId: call.callId, state: "active" };
      }
      call.appliedDecision = "reject";
      await this.#end(call, "rejected", reason, call.caller.sessionId);
      return { callId: call.callId, state: "ended" };
    });
  }

  /**
   * `call.send` — one in-call message; seq is assigned inside the serialized
   * op so both planes observe the same arrival order (§2.3 step 5).
   * @param {{from: string, callId: string, text: string}} req - send request.
   * @returns {Promise<{messageId: string, seq: number, at: string, delivery: string}>} result.
   */
  send({ from, callId, text, steer = false }) {
    return this.#run(async () => {
      await this.whenReady();
      const call = this.calls.get(callId);
      if (call === undefined) throw new CallError("CALL_NOT_FOUND", callId);
      const side = sideOf(call, from);
      if (side === null) throw new CallError("CALL_DENIED", "not a participant of this call");
      if (call.state !== "active") throw new CallError("CALL_INVALID_STATE", `call is ${call.state}`);
      if (typeof text !== "string") throw new CallError("CALL_INVALID_ARGS", "text must be a string");
      if (text.length > MSG_MAX_CHARS) {
        throw new CallError("CALL_SEND_TOO_LARGE", `text exceeds ${MSG_MAX_CHARS} characters`);
      }
      if (steer !== undefined && steer !== null && typeof steer !== "boolean") {
        throw new CallError("CALL_INVALID_ARGS", "steer must be a boolean");
      }
      const receiver = side === "caller" ? "callee" : "caller";
      call.seq += 1;
      const msg = { seq: call.seq, from: side, text, at: iso(this.now()) };
      call.messages.push(msg);
      if (call.messages.length > MSG_KEEP) call.messages.splice(0, call.messages.length - MSG_KEEP);
      call.unread[receiver] += 1;
      await this.#persist(call);
      const peerSessionId = receiver === "caller" ? call.caller.sessionId : call.callee.sessionId;
      // Queued per callId, so messages reach the peer's model in `seq` order.
      // `steer` is a *request*: `wakePolicy` decides at delivery whether it lands.
      this.#notify(
        "msg",
        call.callId,
        peerSessionId,
        formatMsg({ callId: call.callId, seq: msg.seq, from: side, text }),
        steer === true,
      );
      this.#pushMessage(call, msg);
      // Report what actually happened instead of a fixed label. The UI plane
      // has two transports: a push subscriber (immediate) and the Client's
      // bounded poll (the normal path — this plugin's Client half polls, it does
      // not subscribe). `"model+ui"` used to be a constant, which made a dead UI
      // plane look healthy.
      const pushed = this.#lastPushCount;
      return {
        messageId: `${call.callId}:${msg.seq}`,
        seq: msg.seq,
        at: msg.at,
        delivery: pushed > 0 ? "model+ui" : "model+poll",
        model: "queued",
        uiPush: pushed,
        ...(steer === true ? { steer: this.wakePolicy !== "queue" } : {}),
      };
    });
  }

  /**
   * `call.list` — summaries without `callId`, full record with it.
   * Detail view clears the reader's unread cursor (`markRead`, default true);
   * summaries only report it (§4.1).
   * @param {{from: string, callId?: string, markRead?: boolean}} req - list request.
   * @returns {Promise<Array|object>} summaries array or one full record.
   */
  list({ from, callId, markRead = true }) {
    return this.#run(async () => {
      await this.whenReady();
      const summarize = (call, side) => {
        const other = side === "caller" ? call.callee : call.caller;
        const summary = {
          callId: call.callId,
          peer: { sessionId: other.sessionId, title: other.title ?? other.sessionId },
          state: call.state,
          unread: call.unread[side] ?? 0,
        };
        if (call.outcome !== undefined) summary.outcome = call.outcome;
        if (call.state === "ringing") summary.ringExpiresAt = iso(call.ringExpiresAt);
        return summary;
      };
      if (callId !== undefined && callId !== null && callId !== "") {
        const call = this.calls.get(callId);
        if (call === undefined) throw new CallError("CALL_NOT_FOUND", callId);
        const side = sideOf(call, from);
        // Content filtering: a non-participant sees nothing (§4.1).
        if (side === null) throw new CallError("CALL_NOT_FOUND", callId);
        if (markRead === true && call.unread[side] > 0) {
          call.unread[side] = 0;
          await this.#persist(call);
        }
        const detail = summarize(call, side);
        return {
          ...detail,
          caller: { sessionId: call.caller.sessionId, title: call.caller.title ?? call.caller.sessionId },
          callee: { sessionId: call.callee.sessionId, title: call.callee.title ?? call.callee.sessionId },
          offer: call.offer,
          seq: call.seq,
          messages: call.messages.map((m) => ({ seq: m.seq, from: m.from, text: m.text, at: m.at })),
          createdAt: iso(call.createdAt),
          ...(call.acceptedAt !== undefined ? { acceptedAt: iso(call.acceptedAt) } : {}),
          ...(call.endedAt !== undefined ? { endedAt: iso(call.endedAt) } : {}),
          ...(call.reason !== undefined ? { reason: call.reason } : {}),
          ...(call.recovered === true ? { recovered: true } : {}),
        };
      }
      const out = [];
      for (const call of this.calls.values()) {
        const side = sideOf(call, from);
        if (side === null) continue;
        out.push(summarize(call, side));
      }
      return out;
    });
  }

  /**
   * `call.hangup` — participant hangup; ringing + callee means reject,
   * ringing + caller means cancel (§2.3 step 6).
   * @param {{from: string, callId: string, reason?: string}} req - hangup request.
   * @returns {Promise<{callId: string, state: string, outcome: string, alreadyApplied?: boolean}>} result.
   */
  hangup({ from, callId, reason }) {
    return this.#run(async () => {
      await this.whenReady();
      const call = this.calls.get(callId);
      if (call === undefined) throw new CallError("CALL_NOT_FOUND", callId);
      const side = sideOf(call, from);
      if (side === null) throw new CallError("CALL_DENIED", "not a participant of this call");
      if (call.state === "ended") {
        return { callId: call.callId, state: "ended", outcome: call.outcome, alreadyApplied: true };
      }
      if (call.state === "ringing") {
        if (side === "caller") {
          // Caller cancels the RING (§2.2 path 5): callee learns via HANGUP.
          await this.#end(call, "hangup-by-caller", reason, call.callee.sessionId);
        } else {
          // Callee hanging up while ringing is a reject (§2.3 step 6).
          await this.#end(call, "rejected", reason ?? "callee-hangup", call.caller.sessionId);
        }
        return { callId: call.callId, state: "ended", outcome: call.outcome };
      }
      const outcome = side === "caller" ? "hangup-by-caller" : "hangup-by-callee";
      const other = side === "caller" ? call.callee.sessionId : call.caller.sessionId;
      await this.#end(call, outcome, reason, other);
      return { callId: call.callId, state: "ended", outcome };
    });
  }

  /**
   * Calls that still demand action from one participant: `ringing` (answer or
   * reject) and `active` (reply or hang up). Used by the UI plane and by the
   * §2.3 step-5 catch-up rule.
   * @param {string} sessionId - participant.
   * @returns {Promise<Array<{callId: string, peer: object, state: string, role: string, unread: number, ringExpiresAt?: string}>>} summaries.
   */
  pendingFor(sessionId) {
    return this.#run(async () => {
      await this.whenReady();
      // A poll IS the Client making itself known. The Client half polls this
      // method on a bounded cadence instead of holding a push subscription, so
      // without this a live page would look like "no client" to `#pushOne`.
      this.#noteUiPoll(sessionId);
      const out = [];
      for (const call of this.calls.values()) {
        const side = sideOf(call, sessionId);
        if (side === null) continue;
        if (call.state !== "ringing" && call.state !== "active") continue;
        const other = side === "caller" ? call.callee : call.caller;
        const row = {
          callId: call.callId,
          role: side,
          peer: { sessionId: other.sessionId, title: other.title ?? other.sessionId },
          state: call.state,
          unread: call.unread[side] ?? 0,
        };
        if (call.state === "ringing") row.ringExpiresAt = iso(call.ringExpiresAt);
        // The chip renders the transcript, so the poll answer carries it. This
        // is a read: it must not move the unread cursor (only `call_list` does).
        row.messages = call.messages.map((m) => ({ seq: m.seq, from: m.from, text: m.text, at: m.at }));
        out.push(row);
      }
      return out;
    });
  }

  /**
   * `agent/disposed` hook: a call whose peer session died becomes
   * `peer-lost`; the survivor is notified (§2.3 step 8).
   *
   * DESIGN.md names the `active` case. A `ringing` call is included on
   * purpose: once the callee's agent is gone nobody can ever answer it, so
   * leaving it ringing would keep a pending call and a live timer on the
   * caller with no way to resolve it — the residual state §7 forbids.
   * @param {string} sessionId - disposed session id.
   * @returns {Promise<void>} resolution after all affected calls ended.
   */
  handleDisposed(sessionId) {
    return this.#run(async () => {
      await this.whenReady();
      for (const call of [...this.calls.values()]) {
        if (call.state !== "active" && call.state !== "ringing") continue;
        const side = sideOf(call, sessionId);
        if (side === null) continue;
        const survivor = side === "caller" ? call.callee.sessionId : call.caller.sessionId;
        await this.#end(call, "peer-lost", undefined, survivor);
      }
    });
  }
}
