/**
 * Input validation for the unsigned payment builders (#1126).
 *
 * Every builder runs its parameters through this schema before constructing an
 * envelope, so a bad value is reported as a typed 400 rather than surfacing as
 * an SDK exception. No schema field accepts a secret key: the backend only ever
 * builds unsigned XDR.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { Errors } from "../errors";

/** Largest amount a Stellar payment can carry (int64 stroops). */
const MAX_AMOUNT_STROOPS = 9223372036854775807n;
const AMOUNT_PATTERN = /^(\d+)(?:\.(\d{1,7}))?$/;
/** `memoText` prefixes `MP:` and truncates to 28 characters. */
const MEMO_MAX_BYTES = 28;

const publicKey = z
  .string()
  .refine((value) => StrKey.isValidEd25519PublicKey(value));

function isPayableAmount(value: string): boolean {
  const match = AMOUNT_PATTERN.exec(value);
  if (!match) return false;
  const stroops = BigInt(match[1] + (match[2] ?? "").padEnd(7, "0"));
  return stroops > 0n && stroops <= MAX_AMOUNT_STROOPS;
}

export const paymentBuildSchema = z.object({
  sourcePublicKey: publicKey,
  destination: publicKey,
  sourceSequence: z.string().regex(/^\d+$/),
  assetIssuer: publicKey.nullish().or(z.literal("")),
  amount: z.string().refine(isPayableAmount),
  memoCode: z
    .string()
    .min(1)
    .refine((code) => Buffer.byteLength(`MP:${code}`.slice(0, MEMO_MAX_BYTES), "utf8") <= MEMO_MAX_BYTES),
});

export type PaymentBuildParams = z.input<typeof paymentBuildSchema>;

/** API error for the first invalid field, in the order the schema declares them. */
const FIELD_ERRORS: Record<keyof PaymentBuildParams, [code: string, message: string]> = {
  sourcePublicKey: ["invalid_source_account", "Source account must be a valid Stellar public key (G...)"],
  destination: ["invalid_destination_account", "Destination must be a valid Stellar public key (G...)"],
  sourceSequence: ["invalid_sequence", "Source sequence must be a valid numeric sequence string"],
  assetIssuer: ["invalid_asset_issuer", "Asset issuer must be a valid Stellar public key (G...)"],
  amount: ["invalid_amount", "Amount must be a positive number with at most 7 decimal places"],
  memoCode: ["invalid_memo", "Memo must be non-empty and fit in 28 bytes"],
};

export function assertPaymentBuildParams(params: PaymentBuildParams): void {
  const result = paymentBuildSchema.safeParse(params);
  if (result.success) return;
  const field = result.error.issues[0].path[0] as keyof PaymentBuildParams;
  const [code, message] = FIELD_ERRORS[field];
  throw Errors.badRequest(code, message);
}
