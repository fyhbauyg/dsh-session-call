/**
 * Structure + UI-plane smoke test.
 *
 * Covers the parts of the contract that are not the state machine itself:
 *   - the bundle is loadable and complete (`package.json`, patch, entries);
 *   - the six `call.*` tools match DESIGN.md §4.1 (names, required inputs,
 *     output schema + render, identity taken from the runtime, never args);
 *   - the Client half turns a Host `call/state(ringing)` push into a visible
 *     incoming-call banner with working accept/reject actions — i.e. the
 *     callee can perceive the call *before its model runs* (§1.1 UI plane,
 *     §1.3 boundary-2 compensation);
 *   - the Client half leaks no listener across unload.
 *
 * Run: node dsh-session-call/test/smoke.mjs
 * @module dsh-session-call/test/smoke
 */
import {
  PKG_DIR,
  createClientContext,
  createSuite,
  findByClass,
  loadClientBundle,
  readPkgFile,
  textOf,
  typesOf,
} from "./helpers.mjs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const suite = createSuite("smoke");
const pkg = JSON.parse(readPkgFile("package.json"));

console.log("bundle structure");
suite.equal(pkg.name, "dsh-session-call", "package name");
suite.equal(pkg.type, "module", "package is ESM");
suite.equal(pkg.exports["."], "./index.js", "host entry export");
suite.equal(pkg.exports["./client"], "./client.js", "client entry export");
suite.equal(pkg.dsh?.bundle?.patch, "./cordis.patch.yml", "bundle patch declared");
// The GUI half is not shipped: it never rendered in a real browser, so the
// bundle must not load it (see README §4). Keeping this asserted stops a later
// edit from silently re-enabling a dead surface.
suite.equal(pkg.dsh?.client, undefined, "the client half is not declared, so nothing loads it");
suite.ok(existsSync(join(PKG_DIR, "client.js")), "client.js is kept in the repo for a future fix");
for (const file of ["index.js", "client.js", "cordis.patch.yml", "test/helpers.mjs"]) {
  suite.ok(existsSync(join(PKG_DIR, file)), `${file} exists`);
}
const patch = readPkgFile("cordis.patch.yml");
suite.ok(patch.includes("- insert:") && patch.includes("dsh-session-call"), "patch inserts the plugin row");

console.log("\nhost entry");
const host = await import(pathToFileURL(join(PKG_DIR, "index.js")).href);
suite.ok(typeof host.apply === "function", "index.js exports apply");
for (const service of ["tools", "agents", "sessions", "sessionController"]) {
  suite.ok(host.inject.includes(service), `inject includes ${service}`);
}
// Cordis validates row config through `Config["~standard"].validate(...)`, so a
// raw JSON-Schema object activates no entry at all (t4: "Cannot read properties
// of undefined (reading 'validate')").
suite.ok(typeof host.Config?.["~standard"]?.validate === "function",
  "Config is a Standard Schema, not a raw JSON Schema");
const configDefaults = host.Config["~standard"].validate({});
suite.equal(configDefaults.issues, undefined, "the default row config validates");
suite.equal(configDefaults.value.ringTimeoutMs, 120000, "ring timeout default");
suite.equal(configDefaults.value.retentionDays, 7, "retention default");
const badConfig = host.Config["~standard"].validate({ ringTimeoutMs: 5 });
suite.ok(Array.isArray(badConfig.issues) && badConfig.issues.length > 0,
  "an out-of-range ring timeout is rejected by the schema");
suite.equal(host.Config["~standard"].validate({ ringTimeoutMs: 60000 }).value.ringTimeoutMs, 60000,
  "an in-range ring timeout passes through");

console.log("\nprotocol constants (§3.4 / §5.5)");
const protocol = await import(pathToFileURL(join(PKG_DIR, "lib/protocol.js")).href);
suite.equal(protocol.STORAGE_DOMAIN, "session_call",
  "the storage domain is a legal identifier (open() rejects 'session-call')");
const ringSample = protocol.formatRing({
  callId: "call-1",
  fromSessionId: "session-A",
  fromTitle: "前台",
  expiresAt: "2026-01-01T00:02:00.000Z",
  offer: "hi",
});
suite.ok(ringSample.includes("call_answer({callId, decision"),
  "RING instructs the model with the registered tool name");
suite.ok(ringSample.includes("call_list({callId})"), "RING points at call_list by registered name");
suite.ok(!/call\.(answer|list|sessions|dial|send|hangup)/.test(ringSample),
  "RING contains no dotted semantic tool name");
const msgSample = protocol.formatMsg({ callId: "call-1", seq: 3, from: "caller", text: "hi" });
suite.ok(msgSample.startsWith("[session-call] MSG callId=call-1 seq=3 from=caller:"), "MSG shape (§3.4)");
suite.ok(!/call\.(answer|list)/.test(msgSample), "MSG contains no dotted semantic tool name");

console.log("\ntool table (DESIGN.md §4.1)");
const { createCallTools } = await import(pathToFileURL(join(PKG_DIR, "lib/tools.js")).href);
const { CallError } = await import(pathToFileURL(join(PKG_DIR, "lib/protocol.js")).href);

/** Recording hub stub: every tool must forward the runtime identity as `from`. */
const calls = [];
const hubStub = {
  sessions: (from) => (calls.push(["sessions", from]), { sessions: [] }),
  dial: (args) => (calls.push(["dial", args]), { callId: "call-1", state: "ringing", ringExpiresMs: 1, peer: {} }),
  answer: (args) => (calls.push(["answer", args]), { callId: args.callId, state: "active" }),
  send: (args) => (calls.push(["send", args]), { messageId: `${args.callId}:1`, seq: 1, at: "t", delivery: "model+ui" }),
  list: (args) => (calls.push(["list", args]), []),
  hangup: (args) => (calls.push(["hangup", args]), { callId: args.callId, state: "ended", outcome: "hangup-by-caller" }),
};
let identity;
const tools = createCallTools({ hub: hubStub, identity: () => identity });
const expected = [
  ["call_sessions", [], []],
  ["call_status", [], []],
  ["call_dial", ["to"], ["to"]],
  ["call_answer", ["callId", "decision"], ["callId", "decision"]],
  ["call_send", ["callId", "text"], ["callId", "text"]],
  ["call_list", [], []],
  ["call_hangup", ["callId"], ["callId"]],
];
suite.equal(tools.length, 7, "seven tools registered");
for (const [name, required] of expected) {
  const definition = tools.find((tool) => tool.name === name);
  suite.ok(definition !== undefined, `${name} exists`);
  suite.deepEqual(definition.parameters.required ?? [], required, `${name} required inputs`);
  suite.ok(definition.description.length > 40, `${name} documents itself`);
  suite.ok(definition.output?.schema !== undefined, `${name} declares an output schema`);
  suite.ok(Array.isArray(definition.output.render({}, {})), `${name} renders content blocks`);
  // `call_status` legitimately names a *target* session; identity arguments
  // stay forbidden everywhere, because the runtime identity must win.
  const forbiddenKeys = name === "call_status" ? ["from", "caller"] : ["from", "caller", "sessionId"];
  for (const forbidden of forbiddenKeys) {
    suite.ok(!(forbidden in definition.parameters.properties), `${name} takes no '${forbidden}' argument`);
  }
}

identity = "session-A";
await tools.find((tool) => tool.name === "call_dial").execute({ to: "session-B", offer: "hi" }, {});
suite.deepEqual(calls.at(-1), ["dial", { from: "session-A", to: "session-B", offer: "hi", allowBlank: false }],
  "call_dial forwards the runtime identity, not an argument");
// A never-used session is refused unless the caller opts in.
await tools.find((tool) => tool.name === "call_dial").execute({ to: "session-B", allowBlank: true }, {});
suite.equal(calls.at(-1)[1].allowBlank, true, "call_dial passes allowBlank through");
await tools.find((tool) => tool.name === "call_answer").execute({ callId: "call-1", decision: "accept" }, {});
suite.deepEqual(calls.at(-1), ["answer", { from: "session-A", callId: "call-1", decision: "accept", reason: undefined }],
  "call_answer forwards the runtime identity");

identity = undefined;
let denied;
try {
  await tools.find((tool) => tool.name === "call_sessions").execute({}, {});
} catch (error) {
  denied = error;
}
suite.ok(denied instanceof CallError && denied.code === "CALL_DENIED", "a tool call without an initiator is denied");

console.log("\nclient bundle");
const { registration, exports: clientExports, internals, React: clientReact } = loadClientBundle();
suite.equal(registration.id, "dsh-session-call", "bundle registers under the package name");
suite.ok(typeof clientExports.apply === "function", "client exports apply");
// Cordis: a client plugin may only touch services it declares.
suite.deepEqual(clientExports.inject, ["slots", "sessions", "locale", "remote"],
  "client declares every service it touches");
// Slot choice is a correctness matter: a root-scope slot carries no session
// identity into `inject`, so `noteSession` never runs and the banner can never
// render. Both seats must be session-scoped.
suite.equal(internals.RING_SLOT, "conversation.input.overlay", "ring banner lives on a session-scoped slot");
suite.equal(internals.DOCK_SLOT, "conversation.composer.dock", "chip slot candidate");
suite.ok(!/^shell\./.test(internals.RING_SLOT), "the banner is not on a root-scope shell slot");
suite.ok(Array.isArray(clientExports.TYPERT_REMOTE?.descriptors), "client ships the face it mounts");
suite.deepEqual(clientExports.TYPERT_REMOTE.descriptors.map((d) => d.method).sort(),
  ["answer", "hangup", "send", "state"], "the client face mirrors the host face methods");

const A = "session-A";
const B = "session-B";
const t = internals.createTranslator({});

let state = internals.createUiState();
suite.equal(internals.incomingCall(state), undefined, "no ring before the first poll");
suite.equal(internals.unreadTotal(state), 0, "no unread before the first poll");
suite.equal(internals.needsAttention(state), false, "an idle view polls slowly");

// The poll answer is the transport: a ringing row must become a banner.
const ringRow = {
  callId: "call-1",
  state: "ringing",
  role: "callee",
  peer: { sessionId: A, title: "客户支持" },
  unread: 0,
  ringExpiresAt: "2026-01-01T00:02:00.000Z",
  messages: [],
};
state = internals.mergeSnapshot(state, { calls: [ringRow], unread: 0, storageMode: "domain", at: "t" });
const bannerEntry = internals.incomingCall(state);
suite.ok(bannerEntry !== undefined, "a polled ringing row becomes an incoming call");
suite.equal(bannerEntry.peer.title, "客户支持", "the banner carries the caller title");
suite.equal(internals.activeChips(state).length, 0, "a callee ring is a banner, not a chip");
suite.equal(internals.needsAttention(state), true, "a ring switches the poll to the fast cadence");

const actions = [];
const banner = internals.RingBanner({
  entry: bannerEntry,
  now: Date.parse("2026-01-01T00:00:30.000Z"),
  t,
  onAnswer: (callId, decision) => actions.push([callId, decision]),
});
const bannerText = textOf(banner);
suite.ok(bannerText.includes("来电"), "banner announces the incoming call");
suite.ok(bannerText.includes("客户支持"), "banner names the caller");
suite.ok(bannerText.includes("1:30"), "banner counts the remaining ring time down");
findByClass(banner, "dsc_accept").props.onClick();
findByClass(banner, "dsc_reject").props.onClick();
suite.deepEqual(actions, [["call-1", "accept"], ["call-1", "reject"]],
  "accept and reject buttons drive the Host answer action");

// Push events still fold in between polls, and unread follows the peer side.
state = internals.applyEvent(state, {
  type: "call/message", callId: "call-1", seq: 1, from: "caller", text: "你好", at: "2026-01-01T00:00:10.000Z",
});
suite.equal(state.calls["call-1"].unread, 1, "a peer message raises unread");
state = internals.applyEvent(state, {
  type: "call/message", callId: "call-1", seq: 2, from: "callee", text: "收到", at: "2026-01-01T00:00:11.000Z",
});
suite.equal(state.calls["call-1"].unread, 1, "our own message does not raise unread");
suite.deepEqual(state.calls["call-1"].messages.map((m) => m.seq), [1, 2], "messages keep arrival order");
state = internals.markRead(state, "call-1");
suite.equal(state.calls["call-1"].unread, 0, "opening the chip clears unread");

// Connect: the row becomes an active chip with its transcript from the poll.
state = internals.mergeSnapshot(state, {
  calls: [{
    ...ringRow,
    state: "active",
    ringExpiresAt: undefined,
    unread: 0,
    messages: [
      { seq: 1, from: "caller", text: "你好", at: "2026-01-01T00:00:10.000Z" },
      { seq: 2, from: "callee", text: "收到", at: "2026-01-01T00:00:11.000Z" },
    ],
  }],
  unread: 0,
  storageMode: "domain",
  at: "t2",
});
suite.equal(internals.incomingCall(state), undefined, "a connected call no longer rings");
const chips = internals.activeChips(state);
suite.equal(chips.length, 1, "a connected call becomes a chip");
suite.equal(chips[0].ringExpiresAt, undefined, "the countdown is cleared on connect");
suite.equal(chips[0].messages.length, 2, "the poll answer carries the transcript");

const sent = [];
// A second bundle instance pre-seeds the composer draft so the submit path can
// be exercised (the stub React has no re-render to observe typing).
const draftChip = loadClientBundle({ react: { draft: "第二条" } }).internals.CallChip;
const chip = internals.CallChip({
  entry: chips[0],
  t,
  onHangup: () => {},
  onSend: (callId, text) => sent.push([callId, text]),
  onOpen: () => {},
});
const chipText = textOf(chip);
suite.ok(chipText.includes("通话中"), "chip shows the connected state");
suite.ok(chipText.includes("你好") && chipText.includes("收到"), "chip renders the message list");
const input = findByClass(chip, "dsc_input");
suite.ok(input !== undefined, "chip renders a composer input");
suite.ok(typeof input.props.onChange === "function", "the composer input is controlled");
const typed = draftChip({
  entry: chips[0],
  t,
  onHangup: () => {},
  onSend: (callId, text) => sent.push([callId, text]),
  onOpen: () => {},
});
findByClass(typed, "dsc_send").props.onClick();
suite.deepEqual(sent, [["call-1", "第二条"]], "the composer calls the Host send action with the draft");

// A terminal outcome is recorded, and a rolled-back call shows delivery-failed.
let endedState = internals.applyEvent(state, {
  type: "call/state", callId: "call-1", state: "ended", outcome: "delivery-failed",
  role: "caller", peer: { sessionId: B, title: "值班" }, at: "t3",
});
suite.equal(endedState.calls["call-1"].outcome, "delivery-failed", "the terminal outcome reaches the view");
suite.equal(internals.needsAttention(endedState), false, "an ended call returns the poll to idle");

// A snapshot that drops a call keeps the terminal chip visible instead of
// silently unmounting a call the user was just in.
const kept = internals.mergeSnapshot(endedState, { calls: [], unread: 0, storageMode: "domain", at: "t4" });
suite.equal(kept.calls["call-1"]?.state, "ended", "a dropped call keeps its last state");

// A push for an unknown call must not invent state.
const orphan = internals.applyEvent(internals.createUiState(), {
  type: "call/message", callId: "call-ghost", seq: 1, from: "caller", text: "?", at: "t",
});
suite.deepEqual(orphan.order, [], "a message for an unknown call is dropped");
suite.equal(internals.countdown(undefined, 0), "--:--", "a missing expiry renders without a fake timer");

console.log("\nclient transport (Typert face)");
/** A Host-face stub that records calls, the way the gateway would forward them. */
const faceCalls = [];
const faceStub = {
  async state(sessionId) {
    faceCalls.push(["state", sessionId]);
    return { calls: [ringRow], unread: 0, storageMode: "domain", at: "t" };
  },
  async answer(sessionId, callId, decision) {
    faceCalls.push(["answer", sessionId, callId, decision]);
    return { callId, state: "active" };
  },
  async send(sessionId, callId, text) {
    faceCalls.push(["send", sessionId, callId, text]);
    return { callId, state: "active" };
  },
  async hangup(sessionId, callId) {
    faceCalls.push(["hangup", sessionId, callId]);
    return { callId, state: "ended", outcome: "hangup-by-caller" };
  },
};
const mounted = [];
/** Resolve the transport the way the client does (callback form). */
const resolveTransport = async (ctx) => {
  let resolved;
  internals.mountTransport(ctx, (value) => {
    resolved = value;
  });
  // The transport retries ~8x15 ms before reporting "no face", so wait past it.
  for (let attempt = 0; attempt < 60 && resolved === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return resolved;
};
const transport = await resolveTransport(
  createClientContext({
    remote: { async $mount(face) { mounted.push(face); } },
    services: { "remote.sessionCall": faceStub },
  }).ctx,
);
suite.equal(mounted.length, 1, "the client mounts the plugin face before calling it");
suite.equal(mounted[0].package, "dsh-session-call", "the mounted face is this package's");
suite.ok(mounted[0].descriptors.every((descriptor) => descriptor.result?.mode === "strict"),
  "every descriptor declares a strict result codec");
suite.equal(transport?.kind, "remote", "the transport resolves through ctx.inject('remote.sessionCall')");
const snapshot = await transport.state(B);
suite.equal(snapshot.calls[0].callId, "call-1", "the transport reads Host state");
await transport.answer(B, "call-1", "accept");
await transport.send(B, "call-1", "hi");
await transport.hangup(B, "call-1");
suite.deepEqual(faceCalls.map((entry) => entry[0]), ["state", "answer", "send", "hangup"],
  "every UI action goes through the face, not through a Host import");

// The reply must pass the descriptor's own codec: a Host answer with the wrong
// shape has to fail at the boundary instead of reaching the view.
const brokenTransport = await resolveTransport(
  createClientContext({
    remote: { async $mount() {} },
    services: { "remote.sessionCall": { async state() { return { calls: "not-an-array" }; } } },
  }).ctx,
);
let decodeError;
try {
  await brokenTransport.state(B);
} catch (error) {
  decodeError = error;
}
suite.ok(decodeError instanceof TypeError, "a malformed reply is rejected by descriptor.result.decode");
const bare = await resolveTransport(createClientContext({}).ctx);
suite.equal(bare, null, "no face means no transport (the caller degrades loudly)");

console.log("\nclient wiring");
const { ctx: clientCtx, effects, registered, warnings } = createClientContext({
  sessionId: B,
  remote: { async $mount(face) { mounted.push(face); } },
  services: { "remote.sessionCall": faceStub },
});
clientExports.apply(clientCtx);
await new Promise((resolve) => setTimeout(resolve, 20));
suite.equal(registered.length, 2, "both slots are injected");
suite.deepEqual(registered.map((entry) => entry.slot), ["conversation.input.overlay", "conversation.composer.dock"], "slot names");
const overlay = registered[0].register();
suite.ok(typeof overlay.props.inject === "function", "the slot declares inject(sessionId)");
suite.deepEqual(overlay.props.inject(B), { sessionId: B }, "inject supplies the session identity");
// Rendering a slot notes its session and asks for an immediate read; the next
// render (what React would do on a store update) sees the ring.
let overlayView = overlay.component({ sessionId: B });
for (let attempt = 0; attempt < 6 && overlayView === null; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 25));
  overlayView = overlay.component({ sessionId: B });
}
suite.ok(overlayView !== null, "the banner renders from the first poll");
suite.ok(textOf(overlayView ?? "").includes("客户支持"), "the polled ring reaches the slot");
suite.deepEqual(warnings, [], "a wired context produces no warnings");

for (const { dispose } of [...effects].reverse()) if (typeof dispose === "function") dispose();
const degraded = createClientContext({});
clientExports.apply(degraded.ctx);
// The transport retries briefly before giving up (publication can trail mount),
// so the "disabled" warning lands after that window, not on the first tick.
for (let attempt = 0; attempt < 40 && degraded.warnings.length === 0; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}
suite.equal(degraded.warnings.length, 1, "a context without a face degrades loudly, once");
suite.ok(degraded.warnings[0].includes("ringing UI disabled"), "the degradation names the lost surface");
for (const { dispose } of [...degraded.effects].reverse()) if (typeof dispose === "function") dispose();

console.log("\ncreateDeliver (model plane)");
{
  const { createDeliver } = host;
  const message = (spec) => ({ ...spec, id: "m1", role: "user" });
  const followups = [];
  const flushed = [];
  /** Fake Host context for one delivery shape. */
  const deliverCtx = (resolveAgent, flushResult = true) => ({
    get(name) {
      if (name === "sessionController") return { resolveAgent };
      if (name === "sessions") return { flush: async (session) => (flushed.push(session), flushResult) };
      return undefined;
    },
  });

  // 1) The happy shape: a resolved {agent} with followup + session.
  const agent = { id: "session-B", session: { id: "session-B" }, followup: (msg) => followups.push(msg) };
  const deliver = createDeliver(deliverCtx(async () => ({ agent })), message);
  await deliver("session-B", "[session-call] RING callId=call-1");
  suite.equal(followups.length, 1, "the resolved agent is woken with exactly one message");
  suite.equal(followups[0].role, "user", "the signal is a user message");
  suite.equal(followups[0].content[0].text, "[session-call] RING callId=call-1", "the signal text is delivered verbatim");
  suite.equal(followups[0].source.kind, "session-call", "the message is attributed to this plugin");
  suite.equal(flushed.length, 1, "the delivery is flushed for durability");
  suite.equal(flushed[0], agent.session, "the flush targets the callee's session");

  // 2) `{error}` — a cold session that cannot be resolved is a delivery failure.
  await suite.throwsCode(
    () => createDeliver(deliverCtx(async () => ({ error: { code: "SESSION_ARCHIVED" } })), message)("session-B", "x"),
    "CALL_DELIVERY_FAILED",
    "an unresolved session is reported as a delivery failure",
  );

  // 3) `flush` returning false — the runtime did not acknowledge durability.
  const unflushed = createDeliver(deliverCtx(async () => ({ agent }), false), message);
  await suite.throwsCode(() => unflushed("session-B", "x"), "CALL_DELIVERY_FAILED",
    "an unacknowledged flush is a delivery failure");
  suite.equal(followups.length, 2, "the failed flush still leaves exactly one wake per delivery");
}

console.log("\ndependency posture");
{
  // The plugin must load and every test above must run with no @deepseek-ai
  // package installed next to it: the only runtime import is a dynamic one
  // inside the delivery port.
  const hostSource = readPkgFile("index.js");
  const staticImports = [...hostSource.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((match) => match[1]);
  suite.deepEqual(staticImports.filter((name) => name.startsWith("@deepseek-ai")), [],
    "index.js has no static @deepseek-ai import");
  suite.ok(staticImports.every((name) => name.startsWith("./")), "every static import is a local module");
  suite.ok(hostSource.includes('await import("@deepseek-ai/dsh-llm")'),
    "the one runtime package is loaded lazily inside the delivery port");
  const pkgDeps = pkg.dependencies ?? {};
  suite.equal(pkgDeps["@deepseek-ai/schemastery"] !== undefined, true,
    "schemastery stays declared so a real install resolves it");
  suite.ok(readPkgFile("lib/config.js").includes('"~standard"'),
    "row config is a Standard Schema implemented locally");
}

console.log("\ntypert manifest (runtime validator)");
{
  // Install safety: dsh-typert-loader aggregates face failures across every
  // discovered package, so an invalid face here would take the whole typert lane
  // down with it. Assert with the runtime's own checker when it is reachable.
  // Resolve the runtime checker without hard-coding one machine's layout:
  // a profile install (node_modules beside this package) or an explicit
  // DSH_APP_DIR wins, and otherwise the check is skipped rather than failed —
  // the manifest is still exercised by `npx --package dsh` runs in CI.
  let validateTypertManifest;
  const { pathToFileURL } = await import("node:url");
  const candidates = [];
  if (process.env.DSH_APP_DIR) {
    // A filesystem path must become a file: URL before import() will take it.
    const absolute = process.env.DSH_APP_DIR
      + "/node_modules/@deepseek-ai/dsh-typert-loader/lib/index.js";
    candidates.push(pathToFileURL(absolute).href);
  }
  // A profile install resolves as a bare specifier; a bare workspace does not.
  candidates.push("@deepseek-ai/dsh-typert-loader/lib/index.js");
  for (const candidate of candidates) {
    try {
      ({ validateTypertManifest } = await import(candidate));
      break;
    } catch {
      /* try the next candidate */
    }
  }
  if (typeof validateTypertManifest !== "function") {
    console.log("  skip: dsh-typert-loader not resolvable from this workspace");
  }
  if (typeof validateTypertManifest !== "function") {
    suite.ok(true, "manifest validation skipped (dsh-typert-loader not resolvable here)");
  } else {
    const face = (await import(pathToFileURL(join(PKG_DIR, "lib/typert.host.js")).href)).TYPERT;
    let failure;
    try {
      validateTypertManifest("dsh-session-call", face);
    } catch (error) {
      failure = error;
    }
    suite.equal(failure, undefined, "the host face passes the runtime manifest validator");
    suite.equal(face.face, "host", "the manifest declares the host face");
    suite.deepEqual(face.model.services.map((service) => service.key), ["sessionCall"],
      "the manifest models the sessionCall service");
    suite.equal(face.model.services[0].exportName, "createCallService", "the manifest names the factory export");
    for (const descriptor of face.invocations) {
      suite.equal(descriptor.result?.mode, "strict", `${descriptor.method} declares a strict result codec`);
      suite.equal(typeof descriptor.result?.decode, "function", `${descriptor.method} can decode its reply`);
    }
  }
}

console.log("\nhost wiring (index.js apply → tools → service)");
/**
 * Minimal Cordis host context: enough for `apply()` to wire every port.
 * `storageDomain` is deliberately absent (memory fallback), which is also the
 * degraded deployment the plugin must survive.
 */
function createHostContext() {
  const registered = [];
  const published = new Map();
  const listeners = new Map();
  const warnings = [];
  const effects = [];
  const sessions = [
    { sessionId: A, title: "客服前台", running: true, agentAvailable: true },
    { sessionId: B, title: "值班工程师", running: false, agentAvailable: true },
  ];
  let initiator = { id: A };
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), info() {}, error: (m) => warnings.push(String(m)) },
    agents: { currentInitiator: () => initiator },
    sessions: { flush: async () => true },
    sessionController: {
      list: async () => ({ items: sessions }),
      resolveAgent: async () => ({ error: { code: "AGENT_UNAVAILABLE" } }),
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => registered.splice(registered.indexOf(definition), 1);
      },
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    // `ctx.provide(name, value)` registers in the calling fiber and returns the
    // disposer; a fake must mirror that or the plugin looks broken here.
    provide(name, value) {
      published.set(name, value);
      return () => published.delete(name);
    },
    get(name) {
      if (published.has(name)) return published.get(name);
      if (name === "agents") return this.agents;
      if (name === "sessions") return this.sessions;
      if (name === "sessionController") return this.sessionController;
      return undefined;
    },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
  };
  return {
    ctx,
    registered,
    published,
    listeners,
    warnings,
    sessions,
    setInitiator: (agent) => {
      initiator = agent;
    },
    /** Unload the plugin the way Cordis does: run every effect disposer. */
    disposeAll() {
      for (const dispose of [...effects].reverse()) if (typeof dispose === "function") dispose();
    },
  };
}

const hostCtx = createHostContext();
host.apply(hostCtx.ctx, { ringTimeoutMs: 30000 });
suite.equal(hostCtx.registered.length, 7, "apply registers the seven tools");
suite.ok(hostCtx.published.has("sessionCall"), "apply publishes the sessionCall service");
suite.ok(hostCtx.listeners.has("agent/disposed"), "apply subscribes peer-lost");
suite.ok(hostCtx.warnings.some((line) => line.includes("storageDomain service unavailable")),
  "a missing storageDomain is reported, not silent");
suite.ok(hostCtx.warnings.some((line) => line.includes("memory-only") && line.includes("crash recovery disabled")),
  "the degradation names its consequence (memory-only, no crash recovery)");

const hostService = hostCtx.published.get("sessionCall");
for (const method of ["subscribe", "emit", "pending", "sessions", "dial", "answer", "send", "list", "hangup"]) {
  suite.ok(typeof hostService[method] === "function", `service exposes ${method}()`);
}
/** Record what the callee's GUI would receive. */
const guiEvents = [];
hostService.subscribe(B, (event) => guiEvents.push(event));
const dialTool = hostCtx.registered.find((definition) => definition.name === "call_dial");
const dialed = await dialTool.execute({ to: B, offer: "线上故障" }, {});
suite.equal(dialed.state, "ringing", "dial through the real host entry returns ringing");
// The model plane cannot resolve here (no runtime package), so this ring is
// carried by the UI plane alone — the §1.3 boundary-2 compensation, through
// the shipping ports rather than a fake.
suite.equal(guiEvents.filter((event) => event.type === "call/state" && event.state === "ringing").length, 1,
  "the callee's GUI is ringing even though its model could not be woken");
// A browser call arrives outside any tool call, so no initiator is active.
// While one *is* active, a UI-plane request naming another session is refused
// (see the mismatch case below) — that is the most a same-process bridge can
// check without inventing an authentication channel.
await suite.throwsCode(
  () => hostService.answer(B, { callId: dialed.callId, decision: "accept" }),
  "CALL_DENIED",
  "a UI-plane call cannot name a session other than the active initiator",
);
hostCtx.setInitiator(undefined);
const answered = await hostService.answer(B, { callId: dialed.callId, decision: "accept" });
suite.equal(answered.state, "active", "the callee answers from the GUI plane");
const hostRecord = await hostService.list(A, { callId: dialed.callId });
suite.equal(hostRecord.state, "active", "the model plane can read the state on its next turn");
await suite.throwsCode(
  () => hostService.answer(A, { callId: dialed.callId, decision: "reject" }),
  "CALL_DENIED",
  "the caller cannot answer through the service either",
);
const uiState = await hostService.state(B);
suite.equal(uiState.calls[0]?.callId, dialed.callId, "the UI plane reads its calls through state()");
suite.equal(uiState.storageMode, "memory", "state() reports the degraded storage mode");
await suite.throwsCode(() => hostService.state(""), "CALL_DENIED", "the UI plane must name its session");

// Unload must retract what apply published, or a stale `sessionCall` keeps
// answering `ctx.get()` after the plugin is gone.
hostCtx.disposeAll();
suite.equal(hostCtx.published.has("sessionCall"), false, "unload unregisters the sessionCall service");
suite.equal(hostCtx.registered.length, 0, "unload unregisters every tool");
suite.equal(hostCtx.listeners.has("agent/disposed"), false, "unload detaches the peer-lost listener");

suite.summary();
