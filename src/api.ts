// The request and response shapes of the Provider API (guide v0.2), and the checks on them. Kept
// free of Worker APIs so it can be tested on its own.

export type RunnerStatus = "starting" | "running" | "ended" | "cancelled" | "failed";
export const TERMINAL: RunnerStatus[] = ["ended", "cancelled", "failed"];

export type CancelReason = "not_online" | "not_needed" | "job_cancelled" | "job_taken";
export const CANCEL_REASONS: CancelReason[] = ["not_online", "not_needed", "job_cancelled", "job_taken"];

/** The reason a DELETE gave. A reason the mock doesn't know is a plain cancel, as the guide asks. */
export const cancelReason = (reason: unknown): CancelReason =>
  CANCEL_REASONS.includes(reason as CancelReason) ? (reason as CancelReason) : "job_cancelled";

/** The body of POST /runners. */
export interface StartRequest {
  request_id: string;
  customer: string;
  os: string;
  arch: string;
  cpus?: number;
  memory_gb?: number;
  repository: string;
  workflow_run_id?: number;
  run_attempt?: number;
  workflow_job_id?: number;
  jit_config: string;
  expires_at?: string;
  max_runtime_seconds: number;
}

/** What a runner's Durable Object keeps about it. */
export interface RunnerRecord {
  request_id: string;
  customer: string;
  rate: string;
  runner_id: string;
  repository: string;
  workflow_run_id?: number;
  run_attempt?: number;
  workflow_job_id?: number;
  max_runtime_seconds: number;
  status: RunnerStatus;
  accepted_at: number;
  started_at: number | null;
  ended_at: number | null;
  cancel_reason?: CancelReason;
  error?: { code: string; message: string };
}

// The longest runtime the mock accepts, and the default when a request leaves it out.
export const MAX_RUNTIME_SECONDS = 6 * 60 * 60;

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isOptionalInt = (v: unknown) =>
  v === undefined || v === null || (Number.isInteger(v) && (v as number) >= 0);

/** The start request, or a message saying what's wrong with it. */
export function parseStart(body: unknown): StartRequest | string {
  if (!body || typeof body !== "object") return "Body must be a JSON object";
  const b = body as Record<string, unknown>;
  for (const key of ["request_id", "customer", "os", "arch", "repository", "jit_config"])
    if (!isString(b[key])) return `${key} is required`;
  for (const key of ["cpus", "workflow_run_id", "run_attempt", "workflow_job_id"])
    if (!isOptionalInt(b[key])) return `${key} must be a whole number`;
  if (b.memory_gb !== undefined && !(typeof b.memory_gb === "number" && b.memory_gb >= 0))
    return "memory_gb must be a number";
  if (b.expires_at !== undefined && Number.isNaN(Date.parse(String(b.expires_at))))
    return "expires_at must be an ISO 8601 time";
  const max = b.max_runtime_seconds ?? MAX_RUNTIME_SECONDS;
  if (!Number.isInteger(max) || (max as number) <= 0) return "max_runtime_seconds must be positive";
  if (!/^[\w.-]+\/[\w.-]+$/.test(b.repository as string)) return "repository must be owner/name";
  return {
    ...(b as unknown as StartRequest),
    max_runtime_seconds: Math.min(max as number, MAX_RUNTIME_SECONDS),
  };
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The body of the 202, GET and DELETE answers. */
export function runnerBody(r: RunnerRecord) {
  return {
    request_id: r.request_id,
    status: r.status,
    rate: r.rate,
    runner_id: r.runner_id,
    started_at: iso(r.started_at),
    ended_at: iso(r.ended_at),
    ...(r.error ? { error: r.error } : {}),
  };
}

/** The body of GET /runners/{id}/usage. */
export function usageBody(r: RunnerRecord, billed: number, now: number) {
  const final = TERMINAL.includes(r.status);
  return {
    request_id: r.request_id,
    customer: r.customer,
    status: final ? "final" : "accruing",
    rate: r.rate,
    billed_seconds: billed,
    start: iso(r.started_at),
    end: iso(final ? (r.ended_at ?? r.started_at) : null),
    as_of: iso(final ? (r.ended_at ?? now) : now),
  };
}

export function errorResponse(status: number, code: string, message: string, headers?: HeadersInit) {
  return Response.json({ error: { code, message } }, { status, headers });
}

/**
 * The behaviors the test switch can force on POST /runners, for fallthrough tests. `accept` is the
 * normal path; the others answer with the status and code RelayRunner must route around.
 */
export const BEHAVIORS = {
  accept: null,
  full: [429, "capacity", "All runners are busy"],
  unavailable: [503, "unavailable", "Temporarily unavailable"],
  size_unavailable: [422, "size_unavailable", "No size fits this request"],
  quota_exceeded: [422, "quota_exceeded", "This customer is over its quota"],
  payment_required: [402, "payment_required", "The partner account is over its limit"],
  error: [500, "internal", "Forced failure"],
  slow: null,
} as const satisfies Record<string, readonly [number, string, string] | null>;
export type Behavior = keyof typeof BEHAVIORS;
export const isBehavior = (v: unknown): v is Behavior =>
  typeof v === "string" && Object.hasOwn(BEHAVIORS, v);

/** How long `slow` holds the answer: past RelayRunner's 10-second limit. */
export const SLOW_MS = 12_000;
