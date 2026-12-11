// In-memory Durable Objects, storage and containers, so the Worker's handler can be tested on Node.
import { timingSafeEqual } from "node:crypto";
import type { Env } from "../env.ts";
import { Fleet } from "../fleet.ts";
import { Runner } from "../runner.ts";

// Workers adds timingSafeEqual to crypto.subtle; Node doesn't.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: unknown };
subtle.timingSafeEqual ??= (a: ArrayBufferView, b: ArrayBufferView) =>
  a.byteLength === b.byteLength && timingSafeEqual(a as Uint8Array, b as Uint8Array);

export class FakeContainer {
  running = false;
  started?: { env?: Record<string, string>; instance?: unknown };
  failStart = false;
  private exit?: () => void;
  readonly images = { runner: "registry/runner:abc" };
  start(options: { env?: Record<string, string>; instance?: unknown }) {
    if (this.failStart) throw new Error("no capacity in region");
    this.started = options;
    this.running = true;
  }
  monitor() {
    return new Promise<void>((resolve) => (this.exit = resolve));
  }
  async destroy() {
    this.stop();
  }
  async setInactivityTimeout() {}
  /** The runner exits, as after its one job. */
  stop() {
    this.running = false;
    this.exit?.();
  }
}

function fakeState(id: string, container?: FakeContainer) {
  const data = new Map<string, unknown>();
  const pending: Promise<unknown>[] = [];
  const state = {
    id: { toString: () => Buffer.from(id).toString("hex").padEnd(32, "0") },
    container,
    alarmAt: null as number | null,
    pending,
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    storage: {
      get: async (k: string) => structuredClone(data.get(k)),
      put: async (k: string | Record<string, unknown>, v?: unknown) => {
        if (typeof k === "string") data.set(k, structuredClone(v));
        else for (const [kk, vv] of Object.entries(k)) data.set(kk, structuredClone(vv));
      },
      delete: async (k: string) => data.delete(k),
      deleteAll: async () => data.clear(),
      setAlarm: async (at: number) => void (state.alarmAt = at),
    },
  };
  return state;
}

export function fakeEnv(overrides: Partial<Env> = {}) {
  const runners = new Map<string, { runner: Runner; container: FakeContainer; state: ReturnType<typeof fakeState> }>();
  const env = {
    API_KEYS: "sk_old,sk_test",
    CAPACITY: "2",
    ...overrides,
  } as Env;
  const fleet = new Fleet(fakeState("fleet") as unknown as DurableObjectState, env);
  (env as { FLEET: unknown }).FLEET = { getByName: () => fleet };
  (env as { RUNNER: unknown }).RUNNER = {
    getByName: (name: string) => {
      let entry = runners.get(name);
      if (!entry) {
        const container = new FakeContainer();
        const state = fakeState(name, container);
        const runner = new Runner(state as unknown as DurableObjectState, env);
        entry = { runner, container, state };
        runners.set(name, entry);
      }
      return entry.runner;
    },
  };
  const get = (name: string) => {
    (env.RUNNER as unknown as { getByName(n: string): unknown }).getByName(name);
    return runners.get(name)!;
  };
  return { env, fleet, runner: get };
}
