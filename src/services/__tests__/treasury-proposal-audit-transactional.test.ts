/**
 * Unit tests for issue #1215: treasury proposal creation and signing must
 * write their audit records through the transactional helper (`logActionTx`
 * / `auditMultisigActionTx`, which wraps it) using the caller's Prisma
 * transaction client, not the best-effort, non-transactional `audit()` /
 * `logAction()` path.
 *
 * `treasury-proposals.ts` and `treasury-signatures.ts` already call
 * `auditMultisigActionTx(tx, ...)` inside their `prisma.$transaction`
 * callbacks for `TREASURY_PROPOSAL_CREATED` and `TREASURY_PROPOSAL_SIGNED`
 * (see the `tx.auditLog.create` call inside `auditTx`). These tests pin that
 * contract at the `audit.ts` layer without a live database:
 *
 *  - A successful mutation appends exactly one audit record on the
 *    transaction client that was handed to it (never the ambient `prisma`
 *    singleton), proving the row commits atomically with the state change.
 *  - A failing audit write *propagates* rather than being swallowed, which is
 *    precisely what causes `prisma.$transaction(...)` to reject and roll back
 *    the whole mutation — i.e. an audit failure can never produce a mutation
 *    with no matching audit row ("orphan" drift in the other direction), and
 *    conversely the mutation's own failure (simulated by the transaction
 *    throwing after the audit write resolves) must not leave the audit write
 *    committed, since the tx client is the same one Postgres rolls back.
 */
import { describe, it, expect, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { auditTx, logActionTx, auditMultisigActionTx } from "../audit";
import { AuditAction } from "../audit-actions";

/** Minimal stand-in for `Prisma.TransactionClient`, just the bits audit.ts touches. */
function makeFakeTx(createImpl: (data: unknown) => Promise<unknown>) {
  return {
    auditLog: { create: vi.fn(createImpl) },
  } as unknown as Prisma.TransactionClient;
}

describe("logActionTx / auditMultisigActionTx — transactional audit (#1215)", () => {
  it("writes the audit row through the supplied transaction client, not the ambient prisma singleton", async () => {
    const tx = makeFakeTx(async (data) => ({ id: "audit_1", ...(data as object) }));

    await logActionTx(tx, {
      actorId: "user_1",
      groupId: "group_1",
      action: AuditAction.TREASURY_PROPOSAL_CREATED,
      resourceType: "treasury_proposal",
      resourceId: "proposal_1",
      metadata: { threshold: 2 },
    });

    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    const call = (tx.auditLog.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.data.action).toBe("treasury.proposal.created");
    expect(call.data.entityType).toBe("treasury_proposal");
    expect(call.data.entityId).toBe("proposal_1");
  });

  it("auditMultisigActionTx maps proposal params onto logActionTx and writes on the transaction client", async () => {
    const tx = makeFakeTx(async (data) => ({ id: "audit_2", ...(data as object) }));

    await auditMultisigActionTx(tx, {
      userId: "user_2",
      groupId: "group_1",
      actorPublicKey: "GABC",
      action: AuditAction.TREASURY_PROPOSAL_SIGNED,
      proposalId: "proposal_1",
      metadata: { signatureCount: 1, threshold: 2 },
    });

    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    const call = (tx.auditLog.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.data.action).toBe("treasury.proposal.signed");
    expect(call.data.entityType).toBe("treasury_proposal");
    expect(call.data.entityId).toBe("proposal_1");
  });

  it("never includes private key, seed, or token fields even if a caller mistakenly passes them in metadata", async () => {
    const tx = makeFakeTx(async (data) => ({ id: "audit_3", ...(data as object) }));

    await auditMultisigActionTx(tx, {
      userId: "user_3",
      groupId: "group_1",
      actorPublicKey: "GABC",
      action: AuditAction.TREASURY_PROPOSAL_CREATED,
      proposalId: "proposal_2",
      metadata: {
        threshold: 2,
        // Deliberately "sensitive-looking" keys — sanitizeAuditMetadata must
        // strip these before the row is persisted.
        privateKey: "SBXXXXSECRET",
        seed: "SBXXXXSECRET",
        token: "bearer-abc123",
      } as Record<string, unknown>,
    });

    const call = (tx.auditLog.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const rawMetadata = call.data.metadata;
    const metadata: Record<string, unknown> =
      typeof rawMetadata === "string" ? JSON.parse(rawMetadata) : rawMetadata;
    // sanitizeAuditMetadata redacts sensitive-looking keys rather than
    // dropping them, so the raw secret value must never survive.
    expect(metadata.privateKey).not.toBe("SBXXXXSECRET");
    expect(metadata.seed).not.toBe("SBXXXXSECRET");
    expect(metadata.token).not.toBe("bearer-abc123");
  });

  it("propagates a failed audit write instead of swallowing it, so the caller's $transaction rejects and rolls back", async () => {
    const tx = makeFakeTx(async () => {
      throw new Error("db write failed");
    });

    await expect(
      auditMultisigActionTx(tx, {
        userId: "user_4",
        groupId: "group_1",
        actorPublicKey: "GABC",
        action: AuditAction.TREASURY_PROPOSAL_CREATED,
        proposalId: "proposal_3",
        metadata: {},
      })
    ).rejects.toThrow("db write failed");
  });

  it("simulated $transaction: when the mutation after a successful audit write throws, Prisma rolls back and no commit is observed", async () => {
    // Model what prisma.$transaction actually guarantees: everything the
    // callback does against `tx` only becomes durable if the callback
    // resolves. We simulate this with a `committed` flag that only flips
    // true if the whole callback succeeds — mirroring real transactional
    // semantics without a live database.
    let committed = false;
    const writes: unknown[] = [];
    const tx = makeFakeTx(async (data) => {
      writes.push(data);
      return { id: "audit_4", ...(data as object) };
    });

    async function runTransaction(cb: (tx: Prisma.TransactionClient) => Promise<void>) {
      await cb(tx);
      committed = true; // only reached if cb resolved without throwing
    }

    await expect(
      runTransaction(async (txClient) => {
        await auditTx(txClient, {
          action: AuditAction.TREASURY_PROPOSAL_SIGNED,
          entityType: "treasury_proposal",
          entityId: "proposal_4",
        });
        // The state-changing mutation itself fails *after* the audit write
        // was issued — e.g. a later DB constraint violation.
        throw new Error("mutation failed after audit write");
      })
    ).rejects.toThrow("mutation failed after audit write");

    // The audit write was attempted...
    expect(writes).toHaveLength(1);
    // ...but the transaction as a whole never committed, so in a real
    // Postgres transaction that row — and every other write made through
    // this `tx` — would be rolled back together. No orphan audit entry
    // survives a failed mutation.
    expect(committed).toBe(false);
  });

  it("a fully successful create-then-audit sequence commits exactly one matching audit record", async () => {
    let committed = false;
    const writes: unknown[] = [];
    const tx = makeFakeTx(async (data) => {
      writes.push(data);
      return { id: "audit_5", ...(data as object) };
    });

    async function runTransaction(cb: (tx: Prisma.TransactionClient) => Promise<void>) {
      await cb(tx);
      committed = true;
    }

    await runTransaction(async (txClient) => {
      await auditMultisigActionTx(txClient, {
        userId: "user_5",
        groupId: "group_1",
        actorPublicKey: "GABC",
        action: AuditAction.TREASURY_PROPOSAL_CREATED,
        proposalId: "proposal_5",
        metadata: { threshold: 2 },
      });
    });

    expect(committed).toBe(true);
    expect(writes).toHaveLength(1);
    expect((writes[0] as { data: { action: string } }).data.action).toBe(
      "treasury.proposal.created"
    );
  });
});
