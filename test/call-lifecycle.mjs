/**
 * Call lifecycle test: the DESIGN.md §2 state machine, driven end to end.
 *
 * Every case runs the real `CallHub` against a deterministic clock, a memory
 * store and two recording planes, so what is asserted here is the code that
 * ships, not a model of it:
 *
 *   dial → ring → accept → bidirectional ordered messages → hangup
 *   reject · cancel-while-ringing · callee-hangup-while-ringing · missed timeout
 *   peer-lost · crash recovery · idempotency · addressing/eligibility errors
 *   "对方不可主动唤醒" (model plane unreachable) — and its compensation path
 *
 * The last section asserts the absence of residual effects: no armed timer, no
 * pending call and no subscriber survive a terminal transition or an unload.
 *
 * Run: node dsh-session-call/test/call-lifecycle.mjs
 * @module dsh-session-call/test/call-lifecycle
 */
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  PKG_DIR,
  createClock,
  createDeliver,
  createPush,
  createStorage,
  createSuite,
} from "./helpers.mjs";

const { CallHub } = await import(pathToFileURL(join(PKG_DIR, "lib/hub.js")).href);
const { createCallService } = await import(pathToFileURL(join(PKG_DIR, "lib/service.js")).href);
const { MSG_KEEP, MSG_MAX_CHARS, RING_TIMEOUT_MS, RING_RESEND_MAX } = await import(
  pathToFileURL(join(PKG_DIR, "lib/protocol.js")).href
);

const suite = createSuite("call-lifecycle");

const A = "session-A";
const B = "session-B";

/** Sessions visible to `call.sessions` / `call.dial`. */
const DIRECTORY = [
  { sessionId: A, title: "客服前台", running: true },
  { sessionId: B, title: "值班工程师", running: false },
  { sessionId: "session-C", title: "归档会话", running: false },
  // Never used: no history, no title. Dialing it makes the Host create an agent,
  // so the conversation would silently become a brand-new session.
  { sessionId: "session-blank", blank: true, running: false },
];

/**
 * Build one hub over fresh fakes.
 * @param {object} [options] - `{unreachable, archived, storage, clock, push, deliver}`.
 * @returns {object} harness `{hub, clock, deliver, push, storage, service}`.
 */
function harness(options = {}) {
  const clock = options.clock ?? createClock();
  const storage = options.storage ?? createStorage();
  const deliver = options.deliver ?? createDeliver({ unreachable: options.unreachable });
  const push = options.push ?? createPush();
  const archived = new Set(options.archived ?? ["session-C"]);
  const hub = new CallHub({
    storage,
    deliver: (sessionId, text) => deliver.deliver(sessionId, text),
    push: (sessionId, event) => push.push(sessionId, event),
    listSessions: async () => DIRECTORY.map((row) => ({ ...row })),
    isArchived: (sessionId) => archived.has(sessionId),
    config: { ringTimeoutMs: RING_TIMEOUT_MS, retentionDays: 7 },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    uuid: () => "00000000-0000-4000-8000-000000000000",
  });
  const service = createCallService({ hub });
  return { hub, clock, deliver, push, storage, service };
}

console.log("dial → ring");
{
  const h = harness();
  const result = await h.hub.dial({ from: A, to: B, offer: "订单 42 卡住了" });
  suite.ok(result.callId.startsWith("call-"), "callId uses the call-<uuid> shape (§3.1)");
  suite.equal(result.state, "ringing", "dial returns ringing");
  suite.equal(result.ringExpiresMs, RING_TIMEOUT_MS, "dial reports the ring window");
  suite.equal(result.peer.sessionId, B, "dial reports the peer");

  const ring = h.deliver.to(B);
  suite.equal(ring.length, 1, "exactly one RING signal reaches the callee");
  suite.ok(ring[0].startsWith("[session-call] RING"), "RING carries the machine-readable prefix (§3.4)");
  suite.ok(ring[0].includes(`callId=${result.callId}`), "RING carries the callId");
  suite.ok(ring[0].includes(`from=${A}`), "RING tells the callee who is calling");
  suite.ok(ring[0].includes("订单 42 卡住了"), "RING carries the offer");
  suite.ok(ring[0].includes("call_answer"), "RING tells the model how to answer, by registered tool name");
  suite.ok(ring[0].includes("call_list"), "RING defers authority to call_list, by registered tool name");
  suite.ok(!ring[0].includes("call.answer") && !ring[0].includes("call.list"),
    "RING names no unregistered dotted tool");
  suite.equal(h.deliver.reached(A), false, "the caller is not woken by its own dial");

  suite.equal(h.push.to(B).filter((e) => e.type === "call/state" && e.state === "ringing").length, 1,
    "the callee's UI plane is pushed a ringing state");
  const calleeView = h.push.to(B).at(-1);
  suite.equal(calleeView.role, "callee", "the callee's event says which side it is");
  suite.equal(calleeView.peer.sessionId, A, "the callee sees the caller as its peer");
  suite.equal(calleeView.offer, "订单 42 卡住了", "the UI plane carries the offer");
  suite.ok(typeof calleeView.ringExpiresAt === "string", "the UI plane carries the ring expiry");
  const callerView = h.push.to(A).at(-1);
  suite.equal(callerView.role, "caller", "the caller's event says which side it is");
  suite.equal(callerView.peer.sessionId, B, "the caller sees the callee as its peer");

  suite.equal(h.clock.pending(), 1, "one RING timer is armed");
  const pending = await h.service.pending(B);
  suite.equal(pending.length, 1, "the callee sees the ring through the UI-plane service");
  suite.equal(pending[0].role, "callee", "pending reports this session's role");
  suite.equal((await h.service.pending(A)).length, 1, "the caller also sees the outgoing ring");
  suite.equal((await h.service.pending("session-C")).length, 0, "a bystander sees nothing");
  h.hub.dispose();
}

console.log("\naccept → active → bidirectional messages → hangup");
{
  const h = harness();
  const { callId } = await h.hub.dial({ from: A, to: B });
  const accepted = await h.hub.answer({ from: B, callId, decision: "accept" });
  suite.equal(accepted.state, "active", "accept connects the call");
  suite.equal(h.clock.pending(), 0, "the RING timer is cleared on connect");

  await h.hub.drainDeliveries();
  const connected = h.deliver.to(A);
  suite.equal(connected.length, 1, "the caller is woken exactly once, with CONNECTED");
  suite.ok(connected.at(-1).startsWith("[session-call] CONNECTED"), "CONNECTED uses the §3.4 shape");
  suite.deepEqual(h.push.to(B).at(-1).state, "active", "the callee's UI plane learns it is connected");

  const first = await h.hub.send({ from: A, callId, text: "你好，订单卡在支付页" });
  suite.equal(first.seq, 1, "first message is seq 1");
  suite.equal(first.messageId, `${callId}:1`, "messageId is <callId>:<seq>");
  // `delivery` is measured, not a fixed label. `model` is the queued wake;
  // `uiPush` counts push subscribers, and 0 is normal because the Client half
  // polls rather than subscribes — then the field reads "model+poll".
  suite.equal(first.model, "queued", "the model plane is queued, and says so");
  suite.equal(typeof first.uiPush, "number", "the UI plane reports a push count");
  suite.equal(first.uiPush, 2, "both sides' subscribers accepted the message");
  suite.equal(first.delivery, "model+ui", "a measured push delivery says so");
  const second = await h.hub.send({ from: B, callId, text: "收到，我看下日志" });
  suite.equal(second.seq, 2, "reply is seq 2");
  const third = await h.hub.send({ from: A, callId, text: "麻烦尽快" });
  suite.equal(third.seq, 3, "seq keeps increasing across both sides");

  await h.hub.drainDeliveries();
  const toB = h.deliver.to(B).filter((text) => text.startsWith("[session-call] MSG"));
  const toA = h.deliver.to(A).filter((text) => text.startsWith("[session-call] MSG"));
  suite.deepEqual(toB.map((text) => text.match(/seq=(\d+)/)[1]), ["1", "3"], "the callee is woken for caller messages, in order");
  suite.deepEqual(toA.map((text) => text.match(/seq=(\d+)/)[1]), ["2"], "the caller is woken for callee messages");
  suite.ok(toB[0].includes(`from=caller: 你好，订单卡在支付页`), "MSG names the sending side and the text");

  const messageEvents = h.push.to(B).filter((event) => event.type === "call/message").map((event) => event.seq);
  suite.deepEqual(messageEvents, [1, 2, 3], "the UI plane receives every message in arrival order");

  const bView = await h.hub.list({ from: B, callId });
  suite.deepEqual(bView.messages.map((message) => message.seq), [1, 2, 3], "the record keeps message order");
  suite.equal(bView.unread, 0, "reading the detail clears unread");
  suite.equal(bView.state, "active", "the record reports the live state");

  const hungUp = await h.hub.hangup({ from: A, callId });
  suite.equal(hungUp.state, "ended", "hangup ends the call");
  suite.equal(hungUp.outcome, "hangup-by-caller", "the outcome records who hung up");
  await h.hub.drainDeliveries();
  const hangupSignal = h.deliver.to(B).at(-1);
  suite.ok(hangupSignal.startsWith("[session-call] HANGUP"), "the callee is woken with HANGUP");
  suite.ok(hangupSignal.includes("outcome=hangup-by-caller"), "HANGUP carries the outcome");
  suite.equal(h.push.to(A).at(-1).outcome, "hangup-by-caller", "both UI planes learn the outcome");
}

console.log("\nsend after hangup is rejected");
{
  const h = harness();
  const { callId } = await h.hub.dial({ from: A, to: B });
  await h.hub.answer({ from: B, callId, decision: "accept" });
  await h.hub.hangup({ from: A, callId });
  await suite.throwsCode(() => h.hub.send({ from: A, callId, text: "x" }), "CALL_INVALID_STATE",
    "sending on an ended call fails");
  const again = await h.hub.hangup({ from: A, callId });
  suite.equal(again.alreadyApplied, true, "a repeated hangup is idempotent");
  suite.equal(h.clock.pending(), 0, "no timer survives the terminal transition");
}

console.log("\nreject");
{
  const h = harness();
  const { callId } = await h.hub.dial({ from: A, to: B });
  const rejected = await h.hub.answer({ from: B, callId, decision: "reject", reason: "正在开会" });
  suite.equal(rejected.state, "ended", "reject ends the call");
  const record = await h.hub.list({ from: A, callId });
  suite.equal(record.outcome, "rejected", "the record says rejected");
  suite.equal(record.reason, "正在开会", "the reason is kept");
  await h.hub.drainDeliveries();
  const signal = h.deliver.to(A).at(-1);
  suite.ok(signal.startsWith("[session-call] HANGUP") && signal.includes("outcome=rejected"),
    "the caller is woken with the rejection");
  suite.ok(signal.includes("正在开会"), "the rejection reason reaches the caller");
  suite.equal(h.push.to(B).at(-1).state, "ended", "the callee's ring banner is dismissed");
  suite.equal(h.clock.pending(), 0, "the RING timer is cleared");

  const repeat = await h.hub.answer({ from: B, callId, decision: "reject" });
  suite.equal(repeat.alreadyApplied, true, "a repeated reject is idempotent");
}

console.log("\nringing-time hangups");
{
  const cancel = harness();
  const { callId } = await cancel.hub.dial({ from: A, to: B });
  const cancelled = await cancel.hub.hangup({ from: A, callId });
  suite.equal(cancelled.outcome, "hangup-by-caller", "the caller cancelling the ring is a hangup");
  await cancel.hub.drainDeliveries();
  suite.ok(cancel.deliver.to(B).at(-1).includes("HANGUP"), "the callee learns the ring was cancelled");
  suite.equal(cancel.clock.pending(), 0, "cancelling clears the RING timer");

  const callee = harness();
  const ring = await callee.hub.dial({ from: A, to: B });
  const ended = await callee.hub.hangup({ from: B, callId: ring.callId });
  suite.equal(ended.outcome, "rejected", "the callee hanging up while ringing is a rejection");
  const record = await callee.hub.list({ from: A, callId: ring.callId });
  suite.equal(record.reason, "callee-hangup", "the default rejection reason is recorded");
}

console.log("\nmissed (RING timeout)");
{
  const h = harness();
  const { callId } = await h.hub.dial({ from: A, to: B });
  await h.clock.advance(RING_TIMEOUT_MS - 1);
  await h.hub.settle();
  suite.equal((await h.hub.list({ from: A, callId })).state, "ringing", "the ring holds until the deadline");
  await h.clock.advance(1);
  await h.hub.settle();
  const record = await h.hub.list({ from: A, callId });
  suite.equal(record.state, "ended", "the ring expires");
  suite.equal(record.outcome, "missed", "an unanswered ring is missed");
  await h.hub.drainDeliveries();
  suite.ok(h.deliver.to(A).at(-1).includes("outcome=missed"), "the caller is woken with MISSED");
  suite.equal(h.push.to(B).at(-1).state, "ended", "the callee's banner is dismissed");
  suite.equal(h.clock.pending(), 0, "the expired timer is gone");
  await suite.throwsCode(() => h.hub.answer({ from: B, callId, decision: "accept" }), "CALL_INVALID_STATE",
    "a late answer cannot accept a missed call (§2.3 step 7)");
}

console.log("\naddressing and eligibility");
{
  const h = harness();
  await suite.throwsCode(() => h.hub.dial({ from: A, to: "session-unknown" }), "CALL_TARGET_UNKNOWN",
    "an unknown target is refused");
  await suite.throwsCode(() => h.hub.dial({ from: A, to: A }), "CALL_TARGET_SELF", "calling yourself is refused");
  await suite.throwsCode(() => h.hub.dial({ from: A, to: "session-C" }), "CALL_TARGET_ARCHIVED",
    "an archived target is refused before signaling (§1.3 boundary 3)");
  // Dialing a never-used session would make the Host create an agent for it, so
  // the "call" would silently become a brand-new session (observed live).
  await suite.throwsCode(() => h.hub.dial({ from: A, to: "session-blank" }), "CALL_TARGET_BLANK",
    "a never-used session is refused instead of being materialised");
  suite.equal(h.storage.rows.size, 0, "a refused dial leaves no record");
  suite.equal(h.clock.pending(), 0, "a refused dial arms no timer");
  suite.equal(h.deliver.log.length, 0, "a refused dial sends no signal");

  // The opt-in is the caller taking responsibility for creating a session.
  const blankCall = await h.hub.dial({ from: A, to: "session-blank", allowBlank: true });
  suite.equal(blankCall.state, "ringing", "allowBlank:true is the explicit opt-in");
}

console.log("\n对方不可主动唤醒 (model plane unreachable) — boundary 2 compensation");
{
  // The callee's model cannot be woken at all (no live agent, resolution
  // failure, archived-in-flight). The call must still be perceivable: the UI
  // plane rings, the human can answer, and the model catches up via call.list.
  const h = harness({ unreachable: [B] });
  const { callId } = await h.hub.dial({ from: A, to: B, offer: "紧急" });
  suite.equal(h.deliver.reached(B), false, "no model-plane signal could be delivered");
  suite.equal(h.push.to(B).filter((event) => event.state === "ringing").length, 1,
    "the callee's UI plane still rings (the human can see the incoming call)");

  const answered = await h.service.answer(B, { callId, decision: "accept" });
  suite.equal(answered.state, "active", "the human-side accept connects the call without the model");

  const sent = await h.service.send(A, { callId, text: "先接通再说" });
  suite.equal(sent.seq, 1, "messages flow on the UI plane too");
  // The callee's model, once it runs, reads the whole conversation:
  const catchUp = await h.hub.list({ from: B, callId });
  suite.equal(catchUp.state, "active", "catch-up reports the call as active");
  suite.equal(catchUp.messages.length, 1, "catch-up replays the missed message");
  suite.equal(catchUp.unread, 0, "catch-up starts from the current record, not the lost signal");

  // With BOTH planes unavailable the call is unperceivable and must not exist.
  const both = harness({ unreachable: [B] });
  both.push.push = () => {
    throw new Error("no client");
  };
  await suite.throwsCode(() => both.hub.dial({ from: A, to: B }), "CALL_TARGET_NO_PLANE",
    "a call nobody can perceive is refused");
  suite.equal(both.storage.rows.size, 0, "the failed call is rolled back");
  suite.equal(both.clock.pending(), 0, "the failed call leaves no timer");

  // The UI plane must report *real* delivery, not "push was called": a port
  // that reports zero subscribers means the callee's page is not there, so the
  // same refusal applies even though the push itself did not throw.
  const silentUi = harness({ unreachable: [B], push: createPush({ clients: 0 }) });
  await suite.throwsCode(() => silentUi.hub.dial({ from: A, to: B }), "CALL_TARGET_NO_PLANE",
    "a push that reached no client does not count as a ring");
  suite.equal(silentUi.storage.rows.size, 0, "the unperceived call is rolled back");
  suite.equal(silentUi.clock.pending(), 0, "the unperceived call leaves no timer");

  // A rollback must also retract the UI it already showed. The caller's chip
  // said "呼叫中…"; if the record disappears without a terminal event, that chip
  // spins forever with nothing behind it. Reached sides therefore get
  // `call/state(ended, outcome:'delivery-failed')` before the record is dropped.
  const halfRung = harness({ unreachable: [B], push: createPush({ clients: { [A]: 1, [B]: 0 } }) });
  await suite.throwsCode(() => halfRung.hub.dial({ from: A, to: B }), "CALL_TARGET_NO_PLANE",
    "a caller-only ring is still refused when the callee is unreachable");
  const retraction = halfRung.push.to(A).at(-1);
  suite.equal(retraction.state, "ended", "the caller's UI is told the call ended");
  suite.equal(retraction.outcome, "delivery-failed", "the terminal outcome names the failed delivery");
  suite.equal(halfRung.push.to(A).filter((event) => event.state === "ringing").length, 1,
    "the caller saw the optimistic ring first");
  suite.equal(halfRung.storage.rows.size, 0, "the rolled-back call is not persisted");
  suite.equal(halfRung.clock.pending(), 0, "the rolled-back call leaves no timer");

  // ...while one attached client is enough, which is the boundary-2 case again.
  const oneClient = harness({ unreachable: [B], push: createPush({ clients: 1 }) });
  const dialed = await oneClient.hub.dial({ from: A, to: B });
  suite.equal(dialed.state, "ringing", "one attached client is enough to ring");
  suite.equal(oneClient.clock.pending(), 1, "a perceived call keeps its timer");
  oneClient.hub.dispose();
}

console.log("\nidentity and participation");
{
  const h = harness();
  const { callId } = await h.hub.dial({ from: A, to: B });
  await suite.throwsCode(() => h.hub.answer({ from: A, callId, decision: "accept" }), "CALL_DENIED",
    "the caller cannot answer its own call");
  await suite.throwsCode(() => h.hub.send({ from: "session-C", callId, text: "x" }), "CALL_DENIED",
    "a non-participant cannot send");
  await suite.throwsCode(() => h.hub.list({ from: "session-C", callId }), "CALL_NOT_FOUND",
    "a non-participant cannot read a call");
  suite.equal((await h.hub.list({ from: "session-C" })).length, 0, "a non-participant's summary list is empty");
  await suite.throwsCode(() => h.hub.answer({ from: B, callId: "call-missing", decision: "accept" }),
    "CALL_NOT_FOUND", "an unknown callId is reported as missing");
}

console.log("\nmessage limits");
{
  const h = harness();
  const { callId } = await h.hub.dial({ from: A, to: B });
  await h.hub.answer({ from: B, callId, decision: "accept" });
  await suite.throwsCode(() => h.hub.send({ from: A, callId, text: "x".repeat(MSG_MAX_CHARS + 1) }),
    "CALL_SEND_TOO_LARGE", "an oversized message is refused");
  for (let i = 0; i < MSG_KEEP + 5; i += 1) await h.hub.send({ from: A, callId, text: `m${i}` });
  const record = await h.hub.list({ from: B, callId, markRead: false });
  suite.equal(record.messages.length, MSG_KEEP, "only the newest messages are kept");
  suite.equal(record.seq, MSG_KEEP + 5, "the sequence keeps counting past the trim");
  suite.equal(record.messages.at(-1).text, `m${MSG_KEEP + 4}`, "the tail is the newest message");
}

console.log("\npeer-lost");
{
  const h = harness();
  const { callId } = await h.hub.dial({ from: A, to: B });
  await h.hub.answer({ from: B, callId, decision: "accept" });
  await h.hub.handleDisposed(B);
  const record = await h.hub.list({ from: A, callId });
  suite.equal(record.state, "ended", "a disposed peer ends the call");
  suite.equal(record.outcome, "peer-lost", "the outcome is peer-lost");
  await h.hub.drainDeliveries();
  suite.ok(h.deliver.to(A).at(-1).includes("outcome=peer-lost"), "the survivor is woken");

  const ringing = harness();
  const ring = await ringing.hub.dial({ from: A, to: B });
  await ringing.hub.handleDisposed(B);
  const ringRecord = await ringing.hub.list({ from: A, callId: ring.callId });
  suite.equal(ringRecord.outcome, "peer-lost", "a ring whose callee died is resolved, not left pending");
  suite.equal(ringing.clock.pending(), 0, "no timer survives a dead callee");
}

console.log("\ncrash recovery (§1.3 boundary 5)");
{
  const deadline = Date.now();
  const clock = createClock();
  const seed = [
    {
      callId: "call-ringing",
      caller: { sessionId: A, title: "客服前台" },
      callee: { sessionId: B, title: "值班工程师" },
      offer: "",
      state: "ringing",
      seq: 0,
      messages: [],
      unread: { caller: 0, callee: 0 },
      createdAt: clock.now(),
      ringExpiresAt: clock.now() + 60000,
      ringResend: 0,
      ringDelivered: false,
    },
    {
      callId: "call-active",
      caller: { sessionId: A, title: "客服前台" },
      callee: { sessionId: B, title: "值班工程师" },
      offer: "",
      state: "active",
      seq: 1,
      messages: [{ seq: 1, from: "caller", text: "在吗", at: new Date(deadline).toISOString() }],
      unread: { caller: 0, callee: 1 },
      createdAt: clock.now() - 1000,
      ringExpiresAt: clock.now() - 900,
      acceptedAt: clock.now() - 950,
      ringResend: 0,
      ringDelivered: true,
    },
  ];
  const h = harness({ storage: createStorage(seed), clock });
  await h.hub.whenReady();
  const ring = await h.hub.list({ from: B, callId: "call-ringing" });
  suite.equal(ring.state, "ringing", "an unexpired ring survives the restart");
  suite.equal(h.deliver.to(B).filter((text) => text.includes("RING")).length, 1,
    "an unconfirmed RING is resent once");
  suite.ok(h.push.to(B).some((event) => event.state === "ringing"), "the UI plane is re-primed after a restart");
  suite.equal(h.clock.pending(), 1, "the recovered ring re-arms its timer");

  const active = await h.hub.list({ from: A, callId: "call-active" });
  suite.equal(active.state, "active", "an active call survives the restart");
  suite.equal(active.recovered, true, "the recovered call is marked");
  suite.equal(h.deliver.to(B).filter((text) => text.includes("RING") && text.includes("call-active")).length, 0,
    "a delivered RING is not resent");
  const resumed = await h.hub.send({ from: A, callId: "call-active", text: "继续" });
  suite.equal(resumed.seq, 2, "a recovered call keeps its sequence and stays usable");
  suite.ok(RING_RESEND_MAX >= 1, "the resend ceiling is bounded");
}

console.log("\nrecovery tolerates malformed stored records");
{
  // Regression: a stored ringing record without a usable `ringExpiresAt` (older
  // shape, migration, hand-edited file) used to throw
  // `RangeError: Invalid time value` inside recovery, which aborted the whole
  // table load — the plugin booted with no calls at all. It must instead be
  // resolved as missed, and no NaN timer may be armed.
  const seed = [
    {
      callId: "call-legacy",
      caller: { sessionId: A, title: "客服前台" },
      callee: { sessionId: B, title: "值班工程师" },
      state: "ringing",
      seq: 0,
      messages: [],
    },
    {
      callId: "call-string-expiry",
      caller: { sessionId: A, title: "客服前台" },
      callee: { sessionId: B, title: "值班工程师" },
      state: "ringing",
      seq: 0,
      messages: [],
      ringExpiresAt: "not-a-number",
      createdAt: "also-not-a-number",
    },
  ];
  const h = harness({ storage: createStorage(seed) });
  let failure;
  try {
    await h.hub.whenReady();
  } catch (error) {
    failure = error;
  }
  suite.equal(failure, undefined, "recovery does not throw on a malformed record");
  for (const callId of ["call-legacy", "call-string-expiry"]) {
    const record = await h.hub.list({ from: A, callId });
    suite.equal(record.state, "ended", `${callId} is resolved`);
    suite.equal(record.outcome, "missed", `${callId} with no usable expiry counts as missed`);
  }
  suite.equal(h.clock.pending(), 0, "no NaN timer is armed for a malformed record");
  await suite.throwsCode(() => h.hub.answer({ from: B, callId: "call-legacy", decision: "accept" }),
    "CALL_INVALID_STATE", "a resolved legacy ring cannot be answered late");
}

console.log("\npersistence round-trip (real file backend)");
{
  // The memory port above proves the state machine; this proves the *durable*
  // path: records written by one hub instance must be readable by a fresh
  // instance that never shared process state, which is what `storageDomain`
  // buys over an in-memory Map.
  const dir = mkdtempSync(join(tmpdir(), "session-call-"));
  const file = join(dir, "calls.json");
  /** File-backed stand-in for the `session_call` domain table. */
  const fileStorage = (path) => {
    const read = () => {
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch (_) {
        return {};
      }
    };
    const write = (rows) => writeFileSync(path, JSON.stringify(rows, null, 2));
    return {
      async load() {
        return Object.values(read());
      },
      async put(record) {
        const rows = read();
        rows[record.callId] = record;
        write(rows);
      },
      async remove(callId) {
        const rows = read();
        delete rows[callId];
        write(rows);
      },
      async close() {},
    };
  };

  try {
    const clockA = createClock();
    const first = harness({ storage: fileStorage(file), clock: clockA });
    const { callId } = await first.hub.dial({ from: A, to: B, offer: "落盘验证" });
    await first.hub.answer({ from: B, callId, decision: "accept" });
    await first.hub.send({ from: A, callId, text: "第一条" });
    first.hub.dispose();

    const onDisk = JSON.parse(readFileSync(file, "utf8"));
    suite.equal(onDisk[callId]?.state, "active", "the call reached the disk while active");
    suite.equal(onDisk[callId]?.messages?.length, 1, "the message reached the disk");
    suite.equal(onDisk[callId]?.seq, 1, "the sequence reached the disk");

    // A brand-new hub with no shared process memory, reading the same file.
    const clockB = createClock(clockA.now() + 5000);
    const second = harness({ storage: fileStorage(file), clock: clockB });
    await second.hub.whenReady();
    const recovered = await second.hub.list({ from: B, callId });
    suite.equal(recovered.state, "active", "a fresh instance recovers the active call from disk");
    suite.equal(recovered.recovered, true, "the recovered call is marked");
    suite.equal(recovered.messages.length, 1, "the recovered call keeps its message history");
    const resumed = await second.hub.send({ from: B, callId, text: "第二条" });
    suite.equal(resumed.seq, 2, "the recovered call continues its sequence");
    const persistedAgain = JSON.parse(readFileSync(file, "utf8"));
    suite.equal(persistedAgain[callId]?.messages?.length, 2, "the new message persisted too");
    suite.equal((await second.hub.hangup({ from: A, callId })).outcome, "hangup-by-caller",
      "the recovered call can be ended normally");
    suite.equal(second.clock.pending(), 0, "no timer leaks out of recovery");
    second.hub.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\nno residual effects");
{
  const h = harness();
  const before = h.service.subscriberCount();
  const unsubscribe = h.service.subscribe(A, () => {});
  suite.equal(h.service.subscriberCount(), before + 1, "subscribing registers a listener");

  const { callId } = await h.hub.dial({ from: A, to: B });
  suite.equal(h.hub.stats().timers, 1, "a ringing call holds one timer");
  await h.hub.answer({ from: B, callId, decision: "accept" });
  await h.hub.send({ from: A, callId, text: "hi" });
  await h.hub.hangup({ from: B, callId });
  const stats = h.hub.stats();
  suite.equal(stats.timers, 0, "no timer survives the call");
  suite.equal(stats.active, 0, "no call is left active");
  suite.equal(stats.ringing, 0, "no call is left ringing");
  suite.equal((await h.service.pending(A)).length, 0, "no pending call is left for the caller");
  suite.equal((await h.service.pending(B)).length, 0, "no pending call is left for the callee");

  unsubscribe();
  suite.equal(h.service.subscriberCount(), before, "unsubscribing removes the listener");
  h.service.dispose();
  suite.equal(h.service.subscriberCount(), 0, "service disposal drops every UI subscriber");

  const live = harness();
  await live.hub.dial({ from: A, to: B });
  suite.equal(live.clock.pending(), 1, "a live ring has a timer to dispose");
  live.hub.dispose();
  suite.equal(live.clock.pending(), 0, "hub disposal clears every armed timer");
}

suite.summary();
