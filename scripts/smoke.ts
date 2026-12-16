// Starts one real runner through a deployed mock provider and checks it end to end:
//   1. mints a one-job JIT runner on a repo with `gh` (needs admin on the repo),
//   2. POST /v1/runners, then a repeat with the same lease_id (must give the same answer),
//   3. waits for the runner to show online in GitHub,
//   4. waits for a job to finish (run a workflow with `runs-on: <label>`), or cancels after
//      --wait seconds with not_online,
//   5. reads usage until it's final.
//
//   MOCK_URL=https://relayrunner-mock-provider.relayrun.workers.dev MOCK_KEY=sk_... \
//     node scripts/smoke.ts --repo relayrunner/relayrunner-ci-tests [--wait 300]
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";

const args = process.argv.slice(2);
const arg = (name: string, fallback?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const base = (process.env.MOCK_URL ?? "").replace(/\/$/, "");
const key = process.env.MOCK_KEY ?? "";
const repo = arg("repo", "relayrunner/relayrunner-ci-tests")!;
const waitSeconds = Number(arg("wait", "300"));
if (!base || !key) throw new Error("Set MOCK_URL and MOCK_KEY");

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const leaseId = `lse-${Array.from({ length: 26 }, () => ALPHABET[randomInt(32)]).join("")}`;
const label = `mock-smoke-${leaseId.slice(-8)}`;
const gh = (...a: string[]) => JSON.parse(execFileSync("gh", ["api", ...a], { encoding: "utf8" }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(method === "POST" ? { "idempotency-key": leaseId } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const jit = gh(
  "-X", "POST", `repos/${repo}/actions/runners/generate-jitconfig`,
  "-f", `name=${label}`, "-F", "runner_group_id=1", "-f", `labels[]=${label}`,
) as { runner: { id: number }; encoded_jit_config: string };
console.log(`Minted runner ${jit.runner.id} with label ${label}`);

const start = {
  lease_id: leaseId,
  customer: "cus-smoke",
  shape: { os: "linux", arch: "x64", cpus: 2, memory_gib: 8 },
  github: { repository: repo, runner_name: label, jit_config: jit.encoded_jit_config },
  accept: [{ item: "machine", rates: ["mock-2vcpu-linux", "mock-4vcpu-linux"] }],
  expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
  max_runtime_seconds: 1800,
};
const t0 = Date.now();
const first = await api("POST", "/runners", start);
console.log(`POST /v1/runners -> ${first.status} in ${Date.now() - t0} ms`, first.body);
if (first.status !== 202) process.exit(1);
const again = await api("POST", "/runners", start);
if (again.status !== 202 || again.body.provider_ref !== first.body.provider_ref)
  throw new Error(`Repeat POST gave a different answer: ${JSON.stringify(again)}`);
console.log("Repeat POST -> same answer");

let online = false;
for (let i = 0; i < 36 && !online; i++) {
  await sleep(5_000);
  try {
    const r = gh(`repos/${repo}/actions/runners/${jit.runner.id}`) as { status: string; busy: boolean };
    online = r.status === "online";
    if (online) console.log(`Runner online in GitHub after ${Math.round((Date.now() - t0) / 1000)} s`);
  } catch {
    // Gone: the runner already took a job and exited.
    online = true;
    console.log("Runner already gone from GitHub (took a job)");
  }
}
if (!online) {
  console.log("Runner never came online; cancelling with not_online");
  console.log(await api("DELETE", `/runners/${leaseId}?reason=not_online`));
} else {
  console.log(`Run a job with runs-on: ${label} within ${waitSeconds} s, or it's cancelled.`);
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    const s = await api("GET", `/runners/${leaseId}`);
    if (["ended", "cancelled", "failed"].includes(String(s.body.status))) break;
    if (Date.now() > deadline) {
      console.log("No job; cancelling with job_taken");
      console.log(await api("DELETE", `/runners/${leaseId}?reason=job_taken`));
      try {
        execFileSync("gh", ["api", "-X", "DELETE", `repos/${repo}/actions/runners/${jit.runner.id}`]);
      } catch {}
      break;
    }
    await sleep(10_000);
  }
}

for (let i = 0; i < 12; i++) {
  const u = await api("GET", `/runners/${leaseId}/usage`);
  console.log("usage", u.body);
  if (u.body.status === "final") process.exit(0);
  await sleep(5_000);
}
throw new Error("Usage never became final");
