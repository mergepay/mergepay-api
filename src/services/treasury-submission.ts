import { AppError, Errors } from "../errors";
import { stellar } from "./stellar";

// Only errors from the network submission may mark a proposal failed. An
// identical error from a subsequent database or audit write must roll back.
export class SubmissionFailure extends Error {
  constructor(
    readonly rejection: AppError,
    readonly actorPublicKey: string | null,
    readonly version: Date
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
      : Errors.upstream(
          `Stellar rejected the multisig transaction: ${error instanceof Error ? error.message : String(error)}`
        );
    throw new SubmissionFailure(rejection, actorPublicKey, version);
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
