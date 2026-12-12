// The mock's sizes and prices, and the billing math. Kept free of Worker APIs so it can be tested
// on its own.

/** A Cloudflare Containers instance type this mock runs jobs on. */
export type Instance = "standard-3" | "standard-4";

export interface Rate {
  /** The rate id, as named in the price file and the 202. */
  rate: string;
  instance: Instance;
  os: "linux";
  arch: "x64";
  cpus: number;
  memory_gb: number;
  /** List price of one minute, as a decimal string so it isn't rounded. */
  usd_per_minute: string;
}

// Cheapest first. Prices are about what Cloudflare charges for the instance while it runs
// ($0.00002 per vCPU-second and $0.0000025 per GiB-second), so the mock neither loses nor makes
// money on a job.
export const RATES: Rate[] = [
  {
    rate: "mock-2vcpu-linux",
    instance: "standard-3",
    os: "linux",
    arch: "x64",
    cpus: 2,
    memory_gb: 8,
    usd_per_minute: "0.0036",
  },
  {
    rate: "mock-4vcpu-linux",
    instance: "standard-4",
    os: "linux",
    arch: "x64",
    cpus: 4,
    memory_gb: 12,
    usd_per_minute: "0.0066",
  },
];

/** Every runner bills at least this many seconds, once it has started. */
export const MINIMUM_SECONDS = 60;
/** Billed seconds round up to a multiple of this. */
export const INCREMENT_SECONDS = 1;

export interface Shape {
  os: string;
  arch: string;
  cpus?: number;
  memory_gb?: number;
}

/** The cheapest rate that fits the shape, or undefined when none does. */
export function pickRate(shape: Shape): Rate | undefined {
  return RATES.find(
    (r) =>
      r.os === shape.os &&
      r.arch === shape.arch &&
      r.cpus >= (shape.cpus ?? 0) &&
      r.memory_gb >= (shape.memory_gb ?? 0),
  );
}

export const rateById = (id: string) => RATES.find((r) => r.rate === id);

/**
 * The seconds a runner bills: its time from container start to end, capped at its max runtime,
 * then the minimum and increment, never past the max runtime. Zero when it never started, or when RelayRunner cancelled it
 * because it never came online.
 */
export function billedSeconds(run: {
  startedAt: number | null;
  endedAt: number | null;
  now: number;
  maxRuntimeSeconds: number;
  zero: boolean;
}): number {
  if (run.zero || run.startedAt === null) return 0;
  const end = run.endedAt ?? run.now;
  const raw = Math.max(0, Math.ceil((end - run.startedAt) / 1000));
  const capped = Math.min(raw, run.maxRuntimeSeconds);
  const stepped = Math.ceil(capped / INCREMENT_SECONDS) * INCREMENT_SECONDS;
  // The max runtime is a hard cap, so it wins over the minimum.
  return Math.min(Math.max(stepped, MINIMUM_SECONDS), run.maxRuntimeSeconds);
}

/**
 * /.well-known/runner-prices.json, in version 2 of the format: version 1 plus each rate's minimum and
 * increment. The sizes stay out of it until RelayRunner reads them from the file.
 */
export function priceFile() {
  return {
    $schema: "https://relayrunner.dev/schemas/runner-prices.json",
    version: 2,
    prices: RATES.map((r) => ({
      rate: r.rate,
      per: "runner",
      usd_per_minute: r.usd_per_minute,
      minimum_seconds: MINIMUM_SECONDS,
      increment_seconds: INCREMENT_SECONDS,
    })),
  };
}
