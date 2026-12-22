/**
 * Migration health check verification suite (#1216).
 *
 * Covers `checkMigrationHealth` and the CLI adapter `runMigrationHealthCli`
 * from src/lib/migration-health.ts (re-exported by
 * scripts/check-migration-health.ts) with an injected `execSyncFn`, so these
 * run fully offline — no live Postgres instance, no real Prisma CLI, no
 * network. This is the dedicated AC location (src/__tests__/); the broader
 * diagnostics/drift-formatting suites live under tests/scripts/.
 */
import { describe, it, expect, vi } from "vitest";
import {
  checkMigrationHealth,
  runMigrationHealthCli,
  type CommandRunner,
} from "../lib/migration-health";

const DB_URL = "postgresql://user:pass@localhost:5432/mergepay_test";

function runnerSequence(outputs: Array<string | Error>): CommandRunner {
  let call = 0;
  return () => {
    const next = outputs[Math.min(call, outputs.length - 1)];
    call += 1;
    if (next instanceof Error) throw next;
    return next;
  };
}

describe("checkMigrationHealth — successful sync status (#1216)", () => {
  it("reports healthy/synced when validate, status and drift diff all succeed cleanly", () => {
    const runner = runnerSequence([
      "",
      "Database schema is up to date!",
      "",
    ]);
    const result = checkMigrationHealth({ databaseUrl: DB_URL, execSyncFn: runner });
    expect(result.healthy).toBe(true);
    expect(result.statusCode).toBe("synced");
    expect(result.diagnostics.some((line) => /up to date/i.test(line))).toBe(true);
  });

  it("never requires a real database connection: the runner is the only I/O", () => {
    const calls: string[] = [];
    const runner: CommandRunner = (cmd) => {
      calls.push(cmd);
      return "Database schema is up to date!";
    };
    checkMigrationHealth({ databaseUrl: DB_URL, execSyncFn: runner });
    expect(calls.length).toBeGreaterThan(0);
    for (const cmd of calls) expect(cmd).toMatch(/^npx prisma/);
  });
});

describe("checkMigrationHealth — drifted schema scenario (#1216)", () => {
  it("reports unhealthy/schema_drift when migrate diff exits 2 with differing SQL", () => {
    const driftError = Object.assign(new Error("exit code 2"), {
      status: 2,
      stdout: "-- AlterTable\nALTER TABLE \"User\" ADD COLUMN \"nickname\" TEXT;",
      stderr: "",
    });
    const runner = runnerSequence(["", "Database schema is up to date!", driftError]);
    const result = checkMigrationHealth({ databaseUrl: DB_URL, execSyncFn: runner });
    expect(result.healthy).toBe(false);
    expect(result.statusCode).toBe("schema_drift");
    expect(result.remediation?.length).toBeGreaterThan(0);
  });

  it("redacts the database URL and password from drift diagnostics", () => {
    const driftError = Object.assign(new Error("exit code 2"), {
      status: 2,
      stdout: `-- connected to ${DB_URL}\nALTER TABLE "User" ADD COLUMN "x" TEXT;`,
      stderr: "",
    });
    const runner = runnerSequence(["", "Database schema is up to date!", driftError]);
    const result = checkMigrationHealth({ databaseUrl: DB_URL, execSyncFn: runner });
    const text = JSON.stringify(result.diagnostics);
    expect(text).not.toContain("pass");
    expect(text).not.toContain(DB_URL);
  });
});

describe("checkMigrationHealth — other offline-detectable states (#1216)", () => {
  it("reports missing_database_url without calling the runner at all", () => {
    // vitest.config.ts sets DATABASE_URL globally for the suite; checkMigrationHealth
    // falls back to it when no explicit option is passed, so it must be cleared here.
    vi.stubEnv("DATABASE_URL", "");
    const runner = vi.fn();
    const result = checkMigrationHealth({ databaseUrl: undefined, execSyncFn: runner as unknown as CommandRunner });
    expect(result.healthy).toBe(false);
    expect(result.statusCode).toBe("missing_database_url");
    expect(runner).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("reports pending_migrations when migrate status says migrations are unapplied", () => {
    const statusOutput = "2 migrations have not yet been applied:\n20240101_init\n20240102_add_users";
    const runner = runnerSequence(["", statusOutput]);
    const result = checkMigrationHealth({ databaseUrl: DB_URL, execSyncFn: runner });
    expect(result.healthy).toBe(false);
    expect(result.statusCode).toBe("pending_migrations");
    expect(result.pendingMigrationsCount).toBe(2);
    expect(result.pendingMigrations).toEqual(["20240101_init", "20240102_add_users"]);
  });

  it("reports connection_error for an unreachable database, without crashing", () => {
    const connErr = Object.assign(new Error("P1001: Can't reach database server"), { status: 1 });
    const runner = runnerSequence(["", connErr]);
    // Retries are covered in tests/scripts/migration-health-retry-1172.test.ts.
    // Here the runner keeps throwing, so a retry would fail the validate step
    // instead; turn retries off to check the single-attempt result.
    const result = checkMigrationHealth({
      databaseUrl: DB_URL,
      execSyncFn: runner,
      connectionRetries: 0,
    });
    expect(result.healthy).toBe(false);
    expect(result.statusCode).toBe("connection_error");
  });
});

describe("runMigrationHealthCli — offline CLI exit codes (#1216)", () => {
  it("logs the human-readable report and returns 0 for a healthy database", () => {
    const runner = runnerSequence(["", "Database schema is up to date!", ""]);
    const log = vi.fn();
    const exit = vi.fn();
    const code = runMigrationHealthCli([], log, exit, { databaseUrl: DB_URL, execSyncFn: runner });
    expect(code).toBe(0);
    expect(exit).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/HEALTHY/));
  });

  it("logs JSON and exits 1 for a drifted database when --json is passed", () => {
    const driftError = Object.assign(new Error("exit code 2"), { status: 2, stdout: "ALTER TABLE x;", stderr: "" });
    const runner = runnerSequence(["", "Database schema is up to date!", driftError]);
    const log = vi.fn();
    const exit = vi.fn();
    const code = runMigrationHealthCli(["--json"], log, exit, { databaseUrl: DB_URL, execSyncFn: runner });
    expect(code).toBe(1);
    expect(exit).toHaveBeenCalledWith(1);
    const logged = JSON.parse((log.mock.calls[0] as [string])[0]);
    expect(logged.statusCode).toBe("schema_drift");
  });
});
