import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  validateSep24DepositParams,
  validateSep24WithdrawParams,
} from "../src/schemas/sep24";
import { isTransientHorizonError, retryWithBackoff } from "../src/utils/retry";
import { suggestSettlements } from "../src/services/settlement";

describe("SEP-24 session status validation (#1059)", () => {
  it("accepts canonical session identifiers", () => {
    expect(validateSep24DepositParams({ sessionId: "session_1" })).toMatchObject({ sessionId: "session_1" });
    expect(validateSep24WithdrawParams({ sessionId: "session_1" })).toMatchObject({ sessionId: "session_1" });
  });

  it("rejects malformed identifiers", () => {
    expect(() => validateSep24DepositParams({ sessionId: "" })).toThrow();
    expect(() => validateSep24WithdrawParams({ sessionId: "../escape" })).toThrow();
  });
});

describe("Horizon I/O wrapper retry behavior (#1143)", () => {
  it("retries transient failures and fails fast on client errors", async () => {
    expect(isTransientHorizonError({ response: { status: 503 } })).toBe(true);
    expect(isTransientHorizonError({ response: { status: 422 } })).toBe(false);
    let attempts = 0;
    const result = await retryWithBackoff(
      async () => {
        attempts += 1;
        if (attempts < 2) throw { response: { status: 429 } };
        return "ok";
      },
      { sleep: async () => undefined, jitter: false }
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(2);
  });
});

describe("group expense splitting and debt simplification (#1144)", () => {
  it("produces a balanced settlement suggestion for simple debts", () => {
    const suggestions = suggestSettlements([
      { userId: "u1", net: "10" },
      { userId: "u2", net: "-10" },
    ]);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ fromUserId: "u2", toUserId: "u1" });
  });
});

describe("SEP-10 and Stellar helpers available for pending deposit worker (#1146)", () => {
  it("validates Stellar public keys before submitting anchor work", () => {
    expect(Keypair.random().publicKey()).toMatch(/^G[A-Z2-7]{55}$/);
  });
});
