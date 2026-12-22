/**
 * Issue #1065 — shared SEP-24 interactive completion helper.
 *
 * Deposit and withdrawal completion both fetch the anchor's stellar.toml,
 * exchange the signed SEP-10 challenge for an anchor token, and start the
 * interactive flow. These tests pin that shared helper's request order and
 * the deposit/withdrawal routing so the two flows cannot drift apart.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { config } from "../../src/config";

const h = vi.hoisted(() => ({
  getToml: vi.fn(),
  getToken: vi.fn(),
  startInteractive: vi.fn(),
}));

vi.mock("../../src/services/anchor", async (importActual) => {
  const actual =
    await importActual<typeof import("../../src/services/anchor")>();
  return {
    ...actual,
    anchorService: {
      ...actual.anchorService,
      getToml: h.getToml,
      getToken: h.getToken,
      startInteractive: h.startInteractive,
    },
  };
});

import { completeSep24Interactive } from "../../src/services/sep24";

const account = Keypair.random().publicKey();
const signedXdr = "signed-sep10-challenge-xdr";

beforeEach(() => {
  vi.clearAllMocks();
  h.getToml.mockResolvedValue({
    homeDomain: config.ANCHOR_HOME_DOMAIN,
    webAuthEndpoint: "https://anchor.test/auth",
    transferServerSep24: "https://anchor.test/sep24",
    signingKey: "anchor-signing-key",
    assets: [{ code: "USDC", issuer: config.STABLE_ASSET_ISSUER }],
  });
  h.getToken.mockResolvedValue("anchor-jwt-token");
  h.startInteractive.mockResolvedValue({
    url: "https://anchor.test/interactive/tx_1",
    id: "tx_1",
  });
});

describe("completeSep24Interactive", () => {
  it("exchanges the signed challenge and starts a deposit interactive flow", async () => {
    const result = await completeSep24Interactive({
      signedXdr,
      kind: "deposit",
      assetCode: "USDC",
      account,
    });

    expect(h.getToml).toHaveBeenCalledWith(config.ANCHOR_HOME_DOMAIN);
    expect(h.getToken).toHaveBeenCalledWith(
      "https://anchor.test/auth",
      signedXdr
    );
    expect(h.startInteractive).toHaveBeenCalledWith({
      transferServer: "https://anchor.test/sep24",
      token: "anchor-jwt-token",
      kind: "deposit",
      assetCode: "USDC",
      account,
    });
    expect(result).toEqual({
      token: "anchor-jwt-token",
      interactive: {
        url: "https://anchor.test/interactive/tx_1",
        id: "tx_1",
      },
    });
  });

  it("uses the same flow for a withdrawal", async () => {
    await completeSep24Interactive({
      signedXdr,
      kind: "withdrawal",
      assetCode: "USDC",
      account,
    });

    expect(h.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "withdrawal", assetCode: "USDC", account })
    );
  });

  it("does not start the interactive flow when the token exchange fails", async () => {
    h.getToken.mockRejectedValueOnce(new Error("invalid challenge"));

    await expect(
      completeSep24Interactive({
        signedXdr,
        kind: "deposit",
        assetCode: "USDC",
        account,
      })
    ).rejects.toThrow("invalid challenge");

    expect(h.startInteractive).not.toHaveBeenCalled();
  });
});
