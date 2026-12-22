/**
 * Stellar transaction submission service — error handling and signature
 * verification (#1209).
 *
 * The three acceptance scenarios the issue calls out — valid signed XDR
 * submission, invalid signature detection, and Horizon timeout handling —
 * are each already covered individually elsewhere (signature verification in
 * `tests/settlement-xdr-validation.test.ts` and
 * `tests/treasury-signature-verification-1087.test.ts`; Horizon failure
 * mapping and submission retries in `tests/stellar-retry.test.ts` and
 * `tests/stellar-horizon-retry.test.ts`). This file exercises all three
 * through the actual public submission entry point,
 * `stellar.submitPayment()`, in one place so the service's end-to-end
 * contract — verify the signature against the intent *before* any Horizon
 * I/O, then map whatever Horizon does into a structured `AppError` — is
 * demonstrated directly against issue #1209, not just inferred by combining
 * other suites.
 *
 * `src/config.ts` parses `process.env` once, at module load, and ES module
 * `import` declarations are hoisted above any ordinary statement in the same
 * file — so a static `import ... from "../../src/services/stellar"` would
 * load `config` before a top-level `process.env.X = ...` assignment ever
 * ran, no matter which one is written first. `../../src/services/stellar`
 * and `../../src/config` are therefore loaded with a dynamic `import()`
 * inside `beforeAll`, after the retry/timeout env vars are set, exactly like
 * `tests/cors.test.ts` does for `../../src/app`. Every test file gets its own
 * module registry in Vitest, so these overrides cannot leak into other
 * suites.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const h = vi.hoisted(() => ({ submit: vi.fn() }));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  class MockHorizonServer {
    submitTransaction = (...args: unknown[]) => h.submit(...args);
  }
  return {
    ...actual,
    Horizon: { ...(actual.Horizon as object), Server: MockHorizonServer as never },
  };
});

let stellar: typeof import("../../src/services/stellar").stellar;
let memoText: typeof import("../../src/services/stellar").memoText;
let config: typeof import("../../src/config").config;
let AppError: typeof import("../../src/lib/errors").AppError;
type PaymentExpectation = import("../../src/services/stellar").PaymentExpectation;

beforeAll(async () => {
  process.env.HORIZON_SUBMIT_TIMEOUT_MS = "20";
  process.env.UPSTREAM_RETRY_INITIAL_DELAY_MS = "5";
  process.env.UPSTREAM_RETRY_MAX_DELAY_MS = "10";
  process.env.UPSTREAM_RETRY_JITTER_RATIO = "0";

  ({ stellar, memoText } = await import("../../src/services/stellar"));
  ({ config } = await import("../../src/config"));
  ({ AppError } = await import("../../src/lib/errors"));
});

const source = Keypair.random();
const wrongSigner = Keypair.random();
const destination = Keypair.random().publicKey();
const MEMO_CODE = "TEST1209";

function buildEnvelope(signer: Keypair | null): string {
  const tx = new TransactionBuilder(new Account(source.publicKey(), "100"), {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
    .addMemo(Memo.text(memoText(MEMO_CODE)))
    .setTimeout(300)
    .build();
  if (signer) tx.sign(signer);
  return tx.toXDR();
}

function expectation(): PaymentExpectation {
  return {
    sourcePublicKey: source.publicKey(),
    destination,
    asset: { code: "XLM" },
    amount: "1",
    memoCode: MEMO_CODE,
  };
}

describe("Stellar transaction submission service (#1209)", () => {
  beforeEach(() => {
    h.submit.mockReset();
  });

  it("submits a validly signed XDR and returns the Horizon transaction hash", async () => {
    h.submit.mockResolvedValue({ hash: "deadbeefcafe" });

    const signedXdr = buildEnvelope(source);
    await expect(stellar.submitPayment(signedXdr, expectation())).resolves.toBe(
      "deadbeefcafe"
    );
    expect(h.submit).toHaveBeenCalledTimes(1);
  });

  it("rejects an envelope signed by the wrong key before ever calling Horizon", async () => {
    const signedXdr = buildEnvelope(wrongSigner);

    await expect(stellar.submitPayment(signedXdr, expectation())).rejects.toMatchObject({
      status: 400,
    });
    expect(h.submit).not.toHaveBeenCalled();
  });

  it("rejects an unsigned envelope before ever calling Horizon", async () => {
    const unsignedXdr = buildEnvelope(null);

    await expect(stellar.submitPayment(unsignedXdr, expectation())).rejects.toMatchObject({
      status: 400,
    });
    expect(h.submit).not.toHaveBeenCalled();
  });

  it("maps a Horizon submission that never responds into a structured upstream AppError", async () => {
    // Every attempt hangs well past HORIZON_SUBMIT_TIMEOUT_MS, so each one
    // times out rather than resolving or rejecting on its own.
    h.submit.mockImplementation(
      () => new Promise(() => {
        /* never settles — forces the per-attempt timeout */
      })
    );
    // The between-attempts reconciliation lookup (hash-based, see
    // src/services/submit-with-backoff.ts) is a separate Horizon read this
    // mock server does not implement; stub it directly so the test exercises
    // the submission timeout/backoff path without also retrying the lookup.
    const lookupSpy = vi
      .spyOn(stellar, "getTransaction")
      .mockResolvedValue(null);

    const signedXdr = buildEnvelope(source);
    const failure = await stellar.submitPayment(signedXdr, expectation()).catch((e) => e);

    expect(failure).toBeInstanceOf(AppError);
    expect((failure as InstanceType<typeof AppError>).status).toBeGreaterThanOrEqual(500);
    // The timeout is retried like any other transient submission failure, up
    // to the configured attempt budget, each one hitting Horizon once.
    expect(h.submit).toHaveBeenCalledTimes(config.UPSTREAM_RETRY_MAX_ATTEMPTS);
    // The raw envelope must never appear in what a client would see.
    expect(JSON.stringify(failure)).not.toContain(signedXdr);

    lookupSpy.mockRestore();
  }, 10000);
});
