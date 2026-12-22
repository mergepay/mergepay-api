/**
 * Structured audit action vocabulary — Issue #131.
 *
 * Every state-changing operation that must be auditable uses one of these
 * constants as its `action` field. Callers never supply free-form strings,
 * which makes it possible to filter, aggregate, and alert on specific
 * event types without pattern-matching.
 *
 * Naming convention:
 *   <domain>.<resource>.<verb>[.<qualifier>]
 *
 * Example: `treasury.deposit.create`, `settlement.confirm.submitted`
 */
export const AuditAction = {
  // ── Authentication / SEP-10 ────────────────────────────────────────
  AUTH_CHALLENGE_CREATED: "auth.challenge.created",
  AUTH_CHALLENGE_VERIFIED: "auth.challenge.verified",
  AUTH_CHALLENGE_EXPIRED: "auth.challenge.expired",
  AUTH_CHALLENGE_REJECTED: "auth.challenge.rejected",
  AUTH_TOKEN_ISSUED: "auth.token.issued",

  // ── Group / membership ──────────────────────────────────────────────
  GROUP_CREATE: "group.create",
  GROUP_ARCHIVE: "group.archive",
  GROUP_INVITE: "group.invite",
  GROUP_INVITE_CODE_CREATE: "group.invite_code_create",
  GROUP_JOIN: "group.join",
  GROUP_LEAVE: "group.leave",
  GROUP_MEMBER_REMOVE: "group.member_remove",
  GROUP_MEMBER_ROLE_CHANGE: "group.member_role_change",
  GROUP_BALANCE_RECALC: "group.balance_recalc",

  // ── Treasury ────────────────────────────────────────────────────────
  TREASURY_ENABLE: "treasury.enable",
  TREASURY_DEPOSIT_CREATE: "treasury.deposit.create",
  TREASURY_WITHDRAW_CREATE: "treasury.withdraw.create",
  TREASURY_CONFIRM: "treasury.confirm",
  TREASURY_CONFIRM_FAILED: "treasury.confirm.failed",
  TREASURY_SIGNER_VALIDATION: "treasury.signer_validation",
  TREASURY_SIGNER_UPDATE: "treasury.signer.update",
  TREASURY_MULTISIG_CONFIG_CHANGED: "treasury.multisig.config_changed",
  TREASURY_TRANSACTION_CONFIRMED: "treasury.transaction.confirmed",
  TREASURY_TRANSACTION_FAILED: "treasury.transaction.failed",

  // ── Treasury proposals (multisig) ───────────────────────────────────
  TREASURY_PROPOSAL_CREATED: "treasury.proposal.created",
  TREASURY_PROPOSAL_SIGNED: "treasury.proposal.signed",
  TREASURY_PROPOSAL_SUBMITTED: "treasury.proposal.submitted",
  TREASURY_PROPOSAL_EXPIRED: "treasury.proposal.expired",
  TREASURY_PROPOSAL_REJECTED: "treasury.proposal.rejected",
  TREASURY_PROPOSAL_FAILED: "treasury.proposal.failed",

  // ── Treasury tx proposals (signature collector, caller-supplied XDR) ──
  TREASURY_TX_PROPOSAL_CREATED: "treasury.tx_proposal.created",
  TREASURY_TX_PROPOSAL_SIGNED: "treasury.tx_proposal.signed",
  TREASURY_TX_PROPOSAL_SIGNATURE_ADDED: "treasury.tx_proposal.signed",
  TREASURY_TX_PROPOSAL_PENDING_UPDATED: "treasury.tx_proposal.pending_updated",
  TREASURY_TX_PROPOSAL_READY: "treasury.tx_proposal.ready",
  TREASURY_TX_PROPOSAL_SUBMITTED: "treasury.tx_proposal.submitted",
  TREASURY_TX_PROPOSAL_REJECTED: "treasury.tx_proposal.rejected",
  TREASURY_TX_PROPOSAL_FAILED: "treasury.tx_proposal.failed",

  // ── Settlements ─────────────────────────────────────────────────────
  SETTLEMENT_CREATED: "settlement.created",
  SETTLEMENT_INITIATED: "settlement.created",
  SETTLEMENT_CREATE: "settlement.create",
  SETTLEMENT_STATUS_CHANGED: "settlement.status_changed",
  SETTLEMENT_VERIFICATION_FAILED: "settlement.verification_failed",
  SETTLEMENT_COMPLETED: "settlement.completed",
  SETTLEMENT_CONFIRM: "settlement.confirm",
  SETTLEMENT_EXECUTE: "settlement.execute",
  SETTLEMENT_EXECUTE_VALIDATION_FAILED: "settlement.execute.validation_failed",
  EXPENSE_CREATE: "expense.create",
  EXPENSE_UPDATE: "expense.update",
  EXPENSE_DELETE: "expense.delete",
  SETTLEMENT_CONFIRM_RETRY: "settlement.confirm.retry",
  SETTLEMENT_CONFIRM_SUBMITTED: "settlement.confirm.submitted",
  SETTLEMENT_CONFIRM_VALIDATION_FAILED: "settlement.confirm.validation_failed",
  SETTLEMENT_CONFIRM_REJECTED: "settlement.confirm.rejected",
  SETTLEMENT_XDR_SUBMITTED: "settlement.xdr_submitted",
  SETTLEMENT_CONFIRMED: "settlement.confirmed",
  SETTLEMENT_FINALIZED: "settlement.confirmed",
  SETTLEMENT_FAILED: "settlement.failed",
  SETTLEMENT_RETRIED: "settlement.retried",
  SETTLEMENT_IDEMPOTENT_REPLAY: "settlement.idempotent_replay",

  // ── SEP-24 anchor deposits / withdrawals (#1079) ─────────────────────
  // Values of the legacy action names are kept intact so existing alert
  // queries and audit rows remain compatible; new lifecycle events use the
  // `<domain>.<resource>.<verb>` convention.
  ANCHOR_SESSION_START: "anchor_session.start",
  ANCHOR_SESSION_STATUS_CHANGED: "anchor_session.status_changed",
  ANCHOR_DEPOSIT_STARTED: "anchor.deposit.started",
  ANCHOR_DEPOSIT_COMPLETED: "anchor.deposit.completed",
  ANCHOR_DEPOSIT_FAILED: "anchor.deposit.failed",
  ANCHOR_WITHDRAWAL_STARTED: "anchor.withdrawal.started",
  ANCHOR_WITHDRAWAL_COMPLETED: "anchor.withdrawal.completed",
  ANCHOR_WITHDRAWAL_FAILED: "anchor.withdrawal.failed",
  WITHDRAWAL_START: "withdrawal.start",
  WITHDRAWAL_STATUS_CHANGED: "withdrawal.status_changed",
  SEP24_WEBHOOK_APPLIED: "sep24.webhook.applied",
  SEP24_WEBHOOK_UNMATCHED: "sep24.webhook.unmatched",
  SEP24_CALLBACK_APPLIED: "sep24.callback.applied",
  SEP24_CALLBACK_UNMATCHED: "sep24.callback.unmatched",

  // ── Worker (background jobs) ────────────────────────────────────────
  // A cycle task that exhausted its in-cycle retry budget. Sweep tasks keep no
  // row of their own to fail, so this record is the durable trace that a job
  // stopped running — see src/worker/index.ts `runCycleTask`.
  WORKER_TASK_DEAD_LETTER: "worker.task.dead_letter",
} as const;

export type AuditActionValue = (typeof AuditAction)[keyof typeof AuditAction];
