/**
 * Issue #1230 verification: SEP-24 interactive deposit/withdrawal callback
 * and anchor status query endpoints already run strict Zod validation
 * (`sep24CallbackSchema`, `sep24CallbackQuerySchema`,
 * `sep24CallbackTransactionSchema` in src/schemas/sep24.ts, StrKey-checksum
 * `sep24AccountSchema`/`stellarPublicKeySchema` and a 64-hex-char
 * `sep24StellarTransactionHashSchema` in src/validations/sep24.ts) before
 * any anchor transaction service code runs — see
 * src/routes/sep24.ts:398-401, src/routes/webhooks.ts:142-154 and
 * src/routes/anchors.ts:431-433, each of which `.parse()`s the callback
 * before calling `applySep24Callback`. Full route-level coverage already
 * exists in tests/sep24-callback-validation.test.ts and
 * tests/validations/sep24-callback.test.ts; this file pins the three
 * literal acceptance-criteria cases the issue calls out by name: a missing
 * transaction id, an invalid Stellar public key, and a malformed asset code.
 */
import { describe, it, expect } from "vitest";
import {
  sep24CallbackSchema,
  sep24AccountSchema,
  sep24AssetCodeShapeSchema,
  sep24StellarTransactionHashSchema,
} from "../src/schemas/sep24";

describe("SEP-24 callback payload validation (#1230)", () => {
  it("rejects a callback with no transaction id anywhere in the payload", () => {
    const result = sep24CallbackSchema.safeParse({ status: "completed" });
    expect(result.success).toBe(false);
  });

  it("accepts a callback carrying id/status at the top level", () => {
    const result = sep24CallbackSchema.safeParse({ id: "tx_1", status: "completed" });
    expect(result.success).toBe(true);
  });

  it("accepts a callback carrying id/status nested under transaction", () => {
    const result = sep24CallbackSchema.safeParse({
      transaction: { id: "tx_1", status: "pending_user_transfer_start" },
    });
    expect(result.success).toBe(true);
  });

  it("rejects a malformed stellar_transaction_id (not 64 hex chars)", () => {
    const result = sep24CallbackSchema.safeParse({
      transaction: {
        id: "tx_1",
        status: "completed",
        stellar_transaction_id: "not-a-real-hash",
      },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an invalid Stellar public key for the account schema", () => {
    const result = sep24AccountSchema.safeParse("not-a-valid-g-address");
    expect(result.success).toBe(false);
  });

  it("accepts a valid, checksummed Stellar public key", () => {
    const result = sep24AccountSchema.safeParse(
      "GDOGUGOR3JGMBZIR3S66ULKNO4XKP22XYG22SLUSQLYS6OKLZKYWZRHJ"
    );
    expect(result.success).toBe(true);
  });

  it("rejects a malformed asset code (too long, non-alphanumeric)", () => {
    expect(sep24AssetCodeShapeSchema.safeParse("THIS-CODE-IS-WAY-TOO-LONG").success).toBe(false);
    expect(sep24AssetCodeShapeSchema.safeParse("US$D").success).toBe(false);
  });

  it("accepts standard 3-12 character alphanumeric asset codes", () => {
    expect(sep24AssetCodeShapeSchema.safeParse("USDC").success).toBe(true);
    expect(sep24AssetCodeShapeSchema.safeParse("XLM").success).toBe(true);
  });

  it("validates a bare stellar transaction hash independently (64 hex chars)", () => {
    expect(sep24StellarTransactionHashSchema.safeParse("a".repeat(64)).success).toBe(true);
    expect(sep24StellarTransactionHashSchema.safeParse("a".repeat(63)).success).toBe(false);
    expect(sep24StellarTransactionHashSchema.safeParse("z".repeat(64)).success).toBe(false);
  });
});
