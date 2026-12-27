import { timingSafeEqual } from "node:crypto";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../config";
import { prisma } from "../db";
import { Errors } from "../errors";
import { openApiErrorResponses } from "../lib/openapi";
import { requireUser } from "../plugins/auth";
import { apiMetrics } from "../services/metrics";

const metricsQuerySchema = z
  .object({
    section: z.enum(["all", "rateLimiting", "validation"]).default("all"),
    topRoutesLimit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

function matchesInternalMetricsToken(
  authorizationHeader: string | undefined,
  configuredToken: string | undefined
): boolean {
  if (!configuredToken || !authorizationHeader?.startsWith("Bearer ")) {
    return false;
  }
  const presented = authorizationHeader.slice("Bearer ".length).trim();
  if (!presented) return false;
  const presentedBuf = Buffer.from(presented, "utf8");
  const configuredBuf = Buffer.from(configuredToken, "utf8");
  if (presentedBuf.length !== configuredBuf.length) {
    return false;
  }
  return timingSafeEqual(presentedBuf, configuredBuf);
}

export default async function metricsRoutes(app: FastifyInstance) {
  async function authorizeAdminMetrics(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const internalToken = config.ADMIN_METRICS_TOKEN;
    if (matchesInternalMetricsToken(req.headers.authorization, internalToken)) {
      return;
    }

    await app.authenticate(req, reply);
    const user = requireUser(req);

    const adminMembership = await prisma.groupMember.findFirst({
      where: { userId: user.id, role: "admin" },
      select: { id: true },
    });

    if (!adminMembership) {
      throw Errors.forbidden(
        "Admin privileges are required to access API metrics"
      );
    }
  }

  app.get(
    "/metrics",
    {
      preHandler: authorizeAdminMetrics,
      schema: {
        tags: ["System"],
        summary: "Request validation and rate-limiting metrics summary",
        description:
          "Administrative monitoring endpoint returning aggregated request volume, rate-limiting block counters, and request validation failure tallies. Restricted to authenticated group administrators or callers presenting the configured internal metrics bearer token.",
        querystring: {
          type: "object",
          additionalProperties: true,
          properties: {
            section: {
              type: "string",
              enum: ["all", "rateLimiting", "validation"],
              description: "Subset of metrics to include in the response",
            },
            topRoutesLimit: {
              type: "string",
              description:
                "Maximum number of route/field buckets returned per breakdown (1-50, default 20)",
            },
          },
        },
        response: {
          200: {
            description: "Aggregated API request validation and rate-limiting metrics",
            type: "object",
            required: ["startedAt", "uptimeSeconds", "lastUpdatedAt", "requests"],
            properties: {
              startedAt: { type: "string", format: "date-time" },
              uptimeSeconds: { type: "integer" },
              lastUpdatedAt: { type: ["string", "null"], format: "date-time" },
              requests: {
                type: "object",
                required: ["total"],
                properties: {
                  total: { type: "integer" },
                },
              },
              rateLimiting: {
                type: "object",
                required: ["totalBlocked", "byPolicy", "byRoute"],
                properties: {
                  totalBlocked: { type: "integer" },
                  byPolicy: {
                    type: "object",
                    additionalProperties: { type: "integer" },
                  },
                  byRoute: {
                    type: "object",
                    additionalProperties: { type: "integer" },
                  },
                },
              },
              validationErrors: {
                type: "object",
                required: ["total", "bySource", "byRoute", "byField"],
                properties: {
                  total: { type: "integer" },
                  bySource: {
                    type: "object",
                    required: ["zod", "fastify_schema", "json_syntax", "other"],
                    properties: {
                      zod: { type: "integer" },
                      fastify_schema: { type: "integer" },
                      json_syntax: { type: "integer" },
                      other: { type: "integer" },
                    },
                  },
                  byRoute: {
                    type: "object",
                    additionalProperties: { type: "integer" },
                  },
                  byField: {
                    type: "object",
                    additionalProperties: { type: "integer" },
                  },
                },
              },
            },
          },
          ...openApiErrorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const query = metricsQuerySchema.parse(req.query ?? {});
      return apiMetrics.snapshot({
        section: query.section,
        topRoutesLimit: query.topRoutesLimit,
      });
    }
  );
}
