import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index.ts";
import { fakeEnv } from "./testing/fakes.ts";

const BASE = "https://mock.example";

/** A lease id ending in `tail`, padded to a lowercase ULID. */
const lease = (tail = "1") => `lse-${tail.padStart(26, "0")}`;
const L1 = lease("1");

function call(env: ReturnType<typeof fakeEnv>["env"], method: string, path: string, body?: unknown, key = "sk_test") {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (body) headers["content-type"] = "application/json";
  if (method === "POST" && body && typeof body === "object" && "lease_id" in body)
    headers["idempotency-key"] = String((body as { lease_id: string }).lease_id);
  return worker.fetch(
    new Request(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }),
    env,
  );
}

const startBody = (
  id = L1,
  extra: { shape?: Record<string, unknown>; github?: Record<string, unknown> } & Record<string, unknown> = {},
) => {
  const { shape, github, ...rest } = extra;
  return {
    lease_id: id,
    customer: "cus-7f2a9c41d0b3e8a51c6f0d92",
    shape: { os: "linux", arch: "x64", cpus: 2, memory_gib: 8, ...shape },
    github: {
      repository: "acme/api",
      workflow_run_id: 1,
      run_attempt: 1,
      workflow_job_id: 7,
      runner_name: "relayrunner-mock-2cpu-abc",
      jit_config: "eyJ1cmwiOi...",
      ...github,
    },
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    max_runtime_seconds: 3600,
    ...rest,
  };
};

afterEach(() => vi.useRealTimers());

// Runs the alarm that boots a runner's container, as Workers would right after the 202.
type Fakes = ReturnType<typeof fakeEnv>;
const boot = (f: Fakes, ...ids: string[]) => Promise.all(ids.map((id) => f.runner(id).runner.alarm()));
const json = async (res: Response | Promise<Response>) => (await res).json() as Promise<any>;

describe("auth", () => {
  it("rejects a missing or unknown key, and accepts any configured key", async () => {
    const { env } = fakeEnv();
    expect((await call(env, "GET", `/v1/runners/${L1}`, undefined, "nope")).status).toBe(401);
    expect((await call(env, "GET", `/v1/runners/${L1}`, undefined, "")).status).toBe(401);
    expect((await call(env, "GET", `/v1/runners/${L1}`, undefined, "sk_old")).status).toBe(404);
  });

  it("serves the price file without a key", async () => {
    const { env } = fakeEnv();
    const res = await worker.fetch(new Request(`${BASE}/.well-known/runner-prices.json`), env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { version: number }).version).toBe(2);
  });
});

describe("POST /runners", () => {
  it("answers 202 right away, then boots the container with the JIT config", async () => {
    const f = fakeEnv();
    const { env, runner } = f;
    const res = await call(env, "POST", "/v1/runners", startBody());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      lease_id: L1,
      customer: "cus-7f2a9c41d0b3e8a51c6f0d92",
      status: "starting",
      provider_ref: expect.stringMatching(/^ctr_/),
      accepted_at: expect.any(String),
      started_at: null,
      ended_at: null,
      end_reason: null,
      error: null,
    });
    const { container } = runner(L1);
    expect(container.started).toBeUndefined();
    await boot(f, L1);
    expect(await (await call(env, "GET", `/v1/runners/${L1}`)).json()).toMatchObject({ status: "running" });
    expect(container.started).toMatchObject({
      instance: "standard-3",
      env: { RUNNER_JIT_CONFIG: "eyJ1cmwiOi..." },
    });
  });

  it("returns the first answer on a retry and starts nothing new", async () => {
    const { env, fleet } = fakeEnv();
    const body = startBody();
    const first = await (await call(env, "POST", "/v1/runners", body)).json();
    const again = await call(env, "POST", "/v1/runners", body);
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(first);
    expect(await fleet.inUse()).toEqual([L1]);
  });

  it("refuses sizes it doesn't offer with 422 size_unavailable", async () => {
    const { env } = fakeEnv();
    const res = await call(env, "POST", "/v1/runners", startBody(L1, { shape: { cpus: 8 } }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: {
        code: "unsupported",
        detail_code: "size_unavailable",
        outcome: "failed",
        message: expect.any(String),
      },
    });
  });

  it("serves the cheapest rate that fits the shape", async () => {
    const f = fakeEnv();
    const { env } = f;
    const body = startBody(L1, { shape: { os: "linux", arch: "x64", cpus: 4 } });
    const accepted = await json(call(env, "POST", "/v1/runners", body));
    expect(accepted).not.toHaveProperty("rates");
    const run = (await f.runner(L1).state.storage.get("run")) as { rates: { rate: string }[] };
    expect(run.rates[0]?.rate).toBe("mock-4vcpu-linux");
    const none = startBody(lease("2"), { shape: { os: "linux", arch: "x64", cpus: 64 } });
    expect((await call(env, "POST", "/v1/runners", none)).status).toBe(422);
  });

  it("refuses an unknown field and a malformed lease id", async () => {
    const { env } = fakeEnv();
    const extra = await call(env, "POST", "/v1/runners", startBody(L1, { shape: { gpu: 1 } }));
    expect(extra.status).toBe(400);
    expect((await json(extra)).error).toMatchObject({ code: "invalid_request", outcome: "failed" });
    expect((await call(env, "POST", "/v1/runners", startBody("req_1"))).status).toBe(400);
  });

  it("answers a repeat with another body as a conflict", async () => {
    const { env } = fakeEnv();
    await call(env, "POST", "/v1/runners", startBody());
    const other = await call(env, "POST", "/v1/runners", startBody(L1, { shape: { cpus: 4 } }));
    expect(other.status).toBe(409);
    expect((await json(other)).error).toMatchObject({ code: "conflict", detail_code: "key_reused" });
  });

  it("remembers a DELETE for a lease it never saw, and refuses its late start", async () => {
    const { env } = fakeEnv();
    const cancel = await call(env, "DELETE", `/v1/runners/${L1}?reason=not_online`);
    expect(cancel.status).toBe(200);
    const tomb = await json(cancel);
    expect(tomb).toMatchObject({ lease_id: L1, status: "cancelled" });
    expect(tomb).not.toHaveProperty("rates");
    expect(await json(call(env, "GET", `/v1/runners/${L1}/usage`))).toMatchObject({
      status: "final",
      lines: [],
    });
    const late = await call(env, "POST", "/v1/runners", startBody());
    expect(late.status).toBe(409);
    expect((await json(late)).error).toMatchObject({ code: "conflict", detail_code: "lease_cancelled" });
  });

  it("answers 503 unavailable at capacity, and frees the slot when a runner ends", async () => {
    const f = fakeEnv();
    const { env, runner } = f;
    await call(env, "POST", "/v1/runners", startBody(lease("a")));
    await call(env, "POST", "/v1/runners", startBody(lease("b")));
    await boot(f, lease("a"), lease("b"));
    const full = await call(env, "POST", "/v1/runners", startBody(lease("c")));
    expect(full.status).toBe(503);
    expect((await json(full)).error).toMatchObject({
      code: "unavailable",
      detail_code: "capacity",
      retry_after_seconds: 30,
    });
    runner(lease("a")).container.stop();
    await Promise.all(runner(lease("a")).state.pending);
    expect((await call(env, "POST", "/v1/runners", startBody(lease("c")))).status).toBe(202);
  });

  it("refuses an expired request and a mismatched Idempotency-Key", async () => {
    const { env } = fakeEnv();
    const expired = await call(env, "POST", "/v1/runners", startBody(lease("r"), { expires_at: "2020-01-01T00:00:00Z" }));
    expect(expired.status).toBe(422);
    const res = await worker.fetch(
      new Request(`${BASE}/v1/runners`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test", "idempotency-key": "other" },
        body: JSON.stringify(startBody()),
      }),
      env,
    );
    expect(res.status).toBe(400);
  });

  it("reports failed and bills nothing when the container won't start", async () => {
    const f = fakeEnv();
    const { env, runner, fleet } = f;
    runner(L1).container.failStart = true;
    expect((await call(env, "POST", "/v1/runners", startBody())).status).toBe(202);
    await boot(f, L1);
    expect(await (await call(env, "GET", `/v1/runners/${L1}`)).json()).toMatchObject({
      status: "failed",
      error: { code: "start_failed" },
    });
    const usage = await (await call(env, "GET", `/v1/runners/${L1}/usage`)).json();
    expect(usage).toMatchObject({ status: "final", lines: [] });
    expect(await fleet.inUse()).toEqual([]);
  });
});

describe("test switch", () => {
  it("forces a refusal on the next N starts, then accepts again", async () => {
    const { env } = fakeEnv();
    const set = await call(env, "PUT", "/mock/behavior", { behavior: "full", times: 1 });
    expect(await set.json()).toEqual({ behavior: "full", remaining: 1 });
    expect((await call(env, "POST", "/v1/runners", startBody(lease("a")))).status).toBe(503);
    expect((await call(env, "POST", "/v1/runners", startBody(lease("a")))).status).toBe(202);
  });

  it("holds until reset", async () => {
    const { env } = fakeEnv();
    await call(env, "PUT", "/mock/behavior", { behavior: "quota_exceeded" });
    for (const id of [lease("a"), lease("b")]) {
      const res = await call(env, "POST", "/v1/runners", startBody(id));
      expect(res.status).toBe(402);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    }
    await call(env, "DELETE", "/mock/behavior");
    expect((await call(env, "POST", "/v1/runners", startBody(lease("a")))).status).toBe(202);
  });

  it("rejects an unknown behavior", async () => {
    const { env } = fakeEnv();
    expect((await call(env, "PUT", "/mock/behavior", { behavior: "nope" })).status).toBe(400);
  });
});

describe("status, cancel and usage", () => {
  it("never boots a runner cancelled before its container started, and bills 0", async () => {
    const f = fakeEnv();
    const { env, runner, fleet } = f;
    await call(env, "POST", "/v1/runners", startBody());
    await call(env, "DELETE", `/v1/runners/${L1}?reason=not_online`);
    await boot(f, L1);
    expect(runner(L1).container.started).toBeUndefined();
    expect(await (await call(env, "GET", `/v1/runners/${L1}/usage`)).json()).toMatchObject({
      status: "final",
      lines: [],
    });
    expect(await fleet.inUse()).toEqual([]);
  });

  it("stays cancelled when a DELETE during boot makes the container fail", async () => {
    const f = fakeEnv();
    const { env, runner } = f;
    await call(env, "POST", "/v1/runners", startBody());
    runner(L1).container.setInactivityTimeout = async () => {
      await call(env, "DELETE", `/v1/runners/${L1}?reason=not_online`);
      throw new Error("container was destroyed");
    };
    await boot(f, L1);
    expect(await json(call(env, "GET", `/v1/runners/${L1}`))).toMatchObject({
      status: "cancelled",
      end_reason: "cancelled",
    });
    expect(await json(call(env, "DELETE", `/v1/runners/${L1}?reason=not_online`))).toMatchObject({
      status: "cancelled",
    });
  });

  it("reports ended and final usage once the runner exits", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-11T07:30:41Z") });
    const f = fakeEnv();
    const { env, runner } = f;
    await call(env, "POST", "/v1/runners", startBody());
    await boot(f, L1);
    vi.setSystemTime(Date.parse("2026-12-11T07:32:00Z"));
    expect(await (await call(env, "GET", `/v1/runners/${L1}/usage`)).json()).toMatchObject({
      status: "accruing",
      lines: [{ quantity: "79", end: null }],
    });
    vi.setSystemTime(Date.parse("2026-12-11T07:37:05Z"));
    runner(L1).container.stop();
    await Promise.all(runner(L1).state.pending);
    expect(await (await call(env, "GET", `/v1/runners/${L1}`)).json()).toMatchObject({
      status: "ended",
      ended_at: "2026-12-11T07:37:05.000Z",
      end_reason: "completed",
    });
    expect(await (await call(env, "GET", `/v1/runners/${L1}/usage`)).json()).toEqual({
      lease_id: L1,
      customer: "cus-7f2a9c41d0b3e8a51c6f0d92",
      status: "final",
      as_of: "2026-12-11T07:37:05.000Z",
      lines: [
        {
          item: "machine",
          quantity: "384",
          unit: "machine_second",
          start: "2026-12-11T07:30:41.000Z",
          end: "2026-12-11T07:37:05.000Z",
        },
      ],
    });
  });

  it("bills 0 when cancelled with not_online, the minimum otherwise", async () => {
    const f = fakeEnv();
    const { env } = f;
    await call(env, "POST", "/v1/runners", startBody(lease("a")));
    await call(env, "POST", "/v1/runners", startBody(lease("b")));
    await boot(f, lease("a"), lease("b"));
    const cancelled = await call(env, "DELETE", `/v1/runners/${lease("a")}?reason=not_online`);
    expect(await cancelled.json()).toMatchObject({ status: "cancelled" });
    await call(env, "DELETE", `/v1/runners/${lease("b")}?reason=job_taken`);
    expect(await (await call(env, "GET", `/v1/runners/${lease("a")}/usage`)).json()).toMatchObject({
      status: "final",
      lines: [{ quantity: "0" }],
    });
    expect(await (await call(env, "GET", `/v1/runners/${lease("b")}/usage`)).json()).toMatchObject({
      status: "final",
      lines: [{ quantity: "60" }],
    });
  });

  it("answers a repeat DELETE the same way, and 404 for reads of unknown ids", async () => {
    const { env } = fakeEnv();
    await call(env, "POST", "/v1/runners", startBody());
    const first = await (await call(env, "DELETE", `/v1/runners/${L1}?reason=job_cancelled`)).json();
    const again = await (await call(env, "DELETE", `/v1/runners/${L1}?reason=job_cancelled`)).json();
    expect(again).toEqual(first);
    expect((await call(env, "GET", `/v1/runners/${lease("9")}`)).status).toBe(404);
    expect((await call(env, "GET", `/v1/runners/${lease("9")}/usage`)).status).toBe(404);
  });

  it("accepts not_needed, and cancels on a reason it doesn't know", async () => {
    const f = fakeEnv();
    const { env } = f;
    await call(env, "POST", "/v1/runners", startBody(lease("a")));
    await call(env, "POST", "/v1/runners", startBody(lease("b")));
    await boot(f, lease("a"), lease("b"));
    for (const [id, reason] of [[lease("a"), "not_needed"], [lease("b"), "bogus"]]) {
      const res = await call(env, "DELETE", `/v1/runners/${id}?reason=${reason}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "cancelled" });
      // Billed as an ordinary cancel: only not_online bills 0.
      expect(await (await call(env, "GET", `/v1/runners/${id}/usage`)).json()).toMatchObject({
        status: "final",
        lines: [{ quantity: "60" }],
      });
    }
  });

  it("stops the container at max runtime and bills no more than it", async () => {
    vi.useFakeTimers({ now: 0 });
    const f = fakeEnv();
    const { env, runner } = f;
    await call(env, "POST", "/v1/runners", startBody(lease("r"), { max_runtime_seconds: 120, expires_at: undefined }));
    await boot(f, lease("r"));
    vi.setSystemTime(125_000);
    await runner(lease("r")).runner.alarm();
    expect(runner(lease("r")).container.running).toBe(false);
    expect(await (await call(env, "GET", `/v1/runners/${lease("r")}/usage`)).json()).toMatchObject({
      status: "final",
      lines: [{ quantity: "120" }],
    });
  });
});
