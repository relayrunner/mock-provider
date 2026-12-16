import { describe, expect, it } from "vitest";
import { cancelReason, fingerprint, parseStart, usageBody, type RunnerRecord } from "./api.ts";

const L1 = `lse-${"1".padStart(26, "0")}`;
const valid = {
  lease_id: L1,
  customer: "cus-1",
  shape: { os: "linux", arch: "x64", cpus: 2, memory_gib: 8 },
  github: { repository: "acme/api", workflow_run_id: 1, run_attempt: 1, jit_config: "eyJ..." },
  accept: [{ item: "machine", rates: ["mock-2vcpu-linux"] }],
  expires_at: "2026-12-11T07:40:00Z",
  max_runtime_seconds: 3600,
};

describe("parseStart", () => {
  it("accepts a v1 request, workflow_job_id and runner_name optional", () => {
    expect(parseStart(valid)).toMatchObject({ lease_id: L1, max_runtime_seconds: 3600 });
  });
  it("defaults and caps max runtime at 6 hours", () => {
    const { max_runtime_seconds: _, ...rest } = valid;
    expect(parseStart(rest)).toMatchObject({ max_runtime_seconds: 21600 });
    expect(parseStart({ ...valid, max_runtime_seconds: 99999 })).toMatchObject({
      max_runtime_seconds: 21600,
    });
  });
  it("says what's missing, wrong or unknown", () => {
    expect(parseStart({ ...valid, github: { ...valid.github, jit_config: "" } })).toBe(
      "github.jit_config is required",
    );
    expect(parseStart({ ...valid, customer: undefined })).toBe("customer is required");
    expect(parseStart({ ...valid, lease_id: "req_1" })).toMatch(/lease_id/);
    expect(parseStart({ ...valid, github: { ...valid.github, repository: "nope" } })).toBe(
      "github.repository must be owner/name",
    );
    expect(parseStart({ ...valid, accept: [] })).toMatch(/accept/);
    expect(parseStart({ ...valid, request_id: "x" })).toBe("request_id isn't a field");
    expect(parseStart({ ...valid, shape: { ...valid.shape, gpu: 1 } })).toBe("shape.gpu isn't a field");
    expect(parseStart(null)).toBe("Body must be a JSON object");
  });
});

describe("cancelReason", () => {
  it("takes an unknown reason as not_needed", () => {
    expect(cancelReason("job_taken")).toBe("job_taken");
    expect(cancelReason("bogus")).toBe("not_needed");
    expect(cancelReason(null)).toBe("not_needed");
  });
});

describe("fingerprint", () => {
  it("ignores key order", async () => {
    expect(await fingerprint({ a: 1, b: [{ c: 2, d: 3 }] })).toBe(
      await fingerprint({ b: [{ d: 3, c: 2 }], a: 1 }),
    );
    expect(await fingerprint({ a: 1 })).not.toBe(await fingerprint({ a: 2 }));
  });
});

describe("usageBody", () => {
  const run: RunnerRecord = {
    lease_id: L1,
    customer: "cus-1",
    rates: [{ item: "machine", rate: "mock-2vcpu-linux", allocated: "1" }],
    provider_ref: "ctr_1",
    repository: "acme/api",
    max_runtime_seconds: 3600,
    status: "running",
    accepted_at: 0,
    started_at: Date.parse("2026-12-11T07:30:41Z"),
    ended_at: null,
    end_reason: null,
  };

  it("is accruing while the runner runs, one open line", () => {
    const now = Date.parse("2026-12-11T07:32:00Z");
    expect(usageBody(run, 79, now)).toEqual({
      lease_id: L1,
      customer: "cus-1",
      status: "accruing",
      as_of: "2026-12-11T07:32:00.000Z",
      lines: [
        {
          item: "machine",
          rate: "mock-2vcpu-linux",
          quantity: "79",
          unit: "machine_second",
          start: "2026-12-11T07:30:41.000Z",
          end: null,
        },
      ],
    });
  });

  it("is final once it ended", () => {
    const ended = { ...run, status: "ended" as const, ended_at: Date.parse("2026-12-11T07:37:05Z") };
    expect(usageBody(ended, 384, Date.now())).toMatchObject({
      status: "final",
      as_of: "2026-12-11T07:37:05.000Z",
      lines: [{ quantity: "384", end: "2026-12-11T07:37:05.000Z" }],
    });
  });

  it("has no lines when nothing started", () => {
    const never = { ...run, status: "cancelled" as const, started_at: null, ended_at: 5 };
    expect(usageBody(never, 0, Date.now())).toMatchObject({ status: "final", lines: [] });
  });
});
