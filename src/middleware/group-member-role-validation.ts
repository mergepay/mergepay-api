/**
 * Fastify Zod request validation middleware for group member role mutation
 * endpoints (#1328).
 *
 * Enforces strict Zod validation on path parameters and JSON request bodies
 * before the route handler opens a Prisma transaction or records audit logs.
 * Built on `validateRequest`, so validation failures throw a raw `ZodError`
 * rendered as `400 VALIDATION_ERROR` by the central error handler, and the
 * `REQUEST_VALIDATION_HOOK` marker guarantees group admin authorization runs
 * ahead of request validation.
 */
import type { preHandlerHookHandler } from "fastify";
import { validateRequest } from "./validate-request";
import {
  groupMemberParamsSchema,
  memberRoleSchema,
  strictGroupRoleParamsSchema,
  changeMemberRoleSchema,
} from "../validations/group-member-role";

/**
 * Validation middleware for `PATCH /groups/:id/members/:memberId`.
 * Validates strict `{ id, memberId }` path params and `{ role }` JSON body.
 */
export const validateMemberRolePatchMiddleware: preHandlerHookHandler =
  validateRequest({
    params: groupMemberParamsSchema,
    body: memberRoleSchema,
  });

/**
 * Validation middleware for `POST /groups/:id/members/role`.
 * Validates strict `{ id }` path params and `{ userId, role }` JSON body.
 */
export const validateMemberRoleChangeMiddleware: preHandlerHookHandler =
  validateRequest({
    params: strictGroupRoleParamsSchema,
    body: changeMemberRoleSchema,
  });

export type MemberRoleMutationEndpoint = "patch" | "change";

/**
 * Factory for selecting the group member role mutation validation middleware.
 */
export function createGroupMemberRoleValidationMiddleware(
  endpoint: MemberRoleMutationEndpoint
): preHandlerHookHandler {
  return endpoint === "patch"
    ? validateMemberRolePatchMiddleware
    : validateMemberRoleChangeMiddleware;
}
