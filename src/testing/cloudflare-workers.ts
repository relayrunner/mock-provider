// Stands in for the `cloudflare:workers` module when tests run on Node.
export class DurableObject<Env = unknown> {
  constructor(
    protected ctx: DurableObjectState,
    protected env: Env,
  ) {}
}
