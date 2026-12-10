#!/usr/bin/env node
/**
 * Face contract gate (t11-G3).
 *
 * The gateway does not merely *read* a descriptor: it
 *   - calls `codec.create().parse(value)` on every parameter and on the
 *     result (dsh-api-gateway/lib/index.js),
 *   - and applies the service method positionally via
 *     `descriptor.parameters.map(...)` + `Reflect.apply`.
 *
 * Both were violated for three review rounds while the rest of the suite was
 * green, so this file asserts the two contracts directly instead of trusting
 * the shape of a hand-written stub.
 *
 * Run: node dsh-session-call/test/face-contract.mjs
 */
import assert from "node:assert/strict";

import { TYPERT } from "../lib/typert.host.js";
import { createCallService } from "../lib/service.js";

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, error });
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, error });
  }
}

const invocations = TYPERT.invocations ?? [];
const sessionId = "session-face-contract";

/** A hub that answers every call with a fixed shape; the contract gate is
 * about argument plumbing and codecs, not call semantics. */
const hub = {
  state: () => ({ calls: [], pending: 0 }),
  sessions: () => ({ sessions: [] }),
  pending: () => [],
  list: () => [],
  dial: () => ({ callId: "call-contract", state: "ringing" }),
  answer: (args) => ({ callId: args.callId, state: "active", decision: args.decision }),
  send: (args) => ({ callId: args.callId, state: "active", text: args.text }),
  hangup: (args) => ({ callId: args.callId, state: "ended", reason: args.reason }),
  subscribe: () => () => {},
  emit: () => 0,
  subscriberCount: () => 0,
  dispose: () => {},
};

const service = createCallService({
  hub,
  logger: { warn() {}, info() {}, debug() {} },
  storageMode: "memory",
  identityOf: () => sessionId,
});

check("manifest exposes four invocations", () => {
  assert.equal(invocations.length, 4);
});

for (const descriptor of invocations) {
  const { method, parameters, result } = descriptor;

  check(`${method}: service exposes the method`, () => {
    assert.equal(typeof service[method], "function");
  });

  check(`${method}: service arity matches descriptor parameters`, () => {
    assert.equal(service[method].length, parameters.length);
  });

  for (const parameter of parameters) {
    check(`${method}.${parameter.name}: codec.create().parse is callable`, () => {
      const created = parameter.codec.create();
      assert.equal(typeof created.parse, "function");
      assert.equal(typeof created.safeParse, "function");
      assert.equal(typeof created.optional, "function");
    });
    check(`${method}.${parameter.name}: codec.decode is callable`, () => {
      assert.equal(typeof parameter.codec.decode, "function");
    });
  }

  check(`${method}: result codec is a strict schema`, () => {
    assert.equal(result.mode, "strict");
    const created = result.create();
    assert.equal(typeof created.parse, "function");
    assert.equal(typeof result.decode, "function");
  });
}

// Positional wire call: this is exactly what the gateway does.
await checkAsync("answer accepts positional wire arguments", async () => {
  const out = await service.answer(sessionId, "call-positional", "accept", "because");
  assert.equal(out.callId, "call-positional");
  assert.equal(out.decision, "accept");
});

await checkAsync("send accepts positional wire arguments", async () => {
  const out = await service.send(sessionId, "call-positional", "hello");
  assert.equal(out.callId, "call-positional");
  assert.equal(out.text, "hello");
});

await checkAsync("hangup accepts positional wire arguments", async () => {
  const out = await service.hangup(sessionId, "call-positional", "done");
  assert.equal(out.callId, "call-positional");
  assert.equal(out.reason, "done");
});

// In-process callers still pass objects; keep that path alive.
await checkAsync("object-shaped arguments still work", async () => {
  const out = await service.answer(sessionId, { callId: "call-object", decision: "reject" });
  assert.equal(out.callId, "call-object");
  assert.equal(out.decision, "reject");
});

const failures = checks.filter((entry) => !entry.ok);
const passed = checks.length - failures.length;
for (const entry of failures) {
  console.error(`FAIL ${entry.name}: ${entry.error?.message ?? entry.error}`);
}
console.log(`face-contract: ${passed}/${checks.length} checks passed`);
process.exit(failures.length === 0 ? 0 : 1);
