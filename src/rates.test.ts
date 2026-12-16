import { describe, expect, it } from "vitest";
import { billedSeconds, pickRate, priceFile, RATES } from "./rates.ts";

describe("pickRate", () => {
  it("picks the cheapest size that fits", () => {
    expect(pickRate({ os: "linux", arch: "x64", cpus: 2 })?.rate).toBe("mock-2vcpu-linux");
    expect(pickRate({ os: "linux", arch: "x64", cpus: 3 })?.rate).toBe("mock-4vcpu-linux");
    expect(pickRate({ os: "linux", arch: "x64", cpus: 2, memory_gib: 10 })?.rate).toBe(
      "mock-4vcpu-linux",
    );
    expect(pickRate({ os: "linux", arch: "x64" })?.rate).toBe("mock-2vcpu-linux");
  });

  it("only picks a rate the caller accepts, and an image it stands in for", () => {
    expect(pickRate({ os: "linux", arch: "x64", cpus: 2 }, ["mock-4vcpu-linux"])?.rate).toBe(
      "mock-4vcpu-linux",
    );
    expect(pickRate({ os: "linux", arch: "x64", cpus: 2 }, [])).toBeUndefined();
    expect(pickRate({ os: "linux", arch: "x64", image: "ubuntu-24.04" })?.rate).toBe("mock-2vcpu-linux");
    expect(pickRate({ os: "linux", arch: "x64", image: "ubuntu-22.04" })).toBeUndefined();
  });

  it("refuses what it doesn't offer", () => {
    expect(pickRate({ os: "linux", arch: "x64", cpus: 8 })).toBeUndefined();
    expect(pickRate({ os: "linux", arch: "x64", cpus: 4, memory_gib: 16 })).toBeUndefined();
    expect(pickRate({ os: "linux", arch: "arm64", cpus: 2 })).toBeUndefined();
    expect(pickRate({ os: "macos", arch: "x64" })).toBeUndefined();
  });
});

describe("billedSeconds", () => {
  const base = { startedAt: 0, endedAt: 384_200, now: 999_999, maxRuntimeSeconds: 3600, zero: false };

  it("bills runtime rounded up to the second", () => {
    expect(billedSeconds(base)).toBe(385);
  });
  it("bills the minimum for a short runner", () => {
    expect(billedSeconds({ ...base, endedAt: 5_000 })).toBe(60);
  });
  it("never bills past max runtime", () => {
    expect(billedSeconds({ ...base, endedAt: 7_200_000 })).toBe(3600);
  });
  it("lets max runtime win over the minimum", () => {
    expect(billedSeconds({ ...base, endedAt: 50_000, maxRuntimeSeconds: 30 })).toBe(30);
    expect(billedSeconds({ ...base, endedAt: 5_000, maxRuntimeSeconds: 30 })).toBe(30);
  });
  it("accrues up to now while running", () => {
    expect(billedSeconds({ ...base, endedAt: null, now: 120_000 })).toBe(120);
  });
  it("bills nothing for a runner that never started or must be zero", () => {
    expect(billedSeconds({ ...base, startedAt: null })).toBe(0);
    expect(billedSeconds({ ...base, zero: true })).toBe(0);
  });
});

describe("priceFile", () => {
  it("lists every rate in version 2 rows, priced per machine-hour", () => {
    const file = priceFile();
    expect(file.version).toBe(2);
    expect(file.api).toEqual({
      spec_version: "1.0",
      usage_final_within_seconds: 60,
      max_runtime_seconds: 21600,
    });
    expect(file.prices.map((p) => p.rate)).toEqual(RATES.map((r) => r.rate));
    expect(file.prices[0]).toEqual({
      rate: "mock-2vcpu-linux",
      item: "machine",
      basis: "fixed",
      unit: "machine_hour",
      price_usd: "0.216",
      shape: { os: "linux", arch: "x64", images: ["ubuntu-latest", "ubuntu-24.04"], cpus: 2, memory_gib: 8 },
      minimum_seconds: 60,
      increment_seconds: 1,
    });
  });

  it("states the same price an hour as a minute", () => {
    for (const r of RATES) expect(Number(r.usd_per_hour)).toBeCloseTo(Number(r.usd_per_minute) * 60, 10);
  });
});
