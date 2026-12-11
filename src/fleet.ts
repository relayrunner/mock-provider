import { DurableObject } from "cloudflare:workers";
import type { Behavior } from "./api.ts";
import type { Env } from "./env.ts";

export type Admission = { ok: true } | { ok: false; behavior: Behavior } | { ok: false; full: true };

interface Switch {
  behavior: Behavior;
  // How many more start requests it applies to; unset means until it's reset.
  remaining?: number;
}

// One for the whole Worker. Counts runners that hold a slot, so a start past the cap answers 429,
// and holds the test switch that forces a refusal on the next start requests.
export class Fleet extends DurableObject<Env> {
  /**
   * Admits a start request: the test switch first, then a free slot. A request already admitted
   * (a retry) is admitted again without taking another slot or using up the switch.
   */
  async admit(requestId: string, holdMs: number, capacity: number): Promise<Admission> {
    const now = Date.now();
    const slots = await this.slots(now);
    if (slots.has(requestId)) return { ok: true };
    const sw = await this.ctx.storage.get<Switch>("switch");
    if (sw && sw.behavior !== "accept") {
      if (sw.remaining !== undefined) {
        if (sw.remaining <= 1) await this.ctx.storage.delete("switch");
        else await this.ctx.storage.put("switch", { ...sw, remaining: sw.remaining - 1 });
      }
      if (sw.behavior !== "slow") return { ok: false, behavior: sw.behavior };
    }
    if (slots.size >= capacity) return { ok: false, full: true };
    slots.set(requestId, now + holdMs);
    await this.ctx.storage.put("slots", Object.fromEntries(slots));
    return sw?.behavior === "slow" ? { ok: false, behavior: "slow" } : { ok: true };
  }

  /** Frees a runner's slot once it has ended. */
  async release(requestId: string) {
    const slots = await this.slots(Date.now());
    slots.delete(requestId);
    await this.ctx.storage.put("slots", Object.fromEntries(slots));
  }

  async getSwitch(): Promise<Switch> {
    return (await this.ctx.storage.get<Switch>("switch")) ?? { behavior: "accept" };
  }

  async setSwitch(sw: Switch) {
    if (sw.behavior === "accept") await this.ctx.storage.delete("switch");
    else await this.ctx.storage.put("switch", sw);
    return this.getSwitch();
  }

  async inUse() {
    return [...(await this.slots(Date.now())).keys()];
  }

  // Slots held, without any past their hold time (a runner that never reported its end).
  private async slots(now: number) {
    const stored = (await this.ctx.storage.get<Record<string, number>>("slots")) ?? {};
    return new Map(Object.entries(stored).filter(([, until]) => until > now));
  }
}
