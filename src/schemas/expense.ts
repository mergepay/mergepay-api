/**
 * Expense split validation schemas.
 *
 * The canonical Zod schema for group expense creation and split allocation
 * lives in `src/validations/expense.ts`. This module re-exports it from the
 * schemas directory so routes and callers have one stable import point, in the
 * same way `src/schemas/sep24.ts` does for SEP-24 validation.
 */
export {
  SplitType,
  createExpenseSchema,
  updateExpenseSchema,
  type CreateExpenseInput,
  type UpdateExpenseInput,
} from "../validations/expense";
