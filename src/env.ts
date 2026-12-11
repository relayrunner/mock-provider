import type { Fleet } from "./fleet.ts";
import type { Runner } from "./runner.ts";

export interface Env {
  RUNNER: DurableObjectNamespace<Runner>;
  FLEET: DurableObjectNamespace<Fleet>;
  /** API keys RelayRunner may call with, comma-separated so a key can be rotated. A secret. */
  API_KEYS: string;
  /** How many runners may run at once. Past it, POST /runners answers 429. */
  CAPACITY?: string;
}
