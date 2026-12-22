# Issue traceability — #1167, #1170, #1217, #1232

The implementation and focused tests for these requests are already present
on `main`; the issues remain open because their earlier implementation PRs did
not reference these issue numbers. This document maps each acceptance criterion
to the existing code and tests so the work can be verified without duplicating
production logic or adding redundant suites.

## #1167 — Group member validation and role updates

| Acceptance criterion | Existing implementation |
| --- | --- |
| Validate role updates and member-removal requests with Zod | `src/schemas/groups.ts` defines strict `memberRoleSchema` and `changeMemberRoleSchema`; `groupMemberParamsSchema` validates group and member identifiers for updates and removal. Removal has no request body, so its path parameters are its complete request payload. |
| Validate at the route boundary | `src/routes/groups.ts` uses `validateRequest` on the PATCH role alias, POST role endpoint, and DELETE removal endpoint before their handlers run. |
| Restrict role changes/removals to admins | The mutation routes use `requireGroupAdmin`; role updates re-check admin membership inside the transaction. |
| Audit role changes and removals | Role updates write `group.member_role_change`; removal is handled by `removeGroupMember`, which records `group.member_remove`. |
| Reject malformed roles and missing member identifiers | `tests/routes/group-member-management-validation-1177.test.ts` covers invalid roles, missing `userId`, unexpected fields, and malformed member IDs. `tests/routes/group-member-role.test.ts`, `tests/services/group-member-role-audit.test.ts`, and `tests/group-member-removal.test.ts` cover authorization and audit behavior. |

## #1170 — Treasury multisig proposal and signature tests

| Acceptance criterion | Existing implementation |
| --- | --- |
| Test proposal creation, signature collection, threshold checks, and submission | `tests/services/treasury.test.ts` exercises `treasurySignaturesService` with mocked Prisma and Stellar submission, while building and verifying real transaction XDRs with the Stellar SDK. |
| Verify signature aggregation and thresholds | Tests cover below-threshold and exact-threshold cases, cumulative signatures, duplicate signatures, and merged submission XDRs. |
| Reject unsigned/invalid XDR and unauthorized signers | Tests cover signed proposal input, source mismatch, invalid signatures, non-admin signers, and signers without on-chain weight. |
| Run offline without a live database or Horizon | Prisma and `stellar.submitSigned` are mocked in the suite; no live database or Horizon connection is required. |

## #1217 — SEP-24 status validation and error handling

| Acceptance criterion | Existing implementation |
| --- | --- |
| Validate status query identifiers with Zod | `src/validations/sep24.ts` defines a required, bounded, strict `sep24TransactionQuerySchema` and an opaque identifier schema. |
| Return structured errors for malformed or unknown identifiers | `src/routes/sep24.ts` parses the query before lookup, returns the standard `VALIDATION_ERROR` response for missing, malformed, or unexpected query fields, and returns `NOT_FOUND` when no caller-owned transaction matches. |
| Keep status reads isolated from anchor I/O | The status route reads the stored session and status history; it does not call Horizon or the anchor. |
| Test valid, missing, malformed, and unknown identifiers | `tests/sep24-transaction-status.test.ts` covers the successful status response, unauthenticated access, malformed/missing query values, unknown query fields, and transactions that do not match the caller. |

## #1232 — SEP-10 rate limiting and structured errors

| Acceptance criterion | Existing implementation |
| --- | --- |
| Apply dedicated limits to challenge and verification | `src/lib/rate-limit.ts` defines independent `authChallenge` and `authVerify` policies; `src/routes/auth.ts` applies them to `/auth/challenge` and `/auth/verify`. |
| Standardize malformed, expired, and invalid-signature errors | `src/validations/sep10.ts` validates incoming requests; the verification handler classifies service failures into stable structured errors, including `CHALLENGE_EXPIRED` and `INVALID_SIGNATURE`. |
| Verify 429 responses and headers | `tests/integration/sep10-auth-rate-limit.test.ts` exhausts each configured budget and checks 429 responses, rate-limit headers, `Retry-After`, and the error body. `tests/sep10-auth-error-handling.test.ts` covers malformed requests and challenge-verification errors. |
