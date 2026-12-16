// A mock runner provider for the RelayRunner Provider API v1. RelayRunner calls the /v1 endpoints
// with a bearer API key; each accepted lease runs GitHub's runner in a Cloudflare Container. See
// README.md.
import {
  acceptedMachineRates,
  BEHAVIORS,
  cancelReason,
  discoveryBody,
  errorResponse,
  fingerprint,
  isBehavior,
  parseStart,
  runnerBody,
  SLOW_MS,
  usageBody,
} from "./api.ts";
import type { Env } from "./env.ts";
import { pickRate, priceFile } from "./rates.ts";

export { Fleet } from "./fleet.ts";
export { Runner } from "./runner.ts";

const DEFAULT_CAPACITY = 5;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;

    if (method === "GET" && path === "/.well-known/runner-prices.json")
      return Response.json(priceFile(), { headers: { "cache-control": "public, max-age=300" } });
    if (method === "GET" && path === "/")
      return Response.json({
        name: "RelayRunner mock provider",
        api: "RelayRunner Provider API v1",
        base: "/v1",
        prices: "/.well-known/runner-prices.json",
      });

    if (!(await authorized(request, env)))
      return errorResponse(401, "unauthenticated", "Missing or unknown API key", {}, {
        "www-authenticate": "Bearer",
      });

    if (path === "/v1/discovery" && method === "GET") return Response.json(discoveryBody());
    if (path === "/v1/runners" && method === "POST") return start(request, env);

    const m = path.match(/^\/v1\/runners\/([^/]+)(\/usage)?$/);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const runner = env.RUNNER.getByName(id);
      if (m[2]) {
        if (method !== "GET") return notAllowed();
        const u = await runner.usage();
        return u ? Response.json(usageBody(u.run, u.billed, u.now)) : notFound(id);
      }
      if (method === "GET") {
        const run = await runner.get();
        return run ? Response.json(runnerBody(run)) : notFound(id);
      }
      if (method === "DELETE") {
        const run = await runner.cancel(cancelReason(url.searchParams.get("reason")), { lease_id: id });
        return Response.json(runnerBody(run));
      }
      return notAllowed();
    }

    if (path === "/mock/behavior") return behavior(request, env);
    return errorResponse(404, "not_found", "No such endpoint");
  },
} satisfies ExportedHandler<Env>;

async function start(request: Request, env: Env): Promise<Response> {
  const body = await request.json().catch(() => null);
  const req = parseStart(body);
  if (typeof req === "string") return errorResponse(400, "invalid_request", req);
  const key = request.headers.get("idempotency-key");
  if (key !== req.lease_id)
    return errorResponse(400, "invalid_request", "Idempotency-Key must equal lease_id");

  const runner = env.RUNNER.getByName(req.lease_id);
  const print = await fingerprint(body);
  // A repeat gets the first answer and starts nothing new; a cancelled lease never starts.
  const existing = await runner.get();
  if (existing?.tombstone)
    return errorResponse(409, "conflict", "This lease was cancelled", { detail_code: "lease_cancelled" });
  if (existing && existing.fingerprint !== print)
    return errorResponse(409, "conflict", "This lease was started with another body", {
      detail_code: "key_reused",
    });
  if (existing) return Response.json(runnerBody(existing), { status: 202 });

  if (req.expires_at && Date.parse(req.expires_at) <= Date.now())
    return errorResponse(422, "unsupported", "expires_at has passed", { detail_code: "expired" });
  const rate = pickRate(req.shape, acceptedMachineRates(req));
  if (!rate)
    return errorResponse(
      422,
      "unsupported",
      "Only linux/x64 up to 4 vCPUs and 12 GiB is offered, at the rates accepted",
      { detail_code: "size_unavailable" },
    );

  const capacity = Number(env.CAPACITY) || DEFAULT_CAPACITY;
  const holdMs = (req.max_runtime_seconds + 600) * 1000;
  const admission = await env.FLEET.getByName("fleet").admit(req.lease_id, holdMs, capacity);
  if (!admission.ok && "full" in admission)
    return errorResponse(
      503,
      "unavailable",
      `All ${capacity} runners are busy`,
      { detail_code: "capacity", retry_after_seconds: 30 },
      { "retry-after": "30" },
    );
  if (!admission.ok && admission.behavior !== "slow") {
    const [status, code, detail, message, outcome] = BEHAVIORS[admission.behavior]!;
    return errorResponse(status, code, message, { outcome, ...(detail && { detail_code: detail }) });
  }
  if (!admission.ok) await new Promise((r) => setTimeout(r, SLOW_MS));

  const run = await runner.start(req, rate, print);
  return Response.json(runnerBody(run), { status: 202 });
}

// GET shows the test switch; PUT {behavior, times?} sets it; DELETE resets it to accept.
async function behavior(request: Request, env: Env): Promise<Response> {
  const fleet = env.FLEET.getByName("fleet");
  if (request.method === "GET")
    return Response.json({ ...(await fleet.getSwitch()), in_use: await fleet.inUse() });
  if (request.method === "DELETE") return Response.json(await fleet.setSwitch({ behavior: "accept" }));
  if (request.method !== "PUT") return notAllowed();
  const body = (await request.json().catch(() => null)) as { behavior?: unknown; times?: unknown };
  if (!isBehavior(body?.behavior))
    return errorResponse(400, "invalid_request", `behavior must be one of ${Object.keys(BEHAVIORS).join(", ")}`);
  const times = body.times;
  if (times !== undefined && !(Number.isInteger(times) && (times as number) > 0))
    return errorResponse(400, "invalid_request", "times must be a positive whole number");
  return Response.json(
    await fleet.setSwitch({ behavior: body.behavior, remaining: times as number | undefined }),
  );
}

// Compares the bearer token with every configured key in constant time.
async function authorized(request: Request, env: Env) {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const keys = (env.API_KEYS ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  if (!token || keys.length === 0) return false;
  const digest = async (s: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const got = await digest(token);
  let ok = false;
  for (const key of keys) if (crypto.subtle.timingSafeEqual(got, await digest(key))) ok = true;
  return ok;
}

const notFound = (id: string) => errorResponse(404, "not_found", `No lease ${id}`);
const notAllowed = () => errorResponse(405, "invalid_request", "Method not allowed");
