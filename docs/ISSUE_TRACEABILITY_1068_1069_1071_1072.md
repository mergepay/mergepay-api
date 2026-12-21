# Issue traceability — #1068, #1069, #1071, #1072

Four open issues describe work that landed on `main` through earlier PRs without
linking the issue numbers, so GitHub never closed them. This document maps each
issue's acceptance criteria to the code and tests that satisfy it, so
maintainers can verify and close without re-reading the whole tree.

Verified on `main` at the time of writing: `npm run build` succeeds and
`npm test` passes (344 files, 6255 tests, 22 skipped).

---

## #1068 — Rate limiting for sensitive group expense settlement endpoints

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| Rate limiting configured for settlement submission endpoints in `src/routes/settlements.ts` | `settlements.ts` applies three named policies: `settlementCreate` on `POST /expenses/:id/settle` and `POST /groups/:id/settlements`, `settlementConfirm` on `POST /settlements/:id/confirm`, and `settlementExecute` on `POST /settlements/execute`. The numbers live in `src/lib/rate-limit.ts` and are read from `src/config.ts` (`RATE_LIMIT_SETTLEMENT_*_MAX` and `*_WINDOW_MS`, default 20 requests per 60 s). |
| Window and threshold suitable for financial submissions | Each policy has its own bucket, keyed by the authenticated user (`user-or-ip`), and runs on `preHandler`; each budget is strictly tighter than the global default and separate from the other two |
| Standard rate limit headers | `src/plugins/rate-limit.ts` sets `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`, and `retry-after` on responses |
| Clear 429 response body | `errorResponseBuilder` in `src/plugins/rate-limit.ts` returns an `AppError` with status 429 and code `RATE_LIMITED`, rendering the standard error envelope (`code`, `message`, `requestId`, `retryAfter`) through `src/plugins/error-handler.ts` |
| Unit tests for settlement route enforcement | `tests/rate-limit-sensitive-routes.test.ts` exhausts every settlement route and asserts the headers and `RATE_LIMITED` envelope; `tests/rate-limit-headers.test.ts`, `tests/rate-limit-policies.test.ts`, and `tests/rate-limit-wiring.test.ts` assert the policy numbers, buckets, and route wiring |

---

## #1069 — Database migration health check for Prisma schema synchronization

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| Detect schema drift and unapplied migrations reliably | `src/lib/migration-health.ts` — `checkMigrationHealth()` runs `prisma validate`, parses `prisma migrate status` for pending and failed migrations, and runs `prisma migrate diff --exit-code` against `prisma/schema.prisma`; `findInvalidMigrations()` rejects malformed migration folders |
| Clear, actionable console logging | `formatHealthReport()` prints a human-readable report; drift output includes the reconciling SQL and the next steps (`extractDriftSql`, `summarizeDriftDiagnostics`). `--json` gives CI a machine-readable report. `redactSecrets()` removes database credentials from output |
| Stable CLI entry point and npm scripts | `scripts/check-migration-health.ts` re-exports the library and runs `runMigrationHealthCli()`; used by `npm run migrate:health`, `npm run prisma:status`, and `npm run db:migration-health`, which are documented in `docs/CI_DATABASE_MIGRATION_CHECKS.md` |
| Tests | `tests/scripts/check-migration-health.test.ts`, `tests/scripts/check-migration-health-cli-1078.test.ts`, `tests/scripts/check-migration-health-drift-1118.test.ts`, and `tests/scripts/migration-health-files-1125.test.ts` |

---

## #1071 — Zod request validation for SEP-24 deposit and withdrawal endpoints

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| Dedicated Zod schemas for SEP-24 deposit and withdrawal requests | `src/validations/sep24.ts` — `sep24DepositRequestSchema`, `sep24WithdrawRequestSchema`, and `sep24InteractiveRequestSchema`, all strict: unknown fields are rejected. They check asset code shape, Stellar amount precision, checksum-valid public keys, memo/memoType pairing, refund memo pairing, and bound free-form metadata |
| Applied at every SEP-24 entry point | `src/routes/sep24.ts` parses the deposit and withdrawal bodies, query, and callback payloads; `src/routes/anchors.ts` uses the same schemas for the interactive start, session, and completion routes; `src/routes/withdraw.ts` uses `sep24WithdrawalRequestBodySchema` and `sep24WithdrawalParamsSchema` |
| Structured 400 on invalid input | Parsed with `ZodError`, which the central handler in `src/plugins/error-handler.ts` turns into `400 VALIDATION_ERROR` with field-level `details` and `issues` |
| Tests | `tests/sep24-deposit-withdraw-validation-923.test.ts`, `tests/sep24-request-validation.test.ts`, `tests/sep24-init-validation.test.ts`, `tests/sep24-validation.test.ts`, `tests/sep24-validation-middleware.test.ts`, `tests/sep24-standard-validation-envelope.test.ts`, and `tests/sep24-query-body-validation-1088.test.ts` |

---

## #1072 — Audit logging for treasury multisig proposal creation and signing

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| Audit writes in proposal creation endpoints | `src/services/treasury-proposals.ts` calls `auditMultisigActionTx()` inside the `prisma.$transaction` that creates the proposal, with `AuditAction.TREASURY_PROPOSAL_CREATED` |
| Audit writes in signing endpoints | The same service writes `AuditAction.TREASURY_PROPOSAL_SIGNED` in the transaction that persists a signature, and `AuditAction.TREASURY_PROPOSAL_SUBMITTED` when the merged envelope is submitted |
| Correct action identifiers | `src/services/audit-actions.ts` defines `treasury.proposal.created`, `treasury.proposal.signed`, `treasury.proposal.submitted`, `treasury.proposal.expired`, and `treasury.proposal.failed` |
| Rollback if audit logging fails | Audit rows are written on the caller's `Prisma.TransactionClient`; `auditMultisigActionTx()` rejects when the insert fails, so the mutation and the audit row commit or roll back together |
| Tests | `src/routes/__tests__/treasury-audit.test.ts` (created, signed, and submitted actions, plus the rejection path), `tests/treasury-multisig-audit.test.ts`, `tests/treasury-multisig-audit-logging.test.ts`, `tests/treasury-proposal-audit-assertions.test.ts`, and `tests/treasury-proposal-create-audit-zod-1287.test.ts` |
