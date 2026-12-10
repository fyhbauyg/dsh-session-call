/**
 * The six `call.*` tools (DESIGN.md §4.1) as plain ToolDefinition-shaped
 * objects. No `@deepseek-ai/*` imports: `ctx.tools.register()` accepts the
 * object shape directly, and keeping this module dependency-free lets the
 * offline tests build and execute the exact definitions the Host registers.
 *
 * Identity rule (§3.3): tools take NO `from` parameter. The caller's session
 * comes from `identity()` — the Host wires it to `ctx.agents.currentInitiator()`
 * — so a model can never impersonate another session.
 * @module dsh-session-call/tools
 */
import { CallError, MSG_MAX_CHARS } from "./protocol.js";

/**
 * Render any canonical value as one text block (tool output contract).
 * @param {unknown} value - canonical result value.
 * @returns {Array<{type: string, text: string}>} content blocks.
 */
function renderJson(value) {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

/** Summary/detail shape of `call.list` — array of summaries or one record. */
const LIST_OUTPUT = {
  oneOf: [
    {
      type: "array",
      items: {
        type: "object",
        properties: {
          callId: { type: "string" },
          peer: { type: "object" },
          state: { type: "string", enum: ["ringing", "active", "ended"] },
          outcome: { type: "string" },
          unread: { type: "integer" },
          ringExpiresAt: { type: "string" },
        },
        required: ["callId", "peer", "state", "unread"],
      },
    },
    { type: "object" },
  ],
};

/**
 * Build the six tool definitions over one hub.
 *
 * @param {object} ports - wiring.
 * @param {import('./hub.js').CallHub} ports.hub - the call state machine.
 * @param {() => string|undefined} ports.identity - current initiator session id
 *   (`ctx.agents.currentInitiator()`), or undefined outside a tool call.
 * @returns {Array<object>} ToolDefinition-shaped objects for `ctx.tools.register`.
 */
export function createCallTools({ hub, identity }) {
  /** Resolve the unspoofable caller identity or fail (§3.3). */
  const requireIdentity = () => {
    const from = identity();
    if (typeof from !== "string" || from === "") {
      throw new CallError("CALL_DENIED", "no initiating session for this tool call");
    }
    return from;
  };

  return [
    {
      name: "call_sessions",
      description:
        "List the sessions you can place a cross-session call to. Returns "
        + "{sessions:[{sessionId,title,running}]}, excluding your own session. "
        + "Use a sessionId as the `to` argument of call_dial.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: "object",
          properties: {
            sessions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  sessionId: { type: "string" },
                  title: { type: "string" },
                  running: { type: "boolean" },
                },
                required: ["sessionId", "title", "running"],
              },
            },
          },
          required: ["sessions"],
        },
        render: (args, value) => renderJson(value),
      },
      execute: async () => hub.sessions(requireIdentity()),
    },
    {
      name: "call_status",
      description:
        "Check whether another session can take a call right now, without dialing. "
        + "A session mid-turn has a live agent but cannot answer until that turn ends, "
        + "which call_sessions cannot tell you. With sessionId: one session "
        + "{session:{sessionId,title,busy,running,agentAvailable,idleMs,archived,pendingCall?},wakePolicy}. "
        + "Without it: {wakePolicy,counts:{visible,busy,idle,reachable},sessions:[…]} for every other session "
        + "(set runningOnly:true to list just the busy ones). "
        + "Each session carries reachable/clientLive: reachable=true means a RING would actually land "
        + "(a live agent, or a Client page that polled recently); dialing an unreachable session only "
        + "burns a 120 s window to find that out. "
        + "busy=true means a dial will ring but the answer may wait for the current turn; "
        + "wakePolicy is 'always' if a steer:true message may interrupt that turn, "
        + "'queue' if every message waits for it to end.",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Optional: one session to inspect." },
          runningOnly: { type: "boolean", description: "Optional: list only sessions in the middle of a turn." },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          properties: {
            session: { type: "object" },
            counts: { type: "object" },
            sessions: { type: "array", items: { type: "object" } },
          },
        },
        render: (args, value) => renderJson(value),
      },
      execute: async (args = {}) => hub.status({
        from: requireIdentity(),
        sessionId: args.sessionId,
        runningOnly: args.runningOnly === true,
      }),
    },
    {
      name: "call_dial",
      description:
        "Place a cross-session call to another session. The callee is signaled "
        + "immediately and the call returns ringing; it connects only when the "
        + "callee accepts with call_answer, and ends as missed if unanswered "
        + "within ringExpiresMs. Repeated dials create independent calls. "
        + "A session that has never been used (blank) is refused with "
        + "CALL_TARGET_BLANK: waking it makes the Host create an agent for it, "
        + "which surfaces as a brand-new session instead of a conversation; pass "
        + "allowBlank:true only when creating a session that way is the goal. "
        + "Errors: CALL_TARGET_UNKNOWN, CALL_TARGET_SELF, CALL_TARGET_ARCHIVED, "
        + "CALL_TARGET_BLANK, CALL_TARGET_NO_PLANE. "
        + "The reply carries delivery:{model:'inbox'|'none', client:boolean} — measured evidence of "
        + "what reached the callee. model:'inbox' means the RING was spliced into the callee agent's "
        + "inbox (a suspended agent may still never read it); client:true means a Client page polled "
        + "recently. State 'ringing' alone says nothing about delivery: an unheard RING only shows up "
        + "as outcome 'missed' when the window expires.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Target sessionId from call_sessions." },
          offer: { type: "string", description: `Opening note shown to the callee (max ${MSG_MAX_CHARS} characters).` },
          allowBlank: {
            type: "boolean",
            description:
              "Dial a never-used session, accepting that the Host will create a new "
              + "live session for it (default false: refuse with CALL_TARGET_BLANK).",
          },
        },
        required: ["to"],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          properties: {
            callId: { type: "string" },
            state: { type: "string", enum: ["ringing"] },
            ringExpiresMs: { type: "integer" },
            peer: {
              type: "object",
              properties: { sessionId: { type: "string" }, title: { type: "string" }, busy: { type: "boolean" } },
              required: ["sessionId", "title"],
            },
            delivery: {
              type: "object",
              properties: {
                model: { type: "string", enum: ["inbox", "none"] },
                client: { type: "boolean" },
              },
              required: ["model", "client"],
            },
          },
          required: ["callId", "state", "ringExpiresMs", "peer", "delivery"],
        },
        render: (args, value) => renderJson(value),
      },
      execute: async (args) =>
        hub.dial({
          from: requireIdentity(),
          to: args.to,
          offer: args.offer,
          allowBlank: args.allowBlank === true,
        }),
    },
    {
      name: "call_answer",
      description:
        "Accept or reject an incoming call you are the callee of. decision is "
        + "'accept' (connects the call) or 'reject' (ends it; reason optional). "
        + "Only the callee may answer; repeating an already-applied decision "
        + "returns alreadyApplied instead of changing anything.",
      parameters: {
        type: "object",
        properties: {
          callId: { type: "string", description: "The ringing call to answer." },
          decision: { type: "string", enum: ["accept", "reject"] },
          reason: { type: "string", description: "Optional rejection reason." },
        },
        required: ["callId", "decision"],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          properties: {
            callId: { type: "string" },
            state: { type: "string", enum: ["ringing", "active", "ended"] },
            alreadyApplied: { type: "boolean" },
          },
          required: ["callId", "state"],
        },
        render: (args, value) => renderJson(value),
      },
      execute: async (args) =>
        hub.answer({ from: requireIdentity(), callId: args.callId, decision: args.decision, reason: args.reason }),
    },
    {
      name: "call_send",
      description:
        "Send one message over an active call. Returns "
        + "{messageId:'<callId>:<seq>', seq, at, delivery, steer?}; seq increases in "
        + "arrival order on both sides. Set steer:true to interrupt a busy peer "
        + "(it sees the message at its next step instead of after its whole turn); "
        + "the peer's wakePolicy may still downgrade it, reported as steer:false. "
        + "Errors: CALL_NOT_FOUND, CALL_INVALID_STATE (call not active), "
        + "CALL_DENIED, CALL_SEND_TOO_LARGE, CALL_INVALID_ARGS.",
      parameters: {
        type: "object",
        properties: {
          callId: { type: "string", description: "The active call." },
          text: { type: "string", description: `Message body (max ${MSG_MAX_CHARS} characters).` },
          steer: {
            type: "boolean",
            description: "Ask to interrupt the peer's current turn (default false = wait for its next turn).",
          },
        },
        required: ["callId", "text"],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          properties: {
            messageId: { type: "string" },
            seq: { type: "integer" },
            at: { type: "string" },
            delivery: { type: "string" },
            steer: { type: "boolean" },
          },
          required: ["messageId", "seq", "at", "delivery"],
        },
        render: (args, value) => renderJson(value),
      },
      execute: async (args) =>
        hub.send({ from: requireIdentity(), callId: args.callId, text: args.text, steer: args.steer === true }),
    },
    {
      name: "call_list",
      description:
        "Read your calls. Without callId: summaries "
        + "[{callId,peer,state,outcome,unread,ringExpiresAt}]. With callId: the "
        + "full record including messages, which clears your unread for that "
        + "call (markRead:false keeps it). Call handling takes priority: if a "
        + "call is ringing or active, answer or reply to it before resuming "
        + "the original task.",
      parameters: {
        type: "object",
        properties: {
          callId: { type: "string", description: "Optional: full record of one call." },
          markRead: { type: "boolean", description: "Clear unread on detail view (default true)." },
        },
        additionalProperties: false,
      },
      output: { schema: LIST_OUTPUT, render: (args, value) => renderJson(value) },
      execute: async (args) =>
        hub.list({ from: requireIdentity(), callId: args.callId, markRead: args.markRead }),
    },
    {
      name: "call_hangup",
      description:
        "Hang up a call you participate in, or cancel it while still ringing. "
        + "Returns {callId,state:'ended',outcome}; repeating a hangup on an "
        + "already-ended call returns alreadyApplied. Errors: CALL_NOT_FOUND, "
        + "CALL_DENIED.",
      parameters: {
        type: "object",
        properties: {
          callId: { type: "string", description: "The call to hang up." },
          reason: { type: "string", description: "Optional reason recorded on the call." },
        },
        required: ["callId"],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          properties: {
            callId: { type: "string" },
            state: { type: "string", enum: ["ended"] },
            outcome: { type: "string" },
            alreadyApplied: { type: "boolean" },
          },
          required: ["callId", "state", "outcome"],
        },
        render: (args, value) => renderJson(value),
      },
      execute: async (args) => hub.hangup({ from: requireIdentity(), callId: args.callId, reason: args.reason }),
    },
  ];
}
