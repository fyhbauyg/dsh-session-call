/**
 * Protocol constants, error codes and model-plane signal formatting for the
 * cross-session call channel (DESIGN.md §2.4, §3, §4.1).
 *
 * This module is runtime-agnostic: it imports nothing from DSH, so the hub,
 * the tools and the tests can all run under plain `node`.
 * @module dsh-session-call/protocol
 */
import { randomUUID } from "node:crypto";

/** Default RING window: 120000 ms (DESIGN.md §2.4). */
export const RING_TIMEOUT_MS = 120000;
/** Lower clamp for `session-call.ringTimeoutMs` (DESIGN.md §2.4). */
export const RING_TIMEOUT_MIN_MS = 10000;
/** Upper clamp for `session-call.ringTimeoutMs` (DESIGN.md §2.4). */
export const RING_TIMEOUT_MAX_MS = 600000;
/** Maximum characters in one call message or dial offer (DESIGN.md §2.4). */
export const MSG_MAX_CHARS = 4000;
/** Messages retained per call; older ones drop from the head (DESIGN.md §2.4). */
export const MSG_KEEP = 200;
/** Terminal call retention in days (DESIGN.md §2.4). */
export const RETENTION_DAYS = 7;
/** Terminal records kept at most, oldest first (DESIGN.md §2.4). */
export const MAX_TERMINATED_CALLS = 50;
/** Crash-recovery RING resend ceiling (DESIGN.md §1.3 boundary 5). */
export const RING_RESEND_MAX = 2;
/**
 * Quiet policy: how long a MSG burst waits for the next message before it is
 * delivered, and the ceiling on that wait.
 *
 * The window is *sliding* — every new message pushes the deadline out — because
 * a fixed window measured from the first message merges almost nothing: two
 * messages sent 1.7 s apart (the real cadence when a human or an agent types
 * one after the other) fall on opposite sides of a 500 ms window and produce
 * two wakes. 1500 ms covers that cadence while a lone message is only held for
 * 1.5 s.
 */
export const MSG_BATCH_MS = 1500;
/** Upper bound on how long a continuous burst may delay delivery. */
export const MSG_BATCH_MAX_MS = 6000;
/**
 * How many extra RING windows a *busy* callee gets.
 *
 * A session in the middle of its own turn cannot answer: the RING queues behind
 * that turn, and a fixed window then expires while the callee has not even seen
 * the call yet. That is a protocol defect, not slow cooperation — a real test
 * lost two calls to it. While the callee is still `running`, the RING window is
 * extended instead of being judged `missed`; the total wait stays bounded so an
 * abandoned call still ends.
 */
export const RING_EXTEND_MAX = 4;
/**
 * Storage namespace; no other plugin's keys are read or written (DESIGN.md §5.5).
 *
 * A domain name reaches `storageDomain.open({name})`, which rejects anything
 * that is not a legal identifier — `session-call` (with a dash) fails there, so
 * the domain is `session_call`. The hyphenated form stays only in user-facing
 * text and the event prefix.
 */
export const STORAGE_DOMAIN = "session_call";
/** Machine-readable prefix of every model-plane signal (DESIGN.md §3.4). */
export const SIGNAL_PREFIX = "[session-call]";

/**
 * Notification policies for the model plane.
 *
 * `quiet` is the default: a RING wakes a model (it has to be answered) and a
 * burst of MSG wakes it once, but pure state notices (`CONNECTED`, `HANGUP`)
 * never wake anything — they live in the record and the UI plane, and a peer
 * catches up on its next natural turn. `wake-all` restores the earlier
 * one-turn-per-event behaviour; `off` keeps the model plane silent entirely.
 */
export const NOTIFY_MODES = Object.freeze(["quiet", "wake-all", "off"]);
/** Default notification policy. */
export const NOTIFY_MODE = "quiet";

/**
 * Who may interrupt a session that is mid-turn.
 *
 * Urgency belongs to the *message*; permission to interrupt belongs to the
 * *receiver*. `steer` puts a signal in the callee's `next-step` inbox, so a
 * busy callee sees it at its very next step instead of after the whole turn —
 * but a session running an unbroken task should be able to refuse that.
 *
 *   - `always` (default) — honour a sender's `steer` request
 *   - `queue`            — never interrupt: every signal rides `next-turn`
 *
 * Deployment-wide, exactly like `notifyMode`: one Host, one policy. Per-session
 * do-not-disturb would need its own storage and is deliberately not implied.
 */
export const WAKE_POLICIES = Object.freeze(["always", "queue"]);
/** Default wake policy. */
export const WAKE_POLICY = "always";

/**
 * Coerce a raw `session-call.wakePolicy` value.
 * @param {unknown} value - raw config value.
 * @returns {"always"|"queue"} a known policy, defaulting to `always`.
 */
export function normalizeWakePolicy(value) {
  const policy = typeof value === "string" ? value.trim().toLowerCase() : "";
  return WAKE_POLICIES.includes(policy) ? policy : WAKE_POLICY;
}

/**
 * Coerce a raw `session-call.notifyMode` value.
 * @param {unknown} value - raw config value.
 * @returns {"quiet"|"wake-all"|"off"} a known mode, defaulting to `quiet`.
 */
export function normalizeNotifyMode(value) {
  const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
  return NOTIFY_MODES.includes(mode) ? mode : NOTIFY_MODE;
}

/** Tool error codes from the DESIGN.md §4.1 tool table, plus transport-level ones. */
export const ERROR_CODES = Object.freeze([
  "CALL_TARGET_UNKNOWN",
  "CALL_TARGET_SELF",
  "CALL_TARGET_ARCHIVED",
  "CALL_TARGET_BLANK",
  "CALL_TARGET_UNRESUMABLE",
  "CALL_TARGET_NO_PLANE",
  "CALL_DELIVERY_FAILED",
  "CALL_NOT_FOUND",
  "CALL_INVALID_STATE",
  "CALL_INVALID_ARGS",
  "CALL_DENIED",
  "CALL_SEND_TOO_LARGE",
]);

/**
 * Protocol error carrying a stable machine-readable code.
 * The message always starts with the code so a thrown tool failure stays
 * greppable in the transcript.
 */
export class CallError extends Error {
  /**
   * @param {string} code - one of {@link ERROR_CODES}.
   * @param {string} [detail] - human-readable context.
   */
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "CallError";
    this.code = code;
  }
}

/**
 * Clamp a configured ring timeout into the §2.4 bounds.
 * @param {unknown} value - candidate milliseconds.
 * @returns {number} bounded ring timeout.
 */
export function clampRingTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return RING_TIMEOUT_MS;
  return Math.min(RING_TIMEOUT_MAX_MS, Math.max(RING_TIMEOUT_MIN_MS, Math.trunc(n)));
}

/**
 * Clamp configured retention days.
 * @param {unknown} value - candidate days.
 * @returns {number} positive day count.
 */
export function clampRetentionDays(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return RETENTION_DAYS;
  return Math.trunc(n);
}

/**
 * Build a call id in DSH SessionId shape (DESIGN.md §3.1).
 * @param {string} [uuid] - raw uuid; defaults to a fresh one.
 * @returns {string} `call-<uuid>`.
 */
export function makeCallId(uuid = randomUUID()) {
  return `call-${uuid}`;
}

/**
 * RING signal text (DESIGN.md §3.4). The callee never parses this for state —
 * `call_list` stays authoritative; the text only wakes the model and
 * summarizes.
 *
 * Tool names are the **registered** names (`call_answer`, `call_list`, …), not
 * the dotted semantic names from the spec tables: a model can only call what is
 * registered, so a signal that tells it to call `call.answer` names a tool that
 * does not exist.
 * @param {{callId: string, fromSessionId: string, fromTitle?: string, expiresAt: string, offer?: string}} spec - ring fields.
 * @returns {string} full user-message text.
 */
export function formatRing({ callId, fromSessionId, fromTitle, expiresAt, offer }) {
  const from = `${fromSessionId}|${fromTitle ?? fromSessionId}`;
  const note = offer && offer.length > 0 ? offer : "（无留言）";
  return [
    `${SIGNAL_PREFIX} RING callId=${callId} from=${from} expiresAt=${expiresAt}`,
    `你正在被呼叫。发起方留言：${note}`,
    `处理方式：调用 call_answer({callId, decision:"accept"|"reject"}) 接听或拒接；`,
    `或在 GUI 振铃横幅点击。当前状态以 call_list({callId}) 为准（可能已被他人接听或超时）。`,
  ].join("\n");
}

/**
 * CONNECTED signal text, sent to the caller on accept (DESIGN.md §3.4).
 * @param {{callId: string, at: string}} spec - call id and accept time.
 * @returns {string} signal text.
 */
export function formatConnected({ callId, at }) {
  return `${SIGNAL_PREFIX} CONNECTED callId=${callId} at=${at}`;
}

/**
 * In-call message signal text (DESIGN.md §3.4).
 *
 * No tool call is embedded here: a message needs no action, and every
 * model-visible name in a signal must be a registered tool name (see
 * {@link formatRing}).
 * @param {{callId: string, seq: number, from: 'caller'|'callee', text: string}} spec - message fields.
 * @returns {string} signal text.
 */
export function formatMsg({ callId, seq, from, text }) {
  return `${SIGNAL_PREFIX} MSG callId=${callId} seq=${seq} from=${from}: ${text}`;
}

/**
 * End-of-call signal text: hangup, reject, miss or peer loss all ride this
 * shape, distinguished by `outcome` (DESIGN.md §3.4 "挂断/拒接/未接/对端丢失").
 * @param {{callId: string, outcome: string, reason?: string}} spec - end fields.
 * @returns {string} signal text.
 */
export function formatHangup({ callId, outcome, reason }) {
  return `${SIGNAL_PREFIX} HANGUP callId=${callId} outcome=${outcome} reason=${reason ?? "-"}`;
}

/**
 * ISO-8601 timestamp for signal texts and event payloads.
 *
 * Defensive on purpose: this runs inside crash recovery over records a previous
 * version, a migration, or a hand-edited file may have written. A non-finite
 * timestamp must degrade to the epoch instead of throwing
 * `RangeError: Invalid time value`, because that throw happens before the call
 * is resolved and would abort recovery for every record in the table.
 * @param {unknown} ms - epoch milliseconds.
 * @returns {string} ISO-8601 string.
 */
export function iso(ms) {
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}
