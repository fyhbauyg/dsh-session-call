/**
 * Host entry for dsh-session-call (DESIGN.md §4).
 *
 * `apply(ctx, config)` wires the runtime-agnostic CallHub to DSH services and
 * exposes it on two planes:
 *
 *   **Model plane (the signal, §1.1)** — `sessionController.resolveAgent()` +
 *   `agent.followup(createUserMessage(...))` + `ctx.sessions.flush()`. This is
 *   the production-proven combination (`dsh-schedule/src/runtime.ts:352-361`,
 *   `api-session-controller/src/commands.ts:322,374`; DESIGN.md §6-1 default —
 *   `sessionController.prompt()` stays the documented fallback, not the
 *   default). `wakeDriver` inside `followup` is what makes an *idle* callee
 *   start a turn: that is the whole point of the plugin, and the one thing a
 *   shared file can never do.
 *
 *   **UI plane (the compensation, §1.1/§4.2)** — the `sessionCall` Host
 *   service (`lib/service.js`) fans `call/state` and `call/message` out to
 *   every subscriber of a participant session, so the Client half can ring
 *   without waiting for the callee's model. This plane is registered
 *   defensively: if a deployment cannot host a Client bridge, the model plane
 *   keeps working and only the instant ring degrades.
 *
 * Also wired here:
 *   - identity        → `ctx.agents.currentInitiator()` (§3.3, tools take no `from`);
 *   - enumeration     → `sessionController.list()` rows (no resume, §3.2);
 *   - titles          → `sessionTitle.get(agent.session)` when a session is live;
 *   - archived check  → `workspaceRegistry` / `workspace` probe (§1.3 boundary 3);
 *   - persistence     → `storageDomain:'session_call'` table `calls` (§5.5);
 *   - cleanup         → `ctx.on('agent/disposed')` (§2.3 step 8) + one `ctx.effect`.
 *
 * The module statically imports only its own `./lib/*` files. The one runtime
 * package it touches — `@deepseek-ai/dsh-llm`, for `createUserMessage` — is a
 * *dynamic* import inside the delivery port, so `node --check` and the offline
 * tests never need `@deepseek-ai/*` resolved; a missing package fails a delivery
 * (`CALL_DELIVERY_FAILED`), not the plugin load.
 * @module dsh-session-call
 */
import { CallError, STORAGE_DOMAIN, clampRetentionDays, clampRingTimeout, normalizeNotifyMode, normalizeWakePolicy } from "./lib/protocol.js";
import { sessionCallConfig } from "./lib/config.js";
import { CallHub } from "./lib/hub.js";
import { createCallTools } from "./lib/tools.js";
import { SERVICE_NAME, createCallService } from "./lib/service.js";

/** Services this plugin cannot run without (host-plugin.md `inject`). */
export const inject = ["tools", "agents", "sessions", "sessionController", "storageDomain"];

/**
 * Declared row config: `session-call.ringTimeoutMs` / `.retentionDays` (§2.4).
 *
 * This must be a Standard Schema, not a raw JSON Schema: Cordis validates row
 * config through `Config["~standard"].validate(...)` and refuses to activate an
 * entry whose schema lacks it ("Cannot read properties of undefined (reading
 * 'validate')"). The schema lives in `lib/config.js` and is dependency-free, so
 * the plugin loads and every offline test runs without `@deepseek-ai/schemastery`
 * being installed next to it; the package stays in `dependencies` for a real
 * install, where the loader expects the ecosystem's schema library to exist.
 */
export const Config = sessionCallConfig;

/** Zod schema for one stored call record — loose on purpose (forward-compatible). */
function callRecordSchema(z) {
  return z
    .object({
      callId: z.string().min(1),
      caller: z.object({ sessionId: z.string(), title: z.string().optional() }).loose(),
      callee: z.object({ sessionId: z.string(), title: z.string().optional() }).loose(),
      state: z.enum(["ringing", "active", "ended"]),
    })
    .loose();
}

/**
 * Read one Host service, or `undefined` when this deployment lacks it.
 * `ctx.get` reports absence instead of throwing, which is what optional
 * dependencies (`storageDomain`, `sessionTitle`, `workspaceRegistry`) need.
 * @param {object} ctx - Cordis context.
 * @param {string} name - service name.
 * @returns {any} service handle or undefined.
 */
function serviceOf(ctx, name) {
  try {
    return typeof ctx.get === "function" ? ctx.get(name) : undefined;
  } catch (_) {
    return undefined;
  }
}

/**
 * Build a storageDomain-backed `{load, put, remove}` port for the `calls`
 * table.
 *
 * Degradation is deliberately loud. A memory-only fallback keeps the tools
 * working but silently disables crash recovery (§1.3 boundary 5), so both the
 * "facility missing" and the "open failed" paths emit a `warn` that names the
 * consequence — a quiet downgrade here would look exactly like a healthy host
 * until the first restart lost every ringing call.
 * @param {object} ctx - Cordis context.
 * @param {object} logger - logger.
 * @returns {{load: Function, put: Function, remove: Function, close: Function, mode: Function}} storage port.
 */
function createStorage(ctx, logger) {
  let table = null;
  let mode = "opening";
  const memory = new Map();
  const ready = (async () => {
    const facility = serviceOf(ctx, "storageDomain");
    if (facility === undefined || typeof facility.open !== "function") {
      mode = "memory";
      logger.warn(
        "session-call: storageDomain service unavailable — call records are memory-only, "
        + "so ringing/active calls cannot survive a Host restart (crash recovery disabled)",
      );
      return;
    }
    try {
      const { z } = await import("zod");
      const domain = await facility.open({
        name: STORAGE_DOMAIN,
        version: 1,
        tables: { calls: { valueSchema: callRecordSchema(z) } },
      });
      table = domain.table("calls");
      mode = "domain";
      ctx.effect(() => () => void domain.close().catch(() => {}), "session-call: storageDomain");
    } catch (error) {
      mode = "memory";
      logger.warn(
        `session-call: storageDomain.open('${STORAGE_DOMAIN}') failed — call records are memory-only, `
        + `crash recovery disabled: ${String(error)}`,
      );
    }
  })();
  return {
    /** `'domain'` once a durable table is open, `'memory'` after a fallback. */
    mode: () => mode,
    async load() {
      await ready;
      if (table === null) return [...memory.values()];
      return [...table.entries()].map(([, value]) => value);
    },
    async put(record) {
      await ready;
      if (table === null) {
        memory.set(record.callId, structuredClone(record));
        return;
      }
      await table.put(record.callId, structuredClone(record));
    },
    async remove(callId) {
      await ready;
      if (table === null) {
        memory.delete(callId);
        return;
      }
      await table.delete(callId);
    },
    async close() {
      await ready;
    },
  };
}

/**
 * Model-plane port: wake `sessionId`'s model with one signal text (§1.1).
 * `resolveAgent` resumes cold sessions; `followup` wakes idle ones; `flush`
 * acknowledges durability exactly like `dsh-schedule` does.
 *
 * Exported so the unit tests can drive the three failure shapes the runtime
 * actually produces — `{agent}`, `{error}`, and a `flush` that returns `false` —
 * without booting a Host.
 * @param {object} ctx - Cordis context.
 * @param {(spec: object) => object} [createUserMessage] - message factory
 *   (defaults to the runtime's `@deepseek-ai/dsh-llm`, loaded lazily).
 * @returns {(sessionId: string, text: string) => Promise<void>} delivery function.
 */
export function createDeliver(ctx, createUserMessage) {
  return async (sessionId, text, { isCurrent, steer } = {}) => {
    const current = () => typeof isCurrent !== "function" || isCurrent() === true;
    if (!current()) return false;
    const controller = serviceOf(ctx, "sessionController");
    if (controller === undefined || typeof controller.resolveAgent !== "function") {
      throw new CallError("CALL_DELIVERY_FAILED", "sessionController unavailable");
    }
    const resolved = await controller.resolveAgent(sessionId);
    // A hangup may have happened while the target Agent was resuming. Drop the
    // stale notice before inspecting the result or constructing its message.
    if (!current()) return false;
    if (resolved === null || typeof resolved !== "object") {
      throw new CallError("CALL_DELIVERY_FAILED", `cannot resolve session ${sessionId}`);
    }
    if ("error" in resolved) {
      throw new CallError("CALL_DELIVERY_FAILED", `${sessionId}: ${resolved.error?.code ?? "resolve failed"}`);
    }
    const agent = resolved.agent;
    if (agent === undefined || typeof agent.followup !== "function") {
      throw new CallError("CALL_DELIVERY_FAILED", `${sessionId}: resolved agent cannot be woken`);
    }
    const factory = createUserMessage ?? (await import("@deepseek-ai/dsh-llm")).createUserMessage;
    const message = factory({
      content: [{ type: "text", text }],
      source: { kind: "session-call" },
    });
    // The lazy import can also suspend. Keep the final validity check and the
    // wake in the same synchronous segment: no await may separate them.
    if (!current()) return false;
    // `steer` lands in `next-step`, which a busy callee claims at its very next
    // step; `followup` lands in `next-turn` and waits for the whole turn. For an
    // idle callee both are claimed by the same first step, so steering never
    // costs anything — but a runtime predating `steer` must keep working.
    if (steer === true && typeof agent.steer === "function") agent.steer(message);
    else agent.followup(message);
    const sessions = serviceOf(ctx, "sessions");
    const flushed = await sessions?.flush?.(agent.session);
    if (flushed === false) {
      throw new CallError("CALL_DELIVERY_FAILED", `session persistence did not acknowledge ${sessionId}`);
    }
  };
}

/**
 * Resolve a human-facing title for one session, best effort.
 *
 * `sessionController.list()` rows carry no title (`SessionSummary` has none),
 * so a title comes from the log-backed title fold and only exists for a live
 * session. Callers fall back to the session id, which is always correct for
 * addressing even when it is unreadable for a human.
 * @param {object} ctx - Cordis context.
 * @returns {(sessionId: string) => string|undefined} title resolver.
 */
function createTitleOf(ctx) {
  return (sessionId) => {
    try {
      const agent = serviceOf(ctx, "agents")?.get?.(sessionId);
      const session = agent?.session;
      if (session === undefined) return undefined;
      const title = serviceOf(ctx, "sessionTitle")?.get?.(session)?.title;
      return typeof title === "string" && title !== "" ? title : undefined;
    } catch (_) {
      return undefined;
    }
  };
}

/**
 * Decide whether a target session is archived (§1.3 boundary 3).
 *
 * `schedule` rejects archived destinations outright
 * (`dsh-schedule/src/runtime.ts:429-431`), so a call would fail deep inside
 * delivery; this pre-check turns that into a stable `CALL_TARGET_ARCHIVED`
 * before any record or timer exists. No archive API is guaranteed for this
 * plugin, so the probe is defensive and defaults to "not archived".
 * @param {object} ctx - Cordis context.
 * @returns {(sessionId: string) => boolean} archived predicate.
 */
function createArchivedCheck(ctx) {
  return (sessionId) => {
    for (const name of ["workspace", "workspaceRegistry"]) {
      const service = serviceOf(ctx, name);
      if (service === undefined) continue;
      try {
        if (typeof service.isArchived === "function" && service.isArchived(sessionId) === true) return true;
        const set = service.archivedSessionIds;
        if (set !== undefined && typeof set.has === "function" && set.has(sessionId)) return true;
        if (Array.isArray(set) && set.includes(sessionId)) return true;
      } catch (_) {
        /* probe only */
      }
    }
    return false;
  };
}

/**
 * Apply the plugin: build the hub, publish the UI-plane service, register the
 * six tools, subscribe the peer-lost listener, and open persistence. All
 * resources live in one `ctx.effect` so unload disposes them in reverse
 * (host-plugin.md) and leaves no timer or subscriber behind.
 * @param {object} ctx - Cordis context.
 * @param {object} [config] - row config (`ringTimeoutMs`, `retentionDays`, `notifyMode`).
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console;
  const ringTimeoutMs = clampRingTimeout(config.ringTimeoutMs ?? config["session-call.ringTimeoutMs"]);
  const retentionDays = clampRetentionDays(config.retentionDays ?? config["session-call.retentionDays"]);
  const notifyMode = normalizeNotifyMode(config.notifyMode ?? config["session-call.notifyMode"]);
  const wakePolicy = normalizeWakePolicy(config.wakePolicy ?? config["session-call.wakePolicy"]);

  ctx.effect(() => {
    const storage = createStorage(ctx, logger);
    const titleOf = createTitleOf(ctx);
    /** UI-plane service, created after the hub so it can delegate to it. */
    let service = null;

    const hub = new CallHub({
      storage,
      config: { ringTimeoutMs, retentionDays, notifyMode, wakePolicy },
      logger,
      // UI plane: hand the event to the service, which fans it out to the
      // Client subscribers of that participant (§4.1). The return value is the
      // number of subscribers that actually accepted it — the hub uses it to
      // tell a real ring from one that reached no client (see `#pushOne`).
      push: (sessionId, event) => (service === null ? 0 : service.emit(sessionId, event)),
      // Model plane (§1.1): resolveAgent + followup + flush.
      deliver: createDeliver(ctx),
      // Enumeration without resuming agents (§3.2). Titles are filled in from
      // the title fold when the target happens to be live.
      listSessions: async () => {
        const controller = serviceOf(ctx, "sessionController");
        if (controller === undefined || typeof controller.list !== "function") {
          throw new CallError("CALL_DELIVERY_FAILED", "sessionController.list unavailable");
        }
        const signal = typeof AbortController === "function" ? new AbortController().signal : undefined;
        const list = await controller.list({}, signal);
        return (list?.items ?? []).map((item) => ({
          sessionId: item.sessionId,
          title: item.projections?.values?.title ?? titleOf(item.sessionId) ?? item.sessionId,
          running: item.running === true,
          agentAvailable: item.agentAvailable === true,
          // Status fields the call channel needs to answer "is this peer free
          // right now": activity time, blankness and lineage (§4.1 call_status).
          updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : undefined,
          blank: item.blank === true,
          parentSessionId: typeof item.parentSessionId === "string" ? item.parentSessionId : undefined,
          origin: typeof item.origin === "string" ? item.origin : undefined,
        }));
      },
      // Boundary 3: archived targets are refused before any signaling.
      isArchived: createArchivedCheck(ctx),
    });

    service = createCallService({
      hub,
      logger,
      // Diagnostics: `'domain'` once the durable table is open, `'memory'`
      // after a fallback. Read by `state()` so the UI can show it.
      storageMode: () => storage.mode(),
      // Bind UI-plane calls to the Host's current initiator when one exists.
      identityOf: () => ctx.agents.currentInitiator()?.id,
    });

    // Publish the UI-plane service. `ctx.provide(name, value)` is the Cordis
    // registration: it owns the service in this fiber and returns the disposer
    // that unregisters it, which is captured here and invoked on unload. The
    // previous `provide(name)` + `ctx.set(name, value)` shape declared the
    // service in one fiber and set the value in another, so lookups stayed
    // `undefined` even though the tools had registered.
    let serviceDisposer;
    try {
      serviceDisposer = ctx.provide(SERVICE_NAME, service);
    } catch (error) {
      logger.warn(`session-call: could not publish '${SERVICE_NAME}': ${String(error)}`);
    }

    // §3.3: identity comes from the runtime, never from tool arguments.
    const identity = () => ctx.agents.currentInitiator()?.id;
    const tools = createCallTools({ hub, identity });
    const disposers = tools.map((definition) => ctx.tools.register(definition));

    // §2.3 step 8: a dead peer ends its calls as peer-lost.
    const offDisposed = ctx.on("agent/disposed", (payload) => {
      const sessionId = payload?.agent?.id;
      if (typeof sessionId === "string") void hub.handleDisposed(sessionId);
    });
    disposers.push(offDisposed);

    // Crash recovery runs once storage is reachable (boundary 5); tools wait
    // on the same promise inside the hub, so ordering is safe either way.
    void hub.whenReady().catch((error) => {
      logger.warn(`session-call: recovery failed: ${String(error)}`);
    });

    return () => {
      service?.dispose();
      // Let queued signals settle before the hub goes away: nothing keeps
      // running after unload, and a dropped tail would leave a peer's model
      // unaware of a transition that already committed.
      void hub.drainDeliveries().catch(() => {});
      hub.dispose();
      // Release the published service explicitly: unload order is not
      // guaranteed to reach the provide effect first, and a stale `sessionCall`
      // would keep answering `ctx.get()` after every other part is gone.
      try {
        void Promise.resolve(serviceDisposer?.()).catch(() => {});
      } catch (error) {
        logger.warn(`session-call: service dispose failed: ${String(error)}`);
      }
      for (const dispose of disposers) {
        try {
          dispose?.();
        } catch (error) {
          logger.warn(`session-call: dispose failed: ${String(error)}`);
        }
      }
      void storage.close().catch(() => {});
    };
  }, "session-call: hub");
}
