import { describe, expect, it, vi } from "vitest";
import {
  formatHealthJson,
  runMigrationHealthCli,
  summarizeHealthChecks,
} from "../../scripts/check-migration-health";

const DB_URL = "postgresql://migration_user:super-secret@db.internal:5432/mergepay";

describe("migration health detailed JSON options (#1332)", () => {
  it("supports --json=compact and --json --compact for single-line JSON output", () => {
    const logCompact = vi.fn();
    const exit = vi.fn();

    const code = runMigrationHealthCli(
      ["node", "check-migration-health.ts", "--json=compact"],
      logCompact,
      exit,
      { databaseUrl: DB_URL, execSyncFn: () => "" }
    );

    expect(code).toBe(0);
    expect(exit).not.toHaveBeenCalled();
    const raw = logCompact.mock.calls[0][0] as string;
    expect(raw).not.toContain("\n");
    expect(JSON.parse(raw)).toMatchObject({ healthy: true, statusCode: "synced" });
  });

  it("supports --format=json and --format json aliases", () => {
    const logA = vi.fn();
    const logB = vi.fn();
    const exit = vi.fn();

    runMigrationHealthCli(["node", "check-migration-health.ts", "--format=json"], logA, exit, {
      databaseUrl: DB_URL,
      execSyncFn: () => "",
    });
    runMigrationHealthCli(["node", "check-migration-health.ts", "--format", "json"], logB, exit, {
      databaseUrl: DB_URL,
      execSyncFn: () => "",
    });

    expect(JSON.parse(logA.mock.calls[0][0] as string)).toMatchObject({ statusCode: "synced" });
    expect(JSON.parse(logB.mock.calls[0][0] as string)).toMatchObject({ statusCode: "synced" });
  });

  it("emits detailed checks summary, timestamp, and durationMs with --json-detailed", () => {
    const log = vi.fn();
    const exit = vi.fn();

    const code = runMigrationHealthCli(
      ["node", "check-migration-health.ts", "--json-detailed"],
      log,
      exit,
      {
        databaseUrl: DB_URL,
        execSyncFn: (cmd) => {
          if (cmd.includes("prisma migrate diff")) {
            throw Object.assign(new Error("exit code 2"), { status: 2, stdout: "+model Drift {}" });
          }
          return "";
        },
      }
    );

    expect(code).toBe(1);
    expect(exit).toHaveBeenCalledWith(1);
    const report = JSON.parse(log.mock.calls[0][0] as string);
    expect(report).toMatchObject({
      healthy: false,
      statusCode: "schema_drift",
      checks: {
        databaseUrlConfigured: true,
        schemaValid: true,
        migrationsSynced: true,
        driftFree: false,
      },
    });
    expect(typeof report.timestamp).toBe("string");
    expect(typeof report.durationMs).toBe("number");
  });

  it("summarizes check states accurately across failure modes", () => {
    expect(summarizeHealthChecks("missing_database_url")).toEqual({
      databaseUrlConfigured: false,
      schemaValid: null,
      migrationsSynced: null,
      driftFree: null,
    });
    expect(summarizeHealthChecks("pending_migrations")).toEqual({
      databaseUrlConfigured: true,
      schemaValid: true,
      migrationsSynced: false,
      driftFree: null,
    });
    const json = formatHealthJson(
      { healthy: true, statusCode: "synced", message: "ok", diagnostics: [] },
      { compact: true, detailed: true, durationMs: 12, timestamp: "2026-01-01T00:00:00.000Z" }
    );
    expect(JSON.parse(json)).toMatchObject({
      durationMs: 12,
      timestamp: "2026-01-01T00:00:00.000Z",
      checks: { driftFree: true },
    });
  });
});
