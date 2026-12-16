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

// One per lease_id. Starts one container from GitHub's runner image (container/Dockerfile)
// with the request's JIT config, watches it, and keeps the record status and usage are read from.
// The runner takes one job and exits, which stops the container.
export class Runner extends DurableObject<Env> {
  /** The record, or undefined for a lease_id this object never saw. */
  async get(): Promise<RunnerRecord | undefined> {
    return this.ctx.storage.get<RunnerRecord>("run");
  }

  /**
   * Accepts the request and boots its container from an alarm, so the 202 doesn't wait for the
   * container (which can take well over RelayRunner's 10 seconds). A repeat returns the first record.
   */
  async start(req: StartRequest, rate: Rate, fingerprint: string): Promise<RunnerRecord> {
    const existing = await this.get();
    if (existing) return existing;
    const run: RunnerRecord = {
      lease_id: req.lease_id,
      customer: req.customer,
      fingerprint,
      rates: [{ item: "machine", rate: rate.rate, allocated: "1" }],
      provider_ref: `ctr_${this.ctx.id.toString().slice(0, 16)}`,
      repository: req.github.repository,
      workflow_run_id: req.github.workflow_run_id,
      run_attempt: req.github.run_attempt,
      workflow_job_id: req.github.workflow_job_id,
      runner_name: req.github.runner_name,
      max_runtime_seconds: req.max_runtime_seconds,
      status: "starting",
      accepted_at: Date.now(),
      started_at: null,
      ended_at: null,
      end_reason: null,
    };
    await this.ctx.storage.put({
      run,
      boot: { jit_config: req.github.jit_config, instance: rate.instance },
    });
    await this.ctx.storage.setAlarm(Date.now());
    log("runner.accept", run);
    return run;
  }

  // Starts the container with the JIT config, which is then forgotten.
  private async boot(run: RunnerRecord, boot: { jit_config: string; instance: Rate["instance"] }) {
    await this.ctx.storage.delete("boot");
    const container = this.ctx.container;
    const t0 = Date.now();
    try {
      if (!container) throw new Error("no container is configured");
      container.start({
        image: container.images.runner!,
        instance: boot.instance,
        enableInternet: true,
        env: { RUNNER_JIT_CONFIG: boot.jit_config },
        labels: { lease_id: run.lease_id.slice(0, 64), customer: run.customer.slice(0, 64) },
      });
      // Keeps the container up while this object sleeps between checks.
      await container.setInactivityTimeout(run.max_runtime_seconds * 1000 + 60_000);
      // A DELETE may have landed while the container was starting.
      const now = await this.get();
      if (!now || now.status !== "starting") {
        await container.destroy().catch(() => undefined);
        return;
      }
      const started: RunnerRecord = { ...run, status: "running", started_at: Date.now() };
      await this.ctx.storage.put("run", started);
      this.ctx.waitUntil(
        container.monitor().then(
          () => this.finish("exited"),
          (error) => this.finish(`stopped: ${String(error)}`),
        ),
      );
      log("runner.start", started, { boot_ms: Date.now() - t0 });
      await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
    } catch (error) {
      // A DELETE that landed mid-boot already ended the lease, and its destroy is likely what
      // threw: a terminal lease never changes, so leave it as cancelled.
      const now = await this.get();
      if (!now || now.status !== "starting") return;
      const failed: RunnerRecord = {
        ...run,
        status: "failed",
        ended_at: Date.now(),
        end_reason: "error",
        error: { code: "start_failed", message: String(error) },
      };
      await this.end(failed);
    }
  }

  /**
   * Stops the container, or reports the runner as it ended. A repeat gets the same answer. A lease
   * the mock never saw is remembered as cancelled (a tombstone), so a start that arrives later is
   * refused instead of running a runner nobody wants.
   */
  async cancel(reason: CancelReason, lease: { lease_id: string }): Promise<RunnerRecord> {
    const run = await this.get();
    if (!run) {
      const now = Date.now();
      const tombstone: RunnerRecord = {
        lease_id: lease.lease_id,
        customer: "",
        rates: [],
        provider_ref: `ctr_${this.ctx.id.toString().slice(0, 16)}`,
        max_runtime_seconds: 0,
        status: "cancelled",
        accepted_at: null,
        started_at: null,
        ended_at: now,
        end_reason: "cancelled",
        cancel_reason: reason,
        tombstone: true,
      };
      await this.ctx.storage.put("run", tombstone);
      await this.ctx.storage.setAlarm(now + KEEP_MS);
      log("runner.tombstone", tombstone);
      return tombstone;
    }
    if (TERMINAL.includes(run.status)) return run;
    // Recorded before the container stops, so its exit doesn't also end it as `ended`.
    const ended: RunnerRecord = {
      ...run,
      status: "cancelled",
      ended_at: Date.now(),
      end_reason: "cancelled",
      cancel_reason: reason,
    };
    await this.ctx.storage.delete("boot");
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
    const boot = await this.ctx.storage.get<{ jit_config: string; instance: Rate["instance"] }>("boot");
    if (boot && run.status === "starting") return this.boot(run, boot);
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
    await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
  }

  // The container stopped on its own (the runner exited) or at max runtime.
  private async finish(how: string) {
    const run = await this.get();
    if (!run || TERMINAL.includes(run.status)) return;
    const now = Date.now();
    const cap = run.started_at === null ? now : run.started_at + run.max_runtime_seconds * 1000;
    await this.end(
      {
        ...run,
        status: "ended",
        ended_at: Math.min(now, cap),
        end_reason: how === "max_runtime" ? "max_runtime" : "completed",
      },
      how,
    );
  }

  private async end(run: RunnerRecord, how?: string) {
    await this.ctx.storage.put("run", run);
    await this.ctx.storage.setAlarm((run.ended_at ?? Date.now()) + KEEP_MS);
    log("runner.end", run, { how });
    await this.release(run);
  }

  private async release(run: RunnerRecord) {
    await this.env.FLEET.getByName("fleet").release(run.lease_id).catch(() => undefined);
  }
}

// One JSON line per step, for Workers Logs. Never the JIT config.
function log(event: string, run: RunnerRecord, extra: Record<string, unknown> = {}) {
  const { lease_id, customer, provider_ref, repository, workflow_job_id, runner_name, status } = run;
  console.log(
    JSON.stringify({
      event,
      lease_id,
      customer,
      rate: run.rates[0]?.rate,
      provider_ref,
      repository,
      workflow_job_id,
      runner_name,
      status,
      end_reason: run.end_reason,
      cancel_reason: run.cancel_reason,
      error: run.error,
      ...extra,
    }),
  );
}
