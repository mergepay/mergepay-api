import { AppError, Errors } from "../errors";
import { stellar } from "./stellar";

// Only errors from the network submission may mark a proposal failed. An
// identical error from a subsequent database or audit write must roll back.
export class SubmissionFailure extends Error {
  constructor(
    readonly rejection: AppError,
    readonly actorPublicKey: string | null,
    readonly version: Date,
    /** A stable provider code for the internal proposal failure field only. */
    readonly failureReason: string = rejection.message
  ) {
    super(rejection.code);
  }
}

export async function submitTreasuryTransaction(
  xdr: string,
  actorPublicKey: string | null,
  version: Date
) {
  try {
    return await stellar.submitSigned(xdr);
  } catch (error) {
    const rejection = error instanceof AppError
      ? error
      : Errors.upstream("Stellar rejected the multisig transaction");
    // Horizon's tx_* result codes are useful when operators inspect a failed
    // proposal. Keep only that stable code in the row; exception text can also
    // carry response details and must not flow into the API error message.
    const providerCode = error instanceof Error
      ? /\btx_[a-z0-9_]+\b/i.exec(error.message)?.[0]
      : undefined;
    throw new SubmissionFailure(
      rejection,
      actorPublicKey,
      version,
      providerCode ?? rejection.message
    );
  }
}

export async function runSignatureTransaction<T>(
  work: () => Promise<T>,
  recordFailure: (failure: SubmissionFailure) => Promise<void>
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof SubmissionFailure)) throw error;
    // Prisma has rolled back the tentative signatures and their audit rows.
    // Record the terminal transition and its audit together in a fresh transaction.
    try {
      await recordFailure(error);
    } catch {
      // Preserve the mapped Stellar response if the failure record rolls back.
    }
    throw error.rejection;
  }
}
