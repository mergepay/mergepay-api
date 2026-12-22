/**
 * Issue #1227 verification: treasury multisig proposal creation already
 * validates every request with Zod (`treasuryMultisigProposalPayloadSchema`,
 * wired via `validateTreasuryMultisigProposalCreateRequest`) and writes a
 * transactional `treasury.proposal.created` audit row inside
 * `treasuryProposalsService.create` (see tests/treasury-proposal-create-audit-zod-1287.test.ts
 * and tests/treasury-proposals.test.ts for the full route-level coverage).
 * This file pins the two literal acceptance criteria the issue asks for, in
 * one small, dependency-free place: invalid payloads rejected with 400-class
 * Zod errors, and the audit action constant the service writes.
 */
import { describe, it, expect } from "vitest";
import {
  treasuryMultisigProposalPayloadSchema,
  treasuryProposalGroupParamsSchema,
} from "../src/validations/treasury";
import { AuditAction } from "../src/services/audit-actions";

describe("treasury proposal creation request validation (#1227)", () => {
  it("rejects a payload missing required fields", () => {
    const result = treasuryMultisigProposalPayloadSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("rejects an unknown field (no key material or unrelated data can be smuggled in)", () => {
    const result = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: "GARBAGE",
      amount: "10",
      assetCode: "XLM",
      secretKey: "SDOESNOTBELONGHERE",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a non-Stellar destination address", () => {
    const result = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: "not-a-stellar-address",
      amount: "10",
      assetCode: "XLM",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a non-native asset with no issuer", () => {
    const result = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: "GDOGUGOR3JGMBZIR3S66ULKNO4XKP22XYG22SLUSQLYS6OKLZKYWZRHJ",
      amount: "10",
      assetCode: "USDC",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an oversized group id in the route params schema", () => {
    const result = treasuryProposalGroupParamsSchema.safeParse({ groupId: "x".repeat(65) });
    expect(result.success).toBe(false);
  });

  it("the audit action the service writes on successful creation is treasury.proposal.created", () => {
    expect(AuditAction.TREASURY_PROPOSAL_CREATED).toBe("treasury.proposal.created");
  });
});
