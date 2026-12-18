# RelayRunner mock provider

A small, working runner provider for the [RelayRunner Provider API v1](https://relayrunner.dev/docs/providers/provider-api). It runs each job in a [Cloudflare Container](https://developers.cloudflare.com/containers/) from GitHub's own runner image. RelayRunner uses it to test the provider path end to end, and it's public so you can read a complete implementation while you build yours.

How a lease flows: RelayRunner registers a one-job GitHub runner, then calls `POST /v1/runners` with its JIT config and the shape the job needs. The mock serves the lease at its cheapest row that fits, answers `202`, then starts one container (`container/Dockerfile`) that runs `./run.sh --jitconfig`, takes the job and exits. Usage is the container's runtime.

- **Contract:** [Provider API](https://relayrunner.dev/docs/providers/provider-api) and [Publish your prices](https://relayrunner.dev/docs/providers/publish-prices)
- **Check your own implementation:** [`@relayrunner/provider-check`](https://www.npmjs.com/package/@relayrunner/provider-check), see [Check your implementation](https://relayrunner.dev/docs/providers/provider-api#check-your-implementation). This mock passes it.

## Where things are

| File | What's in it |
| --- | --- |
| `src/index.ts` | The Worker: routing, bearer auth, the `/v1/runners` handlers, the price file, the test switch |
| `src/api.ts` | Request and response shapes, validation, error codes. No Worker APIs, so it's easy to port |
| `src/rates.ts` | Sizes, prices, picking the cheapest rate that fits, and the billing math |
| `src/runner.ts` | One Durable Object per lease: its record, the container's lifecycle, usage |
| `src/fleet.ts` | One Durable Object for capacity slots and the test switch |
| `container/Dockerfile` | The runner image |
| `src/*.test.ts` | Handler and billing tests, run on Node with fake Durable Objects and containers |

## Endpoints

Every call except the price file needs `Authorization: Bearer <key>`, where the key is one of the comma-separated keys in the `API_KEYS` secret. A missing or unknown key gets `401 unauthenticated`.

| Endpoint | What it does |
| --- | --- |
| `POST /v1/runners` | Body `{lease_id, customer, shape, github, expires_at, max_runtime_seconds}`. Accepts the lease and answers `202` right away with `{lease_id, customer, status, provider_ref, accepted_at, ...}` (no rate: RelayRunner prices the lease from the price file), then boots its container in the background. `Idempotency-Key` must equal `lease_id`. A repeat with the same body returns the first answer and starts nothing; another body gets `409 conflict/key_reused`; a lease already cancelled gets `409 conflict/lease_cancelled`. Unknown fields get `400 invalid_request`. |
| `GET /v1/runners/{lease_id}` | The 202 body, with the current `status` (`starting`, `running`, `ended`, `cancelled`, `failed`) and `end_reason`. |
| `DELETE /v1/runners/{lease_id}?reason=` | `not_online`, `not_needed`, `job_cancelled` or `job_taken`; an unknown reason counts as `not_needed`. Stops the container and answers `200`. A lease the mock never saw is remembered as cancelled, so its late start is refused. A repeat gets the same answer. |
| `GET /v1/runners/{lease_id}/usage` | `{lease_id, customer, status: accruing \| final, as_of, lines: [{item, quantity, unit: machine_second, start, end}]}`. No lines for a lease that never started. Final as soon as the container is gone. |
| `GET /.well-known/runner-prices.json` | The price file, version 2: an `api` block `{spec_version: "1.0", usage_final_within_seconds: 60, max_runtime_seconds: 21600}`, then one row per size, with no id of its own, holding `item`, `basis`, `unit: machine_minute`, `price_usd`, `shape`, `minimum_seconds` and `increment_seconds`. No key needed. |

Errors are `{"error": {"code", "message", "outcome", "detail_code"?, "retry_after_seconds"?}}`, with the contract's codes.

### Sizes and refusals

| Rate | Container | vCPU | Memory | Price per minute |
| --- | --- | --- | --- | --- |
| `mock-2vcpu-linux` | `standard-3` | 2 | 8 GiB | $0.0036 |
| `mock-4vcpu-linux` | `standard-4` | 4 | 12 GiB | $0.0066 |

A lease gets the cheapest rate that fits `shape.os`, `shape.arch`, `shape.image` (`ubuntu-latest` or `ubuntu-24.04`, when sent), `shape.cpus` and `shape.memory_gib`. Anything else gets `422 unsupported/size_unavailable`. A request past `expires_at` gets `422 unsupported/expired`. Past `CAPACITY` running at once (5), it answers `503 unavailable/capacity` with `retry_after_seconds: 30`. If the container won't start, the lease turns `failed` (with `error`) and has no usage lines.

### Billing

A lease's quantity is the container's runtime in machine-seconds, from start to exit, with a 60-second minimum and 1-second increments, capped at `max_runtime_seconds` (at most 6 hours, also the default). The cap wins over the minimum. It's `"0"` for a lease cancelled with `not_online`. There are no other charges. The container is stopped at `max_runtime_seconds`.

## Test switch

Forces what the next `POST /v1/runners` calls answer, for fallthrough tests. Same bearer key.

```sh
# Next 2 starts answer 503; then back to normal
curl -X PUT $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY" -d '{"behavior":"full","times":2}'
# Until reset
curl -X PUT $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY" -d '{"behavior":"size_unavailable"}'
curl -X DELETE $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY"   # reset
curl $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY"             # show, with runners in use
```

| `behavior` | Answer |
| --- | --- |
| `accept` | Normal |
| `full` | `503 unavailable/capacity` |
| `unavailable` | `503 unavailable` |
| `rate_limited` | `429 rate_limited` |
| `size_unavailable` | `422 unsupported/size_unavailable` |
| `quota_exceeded` | `402 quota_exceeded/customer_quota` |
| `payment_required` | `402 quota_exceeded/partner_limit` |
| `error` | `500 provider_error`, outcome `unknown` |
| `timeout` | `504 timeout`, outcome `unknown` |
| `slow` | Starts the runner but answers after 12 seconds, past RelayRunner's 10-second limit |

The switch is global: it applies to every caller.

## Run your own

```sh
pnpm install
pnpm test        # handler + billing tests on Node, with fake Durable Objects and containers
pnpm typecheck
pnpm run deploy  # to the Cloudflare account you're logged in to; needs Docker to build the runner image
wrangler secret put API_KEYS   # comma-separated, so a key can be rotated
```

Then point the conformance check at it:

```sh
PROVIDER_API_KEY=<one of your API_KEYS> npx @relayrunner/provider-check --base https://relayrunner-mock-provider.<your-subdomain>.workers.dev/v1
```

`scripts/smoke.ts` runs one real runner through a deployed mock: it mints a JIT runner with `gh` on a repo you admin, starts it, checks the repeat answer, waits for it to come online in GitHub, then waits for a job (run a workflow with the printed `runs-on` label) or cancels, and reads usage until final.

```sh
MOCK_URL=https://relayrunner-mock-provider.<your-subdomain>.workers.dev MOCK_KEY=... \
  node scripts/smoke.ts --repo <owner>/<repo>
```

`.github/workflows/deploy.yml` deploys RelayRunner's own copy and only runs in this repo.

## License

[Apache-2.0](LICENSE)
