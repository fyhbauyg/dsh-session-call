/**
 * Shared fakes for the offline tests.
 *
 * Nothing here imports DSH: the hub is runtime-agnostic by construction
 * (`lib/hub.js` module doc), so a deterministic clock, a memory store and two
 * recording planes are enough to drive the real state machine end to end.
 *
 * The client bundle is exercised without a browser by evaluating `client.js`
 * with a captured `window.__ModuleLoader__` and a stub `require`, which is the
 * same code path the Web page uses — only the module table differs.
 * @module dsh-session-call/test/helpers
 */
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute directory of this test file. */
export const TEST_DIR = dirname(fileURLToPath(import.meta.url));
/** Absolute package root. */
export const PKG_DIR = dirname(TEST_DIR);

/**
 * Minimal assertion helpers that print a stable, greppable line per case.
 * @param {string} suite - suite name.
 * @returns {object} `{ok, equal, deepEqual, throwsCode, summary}`.
 */
export function createSuite(suite) {
  const results = [];
  return {
    ok(condition, label) {
      if (!condition) {
        results.push({ label, passed: false });
        throw new Error(`FAIL ${suite}: ${label}`);
      }
      results.push({ label, passed: true });
      console.log(`  ok   ${label}`);
    },
    equal(actual, expected, label) {
      this.ok(
        Object.is(actual, expected),
        `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
      );
    },
    deepEqual(actual, expected, label) {
      const a = JSON.stringify(actual);
      const b = JSON.stringify(expected);
      this.ok(a === b, `${label} (expected ${b}, got ${a})`);
    },
    /**
     * Assert that an async call rejects with one protocol code.
     * @param {() => Promise<unknown>} fn - call under test.
     * @param {string} code - expected `error.code`.
     * @param {string} label - case label.
     * @returns {Promise<void>} resolution after the assertion.
     */
    async throwsCode(fn, code, label) {
      let caught;
      try {
        await fn();
      } catch (error) {
        caught = error;
      }
      this.ok(caught !== undefined, `${label} (expected ${code}, nothing thrown)`);
      this.equal(caught?.code, code, `${label} code`);
    },
    summary() {
      const total = results.length;
      console.log(`\n${suite}: ${total} checks passed`);
      return total;
    },
  };
}

/**
 * Deterministic clock with observable pending timers.
 * @param {number} [start] - initial epoch ms.
 * @returns {object} `{now, setTimeout, clearTimeout, advance, pending}`.
 */
export function createClock(start = Date.UTC(2026, 0, 1, 0, 0, 0)) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    /**
     * Advance the clock, firing every timer that comes due in order.
     * @param {number} ms - milliseconds to advance.
     * @returns {Promise<void>} resolution after fired callbacks were queued.
     */
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        const [id, timer] = due;
        timers.delete(id);
        current = timer.at;
        timer.fn();
        // Let the hub's serialized chain pick the callback up.
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

/**
 * In-memory stand-in for the `session-call` storageDomain table.
 * @param {Array<object>} [seed] - pre-existing records (crash recovery).
 * @returns {object} storage port.
 */
export function createStorage(seed = []) {
  const rows = new Map(seed.map((record) => [record.callId, structuredClone(record)]));
  return {
    rows,
    async load() {
      return [...rows.values()].map((record) => structuredClone(record));
    },
    async put(record) {
      rows.set(record.callId, structuredClone(record));
    },
    async remove(callId) {
      rows.delete(callId);
    },
    async close() {},
  };
}

/**
 * Recording model plane (resolveAgent + followup + flush).
 *
 * `unreachable` lists session ids whose wake must fail, which is how the tests
 * build the "对方不可主动唤醒" boundary (DESIGN.md §1.3 boundary 2 /
 * `CALL_DELIVERY_FAILED`) without pretending the runtime always cooperates.
 * @param {object} [options] - `{unreachable: string[], logger}`.
 * @returns {object} port with the delivery log.
 */
export function createDeliver(options = {}) {
  const unreachable = new Set(options.unreachable ?? []);
  const log = [];
  return {
    log,
    /** Texts delivered to one session, in order. */
    to: (sessionId) => log.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.text),
    /** Whether any signal was delivered to a session. */
    reached: (sessionId) => log.some((entry) => entry.sessionId === sessionId),
    /** Whether any delivery asked to interrupt (steer) — the policy gate's output. */
    steered: (sessionId) => log.some((entry) => entry.sessionId === sessionId && entry.steer === true),
    setUnreachable(sessionId, unreachableNow = true) {
      if (unreachableNow) unreachable.add(sessionId);
      else unreachable.delete(sessionId);
    },
    async deliver(sessionId, text, opts) {
      if (unreachable.has(sessionId)) throw new Error(`unreachable: ${sessionId}`);
      // Keep the steering flag: tests assert the receiver's wakePolicy gate
      // here rather than reaching into the hub's private fields.
      log.push({ sessionId, text, steer: opts?.steer === true });
    },
  };
}

/**
 * Recording UI plane: every push is kept in arrival order.
 *
 * `clients` models how many Client subscribers the Host would fan an event out
 * to, because the hub now reads the port's return value as the real delivery
 * count (`0` = nobody listening). The default of 1 keeps a plain recording port
 * behaving like a wired page.
 * @param {{clients?: number}} [options] - simulated subscriber count.
 * @returns {object} port with `{events, to(sessionId), last(sessionId), push}`.
 */
export function createPush(options = {}) {
  const events = [];
  let clients = options.clients ?? 1;
  /** Resolve the simulated subscriber count for one recipient. */
  const clientsFor = (sessionId) => {
    if (typeof clients === "function") return clients(sessionId);
    if (clients !== null && typeof clients === "object") return clients[sessionId] ?? 0;
    return clients;
  };
  return {
    events,
    to: (sessionId) => events.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.event),
    last(sessionId) {
      const mine = this.to(sessionId);
      return mine[mine.length - 1];
    },
    /** Change the simulated subscriber count (0 = no client attached). */
    setClients(next) {
      clients = next;
    },
    push(sessionId, event) {
      events.push({ sessionId, event: structuredClone(event) });
      return clientsFor(sessionId);
    },
  };
}

/**
 * Read a fixture file from the package.
 * @param {string} relative - path below the package root.
 * @returns {string} file contents.
 */
export function readPkgFile(relative) {
  return readFileSync(join(PKG_DIR, relative), "utf8");
}

/**
 * Load the real Client bundle the way the Web page does: install a capturing
 * `window.__ModuleLoader__`, evaluate the script, then build the module with a
 * stub `require`.
 * @returns {object} `{registration, exports, internals}`.
 */
export function loadClientBundle(options = {}) {
  const source = readPkgFile("client.js");
  /** Captured `ModuleLoader.load()` arguments. */
  const registration = { id: null, factory: null };
  const fakeWindow = {
    __ModuleLoader__: {
      load(definition) {
        registration.id = definition.id;
        registration.factory = definition.factory;
      },
    },
  };
  // The bundle is a plain script (no import/export), exactly what the page
  // evaluates; `new Function` gives it a `window` and nothing else.
  const evaluate = new Function("window", `${source}\n//# sourceURL=dsh-session-call/client.js`);
  evaluate(fakeWindow);
  if (registration.factory === null) throw new Error("client.js did not register a factory");

  const React = createReactStub(options.react);
  const moduleTable = {
    react: React,
  };
  const exports = registration.factory((name) => {
    if (!(name in moduleTable)) throw new Error(`client.js required an unknown module: ${name}`);
    return moduleTable[name];
  });
  return { registration, exports, internals: exports.__internals, React };
}

/**
 * Tiny React stand-in: enough for the views in `client.js` (elements,
 * `useState`/`useEffect` registration) without a DOM.
 * @returns {object} stub React.
 */
export function createReactStub(options = {}) {
  function createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() };
  }
  /**
   * `useState` without a reconciler: the initial value is returned, and a
   * string state can be pre-seeded through `options.draft` so a test can drive
   * a controlled input's submit path (there is no re-render to observe).
   */
  const useState = (initial) => {
    const seed = typeof initial === "function" ? initial() : initial;
    if (typeof seed === "string" && options.draft !== undefined) return [options.draft, () => {}];
    return [seed, () => {}];
  };
  return {
    createElement,
    Fragment: "Fragment",
    useState,
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    memo: (component) => component,
  };
}

/**
 * Flatten an element tree into its text content (assertion helper for views).
 * @param {unknown} node - element, string, or array.
 * @returns {string} concatenated text.
 */
export function textOf(node) {
  const rendered = renderNode(node);
  if (rendered === null || rendered === undefined) return "";
  if (typeof rendered === "string") return rendered;
  if (typeof rendered === "number") return String(rendered);
  if (Array.isArray(rendered)) return rendered.map(textOf).join(" ");
  const own = typeof rendered.props?.children === "string" ? rendered.props.children : "";
  const children = Array.isArray(rendered.children) ? rendered.children : [];
  return [own, ...children.map(textOf)].filter((part) => part !== "").join(" ");
}

/**
 * Render one node far enough to inspect it: a function component is invoked
 * with its props (the stub React has no reconciler), everything else is returned
 * as-is.
 * @param {unknown} node - element, component, or primitive.
 * @returns {unknown} rendered node.
 */
export function renderNode(node) {
  if (node === null || node === undefined) return node;
  if (Array.isArray(node)) return node.map(renderNode);
  if (typeof node !== "object") return node;
  if (typeof node.type === "function") return renderNode(node.type(node.props ?? {}));
  return node;
}

/**
 * Collect every `type` name in an element tree (assertion helper).
 * @param {unknown} node - element tree.
 * @returns {string[]} element types.
 */
export function typesOf(node) {
  if (node === null || node === undefined) return [];
  if (Array.isArray(node)) return node.flatMap(typesOf);
  if (typeof node !== "object") return [];
  const children = Array.isArray(node.children) ? node.children : [];
  return [String(node.type), ...children.flatMap(typesOf)];
}

/**
 * Find the first element whose props carry a matching `className`.
 * @param {unknown} node - element tree.
 * @param {string} className - exact class name to match.
 * @returns {object|undefined} matching element.
 */
export function findByClass(node, className) {
  const rendered = renderNode(node);
  if (rendered === null || rendered === undefined || typeof rendered !== "object") return undefined;
  if (Array.isArray(rendered)) {
    for (const child of rendered) {
      const found = findByClass(child, className);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (rendered.props?.className === className) return rendered;
  for (const child of Array.isArray(rendered.children) ? rendered.children : []) {
    const found = findByClass(child, className);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Build a fake Cordis client context for `client.js#apply`.
 *
 * The fake is deliberately **stricter than permissive**: Cordis makes a plugin
 * declare every service it touches, and reading an undeclared one is a
 * programming error. `get(name)` therefore throws for a name the plugin did not
 * list in its `inject` (sub-paths such as `remote.sessionCall` count as their
 * head service), so a forgotten `inject` fails here instead of silently
 * returning `undefined` in production.
 * @param {object} [options] - `{sessionId, remote, services, inject}`.
 * @returns {object} context plus captured effects/slot registrations.
 */
export function createClientContext(options = {}) {
  const effects = [];
  const registered = [];
  const warnings = [];
  const services = new Map(Object.entries(options.services ?? {}));
  /** Services the client half declares; defaults to the bundle's own list. */
  const allowed = new Set(options.inject ?? ["slots", "sessions", "locale", "remote"]);
  if (options.sessionId !== undefined) services.set("sessions", { currentSessionId: () => options.sessionId });
  if (options.remote !== undefined) services.set("remote", options.remote);
  const ctx = {
    // The plugin mounts its face through `ctx.remote`, which is a service
    // property on a real client context, not a `get()` lookup.
    ...(options.remote === undefined ? {} : { remote: options.remote }),
    logger: {
      warn: (message) => warnings.push(message),
      info: () => {},
      error: (message) => warnings.push(String(message)),
    },
    slots: {
      inject(slot, register) {
        registered.push({ slot, register });
      },
      register(props, component) {
        return { props, component };
      },
    },
    locale: {
      bind: () => undefined,
    },
    get(name) {
      const head = String(name).split(".")[0];
      if (!allowed.has(head)) {
        throw new Error(`client read a service it did not inject: ${name}`);
      }
      return services.get(name) ?? services.get(head);
    },
    /**
     * Cordis `ctx.inject(deps, callback)`: run the callback with an inner
     * context whose `get` resolves those dependencies. The fake resolves
     * immediately, which is the case the client must handle anyway.
     */
    inject(deps, callback) {
      const inner = { get: (name) => ctx.get(name) };
      const dispose = callback(inner);
      effects.push({ label: `inject:${deps.join(",")}`, dispose });
      return dispose ?? (() => {});
    },
    effect(fn, label) {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    },
  };
  return { ctx, effects, registered, warnings, services };
}

/** Base64 helper kept next to the fixtures (some records embed binary). */
export const toBase64 = (value) => Buffer.from(value, "utf8").toString("base64");
