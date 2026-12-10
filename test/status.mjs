#!/usr/bin/env node
/**
 * `call_status` gate: "can this peer take a call right now?"
 *
 * `call_sessions` reports whether an Agent exists. That is not the same as
 * "free": a session in the middle of its own turn has a live Agent and still
 * cannot answer until that turn ends — which is exactly the case that made a
 * live test ring for two minutes and go `missed`. This suite pins the fields
 * that let a caller see the difference before dialing.
 *
 * Run: node dsh-session-call/test/status.mjs
 */
import { RING_TIMEOUT_MS } from "../lib/protocol.js";
import { CallHub } from "../lib/hub.js";
import { createClock, createDeliver, createPush, createStorage } from "./helpers.mjs";

const checks = [];
function equal(actual, expected, name) {
  if (actual === expected) checks.push({ name, ok: true });
  else checks.push({ name, ok: false, detail: `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}` });
}

const NOW = Date.UTC(2026, 11, 10, 4, 0, 0);
const ROWS = [
  { sessionId: "session-me", title: "我", running: true, agentAvailable: true, updatedAt: NOW - 1000 },
  { sessionId: "session-busy", title: "跑满了吗", running: true, agentAvailable: true, updatedAt: NOW - 2000 },
  { sessionId: "session-idle", title: "空闲会话", running: false, agentAvailable: true, updatedAt: NOW - 3600000 },
  { sessionId: "session-blank", title: "新会话", running: false, agentAvailable: false, updatedAt: NOW - 5000, blank: true },
];

const clock = createClock(NOW);
const hub = new CallHub({
  storage: createStorage(),
  deliver: () => Promise.resolve(),
  push: () => 1,
  listSessions: async () => ROWS.map((row) => ({ ...row })),
  isArchived: (sessionId) => sessionId === "session-blank",
  config: { ringTimeoutMs: RING_TIMEOUT_MS, retentionDays: 7 },
  now: clock.now,
  setTimeout: clock.setTimeout,
  clearTimeout: clock.clearTimeout,
  uuid: () => "00000000-0000-4000-8000-000000000000",
});

// One session: busy is distinguishable from merely existing.
const busy = await hub.status({ from: "session-me", sessionId: "session-busy" });
equal(busy.session.busy, true, "a session mid-turn reports busy");
equal(busy.session.running, true, "running mirrors the runtime flag");
equal(busy.session.idleMs, 2000, "idleMs measures time since the last activity");
equal(busy.session.archived, false, "archived is reported separately from busy");

const idle = await hub.status({ from: "session-me", sessionId: "session-idle" });
equal(idle.session.busy, false, "an idle session is not busy");

const blank = await hub.status({ from: "session-me", sessionId: "session-blank" });
equal(blank.session.blank, true, "blank sessions say so");
equal(blank.session.archived, true, "archived sessions say so");

// List form: counts over every session except the caller.
const all = await hub.status({ from: "session-busy" });
equal(all.counts.visible, 3, "the caller is excluded from the list");
equal(all.counts.busy, 1, "counts reflect the remaining sessions");
equal(all.sessions.length, 3, "every visible sibling is described");

// runningOnly: the short answer to "who is busy?".
const busyOnly = await hub.status({ from: "session-me", runningOnly: true });
equal(busyOnly.sessions.length, 1, "runningOnly returns just the busy sessions");
equal(busyOnly.sessions[0].sessionId, "session-busy", "the busy session is the one listed");

// A pending call is surfaced on the peer row, so a caller does not dial twice.
await hub.dial({ from: "session-me", to: "session-busy", offer: "status probe" });
const withPending = await hub.status({ from: "session-busy", sessionId: "session-me" });
equal(withPending.session.pendingCall?.state, "ringing", "the peer shows the ringing call it is in");
equal(withPending.session.pendingCall?.role, "caller", "the role is from the inspected session's point of view");

let unknown;
try {
  await hub.status({ from: "session-me", sessionId: "session-nope" });
} catch (error) {
  unknown = error.code;
}
equal(unknown, "CALL_TARGET_UNKNOWN", "an unknown session id is rejected with a stable code");

// A busy callee extends the RING window instead of being judged missed.
{
  let busyNow = true;
  const clock2 = createClock(NOW);
  const rows2 = [
    { sessionId: "session-me", title: "我", running: false, agentAvailable: true, updatedAt: NOW },
    { sessionId: "session-busy", title: "忙", running: true, agentAvailable: true, updatedAt: NOW },
  ];
  const hub2 = new CallHub({
    storage: createStorage(),
    deliver: () => Promise.resolve(),
    push: () => 1,
    listSessions: async () => rows2.map((row) => ({ ...row, running: row.sessionId === "session-busy" ? busyNow : row.running })),
    isArchived: () => false,
    config: { ringTimeoutMs: RING_TIMEOUT_MS, retentionDays: 7 },
    now: clock2.now,
    setTimeout: clock2.setTimeout,
    clearTimeout: clock2.clearTimeout,
    uuid: () => "00000000-0000-4000-8000-000000000000",
  });
  const call = await hub2.dial({ from: "session-me", to: "session-busy" });
  equal(call.peer.busy, true, "dial tells the caller the peer is busy");

  await clock2.advance(RING_TIMEOUT_MS + 10);
  await hub2.settle();
  const stillUp = await hub2.list({ from: "session-me", callId: call.callId });
  equal(stillUp.state, "ringing", "a busy callee extends the ring instead of missing it");

  // Once it stops being busy the next expiry really does end the call.
  busyNow = false;
  await clock2.advance(RING_TIMEOUT_MS + 10);
  await hub2.settle();
  const ended = await hub2.list({ from: "session-me", callId: call.callId });
  equal(ended.state, "ended", "an idle callee still expires normally");
  equal(ended.outcome, "missed", "the outcome is still missed");
}

// A poll-only Client must count as "a page is live": the Client half polls
// `state()` instead of holding a push subscription, so judging reachability by
// subscriber count alone made every real deployment look deaf to `dial`.
{
  const clock3 = createClock(NOW);
  const rows3 = [
    { sessionId: "session-me", title: "我", running: false, agentAvailable: true, updatedAt: NOW },
    { sessionId: "session-poll", title: "轮询会话", running: false, agentAvailable: false, updatedAt: NOW },
  ];
  const hub3 = new CallHub({
    storage: createStorage(),
    // Never wakes the model: this call must survive on the UI plane alone.
    deliver: async () => { throw new Error("model plane unreachable"); },
    // No push subscriber at all — exactly what a polling Client looks like.
    push: () => 0,
    listSessions: async () => rows3.map((row) => ({ ...row })),
    isArchived: () => false,
    config: { ringTimeoutMs: RING_TIMEOUT_MS, retentionDays: 7 },
    now: clock3.now,
    setTimeout: clock3.setTimeout,
    clearTimeout: clock3.clearTimeout,
    uuid: () => "00000000-0000-4000-8000-000000000000",
  });
  // The Client polls `state()`, which reads `pendingFor`: that is the liveness signal.
  await hub3.pendingFor("session-poll");
  const call3 = await hub3.dial({ from: "session-me", to: "session-poll" });
  equal(call3.state, "ringing", "a poll-only Client is enough to ring, with no push subscriber");

  // A session that never polled and has no subscriber is still unreachable.
  let refused;
  try {
    await hub3.dial({ from: "session-me", to: "session-never-polled" });
  } catch (error) {
    refused = error.code;
  }
  equal(refused, "CALL_TARGET_UNKNOWN", "an unknown session is still unknown");
}

const failed = checks.filter((entry) => !entry.ok);
for (const entry of failed) console.error(`FAIL ${entry.name}: ${entry.detail}`);
console.log(`status: ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
