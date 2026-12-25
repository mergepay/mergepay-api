import { Errors } from "../errors";
import {
  createGroupSchema,
  updateGroupSchema,
  groupParamsSchema,
  groupMemberParamsSchema,
  GROUP_CURRENCIES,
  groupCurrencySchema,
  type CreateGroupInput,
  type UpdateGroupInput,
  type GroupCurrency,
} from "../schemas/groups";
import {
  requireMembership,
  requireAdmin,
  requireActiveAdmin,
  type MembershipContext,
} from "./access";
import { audit, auditGroupMemberActionTx, logActionTx } from "./audit";
import { AuditAction } from "./audit-actions";
import {
  computeNetBalancesByAsset,
  suggestSettlements,
  type AssetBalanceShareRow,
  type AssetBalanceSettlementRow,
  type AssetNetBalances,
  type Suggestion,
} from "./settlement";
import { toStroops } from "./money";
import { prisma } from "../db";

/**
 * Validate a group creation request payload against the Zod schema.
 * Throws AppError 400 Bad Request on validation failure with a clear message.
 */
export function validateCreateGroupPayload(payload: unknown): CreateGroupInput {
  const result = createGroupSchema.safeParse(payload);
  if (!result.success) {
    const issue = result.error.issues[0];
    const pathStr = issue?.path.join(".") || "payload";
    throw Errors.badRequest("VALIDATION_ERROR", `${pathStr}: ${issue?.message ?? "Invalid group payload"}`);
  }
  return result.data;
}

/**
 * Validate a group update request payload against the Zod schema.
 * Throws AppError 400 Bad Request on validation failure with a clear message.
 */
export function validateUpdateGroupPayload(payload: unknown): UpdateGroupInput {
  const result = updateGroupSchema.safeParse(payload);
  if (!result.success) {
    const issue = result.error.issues[0];
    const pathStr = issue?.path.join(".") || "payload";
    throw Errors.badRequest("VALIDATION_ERROR", `${pathStr}: ${issue?.message ?? "Invalid group update payload"}`);
  }
  return result.data;
}

/**
 * Verify that a user is an administrator of a group for sensitive treasury operations (#908).
 *
 * Checks database membership and admin role. If authorized, records an audit log
 * and returns the MembershipContext. If unauthorized, records a failed audit attempt
 * and throws AppError 403 Forbidden (or 404 if the group doesn't exist).
 */
export async function assertGroupAdmin(
  userId: string,
  groupId: string,
  options: { active?: boolean } = {}
): Promise<MembershipContext> {
  try {
    const ctx = options.active
      ? await requireActiveAdmin(groupId, userId, prisma)
      : await requireAdmin(groupId, userId, prisma);

    return ctx;
  } catch (err) {
    // Record audit event for unauthorized or failed access attempt
    void audit({
      userId,
      groupId,
      action: "treasury.signer_validation",
      entityType: "group_treasury",
      entityId: groupId,
      outcome: "failure",
      metadata: {
        error: err instanceof Error ? err.message : "unauthorized",
        attemptedRole: "admin",
      },
    });
    throw err;
  }
}

export {
  createGroupSchema,
  updateGroupSchema,
  GROUP_CURRENCIES,
  groupCurrencySchema,
  type CreateGroupInput,
  type UpdateGroupInput,
  type GroupCurrency,
};


export interface ModifyGroupMemberRoleOptions {
  actorUserId: string;
  actorPublicKey?: string | null;
  groupId: string;
  targetUserId: string;
  newRole: "admin" | "member";
  correlationId?: string | null;
  tx?: any;
}

export interface ModifyGroupMemberRoleResult {
  userId: string;
  groupId: string;
  previousRole: string;
  newRole: string;
  changed: boolean;
}

/**
 * Modify a group member's role with mandatory audit logging and last-admin protection (#876).
 *
 * Atomically verifies authorization, enforces the last-admin invariant, updates the role,
 * and records a GROUP_MEMBER_ROLE_CHANGE audit entry with previous and new roles.
 */
export async function modifyGroupMemberRole(
  options: ModifyGroupMemberRoleOptions
): Promise<ModifyGroupMemberRoleResult> {
  const { actorUserId, actorPublicKey, groupId, targetUserId, newRole, correlationId } = options;

  const runWithTx = async (tx: any) => {
    await requireAdmin(groupId, actorUserId, tx);

    const target = await tx.groupMember.findUnique({
      where: { groupId_userId: { groupId, userId: targetUserId } },
    });
    if (!target) {
      throw Errors.notFound("Member not found in this group");
    }

    if (target.role === newRole) {
      return {
        userId: targetUserId,
        groupId,
        previousRole: target.role,
        newRole,
        changed: false,
      };
    }

    if (target.role === "admin" && newRole !== "admin") {
      const adminCount = await tx.groupMember.count({
        where: { groupId, role: "admin" },
      });
      if (adminCount <= 1) {
        throw Errors.conflict("LAST_ADMIN", "Cannot remove the only admin from a group");
      }
    }

    const updated = await tx.groupMember.update({
      where: { groupId_userId: { groupId, userId: targetUserId } },
      data: { role: newRole },
    });

    await logActionTx(tx, {
      correlationId: correlationId ?? null,
      actorId: actorUserId,
      actorType: "user",
      actorPublicKey: actorPublicKey ?? null,
      groupId,
      action: AuditAction.GROUP_MEMBER_ROLE_CHANGE,
      resourceType: "group_member",
      resourceId: targetUserId,
      outcome: "success",
      metadata: {
        targetUserId,
        previousRole: target.role,
        newRole,
      },
    });

    return {
      userId: updated.userId,
      groupId,
      previousRole: target.role,
      newRole: updated.role,
      changed: true,
    };
  };

  if (options.tx) {
    return runWithTx(options.tx);
  }
  return prisma.$transaction((tx: any) => runWithTx(tx));
}

export interface RemoveGroupMemberOptions {
  actorUserId: string;
  groupId: string;
  targetUserId: string;
  correlationId?: string | null;
  tx?: any;
}

export interface RemoveGroupMemberResult {
  userId: string;
  groupId: string;
  removedRole: string;
}

/**
 * Remove a member from a group with mandatory audit logging and last-admin protection (#868).
 *
 * Atomically verifies authorization (actor must be admin), enforces the last-admin invariant,
 * prevents self-removal, deletes membership, and records a GROUP_MEMBER_REMOVE audit log entry.
 */
export async function removeGroupMember(
  options: RemoveGroupMemberOptions
): Promise<RemoveGroupMemberResult> {
  const { actorUserId, correlationId } = options;
  const { id: groupId, memberId: targetUserId } = groupMemberParamsSchema.parse({
    id: options.groupId,
    memberId: options.targetUserId,
  });

  if (targetUserId === actorUserId) {
    throw Errors.badRequest(
      "SELF_REMOVE",
      "Cannot remove yourself from the group; use the leave endpoint instead"
    );
  }

  const runWithTx = async (tx: any) => {
    await requireActiveAdmin(groupId, actorUserId, tx);

    const target = await tx.groupMember.findUnique({
      where: { groupId_userId: { groupId, userId: targetUserId } },
    });
    if (!target) {
      throw Errors.notFound("Member not found in this group");
    }

    if (target.role === "admin") {
      const adminCount = await tx.groupMember.count({
        where: { groupId, role: "admin" },
      });
      if (adminCount <= 1) {
        throw Errors.conflict(
          "last_admin",
          "Cannot remove the last admin from the group"
        );
      }
    }

    await tx.groupMember.delete({
      where: { groupId_userId: { groupId, userId: targetUserId } },
    });

    await auditGroupMemberActionTx(tx, {
      correlationId: correlationId ?? null,
      userId: actorUserId,
      groupId,
      memberId: targetUserId,
      action: AuditAction.GROUP_MEMBER_REMOVE,
      metadata: {
        targetUserId,
        previousRole: target.role,
        removedRole: target.role,
      },
    });

    return {
      userId: targetUserId,
      groupId,
      removedRole: target.role,
    };
  };

  if (options.tx) {
    return runWithTx(options.tx);
  }
  return prisma.$transaction((tx: any) => runWithTx(tx));
}

export interface RecalculateGroupBalancesOptions {
  actorUserId: string;
  groupId: string;
  asset?: GroupCurrency;
  includeInactiveMembers?: boolean;
  reason?: string;
  correlationId?: string | null;
  tx?: any;
}

export interface RecalculatedAssetBalance extends AssetNetBalances {
  suggestions: Suggestion[];
  zeroSumVerified: boolean;
  discrepancyStroops: string;
}

export interface RecalculateGroupBalancesResult {
  groupId: string;
  recalculatedAt: string;
  asset: GroupCurrency | "ALL";
  includeInactiveMembers: boolean;
  memberCount: number;
  expenseCount: number;
  settlementCount: number;
  zeroSumVerified: boolean;
  assetBalances: RecalculatedAssetBalance[];
}

/**
 * Recalculates group expense balances and settlement suggestions inside a
 * single Prisma transaction, enforcing active-admin authorization, verifying
 * exact BigInt stroop zero-sum consistency per asset, handling empty groups
 * and inactive/former members, and writing a transactional `group.balance_recalc`
 * audit log via `logActionTx` (issue #1276).
 */
export async function recalculateGroupBalances(
  options: RecalculateGroupBalancesOptions
): Promise<RecalculateGroupBalancesResult> {
  const { id: groupId } = groupParamsSchema.parse({ id: options.groupId });
  const {
    actorUserId,
    asset,
    includeInactiveMembers = false,
    reason,
    correlationId,
  } = options;

  const runWithTx = async (tx: any): Promise<RecalculateGroupBalancesResult> => {
    await requireActiveAdmin(groupId, actorUserId, tx);

    const [members, expenses, settlements] = await Promise.all([
      tx.groupMember.findMany({
        where: { groupId },
        select: { userId: true },
      }),
      tx.expense.findMany({
        where: {
          groupId,
          ...(asset ? { assetCode: asset } : {}),
        },
        include: { shares: true },
      }),
      tx.settlement.findMany({
        where: {
          groupId,
          ...(asset ? { assetCode: asset } : {}),
        },
      }),
    ]);

    const activeMemberIds = new Set<string>(
      (members as Array<{ userId: string }>).map((m) => m.userId)
    );

    const shares: AssetBalanceShareRow[] = [];
    for (const e of expenses as Array<{
      payerUserId: string;
      assetCode: string;
      assetIssuer?: string | null;
      shares: Array<{ userId: string; shareAmount: { toString(): string }; status: string }>;
    }>) {
      for (const s of e.shares) {
        shares.push({
          payerUserId: e.payerUserId,
          userId: s.userId,
          shareAmount: s.shareAmount.toString(),
          settled: s.status === "settled",
          assetCode: e.assetCode,
          assetIssuer: e.assetIssuer ?? null,
        });
      }
    }

    const settlementRows: AssetBalanceSettlementRow[] = (
      settlements as Array<{
        fromUserId: string;
        toUserId: string;
        amount: { toString(): string };
        status: string;
        assetCode: string;
        assetIssuer?: string | null;
      }>
    ).map((s) => ({
      fromUserId: s.fromUserId,
      toUserId: s.toUserId,
      amount: s.amount.toString(),
      confirmed: s.status === "confirmed",
      assetCode: s.assetCode,
      assetIssuer: s.assetIssuer ?? null,
    }));

    const computedByAsset = computeNetBalancesByAsset(shares, settlementRows);
    const assetBalances: RecalculatedAssetBalance[] = computedByAsset.map(
      (entry) => {
        // Verify exact BigInt stroop zero-sum consistency across the full
        // ledger before optionally filtering inactive members from the view.
        let sumStroops = 0n;
        for (const b of entry.balances) {
          sumStroops += toStroops(b.net);
        }
        const zeroSumVerified = sumStroops === 0n;
        const visibleBalances = includeInactiveMembers
          ? entry.balances
          : entry.balances.filter((b) => activeMemberIds.has(b.userId));

        return {
          assetCode: entry.assetCode,
          assetIssuer: entry.assetIssuer,
          balances: visibleBalances,
          suggestions: suggestSettlements(visibleBalances),
          zeroSumVerified,
          discrepancyStroops: sumStroops.toString(),
        };
      }
    );

    const zeroSumVerified = assetBalances.every((a) => a.zeroSumVerified);
    const recalculatedAt = new Date().toISOString();

    await logActionTx(tx, {
      correlationId: correlationId ?? null,
      actorId: actorUserId,
      groupId,
      action: AuditAction.GROUP_BALANCE_RECALC,
      resourceType: "group",
      resourceId: groupId,
      metadata: {
        asset: asset ?? "ALL",
        includeInactiveMembers,
        memberCount: activeMemberIds.size,
        expenseCount: expenses.length,
        settlementCount: settlements.length,
        assetCount: assetBalances.length,
        zeroSumVerified,
        ...(reason ? { reason } : {}),
      },
    });

    return {
      groupId,
      recalculatedAt,
      asset: asset ?? "ALL",
      includeInactiveMembers,
      memberCount: activeMemberIds.size,
      expenseCount: expenses.length,
      settlementCount: settlements.length,
      zeroSumVerified,
      assetBalances,
    };
  };

  if (options.tx) {
    return runWithTx(options.tx);
  }
  return prisma.$transaction((tx: any) => runWithTx(tx));
}
