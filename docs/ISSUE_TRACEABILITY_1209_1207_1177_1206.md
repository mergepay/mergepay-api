# Issue traceability — #1209, #1207, #1177, #1206

Four open issues describe work that, for the most part, already landed on
`main` through earlier PRs without linking these issue numbers, so GitHub
never closed them — the same situation documented in
`docs/ISSUE_TRACEABILITY_1068_1069_1071_1072.md`. This document maps each
issue's acceptance criteria to the code and tests that satisfy it, calls out
the one genuine gap that was closed, and lists the new confirmation tests
added so each issue can be verified and closed without re-reading the whole
tree.

Verified on this branch: `npm run build` succeeds and `npm test` passes.

---

## #1209 — Stellar transaction submission service error handling and signature verification

Already substantially implemented. `src/services/stellar.ts` is the single
choke point for Horizon I/O (issue #845) and already does exactly what the
issue asks: verify the signed envelope against the unsigned intent before any
submission, then map whatever Horizon does into a structured, stable API
error.

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| Standardize signature verification against unsigned XDR intents before submitting signed envelopes | `verifySourceSignature()`, `hasValidSourceSignature()`, `validatePaymentTx()`, `verifySignedPaymentXdr()`, and `verifyMultisig()` all run before `submitToHorizon()`/`submitEnvelope()` is ever reached — `submitPayment()`, `submitMultisigPayment()`, and the treasury signature collector (`src/services/treasury-signatures.ts`) all parse and validate first, submit second |
| Map Horizon error responses into explicit, structured API errors | `submissionFailure()` (stellar.ts) routes every submission failure through `toProviderError()`/`mapHorizonError()` into a `ProviderError`/`AppError` with a stable `code`, HTTP `status`, and safe, allow-listed Stellar result codes — never the raw provider response or envelope bytes |
| Unit tests: valid signed XDR submission | `tests/stellar-horizon-retry.test.ts` ("submitSigned succeeds on the first attempt"), `tests/stellar-retry.test.ts` ("retries a transient 503 and returns the confirmed transaction hash"), and the new `tests/services/stellar-transaction-submission-1209.test.ts` |
| Unit tests: invalid signature detection | `tests/settlement-xdr-validation.test.ts` ("rejects an unsigned envelope", "rejects an envelope signed by someone other than the payer", "rejects an envelope signed for a different network"), `tests/xdr.test.ts`, `tests/treasury-signature-verification-1087.test.ts`, and the new `tests/services/stellar-transaction-submission-1209.test.ts` |
| Unit tests: Horizon timeout handling | `tests/stellar-retry.test.ts` ("retries timeout failures that leave the submission outcome indeterminate"), `tests/services/stellar-horizon-error-timeout-resilience.test.ts`, and the new `tests/services/stellar-transaction-submission-1209.test.ts` |

**What was added:** `tests/services/stellar-transaction-submission-1209.test.ts`
— a focused suite that drives the actual public entry point,
`stellar.submitPayment()`, through all three scenarios in one place (valid
submission, wrong-signer/unsigned rejection before any Horizon call, and a
Horizon call that never responds, mapped to a structured `AppError` after the
retry budget is spent). No production code changed for this issue; the
existing signature-verification and error-mapping implementation already met
the acceptance criteria.

---

## #1207 — Transactional audit logging for group member role modifications

Already fully implemented, under issue #876/#1283.

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| Use the transactional helper `logActionTx` inside Prisma transaction blocks | Both role-change handlers in `src/routes/groups.ts` — `PATCH /groups/:id/members/:memberId` and `POST /groups/:id/members/role` — call `logActionTx(tx, ...)` inside the same `prisma.$transaction` that performs the `groupMember.update`, so the audit row and the role change commit or roll back together |
| Correct action type | `AuditAction.GROUP_MEMBER_ROLE_CHANGE` (`"group.member_role_change"`, defined in `src/services/audit-actions.ts`) |
| Metadata captures target member id, group id, and role transition | Both handlers pass `groupId`, `resourceId` (the target user id), and `metadata: { targetUserId, previousRole, newRole }` |
| No sensitive tokens/credentials exposed | `logActionTx` metadata never includes private keys, tokens, or signed envelopes; `sanitizeAuditMetadata` strips anything that slips through |
| Tests verifying role updates write to `audit_logs` | `tests/services/group-member-role-audit.test.ts` and `tests/routes/group-member-role.test.ts` assert the exact `auditLog.create` call (action, actor, target, before/after roles), including the idempotent no-op case (unchanged role writes no audit row) and the rollback case (a failing audit write rolls the role change back) |

**What was added:** no production code change was needed. The new
`tests/routes/group-member-management-validation-1177.test.ts` (added for
#1177 below) includes one assertion per member-mutation route confirming each
records `group.member_role_change`, as an additional cross-route check next
to the existing dedicated audit suites.

---

## #1177 — Standardize Zod validation and error formatting across group member management endpoints

Partially implemented: centralized Zod schemas already existed
(`src/schemas/groups.ts`, issue #707) and every validation failure already
rendered through the same `400 VALIDATION_ERROR` envelope
(`src/plugins/error-handler.ts`), regardless of whether a route parsed with
`schema.parse()` inline or through the `validateRequest` preHandler hook. The
gap was wiring consistency: `DELETE /groups/:id/members/:memberId` validated
through the shared `validateRequest` preHandler, while `PATCH
/groups/:id/members/:memberId` and `POST /groups/:id/members/role` parsed the
same schemas by hand inside the handler (and the `DELETE` handler then
re-parsed its already-validated params a second time).

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| All group member endpoints use centralized Zod schemas for params/body | `groupMemberParamsSchema`, `groupParamsSchema`, `memberRoleSchema`, and `changeMemberRoleSchema` (`src/schemas/groups.ts`) — now wired identically via `validateRequest` on all three mutation routes |
| Validation errors return consistent structured responses | Confirmed directly for all three routes in the new test file (same `400`, `error.code === "VALIDATION_ERROR"`, `error.details` shape) |
| Audit logs correctly record member role changes/removals | See #1207 above and `tests/group-member-removal.test.ts` |

**What was changed:**
- `src/routes/groups.ts` — `PATCH /groups/:id/members/:memberId` and `POST
  /groups/:id/members/role` now validate params/body through the shared
  `validateRequest({ params, body })` preHandler (the same hook `DELETE`
  already used), instead of calling `.parse()` inline. `groupAccessPlugin`
  (`src/plugins/group-access.ts`) already reorders any `validateRequest` hook
  to run after the group-admin guard regardless of array position, so
  authorization still happens first. The `DELETE` handler's redundant second
  `.parse()` of its already-validated params was removed.
- `src/schemas/groups.ts` — exported `MemberRoleInput` and
  `ChangeMemberRoleInput` types (inferred from the existing schemas) so the
  route handlers can read `req.body` with a type assertion instead of
  re-deriving the type from a second parse, matching the convention already
  used elsewhere in the file (e.g. `RecalculateGroupBalanceBody`).
- `tests/routes/group-member-management-validation-1177.test.ts` (new) —
  asserts the three member-mutation routes reject an invalid role, an
  unexpected field, a missing `userId`, and an oversized `memberId` with the
  identical `400 VALIDATION_ERROR` envelope, and that a valid request on each
  route still succeeds and audits `group.member_role_change`.

No behavioural change: the same schemas validated the same payloads before
and after this change, through the same central error handler. This is a
consistency/maintainability fix, not a bug fix.

---

## #1206 — Zod validation and unit tests for treasury multisig transaction proposal endpoints

Already fully implemented, mostly under issues #402, #657, and #1080.

| Acceptance criterion | Where it is satisfied |
| --- | --- |
| Zod schema for treasury transaction proposal creation | `treasuryTxProposalCreateSchema` (`src/validations/treasury.ts`) — strict, validates `treasuryId`/legacy `groupId` alias, a parseable `xdr` (`treasuryXdrSchema`, which checks base64 + Stellar envelope decodability), and a bounded optional `description` |
| Zod schema for the signing endpoint | `treasurySignatureSubmitSchema` — strict, `signedXdr` only, so a co-signer cannot smuggle key material into the request |
| Zod schema for rejection | `treasuryProposalRejectSchema` — strict, bounded optional `reason` |
| Wired into Fastify route definitions | `src/routes/treasury-multisig.ts`: `POST /treasury/propose` uses `validateTreasuryTxProposalCreateRequest` (a `validateRequest` preHandler) before the handler runs; `POST /treasury/:id/sign` and `POST /treasury/:id/reject` parse their schemas directly. The collection-style equivalents in `src/routes/treasury-signatures.ts` apply the same schemas |
| Signer public keys, multi-sig weight thresholds | A second, dedicated schema — `treasuryMultisigProposalPayloadSchema` (issue #874) — validates `signers` (bounded roster, closed-enum weights, no duplicate keys) and `threshold` for the server-built proposal flow; `treasurySignerConfigSchema` (`src/validations/treasury.ts`) validates signer/threshold configuration changes |
| Tests: valid payloads | `tests/validations/treasury-proposal.test.ts`, `tests/treasury-multisig-validation.test.ts` |
| Tests: missing required fields | `tests/validations/treasury-proposal.test.ts` ("rejects a payload with no treasury id at all", "rejects a payload without an xdr"), `tests/treasury-multisig-routes.test.ts` ("rejects a body with no XDR at all", "rejects a body that names no treasury") |
| Tests: malformed XDR strings | `tests/validations/treasury-proposal.test.ts` ("rejects a malformed xdr", "rejects input that is not base64", "rejects a corrupted envelope that is still canonical base64"), `tests/treasury-multisig-routes.test.ts` ("rejects an XDR that does not decode") |
| `npm run build` / `npm test` | Both pass on this branch |

**What was added:** nothing — no gap was found against this issue's
acceptance criteria. Documented here rather than padded with a duplicate test
file, per the "don't pad with fake changes" guidance for issues that are
already fully satisfied.
