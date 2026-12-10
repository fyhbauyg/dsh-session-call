/**
 * Host service face for the cross-session call channel (DESIGN.md §4.1).
 *
 * The six `call.*` tools are the *model* plane. The human side of the ring
 * (振铃横幅 / 通话芯片 / 接听·拒接·挂断按钮) is the *UI* plane, and it reaches
 * the state machine through this one service object instead of through a tool
 * call: the Client half subscribes for push events and issues the same
 * transitions the model can issue.
 *
 * Two properties matter and are both enforced here:
 *
 *   1. **Identity is a parameter but never trusted blindly** — every mutating
 *      method forwards `sessionId` into the hub, and the hub checks
 *      participation with `sideOf()`, so a client that claims someone else's
 *      id can only ever act on its own calls. (The model plane goes further
 *      and takes the id from `ctx.agents.currentInitiator()`, §3.3.)
 *   2. **Fan-out never fails a transition** — `emit()` contains subscriber
 *      exceptions, because the UI plane is compensation, not the signal.
 *
 * @module dsh-session-call/service
 */

import { CallError } from "./protocol.js";

/** Service name registered on the Host context. */
export const SERVICE_NAME = "sessionCall";

/**
 * Build the service face over one hub.
 * @param {object} ports - wiring.
 * @param {import('./hub.js').CallHub} ports.hub - the call state machine.
 * @param {{warn: Function}} [ports.logger] - logger.
 * @param {() => string} [ports.storageMode] - `'domain'`/`'memory'`, for diagnostics.
 * @returns {object} service face.
 */
export function createCallService({ hub, logger, storageMode, identityOf }) {
  /** Live UI-plane subscribers: `{sessionId: string|null, listener: Function}`. */
  const subscribers = new Set();
  const log = logger ?? { warn() {} };

  /**
   * Best-effort cross-check between the requested session and the Host's
   * current initiator.
   *
   * What this is: the model plane takes its identity from `currentInitiator()`
   * (§3.3) and cannot be spoofed; the UI plane is a call from a Client that
   * names its own session, and this function refuses the request only when the
   * Host is demonstrably serving a *different* session at the same moment.
   *
   * What this is **not**: authentication. The UI plane's transport here is
   * polling plus this cross-check — nothing binds a browser to a session id. A
   * real binding needs the gateway to carry the client's identity into the
   * call (context/scope on the Typert invocation) and to reject a mismatch
   * there; until that exists, participation checks in the hub remain the only
   * hard boundary (an unrelated session cannot act on a call it is not part of).
   * @param {string} sessionId - session named by the caller.
   * @returns {void}
   */
  const assertBound = (sessionId) => {
    if (typeof sessionId !== "string" || sessionId === "") {
      throw new CallError("CALL_DENIED", "the UI plane must name its session");
    }
    let initiator;
    try {
      initiator = typeof identityOf === "function" ? identityOf() : undefined;
    } catch (_) {
      initiator = undefined;
    }
    if (typeof initiator === "string" && initiator !== "" && initiator !== sessionId) {
      throw new CallError("CALL_DENIED", "UI-plane session does not match the current initiator");
    }
  };

  /**
   * The read side the Client half polls: everything this session must act on,
   * plus the unread total and the storage mode (so a memory-only deployment is
   * diagnosable from the UI instead of looking healthy until a restart).
   * @param {string} sessionId - participant.
   * @returns {Promise<object>} `{calls, unread, storageMode, at}`.
   */
  const snapshot = async (sessionId) => {
    const calls = await hub.pendingFor(sessionId);
    return {
      calls,
      unread: calls.reduce((total, row) => total + (row.unread ?? 0), 0),
      storageMode: typeof storageMode === "function" ? storageMode() : "unknown",
      at: new Date().toISOString(),
    };
  };

  return {
    /**
     * Client-facing read: the poll target (bounded polling, see `client.js`).
     * @param {string} sessionId - participant.
     * @returns {Promise<object>} snapshot.
     */
    state(sessionId) {
      assertBound(sessionId);
      return snapshot(sessionId);
    },

    /**
     * UI-plane fan-out (DESIGN.md §4.1 `call/state` / `call/message`).
     *
     * Called by the hub per recipient side, so `sessionId` is the participant
     * the event belongs to: a caller's `call/state` carries the callee as its
     * peer and vice versa.
     * @param {string} sessionId - recipient session.
     * @param {object} event - event payload.
     * @returns {number} how many subscribers received it.
     */
    emit(sessionId, event) {
      let delivered = 0;
      for (const entry of [...subscribers]) {
        if (entry.sessionId !== null && entry.sessionId !== sessionId) continue;
        try {
          entry.listener(event);
          delivered += 1;
        } catch (error) {
          log.warn(`session-call: UI subscriber threw: ${String(error)}`);
        }
      }
      return delivered;
    },

    /**
     * Subscribe to UI-plane events.
     * @param {string|null} sessionId - only this session's events, or `null` for all.
     * @param {(event: object) => void} listener - event sink.
     * @returns {() => void} idempotent unsubscribe.
     */
    subscribe(sessionId, listener) {
      if (typeof listener !== "function") throw new TypeError("sessionCall.subscribe needs a listener");
      const entry = { sessionId: typeof sessionId === "string" && sessionId !== "" ? sessionId : null, listener };
      subscribers.add(entry);
      return () => {
        subscribers.delete(entry);
      };
    },

    /**
     * Live subscriber count — diagnostics and the "no leaked listeners" test.
     * @returns {number} subscriber count.
     */
    subscriberCount() {
      return subscribers.size;
    },

    /**
     * Calls that still demand attention from `sessionId` (ringing or active).
     * This is the UI-plane and catch-up summary (§2.3 step 5, catch-up rule).
     * @param {string} sessionId - participant.
     * @returns {Promise<Array<object>>} pending call summaries.
     */
    pending(sessionId) {
      return hub.pendingFor(sessionId);
    },

    /**
     * `call.sessions` from the UI plane.
     * @param {string} sessionId - caller.
     * @returns {Promise<object>} `{sessions:[...]}`.
     */
    sessions(sessionId) {
      return hub.sessions(sessionId);
    },

    /**
     * `call.dial` from the UI plane.
     * @param {string} sessionId - caller.
     * @param {{to: string, offer?: string}} args - dial arguments.
     * @returns {Promise<object>} ringing result.
     */
    dial(sessionId, args) {
      assertBound(sessionId);
      return hub.dial({
        from: sessionId,
        to: args?.to,
        offer: args?.offer,
        allowBlank: args?.allowBlank === true,
      });
    },

    /**
     * `call.answer` from the UI plane (振铃横幅的接听/拒接按钮, §4.2).
     * @param {string} sessionId - callee.
     * @param {{callId: string, decision: string, reason?: string}} args - answer arguments.
     * @returns {Promise<object>} result.
     */
    answer(sessionId, callId, decision, reason) {
      assertBound(sessionId);
      // The gateway applies the face's positional parameters
      // (`descriptor.parameters.map` + `Reflect.apply`), so accept the wire
      // shape first and keep the older `{callId, decision, reason}` object
      // shape working for in-process callers and tests.
      const args = callId !== null && typeof callId === "object"
        ? callId
        : { callId, decision, reason };
      return hub.answer({
        from: sessionId,
        callId: args?.callId,
        decision: args?.decision,
        reason: args?.reason,
      });
    },

    /**
     * `call.send` from the UI plane (通话芯片的输入框, §4.2).
     * @param {string} sessionId - participant.
     * @param {{callId: string, text: string}} args - send arguments.
     * @returns {Promise<object>} result.
     */
    send(sessionId, callId, text) {
      assertBound(sessionId);
      const args = callId !== null && typeof callId === "object"
        ? callId
        : { callId, text };
      return hub.send({ from: sessionId, callId: args?.callId, text: args?.text });
    },

    /**
     * `call.list` from the UI plane.
     * @param {string} sessionId - participant.
     * @param {{callId?: string, markRead?: boolean}} args - list arguments.
     * @returns {Promise<Array<object>|object>} summaries or one record.
     */
    list(sessionId, args) {
      return hub.list({ from: sessionId, callId: args?.callId, markRead: args?.markRead });
    },

    /**
     * `call.hangup` from the UI plane (§4.2 挂断按钮).
     * @param {string} sessionId - participant.
     * @param {{callId: string, reason?: string}} args - hangup arguments.
     * @returns {Promise<object>} result.
     */
    hangup(sessionId, callId, reason) {
      assertBound(sessionId);
      const args = callId !== null && typeof callId === "object"
        ? callId
        : { callId, reason };
      return hub.hangup({ from: sessionId, callId: args?.callId, reason: args?.reason });
    },

    /**
     * Drop every subscriber. Part of plugin unload (§2.1 cleanup).
     * @returns {void}
     */
    dispose() {
      subscribers.clear();
    },
  };
}
