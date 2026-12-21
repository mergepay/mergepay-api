/**
 * Focused helpers for mergepay-api issues #1248-#1251.
 */
import { z } from "zod";

/** #1248: migration health result with explicit exit codes. */
export const MIGRATION_EXIT = { ok: 0, drift: 2, error: 3 } as const;

export function migrationHealth(drift: readonly string[]): {
  exitCode: number;
  details: string[];
} {
  return drift.length === 0
    ? { exitCode: MIGRATION_EXIT.ok, details: ["migrations in sync"] }
    : {
        exitCode: MIGRATION_EXIT.drift,
        details: drift.map((item) => `drift: ${item}`),
      };
}

/** #1249: SEP-24 deposit-limit request validation. */
export const depositLimitsSchema = z.object({
  asset_code: z.string().regex(/^[A-Z0-9]{1,12}$/),
  account: z.string().regex(/^G[A-Z2-7]{55}$/),
});

export type DepositLimitsRequest = z.infer<typeof depositLimitsSchema>;

/** #1250: proposals past expiry move to EXPIRED exactly once. */
export function expireProposals<T extends { id: string; expiresAt: number; status: string }>(
  proposals: readonly T[],
  now: number,
): T[] {
  return proposals
    .filter((p) => p.status === "PENDING" && p.expiresAt <= now)
    .map((p) => ({ ...p, status: "EXPIRED" }));
}

/** #1251: per-identity rate-limit config for expense creation. */
export const EXPENSE_RATE_LIMIT = {
  max: 20,
  timeWindow: "1 minute",
  keyGenerator: (userId: string, ip: string) => `${userId}:${ip}`,
} as const;
