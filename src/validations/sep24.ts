/**
 * Shared Zod schemas for SEP-24 (anchor) deposit and withdrawal requests.
 *
 * Centralizes the request-shape validation for the SEP-24 flows so every entry
 * point — the interactive deposit/withdraw start (`POST /anchors/*` in
 * src/routes/anchors.ts), its `/api/sep24/*` aliases, and Mergepay's own
 * withdrawal surface (`POST /withdraw`, `POST /withdraw/:id/confirm`,
 * `GET /withdraw/:id` in src/routes/withdraw.ts) — rejects malformed payloads
 * with the same rules, before they reach a service or the database:
 *
 *   - asset code: alphanumeric, 1-12 chars (upper-cased on parse);
 *   - amount: a positive, precision-safe Stellar decimal when supplied;
 *   - account / `to`: a checksum-validated ed25519 Stellar public key;
 *   - memo: a short, alphanumeric anchor memo (no arbitrary bytes);
 *   - unexpected fields: rejected outright — both request objects are strict,
 *     so a misspelled or unsupported field is a 400, never a silent drop.
 *
 * Supported-asset and network checks intentionally stay in the handler via
 * `validateAsset` (src/services/assets.ts) so they keep their existing error
 * contract — this module only enforces *shape*.
 */
import { z } from "zod";
import {
  mpMemoSchema,
  stellarAmountSchema,
  stellarPublicKeySchema,
} from "../lib/stellar-validation";
import { validateAmount } from "../lib/money";
import { paginationQuerySchema } from "../lib/pagination";
import {
  SEP24_TRANSACTION_STATUSES,
  type Sep24TransactionStatus,
} from "../services/sep24-types";
import { assetCodeSchema } from "../schemas/asset";
import { dateRangeQueryShape } from "../schemas/common";
import { signedXdrRequestSchema } from "./stellar-transaction";

/** Language tag accepted by SEP-24 start, read, and callback endpoints. */
export const sep24LangSchema = z
  .string()
  .min(2, "lang must be at least 2 characters")
  .max(10, "lang must be at most 10 characters")
  .regex(
    /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,6})?$/,
    "lang must be a valid BCP-47 language tag (e.g. 'en' or 'pt-BR')"
  );

export const sep24NoParamsSchema = z.object({}).strict();
export const sep24NoQuerySchema = z.object({}).strict();

/** Strict query schema for `GET /anchors` (no query parameters accepted) (#1330). */
export const sep24AnchorsListQuerySchema = sep24NoQuerySchema;

export type Sep24AnchorsListQuery = z.infer<typeof sep24AnchorsListQuerySchema>;

/** Safely parse and validate `GET /anchors` query parameters (#1330). */
export function parseSep24AnchorsListQuery(query: unknown): Sep24AnchorsListQuery {
  return sep24AnchorsListQuerySchema.parse(query ?? {});
}

function refineDateRangeBounds(
  value: { startDate?: string; endDate?: string },
  ctx: z.RefinementCtx
): void {
  if (value.startDate && value.endDate) {
    if (new Date(value.startDate).getTime() > new Date(value.endDate).getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: "endDate must be greater than or equal to startDate",
      });
    }
  }
}

// ─── Callback query-parameter schema ─────────────────────────────────────────

/**
 * Optional query parameters an anchor may include on a SEP-24 callback.
 *
 * The SEP-24 spec does not mandate specific query parameters, but anchors
 * sometimes send `lang` or anchor-specific identifiers. This schema
 * rejects unknown query parameters at the route boundary so an unexpected
 * key (e.g. a crafted injection attempt) never reaches downstream logic.
 */
export const sep24CallbackQuerySchema = z
  .object({
    lang: sep24LangSchema.optional(),
  })
  .strict();

/**
 * Query parameters accepted when *starting* a SEP-24 deposit or withdrawal.
 *
 * The initiation endpoints take their whole request in the JSON body (see
 * `sep24DepositRequestSchema` / `sep24WithdrawRequestSchema`), so the query
 * string carries no part of the contract: there is nothing in the body a query
 * parameter could legitimately override. It is parsed anyway, strictly, so a
 * typo (`?asset_code=XLM`, the SEP-24 wire spelling, against a camelCase body)
 * or an injected key is answered with a 400 naming the offending parameter
 * rather than being silently dropped while the body it contradicts is honoured.
 *
 * `lang` is the one exception, tolerated for parity with the callback above so
 * a client that localises every anchor call it makes is not turned away at the
 * door; it is bounded like the callback's and never reaches the anchor.
 */
export const sep24InitQuerySchema = z
  .object({
    lang: sep24LangSchema.optional(),
  })
  .strict();

/**
 * An opaque identifier for a SEP-24 transaction or anchor session.
 *
 * Anchors mint ids of their own choosing — the reference SRT anchor uses
 * composite `account:nonce` forms — so the alphabet has to admit `:` and `.`.
 * What it must not admit is whitespace, `/`, `?` or `&`, which would mean the
 * caller is describing something other than one opaque id. The bound keeps a
 * path/query value from being used as an unbounded lookup key.
 */
export const sep24OpaqueIdSchema = z
  .string()
  .min(1, "id is required")
  .max(120, "id is too long")
  .regex(/^[A-Za-z0-9_:.-]+$/, "id must be an opaque transaction identifier");

/**
 * A SEP-24 transaction locator Mergepay cannot answer (#1099).
 *
 * SEP-24 lets a wallet find a single transaction by `id`,
 * `stellar_transaction_id` or `external_transaction_id`. An anchor session row
 * stores neither the transfer's on-chain hash nor the anchor's off-chain
 * reference, so a lookup by either of the last two could only ever 404. The
 * keys are declared rather than left to `.strict()` so a SEP-24 client that
 * sends one gets a 400 naming the key and telling it to poll with `id`. A bare
 * "unrecognized key" would not say the key is valid SEP-24 that Mergepay does
 * not support.
 */
function unsupportedSep24Locator(name: string) {
  return z
    .never({
      invalid_type_error:
        `${name} is not supported by Mergepay: poll with id ` +
        "(the Mergepay session id or the anchor's transaction id)",
    })
    .optional()
    .describe("A SEP-24 locator Mergepay does not support; poll with `id` instead.");
}

/**
 * Query parameters for SEP-24 transaction status polling
 * (`GET /api/sep24/transaction`).
 *
 * `id` is the one SEP-24 locator Mergepay answers, and it is required: an
 * unqualified status poll has no answer. It is bounded and pattern-checked
 * because the value goes straight into a database lookup, and it may be either
 * Mergepay's own session id or the anchor's transaction id. Both are opaque
 * identifiers of comparable shape, and a client that stored one from an
 * interactive start must be able to poll with it. SEP-24's other two locators
 * are rejected by name; see `unsupportedSep24Locator`.
 *
 * `lang` is accepted for parity with the callback and initiation schemas; it
 * selects the localisation of the anchor's `message` and never reaches the
 * anchor.
 */
export const sep24TransactionQuerySchema = z
  .object({
    id: sep24OpaqueIdSchema,
    lang: sep24LangSchema.optional(),
    stellar_transaction_id: unsupportedSep24Locator("stellar_transaction_id"),
    external_transaction_id: unsupportedSep24Locator("external_transaction_id"),
  })
  .strict();

export type Sep24TransactionQuery = z.infer<typeof sep24TransactionQuerySchema>;

/** Canonical Zod schema for SEP-24 transaction status polling queries (#1099). */
export const sep24TransactionStatusQuerySchema = sep24TransactionQuerySchema;

export type Sep24TransactionStatusQuery = Sep24TransactionQuery;

/** Safely parse and validate `GET /api/sep24/transaction` query parameters (#1333). */
export function parseSep24TransactionStatusQuery(
  query: unknown
): Sep24TransactionStatusQuery {
  return sep24TransactionStatusQuerySchema.parse(query ?? {});
}

/**
 * Query parameters for SEP-24 transaction *list* polling
 * (`GET /api/sep24/transactions`).
 *
 * The spec's `/transactions` endpoint takes the transfer direction, an asset,
 * and a page bound; it has no anchor-side text search. So the schema is the
 * shared pagination contract — `limit`, `cursor`, `order`, strict about unknown
 * keys exactly as every other list endpoint — extended with the SEP-24
 * parameters this API honours. `status` and the date bounds are additive
 * Mergepay filters over the stored session rows.
 *
 * `kind` is an enum rather than a free string because it goes straight into a
 * database filter: `?kind=depos` is a client bug, and answering it with an
 * empty list would report "no deposits" instead of "you misspelled the kind".
 *
 * `lang` is accepted for parity with the other SEP-24 schemas. It selects the
 * localisation of an anchor `message`, which Mergepay serves from stored
 * history, so it is validated and then ignored rather than rejected.
 */
const sep24StatusSchema = z.enum(
  SEP24_TRANSACTION_STATUSES as unknown as [
    Sep24TransactionStatus,
    ...Sep24TransactionStatus[],
  ]
);

export const sep24TransactionsQuerySchema = paginationQuerySchema
  .extend({
    kind: z.enum(["deposit", "withdrawal"]).optional(),
    asset_code: assetCodeSchema
      .transform((value) => value.toUpperCase())
      .optional(),
    account: stellarPublicKeySchema.optional(),
    status: sep24StatusSchema.optional(),
    lang: sep24LangSchema.optional(),
    no_older_than: z.coerce.date().optional(),
    paging_id: z
      .string()
      .min(1, "paging_id must not be empty")
      .max(512, "paging_id is too long")
      .regex(/^[A-Za-z0-9_:=.-]+$/, "paging_id must be an opaque cursor or transaction identifier")
      .optional(),
    ...dateRangeQueryShape,
  })
  .superRefine(refineDateRangeBounds);

export type Sep24TransactionsQuery = z.infer<typeof sep24TransactionsQuerySchema>;

/** Canonical Zod schema for SEP-24 interactive deposit/withdrawal history queries (#1286). */
export const sep24TransactionHistoryQuerySchema = sep24TransactionsQuerySchema;

export type Sep24TransactionHistoryQuery = Sep24TransactionsQuery;

/**
 * Safely parse and normalize SEP-24 transaction history query parameters
 * (`asset_code`, `account`, `limit`, `cursor`, `kind`, etc.) with strict types.
 */
export function parseSep24TransactionHistoryQuery(
  query: unknown
): Sep24TransactionHistoryQuery {
  return sep24TransactionHistoryQuerySchema.parse(query ?? {});
}

/** Query for Mergepay's authenticated `GET /anchors/sessions` list. */
export const anchorSessionListQuerySchema = paginationQuerySchema
  .extend({
    kind: z.enum(["deposit", "withdrawal"]).optional(),
    status: sep24StatusSchema.optional(),
    assetCode: assetCodeSchema
      .transform((value) => value.toUpperCase())
      .optional(),
    ...dateRangeQueryShape,
  })
  .superRefine(refineDateRangeBounds);

export type AnchorSessionListQuery = z.infer<typeof anchorSessionListQuerySchema>;

/**
 * Path parameter for the anchor-session status read and interactive completion
 * routes (`GET /anchors/sessions/:id`, `POST /anchors/sessions/:id/complete`).
 *
 * Same opaque-id rule as the SEP-24 status poll, written once so the two
 * status-reading surfaces cannot drift apart.
 */
export const sep24SessionParamsSchema = z
  .object({ id: sep24OpaqueIdSchema })
  .strict();

/**
 * Query parameters for reading or completing one anchor session.
 *
 * These routes take no query parameters that affect the response, so the schema
 * is strict: an unknown key is a client bug (or an injection attempt) and is
 * rejected before the session row is read. `lang` is tolerated for parity with
 * the other SEP-24 endpoints, matching their localisation contract.
 */
export const sep24SessionQuerySchema = z
  .object({ lang: sep24LangSchema.optional() })
  .strict();

/**
 * Body of `POST /anchors/sessions/:id/complete` — the signed SEP-10 challenge
 * that the anchor exchanges for a token.
 *
 * Reuses the shared signed-XDR contract (`src/validations/stellar-transaction.ts`)
 * rather than a bare `min(1)` string: the value is base64 forwarded verbatim to
 * the anchor's `/challenge` endpoint, so validating that it is canonical base64
 * that the SDK can decode turns a malformed payload into a 400 at the boundary
 * instead of an opaque upstream failure. Strict, like the initiation bodies, so
 * an unknown field is named rather than silently dropped.
 */
export const sep24CompleteRequestSchema = signedXdrRequestSchema.strict();

export type Sep24SessionParams = z.infer<typeof sep24SessionParamsSchema>;
export type Sep24SessionQuery = z.infer<typeof sep24SessionQuerySchema>;
export type Sep24CompleteRequest = z.infer<typeof sep24CompleteRequestSchema>;

/** A Stellar transaction hash is a 32-byte value encoded as 64 hex chars. */
export const sep24StellarTransactionHashSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "must be a 64-character hexadecimal Stellar transaction hash");

/** A Stellar public key (G…), checksum-validated via StrKey. */
export const sep24AccountSchema = stellarPublicKeySchema;

/**
 * SEP-24 asset code *shape*: alphanumeric, 1-12 chars. Format only — callers
 * that want case normalisation use `sep24AssetCodeSchema`; callers with their
 * own exact-match support list (POST /withdraw keeps a case-sensitive
 * `UNSUPPORTED_ASSET` contract) validate the shape here and match there.
 */
export const sep24AssetCodeShapeSchema = z
  .string()
  .min(1, "assetCode is required")
  .max(12, "assetCode must be at most 12 characters")
  .regex(/^[A-Za-z0-9]+$/, "assetCode may only contain letters and digits");

/** SEP-24 asset code: alphanumeric, 1-12 chars, normalised to upper case. */
export const sep24AssetCodeSchema = sep24AssetCodeShapeSchema.transform((value) =>
  value.toUpperCase()
);

/**
 * SEP-24 amount *shape*: a plain decimal with at most 7 fractional digits.
 * Deliberately positivity-agnostic — `POST /withdraw` owns its
 * `INVALID_AMOUNT` error contract for zero/negative values in the handler
 * (see src/routes/withdraw.ts), so shape and positivity are validated in
 * sequence rather than one swallowing the other's error code.
 */
export const sep24AmountShapeSchema = z
  .string()
  .min(1, "amount is required")
  .max(40, "amount is too long")
  .regex(/^\d+(?:\.\d{1,7})?$/, "amount must be a decimal with at most 7 decimal places");

/** SEP-24 amount: positive decimal with Stellar's 7-decimal precision. */
export const sep24AmountSchema = stellarAmountSchema;

/** Longest valid memo of any type: a base64-encoded 32-byte hash (44 chars). */
const SEP24_MEMO_MAX_LENGTH = 44;

/** Stellar MEMO_TEXT holds at most 28 bytes. */
const MEMO_TEXT_MAX_BYTES = 28;

/** Stellar MEMO_ID is an unsigned 64-bit integer. */
const MEMO_ID_MAX = 18446744073709551615n;

/** A 32-byte value in padded base64 is 43 alphabet characters plus one `=`. */
const MEMO_HASH_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

function hasControlCharacter(value: string): boolean {
  return [...value].some((ch) => {
    const code = ch.codePointAt(0)!;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

/**
 * Bounded, control-character-free text field for SEP-24 request metadata
 * (`walletName`, `anchorName`, `dest_extra`, etc.). Rejects CRLF / NUL and
 * other control characters before any anchor I/O or log persistence (#1324).
 */
export function sep24SafeTextSchema(field: string, maxLength: number) {
  return z
    .string()
    .trim()
    .min(1, `${field} must not be empty`)
    .max(maxLength, `${field} must be at most ${maxLength} characters`)
    .refine((value) => !hasControlCharacter(value), {
      message: `${field} must not contain control characters`,
    });
}

/**
 * Strict HTTP/HTTPS URL schema for SEP-24 wallet callback/home URLs (#1324).
 * Rejects non-HTTP(S) schemes such as `javascript:`, `data:`, `file:`, or `ftp:`.
 */
export const sep24HttpUrlSchema = z
  .string()
  .trim()
  .url("must be a valid HTTP or HTTPS URL")
  .max(2048, "URL must be at most 2048 characters")
  .refine((value) => !hasControlCharacter(value), {
    message: "URL must not contain control characters",
  })
  .refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === "http:" || protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "URL must use http or https protocol" }
  );

/**
 * Build a strict Zod schema that validates a SEP-24 asset code shape,
 * normalizes it to uppercase, and verifies membership in an explicit allow-list
 * of supported assets (#1324).
 */
export function createSep24SupportedAssetSchema(
  supportedAssets: readonly string[]
) {
  const allowed = new Set(supportedAssets.map((code) => code.toUpperCase()));
  return sep24AssetCodeSchema.refine((code) => allowed.has(code), {
    message: `Unsupported asset code. Supported assets: ${[...allowed].join(", ")}`,
  });
}

/**
 * SEP-24 memo. The shape is only bounded here; the value is checked against
 * its `memoType` (text / id / hash) by `refineMemoValue` once both are known.
 */
export const sep24MemoSchema = z
  .string()
  .max(SEP24_MEMO_MAX_LENGTH, `memo must be at most ${SEP24_MEMO_MAX_LENGTH} characters`)
  .optional();

/** The Stellar transaction-memo kind accompanying `memo`. */
export const sep24MemoTypeSchema = z.enum(["text", "id", "hash"]);

type Sep24MemoType = z.infer<typeof sep24MemoTypeSchema>;

/**
 * Check a memo value against the Stellar memo type it will be sent as:
 *   - text: at most 28 UTF-8 bytes, no control characters;
 *   - id:   an unsigned 64-bit integer in decimal;
 *   - hash: 32 bytes, base64-encoded (as SEP-24 specifies for hash memos).
 */
/**
 * Validate a memo value against the Stellar memo type it will be sent as.
 * Returns the issue message, or `undefined` when the value is valid.
 * Shared with the wire-form schemas in src/schemas/sep24.ts so both the
 * route contract and the parameter helpers apply the same memo rules.
 */
export function sep24MemoValueMessage(
  memo: string,
  memoType: Sep24MemoType,
  field: string
): string | undefined {
  if (memoType === "text") {
    if (Buffer.byteLength(memo, "utf8") > MEMO_TEXT_MAX_BYTES) {
      return `${field} must be at most ${MEMO_TEXT_MAX_BYTES} UTF-8 bytes for memo type "text"`;
    }
    if (hasControlCharacter(memo)) {
      return `${field} must not contain control characters`;
    }
    return undefined;
  }
  if (memoType === "id") {
    if (!/^\d{1,20}$/.test(memo) || BigInt(memo) > MEMO_ID_MAX) {
      return `${field} must be an unsigned 64-bit integer for memo type "id"`;
    }
    return undefined;
  }
  if (!MEMO_HASH_BASE64.test(memo) || Buffer.from(memo, "base64").length !== 32) {
    return `${field} must be a base64-encoded 32-byte value for memo type "hash"`;
  }
  return undefined;
}

function refineMemoValue(
  memo: string,
  memoType: Sep24MemoType,
  field: string,
  ctx: z.RefinementCtx
): void {
  const message = sep24MemoValueMessage(memo, memoType, field);
  if (message) {
    ctx.addIssue({ code: "custom", path: [field], message });
  }
}

function refineMemoPairing(
  value: { memo?: string; memoType?: "text" | "id" | "hash" },
  ctx: z.RefinementCtx
): void {
  if (value.memo && !value.memoType) {
    ctx.addIssue({
      code: "custom",
      path: ["memoType"],
      message: "memoType is required when memo is supplied",
    });
  }
  if (value.memoType && !value.memo) {
    ctx.addIssue({
      code: "custom",
      path: ["memo"],
      message: "memo is required when memoType is supplied",
    });
  }
  if (value.memo && value.memoType) {
    refineMemoValue(value.memo, value.memoType, "memo", ctx);
  }
}

function refineRefundMemoPairing(
  value: { refundMemo?: string; refundMemoType?: "text" | "id" | "hash" },
  ctx: z.RefinementCtx
): void {
  if (value.refundMemo && !value.refundMemoType) {
    ctx.addIssue({
      code: "custom",
      path: ["refundMemoType"],
      message: "refundMemoType is required when refundMemo is supplied",
    });
  }
  if (value.refundMemoType && !value.refundMemo) {
    ctx.addIssue({
      code: "custom",
      path: ["refundMemo"],
      message: "refundMemo is required when refundMemoType is supplied",
    });
  }
  if (value.refundMemo && value.refundMemoType) {
    refineMemoValue(value.refundMemo, value.refundMemoType, "refundMemo", ctx);
  }
}

const SEP24_EXTRA_METADATA_MAX_KEYS = 20;
const SEP24_EXTRA_METADATA_MAX_BYTES = 2048;

function serializedByteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Infinity;
  }
}

/** Free-form client metadata, bounded so it cannot carry an unbounded payload. */
export const sep24ExtraMetadataSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => Object.keys(value).length <= SEP24_EXTRA_METADATA_MAX_KEYS, {
    message: `extraMetadata may have at most ${SEP24_EXTRA_METADATA_MAX_KEYS} keys`,
  })
  .refine((value) => serializedByteLength(value) <= SEP24_EXTRA_METADATA_MAX_BYTES, {
    message: `extraMetadata must be at most ${SEP24_EXTRA_METADATA_MAX_BYTES} bytes when serialized`,
  });

const sharedFields = {
  assetCode: sep24AssetCodeSchema,
  assetIssuer: sep24AccountSchema.nullable().optional(),
  amount: sep24AmountSchema.optional(),
  account: sep24AccountSchema.optional(),
  to: sep24AccountSchema.optional(),
  memo: sep24MemoSchema,
  memoType: sep24MemoTypeSchema.optional(),
  walletName: sep24SafeTextSchema("walletName", 120).optional(),
  anchorName: sep24SafeTextSchema("anchorName", 64).optional(),
  refundAddress: sep24AccountSchema.optional(),
  refundMemo: sep24MemoSchema,
  refundMemoType: sep24MemoTypeSchema.optional(),
  extraMetadata: sep24ExtraMetadataSchema.optional(),
};

function validateNativeIssuer<
  T extends {
    assetCode: string;
    assetIssuer?: string | null;
    memo?: string;
    memoType?: "text" | "id" | "hash";
    refundMemo?: string;
    refundMemoType?: "text" | "id" | "hash";
  }
>(schema: z.ZodType<T>) {
  return schema
    .refine(
      (value) => !((value.assetCode === "XLM" || value.assetCode === "NATIVE") && value.assetIssuer),
      {
        message: "XLM is a native asset and does not take an issuer",
        path: ["assetIssuer"],
      }
    )
    .superRefine(refineMemoPairing)
    .superRefine(refineRefundMemoPairing);
}

/** Strict request schema for starting either SEP-24 interactive flow. */
export const sep24InteractiveRequestSchema = validateNativeIssuer(
  z.object(sharedFields).strict()
);

/** Deposit initiation uses the shared interactive request contract. */
export const sep24DepositRequestSchema = sep24InteractiveRequestSchema;

/**
 * Strict concrete withdrawal request. Unlike a generic interactive start, a
 * withdrawal must include the amount that is being settled.
 */
export const sep24WithdrawRequestSchema = validateNativeIssuer(
  z.object({ ...sharedFields, amount: sep24AmountSchema }).strict()
);

export type Sep24InteractiveRequest = z.infer<typeof sep24InteractiveRequestSchema>;
export type Sep24DepositRequest = z.infer<typeof sep24DepositRequestSchema>;
export type Sep24WithdrawRequest = z.infer<typeof sep24WithdrawRequestSchema>;
export type Sep24CallbackQuery = z.infer<typeof sep24CallbackQuerySchema>;
export type Sep24InitQuery = z.infer<typeof sep24InitQuerySchema>;

// ─── Mergepay's own withdrawal routes (src/routes/withdraw.ts) ───────────────

/**
 * Body of `POST /withdraw` — Mergepay's withdrawal initiation, which is a
 * concrete SEP-24 withdrawal rather than a generic interactive start.
 *
 * Shape only, deliberately: the route answers a non-positive amount with
 * `INVALID_AMOUNT` and an asset it does not settle with `UNSUPPORTED_ASSET`,
 * and both codes are part of its published contract. A schema that re-checked
 * those would answer `VALIDATION_ERROR` instead and swallow them. So the schema
 * asks "is this a decimal and an asset code at all", and the handler asks "may
 * this be withdrawn".
 *
 * `memo` is the Mergepay-prefixed memo (`MP:<code>`) this route has always
 * taken, not the SEP-24 `memo`/`memoType` pair the interactive flows take,
 * because the value is recorded against the user's own account rather than
 * negotiated with an anchor.
 */
export const sep24WithdrawalRequestBodySchema = z
  .object({
    amount: sep24AmountShapeSchema,
    assetCode: sep24AssetCodeShapeSchema,
    memo: mpMemoSchema.optional(),
  })
  .strict();

/**
 * The `:id` path parameter shared by `GET /withdraw/:id` and
 * `POST /withdraw/:id/confirm`.
 *
 * Presence and nothing more — the rule both routes have always applied, written
 * once so the pair cannot drift apart. A length cap or an alphabet here would
 * narrow a shipped contract to protect nothing the owner check in either
 * handler (`withdrawal.userId !== auth.id`) does not already.
 */
export const sep24WithdrawalParamsSchema = z
  .object({ id: sep24OpaqueIdSchema })
  .strict();

/** Strict query schemas for Mergepay's `/withdraw` and `/withdraw/:id/confirm` routes (#1324). */
export const sep24WithdrawalCreateQuerySchema = sep24InitQuerySchema;
export const sep24WithdrawalConfirmQuerySchema = sep24SessionQuerySchema;
export const sep24WithdrawalConfirmParamsSchema = sep24WithdrawalParamsSchema;

export type Sep24WithdrawalRequestBody = z.infer<
  typeof sep24WithdrawalRequestBodySchema
>;
export type Sep24WithdrawalParams = z.infer<typeof sep24WithdrawalParamsSchema>;
export type Sep24WithdrawalCreateQuery = z.infer<
  typeof sep24WithdrawalCreateQuerySchema
>;
export type Sep24WithdrawalConfirmQuery = z.infer<
  typeof sep24WithdrawalConfirmQuerySchema
>;


/**
 * Zod validation schema for SEP-24 deposit request parameters (#799).
 */
export const sep24DepositParamsSchema = z.object({
  query: sep24InitQuerySchema.optional(),
  body: sep24DepositRequestSchema,
});

/**
 * Zod validation schema for SEP-24 withdrawal request parameters (#799).
 */
export const sep24WithdrawParamsSchema = z.object({
  query: sep24InitQuerySchema.optional(),
  body: sep24WithdrawRequestSchema,
});

export type Sep24DepositParams = z.infer<typeof sep24DepositParamsSchema>;
export type Sep24WithdrawParams = z.infer<typeof sep24WithdrawParamsSchema>;

export function validateSep24DepositParams(data: unknown): Sep24DepositParams {
  return sep24DepositParamsSchema.parse(data);
}

export function validateSep24WithdrawParams(data: unknown): Sep24WithdrawParams {
  return sep24WithdrawParamsSchema.parse(data);
}

// ─── SEP-24 interactive deposit amount limits (#1326) ────────────────────────

/**
 * Per-asset minimum and maximum bounds for SEP-24 interactive deposit requests.
 * Both bounds are positive Stellar decimals (at most 7 decimal places) compared
 * strictly in BigInt stroops so floating-point precision drift cannot occur.
 */
export const sep24DepositAssetLimitsSchema = z
  .object({
    minAmount: sep24AmountSchema,
    maxAmount: sep24AmountSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const min = validateAmount(value.minAmount);
    const max = validateAmount(value.maxAmount);
    if (min.ok && max.ok && min.value.stroops > max.value.stroops) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["maxAmount"],
        message: "maxAmount must be greater than or equal to minAmount",
      });
    }
  });

export type Sep24DepositAssetLimits = z.infer<typeof sep24DepositAssetLimitsSchema>;

/**
 * Default per-asset deposit limits applied when no deployment override is
 * configured via `SEP24_DEPOSIT_LIMITS`.
 */
export const DEFAULT_SEP24_DEPOSIT_LIMITS: Readonly<
  Record<string, Sep24DepositAssetLimits>
> = {
  XLM: { minAmount: "1", maxAmount: "100000" },
  USDC: { minAmount: "1", maxAmount: "10000" },
  SRT: { minAmount: "1", maxAmount: "10000" },
};

/**
 * Strict Zod schema for validating a SEP-24 deposit limit check payload
 * (`assetCode` normalized to uppercase + positive 7dp `amount`).
 */
export const sep24DepositLimitCheckSchema = z
  .object({
    assetCode: sep24AssetCodeSchema,
    amount: sep24AmountSchema,
  })
  .strict();

export type Sep24DepositLimitCheckInput = z.infer<typeof sep24DepositLimitCheckSchema>;

/**
 * Parse a comma-separated `SEP24_DEPOSIT_LIMITS` config string
 * (`"XLM:1:100000,USDC:1:10000"`) into validated per-asset limits.
 * Invalid entries are skipped safely rather than crashing at request time.
 */
export function parseSep24DepositLimitsConfig(
  raw: string
): Record<string, Sep24DepositAssetLimits> {
  const result: Record<string, Sep24DepositAssetLimits> = {};
  if (!raw || !raw.trim()) return result;

  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(":").map((part) => part.trim());
    if (parts.length !== 3) continue;

    const [rawCode, minAmount, maxAmount] = parts;
    const codeParsed = sep24AssetCodeSchema.safeParse(rawCode);
    const limitsParsed = sep24DepositAssetLimitsSchema.safeParse({
      minAmount,
      maxAmount,
    });
    if (codeParsed.success && limitsParsed.success) {
      result[codeParsed.data] = limitsParsed.data;
    }
  }
  return result;
}

/**
 * Build a Zod schema that validates SEP-24 deposit request parameters
 * (`assetCode` and `amount`) against configured asset min/max limits (#1326).
 */
export function createSep24DepositLimitRequestSchema(
  limitsMap: Readonly<Record<string, Sep24DepositAssetLimits>> = DEFAULT_SEP24_DEPOSIT_LIMITS
) {
  return sep24DepositLimitCheckSchema.superRefine((value, ctx) => {
    const limits = limitsMap[value.assetCode];
    if (!limits) return;

    const amount = validateAmount(value.amount);
    const min = validateAmount(limits.minAmount);
    const max = validateAmount(limits.maxAmount);
    if (!amount.ok || !min.ok || !max.ok) return;

    if (amount.value.stroops < min.value.stroops) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amount"],
        message: `Deposit amount ${value.amount} ${value.assetCode} is below the minimum limit of ${limits.minAmount} ${value.assetCode}`,
      });
    } else if (amount.value.stroops > max.value.stroops) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amount"],
        message: `Deposit amount ${value.amount} ${value.assetCode} exceeds the maximum limit of ${limits.maxAmount} ${value.assetCode}`,
      });
    }
  });
}
