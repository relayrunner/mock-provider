import { describe, expect, it } from "vitest";
import { parseStart, usageBody, type RunnerRecord } from "./api.ts";

const valid = {
  request_id: "req_1",
  customer: "cus_1",
  os: "linux",
  arch: "x64",
  cpus: 2,
  memory_gb: 8,
  repository: "acme/api",
  workflow_run_id: 1,
  run_attempt: 1,
  jit_config: "eyJ...",
  expires_at: "2026-12-11T07:40:00Z",
  max_runtime_seconds: 3600,
};

describe("parseStart", () => {
  it("accepts a v0.2 request, workflow_job_id optional", () => {
    expect(parseStart(valid)).toMatchObject({ request_id: "req_1", max_runtime_seconds: 3600 });
  });
  it("defaults and caps max runtime at 6 hours", () => {
    const { max_runtime_seconds: _, ...rest } = valid;
    expect(parseStart(rest)).toMatchObject({ max_runtime_seconds: 21600 });
    expect(parseStart({ ...valid, max_runtime_seconds: 99999 })).toMatchObject({
      max_runtime_seconds: 21600,
    });
  });
  it("says what's missing or wrong", () => {
    expect(parseStart({ ...valid, jit_config: "" })).toBe("jit_config is required");
    expect(parseStart({ ...valid, customer: undefined })).toBe("customer is required");
    expect(parseStart({ ...valid, cpus: 1.5 })).toBe("cpus must be a whole number");
    expect(parseStart({ ...valid, repository: "nope" })).toBe("repository must be owner/name");
    expect(parseStart(null)).toBe("Body must be a JSON object");
  });
});

describe("usageBody", () => {
  const run: RunnerRecord = {
    request_id: "req_1",
    customer: "cus_1",
    rate: "mock-2vcpu-linux",
    runner_id: "ctr_1",
    repository: "acme/api",
    max_runtime_seconds: 3600,
    status: "running",
    accepted_at: 0,
    started_at: Date.parse("2026-12-11T07:30:41Z"),
    ended_at: null,
  };

  it("is accruing while the runner runs, with no lines", () => {
    const now = Date.parse("2026-12-11T07:32:00Z");
    const body = usageBody(run, 79, now);
    expect(body).toEqual({
      request_id: "req_1",
      customer: "cus_1",
      status: "accruing",
      rate: "mock-2vcpu-linux",
      billed_seconds: 79,
      start: "2026-12-11T07:30:41.000Z",
      end: null,
      as_of: "2026-12-11T07:32:00.000Z",
    });
  });

  it("is final once it ended", () => {
    const ended = { ...run, status: "ended" as const, ended_at: Date.parse("2026-12-11T07:37:05Z") };
    expect(usageBody(ended, 384, Date.now())).toMatchObject({
      status: "final",
      end: "2026-12-11T07:37:05.000Z",
      as_of: "2026-12-11T07:37:05.000Z",
    });
  });
});
