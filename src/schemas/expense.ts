/**
 * Group expense and settlement validation schemas (#1095).
 *
 * The canonical Zod schemas live next to the domain rules they enforce:
 * expense creation and split allocation in `src/validations/expense.ts`, and
 * the settlement request bodies in `src/validations/settlement.ts`. This module
 * re-exports both from the schemas directory so routes, tests and the
 * `mergepay-web` contract have one stable import point for the ledger's
 * request shapes, in the same way `src/schemas/sep24.ts` does for SEP-24.
 *
 * Routes attach these with `validateRequest` (src/middleware/validate-request.ts)
 * so a malformed body is a structured `400 VALIDATION_ERROR` before the
 * handler reads the database or starts a transaction.
 */
export {
  SplitType,
  createExpenseSchema,
  updateExpenseSchema,
  type CreateExpenseInput,
  type UpdateExpenseInput,
} from "../validations/expense";

export {
  settleExpensePayloadSchema,
  settleExpenseBodySchema,
  freeformSettlementPayloadSchema,
  settlementConfirmPayloadSchema,
  settlementExecutePayloadSchema,
  type SettleExpensePayload,
  type FreeformSettlementPayload,
  type SettlementConfirmPayload,
  type SettlementExecutePayload,
} from "../validations/settlement";
