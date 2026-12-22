/**
 * Compatibility re-export for the correlation-ID middleware.
 *
 * The implementation now lives in `src/middleware/correlation.ts` (issue
 * #1101). Existing imports keep working through this module.
 */
export {
  default,
  REQUEST_ID_HEADER,
  CORRELATION_ID_HEADER,
  resolveIncomingRequestId,
  correlationIdFor,
} from "../middleware/correlation";
