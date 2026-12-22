/**
 * Confirmation tests for Issue #1213: refined rate-limit configuration for
 * public treasury multisig proposal endpoints.
 *
 * `src/lib/rate-limit.ts` already defines `treasuryPropose` (proposal
 * creation) and `treasurySubmit` (signature posting) as their own policies,
 * distinct from the global bucket and from each other, keyed by the
 * authenticated user (falling back to IP), and `src/routes/treasury*.ts`
 * apply them via `rateLimited(...)` on every treasury proposal
 * creation/signing/rejection route (see tests/rate-limit-wiring.test.ts for
 * the full route -> policy audit, and tests/rate-limit-policies.test.ts /
 * tests/routes/treasury-multisig-rate-limiting.test.ts for 429 behaviour
 * under simulated bursts).
 *
 * These tests pin the specific acceptance criteria from #1213 at the policy
 * level, as a fast, isolated regression guard:
 *  - proposal creation and signature posting have distinct thresholds;
 *  - both are keyed by authenticated user id (falling back to IP), not the
 *    global bucket;
 *  - both sit in their own prefix, separate from treasuryConfig and from
 *    each other, and from the global policy.
 */
import { describe, it, expect } from "vitest";
import { rateLimitPolicies } from "../rate-limit";

describe("treasury proposal/signature rate-limit policies (#1213)", () => {
  const policies = rateLimitPolicies();

  it("proposal creation (treasuryPropose) and signature posting (treasurySubmit) are configured as distinct policies", () => {
    expect(policies.treasuryPropose).toBeDefined();
    expect(policies.treasurySubmit).toBeDefined();
    expect(policies.treasuryPropose.prefix).not.toBe(policies.treasurySubmit.prefix);
  });

  it("proposal creation and signature posting use distinct numeric thresholds, tailored apart from one global limit", () => {
    // Distinct *configuration*, not necessarily distinct live values if an
    // operator happened to set them equal — but the defaults baked into
    // src/config.ts intentionally differ (20 vs 30 per minute).
    expect(policies.treasuryPropose.max).not.toBe(policies.treasurySubmit.max);
  });

  it("both treasury proposal policies are keyed by the authenticated user (falling back to IP), not strictly IP", () => {
    expect(policies.treasuryPropose.keyBy).toBe("user-or-ip");
    expect(policies.treasurySubmit.keyBy).toBe("user-or-ip");
  });

  it("both run on preHandler, so the authenticated user is resolved before the bucket is keyed", () => {
    expect(policies.treasuryPropose.hook).toBe("preHandler");
    expect(policies.treasurySubmit.hook).toBe("preHandler");
  });

  it("treasury proposal policies are separate from the signer-configuration policy", () => {
    expect(policies.treasuryPropose.prefix).not.toBe(policies.treasuryConfig.prefix);
    expect(policies.treasurySubmit.prefix).not.toBe(policies.treasuryConfig.prefix);
  });

  it("treasury proposal policies are separate from the global policy", () => {
    expect(policies.treasuryPropose.prefix).not.toBe(policies.global.prefix);
    expect(policies.treasurySubmit.prefix).not.toBe(policies.global.prefix);
  });

  it("every treasury policy has a positive max and timeWindow", () => {
    for (const name of ["treasuryPropose", "treasurySubmit", "treasuryConfig"] as const) {
      expect(policies[name].max).toBeGreaterThan(0);
      expect(policies[name].timeWindow).toBeGreaterThan(0);
    }
  });
});
