import { describe, expect, it } from "vitest";
import { Keypair, WebAuth } from "@stellar/stellar-sdk";
import { sep10VerifyRequestSchema } from "../src/validations/sep10";

describe("SEP-10 verification payload validation (#1222)", () => {
  const server = Keypair.random();
  const client = Keypair.random();
  const network = "Test SDF Network ; September 2015";
  const challenge = WebAuth.buildChallengeTx(
    server, client.publicKey(), "mergepay.example", 300, network, "auth.mergepay.example"
  );

  it("accepts a well-formed challenge transaction", () => {
    expect(sep10VerifyRequestSchema.safeParse({ transaction: challenge }).success).toBe(true);
  });

  it.each([
    {},
    { transaction: "" },
    { transaction: "not base64!" },
    { transaction: "AAAA" },
    { transaction: challenge, extra: "unexpected" },
    { transaction: challenge, clientDomain: "not a domain" },
  ])("rejects invalid request data before Stellar verification", (payload) => {
    expect(sep10VerifyRequestSchema.safeParse(payload).success).toBe(false);
  });

  it("rejects invalid signer and home domain at SDK verification", () => {
    expect(() => WebAuth.readChallengeTx(challenge, server.publicKey(), network, "other.example", "auth.mergepay.example")).toThrow();
    expect(() => WebAuth.verifyChallengeTxSigners(challenge, server.publicKey(), network, [client.publicKey()], "mergepay.example", "auth.mergepay.example")).toThrow();
  });

  it("rejects an unconfigured signing key", () => {
    const stranger = Keypair.random();
    const signed = WebAuth.buildChallengeTx(server, client.publicKey(), "mergepay.example", 300, network, "auth.mergepay.example");
    expect(() => WebAuth.verifyChallengeTxSigners(signed, server.publicKey(), network, [stranger.publicKey()], "mergepay.example", "auth.mergepay.example")).toThrow();
  });
});
