#!/usr/bin/env node
/**
 * Notification-policy gate (`notifyMode`).
 *
 * The channel used to wake the peer's model for *every* signal, so one short
 * call produced a turn per `CONNECTED`, per `MSG` and per `HANGUP` — an event
 * storm that burned a full context each time. This suite pins the policy that
 * replaced it:
 *
 *   quiet     RING wakes; MSG wakes once per burst; state notices never wake
 *   wake-all  the old one-turn-per-event behaviour (opt-in)
 *   off       the model plane is never woken; record + UI plane carry it
 *
 * Run: node dsh-session-call/test/notify-policy.mjs
 */
import { CallError, RING_TIMEOUT_MS } from "../lib/protocol.js";
import { CallHub } from "../lib/hub.js";
import { createCallService } from "../lib/service.js";
import { createClock, createDeliver, createPush, createStorage } from "./helpers.mjs";

const suite = (() => {
  let passed = 0;
  const failures = [];
  return {
    ok(condition, name) {
      if (condition) passed += 1;
      else failures.push(name);
    },
    equal(actual, expected, name) {
      this.ok(actual === expected, `${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    },
    async throws(fn, code, name) {
      try {
        await fn();
        failures.push(`${name} (expected ${code}, nothing thrown)`);
      } catch (error) {
        this.ok(error instanceof CallError || error?.code !== undefined, `${name} (threw a call error)`);
        this.equal(error?.code, code, name);
      }
    },
    summary() {
      for (const name of failures) console.error(`FAIL ${name}`);
      console.log(`notify-policy: ${passed}/${passed + failures.length} checks passed`);
      return failures.length === 0;
    },
  };
})();

const A = "session-A";
const B = "session-B";
/** Promise timer used only by the suspended-delivery race below. */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DIRECTORY = [
  { sessionId: A, title: "呼叫方", running: true },
  { sessionId: B, title: "被叫方", running: true },
];

/**
 * Build one hub over fresh fakes.
 * @param {object} [options] - `{notifyMode, clients, deliver}`.
 * @returns {object} harness.
 */
function harness(options = {}) {
  const clock = createClock();
  const storage = createStorage();
  const deliver = options.deliver ?? createDeliver();
  const push = createPush({ clients: options.clients ?? 1 });
  const hub = new CallHub({
    storage,
    deliver: (sessionId, text, options) => deliver.deliver(sessionId, text, options),
    push: (sessionId, event) => push.push(sessionId, event),
    listSessions: async () => DIRECTORY.map((row) => ({ ...row })),
    isArchived: () => false,
    config: { ringTimeoutMs: RING_TIMEOUT_MS, retentionDays: 7, notifyMode: options.notifyMode, wakePolicy: options.wakePolicy },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noticeWindowMs: options.noticeWindowMs ?? 500,
    noticeMaxMs: options.noticeMaxMs ?? 5000,
    uuid: () => "00000000-0000-4000-8000-000000000000",
  });
  return { hub, clock, deliver, push, storage, service: createCallService({ hub }) };
}

console.log("quiet (default policy)");
{
  const h = harness({ notifyMode: "quiet" });
  const call = await h.hub.dial({ from: A, to: B, offer: "优先测试" });
  suite.equal(h.deliver.to(B).length, 1, "RING still wakes the callee");

  await h.hub.answer({ from: B, callId: call.callId, decision: "accept" });
  await h.hub.drainDeliveries();
  suite.equal(h.deliver.reached(A), false, "CONNECTED does not wake the caller");

  const before = h.deliver.to(B).length;
  await h.hub.send({ from: A, callId: call.callId, text: "第一条" });
  await h.hub.send({ from: A, callId: call.callId, text: "第二条" });
  await h.clock.advance(600);
  await h.hub.drainDeliveries();
  const burst = h.deliver.to(B).slice(before);
  suite.equal(burst.length, 1, "a message burst becomes exactly one wake");
  suite.ok(burst[0]?.includes("第一条") && burst[0]?.includes("第二条"), "the batched wake carries both messages");
  suite.ok(burst[0]?.includes("2 messages"), "the batched wake says how many it merged");

  await h.hub.hangup({ from: A, callId: call.callId, reason: "结束" });
  await h.hub.drainDeliveries();
  const hangupWakes = h.deliver.to(B).filter((text) => text.includes("HANGUP")).length;
  suite.equal(hangupWakes, 0, "HANGUP does not wake anybody");
}

console.log("wake-all (legacy behaviour, opt-in)");
{
  const h = harness({ notifyMode: "wake-all" });
  const call = await h.hub.dial({ from: A, to: B });
  await h.hub.answer({ from: B, callId: call.callId, decision: "accept" });
  await h.hub.drainDeliveries();
  suite.equal(h.deliver.to(A).filter((text) => text.includes("CONNECTED")).length, 1,
    "wake-all still delivers CONNECTED as its own turn");

  const before = h.deliver.to(B).length;
  await h.hub.send({ from: A, callId: call.callId, text: "一条一条" });
  await h.hub.send({ from: A, callId: call.callId, text: "不要合并" });
  await h.hub.drainDeliveries();
  suite.equal(h.deliver.to(B).length - before, 2, "wake-all delivers each message separately");

  await h.hub.hangup({ from: A, callId: call.callId });
  await h.hub.drainDeliveries();
  suite.equal(h.deliver.to(B).filter((text) => text.includes("HANGUP")).length, 1,
    "wake-all delivers HANGUP as its own turn");
}

console.log("off (UI plane only)");
{
  const h = harness({ notifyMode: "off", clients: 1 });
  const call = await h.hub.dial({ from: A, to: B });
  suite.equal(h.deliver.to(B).length, 0, "off never wakes the callee's model");
  suite.equal(h.push.to(B).filter((e) => e.state === "ringing").length, 1,
    "the ringing still reaches the callee's client");
  suite.equal(call.state, "ringing", "the call still rings with the model plane off");
}

console.log("steer: a sender may ask to interrupt a busy peer");
{
  const h = harness({ notifyMode: "quiet" });
  const call = await h.hub.dial({ from: A, to: B, offer: "steer probe" });
  await h.hub.answer({ from: B, callId: call.callId, decision: "accept" });
  await h.hub.drainDeliveries();

  // A plain send must NOT interrupt: politeness is the default.
  // (Slice from here: the RING legitimately arrived steered.)
  const beforePlain = h.deliver.log.length;
  const plain = await h.hub.send({ from: A, callId: call.callId, text: "普通消息" });
  await h.clock.advance(600);
  await h.hub.drainDeliveries();
  suite.equal(plain.steer, undefined, "a plain send does not claim urgency");
  const plainBatch = h.deliver.log.slice(beforePlain);
  suite.equal(plainBatch.length > 0 && plainBatch.every((e) => e.steer !== true), true,
    "a plain send arrives without steering");

  // An explicit steer request must reach the delivery port flagged.
  const beforeUrgent = h.deliver.log.length;
  const urgent = await h.hub.send({ from: A, callId: call.callId, text: "紧急消息", steer: true });
  await h.clock.advance(600);
  await h.hub.drainDeliveries();
  suite.equal(urgent.steer, true, "steer:true is honoured when wakePolicy allows it");
  const urgentBatch = h.deliver.log.slice(beforeUrgent);
  suite.equal(urgentBatch.length > 0 && urgentBatch.some((e) => e.steer === true), true,
    "the delivery port sees the interrupt request");

  // A non-boolean is a caller error, not a silent coercion.
  await suite.throws(
    () => h.hub.send({ from: A, callId: call.callId, text: "x", steer: "yes" }),
    "CALL_INVALID_ARGS",
    "a non-boolean steer is rejected",
  );
}

console.log("wakePolicy: the receiver gets the final say");
{
  // RING always *asks* to interrupt — but a queue-only receiver downgrades it.
  const queued = harness({ notifyMode: "quiet", wakePolicy: "queue" });
  const call = await queued.hub.dial({ from: A, to: B, offer: "queue policy" });
  await queued.hub.answer({ from: B, callId: call.callId, decision: "accept" });
  await queued.clock.advance(600);
  await queued.hub.drainDeliveries();
  suite.equal(queued.deliver.steered(B), false,
    "wakePolicy:queue downgrades even the RING to a plain followup");
  suite.ok(queued.deliver.to(B).length >= 1, "the RING is still delivered (queued, not dropped)");

  const urgent = await queued.hub.send({ from: A, callId: call.callId, text: "想插话", steer: true });
  await queued.clock.advance(600);
  await queued.hub.drainDeliveries();
  suite.equal(urgent.steer, false,
    "the send result reports steer:false so the caller learns it was downgraded");

  // The policy is reported before dialing, so a caller need not discover it by failing.
  const reported = await queued.hub.status({ from: A });
  suite.equal(reported.wakePolicy, "queue", "call_status reports the receiver's wakePolicy");
  const single = await queued.hub.status({ from: A, sessionId: B });
  suite.equal(single.wakePolicy, "queue", "the single-session view reports it too");

  // Default policy: reported as always, and a steer request survives.
  const allowed = harness({ notifyMode: "quiet" });
  const open = await allowed.hub.status({ from: A });
  suite.equal(open.wakePolicy, "always", "the default wakePolicy is reported as always");
}

console.log("sliding debounce: a message inside the window pushes the deadline out");
{
  const h = harness({ notifyMode: "quiet", noticeWindowMs: 500, noticeMaxMs: 5000 });
  const call = await h.hub.dial({ from: A, to: B });
  await h.hub.answer({ from: B, callId: call.callId, decision: "accept" });
  const before = h.deliver.to(B).length;

  await h.hub.send({ from: A, callId: call.callId, text: "第一条" });
  await h.clock.advance(300);
  await h.hub.send({ from: A, callId: call.callId, text: "第二条" });
  await h.clock.advance(300);
  suite.equal(h.deliver.to(B).length - before, 0,
    "the second message restarts the window instead of letting the first flush");
  await h.clock.advance(300);
  await h.hub.drainDeliveries();
  const merged = h.deliver.to(B).slice(before);
  suite.equal(merged.length, 1, "the pushed-back deadline still delivers exactly one wake");
  suite.ok(merged[0]?.includes("第一条") && merged[0]?.includes("第二条"), "both messages are in the merged wake");
}

console.log("the ceiling stops a busy conversation from starving delivery");
{
  const h = harness({ notifyMode: "quiet", noticeWindowMs: 500, noticeMaxMs: 800 });
  const call = await h.hub.dial({ from: A, to: B });
  await h.hub.answer({ from: B, callId: call.callId, decision: "accept" });
  const before = h.deliver.to(B).length;
  await h.hub.send({ from: A, callId: call.callId, text: "a" });
  await h.clock.advance(400);
  await h.hub.send({ from: A, callId: call.callId, text: "b" });
  await h.clock.advance(400);
  await h.hub.send({ from: A, callId: call.callId, text: "c" });
  await h.clock.advance(200);
  await h.hub.drainDeliveries();
  suite.ok(h.deliver.to(B).length - before >= 1, "delivery is not postponed past the ceiling");
}

console.log("a message queued before hangup must not wake afterwards");
{
  const h = harness({ notifyMode: "quiet" });
  const call = await h.hub.dial({ from: A, to: B });
  await h.hub.answer({ from: B, callId: call.callId, decision: "accept" });
  const before = h.deliver.to(B).length;
  await h.hub.send({ from: A, callId: call.callId, text: "发完就挂" });
  // Hang up inside the coalescing window: the buffered MSG is now stale.
  await h.hub.hangup({ from: A, callId: call.callId, reason: "结束" });
  await h.clock.advance(600);
  await h.hub.drainDeliveries();
  suite.equal(h.deliver.to(B).length - before, 0,
    "a MSG buffered before hangup does not wake a model afterwards");
  const record = await h.hub.list({ from: A, callId: call.callId });
  suite.equal(record.messages.at(-1)?.text, "发完就挂", "the message is still in the record (catch-up)");
}

console.log("hangup while delivery is suspended cannot inject the MSG");
{
  // Regression for the real-Host race: `resolveAgent` (and the lazy message
  // factory import) can suspend after the hub has already approved the
  // delivery. A hangup during that suspension must win — otherwise the peer's
  // model is woken with a message from a call that no longer exists. The
  // offline suite drives the REAL delivery port against a suspended resolver.
  const { createDeliver } = await import("../index.js");
  const factory = (spec) => ({ role: "user", content: spec.content });
  const injected = [];
  let release;
  let entered;
  let held = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { entered = resolve; });
  const suspendedCtx = {
    get(name) {
      if (name === "sessionController") {
        return {
          async resolveAgent() {
            // Only the MSG delivery is suspended; the RING during `dial` must
            // pass through or the dial itself would block on this gate.
            if (held) {
              entered();
              await gate;
            }
            return { agent: { followup: (message) => injected.push(message), session: {} } };
          },
        };
      }
      if (name === "sessions") return { flush: async () => true };
      return undefined;
    },
  };
  const h = harness({
    notifyMode: "quiet",
    deliver: { deliver: createDeliver(suspendedCtx, factory) },
  });
  try {
    const call = await h.hub.dial({ from: A, to: B, offer: "held resolver" });
    await h.hub.answer({ from: B, callId: call.callId, decision: "accept" });
    // Arm the suspension, then push the buffered MSG through the fake clock so
    // its delivery actually enters `resolveAgent` and parks on the gate.
    held = true;
    await h.hub.send({ from: A, callId: call.callId, text: "SLOW_CANCEL" });
    await h.clock.advance(600);
    await Promise.race([reached, pause(2000).then(() => {
      throw new Error("delivery never entered resolveAgent");
    })]);
    // The call ends while the resolver is suspended.
    await h.hub.hangup({ from: A, callId: call.callId, reason: "raced" });
    release();
    await h.hub.drainDeliveries();
    const staleMsg = injected.filter((message) =>
      JSON.stringify(message).includes("SLOW_CANCEL"));
    suite.equal(staleMsg.length, 0,
      "no followup happens after the call ended during resolveAgent");
    suite.ok(injected.some((message) => JSON.stringify(message).includes("RING")),
      "the RING itself was delivered before the suspension (control)");
  } finally {
    release?.();
    h.hub.dispose();
  }
}

console.log("unreachable target: two distinct codes");
{
  const h = harness({ notifyMode: "quiet", clients: 0 });
  h.deliver.setUnreachable(B);
  const original = h.deliver.deliver;
  h.deliver.deliver = async (sessionId, text) => {
    if (sessionId === B) throw new Error(`cannot resolve session ${sessionId}`);
    return original.call(h.deliver, sessionId, text);
  };
  await suite.throws(
    () => h.hub.dial({ from: A, to: B }),
    "CALL_TARGET_UNRESUMABLE",
    "an unresumable session reports CALL_TARGET_UNRESUMABLE",
  );
}

{
  const h = harness({ notifyMode: "quiet", clients: 0 });
  h.deliver.setUnreachable(B);
  await suite.throws(
    () => h.hub.dial({ from: A, to: B }),
    "CALL_TARGET_NO_PLANE",
    "a reachable-but-deaf session reports CALL_TARGET_NO_PLANE",
  );
}

process.exit(suite.summary() ? 0 : 1);
