import { describe, expect, it } from "vitest";
import { checkMigrationHealth, type CommandRunner } from "../src/lib/migration-health";

const DB_URL = "postgresql://user:secret@localhost:5432/mergepay";
const migrationDir = "prisma/migrations";

function runnerForDrift(status: number | undefined): CommandRunner {
  return (command) => {
    if (command.includes("migrate diff")) {
      throw Object.assign(new Error("Prisma diff failed"), {
        ...(status === undefined ? {} : { status }),
        stderr: "Error: unable to compare database schema",
      });
    }
    if (command.includes("migrate status")) return "Database schema is up to date!";
    return "Prisma schema validated";
  };
}

describe("migration health drift exit codes (#1223)", () => {
  it("does not mistake a Prisma execution error for confirmed schema drift", () => {
    for (const status of [undefined, 1, 127]) {
      const result = checkMigrationHealth({
        databaseUrl: DB_URL,
        execSyncFn: runnerForDrift(status),
        migrationsDir: migrationDir,
        connectionRetries: 0,
      });
      expect(result.statusCode).toBe("drift_check_error");
      expect(result.healthy).toBe(false);
      expect(result.diagnostics.join("\n")).toContain("Drift check could not complete");
    }
  });

  it("identifies exit code 2 as actual schema drift with remediation", () => {
    const result = checkMigrationHealth({
      databaseUrl: DB_URL,
      execSyncFn: runnerForDrift(2),
      migrationsDir: migrationDir,
      connectionRetries: 0,
    });
    expect(result.statusCode).toBe("schema_drift");
    expect(result.healthy).toBe(false);
    expect(result.remediation?.join("\n")).toContain("migrate dev");
  });

  it("reports pending migrations before attempting drift comparison", () => {
    let diffCalled = false;
    const runner: CommandRunner = (command) => {
      if (command.includes("migrate status")) {
        const error = new Error("1 migrations have not yet been applied:\n20261222000000_add_table");
        throw Object.assign(error, { status: 1 });
      }
      if (command.includes("migrate diff")) diffCalled = true;
      return "Prisma schema validated";
    };
    const result = checkMigrationHealth({
      databaseUrl: DB_URL,
      execSyncFn: runner,
      migrationsDir: migrationDir,
      connectionRetries: 0,
    });
    expect(result.statusCode).toBe("pending_migrations");
    expect(diffCalled).toBe(false);
  });
});
