import { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db";
import { stellarAccountIdSchema } from "../lib/stellar-validation";
import { config } from "../config";
import { Errors } from "../errors";
import { requireUser } from "../plugins/auth";
import { requireMembership, requireAdmin, requireActiveAdmin } from "../services/access";
import { groupMembership, requireGroupAdmin, requireGroupMember } from "../middleware";
import { validateRequest } from "../middleware/validate-request";
import { stellar } from "../services/stellar";
import { inviteCode } from "../services/codes";
import { auditGroupMemberActionTx, auditTx, logActionTx } from "../services/audit";
import { rateLimited } from "../lib/rate-limit";
import { AuditAction } from "../services/audit-actions";
import {
  serializeGroup,
  serializeInvitation,
  serializeInvite,
  serializeMember,
} from "../serializers";
import {
  createGroupSchema,
  updateGroupSchema,
  directInviteSchema,
  legacyInviteSchema,
  joinGroupSchema,
  memberRoleSchema,
  changeMemberRoleSchema,
  groupParamsSchema,
  groupMemberParamsSchema,
  groupListQuerySchema,
  groupMemberListQuerySchema,
  recalculateGroupBalanceQuerySchema,
  recalculateGroupBalanceBodySchema,
  type RecalculateGroupBalanceQuery,
  type RecalculateGroupBalanceBody,
  type MemberRoleInput,
  type ChangeMemberRoleInput,
} from "../schemas/groups";
import {
  groupPrimaryAsset,
  loadGroupBalances,
} from "../services/group-balances";
import { recalculateGroupBalances, removeGroupMember } from "../services/groups";
import { composeWhere } from "../schemas/common";
import {
  buildPage,
  encodeCursor,
  encodeMemberCursor,
  requireMemberCursor,
  requireCursor,
  takeForPage,
} from "../lib/pagination";
import {
  openApiBody,
  openApiErrorResponses,
  openApiIdParams,
  openApiOkResponse,
  openApiQuery,
  openApiResponse,
  openApiSchemaRef,
} from "../lib/openapi";

const GROUP_BALANCE_CACHE_TTL_MS = 30_000;
const groupBalanceCache = new Map<string, { expiresAt: number; balances: { asset: "XLM" | "USDC"; balance: string }[] }>();

export function clearGroupBalanceCache(): void {
  groupBalanceCache.clear();
}

/*
 * Request schemas shared by the handlers (for validation) and the route
 * OpenAPI annotations (for documentation). The strict bodies, params, and
 * role rules live in src/schemas/groups.ts (issue #707) — this file binds
 * them to the routes rather than re-declaring the shapes, so the documented
 * shape and the enforced shape are the same objects and cannot drift.
 */

/**
 * Documentation-only body schema for `POST /groups/:id/invite`, which accepts
 * either a Stellar public key or the legacy `maxUses`/`expiresInHours` pair
 * (and an empty body). A single permissive schema documents both branches
 * without letting Fastify's request validation reject one of them — the
 * handler still enforces each branch with its own strict schema below.
 */
const inviteBodyDocSchema = z
  .object({
    publicKey: stellarAccountIdSchema.optional(),
    maxUses: z.number().int().min(1).optional(),
    expiresInHours: z.number().int().min(1).optional(),
  });

/** Documentation-only body for `PATCH /groups/:id` (the strict one is `updateGroupSchema`). */
const updateGroupDocSchema = z
  .object({
    name: z.string().optional(),
    description: z.string().nullable().optional(),
  });

export default async function groupRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);

  // -- create -----------------------------------------------------------------
  app.post(
    "/groups",
    {
      ...rateLimited("groupCreate"),
      schema: {
        tags: ["Groups"],
        summary: "Create a group",
        description:
          "Creates a group owned by the caller, who is added to it as its first admin. 409 if a unique constraint rejects the write (e.g. a duplicate first membership).",
        body: {
          ...openApiBody(createGroupSchema),
        },
        response: {
          ...openApiResponse({ group: openApiSchemaRef("Group") }, ["group"]),
          ...openApiErrorResponses(400, 401, 409),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const body = createGroupSchema.parse(req.body);

    const group = await prisma.$transaction(async (tx) => {
      const created = await tx.group.create({
        data: {
          name: body.name,
          description: body.description,
          createdByUserId: auth.id,
          members: { create: { userId: auth.id, role: "admin" } },
        },
      });
req.log.info({ userId: auth.id, groupId: created.id, action: "group.create" }, "Audit: group created");
      await logActionTx(tx, {
        correlationId: req.id,
        actorId: auth.id,
        groupId: created.id,
        actorType: "user",
        action: AuditAction.GROUP_CREATE,
        resourceType: "group",
        resourceId: created.id,
        outcome: "success",
        metadata: { name: body.name },
      });
      return created;
    });
    return { group: serializeGroup(group) };
  });

  // -- list (with summaries) -------------------------------------------------
  //
  // Paginated because each row costs a balance computation, so an unbounded
  // list would scale that work with a user's group count. Membership rows are
  // ordered by `joinedAt`, which is this resource's creation timestamp, so the
  // shared cursor helpers are given that field as `createdAt`.
  app.get(
    "/groups",
    {
      schema: {
        tags: ["Groups"],
        summary: "List the caller's groups",
        description:
          "Returns the groups the caller belongs to, each with a member count and the caller's net balance. Keyset-paginated.",
        querystring: openApiQuery({
          limit: { type: "string", description: "Page size." },
          cursor: {
            type: "string",
            description: "Opaque continuation token from `meta.nextCursor`.",
          },
          order: { type: "string", description: "`asc` or `desc` (default)." },
        }),
        response: {
          ...openApiResponse(
            {
              groups: {
                type: "array",
                items: openApiSchemaRef("Group"),
              },
              meta: { type: "object", additionalProperties: true },
            },
            ["groups", "meta"]
          ),
          ...openApiErrorResponses(400, 401),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const {
      cursor,
      limit,
      order,
      role,
      archived,
      treasuryEnabled,
      createdByUserId,
    } = groupListQuerySchema.parse(req.query ?? {});
    const position = requireCursor(cursor);

    const cursorScope = position
      ? {
          OR: [
            { joinedAt: { [order === "desc" ? "lt" : "gt"]: position.createdAt } },
            {
              joinedAt: position.createdAt,
              id: { [order === "desc" ? "lt" : "gt"]: position.id },
            },
          ],
        }
      : {};

    const filters = [
      { userId: auth.id },
      ...(role ? [{ role }] : []),
      ...(archived === undefined ? [] : [{ group: { archived } }]),
      ...(treasuryEnabled === undefined ? [] : [{ group: { treasuryEnabled } }]),
      ...(createdByUserId ? [{ group: { createdByUserId } }] : []),
    ];
    const where = composeWhere(filters, cursorScope);

    const memberships = await prisma.groupMember.findMany({
      where,
      include: { group: { include: { _count: { select: { members: true } } } } },
      orderBy: [{ joinedAt: order }, { id: order }],
      take: takeForPage(limit),
    });

    const { items, meta } = buildPage(
      memberships.map((m) => ({ ...m, createdAt: m.joinedAt })),
      limit,
      order
    );

    const groups = await Promise.all(
      items.map(async (m) => {
        const balances = await loadGroupBalances(m.groupId);
        const asset = await groupPrimaryAsset(m.groupId);
        const yourNet =
          balances.find((b) => b.userId === auth.id)?.net ?? "0";
        return {
          ...serializeGroup(m.group),
          memberCount: m.group._count.members,
          yourNet,
          netAssetCode: asset.assetCode,
        };
      })
    );

    return { groups, meta };
  });

  // -- on-chain balance -------------------------------------------------------
  app.get(
    "/groups/:id/balance",
    {
      preHandler: requireGroupMember({ param: "id" }),
      schema: {
        tags: ["Groups"],
        summary: "Get a group's on-chain treasury balances",
        description:
          "Returns the XLM and configured stable-asset balances held by the group's treasury account. Cached briefly.",
        params: openApiIdParams(),
        response: {
          ...openApiResponse(
            {
              balances: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: true,
                  properties: {
                    asset: { type: "string", enum: ["XLM", "USDC"] },
                    balance: { type: "string" },
                  },
                },
              },
            },
            ["balances"]
          ),
          ...openApiErrorResponses(401, 403),
        },
      },
    },
    async (req) => {
    const { id } = groupParamsSchema.parse(req.params);

    const cached = groupBalanceCache.get(id);
    if (cached && cached.expiresAt > Date.now()) {
      return { balances: cached.balances };
    }
    if (cached) groupBalanceCache.delete(id);

    const group = await prisma.group.findUnique({
      where: { id },
      select: { treasuryAccountPublicKey: true },
    });
    if (!group?.treasuryAccountPublicKey) {
      const balances: { asset: "XLM" | "USDC"; balance: string }[] = [];
      groupBalanceCache.set(id, { expiresAt: Date.now() + GROUP_BALANCE_CACHE_TTL_MS, balances });
      return { balances };
    }

    const account = await stellar.loadAccount(group.treasuryAccountPublicKey);
    if (!account.exists) {
      const balances: { asset: "XLM" | "USDC"; balance: string }[] = [];
      groupBalanceCache.set(id, { expiresAt: Date.now() + GROUP_BALANCE_CACHE_TTL_MS, balances });
      return { balances };
    }

    const balances = account.balances
      .filter((balance) =>
        balance.assetCode === "XLM" ||
        (balance.assetCode === "USDC" && balance.assetIssuer === config.STABLE_ASSET_ISSUER)
      )
      .map((balance) => ({ asset: balance.assetCode as "XLM" | "USDC", balance: balance.balance }));

    groupBalanceCache.set(id, {
      expiresAt: Date.now() + GROUP_BALANCE_CACHE_TTL_MS,
      balances,
    });
    return { balances };
  });

  // -- recalculate balances (admin-only, issue #1276) -------------------------
  app.post(
    "/groups/:id/balance/recalculate",
    {
      preHandler: [
        requireGroupAdmin({ param: "id", active: true }),
        validateRequest({
          params: groupParamsSchema,
          query: recalculateGroupBalanceQuerySchema,
          body: recalculateGroupBalanceBodySchema.optional(),
        }),
      ],
      schema: {
        tags: ["Groups"],
        summary: "Recalculate group expense balances",
        description:
          "Admin-only. Recomputes per-asset member net balances and settlement suggestions inside a transaction, verifies exact stroop zero-sum consistency, clears cached treasury balances, and writes a `group.balance_recalc` audit entry.",
        params: openApiIdParams(),
        querystring: openApiQuery({
          asset: {
            type: "string",
            description: "Optional currency filter (`XLM` or `USDC`).",
          },
          includeInactiveMembers: {
            type: "string",
            description:
              "When `true`, include non-active/former members with historical ledger entries.",
          },
        }),
        response: {
          ...openApiResponse(
            {
              groupId: { type: "string" },
              recalculatedAt: { type: "string" },
              asset: { type: "string" },
              includeInactiveMembers: { type: "boolean" },
              memberCount: { type: "number" },
              expenseCount: { type: "number" },
              settlementCount: { type: "number" },
              zeroSumVerified: { type: "boolean" },
              assetBalances: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
            },
            [
              "groupId",
              "recalculatedAt",
              "asset",
              "includeInactiveMembers",
              "memberCount",
              "expenseCount",
              "settlementCount",
              "zeroSumVerified",
              "assetBalances",
            ]
          ),
          ...openApiErrorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
      const auth = requireUser(req);
      const { id } = req.params as { id: string };
      const query = req.query as RecalculateGroupBalanceQuery;
      const body = (req.body ?? {}) as RecalculateGroupBalanceBody;

      const result = await recalculateGroupBalances({
        actorUserId: auth.id,
        groupId: id,
        asset: body.asset ?? query.asset,
        includeInactiveMembers:
          body.includeInactiveMembers ?? query.includeInactiveMembers,
        reason: body.reason,
        correlationId: req.id,
      });

      groupBalanceCache.delete(id);
      return result;
    }
  );

  // -- detail -----------------------------------------------------------------
  app.get(
    "/groups/:id",
    {
      preHandler: requireGroupMember({ param: "id" }),
      schema: {
        tags: ["Groups"],
        summary: "Get a group's detail and members",
        description:
          "Returns the group, a page of its members, the caller's role, and pagination metadata.",
        params: openApiIdParams(),
        querystring: openApiQuery({
          limit: { type: "string", description: "Member page size." },
          cursor: {
            type: "string",
            description: "Opaque member continuation token from `meta.nextCursor`.",
          },
          order: { type: "string", description: "`asc` or `desc` (default)." },
        }),
        response: {
          ...openApiResponse(
            {
              group: openApiSchemaRef("Group"),
              members: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
              yourRole: { type: "string" },
              meta: { type: "object", additionalProperties: true },
            },
            ["group", "members", "yourRole", "meta"]
          ),
          ...openApiErrorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
    const { id } = groupParamsSchema.parse(req.params);
    const { cursor, limit, order, role, userId, search } = groupMemberListQuerySchema.parse(
      req.query ?? {}
    );
    const position = requireMemberCursor(cursor);
    const ctx = groupMembership(req);

    const group = await prisma.group.findUnique({ where: { id } });
    if (!group) throw Errors.notFound("Group not found");

    const comparator = order === "asc" ? "gt" : "lt";
    const cursorScope = position
      ? {
          OR: [
            { user: { displayName: { [comparator]: position.displayName } } },
            {
              user: { displayName: position.displayName },
              id: { [comparator]: position.id },
            },
          ],
        }
      : {};

    const filters = [
      { groupId: id },
      ...(role ? [{ role }] : []),
      ...(userId ? [{ userId }] : []),
      ...(search
        ? [{ user: { displayName: { contains: search, mode: "insensitive" as const } } }]
        : []),
    ];
    const where = composeWhere(filters, cursorScope);

    const members = await prisma.groupMember.findMany({
      where,
      include: { user: true },
      orderBy: [{ user: { displayName: order } }, { id: order }],
      take: takeForPage(limit),
    });

    const hasMore = members.length > limit;
    const results = hasMore ? members.slice(0, limit) : members;
    const last = results[results.length - 1];
    const nextCursor = hasMore && last
      ? encodeMemberCursor(last.user.displayName, last.id)
      : null;

    return {
      group: serializeGroup(group),
      members: results.map(serializeMember),
      yourRole: ctx.role,
      meta: { nextCursor, hasMore, limit, order },
    };
  });

  // -- update (metadata) ------------------------------------------------------
  //
  // The request body is validated by `updateGroupSchema` before any
  // authorization work runs, so a malformed payload is a 400 regardless of
  // who sent it. Treasury fields are deliberately absent from the schema:
  // rotating the treasury account is the treasury-enable route's job, with
  // its own funding checks and audit action, and a metadata update must not
  // be able to touch signing configuration.
  app.patch(
    "/groups/:id",
    {
      // Strict: settings may only be changed by an admin of a *live* group
      // (archived groups are read-only, issue #648).
      preHandler: requireGroupAdmin({ param: "id", active: true }),
      schema: {
        tags: ["Groups"],
        summary: "Update a group",
        description:
          "Admin-only. Updates the group's name and/or description. Treasury configuration is managed on its own endpoint and cannot be changed here.",
        params: openApiIdParams(),
        body: {
          ...openApiBody(updateGroupDocSchema),
        },
        response: {
          ...openApiResponse({ group: openApiSchemaRef("Group") }, ["group"]),
          ...openApiErrorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id } = groupParamsSchema.parse(req.params);
    // Strict parse: unknown keys (including treasury fields) are a 400.
    const body = updateGroupSchema.parse(req.body);

    const group = await prisma.$transaction(async (tx) => {
      await requireAdmin(id, auth.id, tx);
      const updated = await tx.group.update({
        where: { id },
        data: {
          ...(body.name !== undefined && { name: body.name }),
          ...(body.description !== undefined && { description: body.description }),
        },
      });
      await auditTx(tx, {
        correlationId: req.id,
        userId: auth.id,
        groupId: id,
        action: "group.update",
        entityType: "group",
        entityId: id,
        metadata: {
          ...(body.name !== undefined && { name: body.name }),
          ...(body.description !== undefined && { description: body.description }),
        },
      });
      return updated;
    });
    return { group: serializeGroup(group) };
  });

  // -- invite (by public key or invite code) ---------------------------------
  app.post(
    "/groups/:id/invite",
    {
      ...rateLimited("groupInvite"),
      // Strict: adding members to an archived group would reopen a closed
      // group, so invitations require an admin of a live group.
      preHandler: requireGroupAdmin({ param: "id", active: true }),
      schema: {
        tags: ["Groups"],
        summary: "Invite a user to a group",
        description:
          "Admin-only. With `publicKey`, creates a direct invitation for that Stellar account (201). Otherwise mints a legacy invite code (200).",
        params: openApiIdParams(),
        body: {
          ...openApiBody(inviteBodyDocSchema),
        },
        response: {
          200: {
            description: "Invite code created",
            type: "object",
            additionalProperties: true,
            properties: { invite: { type: "object", additionalProperties: true, example: { code: "ABCD2345", maxUses: 10 } } },
          },
          201: {
            description: "Direct invitation created",
            type: "object",
            additionalProperties: true,
            properties: { invitation: { type: "object", additionalProperties: true, example: { id: "inv_123", status: "PENDING", inviteePublicKey: "GABC...XYZ" } } },
          },
          ...openApiErrorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (req, reply) => {
    const auth = requireUser(req);
    const { id } = groupParamsSchema.parse(req.params);

    // Direct invitation by Stellar public key
    if (
      typeof req.body === "object" &&
      req.body &&
      "publicKey" in req.body
    ) {
      const body = directInviteSchema.parse(req.body);

      // The admin check and the invitation write happen inside one
      // transaction so a concurrent demotion/removal of `auth.id` between
      // the check and the write cannot let a former admin sneak an
      // invitation through.
      const invitation = await prisma.$transaction(async (tx) => {
        await requireAdmin(id, auth.id, tx);

        // Check if invitee is already a member
        const inviteeUser = await tx.user.findUnique({
          where: { stellarPublicKey: body.publicKey },
        });
        if (inviteeUser) {
          const existingMember = await tx.groupMember.findUnique({
            where: {
              groupId_userId: { groupId: id, userId: inviteeUser.id },
            },
          });
          if (existingMember) {
            throw Errors.conflict(
              "ALREADY_MEMBER",
              "This user is already a member of the group"
            );
          }
        }

        // Check for existing pending invitation
        const existingInvitation = await tx.invitation.findFirst({
          where: {
            groupId: id,
            inviteePublicKey: body.publicKey,
            status: "PENDING",
          },
        });
        if (existingInvitation) {
          throw Errors.conflict(
            "INVITATION_PENDING",
            "An invitation for this user is already pending"
          );
        }

        const created = await tx.invitation.create({
          data: {
            groupId: id,
            inviteePublicKey: body.publicKey,
            status: "PENDING",
          },
        });

        await auditTx(tx, {
        correlationId: req.id,
          userId: auth.id,
          groupId: id,
          action: "group.invite",
          entityType: "invitation",
          entityId: created.id,
          metadata: { inviteePublicKey: body.publicKey },
        });

        return created;
      });

      return reply.status(201).send({ invitation: serializeInvitation(invitation) });
    }

    // Legacy invite code generation
    const body = legacyInviteSchema.parse(req.body ?? {});

    const expiresAt = body.expiresInHours
      ? new Date(Date.now() + body.expiresInHours * 3600_000)
      : null;

    const invite = await prisma.$transaction(async (tx) => {
      await requireAdmin(id, auth.id, tx);
      const created = await tx.invite.create({
        data: {
          groupId: id,
          code: inviteCode(),
          createdByUserId: auth.id,
          maxUses: body.maxUses ?? null,
          expiresAt,
        },
      });
      await auditTx(tx, {
        correlationId: req.id,
        userId: auth.id,
        groupId: id,
        action: "group.invite_code_create",
        entityType: "invite",
        entityId: created.id,
      });
      return created;
    });
    return { invite: serializeInvite(invite, config.WEB_URL) };
  });

  // -- join -------------------------------------------------------------------
  app.post(
    "/groups/join",
    {
      ...rateLimited("groupJoin"),
      schema: {
        tags: ["Groups"],
        summary: "Join a group with an invite code",
        description:
          "Adds the caller to the group the invite code belongs to. Re-using a code the caller has already redeemed is a no-op.",
        body: {
          ...openApiBody(joinGroupSchema),
        },
        response: {
          200: {
            description: "Joined group",
            type: "object",
            additionalProperties: true,
            properties: { group: { type: "object", additionalProperties: true } },
          },
          ...openApiErrorResponses(400, 401, 404),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const body = joinGroupSchema.parse(req.body);

    const invite = await prisma.invite.findUnique({
      where: { code: body.code.toUpperCase() },
    });
    if (!invite) throw Errors.notFound("Invite not found");
    if (invite.expiresAt && invite.expiresAt < new Date()) {
      throw Errors.badRequest("invite_expired", "This invite has expired");
    }
    if (invite.maxUses != null && invite.uses >= invite.maxUses) {
      throw Errors.badRequest("invite_used_up", "This invite has reached its use limit");
    }

    const existing = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: invite.groupId, userId: auth.id } },
    });

    if (!existing) {
      await prisma.$transaction(async (tx) => {
        await tx.groupMember.create({
          data: { groupId: invite.groupId, userId: auth.id, role: "member" },
        });
        await tx.invite.update({
          where: { id: invite.id },
          data: { uses: { increment: 1 } },
        });
        await logActionTx(tx, {
        correlationId: req.id,
          actorId: auth.id,
          groupId: invite.groupId,
          actorType: "user",
          action: AuditAction.GROUP_JOIN,
          resourceType: "group",
          resourceId: invite.groupId,
          outcome: "success",
          metadata: { inviteId: invite.id },
        });
      });
    }

    const group = await prisma.group.findUnique({
      where: { id: invite.groupId },
    });
    return { group: serializeGroup(group) };
  });

  // -- leave ------------------------------------------------------------------
  app.post(
    "/groups/:id/leave",
    {
      // Leaving is deliberately allowed for members of an archived group:
      // archival must not trap a user in a group they can no longer act in.
      preHandler: requireGroupMember({ param: "id" }),
      schema: {
        tags: ["Groups"],
        summary: "Leave a group",
        description:
          "Removes the caller from the group. A sole admin cannot leave while other members remain.",
        params: openApiIdParams(),
        response: {
          ...openApiOkResponse(),
          ...openApiErrorResponses(401, 403, 404, 409),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id } = groupParamsSchema.parse(req.params);

    // The membership check, the last-admin guard, and the removal all run
    // inside one transaction so a concurrent leave/removal by another admin
    // can't race past the last-admin check and leave the group ownerless.
    await prisma.$transaction(async (tx) => {
      const ctx = await requireMembership(id, auth.id, tx);

      if (ctx.role === "admin") {
        const [adminCount, totalCount] = await Promise.all([
          tx.groupMember.count({ where: { groupId: id, role: "admin" } }),
          tx.groupMember.count({ where: { groupId: id } }),
        ]);
        if (adminCount === 1 && totalCount > 1) {
          throw Errors.conflict(
            "last_admin",
            "Promote another member to admin before leaving"
          );
        }
      }

      await tx.groupMember.delete({
        where: { groupId_userId: { groupId: id, userId: auth.id } },
      });
      await auditTx(tx, {
        correlationId: req.id,
        userId: auth.id,
        groupId: id,
        action: "group.leave",
        entityType: "group",
        entityId: id,
      });
    });
    return { ok: true };
  });

  // -- remove member ---------------------------------------------------------
  app.patch(
    "/groups/:id/members/:memberId",
    {
      // Standardized on the shared `validateRequest` hook (issue #1177) so
      // every group member management route validates params/body through
      // the same centralized Zod schemas and preHandler wiring, instead of
      // parsing ad hoc inside the handler. `groupAccessPlugin` reorders this
      // hook to run after the admin guard regardless of array position.
      preHandler: [
        requireGroupAdmin({ param: "id", active: true }),
        validateRequest({ params: groupMemberParamsSchema, body: memberRoleSchema }),
      ],
      schema: {
        tags: ["Groups"],
        summary: "Update a group member's role",
        description:
          "Admin-only alias of `POST /groups/:id/members/role` addressed by member user id, used to promote or demote a member.",
        params: {
          type: "object",
          properties: {
            id: { type: "string" },
            memberId: { type: "string" },
          },
          required: ["id", "memberId"],
        },
        body: {
          ...openApiBody(memberRoleSchema),
        },
        response: {
          200: {
            description: "Member updated",
            type: "object",
            additionalProperties: true,
            properties: { member: { type: "object", additionalProperties: true, example: { userId: "usr_123", role: "admin" } } },
          },
          ...openApiErrorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id, memberId } = req.params as { id: string; memberId: string };
    const body = req.body as MemberRoleInput;
    const updated = await prisma.$transaction(async (tx) => {
      await requireActiveAdmin(id, auth.id, tx);
      const member = await tx.groupMember.findUnique({
        where: { groupId_userId: { groupId: id, userId: memberId } },
        include: { user: true },
      });
      if (!member) throw Errors.notFound("Member not found in this group");
      if (member.role === body.role) {
        return member;
      }
      // Same last-admin rule as POST /groups/:id/members/role (#1122).
      if (member.role === "admin" && body.role !== "admin") {
        const adminCount = await tx.groupMember.count({ where: { groupId: id, role: "admin" } });
        if (adminCount <= 1) {
          throw Errors.conflict("last_admin", "Cannot demote the last admin of the group");
        }
      }
      const result = await tx.groupMember.update({
        where: { groupId_userId: { groupId: id, userId: memberId } },
        data: { role: body.role },
        include: { user: true },
      });
      req.log.info(
        {
          userId: auth.id,
          groupId: id,
          memberId,
          previousRole: member.role,
          newRole: body.role,
          action: AuditAction.GROUP_MEMBER_ROLE_CHANGE,
        },
        "Audit: group member role updated"
      );
      await logActionTx(tx, {
        correlationId: req.id,
        actorId: auth.id,
        actorType: "user",
        actorPublicKey: auth.stellarPublicKey,
        groupId: id,
        action: AuditAction.GROUP_MEMBER_ROLE_CHANGE,
        resourceType: "group_member",
        resourceId: memberId,
        outcome: "success",
        metadata: {
          targetUserId: memberId,
          previousRole: member.role,
          newRole: body.role,
        },
      });
      return result;
    });
    return { member: serializeMember(updated) };
  });

  app.delete(
    "/groups/:id/members/:memberId",
    {
      preHandler: [
        requireGroupAdmin({ param: "id", active: true }),
        validateRequest({ params: groupMemberParamsSchema }),
      ],
      schema: {
        tags: ["Groups"],
        summary: "Remove a member from a group",
        description:
          "Admin-only. The caller cannot remove themselves (use the leave endpoint) and the last admin cannot be removed.",
        params: {
          type: "object",
          properties: {
            id: { type: "string" },
            memberId: { type: "string" },
          },
          required: ["id", "memberId"],
        },
        response: {
          ...openApiOkResponse(),
          ...openApiErrorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    // Already validated and written back by the `validateRequest` preHandler
    // above — re-parsing here would just repeat the same Zod check.
    const { id, memberId } = req.params as { id: string; memberId: string };

    await removeGroupMember({
      actorUserId: auth.id,
      groupId: id,
      targetUserId: memberId,
      correlationId: req.id,
    });

    return { ok: true };
  });

  /**
   * Change a member's role.
   *
   * The membership read, the last-admin guard, the update, and the audit
   * record all run in one transaction. That matters in both directions: a
   * concurrent demotion cannot slip past the guard and leave a group with no
   * admin, and the audit entry cannot survive a rolled-back change (or be
   * lost while the change commits). `auditTx` deliberately does not swallow
   * errors, so a failed audit write rolls the role change back with it.
   */
  app.post(
    "/groups/:id/members/role",
    {
      // See the matching note on the PATCH alias above (issue #1177): the
      // same centralized Zod schemas now validate through `validateRequest`
      // instead of being parsed again inside the handler.
      preHandler: [
        requireGroupAdmin({ param: "id", active: true }),
        validateRequest({ params: groupParamsSchema, body: changeMemberRoleSchema }),
      ],
      schema: {
        tags: ["Groups"],
        summary: "Change a member's role",
        description:
          "Admin-only. Promotes or demotes a member; demoting the last admin is rejected.",
        params: openApiIdParams(),
        body: {
          ...openApiBody(changeMemberRoleSchema),
        },
        response: {
          200: {
            description: "Role changed",
            type: "object",
            additionalProperties: true,
            properties: { member: { type: "object", additionalProperties: true, example: { userId: "usr_123", role: "member" } } },
          },
          ...openApiErrorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id } = req.params as { id: string };
    const body = req.body as ChangeMemberRoleInput;

    const updated = await prisma.$transaction(async (tx) => {
      // Authorization is re-checked inside the transaction so a concurrent
      // demotion of the caller cannot let an ex-admin land one last write.
      await requireActiveAdmin(id, auth.id, tx);

      const target = await tx.groupMember.findUnique({
        where: { groupId_userId: { groupId: id, userId: body.userId } },
      });
      if (!target) {
        throw Errors.notFound("Member not found in this group");
      }

      if (target.role === body.role) {
        // Nothing changed, so there is nothing to audit. Returning the current
        // membership keeps the endpoint idempotent for a retried request.
        return target;
      }

      // Demoting the last admin would leave the group unadministrable, with
      // no one able to promote anyone back.
      if (target.role === "admin" && body.role !== "admin") {
        const adminCount = await tx.groupMember.count({
          where: { groupId: id, role: "admin" },
        });
        if (adminCount <= 1) {
          throw Errors.conflict(
            "last_admin",
            "Cannot demote the last admin of the group"
          );
        }
      }

      const result = await tx.groupMember.update({
        where: { groupId_userId: { groupId: id, userId: body.userId } },
        data: { role: body.role },
      });

      await logActionTx(tx, {
        correlationId: req.id,
        actorId: auth.id,
        actorType: "user",
        actorPublicKey: auth.stellarPublicKey,
        groupId: id,
        action: AuditAction.GROUP_MEMBER_ROLE_CHANGE,
        resourceType: "group_member",
        resourceId: body.userId,
        outcome: "success",
        metadata: {
          targetUserId: body.userId,
          previousRole: target.role,
          newRole: body.role,
        },
      });

      return result;
    });

    return { member: { userId: updated.userId, role: updated.role } };
  });

  // -- archive ----------------------------------------------------------------
  app.post(
    "/groups/:id/archive",
    {
      // Archiving is the transition that *creates* the closed state, and it is
      // idempotent, so this guard does not require an already-live group.
      preHandler: requireGroupAdmin({ param: "id" }),
      schema: {
        tags: ["Groups"],
        summary: "Archive a group",
        description: "Admin-only. Marks the group archived; historical data is retained.",
        params: openApiIdParams(),
        response: {
          ...openApiResponse({ group: openApiSchemaRef("Group") }, ["group"]),
          ...openApiErrorResponses(401, 403, 404),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id } = groupParamsSchema.parse(req.params);

    const group = await prisma.$transaction(async (tx) => {
      await requireAdmin(id, auth.id, tx);
      const updated = await tx.group.update({
        where: { id },
        data: { archived: true },
      });
      await auditTx(tx, {
        correlationId: req.id,
        userId: auth.id,
        groupId: id,
        action: "group.archive",
        entityType: "group",
        entityId: id,
      });
      return updated;
    });
    return { group: serializeGroup(group) };
  });
}
