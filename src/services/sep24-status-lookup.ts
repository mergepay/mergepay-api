/**
 * Database-backed SEP-24 deposit/withdrawal status lookup helpers (#1106).
 *
 * Kept separate from the pure view formatter in `sep24-status.ts` so importing
 * `sanitizeStatusReason` / `toSep24TransactionView` from anchor polling or
 * webhook code does not pull in the Prisma client. These helpers read only the
 * stored session history — the worker owns polling the anchor — so status
 * requests cannot amplify traffic against an anchor.
 */
import {
  toSep24TransactionView,
  type Sep24StatusSession,
  type Sep24TransactionView,
} from "./sep24-status";
import { getStatusHistory } from "./status-history";

/**
 * Load the stored status history for one session and render its SEP-24
 * transaction object.
 */
export async function getSep24TransactionView(
  session: Sep24StatusSession
): Promise<Sep24TransactionView> {
  const history = await getStatusHistory({
    entityType: "anchor_session",
    entityId: session.id,
  });
  return toSep24TransactionView(session, history);
}

/**
 * Render a page of sessions as SEP-24 transaction objects, reading each
 * session's timeline concurrently. Shared by the list poll so it can never
 * answer a transaction differently from the single-transaction poll.
 */
export async function toSep24TransactionViews(
  sessions: readonly Sep24StatusSession[]
): Promise<Sep24TransactionView[]> {
  return Promise.all(sessions.map((session) => getSep24TransactionView(session)));
}
