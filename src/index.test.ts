import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index.ts";
import { fakeEnv } from "./testing/fakes.ts";

const BASE = "https://mock.example";

function call(env: ReturnType<typeof fakeEnv>["env"], method: string, path: string, body?: unknown, key = "sk_test") {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (body) headers["content-type"] = "application/json";
  if (method === "POST" && body && typeof body === "object" && "request_id" in body)
    headers["idempotency-key"] = String((body as { request_id: string }).request_id);
  return worker.fetch(
    new Request(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }),
    env,
  );
}

const startBody = (id = "req_1", extra: Record<string, unknown> = {}) => ({
  request_id: id,
  customer: "cus_7Hk2Qm",
  os: "linux",
  arch: "x64",
  cpus: 2,
  memory_gb: 8,
  repository: "acme/api",
  workflow_run_id: 1,
  run_attempt: 1,
  jit_config: "eyJ1cmwiOi...",
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  max_runtime_seconds: 3600,
  ...extra,
});

afterEach(() => vi.useRealTimers());

// Runs the alarm that boots a runner's container, as Workers would right after the 202.
type Fakes = ReturnType<typeof fakeEnv>;
const boot = (f: Fakes, ...ids: string[]) => Promise.all(ids.map((id) => f.runner(id).runner.alarm()));

describe("auth", () => {
  it("rejects a missing or unknown key, and accepts any configured key", async () => {
    const { env } = fakeEnv();
    expect((await call(env, "GET", "/runners/x", undefined, "nope")).status).toBe(401);
    expect((await call(env, "GET", "/runners/x", undefined, "")).status).toBe(401);
    expect((await call(env, "GET", "/runners/x", undefined, "sk_old")).status).toBe(404);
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
    const res = await call(env, "POST", "/runners", startBody());
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      request_id: "req_1",
      status: "starting",
      rate: "mock-2vcpu-linux",
      started_at: null,
    });
    const { container } = runner("req_1");
    expect(container.started).toBeUndefined();
    await boot(f, "req_1");
    expect(await (await call(env, "GET", "/runners/req_1")).json()).toMatchObject({ status: "running" });
    expect(container.started).toMatchObject({
      instance: "standard-3",
      env: { RUNNER_JIT_CONFIG: "eyJ1cmwiOi..." },
    });
  });

  it("returns the first answer on a retry and starts nothing new", async () => {
    const { env, fleet } = fakeEnv();
    const first = await (await call(env, "POST", "/runners", startBody())).json();
    const again = await call(env, "POST", "/runners", startBody());
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(first);
    expect(await fleet.inUse()).toEqual(["req_1"]);
  });

  it("refuses sizes it doesn't offer with 422 size_unavailable", async () => {
    const { env } = fakeEnv();
    const res = await call(env, "POST", "/runners", startBody("req_1", { cpus: 8 }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: { code: "size_unavailable", message: expect.any(String) },
    });
  });

  it("answers 429 at capacity, and frees the slot when a runner ends", async () => {
    const f = fakeEnv();
    const { env, runner } = f;
    await call(env, "POST", "/runners", startBody("a"));
    await call(env, "POST", "/runners", startBody("b"));
    await boot(f, "a", "b");
    const full = await call(env, "POST", "/runners", startBody("c"));
    expect(full.status).toBe(429);
    runner("a").container.stop();
    await Promise.all(runner("a").state.pending);
    expect((await call(env, "POST", "/runners", startBody("c"))).status).toBe(202);
  });

  it("refuses an expired request and a mismatched Idempotency-Key", async () => {
    const { env } = fakeEnv();
    const expired = await call(env, "POST", "/runners", startBody("r", { expires_at: "2020-01-01T00:00:00Z" }));
    expect(expired.status).toBe(422);
    const res = await worker.fetch(
      new Request(`${BASE}/runners`, {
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
    runner("req_1").container.failStart = true;
    expect((await call(env, "POST", "/runners", startBody())).status).toBe(202);
    await boot(f, "req_1");
    expect(await (await call(env, "GET", "/runners/req_1")).json()).toMatchObject({
      status: "failed",
      error: { code: "start_failed" },
    });
    const usage = await (await call(env, "GET", "/runners/req_1/usage")).json();
    expect(usage).toMatchObject({ status: "final", billed_seconds: 0 });
    expect(await fleet.inUse()).toEqual([]);
  });
});

describe("test switch", () => {
  it("forces a refusal on the next N starts, then accepts again", async () => {
    const { env } = fakeEnv();
    const set = await call(env, "PUT", "/mock/behavior", { behavior: "full", times: 1 });
    expect(await set.json()).toEqual({ behavior: "full", remaining: 1 });
    expect((await call(env, "POST", "/runners", startBody("a"))).status).toBe(429);
    expect((await call(env, "POST", "/runners", startBody("a"))).status).toBe(202);
  });

  it("holds until reset", async () => {
    const { env } = fakeEnv();
    await call(env, "PUT", "/mock/behavior", { behavior: "quota_exceeded" });
    for (const id of ["a", "b"]) {
      const res = await call(env, "POST", "/runners", startBody(id));
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    }
    await call(env, "DELETE", "/mock/behavior");
    expect((await call(env, "POST", "/runners", startBody("a"))).status).toBe(202);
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
    await call(env, "POST", "/runners", startBody());
    await call(env, "DELETE", "/runners/req_1", { reason: "not_online" });
    await boot(f, "req_1");
    expect(runner("req_1").container.started).toBeUndefined();
    expect(await (await call(env, "GET", "/runners/req_1/usage")).json()).toMatchObject({
      status: "final",
      billed_seconds: 0,
    });
    expect(await fleet.inUse()).toEqual([]);
  });

  it("reports ended and final usage once the runner exits", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-11T07:30:41Z") });
    const f = fakeEnv();
    const { env, runner } = f;
    await call(env, "POST", "/runners", startBody());
    await boot(f, "req_1");
    vi.setSystemTime(Date.parse("2026-12-11T07:32:00Z"));
    expect(await (await call(env, "GET", "/runners/req_1/usage")).json()).toMatchObject({
      status: "accruing",
      billed_seconds: 79,
    });
    vi.setSystemTime(Date.parse("2026-12-11T07:37:05Z"));
    runner("req_1").container.stop();
    await Promise.all(runner("req_1").state.pending);
    expect(await (await call(env, "GET", "/runners/req_1")).json()).toMatchObject({
      status: "ended",
      ended_at: "2026-12-11T07:37:05.000Z",
    });
    expect(await (await call(env, "GET", "/runners/req_1/usage")).json()).toEqual({
      request_id: "req_1",
      customer: "cus_7Hk2Qm",
      status: "final",
      rate: "mock-2vcpu-linux",
      billed_seconds: 384,
      start: "2026-12-11T07:30:41.000Z",
      end: "2026-12-11T07:37:05.000Z",
      as_of: "2026-12-11T07:37:05.000Z",
    });
  });

  it("bills 0 when cancelled with not_online, the minimum otherwise", async () => {
    const f = fakeEnv();
    const { env } = f;
    await call(env, "POST", "/runners", startBody("a"));
    await call(env, "POST", "/runners", startBody("b"));
    await boot(f, "a", "b");
    const cancelled = await call(env, "DELETE", "/runners/a", { reason: "not_online" });
    expect(await cancelled.json()).toMatchObject({ status: "cancelled" });
    await call(env, "DELETE", "/runners/b", { reason: "job_taken" });
    expect(await (await call(env, "GET", "/runners/a/usage")).json()).toMatchObject({
      status: "final",
      billed_seconds: 0,
    });
    expect(await (await call(env, "GET", "/runners/b/usage")).json()).toMatchObject({
      status: "final",
      billed_seconds: 60,
    });
  });

  it("answers a repeat DELETE the same way, and 404 for unknown ids", async () => {
    const { env } = fakeEnv();
    await call(env, "POST", "/runners", startBody());
    const first = await (await call(env, "DELETE", "/runners/req_1", { reason: "job_cancelled" })).json();
    const again = await (await call(env, "DELETE", "/runners/req_1", { reason: "job_cancelled" })).json();
    expect(again).toEqual(first);
    expect((await call(env, "DELETE", "/runners/nope", { reason: "job_taken" })).status).toBe(404);
    expect((await call(env, "GET", "/runners/nope")).status).toBe(404);
    expect((await call(env, "GET", "/runners/nope/usage")).status).toBe(404);
  });

  it("accepts not_needed, and cancels on a reason it doesn't know", async () => {
    const f = fakeEnv();
    const { env } = f;
    await call(env, "POST", "/runners", startBody("a"));
    await call(env, "POST", "/runners", startBody("b"));
    await boot(f, "a", "b");
    for (const [id, reason] of [["a", "not_needed"], ["b", "bogus"]]) {
      const res = await call(env, "DELETE", `/runners/${id}`, { reason });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "cancelled" });
      // Billed as an ordinary cancel: only not_online bills 0.
      expect(await (await call(env, "GET", `/runners/${id}/usage`)).json()).toMatchObject({
        status: "final",
        billed_seconds: 60,
      });
    }
  });

  it("stops the container at max runtime and bills no more than it", async () => {
    vi.useFakeTimers({ now: 0 });
    const f = fakeEnv();
    const { env, runner } = f;
    await call(env, "POST", "/runners", startBody("r", { max_runtime_seconds: 120, expires_at: undefined }));
    await boot(f, "r");
    vi.setSystemTime(125_000);
    await runner("r").runner.alarm();
    expect(runner("r").container.running).toBe(false);
    expect(await (await call(env, "GET", "/runners/r/usage")).json()).toMatchObject({
      status: "final",
      billed_seconds: 120,
    });
  });
});
