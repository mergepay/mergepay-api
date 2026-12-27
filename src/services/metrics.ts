/**
 * In-memory request, rate-limiting, and validation-error metrics collector
 * for administrative monitoring (issue #1322).
 *
 * All dynamic labels (route patterns, offending field names, policy names) are
 * normalized and bounded to a fixed maximum number of keys so unbounded client
 * input cannot grow heap memory.
 */

export type ValidationErrorSource =
  | "zod"
  | "fastify_schema"
  | "json_syntax"
  | "other";

export type MetricsSection = "all" | "rateLimiting" | "validation";

export interface RateLimitingMetricsSnapshot {
  totalBlocked: number;
  byPolicy: Record<string, number>;
  byRoute: Record<string, number>;
}

export interface ValidationErrorMetricsSnapshot {
  total: number;
  bySource: Record<ValidationErrorSource, number>;
  byRoute: Record<string, number>;
  byField: Record<string, number>;
}

export interface ApiMetricsSnapshot {
  startedAt: string;
  uptimeSeconds: number;
  lastUpdatedAt: string | null;
  requests: {
    total: number;
  };
  rateLimiting?: RateLimitingMetricsSnapshot;
  validationErrors?: ValidationErrorMetricsSnapshot;
}

export interface MetricsSnapshotOptions {
  section?: MetricsSection;
  topRoutesLimit?: number;
}

const DEFAULT_MAX_BUCKET_KEYS = 100;
const OVERFLOW_BUCKET_KEY = "__other__";
const MAX_LABEL_LENGTH = 128;

function normalizeLabel(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const cleaned = raw.split("?", 1)[0].trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_LABEL_LENGTH
    ? cleaned.slice(0, MAX_LABEL_LENGTH)
    : cleaned;
}

function incrementBounded(
  map: Map<string, number>,
  key: string,
  maxKeys: number
): void {
  const existing = map.get(key);
  if (existing !== undefined) {
    map.set(key, existing + 1);
    return;
  }
  if (map.size >= maxKeys) {
    map.set(OVERFLOW_BUCKET_KEY, (map.get(OVERFLOW_BUCKET_KEY) ?? 0) + 1);
    return;
  }
  map.set(key, 1);
}

function toSortedRecord(
  map: Map<string, number>,
  limit?: number
): Record<string, number> {
  const entries = [...map.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0].localeCompare(b[0]);
  });
  const sliced = limit !== undefined ? entries.slice(0, limit) : entries;
  const result: Record<string, number> = {};
  for (const [key, count] of sliced) {
    result[key] = count;
  }
  return result;
}

export class ApiMetricsCollector {
  private readonly maxBucketKeys: number;
  private startedAtMs: number;
  private lastUpdatedAt: string | null = null;
  private totalRequests = 0;

  private rateLimitTotalBlocked = 0;
  private rateLimitByPolicy = new Map<string, number>();
  private rateLimitByRoute = new Map<string, number>();

  private validationTotal = 0;
  private validationBySource: Record<ValidationErrorSource, number> = {
    zod: 0,
    fastify_schema: 0,
    json_syntax: 0,
    other: 0,
  };
  private validationByRoute = new Map<string, number>();
  private validationByField = new Map<string, number>();

  constructor(maxBucketKeys: number = DEFAULT_MAX_BUCKET_KEYS) {
    this.maxBucketKeys = Math.max(1, maxBucketKeys);
    this.startedAtMs = Date.now();
  }

  recordRequest(): void {
    this.totalRequests += 1;
  }

  recordRateLimitBlock(params: { policy?: string; route?: string }): void {
    const policy = normalizeLabel(params.policy, "global");
    const route = normalizeLabel(params.route, "unknown");
    this.rateLimitTotalBlocked += 1;
    incrementBounded(this.rateLimitByPolicy, policy, this.maxBucketKeys);
    incrementBounded(this.rateLimitByRoute, route, this.maxBucketKeys);
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordValidationError(params: {
    source: ValidationErrorSource;
    route?: string;
    field?: string;
  }): void {
    const route = normalizeLabel(params.route, "unknown");
    this.validationTotal += 1;
    this.validationBySource[params.source] += 1;
    incrementBounded(this.validationByRoute, route, this.maxBucketKeys);
    if (params.field && params.field.trim().length > 0) {
      const field = normalizeLabel(params.field, "unknown");
      incrementBounded(this.validationByField, field, this.maxBucketKeys);
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  snapshot(options: MetricsSnapshotOptions = {}): ApiMetricsSnapshot {
    const section: MetricsSection = options.section ?? "all";
    const topRoutesLimit = options.topRoutesLimit;
    const nowMs = Date.now();

    const base: ApiMetricsSnapshot = {
      startedAt: new Date(this.startedAtMs).toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((nowMs - this.startedAtMs) / 1000)),
      lastUpdatedAt: this.lastUpdatedAt,
      requests: {
        total: this.totalRequests,
      },
    };

    if (section === "all" || section === "rateLimiting") {
      base.rateLimiting = {
        totalBlocked: this.rateLimitTotalBlocked,
        byPolicy: toSortedRecord(this.rateLimitByPolicy),
        byRoute: toSortedRecord(this.rateLimitByRoute, topRoutesLimit),
      };
    }

    if (section === "all" || section === "validation") {
      base.validationErrors = {
        total: this.validationTotal,
        bySource: { ...this.validationBySource },
        byRoute: toSortedRecord(this.validationByRoute, topRoutesLimit),
        byField: toSortedRecord(this.validationByField, topRoutesLimit),
      };
    }

    return base;
  }

  reset(): void {
    this.startedAtMs = Date.now();
    this.lastUpdatedAt = null;
    this.totalRequests = 0;
    this.rateLimitTotalBlocked = 0;
    this.rateLimitByPolicy.clear();
    this.rateLimitByRoute.clear();
    this.validationTotal = 0;
    this.validationBySource = {
      zod: 0,
      fastify_schema: 0,
      json_syntax: 0,
      other: 0,
    };
    this.validationByRoute.clear();
    this.validationByField.clear();
  }
}

export const apiMetrics = new ApiMetricsCollector();

export function resetApiMetrics(): void {
  apiMetrics.reset();
}
