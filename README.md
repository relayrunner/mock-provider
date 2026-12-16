# RelayRunner mock provider

A runner provider that implements the RelayRunner Provider API v1 and runs each job in a [Cloudflare Container](https://developers.cloudflare.com/containers/). RelayRunner uses it to test the provider path end to end without a partner.

RelayRunner registers a one-job GitHub runner, then calls `POST /v1/runners` with its JIT config and the rates it accepts. The mock answers with the rate it serves the lease at and starts one container from GitHub's runner image (`container/Dockerfile`), which runs `./run.sh --jitconfig`, takes the job and exits.

## Endpoints

Every call except the price file needs `Authorization: Bearer <key>`, where the key is one of the comma-separated keys in the `API_KEYS` secret. A missing or unknown key gets `401 unauthenticated`.

| Endpoint | What it does |
| --- | --- |
| `GET /v1/discovery` | `{spec_version: "1.0", provider, limits: {usage_final_within_seconds: 60, max_runtime_seconds: 21600}}`. |
| `POST /v1/runners` | Body `{lease_id, customer, shape, github, accept, expires_at, max_runtime_seconds}`. Accepts the lease and answers `202` right away with `{lease_id, customer, status, rates: [{item, rate, allocated}], provider_ref, accepted_at, ...}`, then boots its container in the background. `Idempotency-Key` must equal `lease_id`. A repeat with the same body returns the first answer and starts nothing; another body gets `409 conflict/key_reused`; a lease already cancelled gets `409 conflict/lease_cancelled`. Unknown fields get `400 invalid_request`. |
| `GET /v1/runners/{lease_id}` | The same body with the current `status` (`starting`, `running`, `ended`, `cancelled`, `failed`) and `end_reason`. |
| `DELETE /v1/runners/{lease_id}?reason=` | `not_online`, `not_needed`, `job_cancelled` or `job_taken`; an unknown reason counts as `not_needed`. Stops the container and answers `200`. A lease the mock never saw is remembered as cancelled, so its late start is refused. A repeat gets the same answer. |
| `GET /v1/runners/{lease_id}/usage` | `{lease_id, customer, status: accruing \| final, as_of, lines: [{item, rate, quantity, unit: machine_second, start, end}]}`. No lines for a lease that never started. Final as soon as the container is gone. |
| `GET /.well-known/runner-prices.json` | The price file, version 2: one row per rate with `item`, `basis`, `unit: machine_hour`, `price_usd`, `size`, `minimum_seconds` and `increment_seconds`. No key needed. |

Errors are `{"error": {"code", "message", "outcome", "detail_code"?, "retry_after_seconds"?}}`, with the contract's codes.

### Sizes and refusals

| Rate | Container | vCPU | Memory | Price per hour |
| --- | --- | --- | --- | --- |
| `mock-2vcpu-linux` | `standard-3` | 2 | 8 GiB | $0.216 |
| `mock-4vcpu-linux` | `standard-4` | 4 | 12 GiB | $0.396 |

A lease gets the cheapest rate it accepts that fits `shape.os`, `shape.arch`, `shape.image` (`ubuntu-latest` or `ubuntu-24.04`, when sent), `shape.cpus` and `shape.memory_gib`. Anything else gets `422 unsupported/size_unavailable`. A request past `expires_at` gets `422 unsupported/expired`. Past `CAPACITY` running at once (5), it answers `503 unavailable/capacity` with `retry_after_seconds: 30`. If the container won't start, the lease turns `failed` (with `error`) and has no usage lines.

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

## Develop

```sh
pnpm install
pnpm test        # handler + billing tests on Node, with fake Durable Objects and containers
pnpm typecheck
pnpm deploy      # needs Docker, to build the runner image
wrangler secret put API_KEYS
```

`scripts/smoke.ts` runs one real runner through a deployed mock: it mints a JIT runner with `gh` (admin on the repo), starts it, checks the repeat answer, waits for it to come online in GitHub, then waits for a job (run a workflow with the printed `runs-on` label) or cancels, and reads usage until final.

```sh
MOCK_URL=https://relayrunner-mock-provider.relayrun.workers.dev MOCK_KEY=... \
  node scripts/smoke.ts --repo relayrunner/relayrunner-ci-tests
```
