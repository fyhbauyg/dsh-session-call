/**
 * Typert host face for dsh-session-call — the bridge the Client half calls.
 *
 * Shape source: `dsh-action-cards/lib/typert.host.js` in this build (a real
 * generator artifact). `dsh-typert-loader` validates every discovered face with
 * `validateTypertManifest` at activation and **aggregates failures into one
 * AggregateError**, so a malformed face here would take the whole typert lane —
 * and every other plugin's `ctx.remote.*` — down with it. The required shape is
 * therefore not decorative:
 *
 *   { package, face:'host', schemas:[…], invocations:[descriptor…],
 *     model:{ services:[{tags, key, exportName, members, types}], events:[], objects:[] } }
 *
 * `@deepseek-ai/dsh-typert-generator` is not installed in this deployment, so the
 * file is written by hand against the loader's rules. It imports nothing: a
 * codec only has to expose `mode:'strict'`, `typeSymbol`, `create()` and
 * `decode`/`encode` functions, which keeps the face loadable even in a profile
 * whose dependency tree is incomplete — the failure mode that matters most here.
 *
 * Keep the invocation list in sync with `lib/service.js` (implementation) and
 * `client.js` (`TYPERT_REMOTE`).
 * @module dsh-session-call/typert.host
 */

/**
 * Build one strict codec.
 * @param {string} typeSymbol - wire type identity.
 * @param {(value: unknown) => boolean} accept - shape predicate.
 * @param {string} expected - message when the predicate rejects.
 * @returns {object} codec with `create`, `decode` and `encode`.
 */
function codec(typeSymbol, accept, expected) {
  const check = (value) => {
    if (!accept(value)) throw new TypeError(expected);
    return value;
  };
  return {
    mode: "strict",
    typeSymbol,
    // The gateway calls `codec.create().parse(value)` and may ask for the
    // optional form of a named input, so `create()` has to hand back a
    // zod-like schema object (`.parse`, `.optional`, `.nonoptional`), not a
    // bare predicate function.
    create: () => {
      const schema = {
        parse: check,
        safeParse: (value) => {
          try {
            return { success: true, data: check(value) };
          } catch (error) {
            return { success: false, error };
          }
        },
        optional: () => schema,
        nonoptional: () => schema,
      };
      return schema;
    },
    decode: check,
    encode: check,
  };
}

/** Codec for a plain string. */
const stringCodec = codec("string", (value) => typeof value === "string", "expected string");

/** Codec for a non-empty session id. */
const sessionCodec = codec(
  "dsh-session-call/types#SessionId",
  (value) => typeof value === "string" && value.length > 0,
  "expected a non-empty session id",
);

/** Codec for one callId (`call-<uuid>`). */
const callIdCodec = codec(
  "dsh-session-call/types#CallId",
  (value) => typeof value === "string" && value.startsWith("call-"),
  "expected a call id",
);

/** Codec for an optional detail string. */
const optionalStringCodec = codec(
  "optionalString",
  (value) => value === undefined || typeof value === "string",
  "expected string or undefined",
);

/**
 * Validate one live-call row as it crosses the wire.
 * @param {unknown} value - candidate row.
 * @returns {unknown} the row.
 */
function summaryRow(value) {
  if (value === null || typeof value !== "object") throw new TypeError("expected a call summary object");
  const row = value;
  if (typeof row.callId !== "string" || row.callId === "") throw new TypeError("expected callId");
  if (row.state !== "ringing" && row.state !== "active") throw new TypeError("expected a live state");
  if (row.role !== "caller" && row.role !== "callee") throw new TypeError("expected a role");
  if (row.peer === null || typeof row.peer !== "object") throw new TypeError("expected a peer object");
  if (!Number.isSafeInteger(row.unread)) throw new TypeError("expected an unread count");
  if (row.messages !== undefined && !Array.isArray(row.messages)) throw new TypeError("expected a messages array");
  return row;
}

/**
 * Validate the `state()` snapshot the Client polls.
 * @param {unknown} value - candidate snapshot.
 * @returns {unknown} the snapshot.
 */
function stateResult(value) {
  if (value === null || typeof value !== "object") throw new TypeError("expected a state snapshot");
  const snapshot = value;
  if (!Array.isArray(snapshot.calls)) throw new TypeError("expected a calls array");
  for (const row of snapshot.calls) summaryRow(row);
  if (!Number.isSafeInteger(snapshot.unread)) throw new TypeError("expected an unread total");
  if (typeof snapshot.storageMode !== "string") throw new TypeError("expected the storage mode");
  if (typeof snapshot.at !== "string") throw new TypeError("expected a timestamp");
  return snapshot;
}

/**
 * Validate a transition acknowledgement.
 * @param {unknown} value - candidate result.
 * @returns {unknown} the result.
 */
function transitionResult(value) {
  if (value === null || typeof value !== "object") throw new TypeError("expected a transition result");
  const result = value;
  if (typeof result.callId !== "string" || result.callId === "") throw new TypeError("expected callId");
  if (typeof result.state !== "string" || result.state === "") throw new TypeError("expected a state");
  if (result.alreadyApplied !== undefined && typeof result.alreadyApplied !== "boolean") {
    throw new TypeError("expected alreadyApplied boolean");
  }
  return result;
}

/**
 * Build one invocation descriptor.
 * @param {{method: string, description: string, parameters: Array<object>, result: object}} spec - invocation parts.
 * @returns {object} descriptor in the loader's accepted shape.
 */
function invocation({ method, description, parameters, result }) {
  return {
    id: `dsh-session-call#sessionCall/${method}`,
    service: "sessionCall",
    namespace: "sessionCall",
    method,
    description,
    invocation: { kind: "direct" },
    parameters,
    result,
  };
}

/** The four invocations the Client half needs. */
const INVOCATIONS = [
  invocation({
    method: "state",
    description: "Read the calls this session must act on, with their transcripts and the storage mode.",
    parameters: [
      { name: "sessionId", wire: "sessionId", description: "the calling session", source: "json", codec: sessionCodec },
    ],
    result: codec("dsh-session-call/types#SessionCallSnapshot", stateResult, "invalid state snapshot"),
  }),
  invocation({
    method: "answer",
    description: "Accept or reject an incoming call from the ring banner.",
    parameters: [
      { name: "sessionId", wire: "sessionId", description: "the callee session", source: "json", codec: sessionCodec },
      { name: "callId", wire: "callId", description: "the ringing call", source: "json", codec: callIdCodec },
      { name: "decision", wire: "decision", description: "'accept' or 'reject'", source: "json", codec: stringCodec },
      {
        name: "reason",
        wire: "reason",
        description: "optional rejection reason",
        source: "json",
        codec: optionalStringCodec,
      },
    ],
    result: codec("dsh-session-call/types#CallTransition", transitionResult, "invalid answer result"),
  }),
  invocation({
    method: "send",
    description: "Send one in-call message from the chip composer.",
    parameters: [
      { name: "sessionId", wire: "sessionId", description: "the sending participant", source: "json", codec: sessionCodec },
      { name: "callId", wire: "callId", description: "the active call", source: "json", codec: callIdCodec },
      { name: "text", wire: "text", description: "message body", source: "json", codec: stringCodec },
    ],
    result: codec("dsh-session-call/types#CallTransition", transitionResult, "invalid send result"),
  }),
  invocation({
    method: "hangup",
    description: "Hang up, or cancel a call that is still ringing.",
    parameters: [
      { name: "sessionId", wire: "sessionId", description: "a participant", source: "json", codec: sessionCodec },
      { name: "callId", wire: "callId", description: "the call to end", source: "json", codec: callIdCodec },
      {
        name: "reason",
        wire: "reason",
        description: "optional reason recorded on the call",
        source: "json",
        codec: optionalStringCodec,
      },
    ],
    result: codec("dsh-session-call/types#CallTransition", transitionResult, "invalid hangup result"),
  }),
];

/**
 * The manifest `dsh-typert-loader` validates.
 *
 * `model.services[0].members` describes the Host service surface; the loader
 * only type-checks the entries (`name`, `signature`, `kind`), but keeping it
 * accurate is what makes the face readable to anything that generates docs or
 * client bindings from it.
 */
export const TYPERT = {
  package: "dsh-session-call",
  face: "host",
  schemas: [],
  invocations: INVOCATIONS,
  model: {
    services: [
      {
        key: "sessionCall",
        exportName: "createCallService",
        description: "Cross-session call channel: dial, ring, answer, in-call messages, hangup.",
        summary: "Call state machine surface exposed to the Client half.",
        jsDoc: "/** Cross-session call channel (DESIGN.md §4.1). */",
        tags: [],
        members: [
          { kind: "method", name: "state", signature: "state(sessionId: string): Promise<SessionCallSnapshot>" },
          { kind: "method", name: "answer", signature: "answer(sessionId: string, args: SessionCallAnswerArgs): Promise<CallTransition>" },
          { kind: "method", name: "send", signature: "send(sessionId: string, args: SessionCallSendArgs): Promise<CallTransition>" },
          { kind: "method", name: "hangup", signature: "hangup(sessionId: string, args: SessionCallHangupArgs): Promise<CallTransition>" },
          { kind: "method", name: "dial", signature: "dial(sessionId: string, args: SessionCallDialArgs): Promise<CallDialResult>" },
          { kind: "method", name: "list", signature: "list(sessionId: string, args?: SessionCallListArgs): Promise<object>" },
          { kind: "method", name: "sessions", signature: "sessions(sessionId: string): Promise<object>" },
          { kind: "method", name: "pending", signature: "pending(sessionId: string): Promise<object[]>" },
          { kind: "method", name: "subscribe", signature: "subscribe(sessionId: string | null, listener: (event: object) => void): () => void" },
          { kind: "method", name: "emit", signature: "emit(sessionId: string, event: object): number" },
          { kind: "method", name: "subscriberCount", signature: "subscriberCount(): number" },
          { kind: "method", name: "dispose", signature: "dispose(): void" },
        ],
        types: [],
      },
    ],
    events: [],
    objects: [],
  },
};

export default TYPERT;
