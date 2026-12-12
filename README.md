# RelayRunner mock provider

A runner provider that implements the [RelayRunner Provider API](https://relayrunner.dev) (guide v0.2) and runs each job in a [Cloudflare Container](https://developers.cloudflare.com/containers/). RelayRunner uses it to test the provider path end to end without a partner.

RelayRunner registers a one-job GitHub runner, then calls `POST /runners` with its JIT config. The mock answers with a rate and starts one container from GitHub's runner image (`container/Dockerfile`), which runs `./run.sh --jitconfig`, takes the job and exits.

## Endpoints

Every call except the price file needs `Authorization: Bearer <key>`, where the key is one of the comma-separated keys in the `API_KEYS` secret. A missing or unknown key gets `401`.

| Endpoint | What it does |
| --- | --- |
| `POST /runners` | Accepts a runner and answers `202` right away, then boots its container in the background (status `starting`, then `running`). Answers with `{request_id, status, rate, runner_id, started_at, ended_at}`. A repeat with the same `request_id` returns the first answer and starts nothing. `Idempotency-Key`, when sent, must equal `request_id`. |
| `GET /runners/{request_id}` | The same body with the current `status`: `starting`, `running`, `ended`, `cancelled` or `failed`. |
| `DELETE /runners/{request_id}` | Body `{reason: not_online \| not_needed \| job_cancelled \| job_taken}`. Stops the container. A reason the mock doesn't know counts as `job_cancelled`. A repeat gets the same answer. |
| `GET /runners/{request_id}/usage` | `{request_id, customer, status: accruing \| final, rate, billed_seconds, start, end, as_of}`. Final as soon as the container is gone. |
| `GET /.well-known/runner-prices.json` | The price file, `version: 2`: each rate's price with `minimum_seconds` and `increment_seconds`. No key needed. |

Unknown ids get `404`. Errors are `{"error": {"code", "message"}}`.

### Sizes and refusals

| Rate | Container | vCPU | Memory | Price per minute |
| --- | --- | --- | --- | --- |
| `mock-2vcpu-linux` | `standard-3` | 2 | 8 GB | $0.0036 |
| `mock-4vcpu-linux` | `standard-4` | 4 | 12 GB | $0.0066 |

A request gets the cheapest rate that fits `os`, `arch`, `cpus` and `memory_gb`. Anything other than `linux`/`x64`, or bigger than 4 vCPUs and 12 GB, gets `422 size_unavailable`. A request past `expires_at` gets `422 expired`. Past `CAPACITY` running at once (5), it answers `429 capacity`. If the container won't start, the runner turns `failed` (with `error`) and bills 0.

### Billing

`billed_seconds` is the container's runtime, from start to exit, with a 60-second minimum and 1-second increments, capped at `max_runtime_seconds` (at most 6 hours, also the default). The cap wins over the minimum, so a runner with a 30-second `max_runtime_seconds` bills at most 30 seconds. It's 0 for a runner that failed to start or was cancelled with `not_online`. There are no other charges. The container is stopped at `max_runtime_seconds`.

## Test switch

Forces what the next `POST /runners` calls answer, for fallthrough tests. Same bearer key.

```sh
# Next 2 starts answer 429; then back to normal
curl -X PUT $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY" -d '{"behavior":"full","times":2}'
# Until reset
curl -X PUT $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY" -d '{"behavior":"size_unavailable"}'
curl -X DELETE $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY"   # reset
curl $MOCK_URL/mock/behavior -H "authorization: Bearer $KEY"             # show, with runners in use
```

| `behavior` | Answer |
| --- | --- |
| `accept` | Normal |
| `full` | `429 capacity` |
| `unavailable` | `503 unavailable` |
| `size_unavailable` | `422 size_unavailable` |
| `quota_exceeded` | `422 quota_exceeded` |
| `payment_required` | `402 payment_required` |
| `error` | `500 internal` |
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
