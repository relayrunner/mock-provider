// The request and response shapes of the RelayRunner Provider API v1, and the checks on them. Kept
// free of Worker APIs so it can be tested on its own.

export type RunnerStatus = "starting" | "running" | "ended" | "cancelled" | "failed";
export const TERMINAL: RunnerStatus[] = ["ended", "cancelled", "failed"];

export type EndReason = "completed" | "max_runtime" | "cancelled" | "expired" | "error";

export type CancelReason = "not_online" | "not_needed" | "job_cancelled" | "job_taken";
export const CANCEL_REASONS: CancelReason[] = ["not_online", "not_needed", "job_cancelled", "job_taken"];

/** The reason a DELETE gave. A reason the mock doesn't know counts as not_needed, as the contract asks. */
export const cancelReason = (reason: unknown): CancelReason =>
  CANCEL_REASONS.includes(reason as CancelReason) ? (reason as CancelReason) : "not_needed";

export const SPEC_VERSION = "1.0";
export const LEASE_ID = /^lse-[0-9a-hjkmnp-tv-z]{26}$/;

/** The body of POST /v1/runners. */
export interface StartRequest {
  lease_id: string;
  customer: string;
  shape: {
    os: string;
    arch: string;
    image?: string;
    cpus?: number;
    memory_gib?: number;
    disk_gib?: number;
  };
  github: {
    repository: string;
    workflow_run_id?: number;
    run_attempt?: number;
    workflow_job_id?: number;
    runner_name?: string;
    jit_config: string;
  };
  accept: { item: string; rates: string[] }[];
  expires_at?: string;
  max_runtime_seconds: number;
}

/** A rate the provider serves a lease at: allocated units per second of it. */
export interface RateLine {
  item: "machine";
  rate: string;
  allocated: string;
}

/** What a runner's Durable Object keeps about it. */
export interface RunnerRecord {
  lease_id: string;
  customer: string;
  // The start body's fingerprint, so a repeat with another body is a conflict. Unset on a tombstone.
  fingerprint?: string;
  rates: RateLine[];
  provider_ref: string;
  repository?: string;
  workflow_run_id?: number;
  run_attempt?: number;
  workflow_job_id?: number;
  runner_name?: string;
  max_runtime_seconds: number;
  status: RunnerStatus;
  accepted_at: number | null;
  started_at: number | null;
  ended_at: number | null;
  end_reason: EndReason | null;
  cancel_reason?: CancelReason;
  // A DELETE for a lease the mock never saw: remembered, so a late POST is refused.
  tombstone?: true;
  error?: { code: string; message: string };
}

// The longest runtime the mock accepts, and the default when a request leaves it out.
export const MAX_RUNTIME_SECONDS = 6 * 60 * 60;
/** How long after a lease ends its usage is final: the mock knows at once. */
export const USAGE_FINAL_WITHIN_SECONDS = 60;

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isOptionalInt = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) >= 0);

function unknownField(value: Record<string, unknown>, allowed: string[], where: string) {
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  return extra ? `${where}${extra} isn't a field` : null;
}

/** The start request, or a message saying what's wrong with it. Unknown fields are refused. */
export function parseStart(body: unknown): StartRequest | string {
  if (!isObject(body)) return "Body must be a JSON object";
  const extra = unknownField(
    body,
    ["lease_id", "customer", "shape", "github", "accept", "expires_at", "max_runtime_seconds"],
    "",
  );
  if (extra) return extra;
  if (!isString(body.lease_id) || !LEASE_ID.test(body.lease_id))
    return "lease_id must be lse- and a lowercase ULID";
  if (!isString(body.customer)) return "customer is required";

  const shape = body.shape;
  if (!isObject(shape)) return "shape is required";
  const shapeExtra = unknownField(shape, ["os", "arch", "image", "cpus", "memory_gib", "disk_gib"], "shape.");
  if (shapeExtra) return shapeExtra;
  if (!isString(shape.os) || !isString(shape.arch)) return "shape.os and shape.arch are required";
  if (shape.image !== undefined && !isString(shape.image)) return "shape.image must be a string";
  for (const key of ["cpus", "memory_gib", "disk_gib"])
    if (shape[key] !== undefined && !(typeof shape[key] === "number" && (shape[key] as number) >= 0))
      return `shape.${key} must be a number`;

  const github = body.github;
  if (!isObject(github)) return "github is required";
  const githubExtra = unknownField(
    github,
    ["repository", "workflow_run_id", "run_attempt", "workflow_job_id", "runner_name", "jit_config"],
    "github.",
  );
  if (githubExtra) return githubExtra;
  if (!isString(github.repository) || !/^[\w.-]+\/[\w.-]+$/.test(github.repository))
    return "github.repository must be owner/name";
  if (!isString(github.jit_config)) return "github.jit_config is required";
  for (const key of ["workflow_run_id", "run_attempt", "workflow_job_id"])
    if (!isOptionalInt(github[key])) return `github.${key} must be a whole number`;
  if (github.runner_name !== undefined && !isString(github.runner_name))
    return "github.runner_name must be a string";

  const accept = body.accept;
  if (
    !Array.isArray(accept) ||
    accept.length === 0 ||
    !accept.every(
      (a) =>
        isObject(a) &&
        isString(a.item) &&
        Array.isArray(a.rates) &&
        a.rates.length > 0 &&
        a.rates.every(isString),
    )
  )
    return "accept must list items, each with the rates it may be served at";

  if (body.expires_at !== undefined && Number.isNaN(Date.parse(String(body.expires_at))))
    return "expires_at must be an RFC 3339 time";
  const max = body.max_runtime_seconds ?? MAX_RUNTIME_SECONDS;
  if (!Number.isInteger(max) || (max as number) <= 0) return "max_runtime_seconds must be positive";
  return {
    ...(body as unknown as StartRequest),
    max_runtime_seconds: Math.min(max as number, MAX_RUNTIME_SECONDS),
  };
}

/** The machine rates a start accepts. */
export const acceptedMachineRates = (req: StartRequest) =>
  req.accept.filter((a) => a.item === "machine").flatMap((a) => a.rates);

/** A body's fingerprint: its JSON with keys sorted, so a repeat matches whatever the key order. */
export async function fingerprint(body: unknown) {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : isObject(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]))
        : v;
  const bytes = new TextEncoder().encode(JSON.stringify(sorted(body)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The body of the 202, GET and DELETE answers. */
export function runnerBody(r: RunnerRecord) {
  return {
    lease_id: r.lease_id,
    customer: r.customer,
    status: r.status,
    rates: r.rates,
    provider_ref: r.provider_ref,
    accepted_at: iso(r.accepted_at),
    started_at: iso(r.started_at),
    ended_at: iso(r.ended_at),
    end_reason: r.end_reason,
    error: r.error ?? null,
  };
}

/** The body of GET /v1/runners/{lease_id}/usage. `billed` is machine-seconds. */
export function usageBody(r: RunnerRecord, billed: number, now: number) {
  const final = TERMINAL.includes(r.status);
  const line = r.rates[0];
  return {
    lease_id: r.lease_id,
    customer: r.customer,
    status: final ? "final" : "accruing",
    as_of: iso(final ? (r.ended_at ?? now) : now),
    // No line for a lease that never started; a true zero is "0".
    lines:
      r.started_at === null || !line
        ? []
        : [
            {
              item: line.item,
              rate: line.rate,
              quantity: String(billed),
              unit: "machine_second",
              start: iso(r.started_at),
              end: iso(final ? (r.ended_at ?? r.started_at) : null),
            },
          ],
  };
}

/** GET /v1/discovery. */
export const discoveryBody = () => ({
  spec_version: SPEC_VERSION,
  provider: { id: "mock", name: "RelayRunner mock provider" },
  limits: {
    usage_final_within_seconds: USAGE_FINAL_WITHIN_SECONDS,
    max_runtime_seconds: MAX_RUNTIME_SECONDS,
  },
});

export type ErrorCode =
  | "invalid_request"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "unsupported"
  | "quota_exceeded"
  | "rate_limited"
  | "unavailable"
  | "timeout"
  | "provider_error";

/** The contract's error body: outcome failed means nothing started and nothing is billed. */
export function errorResponse(
  status: number,
  code: ErrorCode,
  message: string,
  more: { outcome?: "failed" | "unknown"; detail_code?: string; retry_after_seconds?: number } = {},
  headers?: HeadersInit,
) {
  const { outcome = "failed", ...rest } = more;
  return Response.json({ error: { code, message, outcome, ...rest } }, { status, headers });
}

/**
 * The behaviors the test switch can force on POST /v1/runners, for fallthrough tests. `accept` is
 * the normal path; the others answer with the status, code and detail code RelayRunner must route
 * around.
 */
export const BEHAVIORS = {
  accept: null,
  full: [503, "unavailable", "capacity", "All runners are busy", "failed"],
  unavailable: [503, "unavailable", null, "Temporarily unavailable", "failed"],
  rate_limited: [429, "rate_limited", null, "Too many requests", "failed"],
  size_unavailable: [422, "unsupported", "size_unavailable", "No size fits this request", "failed"],
  quota_exceeded: [402, "quota_exceeded", "customer_quota", "This customer is over its quota", "failed"],
  payment_required: [402, "quota_exceeded", "partner_limit", "The partner account is over its limit", "failed"],
  error: [500, "provider_error", null, "Forced failure", "unknown"],
  timeout: [504, "timeout", null, "Forced timeout", "unknown"],
  slow: null,
} as const satisfies Record<
  string,
  readonly [number, ErrorCode, string | null, string, "failed" | "unknown"] | null
>;
export type Behavior = keyof typeof BEHAVIORS;
export const isBehavior = (v: unknown): v is Behavior =>
  typeof v === "string" && Object.hasOwn(BEHAVIORS, v);

/** How long `slow` holds the answer: past RelayRunner's 10-second limit. */
export const SLOW_MS = 12_000;
