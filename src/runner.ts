import { DurableObject } from "cloudflare:workers";
import {
  TERMINAL,
  type CancelReason,
  type RunnerRecord,
  type StartRequest,
} from "./api.ts";
import type { Env } from "./env.ts";
import { billedSeconds, type Rate } from "./rates.ts";

// How often an alarm checks whether the container is still running.
const WATCH_MS = 30_000;
// Records are kept this long after a runner ends, for usage reads and support.
const KEEP_MS = 30 * 24 * 60 * 60_000;

// One per request_id. Starts one container from GitHub's runner image (container/Dockerfile)
// with the request's JIT config, watches it, and keeps the record status and usage are read from.
// The runner takes one job and exits, which stops the container.
export class Runner extends DurableObject<Env> {
  /** The record, or undefined for a request_id this object never accepted. */
  async get(): Promise<RunnerRecord | undefined> {
    return this.ctx.storage.get<RunnerRecord>("run");
  }

  /** Accepts the request and starts its container. A repeat returns the first record. */
  async start(req: StartRequest, rate: Rate): Promise<RunnerRecord> {
    const existing = await this.get();
    if (existing) return existing;
    const now = Date.now();
    const run: RunnerRecord = {
      request_id: req.request_id,
      customer: req.customer,
      rate: rate.rate,
      runner_id: `ctr_${this.ctx.id.toString().slice(0, 16)}`,
      repository: req.repository,
      workflow_run_id: req.workflow_run_id,
      run_attempt: req.run_attempt,
      workflow_job_id: req.workflow_job_id,
      max_runtime_seconds: req.max_runtime_seconds,
      status: "starting",
      accepted_at: now,
      started_at: null,
      ended_at: null,
    };
    const container = this.ctx.container;
    try {
      if (!container) throw new Error("no container is configured");
      container.start({
        image: container.images.runner!,
        instance: rate.instance,
        enableInternet: true,
        env: { RUNNER_JIT_CONFIG: req.jit_config },
        labels: { request_id: req.request_id.slice(0, 64), customer: req.customer.slice(0, 64) },
      });
      run.started_at = Date.now();
      run.status = container.running ? "running" : "starting";
      // Keeps the container up while this object sleeps between checks.
      await container.setInactivityTimeout(req.max_runtime_seconds * 1000 + 60_000);
      this.ctx.waitUntil(
        container.monitor().then(
          () => this.finish("exited"),
          (error) => this.finish(`stopped: ${String(error)}`),
        ),
      );
    } catch (error) {
      run.status = "failed";
      run.ended_at = Date.now();
      run.error = { code: "start_failed", message: String(error) };
    }
    await this.ctx.storage.put("run", run);
    log("runner.start", run);
    if (run.status === "failed") await this.release(run);
    else await this.ctx.storage.setAlarm(Date.now() + 5_000);
    return run;
  }

  /** Stops the container, or reports the runner as it ended. A repeat gets the same answer. */
  async cancel(reason: CancelReason): Promise<RunnerRecord | undefined> {
    const run = await this.get();
    if (!run || TERMINAL.includes(run.status)) return run;
    // Recorded before the container stops, so its exit doesn't also end it as `ended`.
    const ended: RunnerRecord = { ...run, status: "cancelled", ended_at: Date.now(), cancel_reason: reason };
    await this.end(ended);
    await this.ctx.container?.destroy().catch(() => undefined);
    return ended;
  }

  /** Billed seconds so far, or final once the runner has ended. */
  async usage(): Promise<{ run: RunnerRecord; billed: number; now: number } | undefined> {
    const run = await this.get();
    if (!run) return undefined;
    const now = Date.now();
    const billed = billedSeconds({
      startedAt: run.started_at,
      endedAt: run.ended_at,
      now,
      maxRuntimeSeconds: run.max_runtime_seconds,
      // Not paid when it failed on our side or never came online in GitHub.
      zero: run.status === "failed" || run.cancel_reason === "not_online",
    });
    return { run, billed, now };
  }

  async alarm() {
    const run = await this.get();
    if (!run) return;
    if (TERMINAL.includes(run.status)) {
      // Kept long enough for usage reads, then forgotten.
      if (Date.now() >= (run.ended_at ?? 0) + KEEP_MS) await this.ctx.storage.deleteAll();
      return;
    }
    const container = this.ctx.container;
    const running = container?.running ?? false;
    const overdue =
      run.started_at !== null && Date.now() > run.started_at + run.max_runtime_seconds * 1000;
    if (!running) return this.finish("exited");
    if (overdue) {
      await this.finish("max_runtime");
      await container?.destroy(new Error("max_runtime_seconds reached")).catch(() => undefined);
      return;
    }
    if (run.status === "starting") await this.ctx.storage.put("run", { ...run, status: "running" });
    await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
  }

  // The container stopped on its own (the runner exited) or at max runtime.
  private async finish(how: string) {
    const run = await this.get();
    if (!run || TERMINAL.includes(run.status)) return;
    const now = Date.now();
    const cap = run.started_at === null ? now : run.started_at + run.max_runtime_seconds * 1000;
    await this.end({ ...run, status: "ended", ended_at: Math.min(now, cap) }, how);
  }

  private async end(run: RunnerRecord, how?: string) {
    await this.ctx.storage.put("run", run);
    await this.ctx.storage.setAlarm((run.ended_at ?? Date.now()) + KEEP_MS);
    log("runner.end", run, { how });
    await this.release(run);
  }

  private async release(run: RunnerRecord) {
    await this.env.FLEET.getByName("fleet").release(run.request_id).catch(() => undefined);
  }
}

// One JSON line per step, for Workers Logs. Never the JIT config.
function log(event: string, run: RunnerRecord, extra: Record<string, unknown> = {}) {
  const { request_id, customer, rate, runner_id, repository, workflow_job_id, status } = run;
  console.log(
    JSON.stringify({
      event,
      request_id,
      customer,
      rate,
      runner_id,
      repository,
      workflow_job_id,
      status,
      cancel_reason: run.cancel_reason,
      error: run.error,
      ...extra,
    }),
  );
}
