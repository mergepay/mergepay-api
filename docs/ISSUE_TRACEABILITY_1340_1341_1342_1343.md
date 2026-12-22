# Issue traceability: #1340–#1343

This note maps the four treasury, rate-limit, and SEP-24 issues to the
implementation in this checkout. The listed paths are the source of truth;
the test paths are included for reviewer navigation and were not run for this
change.

## #1340 — Treasury proposal errors and audit logging

- `src/services/treasury-proposals.ts` classifies proposal-build failures,
  audits failed builds, and persists submission failures with a failure audit
  after the Stellar submission transaction rolls back. Successful submission
  records the transaction hash and audit event in the proposal transaction.
- `src/services/treasury-signatures.ts` uses the same submission wrapper and
  durable failure path for externally built transaction proposals.
- `src/services/treasury-submission.ts` maps upstream submission failures to
  the standard API error shape. Its public message is now generic; provider
  exception text is not returned to clients.
- Related coverage: `tests/treasury-proposals.test.ts`,
  `src/services/__tests__/treasury-proposal-audit-transactional.test.ts`, and
  `src/routes/__tests__/treasury-audit.test.ts`.

## #1341 — Rate-limit tiers and response headers

- `src/lib/rate-limit.ts` defines independently configurable route policies
  for authentication, writes, treasury, SEP-24 initiation and polling, and
  other high-frequency routes. Each policy defines its maximum, time window,
  key scope, and Fastify hook.
- `src/plugins/rate-limit.ts` registers the global policy and emits
  `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`, with
  `Retry-After` on rate-limit responses.
- Routes apply named policies through `rateLimited`, including the treasury
  and SEP-24 initiation paths.
- Related coverage: `tests/rate-limit-tiers.test.ts`,
  `tests/rate-limit-headers.test.ts`, `tests/rate-limit-wiring.test.ts`, and
  `tests/rate-limit-policies.test.ts`.

## #1342 — SEP-24 lifecycle audit logging

- `src/services/sep24-audit.ts` centralizes safe event names and metadata
  helpers. Metadata contains public identifiers, amounts, assets, and status
  facts; it does not accept tokens or private key material.
- `src/services/sep24.ts` writes the deposit or withdrawal initiation audit
  in the same transaction as the session creation.
- `src/services/anchor-status.ts` and
  `src/services/withdrawal-status.ts` write status-transition audit rows
  transactionally with the persisted transition. Callback, completion, and
  worker-driven updates use these transition helpers.
- Related coverage: `tests/services/sep24-audit-1079.test.ts`,
  `tests/sep24-audit-vocabulary.test.ts`,
  `tests/services/sep24-status-tracking-enhanced.test.ts`, and
  `tests/sep24-status-sync.test.ts`.

## #1343 — Treasury multisig request validation

- `src/validations/treasury.ts` validates Stellar public keys with the shared
  checksum-aware schema, bounds signer weights and thresholds, rejects
  duplicate signers, enforces strict request objects, and parses XDR through
  `treasuryXdrSchema` before business logic runs.
- `src/routes/treasury-proposals.ts` and
  `src/routes/treasury-signatures.ts` use the shared request schemas and return
  the repository's structured validation errors.
- Related coverage: `tests/treasury-multisig-validation.test.ts`,
  `tests/validations/treasury-multisig-proposal-validation.test.ts`,
  `tests/routes/treasury-signatures-validation.test.ts`, and
  `src/routes/__tests__/treasury-proposal-validation.test.ts`.

## Validation performed for this change

- `node scripts/security/scan-malware.mjs .` — no findings.
- Tests, lint, and build were not run, and no dependencies were installed.
