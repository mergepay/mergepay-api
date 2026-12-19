<div align="center"> 

# Mergepay — API

**The Stellar-native settlement engine behind Mergepay.**

Authentication, group & expense logic, the settlement engine, Stellar
integration, treasury multisig, anchor (SEP-24) flows, and background jobs.

[Live app](https://mergepay.vercel.app) ·
[Web repo](https://github.com/mergepay/mergepay-web) ·
[API repo](https://github.com/mergepay/mergepay-api)

[![CI](https://github.com/mergepay/mergepay-api/actions/workflows/ci.yml/badge.svg)](https://github.com/mergepay/mergepay-api/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict%20mode-3178C6?logo=typescript&logoColor=white)](https://github.com/mergepay/mergepay-api/blob/main/tsconfig.json)
![License](https://img.shields.io/github/license/mergepay/mergepay-api)
![Stellar](https://img.shields.io/badge/stellar-testnet-blueviolet)

</div>

## Maintainers

| Maintainer | Role | GitHub |
|---|---|---|
| Fuhad (K1NGD4VID) | Maintainer | [@K1NGD4VID](https://github.com/K1NGD4VID) |

Questions and contributions are welcome — open an issue or PR, or start a
[discussion](https://github.com/mergepay/mergepay-api/discussions).

---

Mergepay is a Stellar-native group settlement app that turns shared spending into
transparent, auditable, low-fee on-chain payments for friends, roommates, and
small communities. This is the **backend**; the frontend lives in
[`mergepay-web`](https://github.com/mergepay/mergepay-web).

> **Built on Stellar.** Every settlement is a real on-chain Stellar payment: login is
> SEP-10 wallet auth, payments carry a `MP:<code>` memo linking them to an expense,
> balances settle in XLM or USDC over trustlines, shared treasuries use Stellar
> multisig, and fiat on/off-ramp goes through SEP-24 anchors. The server never holds
> user keys — it builds unsigned XDRs that the user's wallet signs.
>
> **🌊 Open to contributors via Drips Wave (Stellar ecosystem).** Scoped, bounty-ready
> issues live in [DRIPS_WAVE.md](DRIPS_WAVE.md); see [CONTRIBUTING.md](CONTRIBUTING.md)
> to get started.

## Why Stellar

- **SEP-10** — wallet-based auth; the user's public key is their identity.
- **Payments + memos** — every settlement is an on-chain payment carrying a
  `MP:<code>` memo that links it to a specific expense.
- **Trustlines** — settle in native XLM or a stable asset (USDC by default).
- **Multisig** — shared treasuries can require multiple signers for withdrawals.
- **SEP-24** — anchor deposit/withdraw bridges fiat and Stellar.

**Private keys never touch the server.** The API builds *unsigned* transaction
envelopes; the user's wallet signs them; the API validates the signed XDR against
the original intent and submits it to Horizon. The only key the server holds is
its own SEP-10 signing key.

## Architecture

```
                ┌──────────────┐
   wallet ────▶ │  mergepay-web│  (Next.js)
                └──────┬───────┘
                       │ REST + Bearer JWT
                ┌──────▼───────┐      ┌──────────────┐
                │  mergepay-api│◀────▶│  PostgreSQL  │
                │   (Fastify)  │      └──────────────┘
                └──┬────────┬──┘
       build/submit│        │ poll status
                ┌──▼──┐  ┌──▼─────────┐
                │Horizon│ │  worker    │ (settlement + anchor reconciliation)
                └──────┘  └────────────┘
                   ▲
                   │ SEP-10 / SEP-24
              ┌────┴─────┐
              │  Anchor  │
              └──────────┘
```

## Prerequisites

- Node.js 20+
- PostgreSQL 14+ running locally (default `localhost:5432`)
- A Stellar SEP-10 signing keypair — generated locally with `npm run gen:sep10key` (below); no funded account is needed to boot the API

## Setup

For the step-by-step local dev path against Stellar testnet (including
troubleshooting), see [docs/LOCAL_SETUP.md](docs/LOCAL_SETUP.md).

```bash
git clone https://github.com/mergepay/mergepay-api.git
cd mergepay-api
npm install
cp .env.example .env

# Generate a server SEP-10 signing key and paste the secret into .env
npm run gen:sep10key

# Create the database schema
npm run prisma:generate
npm run prisma:migrate        # creates tables (needs DATABASE_URL)

# (optional) demo data
npm run db:seed

# Run it
npm run dev                   # API on :4000 (tsx watch src/index.ts)
npm run worker                # background reconciliation worker (separate shell)
```

### Local quickstart (testnet)

A fresh clone can run the API and worker with only the steps below.

> **⚠️ Network defaults.** [.env.example](.env.example) ships with the *safe
> public-network* defaults `STELLAR_NETWORK=public` and
> `HORIZON_URL=https://horizon.stellar.org`. For local development you should
> override **both** to testnet values. [src/config.ts](src/config.ts) validates
> the pair at startup and exits if they disagree (a testnet URL with a `public`
> network, or vice versa) — changing only one will not boot. Never develop
> against mainnet with real funds.

1. **Install and create the env file** (commands in [Setup](#setup) above),
   then create the database once:

   ```bash
   createdb mergepay
   ```

2. **Edit `.env`.** `src/config.ts` requires `DATABASE_URL`, `API_PUBLIC_URL`,
   `JWT_SECRET`, `STELLAR_NETWORK`, `HORIZON_URL`, `ANCHOR_HOME_DOMAIN`,
   `ANCHOR_NAME`, `ANCHOR_WEBHOOK_SECRET`, `STABLE_ASSET_CODE`, and
   `STABLE_ASSET_ISSUER` — the worker needs the same Horizon/anchor values.
   Everything else has a working default. A minimal local testnet block:

   ```env
   DATABASE_URL=postgresql://postgres:***@localhost:5432/mergepay
   API_PUBLIC_URL=http://localhost:4000
   JWT_SECRET=replace-with-a-long-random-secret   # at least 16 characters

   # Override the shipped public defaults — both must match (see warning above)
   STELLAR_NETWORK=testnet
   HORIZON_URL=https://horizon-testnet.stellar.org

   # Paste the secret printed by `npm run gen:sep10key`. Optional in config
   # (a random key is generated per process when unset) but recommended so
   # issued challenges survive restarts.
   SEP10_SIGNING_SECRET=S...

   # Safe testnet placeholders shipped in .env.example
   ANCHOR_HOME_DOMAIN=testanchor.stellar.org
   ANCHOR_NAME=Stellar Test Anchor
   ANCHOR_WEBHOOK_SECRET=change-me-local-webhook-secret
   STABLE_ASSET_CODE=USDC
   STABLE_ASSET_ISSUER=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN
   ```

3. **Generate the SEP-10 key and set up Prisma:**

   ```bash
   npm run gen:sep10key          # paste SEP10_SIGNING_SECRET into .env
   npm run prisma:generate
   npm run prisma:migrate
   npm run db:seed               # optional, idempotent demo data
   ```

4. **Start the API and worker** in two terminals:

   ```bash
   npm run dev                   # terminal 1 — API on http://localhost:4000
   npm run worker                # terminal 2 — settlement + anchor worker
   ```

5. **Health check:**

   ```bash
   curl -sS http://localhost:4000/health
   ```

   Expect `{"status":"ok","database":{"connected":true},"stellar":{"reachable":true,"network":"testnet"},…}`.
   Other probes: `/health/live` (process liveness, contacts nothing external),
   `/health/ready` (cached readiness), and `/health/deep` (uncached dependency
   checks with latency). See [HEALTH.md](HEALTH.md).

#### Verify build/tests

```bash
npm run build          # tsc, must pass with zero errors (strict mode)
npm test               # unit/route tests — no database or network needed
npm run test:coverage  # with coverage
npm run lint           # eslint over src/
```

Integration tests need a local PostgreSQL — see
[docs/INTEGRATION_TESTING_GUIDE.md](docs/INTEGRATION_TESTING_GUIDE.md) and
[Integration tests](#integration-tests-postgresql) below (`npm run test:integration`).

#### Explore the API

- [docs/api.http](docs/api.http) — a ready-to-run REST Client collection that
  walks SEP-10 auth → group → expense → settlement (see
  [Local API exploration](#local-api-exploration-rest-client)).
- `http://localhost:4000/docs` — interactive OpenAPI reference (Swagger UI).
- [docs/api-contract.md](docs/api-contract.md) — error envelope and codes,
  pagination, intent expiration, settlement status contract.
- [docs/LOCAL_SETUP.md](docs/LOCAL_SETUP.md) — troubleshooting for local setup.
- [CONTRIBUTING.md](CONTRIBUTING.md) — coding standards and the PR checklist.

### Local database setup

For local development, use PostgreSQL 14+ and Node.js 20+. Start PostgreSQL,
then create the `mergepay` database once:

```bash
createdb mergepay
```

Copy `.env.example` to `.env` if you have not already, and set `DATABASE_URL`
to a connection string for that database, for example:

```env
DATABASE_URL=postgresql://postgres:your-password@localhost:5432/mergepay
```

Generate the Prisma client and apply the migrations to initialize the schema:

```bash
npm run prisma:generate
npm run prisma:migrate
```

To add the local development seed data, run:

```bash
npm run db:seed
```

### Seed data

`npm run db:seed` runs [prisma/seed.ts](prisma/seed.ts) and populates a
disposable demo dataset so API endpoints can be exercised immediately, without
manual bootstrapping. The script is **idempotent**: every row is written with
an upsert keyed by a deterministic id (or another natural unique key), so
running it again never throws a unique constraint violation and never
duplicates data. A re-run also restores any seed-owned row to its canonical
demo values. Rows left behind by older versions of the seed (random ids) are
untouched — delete them by hand if you want a clean slate.

| Row | Details |
| --- | --- |
| Users | `Ada`, `Kola`, `Zo`, `Tunde` — deterministic testnet keypairs |
| Groups | `Lagos Trip` (4 members) and `Flat 12B` (3 members, treasury enabled) |
| Expenses | `Dinner` (equal), `Airport transfer` (equal), `Groceries` (custom split), `Wi-Fi subscription` (equal) |
| Settlements | `SEEDSETTLE` confirmed, `SEEDQUEUE2` pending signature, `SEEDRETRY2` failed and retryable — each with status history |
| Treasury | confirmed deposit `SEEDTREASR` (100 XLM) and pending deposit `SEEDGRANT2` (50 XLM) in `Flat 12B` |
| Invite | code `SEEDCLUB` for `Lagos Trip` (max 10 uses) |

The demo accounts are derived from public labels (`mergepay:demo:…`), so their
secret keys are recomputable by anyone: use them only in local or testnet
databases and never fund them with anything of value. To sign demo
transactions (for example in Stellar Laboratory), print the secret seeds with:

```bash
SEED_PRINT_SECRETS=1 npm run db:seed
```

Seeded intents carry `expiresAt = null`, which the API reads as "no recorded
deadline", so demo rows stay actionable instead of expiring while the database
sits idle.

New to the codebase? The typing standards enforced across `src/` are documented in [TypeScript strict mode](#typescript-strict-mode).

## Environment variables

See [.env.example](.env.example). Key ones:

| Variable | Description |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | Secret for signing session JWTs (default 15min expiry, configurable via `ACCESS_TOKEN_TTL_SECONDS`) |
| `JWT_ISSUER` | JWT issuer claim (default: `mergepay-api`) |
| `JWT_AUDIENCE` | JWT audience claim (default: `mergepay-app`) |
| `ACCESS_TOKEN_TTL_SECONDS` | Access token lifetime in seconds (default: 900 / 15 minutes) |
| `REFRESH_TOKEN_TTL_MS` | Refresh token lifetime in milliseconds (default: 30 days) |
| `STELLAR_NETWORK` | `testnet` or `public` |
| `HORIZON_URL` | Horizon server |
| `SEP10_SIGNING_SECRET` | Server's SEP-10 signing key (`npm run gen:sep10key`) |
| `SEP10_CHALLENGE_VALIDITY_SECONDS` | How long an issued SEP-10 challenge stays redeemable (default: 300, allowed 30–600) |
| `WEB_URL` | Frontend origin allow-list for CORS + invite links (comma-separated; `*` for local dev) |
| `ANCHOR_HOME_DOMAIN` | SEP-24 anchor home domain (default SDF test anchor) |
| `ANCHOR_WEBHOOK_SECRET` | Shared secret for the anchor webhook |
| `STABLE_ASSET_CODE` / `STABLE_ASSET_ISSUER` | Stable asset for settlement |
| `REQUEST_TIMEOUT_MS` | Per-request wall-clock budget in milliseconds (default 10000, must be positive) |
| `SHUTDOWN_TIMEOUT_MS` | API graceful-shutdown hard timeout in milliseconds (default 30000; see [Graceful shutdown](#graceful-shutdown)) |
| `WORKER_SHUTDOWN_DRAIN_MS` | Worker shutdown drain budget in milliseconds (default 30000; see [Graceful shutdown](#graceful-shutdown)) |

#### Graceful shutdown

On `SIGINT`/`SIGTERM` both processes shut down gracefully (issue #1038):

| Variable | Default | Applies to | Behavior |
| --- | --- | --- | --- |
| `SHUTDOWN_TIMEOUT_MS` | 30000 | API | Hard budget for `app.close()` to finish in-flight requests before the process force-exits; Prisma is disconnected afterwards. |
| `WORKER_SHUTDOWN_DRAIN_MS` | 30000 | Worker | How long shutdown waits for the in-flight worker cycle to finish. If it drains in time, the worker releases its job leases; if the budget is exceeded, leases are left to expire on their own — a job recovered late is safe, a job submitted twice is not. The worker's overall hard timeout is `WORKER_SHUTDOWN_DRAIN_MS + SHUTDOWN_TIMEOUT_MS`. |

#### Database connection & query timeouts

Prisma is initialized in [src/db.ts](src/db.ts) with explicit connection
resilience settings so a slow, saturated, or partitioned PostgreSQL **fails
fast instead of hanging request workers indefinitely**. The values below are
appended to `DATABASE_URL` as query parameters (`buildDatasourceUrl`) and
forwarded to the underlying driver; a per-query middleware adds a wall-clock
budget on top.

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_CONNECT_TIMEOUT_SECONDS` | 10 | Max time to establish a socket to Postgres |
| `DATABASE_POOL_TIMEOUT_SECONDS` | 10 | Max wait for a free pooled connection before erroring |
| `DATABASE_CONNECTION_LIMIT` | 5 | Max pooled connections per instance |
| `DATABASE_QUERY_TIMEOUT_MS` | 10000 | Per-query wall-clock budget enforced by middleware |

Parameters already present in `DATABASE_URL` are overridden by these values,
so the effective timeout policy is always the one configured here. When a
query exceeds `DATABASE_QUERY_TIMEOUT_MS` it rejects with `Query timeout after
Nms`, the request fails promptly, and the health check
(`checkDatabaseConnection`, used by `/health/ready`) applies the same budget.

#### CORS configuration

Cross-origin access for the frontend (`mergepay-web`) is configured entirely
from the environment: `src/app.ts` registers `@fastify/cors` with the options
built by `src/lib/cors.ts`. Preflights are answered `204` inside the plugin's
`onRequest` hook — ahead of authentication and rate limiting — because a
browser never sends an `Authorization` header on an `OPTIONS` probe.

| Variable | Default | Description |
| --- | --- | --- |
| `WEB_URL` | `""` (deny cross-origin) | Origin allow-list, comma-separated; `*` reflects any origin and is for local development only (the shipped `.env.example` sets `*`) |
| `CORS_ALLOW_CREDENTIALS` | `false` | Whether cross-origin requests may carry credentials; never enable alongside `WEB_URL=*` outside local development |
| `CORS_ALLOW_METHODS` | `GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS` | Methods advertised on a preflight — restricted to this list, never echoed from the request |
| `CORS_ALLOW_HEADERS` | `Content-Type,Authorization,X-Requested-With,Idempotency-Key,X-Idempotency-Key` | Request headers a cross-origin request may send |
| `CORS_EXPOSE_HEADERS` | `X-Request-ID,X-Correlation-ID,X-RateLimit-*`,`Retry-After`,`Idempotent-Replay` | Response headers made readable to the caller |
| `CORS_MAX_AGE` | `86400` | Preflight cache lifetime in seconds |

An empty `WEB_URL` denies every cross-origin request while leaving same-origin
and non-browser clients (no `Origin` header) to the routes' own
authentication. If `WEB_URL` names a `*.vercel.app` host, preview deployments
of the frontend (`mergepay-web-*.vercel.app`) are allowed too.

#### Horizon read retries

Read-only Horizon calls (currently fee statistics) retry transient failures —
timeouts, connection resets, and selected 5xx responses — with bounded,
configurable backoff so a temporary upstream blip does not immediately fail a
recoverable read. Transaction submission is **never** transparently retried by
this helper.

| Variable | Default | Description |
| --- | --- | --- |
| `HORIZON_READ_RETRY_MAX_ATTEMPTS` | 3 | Total attempts (including the first) for a transiently failing read |
| `HORIZON_READ_RETRY_INITIAL_DELAY_MS` | 250 | Backoff before the first retry |
| `HORIZON_READ_RETRY_MAX_DELAY_MS` | 2000 | Cap on the exponential backoff |

#### Transaction submission retries

A plain payment or fully signed envelope that fails with a transient or unknown
outcome is retried with exponential backoff, using the `UPSTREAM_RETRY_*`
settings below. Before each retry the API looks the transaction up by hash: if
it has already succeeded that is returned, and only the identical signed
envelope is ever sent again. Permanent rejections are not retried, and neither
is the direct multisig payment path, which the worker reconciles. Set
`UPSTREAM_RETRY_MAX_ATTEMPTS=1` to disable.

#### Upstream retry configuration

General retry configuration for safe Horizon and anchor reads (see `src/services/retry.ts`):

| Variable | Default | Description |
| --- | --- | --- |
| `UPSTREAM_RETRY_MAX_ATTEMPTS` | 3 | Total retry attempts for safe upstream calls |
| `UPSTREAM_RETRY_INITIAL_DELAY_MS` | 200 | Initial delay before first retry |
| `UPSTREAM_RETRY_MAX_DELAY_MS` | 2000 | Maximum delay cap for exponential backoff |
| `UPSTREAM_RETRY_JITTER_RATIO` | 0.25 | Fraction of delay applied as random jitter |
| `HORIZON_RETRY_ON_RATE_LIMIT` | true | Horizon reads in `src/services/stellar.ts` also retry HTTP 429 (honouring `Retry-After` up to `UPSTREAM_RETRY_MAX_DELAY_MS`). Submissions are only retried after a hash lookup (see below). |

#### Idempotency configuration

Idempotency for `POST /api/v1/settlements/execute` prevents duplicate submissions:

| Variable | Default | Description |
| --- | --- | --- |
| `IDEMPOTENCY_TTL_MS` | 86400000 (24h) | How long a completed reservation replays its stored status |
| `IDEMPOTENCY_IN_PROGRESS_TIMEOUT_MS` | 60000 (1m) | Timeout for in-progress reservations before they can be reclaimed |

#### SEP-24 webhook configuration

Configuration for SEP-24 anchor callbacks (`POST /api/v1/webhooks/sep24`):

| Variable | Default | Description |
| --- | --- | --- |
| `SEP24_WEBHOOK_SECRETS` | "" | Per-anchor HMAC secrets as "anchorName:secret,anchorName:secret" |
| `SEP24_WEBHOOK_TOLERANCE_MS` | 300000 (5m) | Maximum timestamp deviation allowed for anchor callbacks |

#### Request timeout

Every request gets a wall-clock budget (`REQUEST_TIMEOUT_MS`, default 10s) so a
hung handler cannot hold its connection or a worker forever.
[src/plugins/request-timeout.ts](src/plugins/request-timeout.ts) arms the timer
on `onRequest` — covering auth, validation, database work, and upstream calls,
not just the handler body — and answers a request that overruns it with the
standard error envelope:

```json
{
  "error": { "code": "REQUEST_TIMEOUT", "message": "Request timed out", "timestamp": "…" },
  "code": "REQUEST_TIMEOUT",
  "message": "Request timed out"
}
```

The timer is disarmed on the response's `finish`/`close`, so promises or
streams the handler leaves behind cannot fire a 408 onto a response that was
already sent. There are no per-route exemptions — health probes are subject to
the same bound — so an operator can reason about one budget rather than a
matrix of them.

### Rate limiting

Every route is covered by a global default limit
(`RATE_LIMIT_GLOBAL_MAX` / `RATE_LIMIT_GLOBAL_WINDOW_MS`, default 100 per
minute). `/health` and `/docs` are exempt from it so probes and the API
reference stay reachable during an incident. Endpoints with a different
traffic pattern or trust boundary replace that default with their own bucket:

| Route(s) | Variables | Default |
| --- | --- | --- |
| `POST /auth/challenge` | `RATE_LIMIT_AUTH_CHALLENGE_MAX` / `_WINDOW_MS` | 20 / 1 min |
| `POST /auth/verify`, `POST /auth/refresh` | `RATE_LIMIT_AUTH_VERIFY_MAX` / `_WINDOW_MS` | 10 / 1 min |
| `POST /auth/logout` | `RATE_LIMIT_AUTH_LOGOUT_MAX` / `_WINDOW_MS` | 20 / 1 min |
| `POST /groups/:id/expenses` | `RATE_LIMIT_EXPENSE_CREATE_MAX` / `_WINDOW_MS` | 30 / 1 min |
| `PATCH /expenses/:id`, `DELETE /expenses/:id` | `RATE_LIMIT_EXPENSE_MUTATE_MAX` / `_WINDOW_MS` | 30 / 1 min |
| `POST /expenses/:id/settle`, `POST /groups/:id/settlements`, `POST /groups/:id/treasury/deposit`, `POST /groups/:id/treasury/withdraw` | `RATE_LIMIT_SETTLEMENT_CREATE_MAX` / `_WINDOW_MS` | 20 / 1 min |
| `POST /settlements/:id/confirm`, `POST /withdraw/:id/confirm` | `RATE_LIMIT_SETTLEMENT_CONFIRM_MAX` / `_WINDOW_MS` | 20 / 1 min |
| `POST /api/v1/settlements/execute` | `RATE_LIMIT_SETTLEMENT_EXECUTE_MAX` / `_WINDOW_MS` | 20 / 1 min |
| `POST /treasury-transactions/:id/confirm`, `POST /groups/:groupId/treasury/proposals/:proposalId/sign`, `POST /api/v1/treasury/proposals/:id/signatures` | `RATE_LIMIT_TREASURY_SUBMIT_MAX` / `_WINDOW_MS` | 30 / 1 min |
| `POST /groups/:groupId/treasury/proposals`, `POST /api/v1/treasury/proposals` | `RATE_LIMIT_TREASURY_PROPOSE_MAX` / `_WINDOW_MS` | 20 / 1 min |
| `POST /groups/:id/treasury/enable`, `POST /groups/:id/treasury/validate-signers` | `RATE_LIMIT_TREASURY_CONFIG_MAX` / `_WINDOW_MS` | 10 / 1 min |
| `POST /anchors/deposit`, `POST /anchors/withdraw`, `POST /anchors/sessions/:id/complete`, `POST /api/v1/sep24/deposit`, `POST /api/v1/sep24/withdraw`, `POST /withdraw` | `RATE_LIMIT_ANCHOR_INIT_MAX` / `_WINDOW_MS` | 10 / 1 min |
| `GET /anchors`, `GET /anchors/sessions`, `GET /anchors/sessions/:id`, `GET /api/v1/sep24/transaction`, `GET /api/v1/sep24/transactions`, `GET /withdraw/:id` | `RATE_LIMIT_ANCHOR_POLL_MAX` / `_WINDOW_MS` | 60 / 1 min |
| `POST /anchors/webhook` | `RATE_LIMIT_ANCHOR_WEBHOOK_MAX` / `_WINDOW_MS` | 50 / 1 min |
| `POST /api/v1/sep24/callback`, `POST /api/v1/webhooks/sep24` | `SEP24_RATE_LIMIT_MAX` / `_WINDOW_MS` | 10 / 1 min |
| `POST /groups` | `RATE_LIMIT_GROUP` / `_WINDOW_MS` | 10 / 1 min |
| `POST /groups/:id/invite` | `RATE_LIMIT_GROUP_INVITE_MAX` / `_WINDOW_MS` | 10 / 1 min |
| `POST /groups/join` | `RATE_LIMIT_GROUP_JOIN_MAX` / `_WINDOW_MS` | 10 / 1 min |
| `GET /history` | `RATE_LIMIT_HISTORY` / `_WINDOW_MS` | 30 / 1 min |
| `POST /groups/:groupId/webhooks/:webhookId/test` | `RATE_LIMIT_WEBHOOK_TEST_MAX` / `_WINDOW_MS` | 5 / 1 min |

**Tuning a deployment.** Every value above is an environment variable with a
safe default, so a deployment overrides only what it needs — for example a
wallet integration that legitimately retries submissions can raise
`RATE_LIMIT_SETTLEMENT_CONFIRM_MAX` without loosening SEP-10 or anchor
budgets. Windows are milliseconds and are rejected at startup above one hour;
maximums must be positive integers. Both bounds exist so a typo cannot silently
disable limiting. The single source of truth for which route gets which policy
is the table in [src/lib/rate-limit.ts](src/lib/rate-limit.ts); routes name a
policy rather than repeating numbers, and each policy has its own key prefix,
which is what makes the buckets independent. The registration of the limiter
itself — global limits, key strategy, counter store, and the 429 body — is in
[src/plugins/rate-limit.ts](src/plugins/rate-limit.ts).

Every route above has a bucket separate from ordinary authenticated reads, so
exhausting a submission or anchor budget never blocks a client from reading its
own groups, expenses, or settlement status.

Limit keys are the authenticated user's SEP-10 public key when the request
carries a session, and the resolved client IP otherwise. SEP-10 has no session
yet, so `/auth/challenge`, `/auth/verify`, and `/auth/refresh` are keyed by IP
alone: a public-key bucket there would make the 429 threshold depend on whether
an account is known to the API, turning the limiter into an account oracle.
`req.ip` does not trust `X-Forwarded-For` unless Fastify's `trustProxy` option
is explicitly enabled, which this app does not do by default. If you deploy
behind a reverse proxy or load balancer and want per-client (rather than
per-proxy) limiting, enable `trustProxy` in `src/app.ts` and make sure only your
proxy can reach the app directly.

The anchor webhook's rate limit is abuse protection only — it never
replaces the shared-secret (`ANCHOR_WEBHOOK_SECRET`) check, which remains
the actual authentication gate for that route.

By default (`RATE_LIMIT_STORE=memory`) counters live in each API process's
memory, which is fine for a single instance. Set `RATE_LIMIT_STORE=database`
to share counters across multiple instances via a small Postgres-backed
store (`rate_limit_buckets` table, see
`src/services/rate-limit-store.ts`). That store fails **open**: if a count
query errors (e.g. a transient database outage), the request is allowed
through rather than the whole API returning 500s — a degraded rate limiter
is preferable to a full outage. Every 429 response includes standard
`Retry-After` / `X-RateLimit-*` headers and the standard error envelope
(`{"error": ..., "code": "RATE_LIMITED", "message": ..., "requestId": ...}`).

### Request size limits

The API enforces explicit limits on JSON bodies and multipart uploads to prevent
memory exhaustion and DoS attacks:

| Type | Variable | Default | Description |
| --- | --- | --- | --- |
| JSON body (global) | `JSON_BODY_LIMIT_BYTES` | 1 MB | Default limit for JSON request bodies |
| JSON body (auth/settlement/treasury/anchor routes) | `AUTH_BODY_LIMIT_BYTES` | 256 KB | Tighter per-route limit for sensitive JSON surfaces |
| Multipart file | `MULTIPART_FILE_SIZE_BYTES` | 5 MB | Max file size in multipart uploads (e.g. receipts) |
| Multipart files | `MULTIPART_MAX_FILES` | 1 | Maximum number of files per multipart request |
| Multipart parts | `MULTIPART_MAX_FIELDS` | 20 | Maximum total multipart parts (fields + files) per request |
| Single form field | `MULTIPART_FIELD_SIZE_BYTES` | 64 KB | Largest single non-file form field |

Oversized requests are rejected with a `413` and a stable code
(`REQUEST_TOO_LARGE`, `FILE_TOO_LARGE`, `TOO_MANY_FILES`, `FIELD_TOO_LARGE`,
`TOO_MANY_PARTS`) before expensive business logic or external Stellar calls
run; a body that is not multipart where multipart is required is a `415`. A
malformed multipart body is a `400 BAD_REQUEST` with a fixed message. Request
bodies are fully validated with Zod before use; the size limits ensure the
validator runs efficiently. See
[docs/api-contract.md](docs/api-contract.md#request-size-limits).

### Worker job tracking and recovery

The background worker drives settlement submission and SEP-24 anchor polling
with the same claim-based rules (see `src/worker/index.ts`):

- **Claim before work.** A job is claimed with a conditional update that writes
  a lease (`claimedBy`, `leaseExpiresAt`). Two workers can never drive the same
  transition. A crashed process leaves its lease behind; at the top of every
  cycle `recoverStaleSettlements()`/`recoverStaleAnchorSessions()` free
  expired leases (default lease timeout: `WORKER_LEASE_TIMEOUT_MS`, 60s), so a
  restart resumes work without duplicating it.
- **Classify before retrying.** Every failure is categorised by
  `src/services/job-retry.ts` into `transient` (rate limits, outages — safe to
  retry), `indeterminate` (timeout, dropped socket — the worker checks Horizon
  by the envelope's deterministic hash *before* resubmitting, so an already
  applied transaction is never submitted twice), and `permanent` (rejected
  transaction, expired intent, authorization — no retry, the job fails).
- **Persist the job state.** Attempts, the next eligible time, the failure
  category, and the final reason are columns on the row (`retryCount`,
  `nextAttemptAt`, `errorCategory`, `failureReason`), never process memory.
  An exhausted job stops retrying and is marked `failed` with a sanitized
  reason and a `deadLetteredAt` timestamp; a row left at the retry cap by a
  process crash is picked up and dead-lettered rather than stranded. Retries
  and failures are also recorded in the audit log / status history.

Retry budgets are exponential with jitter and fully configurable via env vars
(see `.env.example`):

- `WORKER_SETTLEMENT_MAX_ATTEMPTS` (default 3), `WORKER_SETTLEMENT_RETRY_INITIAL_DELAY_MS`
  (default 1000), `WORKER_SETTLEMENT_RETRY_MAX_DELAY_MS` (default 30000),
  `WORKER_SETTLEMENT_RETRY_JITTER_RATIO` (default 0.25)
- `WORKER_ANCHOR_MAX_ATTEMPTS` (default 5), `WORKER_ANCHOR_RETRY_INITIAL_DELAY_MS`
  (default 5000), `WORKER_ANCHOR_RETRY_MAX_DELAY_MS` (default 120000),
  `WORKER_ANCHOR_RETRY_JITTER_RATIO` (default 0.25)
- `WORKER_CYCLE_TASK_MAX_ATTEMPTS` (default 3), `WORKER_CYCLE_TASK_RETRY_INITIAL_DELAY_MS`
  (default 500), `WORKER_CYCLE_TASK_RETRY_MAX_DELAY_MS` (default 10000) — retries
  for the *cycle tasks* themselves (issue #708). A sweep that throws a transient
  database or Horizon error is retried in-cycle with exponential backoff;
  permanent and indeterminate failures are left to the next cycle. A task whose
  budget is exhausted is dead-lettered as a critical log line for that cycle
  while its sibling tasks continue.
- `WORKER_HEALTH_UNHEALTHY_THRESHOLD` (default 3) — consecutive failed cycles
  before the per-cycle `worker_health` heartbeat reports `healthy: false` and a
  critical health line is emitted.

## How it works

### SEP-10 login
`POST /auth/challenge` builds a challenge transaction signed by the server key.
The wallet signs it; `POST /auth/verify` validates the signature (handling
unfunded accounts via the master key), upserts the user, and returns a JWT.

Challenge transactions carry a **strictly validated validity window**: the
envelope's own `minTime`/`maxTime` are checked against server time with a
bounded 30-second clock-skew tolerance. A challenge whose `maxTime` has elapsed
is rejected with 401 `CHALLENGE_EXPIRED` (the remedy is to request and sign a
fresh one); one whose `minTime` has not been reached returns
`CHALLENGE_NOT_YET_VALID`, and a window longer than the 300s validity the
server issues returns `CHALLENGE_WINDOW_TOO_LONG`. Challenges are single-use
(durable replay detection), and the worker's challenge cleanup purges replay
records once their window closes, keeping them for 24h forensics before
deletion.

Every challenge rejection is a 401 with a stable `error.code`. **The server
signature is checked first and decides how specific the answer may be:** an
envelope this server did not sign (undecodable, tampered with, built by another
key, missing the server signature) is always the opaque `INVALID_CHALLENGE`,
so a forger cannot probe which check failed. Only a server-signed envelope earns
a precise code:

| Code | When |
| --- | --- |
| `INVALID_CHALLENGE` | Not signed by this server, malformed, wrong source or sequence, wrong `web_auth_domain`, unexpected operations, or already redeemed |
| `NETWORK_MISMATCH` | Signed by this server for another network's passphrase |
| `CHALLENGE_EXPIRED` / `CHALLENGE_NOT_YET_VALID` / `CHALLENGE_WINDOW_TOO_LONG` | Time bounds (see above) |
| `HOME_DOMAIN_MISMATCH` | Issued for a home domain this server no longer serves (a `home_domain` *body field* that mismatches is a 400 with the same code) |
| `INVALID_SIGNATURE` | Client signatures missing, invalid, unrecognized, or below the account's medium threshold |

401 rather than 400 is SEP-10-compliant: the token endpoint treats every
non-200 status as an error (SEP-10 v3.4.1, *Token → Response*). A Horizon outage
while loading the account's signers is a 502 `UPSTREAM_ERROR`, and an
unreachable challenge store a 503 `SERVICE_UNAVAILABLE` — both fail closed, but
neither is reported as a bad credential.

Protected routes take `Authorization: Bearer <jwt>` (scheme case-sensitive,
exactly one space). The token must be HS256 (no other algorithm, never
`alg: none`), carry this server's issuer and audience, an unexpired `exp`, an
`nbf`/`iat` no further than 5 seconds in the future, and non-empty `sub` (the
user id) and `pk` (the account) claims. Rejections are 401s carrying an RFC 6750
`WWW-Authenticate` header:

| Code | `WWW-Authenticate` | When |
| --- | --- | --- |
| `MISSING_TOKEN` | `Bearer realm="mergepay-api"` | No `Authorization` header |
| `MALFORMED_TOKEN` | `… error="invalid_request"` | Not `Bearer <token>`, or the token is not a decodable JWT |
| `INVALID_TOKEN` | `… error="invalid_token"` | Bad signature, wrong algorithm/issuer/audience, not yet valid, or bad claims |
| `TOKEN_EXPIRED` | `… error="invalid_token"` | Expired (or inside the expiry margin); `details` carries a re-auth hint |

### Settlement
1. `POST /expenses/:id/settle` (or `POST /groups/:id/settlements`) builds an
   **unsigned** payment XDR — correct source, destination, asset, amount, and a
   `MP:<shortCode>` memo — and records a `pending` settlement.
2. The wallet signs the XDR.
3. `POST /settlements/:id/confirm` re-parses the signed XDR, **validates it
   matches the stored intent exactly** (source, single payment op, destination,
   asset, amount, memo, time bounds) and rejects mismatches with `xdr_mismatch`,
   then submits to Horizon, stores the tx hash, and marks the expense share
   `settled`.
4. `GET /settlements/:id/status` is the single source of truth from then on. It
   combines persisted state with a bounded Horizon lookup and reports one of
   `awaiting_signature`, `submitted`, `confirmed`, `failed`, or `expired`. A
   transaction Horizon has not indexed yet is reported as `submitted` with
   `onChain.found: false` — never as a confirmed payment. See
   [docs/api-contract.md](docs/api-contract.md#get-settlementsidstatus).

### Transaction intent expiration

Every unsigned XDR the API builds carries a **server-controlled** deadline,
recorded on the row as `expiresAt` and set as the transaction's own `maxTime` so
the stored intent and the on-chain envelope describe the same moment. Creation
responses include `expiresAt` and `expiresInSeconds`.

- The deadline comes from the server clock. A client may request a *shorter*
  window via `validitySeconds` (30–300s); it can never extend one, and it never
  supplies an absolute timestamp. An out-of-range request is a
  `VALIDATION_ERROR`.
- Signing and submission re-check the deadline. `POST /settlements/:id/confirm`
  and `POST /treasury-transactions/:id/confirm` reject a stale intent with
  `INTENT_EXPIRED` (400) — deliberately distinct from `XDR_MISMATCH` (the
  envelope is wrong) and `UNAUTHORIZED`/`FORBIDDEN` (the caller is wrong), so a
  client knows to request a fresh transaction rather than to debug.
- Submission also validates the signed envelope's own time bounds against the
  stored intent: an unbounded envelope, or one valid longer than the intent it
  was built for, is an `XDR_MISMATCH`. No expired transaction is ever sent to
  Horizon or an anchor — the worker marks such a settlement `expired` and
  releases its expense share instead of retrying.
- Comparisons allow a bounded **30-second** clock-skew tolerance
  (`CLOCK_SKEW_TOLERANCE_SECONDS` in
  [src/lib/time-bounds.ts](src/lib/time-bounds.ts)), so a wallet whose clock is a
  few seconds off still works while a genuinely stale envelope is still
  rejected. It is a constant rather than a config knob because widening it
  weakens replay protection proportionally.

### Treasury (multisig)
A group registers a Stellar account it created in a wallet (the API never holds
the key). Deposits are signed by the depositor; withdrawals are signed from the
treasury account and, when `treasuryRequiredSigners > 1`, returned in
`awaiting_signatures` for additional signers before submission.

### Anchors (SEP-24)
`POST /anchors/deposit|withdraw` creates a session and fetches a SEP-10 challenge
**from the anchor**. The wallet signs it; `POST /anchors/sessions/:id/complete`
exchanges it for an anchor JWT and the interactive deposit/withdraw URL. A signed
`POST /anchors/webhook` updates session status; the worker also polls.

`/api/v1/sep24/deposit|withdraw` are aliases of the same two routes and share the
same request contract. Both are validated by the Zod schemas in
[src/validations/sep24.ts](src/validations/sep24.ts) before the anchor is
contacted, so a malformed request never reaches an upstream call, the database,
or the audit log:

- The body is `.strict()`: `assetCode` (1–12 alphanumeric characters,
  upper-cased), an optional `assetIssuer`, `account`/`to`/`refundAddress` as
  checksum-valid Stellar public keys, an optional `amount` (required to
  withdraw) that must be a positive decimal string with at most 7 places, and
  `memo`/`refundMemo` bounded by their `memoType` (`text` ≤ 28 UTF-8 bytes with
  no control characters, `id` an unsigned 64-bit integer, `hash` a
  base64-encoded 32-byte value). `memo` and `memoType` must be supplied
  together, unknown keys are rejected, and `extraMetadata` is capped at 20 keys
  and 2 KB serialized.
- The query string is validated too, and carries nothing but an optional `lang`.
  A parameter the body does not define — `?asset_code=XLM`, the SEP-24 wire
  spelling of the body's `assetCode` — is a 400 naming that parameter, not a
  silently dropped hint that the body then contradicts.
- The asset is checked against the configured registry *as a pair*: an issuer
  Mergepay does not issue that asset under is rejected instead of being dropped
  in favour of the configured one.
- Every rejection is the shared `VALIDATION_ERROR` envelope with per-field
  `details` and `issues`. The routes document the same schemas through
  `openApiBody(..., { enforce: false })`, so Fastify's ajv cannot pre-empt the
  handler and answer in its own words — the Zod schema is the only validator.

Status tracking (`src/services/anchor.ts`, `src/services/anchor-status.ts`):

- `anchorService.getTransaction` reads `GET /transaction` and validates it with
  the Zod schema in `src/services/anchor-schemas.ts`. `id`, `kind` and `status`
  are required, unknown fields are stripped, and amounts stay decimal strings
  (a malformed optional field is dropped and logged, never coerced). Failures
  raise typed errors from `src/services/anchor-errors.ts`, all 502 over HTTP.
  Each attempt is bounded by `ANCHOR_POLL_TIMEOUT_MS`, and transient failures
  are retried per `UPSTREAM_RETRY_*`.
- Every status change goes through `applyAnchorSessionTransition`: a
  conditional update on the current status plus a `status_history` row and an
  audit row, all in one transaction. Re-delivering the same status is a no-op,
  terminal states (`completed`, `refunded`, `expired`, `no_market`,
  `too_small`, `too_large`; `error` may still become `refunded`) are never
  walked back, and concurrent writers record the transition exactly once.
- A status outside the SEP-24 set is logged and ignored. The session keeps its
  last known state and the worker keeps polling.

## API versioning

Domain routes are served under the **`/api/v1`** prefix: `/api/v1/auth/challenge`,
`/api/v1/groups`, `/api/v1/anchors/deposit`, and so on. The prefix is a single
constant (`API_V1_PREFIX` in [src/app.ts](src/app.ts)) passed to every route
plugin's registration, so the fastify route table, the OpenAPI document, and
the rate-limit wiring all describe the same versioned surfaces.

Clients written against the pre-version paths keep working: a `rewriteUrl` hook
maps the legacy root spellings (`/auth/challenge`, `/groups/…`) and the old
`/api/…` aliases (`/api/sep24/deposit`, `/api/treasury/proposals`, …) onto the
canonical versioned routes before routing, preserving the query string. The
rewrite is a compatibility layer, not a second surface — both spellings reach
the same handler, validators, and audit entries — and new integrations should
use `/api/v1`. The operational endpoints (`/health`, `/health/live`,
`/health/ready`, `/health/deep`, `/docs`, and the static `/uploads/…` receipt files) stay at
the root: they are outside the versioned API contract and probes must not have
to track an API version.

## Endpoints

All paths below are relative to `/api/v1` (see
[API versioning](#api-versioning)).

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/challenge` · `/auth/verify` · `/auth/logout` | SEP-10 auth |
| GET/PATCH | `/me` | Current user |
| POST/GET | `/groups` · `/groups/:id` | Groups |
| POST | `/groups/:id/invite` · `/groups/join` · `/groups/:id/leave` · `/groups/:id/archive` | Membership |
| POST/GET/PATCH/DELETE | `/groups/:id/expenses` · `/expenses/:id` | Expenses |
| POST | `/expenses/:id/settle` · `/groups/:id/settlements` · `/settlements/:id/confirm` | Settlement |
| GET | `/settlements/:id/status` | Settlement state (see [docs/api-contract.md](docs/api-contract.md#get-settlementsidstatus)) |
| GET | `/groups/:id/balances` · `/groups/:id/ledger` | Balances & ledger |
| POST/GET | `/groups/:id/treasury/*` · `/treasury-transactions/:id/confirm` | Treasury |
| GET/POST | `/anchors` · `/anchors/deposit` · `/anchors/withdraw` · `/anchors/sessions/:id/complete` · `/anchors/sessions` · `/anchors/webhook` | Anchors |
| POST/GET | `/withdraw` · `/withdraw/:id` · `/withdraw/:id/confirm` | SEP-24 withdrawals |
| GET | `/history` | Cross-group history |
| POST/GET | `/uploads/receipt` · `/uploads/:file` | Receipts |
| GET | `/health` · `/health/live` · `/health/ready` · `/health/deep` | Liveness, readiness & deep dependency probes (see [HEALTH.md](HEALTH.md)) |

All request bodies are validated with Zod; every group action checks membership
(and admin rights where required). The full contract — error envelope and codes,
pagination, intent expiration, and the settlement status endpoint — is documented
in [docs/api-contract.md](docs/api-contract.md) and mirrored in
`mergepay-web/src/lib/types.ts`.

### Pagination

Every list endpoint uses one cursor convention, defined and documented in
[src/lib/pagination.ts](src/lib/pagination.ts) and mirrored in
[docs/api-contract.md](docs/api-contract.md).

| Parameter | Type | Default | Notes |
| --- | --- | --- | --- |
| `limit` | integer 1–100 | 50 | Outside the range → `VALIDATION_ERROR`, never a silent clamp |
| `cursor` | opaque string | — | From a previous response's `meta.nextCursor`; malformed → `INVALID_CURSOR` |
| `order` | `desc` \| `asc` | `desc` | Applies to the `(createdAt, id)` ordering |

Every list response carries the same metadata:

```json
{ "meta": { "nextCursor": "MTc2…", "hasMore": true, "limit": 50, "order": "desc" } }
```

Ordering is always the pair `(createdAt, id)`, so rows sharing a timestamp have
a defined order and can never appear on two pages or be skipped between them.
Queries fetch `limit + 1` rows — the page plus one lookahead row to compute
`hasMore` — so no endpoint ever loads a full result set. Cursors carry only
ordering coordinates, never a group or user id: access is decided by each
query's own scope plus its membership check, so a cursor from one resource
replayed against another cannot widen what the caller can read.

Covers `GET /groups`, `/groups/:id`, `/groups/:id/expenses`,
`/groups/:id/settlements`, `/groups/:id/ledger`,
`/groups/:id/treasury/history`, `/groups/:groupId/treasury/proposals`,
`/groups/:groupId/webhooks`, `/groups/:groupId/webhooks/:webhookId/deliveries`,
`/groups/:groupId/audit-log`, `/anchors/sessions`, `/api/v1/sep24/transactions`,
and `/history` (which
paginates its expense and settlement streams independently, via `cursor` and
`settlementCursor`).

### Filtering the transaction history

The history endpoints take filters alongside the pagination parameters above.
Filters are pushed into the database query, never applied to an already-fetched
page: a filter applied after the fact would return pages shorter than the
requested `limit` and make `hasMore` describe the unfiltered scan.

| Endpoint | Filters |
| --- | --- |
| `GET /groups/:id/expenses` | `asset` (`XLM`\|`USDC`), `status` (`PENDING`\|`SETTLED`), `startDate`, `endDate`, `includeTotal` |
| `GET /groups/:id/settlements` | `status` (`awaiting_signature`\|`submitted`\|`confirmed`\|`failed`\|`expired`), `asset`, `startDate`, `endDate`, `includeTotal` |
| `GET /groups/:id/ledger` | `type` (one or more of `expense`,`settlement`,`treasury`), `startDate`, `endDate` |
| `GET /groups/:groupId/webhooks/:webhookId/deliveries` | `status` (`pending`\|`delivered`\|`failed`), `event` |
| `GET /groups/:groupId/audit-logs` | `action`, `actorUserId`, `startDate`, `endDate` (member-access feed) |
| `GET /groups/:groupId/audit-log` | `action` (valid `AuditAction` only), `actorUserId`, `startDate`, `endDate`, plus the shared `cursor`, `limit`, `order` (admin only; returns `{ events, meta }`) |

Notes that matter when integrating:

- **Dates** are ISO-8601 with an offset, and both bounds are inclusive. A
  reversed range is `INVALID_RANGE`, not an empty page.
- **Unknown filter values** are `VALIDATION_ERROR`. A typo never silently
  returns nothing.
- **`includeTotal=true`** adds `meta.total`, the count of the *filtered* set
  ignoring the cursor. It is opt-in because counting is a second query over
  every matching row, which the cursor contract otherwise never pays for.
- **`status` on settlements** filters by the same public status the settlement
  status endpoint reports, including the two values derived from the signing
  deadline rather than stored (`expired`, and `submitted` vs
  `awaiting_signature`). The five values partition the history: every
  settlement matches exactly one.
- **`type` on the ledger** decides which tables are read at all, so
  `?type=expense` issues one query instead of three.

## TypeScript strict mode

The whole of `src/` compiles under TypeScript's [`strict`](https://www.typescriptlang.org/tsconfig/#strict) flag — see [tsconfig.json](tsconfig.json) for the exact configuration. `strict` turns on every strict type-checking family at once (`strictNullChecks`, `noImplicitAny`, `strictFunctionTypes`, `strictBindCallApply`, `strictPropertyInitialization`, `noImplicitThis`, `alwaysStrict`, and `useUnknownInCatchVariables`), so `null`/`undefined` flows, implicit `any`s, and unbound `this` are compile errors rather than production incidents.

| Setting | Value | Why |
| --- | --- | --- |
| `strict` | `true` | All strict checks on across `src/` — no per-file opt-outs |
| `forceConsistentCasingInFileNames` | `true` | Casing differences cannot break Linux CI builds |
| `noUnusedLocals` | `false` | Deliberate: readability over lint-by-compiler (ESLint's `no-unused-vars` covers it) |
| `noUncheckedIndexedAccess` | `false` | Deliberate: index accesses are guarded where they matter |

CI enforces it: [`npm run build`](CONTRIBUTING.md#pr-checklist) must pass with zero TS errors before a PR merges. When contributing, keep new code strict-clean — narrow unknowns explicitly, annotate catch variables, and never suppress with `any` casts where a real type exists (see [CONTRIBUTING.md](CONTRIBUTING.md#coding-standards)).

## Testing

```bash
npm test
```

Tests run **without a database or network** — Prisma and Horizon are mocked. They
cover the settlement engine (splits, net balances, greedy suggestions), money
math, SEP-10 challenge/verify, signed-XDR validation, and the auth & group routes
via `app.inject`.

### Integration tests (PostgreSQL)

The integration suite drives the real routes against PostgreSQL 16. Horizon is
stubbed so no Stellar account or network access is needed.

```bash
# Any reachable PostgreSQL database works; this is the CI connection string.
export DATABASE_URL_TEST=postgresql://postgres:postgres@localhost:5432/mergepay_test
export DATABASE_URL="$DATABASE_URL_TEST"

npm run prisma:generate
npm run prisma:deploy
npm run test:integration
```

CI runs this suite against a `postgres:16` service (see
[`.github/workflows/ci.yml`](.github/workflows/ci.yml)). The live SEP-10/testnet
flows in `tests/integration/full-flow.test.ts` and `pagination.test.ts` are
opt-in: set `RUN_LIVE_INTEGRATION=true` with the API server running.

## Local API exploration (REST Client)

[docs/api.http](docs/api.http) is a committed request collection for the
[VS Code REST Client](https://marketplace.visualstudio.com/items?itemName=humao.rest-client)
extension (also compatible with JetBrains HTTP Client). It walks the full happy
path end-to-end:

1. **SEP-10 auth** — challenge & verify (you sign the challenge with your
   Stellar secret key via [Stellar Laboratory](https://laboratory.stellar.org)
   or the SDK)
2. **Create a group**
3. **Add an expense** (equal split)
4. **Attempt settlement** (requires a second group member as payer)
5. **Fetch personal history**

### Getting a token

1. Open `docs/api.http` in VS Code.
2. Run **1. Health Check** to confirm the server is running.
3. Generate a Stellar keypair — use the
   [Stellar Laboratory](https://laboratory.stellar.org/#account-creator?network=testnet)
   or run:
   ```bash
   node -e "console.log(require('@stellar/stellar-sdk').Keypair.random().secret())"
   ```
4. Replace `GDULW5...` in **2. SEP-10 Challenge** with your public key and send.
5. Copy the `transaction` XDR from the response, sign it with your secret key
   (see instructions in the file), and paste the signed XDR into **3. SEP-10 Verify**.
6. After a successful verify, copy the `token` value and paste it into the
   `@token` variable at the top of the file.

Subsequent requests use `{{token}}` automatically. Response variables
(`@name` / `{{…}}`) chain group and expense IDs for you.

## Architecture notes

### Error handling standardization (#654, finalized in #1040)

All errors flow through a single Fastify plugin (`src/plugins/error-handler.ts`).
Its canonical `resolveError()` is shared by the error handler and
`serializeError()`, so a failure is mapped identically no matter which path
reports it. Every error uses one envelope — **no `statusCode` in the body**; the
HTTP status is the response status:

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Settlement not found",
    "timestamp": "2026-01-01T00:00:00.000Z",
    "requestId": "req-…",
    "details": { "…": "optional, structured" },
    "issues": [ { "path": ["field"], "message": "…", "code": "…" } ]
  },
  "code": "NOT_FOUND",
  "message": "Settlement not found",
  "requestId": "req-…"
}
```

`details` and `issues` appear only when relevant (e.g. validation); the
top-level `code`/`message`/`requestId` mirror `error.*` for backwards
compatibility. The finalized mapping:

| Source | HTTP status | Error code | Notes |
| --- | --- | --- | --- |
| Zod / ajv (`FST_ERR_VALIDATION`) / malformed or empty JSON body | 400 | `VALIDATION_ERROR` | Field-level `details` + `issues` |
| `AppError` (route/domain errors) | its own status | its own code | e.g. `INTENT_EXPIRED` 400, `TOKEN_EXPIRED` 401, `FORBIDDEN` 403, `IDEMPOTENCY_CONFLICT` 409 |
| Request size/type limits | 413 / 415 | `REQUEST_TOO_LARGE`, `FILE_TOO_LARGE`, `TOO_MANY_FILES`, `FIELD_TOO_LARGE`, `TOO_MANY_PARTS` (413); `BAD_REQUEST` (415) | Stable codes, fixed messages |
| Prisma constraint/validation (P2000, P2003, P2004, …) | 400 | `VALIDATION_ERROR` | Sanitized; driver text logged only |
| Prisma record not found (P2001/P2025) | 404 | `NOT_FOUND` | — |
| Prisma unique constraint (P2002) / write conflict (P2034) | 409 | `DUPLICATE_RECORD` / `CONFLICT` | `details.fields` names the columns |
| Prisma lifecycle/unreachable (P1xxx) | 503 | `SERVICE_UNAVAILABLE` | Retryable |
| Horizon ledger result codes | 409 / 422 / 502 | `STELLAR_SEQUENCE_CONFLICT` (409), `STELLAR_*` rejections e.g. `STELLAR_INSUFFICIENT_FUNDS`, `STELLAR_MISSING_TRUSTLINE` (422), `STELLAR_INTERNAL_ERROR` (502) | `details` carries a hint + validated result codes |
| Horizon network timeout (no HTTP response) | 504 | `UPSTREAM_TIMEOUT` | Retryable |
| Horizon HTTP 429 | 503 | `SERVICE_UNAVAILABLE` | Dependency throttling, not the caller's budget; `Retry-After` when known |
| Anchor/provider 5xx or timeout/transport error | 502 | `UPSTREAM_ERROR` | Transient upstream issue |
| Rate limit exceeded (this API's limiter, or generic 429) | 429 | `RATE_LIMITED` | `Retry-After` + `X-RateLimit-*` headers |
| Generic 4xx with a status but no known type | status | `BAD_REQUEST` / `UNAUTHORIZED` / `FORBIDDEN` / `NOT_FOUND` / `CONFLICT` | Status-derived code with fixed safe text |
| Unknown/unhandled error | 500 | `INTERNAL_ERROR` | Sanitized message only |

The OpenAPI document (`src/lib/openapi.ts`) annotates routes with the same
error surface: 400, 401, 403, 404, 409, 413, 415, 422, 429, 502, 503, 504.
The full code list lives in
[docs/api-contract.md](docs/api-contract.md#error-envelope).

Tests: [`tests/prisma-error.test.ts`](tests/prisma-error.test.ts),
[`tests/plugins/error-handler.test.ts`](tests/plugins/error-handler.test.ts).

### Background worker retry and idempotency (#652)

The settlement and SEP-24 anchor workers run as a separate process
(`npm run worker:start`) and follow strict rules for resilience:

**Claim before work.** Each job is claimed with a conditional update that writes
a lease (`claimedBy`, `leaseExpiresAt`). Only one worker can win; two processes
can never drive the same transition. A crashed worker's lease lapses and the job
becomes eligible again.

**Classify before retrying.** Every failure is categorised
([`src/services/job-retry.ts`](src/services/job-retry.ts)):

| Category | Meaning | Action |
| --- | --- | --- |
| `transient` | Call demonstrably did not take effect (rate limit, timeout, connection refused) | Retry with bounded exponential backoff + jitter |
| `indeterminate` | Outcome unknown (dropped socket, timeout after submission) | Check Horizon by transaction hash **before** resubmitting |
| `permanent` | Request itself is wrong (validation, authorization, rejected transaction) | Stop immediately, persist reason, visible to operators |

**Idempotency guards.** Before any indeterminate failure is retried, the worker
calls `alreadyApplied()` which queries Horizon by the envelope's deterministic
hash. If the transaction already succeeded on-chain, the settlement advances to
`confirmed` without resubmitting — preventing double payments when the response
was lost but the payment went through.

**Bounded backoff.** Exponential backoff with jitter prevents thundering herds:
`delay = min(maxDelay, initialDelay × 2^(attempt-1)) ± jitter`. Policies are
configurable via environment variables (see table below).

**Permanent failure marking.** Terminal failures record three columns in the
`Settlement` row:

- `errorCategory`: retry decision (`transient` / `indeterminate` / `permanent`)
- `failureReason`: sanitized, length-capped explanation (no secrets, no XDR)
- `failureCategory`: why it failed (`validation` / `insufficient_funds` /
  `expired` / `upstream` / `ledger_rejected` / `internal`)

Tests: [`tests/worker.test.ts`](tests/worker.test.ts),
[`tests/settlement-execute-idempotency.test.ts`](tests/settlement-execute-idempotency.test.ts).

#### Worker retry configuration

| Variable | Default | Description |
| --- | --- | --- |
| `WORKER_SETTLEMENT_MAX_ATTEMPTS` | 3 | Total submission attempts per settlement |
| `WORKER_SETTLEMENT_RETRY_INITIAL_DELAY_MS` | 1000 | Initial backoff delay |
| `WORKER_SETTLEMENT_RETRY_MAX_DELAY_MS` | 30000 | Maximum backoff cap |
| `WORKER_SETTLEMENT_RETRY_JITTER_RATIO` | 0.25 | Jitter fraction (0–1) |
| `WORKER_ANCHOR_MAX_ATTEMPTS` | 5 | Total poll attempts per anchor session |
| `WORKER_ANCHOR_RETRY_INITIAL_DELAY_MS` | 5000 | Anchor poll backoff start |
| `WORKER_ANCHOR_RETRY_MAX_DELAY_MS` | 120000 | Anchor poll backoff cap |
| `WORKER_ANCHOR_RETRY_JITTER_RATIO` | 0.25 | Anchor jitter fraction |

### Horizon SDK isolation (#650)

Routes never call the Stellar SDK directly. The only import of
`@stellar/stellar-sdk` in `src/routes/` is in
[`src/routes/treasury.ts`](src/routes/treasury.ts:3) for `StrKey` (key format
validation, not Horizon calls). All Horizon interaction goes through service
modules (`src/services/stellar.ts`, `src/services/horizonService.ts`), ensuring
a clean separation between request handling and blockchain interaction.

### SEP-10 Zod validation (#647)

Both SEP-10 endpoints parse their body against strict Zod schemas that reject
unknown keys rather than silently ignoring them:

- **`POST /auth/challenge`**: validates `account` as a 56-character Stellar
  public key with checksum refinement
  ([`src/validations/sep10.ts`](src/validations/sep10.ts:28-39))
- **`POST /auth/verify`**: validates `transaction` as canonical base64 XDR
  (whole number of 4-byte words, max 50KB), and `home_domain` / `client_domain`
  as valid domains when they are present
  ([`src/validations/sep10.ts`](src/validations/sep10.ts:168-176))

Unknown query parameters are also rejected, so a client mistakenly sending
`GET /auth?account=...` gets a 400 VALIDATION_ERROR instead of being silently
ignored.

**Domain claims (#659)** — the schema's question is shape; what the server does
with those two values is decided by the route, before any envelope is parsed and
before this server's challenge is consumed:

- `client_domain`, and the legacy `clientDomain` spelling, → **400
  CLIENT_DOMAIN_UNSUPPORTED**. This server performs no client-domain
  verification ([`src/services/sep10.ts`](src/services/sep10.ts) refuses a
  challenge envelope carrying that operation), so accepting the field and
  dropping it left a wallet integration believing it had one.
- a `home_domain` other than the one challenges are issued for (`SEP10_HOME_DOMAIN`,
  compared case-insensitively) → **400 HOME_DOMAIN_MISMATCH**, naming the
  expected domain.

Both answer a question about the *request*, not the credential, so they add no
way to probe how a signature check failed. Neither burns the challenge: a
corrected retry of the same signed envelope still works.

**Challenge lifetime.** `SEP10_CHALLENGE_VALIDITY_SECONDS` (default 300,
accepted 30–600, bounded in [`src/config.ts`](src/config.ts)) is a single value
shared by challenge generation and the redemption bounds check, so the two can
never disagree about how long an envelope stays redeemable.

**Store outages.** When the durable single-use store cannot be reached,
verification fails closed with **503 SERVICE_UNAVAILABLE** instead of a 401:
still no session, but the client is told to retry and an incident shows up as an
unavailable dependency rather than as a wave of bad credentials. The database's
own error text is never returned.

Tests: [`tests/validations/sep10.test.ts`](tests/validations/sep10.test.ts),
[`tests/sep10-request-validation.test.ts`](tests/sep10-request-validation.test.ts),
[`tests/sep10-generation-and-redemption.test.ts`](tests/sep10-generation-and-redemption.test.ts).

### SEP-24 withdrawal request validation (#663)

`POST /withdraw`, `POST /withdraw/:id/confirm` and `GET /withdraw/:id` were the
three SEP-24 withdrawal routes that parsed their input inline and carried no
`schema` at all, so they were invisible in `/docs`. They now parse against
shared Zod schemas and document the same contract:

- **Withdrawal body** — `sep24WithdrawalRequestBodySchema`
  ([`src/validations/sep24.ts`](src/validations/sep24.ts)): a decimal amount
  with at most 7 fractional places, a 1–12 character alphanumeric asset code,
  an optional `MP:`-prefixed memo, strict about unknown keys. Positivity and
  asset *support* stay in the handler, so `INVALID_AMOUNT` and
  `UNSUPPORTED_ASSET` keep their own answers instead of being swallowed by a
  generic validation error.
- **Signed envelope** — `POST /withdraw/:id/confirm` takes the same
  `signedXdrRequestSchema` as the settlement and treasury confirmations
  ([`src/validations/stellar-transaction.ts`](src/validations/stellar-transaction.ts)):
  canonical base64 that the SDK can decode as a transaction envelope. Any other
  string is a 400 naming `signedXdr` *before* the anchor's auth endpoint is
  contacted; previously it was forwarded upstream and came back as a 502.
- **`:id`** — one `sep24WithdrawalParamsSchema` shared by both `:id` routes, so
  the pair cannot drift apart. Its rule is presence, which is what both routes
  have always applied.
- All three are annotated `openApiBody(..., { enforce: false })`, so the Zod
  parse in the handler stays the only validator and every rejection arrives in
  the `VALIDATION_ERROR` envelope with `details` and `issues`.

`POST /withdraw/:id/confirm` answers with the withdrawal **flat**
(`{ id, status, transaction_id, … }`), while initiation and the read route wrap
the same record under a `withdrawal` key. The annotation documents that as it
is: reshaping a published response is a client-visible change, not a validation
one.

Tests: [`tests/withdraw.test.ts`](tests/withdraw.test.ts),
[`tests/openapi-annotations.test.ts`](tests/openapi-annotations.test.ts).

## Deployment

Deploys to **Render / Fly.io / Railway**. Provision Postgres (Neon/Supabase/RDS),
set the env vars, run `npm run prisma:deploy` on release, start the API with
`npm run start`, and run the worker as a separate process (`npm run worker:start`).

## Security

Found a vulnerability? Please report it privately — see [SECURITY.md](SECURITY.md).
This is testnet, unaudited software; don't run it against mainnet with real funds
without your own review.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Open-source public good — issues and PRs
welcome.

## License

[MIT](LICENSE) © 2026 Mergepay contributors.

## Contributors

[![Contributors](https://contrib.rocks/image?repo=mergepay/mergepay-api)](https://github.com/mergepay/mergepay-api/graphs/contributors)
