/**
 * Row-config schema for dsh-session-call, written as a **Standard Schema**.
 *
 * Why not a raw JSON Schema, and why not `@deepseek-ai/schemastery` directly:
 *
 *   - Cordis validates a plugin's row config through
 *     `Config["~standard"].validate(rowConfig)` and refuses to activate the
 *     entry when that property is missing (the real failure is
 *     `Cannot read properties of undefined (reading 'validate')`). A plain
 *     `{type:"object", properties:{…}}` object is not enough.
 *   - Importing schemastery here would make the plugin unloadable — and every
 *     offline test unrunnable — anywhere the package is not installed next to
 *     it. The package stays declared in `dependencies` so a real install has it,
 *     but the schema itself needs no runtime import: this file implements the
 *     three methods the Standard Schema contract requires (`~standard.version`,
 *     `vendor`, `validate`) with the defaults and bounds the spec states
 *     (§2.4), and nothing else.
 *
 * The shape is deliberately small and dependency-free: defaults are materialized
 * on validate, out-of-range values come back as `issues`, and both clamps from
 * `protocol.js` remain the last line of defence inside `apply()`.
 * @module dsh-session-call/config
 */
import {
  RETENTION_DAYS,
  RING_TIMEOUT_MAX_MS,
  RING_TIMEOUT_MIN_MS,
  RING_TIMEOUT_MS,
  normalizeNotifyMode,
  normalizeWakePolicy,
} from "./protocol.js";

/** Property descriptions surfaced by the config UI. */
const DESCRIPTIONS = {
  ringTimeoutMs: "How long a call may ring before it is judged missed (ms).",
  retentionDays: "Days a terminal call record is kept before it is swept.",
  notifyMode:
    "Which signals may wake the peer's model: quiet (ring + batched messages), wake-all (every signal, one turn each), off (record + UI only).",
  wakePolicy:
    "Whether another session may interrupt your turn: always (honour a steer request, the callee sees it at its next step) or queue (never interrupt, every signal waits for the turn to end).",
};

/**
 * Validate one numeric field.
 * @param {unknown} value - raw value.
 * @param {{min: number, max?: number, fallback: number}} bounds - bounds and default.
 * @returns {{value: number}|{issue: string}} the coercion or a message.
 */
function numberField(value, bounds) {
  const raw = value === undefined || value === null ? bounds.fallback : Number(value);
  if (!Number.isFinite(raw)) return { issue: "expected a finite number" };
  const rounded = Math.trunc(raw);
  if (rounded < bounds.min) return { issue: `expected >= ${bounds.min}` };
  if (bounds.max !== undefined && rounded > bounds.max) return { issue: `expected <= ${bounds.max}` };
  return { value: rounded };
}

/**
 * A minimal Standard Schema object schema.
 *
 * `validate` is synchronous on purpose: Cordis throws
 * `Async config validation is not supported`.
 */
export const sessionCallConfig = {
  "~standard": {
    version: 1,
    vendor: "dsh-session-call",
    /**
     * @param {unknown} input - raw row config (usually `{}`).
     * @returns {{value: {ringTimeoutMs: number, retentionDays: number}}|{issues: Array<{message: string, path: string[]}>}} result.
     */
    validate(input) {
      const source = input !== null && typeof input === "object" ? input : {};
      // The row may arrive namespaced (`session-call.ringTimeoutMs`) or flat.
      const ring = source.ringTimeoutMs ?? source["session-call.ringTimeoutMs"];
      const retention = source.retentionDays ?? source["session-call.retentionDays"];
      const issues = [];

      const ringResult = numberField(ring, {
        min: RING_TIMEOUT_MIN_MS,
        max: RING_TIMEOUT_MAX_MS,
        fallback: RING_TIMEOUT_MS,
      });
      if ("issue" in ringResult) issues.push({ message: `ringTimeoutMs: ${ringResult.issue}`, path: ["ringTimeoutMs"] });

      const retentionResult = numberField(retention, { min: 1, fallback: RETENTION_DAYS });
      if ("issue" in retentionResult) {
        issues.push({ message: `retentionDays: ${retentionResult.issue}`, path: ["retentionDays"] });
      }

      if (issues.length > 0) return { issues };
      return {
        value: {
          ringTimeoutMs: ringResult.value,
          retentionDays: retentionResult.value,
          notifyMode: normalizeNotifyMode(source.notifyMode ?? source["session-call.notifyMode"]),
          wakePolicy: normalizeWakePolicy(source.wakePolicy ?? source["session-call.wakePolicy"]),
        },
      };
    },
  },
  /** Same metadata the config UI shows for a schemastery field. */
  meta: { description: "Cross-session call channel." },
  fields: DESCRIPTIONS,
};

export default sessionCallConfig;
