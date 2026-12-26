/**
 * Strict Zod validation schemas and parse helpers for group member role
 * mutation endpoints (#1328).
 *
 * Reuses the canonical group role primitives from `src/schemas/groups.ts` so
 * route OpenAPI annotations and request-validation middleware stay in sync
 * with zero schema drift.
 */
import { z } from "zod";
import {
  GROUP_ROLES,
  groupRoleSchema,
  groupIdSchema,
  memberIdSchema,
  groupParamsSchema,
  groupMemberParamsSchema,
  memberRoleSchema,
  changeMemberRoleSchema,
  type GroupRole,
  type MemberRoleInput,
  type ChangeMemberRoleInput,
} from "../schemas/groups";

/**
 * Strict path-parameter schema for `POST /groups/:id/members/role`.
 * Rejects unexpected path keys and enforces bounded identifier format.
 */
export const strictGroupRoleParamsSchema = z
  .object({
    id: groupIdSchema,
  })
  .strict();

export type StrictGroupRoleParams = z.infer<typeof strictGroupRoleParamsSchema>;

/** Parse and validate a `PATCH /groups/:id/members/:memberId` role body. */
export function parseMemberRoleUpdateBody(input: unknown): MemberRoleInput {
  return memberRoleSchema.parse(input);
}

/** Safely parse a `PATCH /groups/:id/members/:memberId` role body. */
export function safeParseMemberRoleUpdateBody(input: unknown) {
  return memberRoleSchema.safeParse(input);
}

/** Parse and validate a `POST /groups/:id/members/role` body. */
export function parseChangeMemberRoleBody(input: unknown): ChangeMemberRoleInput {
  return changeMemberRoleSchema.parse(input);
}

/** Safely parse a `POST /groups/:id/members/role` body. */
export function safeParseChangeMemberRoleBody(input: unknown) {
  return changeMemberRoleSchema.safeParse(input);
}

export {
  GROUP_ROLES,
  groupRoleSchema,
  groupIdSchema,
  memberIdSchema,
  groupParamsSchema,
  groupMemberParamsSchema,
  memberRoleSchema,
  changeMemberRoleSchema,
  type GroupRole,
  type MemberRoleInput,
  type ChangeMemberRoleInput,
};
