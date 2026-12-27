import { AuditAction } from "./audit-actions";
import { AUDIT_REDACTED, AUDIT_REDACTED_KEYS } from "../lib/audit-logger";

/** Canonical audit actions emitted across treasury multisig proposal flows. */
export const MULTISIG_PROPOSAL_AUDIT_ACTIONS = new Set<string>([
  AuditAction.TREASURY_PROPOSAL_CREATED,
  AuditAction.TREASURY_PROPOSAL_SIGNED,
  AuditAction.TREASURY_PROPOSAL_SUBMITTED,
  AuditAction.TREASURY_PROPOSAL_EXPIRED,
  AuditAction.TREASURY_PROPOSAL_REJECTED,
  AuditAction.TREASURY_PROPOSAL_FAILED,
  AuditAction.TREASURY_TX_PROPOSAL_CREATED,
  AuditAction.TREASURY_TX_PROPOSAL_SIGNATURE_ADDED,
  AuditAction.TREASURY_TX_PROPOSAL_SIGNED,
  AuditAction.TREASURY_TX_PROPOSAL_PENDING_UPDATED,
  AuditAction.TREASURY_TX_PROPOSAL_READY,
  AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED,
  AuditAction.TREASURY_TX_PROPOSAL_REJECTED,
  AuditAction.TREASURY_TX_PROPOSAL_FAILED,
]);

const STELLAR_SECRET_SEED_RE = /\bS[A-Z2-7]{55}\b/;
const BEARER_OR_JWT_RE =
  /\bBearer\s+[A-Za-z0-9\-_]+|\beyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\b/i;
const RAW_STELLAR_ENVELOPE_RE = /\bAAAA(?:AgAAA|AQAAA)[A-Za-z0-9+/=]{40,}/;

/**
 * Inspect an audit value tree for leaked secret seeds, tokens, or raw XDR
 * envelopes. Returns a human-readable violation string, or `null` when clean.
 */
export function findSensitiveMultisigLeak(
  value: unknown,
  forbiddenPayloads: readonly string[] = [],
  path = "root"
): string | null {
  if (typeof value === "string") {
    if (value === AUDIT_REDACTED) return null;
    if (STELLAR_SECRET_SEED_RE.test(value)) {
      return `Stellar secret seed leaked at ${path}`;
    }
    if (BEARER_OR_JWT_RE.test(value)) {
      return `Bearer/JWT token leaked at ${path}`;
    }
    if (RAW_STELLAR_ENVELOPE_RE.test(value)) {
      return `Raw Stellar transaction envelope XDR leaked at ${path}`;
    }
    for (const forbidden of forbiddenPayloads) {
      if (forbidden && forbidden.length >= 12 && value.includes(forbidden)) {
        return `Forbidden sensitive payload leaked at ${path}`;
      }
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findSensitiveMultisigLeak(
        value[i],
        forbiddenPayloads,
        `${path}[${i}]`
      );
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (AUDIT_REDACTED_KEYS.has(k.toLowerCase()) && v !== AUDIT_REDACTED) {
        return `Unredacted sensitive key '${k}' at ${path}.${k}`;
      }
      const hit = findSensitiveMultisigLeak(v, forbiddenPayloads, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}
export interface TreasuryProposalStateSnapshot {
  status: string;
  signatureCount?: number;
  signerPublicKeys?: string[];
  threshold?: number;
  totalWeight?: number;
  requiredWeight?: number;
  stellarTxHash?: string | null;
  failureReason?: string | null;
  expiresAt?: string | null;
}

export interface TreasuryProposalStateDiff {
  before: TreasuryProposalStateSnapshot | null;
  after: TreasuryProposalStateSnapshot;
  changedFields: string[];
}

const ALLOWED_STATE_SNAPSHOT_KEYS: readonly (keyof TreasuryProposalStateSnapshot)[] = [
  "status",
  "signatureCount",
  "signerPublicKeys",
  "threshold",
  "totalWeight",
  "requiredWeight",
  "stellarTxHash",
  "failureReason",
  "expiresAt",
];

function sanitizeStateSnapshot(
  snapshot: TreasuryProposalStateSnapshot | null
): TreasuryProposalStateSnapshot | null {
  if (!snapshot) return null;
  const clean: TreasuryProposalStateSnapshot = { status: String(snapshot.status) };
  if (typeof snapshot.signatureCount === "number") {
    clean.signatureCount = snapshot.signatureCount;
  }
  if (Array.isArray(snapshot.signerPublicKeys)) {
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const key of snapshot.signerPublicKeys) {
      if (typeof key === "string") {
        const trimmed = key.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          keys.push(trimmed);
        }
      }
    }
    clean.signerPublicKeys = keys;
  }
  if (typeof snapshot.threshold === "number") {
    clean.threshold = snapshot.threshold;
  }
  if (typeof snapshot.totalWeight === "number") {
    clean.totalWeight = snapshot.totalWeight;
  }
  if (typeof snapshot.requiredWeight === "number") {
    clean.requiredWeight = snapshot.requiredWeight;
  }
  if (snapshot.stellarTxHash !== undefined) {
    clean.stellarTxHash = snapshot.stellarTxHash ?? null;
  }
  if (snapshot.failureReason !== undefined) {
    clean.failureReason = snapshot.failureReason ?? null;
  }
  if (snapshot.expiresAt !== undefined) {
    clean.expiresAt = snapshot.expiresAt ?? null;
  }
  return clean;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => item === b[idx]);
  }
  return false;
}

/**
 * Build a strictly whitelisted, secret-free before/after state diff for a
 * treasury proposal lifecycle transition.
 */
export function buildTreasuryStateDiff(
  before: TreasuryProposalStateSnapshot | null,
  after: TreasuryProposalStateSnapshot
): TreasuryProposalStateDiff {
  const cleanBefore = sanitizeStateSnapshot(before);
  const cleanAfter = sanitizeStateSnapshot(after) as TreasuryProposalStateSnapshot;
  const changedFields: string[] = [];

  for (const key of ALLOWED_STATE_SNAPSHOT_KEYS) {
    const beforeVal = cleanBefore ? cleanBefore[key] : undefined;
    const afterVal = cleanAfter[key];
    if (beforeVal === undefined && afterVal === undefined) continue;
    if (!valuesEqual(beforeVal, afterVal)) {
      changedFields.push(key);
    }
  }

  return {
    before: cleanBefore,
    after: cleanAfter,
    changedFields,
  };
}

export interface PersistedAuditRecordShape {
  userId?: string | null;
  groupId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  correlationId?: string | null;
  metadata?: unknown;
}

export interface MultisigAuditExpectations {
  action?: string;
  entityType?: "treasury_proposal" | "treasury_tx_proposal" | "treasury_proposal_build";
  entityId?: string;
  groupId?: string;
  userId?: string | null;
  outcome?: "success" | "failure";
  actorPublicKey?: string;
  correlationId?: string;
  requireTxHash?: boolean;
  requireStateDiff?: boolean;
  forbiddenPayloads?: readonly string[];
}

/**
 * Automated verification helper asserting that a persisted treasury multisig
 * audit record conforms to the canonical transactional schema and contains
 * zero private keys, seeds, bearer tokens, or signed XDR envelope bytes.
 */
export function assertMultisigAuditRecord(
  record: PersistedAuditRecordShape,
  expectations: MultisigAuditExpectations = {}
): void {
  if (!record || typeof record !== "object") {
    throw new Error("Expected a persisted multisig audit record object");
  }
  if (!MULTISIG_PROPOSAL_AUDIT_ACTIONS.has(record.action)) {
    throw new Error(`Unexpected multisig audit action '${record.action}'`);
  }
  if (expectations.action && record.action !== expectations.action) {
    throw new Error(
      `Expected audit action '${expectations.action}', got '${record.action}'`
    );
  }
  if (!record.groupId || typeof record.groupId !== "string") {
    throw new Error("Multisig audit record must carry a non-empty groupId");
  }
  if (expectations.groupId && record.groupId !== expectations.groupId) {
    throw new Error(
      `Expected audit groupId '${expectations.groupId}', got '${record.groupId}'`
    );
  }
  if (!record.entityId || typeof record.entityId !== "string") {
    throw new Error("Multisig audit record must carry a non-empty entityId");
  }
  if (expectations.entityId && record.entityId !== expectations.entityId) {
    throw new Error(
      `Expected audit entityId '${expectations.entityId}', got '${record.entityId}'`
    );
  }
  if (expectations.entityType && record.entityType !== expectations.entityType) {
    throw new Error(
      `Expected audit entityType '${expectations.entityType}', got '${record.entityType}'`
    );
  }
  if (expectations.userId !== undefined && record.userId !== expectations.userId) {
    throw new Error(
      `Expected audit userId '${String(expectations.userId)}', got '${String(record.userId)}'`
    );
  }

  const meta =
    record.metadata && typeof record.metadata === "object"
      ? (record.metadata as Record<string, unknown>)
      : null;
  if (!meta) {
    throw new Error("Multisig audit record must carry a structured metadata object");
  }
  if (meta.outcome !== "success" && meta.outcome !== "failure") {
    throw new Error(
      `Multisig audit metadata must specify outcome 'success' or 'failure', got '${String(meta.outcome)}'`
    );
  }
  if (expectations.outcome && meta.outcome !== expectations.outcome) {
    throw new Error(
      `Expected audit outcome '${expectations.outcome}', got '${String(meta.outcome)}'`
    );
  }
  if (
    expectations.actorPublicKey &&
    meta.actorPublicKey !== expectations.actorPublicKey
  ) {
    throw new Error(
      `Expected actorPublicKey '${expectations.actorPublicKey}', got '${String(meta.actorPublicKey)}'`
    );
  }
  if (
    expectations.correlationId &&
    record.correlationId !== expectations.correlationId
  ) {
    throw new Error(
      `Expected correlationId '${expectations.correlationId}', got '${String(record.correlationId)}'`
    );
  }
  const shouldRequireTxHash =
    expectations.requireTxHash ?? record.entityType !== "treasury_proposal_build";
  if (
    shouldRequireTxHash &&
    (typeof meta.txHash !== "string" || meta.txHash.trim().length === 0)
  ) {
    throw new Error("Multisig proposal audit metadata must include non-empty txHash");
  }
  if (expectations.requireStateDiff) {
    const stateDiff =
      meta.stateDiff && typeof meta.stateDiff === "object"
        ? (meta.stateDiff as Record<string, unknown>)
        : null;
    if (!stateDiff) {
      throw new Error("Multisig proposal audit metadata must include a structured stateDiff object");
    }
    if (!stateDiff.after || typeof stateDiff.after !== "object") {
      throw new Error("Multisig proposal stateDiff must include an 'after' snapshot");
    }
    if (!Array.isArray(stateDiff.changedFields)) {
      throw new Error("Multisig proposal stateDiff must include a 'changedFields' array");
    }
    if (meta.before !== null && (typeof meta.before !== "object" || meta.before === undefined)) {
      throw new Error("Multisig proposal audit metadata must include 'before' (snapshot or null)");
    }
    if (!meta.after || typeof meta.after !== "object") {
      throw new Error("Multisig proposal audit metadata must include an 'after' snapshot");
    }
  }

  const leak = findSensitiveMultisigLeak(record, expectations.forbiddenPayloads);
  if (leak) {
    throw new Error(`Multisig audit safety assertion failed: ${leak}`);
  }
}
