/**
 * Fastify request validation middleware for SEP-24 deposit and withdrawal flows (#631).
 *
 * Enforces strict input validation on incoming query parameters and JSON bodies
 * using Zod before invoking underlying business logic or communicating with
 * the Stellar anchor service layer.
 */
import type { preHandlerHookHandler } from "fastify";
import { validateRequest } from "./validate-request";
import {
  sep24AnchorsListQuerySchema,
  sep24DepositRequestSchema,
  sep24InitQuerySchema,
  sep24NoParamsSchema,
  sep24SessionQuerySchema,
  sep24TransactionHistoryQuerySchema,
  sep24TransactionStatusQuerySchema,
  sep24WithdrawalParamsSchema,
  sep24WithdrawalRequestBodySchema,
  sep24WithdrawRequestSchema,
} from "../validations/sep24";
import { signedXdrRequestSchema } from "../validations/stellar-transaction";

/**
 * Validation middleware for SEP-24 deposit endpoints.
 * Validates empty path params, optional init query parameters, and strict deposit request body.
 */
export const validateSep24DepositMiddleware: preHandlerHookHandler = validateRequest({
  params: sep24NoParamsSchema,
  query: sep24InitQuerySchema,
  body: sep24DepositRequestSchema,
});

/**
 * Validation middleware for SEP-24 withdrawal endpoints.
 * Validates empty path params, optional init query parameters, and strict withdrawal request body (with required amount).
 */
export const validateSep24WithdrawMiddleware: preHandlerHookHandler = validateRequest({
  params: sep24NoParamsSchema,
  query: sep24InitQuerySchema,
  body: sep24WithdrawRequestSchema,
});

/**
 * Validation middleware for `POST /withdraw` (#1324).
 */
export const validateSep24WithdrawalCreateMiddleware: preHandlerHookHandler = validateRequest({
  params: sep24NoParamsSchema,
  query: sep24InitQuerySchema,
  body: sep24WithdrawalRequestBodySchema,
});

/**
 * Validation middleware for `POST /withdraw/:id/confirm` (#1324).
 */
export const validateSep24WithdrawalConfirmMiddleware: preHandlerHookHandler = validateRequest({
  params: sep24WithdrawalParamsSchema,
  query: sep24SessionQuerySchema,
  body: signedXdrRequestSchema,
});

/**
 * Validation middleware for SEP-24 single transaction status query (`GET /api/sep24/transaction`) (#1330).
 */
export const validateSep24TransactionQueryMiddleware: preHandlerHookHandler = validateRequest({
  params: sep24NoParamsSchema,
  query: sep24TransactionStatusQuerySchema,
});

/**
 * Validation middleware for SEP-24 deposit/withdrawal transaction list queries (`GET /api/sep24/transactions`) (#1330).
 */
export const validateSep24TransactionsQueryMiddleware: preHandlerHookHandler = validateRequest({
  params: sep24NoParamsSchema,
  query: sep24TransactionHistoryQuerySchema,
});

/**
 * Validation middleware for listing configured SEP-24 anchors (`GET /anchors`) (#1330).
 */
export const validateSep24AnchorsListMiddleware: preHandlerHookHandler = validateRequest({
  params: sep24NoParamsSchema,
  query: sep24AnchorsListQuerySchema,
});

/**
 * Factory for creating custom SEP-24 request validation middlewares.
 */
export function createSep24ValidationMiddleware(kind: "deposit" | "withdrawal"): preHandlerHookHandler {
  return kind === "deposit" ? validateSep24DepositMiddleware : validateSep24WithdrawMiddleware;
}
