/**
 * Shared migration health check core (#1140).
 *
 * Extracted from scripts/check-migration-health.ts so the startup guard
 * (`src/lib/startup-migration-check.ts`) can import it without violating the
 * TypeScript `rootDir: "src"` constraint. The CLI entry point and report
 * formatter stay in scripts/check-migration-health.ts; this module only
 * exports what the server-side startup check needs.
 */

import { execSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export type MigrationHealthStatusCode =
  | "synced"
  | "pending_migrations"
  | "failed_migration"
  | "invalid_migration_files"
  | "history_diverged"
  | "schema_drift"
  | "drift_check_error"
  | "schema_invalid"
  | "connection_error"
  | "missing_database_url";

export interface MigrationHealthStatus {
  healthy: boolean;
  statusCode: MigrationHealthStatusCode;
  message: string;
  diagnostics: string[];
  remediation?: string[];
  pendingMigrationsCount?: number;
  pendingMigrations?: string[];
  driftDetails?: string[];
}

export type CommandRunner = (
  cmd: string,
  opts?: {
    env?: Record<string, string | undefined>;
    stdio?: "pipe" | "inherit" | "ignore";
    timeout?: number;
  }
) => string | Buffer;

const DRIFT_PREVIEW_LINES = 12;
const VALIDATION_PREVIEW_LINES = 6;
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DRIFT_PREVIEW_COMMAND =
  "npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script";
const DEFAULT_MIGRATIONS_DIR = "prisma/migrations";
/** `prisma migrate status` wording when the database and the directory disagree. */
const DIVERGED_HISTORY =
  /migration history and the migrations table from (?:your|the) database are different|migrations? from the database (?:are|is) not found locally/i;
const POSTGRES_CREDENTIALS = /(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi;

/**
 * Migration folders Prisma cannot apply: those whose `migration.sql` is
 * missing or blank. `migrate status` does not report a blank one.
 */
export function findInvalidMigrations(migrationsDir: string): string[] {
  if (!existsSync(migrationsDir)) return [];
  return readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => {
      const sql = join(migrationsDir, entry.name, "migration.sql");
      return !existsSync(sql) || statSync(sql).size === 0;
    })
    .map((entry) => entry.name)
    .sort();
}

function errorOutput(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as Error & { stdout?: unknown; stderr?: unknown };
  return [err.message, e.stdout, e.stderr]
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v))
    .join("\n");
}

function exitStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const candidate = err as { status?: unknown; exitCode?: unknown; code?: unknown };
  for (const value of [candidate.status, candidate.exitCode, candidate.code]) {
    if (typeof value === "number") return value;
  }
  return undefined;
}

export function redactSecrets(text: string, databaseUrl?: string): string {
  let redacted = text;
  if (databaseUrl) {
    redacted = redacted.split(databaseUrl).join("<DATABASE_URL>");
    try {
      const password = new URL(databaseUrl).password;
      if (password) {
        for (const candidate of new Set([password, decodeURIComponent(password)])) {
          if (candidate) redacted = redacted.split(candidate).join("***");
        }
      }
    } catch {
      // Not a parseable URL: the generic credential mask below still applies.
    }
  }
  return redacted.replace(POSTGRES_CREDENTIALS, "$1***$2");
}

export function extractDriftSql(rawOutput: string, databaseUrl?: string): string[] {
  const lines = redactSecrets(rawOutput, databaseUrl)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^(?:\+\+\+|---)/.test(line));

  const sqlLines = lines.filter((line) =>
    /^(?:--|CREATE|ALTER|DROP|COMMENT|RENAME|ADD|SET|UPDATE|INSERT|DELETE|INDEX|CONSTRAINT)\b/i.test(
      line
    )
  );
  const preview =
    sqlLines.length > 0
      ? sqlLines
      : lines.filter((line) => !/^(?:error|prisma|at |command failed|exit code)/i.test(line));
  return preview.slice(0, DRIFT_PREVIEW_LINES);
}

export function summarizeDriftDiagnostics(
  rawOutput: string,
  databaseUrl: string | undefined,
  maxLines = 10
): string[] {
  const redact = (value: string): string => {
    let redacted = databaseUrl ? value.split(databaseUrl).join("<DATABASE_URL>") : value;
    redacted = redacted.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "<DATABASE_URL>");
    redacted = redacted.replace(/(\/\/[^:/@\s]+:)[^@\s]+@/g, "$1<REDACTED>@");
    return redacted.trim();
  };

  const lines: string[] = [];
  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const line = redact(rawLine);
    if (!/^[+-]/.test(line) || /^(\+\+\+|---)/.test(line)) continue;
    if (!line || lines.includes(line)) continue;
    lines.push(line);
    if (lines.length >= maxLines) break;
  }
  return lines;
}

export function isTimeoutError(err: unknown): boolean {
  if (typeof err === "object" && err !== null) {
    const candidate = err as { code?: unknown; killed?: unknown; signal?: unknown };
    if (candidate.code === "ETIMEDOUT") return true;
    if (candidate.killed === true && (candidate.signal === "SIGTERM" || candidate.signal === "SIGKILL")) {
      return true;
    }
  }
  const text = errorOutput(err);
  return /\bETIMEDOUT\b|P1002|timed out/i.test(text);
}

export function extractValidationDiagnostics(
  rawOutput: string,
  databaseUrl?: string,
  maxLines = VALIDATION_PREVIEW_LINES
): string[] {
  const lines = redactSecrets(rawOutput, databaseUrl)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^(?:at |command failed|npm |npx |environment variables loaded|prisma schema loaded)/i.test(
          line
        )
    );

  const unique: string[] = [];
  for (const line of lines) {
    if (!unique.includes(line)) {
      unique.push(line);
      if (unique.length >= maxLines) break;
    }
  }
  return unique;
}

export function extractPendingMigrations(rawOutput: string): string[] {
  const names: string[] = [];
  const addName = (candidate: string) => {
    const trimmed = candidate.trim().replace(/[.,;]+$/, "");
    if (/^\d{8,14}_[A-Za-z0-9_-]+$/.test(trimmed) && !names.includes(trimmed)) {
      names.push(trimmed);
    }
  };

  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^\d{8,14}_[A-Za-z0-9_-]+$/.test(trimmed)) {
      addName(trimmed);
      continue;
    }
    const inlineMatch = trimmed.match(/have not yet been applied:\s*(.+)$/i);
    if (inlineMatch) {
      for (const part of inlineMatch[1].split(/[\s,]+/)) {
        addName(part);
      }
    }
  }
  return names;
}

export function parseConnectionError(rawError: string): string {
  if (rawError.includes("P1001") || /can't reach database server|\bECONNREFUSED\b/i.test(rawError)) {
    return "Database server unreachable: Verify database host, port, and network reachability.";
  }
  if (rawError.includes("P1002") || /timed out|\bETIMEDOUT\b/i.test(rawError)) {
    return "Database connection timed out: Server did not respond within timeout limit.";
  }
  if (rawError.includes("P1003") || /database does not exist/i.test(rawError)) {
    return "Target database does not exist on the database server.";
  }
  if (rawError.includes("P1017") || /server closed the connection/i.test(rawError)) {
    return "Database server unexpectedly closed connection.";
  }
  if (/authentication failed|password authentication failed/i.test(rawError)) {
    return "Database authentication failed: Invalid username or password credentials.";
  }
  return "Could not establish connection to the target database.";
}

function remediationFor(statusCode: MigrationHealthStatusCode): string[] {
  switch (statusCode) {
    case "missing_database_url":
      return [
        "Set DATABASE_URL in the environment (or .env) to the PostgreSQL connection string for this deployment.",
        "Re-run `npm run prisma:status` once it is set.",
      ];
    case "schema_invalid":
      return [
        "Run `npx prisma validate` locally to print the exact field/relation that is invalid.",
        "Fix prisma/schema.prisma, then re-run `npm run prisma:status`.",
      ];
    case "pending_migrations":
      return [
        "Apply the pending migrations with `npx prisma migrate deploy`.",
        "If a migration is missing from prisma/migrations, generate and commit it with `npx prisma migrate dev --name describe_your_change`.",
      ];
    case "failed_migration":
      return [
        "Inspect the failed migration in the `_prisma_migrations` table and the deploy log for the underlying SQL error.",
        "Fix the migration, then mark it with `npx prisma migrate resolve --rolled-back <migration_name>` and re-apply with `npx prisma migrate deploy`.",
        "Use `npx prisma migrate resolve --applied <migration_name>` only when the change was applied manually.",
      ];
    case "invalid_migration_files":
      return [
        "Restore the missing or empty `migration.sql` from version control, or delete the folder if it was never committed.",
      ];
    case "history_diverged":
      return [
        "Pull the latest `prisma/migrations` so it contains every migration the database has applied.",
        "Run `npx prisma migrate status` to list the names that differ.",
      ];
    case "schema_drift":
      return [
        "Generate a migration that captures the difference: `npx prisma migrate dev --name describe_your_change`.",
        `Preview the SQL that would reconcile the database first: \`${DRIFT_PREVIEW_COMMAND}\`.`,
        "If the database change was intentional and applied outside migrations, create a migration for it and commit both.",
      ];
    case "drift_check_error":
      return [
        `Run \`${DRIFT_PREVIEW_COMMAND}\` manually to see the full error.`,
        "Confirm the installed Prisma CLI supports `--from-schema-datasource` (`npx prisma --version`).",
        "Fix the reported problem and re-run `npm run prisma:check-drift`.",
      ];
    case "connection_error":
      return [
        "Confirm the PostgreSQL server is running and reachable from this machine/container.",
        "Check that DATABASE_URL points at the expected host, port, database and credentials for this environment.",
        "Re-run `npm run prisma:status` after fixing the connection.",
      ];
    case "synced":
      return [];
  }
}

export const DEFAULT_CONNECTION_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 1_000;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

export function checkMigrationHealth(options?: {
  databaseUrl?: string;
  execSyncFn?: CommandRunner;
  migrationsDir?: string;
  commandTimeoutMs?: number;
  /**
   * Transient `connection_error` results (CI's Postgres service reporting
   * healthy right before it actually accepts connections) are retried this
   * many times with a short backoff before being returned as a failure.
   * Every other status code is returned on the first attempt.
   */
  connectionRetries?: number;
  retryDelayMs?: number;
  sleepFn?: (ms: number) => void;
}): MigrationHealthStatus {
  const maxRetries = options?.connectionRetries ?? DEFAULT_CONNECTION_RETRIES;
  const retryDelayMsValue = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const sleep = options?.sleepFn ?? sleepSync;

  let result = checkMigrationHealthOnce(options);
  let attempt = 0;
  const retryNotices: string[] = [];
  while (result.statusCode === "connection_error" && attempt < maxRetries) {
    attempt += 1;
    retryNotices.push(
      `↻ Retrying migration health check (attempt ${attempt + 1} of ${maxRetries + 1}) after a connection error`
    );
    sleep(retryDelayMsValue);
    result = checkMigrationHealthOnce(options);
  }
  if (retryNotices.length > 0) {
    result = { ...result, diagnostics: [...retryNotices, ...result.diagnostics] };
  }
  return result;
}

function checkMigrationHealthOnce(options?: {
  databaseUrl?: string;
  execSyncFn?: CommandRunner;
  migrationsDir?: string;
  commandTimeoutMs?: number;
}): MigrationHealthStatus {
  const runner = options?.execSyncFn ?? execSync;
  const dbUrl = options?.databaseUrl ?? process.env.DATABASE_URL;
  const commandTimeoutMs = options?.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const diagnostics: string[] = [];

  if (!dbUrl) {
    diagnostics.push("❌ DATABASE_URL environment variable is not defined");
    return {
      healthy: false,
      statusCode: "missing_database_url",
      message: "DATABASE_URL is required to perform database migration health checks",
      diagnostics,
      remediation: remediationFor("missing_database_url"),
    };
  }

  const execOpts = {
    env: { ...process.env, DATABASE_URL: dbUrl },
    stdio: "pipe" as const,
    timeout: commandTimeoutMs,
  };

  // 1. Validate Prisma schema syntax
  try {
    runner("npx prisma validate", execOpts);
    diagnostics.push("✅ Prisma schema syntax and model relations verified");
  } catch (validateErr: unknown) {
    diagnostics.push("❌ Prisma schema validation failed: Syntax or model error detected");
    const detailLines = extractValidationDiagnostics(errorOutput(validateErr), dbUrl);
    for (const line of detailLines) {
      diagnostics.push(`   ${line}`);
    }
    return {
      healthy: false,
      statusCode: "schema_invalid",
      message: "Schema validation error: prisma/schema.prisma is not valid; run `npx prisma validate` for details",
      diagnostics,
      remediation: remediationFor("schema_invalid"),
    };
  }

  const invalid = findInvalidMigrations(options?.migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
  if (invalid.length > 0) {
    diagnostics.push(`❌ Migration folders without SQL: ${invalid.join(", ")}`);
    return {
      healthy: false,
      statusCode: "invalid_migration_files",
      message: "Some migrations have a missing or empty migration.sql and cannot be applied",
      diagnostics,
      remediation: remediationFor("invalid_migration_files"),
    };
  }

  // 2. Check Prisma migration status
  try {
    const statusOutput = runner("npx prisma migrate status", execOpts).toString();

    if (
      /following migration.*have not yet been applied/i.test(statusOutput) ||
      /\d+\s+migrations?\s+have not yet been applied/i.test(statusOutput) ||
      /unapplied migration/i.test(statusOutput)
    ) {
      const match = statusOutput.match(/(\d+)\s+migration.*have not yet been applied/i);
      const pendingNames = extractPendingMigrations(statusOutput);
      const pendingCount = match
        ? parseInt(match[1], 10)
        : pendingNames.length > 0
          ? pendingNames.length
          : undefined;
      diagnostics.push("⚠️ Database has pending unapplied migrations");
      if (pendingCount !== undefined) {
        diagnostics.push(`ℹ️ ${pendingCount} migration(s) awaiting application`);
      }
      if (pendingNames.length > 0) {
        diagnostics.push(`ℹ️ Pending migration(s): ${pendingNames.join(", ")}`);
      }
      return {
        healthy: false,
        statusCode: "pending_migrations",
        message: "Target database is behind: Pending migrations require execution",
        diagnostics,
        remediation: remediationFor("pending_migrations"),
        pendingMigrationsCount: pendingCount,
        ...(pendingNames.length > 0 ? { pendingMigrations: pendingNames } : {}),
      };
    }

    if (/failed to apply|migration.*was started but/i.test(statusOutput)) {
      diagnostics.push("❌ A migration failed to apply and must be resolved");
      return {
        healthy: false,
        statusCode: "failed_migration",
        message: "Target database has a failed migration: resolve it with `prisma migrate resolve`",
        diagnostics,
        remediation: remediationFor("failed_migration"),
      };
    }

    diagnostics.push("✅ Database schema is up to date: All migrations successfully applied");

    // 3. Confirm the migrated database matches schema.prisma (exit 2 = drift).
    let driftError: unknown;
    try {
      runner(
        "npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code",
        execOpts
      );
      diagnostics.push("✅ No drift between the database and prisma/schema.prisma");
    } catch (driftErr: unknown) {
      driftError = driftErr;
    }

    if (driftError !== undefined) {
      const driftOutput = errorOutput(driftError);
      if (isTimeoutError(driftError) || /P100[0-3]|P1017|authentication failed/i.test(driftOutput)) {
        throw driftError;
      }

      const status = exitStatus(driftError);
      if (status !== undefined && status !== 2) {
        diagnostics.push(
          `❌ Drift check could not complete: \`prisma migrate diff\` exited with code ${status}`
        );
        const errorPreview = extractValidationDiagnostics(driftOutput, dbUrl);
        for (const line of errorPreview) {
          diagnostics.push(`     ${line}`);
        }
        return {
          healthy: false,
          statusCode: "drift_check_error",
          message:
            "Unable to compare the database with prisma/schema.prisma: the drift check failed to run",
          diagnostics,
          remediation: remediationFor("drift_check_error"),
        };
      }

      diagnostics.push("❌ Schema drift detected between the database and prisma/schema.prisma");
      const driftLines = summarizeDriftDiagnostics(driftOutput, dbUrl);
      if (driftLines.length > 0) {
        diagnostics.push("ℹ️ Differing schema statements (redacted):");
        for (const line of driftLines) diagnostics.push(`   ${line}`);
      }
      const driftSql = extractDriftSql(driftOutput, dbUrl).filter(
        (line) => !driftLines.includes(line)
      );
      if (driftSql.length > 0) {
        diagnostics.push(
          "ℹ️ Drift preview (SQL that reconciles the database with prisma/schema.prisma):"
        );
        for (const line of driftSql) {
          diagnostics.push(`     ${line}`);
        }
        if (driftSql.length === DRIFT_PREVIEW_LINES) {
          diagnostics.push(`ℹ️ Preview truncated; run \`${DRIFT_PREVIEW_COMMAND}\` for the full diff.`);
        }
      }
      const driftDetails = [...driftLines, ...driftSql];
      if (driftDetails.length === 0) {
        diagnostics.push("ℹ️ Run `npm run prisma:check-drift` to inspect the full SQL diff.");
      }
      return {
        healthy: false,
        statusCode: "schema_drift",
        message: "Database schema has drifted from prisma/schema.prisma: add a migration to reconcile",
        diagnostics,
        remediation: remediationFor("schema_drift"),
        ...(driftDetails.length > 0 ? { driftDetails } : {}),
      };
    }

    return {
      healthy: true,
      statusCode: "synced",
      message: "Database migration health is optimal. Database is ready for deployment.",
      diagnostics,
      remediation: remediationFor("synced"),
    };
  } catch (err: unknown) {
    const errorText = errorOutput(err);
    // `migrate status` exits non-zero here, which is not a connection problem.
    if (DIVERGED_HISTORY.test(errorText)) {
      diagnostics.push("❌ The database's migration history differs from prisma/migrations");
      return {
        healthy: false,
        statusCode: "history_diverged",
        message: "Database has migrations that prisma/migrations does not match",
        diagnostics,
        remediation: remediationFor("history_diverged"),
      };
    }
    if (/failed to apply|migration.*(?:failed|was started but)/i.test(errorText)) {
      diagnostics.push("❌ A migration failed to apply and must be resolved");
      return {
        healthy: false,
        statusCode: "failed_migration",
        message: "Target database has a failed migration: resolve it with `prisma migrate resolve`",
        diagnostics,
        remediation: remediationFor("failed_migration"),
      };
    }
    if (/have not yet been applied|unapplied migration/i.test(errorText)) {
      const match = errorText.match(/(\d+)\s+migrations?.*have not yet been applied/i);
      const pendingNames = extractPendingMigrations(errorText);
      const pendingCount = match
        ? parseInt(match[1], 10)
        : pendingNames.length > 0
          ? pendingNames.length
          : undefined;
      diagnostics.push("⚠️ Database has pending unapplied migrations");
      if (pendingCount !== undefined) {
        diagnostics.push(`ℹ️ ${pendingCount} migration(s) awaiting application`);
      }
      if (pendingNames.length > 0) {
        diagnostics.push(`ℹ️ Pending migration(s): ${pendingNames.join(", ")}`);
      }
      return {
        healthy: false,
        statusCode: "pending_migrations",
        message: "Target database is behind: Pending migrations require execution",
        diagnostics,
        remediation: remediationFor("pending_migrations"),
        pendingMigrationsCount: pendingCount,
        ...(pendingNames.length > 0 ? { pendingMigrations: pendingNames } : {}),
      };
    }

    const connectionReason = isTimeoutError(err)
      ? "Database connection timed out: Server did not respond within timeout limit."
      : parseConnectionError(errorText);
    diagnostics.push(`❌ Migration status check failed: ${connectionReason}`);
    return {
      healthy: false,
      statusCode: "connection_error",
      message: `Database connection error during migration check: ${connectionReason}`,
      diagnostics,
      remediation: remediationFor("connection_error"),
    };
  }
}

/** Formats a migration-health result for deployment logs. */
export function formatHealthReport(status: MigrationHealthStatus): string {
  const lines = [
    "==================================================",
    "  MERGEPAY DATABASE MIGRATION HEALTH REPORT (#806) ",
    "==================================================",
    ...status.diagnostics.map((diagnostic) => `  ${diagnostic}`),
    "--------------------------------------------------",
  ];

  if (status.healthy) {
    lines.push(`  STATUS: HEALTHY (${status.statusCode.toUpperCase()})`);
    lines.push(`  ${status.message}`);
  } else {
    lines.push(`  STATUS: UNHEALTHY (${status.statusCode.toUpperCase()})`);
    lines.push(`  REASON: ${status.message}`);
    if (status.remediation && status.remediation.length > 0) {
      lines.push("  NEXT STEPS:");
      status.remediation.forEach((step, index) => lines.push(`    ${index + 1}. ${step}`));
    }
  }

  lines.push("==================================================");
  return lines.join("\n");
}

/**
 * The first `--<name>=N` or `--<name> N` whose value is an integer of at least
 * `min`. An empty value is not a number (`Number("")` is 0), so `--timeout=`
 * cannot turn into a 0 ms timeout, which `execSync` treats as no timeout.
 */
function parseIntArg(args: readonly string[], name: string, min: number): number | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let value: string | undefined;
    if (arg.startsWith(`--${name}=`)) {
      value = arg.slice(name.length + 3);
    } else if (arg === `--${name}` && i + 1 < args.length) {
      value = args[i + 1];
    }
    if (value === undefined || value.trim() === "") continue;
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= min) return parsed;
  }
  return undefined;
}

/** `--timeout` must be positive: 0 would disable the per-command timeout. */
function parseTimeoutArg(args: readonly string[]): number | undefined {
  return parseIntArg(args, "timeout", 1);
}

export interface JsonOutputOptions {
  compact?: boolean;
  detailed?: boolean;
  durationMs?: number;
  timestamp?: string;
}

export interface MigrationHealthChecksSummary {
  databaseUrlConfigured: boolean;
  schemaValid: boolean | null;
  migrationsSynced: boolean | null;
  driftFree: boolean | null;
}

export interface DetailedMigrationHealthJson extends MigrationHealthStatus {
  timestamp: string;
  durationMs: number;
  checks: MigrationHealthChecksSummary;
}

export function summarizeHealthChecks(statusCode: MigrationHealthStatusCode): MigrationHealthChecksSummary {
  switch (statusCode) {
    case "missing_database_url":
      return { databaseUrlConfigured: false, schemaValid: null, migrationsSynced: null, driftFree: null };
    case "schema_invalid":
      return { databaseUrlConfigured: true, schemaValid: false, migrationsSynced: null, driftFree: null };
    case "connection_error":
      return { databaseUrlConfigured: true, schemaValid: true, migrationsSynced: null, driftFree: null };
    case "pending_migrations":
    case "failed_migration":
    case "invalid_migration_files":
    case "history_diverged":
      return { databaseUrlConfigured: true, schemaValid: true, migrationsSynced: false, driftFree: null };
    case "schema_drift":
    case "drift_check_error":
      return { databaseUrlConfigured: true, schemaValid: true, migrationsSynced: true, driftFree: false };
    case "synced":
      return { databaseUrlConfigured: true, schemaValid: true, migrationsSynced: true, driftFree: true };
  }
}

export function formatHealthJson(
  status: MigrationHealthStatus,
  options?: JsonOutputOptions
): string {
  const payload: MigrationHealthStatus | DetailedMigrationHealthJson = options?.detailed
    ? {
        ...status,
        timestamp: options.timestamp ?? new Date().toISOString(),
        durationMs: options.durationMs ?? 0,
        checks: summarizeHealthChecks(status.statusCode),
      }
    : status;
  return options?.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
}

function parseJsonCliFlags(args: readonly string[]): {
  useJson: boolean;
  compact: boolean;
  detailed: boolean;
} {
  let useJson = false;
  let compact = args.includes("--compact");
  const detailed = args.includes("--detailed") || args.includes("--json-detailed");

  if (detailed) {
    useJson = true;
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" || arg === "--json=pretty") {
      useJson = true;
    } else if (arg === "--json=compact") {
      useJson = true;
      compact = true;
    } else if (arg === "--format=json" || (arg === "--format" && args[i + 1] === "json")) {
      useJson = true;
    }
  }

  return { useJson, compact, detailed };
}

/** Testable CLI adapter retained for the existing migration-health script. */
export function runMigrationHealthCli(
  args: readonly string[],
  log: (message: string) => void = (message) => console.log(message),
  exit: (code: number) => void = (code) => process.exit(code),
  options?: Parameters<typeof checkMigrationHealth>[0]
): number {
  const cliTimeout = parseTimeoutArg(args);
  // `--retries 0` is meaningful: one attempt, no retry.
  const cliRetries = parseIntArg(args, "retries", 0);
  const mergedOptions = {
    ...options,
    ...(cliTimeout !== undefined && options?.commandTimeoutMs === undefined
      ? { commandTimeoutMs: cliTimeout }
      : {}),
    ...(cliRetries !== undefined && options?.connectionRetries === undefined
      ? { connectionRetries: cliRetries }
      : {}),
  };
  const startedAt = Date.now();
  const result = checkMigrationHealth(mergedOptions);
  const durationMs = Date.now() - startedAt;
  const jsonFlags = parseJsonCliFlags(args);
  log(
    jsonFlags.useJson
      ? formatHealthJson(result, {
          compact: jsonFlags.compact,
          detailed: jsonFlags.detailed,
          durationMs,
        })
      : formatHealthReport(result)
  );
  const exitCode = result.healthy ? 0 : 1;
  if (exitCode !== 0) exit(exitCode);
  return exitCode;
}
