/**
 * Dedicated rate-limiting middleware configuration for SEP-10 authentication routes (#1338).
 *
 * Centralizes `@fastify/rate-limit` route options for SEP-10 challenge generation
 * (`/auth/challenge`, `/sep10/challenge`) and signed challenge verification
 * (`/auth/verify`, `/sep10/verify`), delegating policy thresholds and IP bucket
 * keying to `src/lib/rate-limit.ts` so `tests/rate-limit-wiring.test.ts` invariants
 * remain authoritative and operator environment variables take effect consistently.
 */
import {
  rateLimited,
  rateLimitPolicies,
  type RateLimitPolicy,
} from "../lib/rate-limit";

export const SEP10_RATE_LIMIT_POLICIES = {
  challenge: "authChallenge",
  verify: "authVerify",
} as const;

export interface Sep10RateLimitConfigSnapshot {
  challenge: RateLimitPolicy;
  verify: RateLimitPolicy;
}

export interface Sep10RateLimitErrorContext {
  after: string;
  max: number;
  ttl?: number;
}

export interface Sep10RateLimitErrorPayload {
  statusCode: 429;
  code: "RATE_LIMITED";
  message: string;
  error: {
    code: "RATE_LIMITED";
    message: string;
    retryAfter?: number;
  };
  retryAfter?: number;
  limit: number;
}

/**
 * Returns the active SEP-10 challenge and verification rate-limit policies
 * resolved from environment-backed application config.
 */
export function getSep10RateLimitConfig(): Sep10RateLimitConfigSnapshot {
  const policies = rateLimitPolicies();
  return {
    challenge: policies[SEP10_RATE_LIMIT_POLICIES.challenge],
    verify: policies[SEP10_RATE_LIMIT_POLICIES.verify],
  };
}

/**
 * Formats a standardized HTTP 429 error payload matching Mergepay's OpenAPI
 * error envelope for standalone or plugin-scoped `@fastify/rate-limit`
 * registrations guarding SEP-10 routes.
 */
export function buildSep10RateLimitError(
  context: Sep10RateLimitErrorContext
): Sep10RateLimitErrorPayload {
  const message = `SEP-10 authentication rate limit exceeded. Retry after ${context.after}.`;
  const retryAfter =
    typeof context.ttl === "number" && Number.isFinite(context.ttl)
      ? Math.max(1, Math.ceil(context.ttl / 1000))
      : undefined;

  return {
    statusCode: 429,
    code: "RATE_LIMITED",
    message,
    error: {
      code: "RATE_LIMITED",
      message,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    },
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    limit: context.max,
  };
}

function withSep10ExceededLogging(
  policyName: (typeof SEP10_RATE_LIMIT_POLICIES)[keyof typeof SEP10_RATE_LIMIT_POLICIES]
) {
  const base = rateLimited(policyName);
  const baseOnExceeded = base.config.rateLimit.onExceeded;

  return {
    config: {
      ...base.config,
      rateLimit: {
        ...base.config.rateLimit,
        onExceeded: (req: any, key: string) => {
          baseOnExceeded?.(req, key);
          req.log?.warn?.(
            {
              event: "sep10_rate_limit_exceeded",
              policy: policyName,
              key,
              ip: req.ip,
              method: req.method,
              url: req.url,
            },
            `SEP-10 rate limit exceeded (${policyName})`
          );
        },
      },
    },
  };
}

/**
 * Fastify route options applying the SEP-10 challenge rate-limit policy (`authChallenge`).
 * Keyed strictly by client IP to prevent account enumeration via 429 responses.
 */
export function sep10ChallengeRateLimit() {
  return withSep10ExceededLogging(SEP10_RATE_LIMIT_POLICIES.challenge);
}

/**
 * Fastify route options applying the SEP-10 verification rate-limit policy (`authVerify`).
 * Uses a tighter, isolated IP-keyed bucket separate from challenge requests.
 */
export function sep10VerifyRateLimit() {
  return withSep10ExceededLogging(SEP10_RATE_LIMIT_POLICIES.verify);
}
