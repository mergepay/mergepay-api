import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMigrationHealth, runMigrationHealthCli } from "../../scripts/check-migration-health";

const DATABASE_URL = "postgresql://localhost:5432/test";
const dirs: string[] = [];

function migrations(files: Record<string, string | null>): string {
  const root = mkdtempSync(join(tmpdir(), "migrations-"));
  dirs.push(root);
  for (const [name, sql] of Object.entries(files)) {
    mkdirSync(join(root, name));
    if (sql !== null) writeFileSync(join(root, name, "migration.sql"), sql);
  }
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migration health: files and history (#1125)", () => {
  it("fails on missing or empty migration.sql before asking the database", () => {
    const runner = vi.fn(() => "");
    const result = checkMigrationHealth({
      databaseUrl: DATABASE_URL,
      execSyncFn: runner,
      migrationsDir: migrations({ "1_ok": "SELECT 1;", "2_empty": "", "3_missing": null }),
    });

    expect(result.statusCode).toBe("invalid_migration_files");
    expect(result.diagnostics.join("\n")).toContain("2_empty, 3_missing");
    expect(runner.mock.calls.flat().join(" ")).not.toContain("migrate status");
  });

  it.each([
    "Your local migration history and the migrations table from your database are different:",
    "The migration from the database are not found locally in prisma/migrations:",
  ])("reports diverged history instead of a connection error: %s", (output) => {
    const result = checkMigrationHealth({
      databaseUrl: DATABASE_URL,
      migrationsDir: migrations({ "1_ok": "SELECT 1;" }),
      execSyncFn: (cmd) => {
        if (cmd.includes("migrate status")) {
          throw Object.assign(new Error("Command failed"), { status: 1, stdout: output });
        }
        return "";
      },
    });

    expect(result.healthy).toBe(false);
    expect(result.statusCode).toBe("history_diverged");
  });

  it("exits non-zero from the CLI", () => {
    const exit = vi.fn();
    const code = runMigrationHealthCli([], () => {}, exit, {
      databaseUrl: DATABASE_URL,
      execSyncFn: () => "",
      migrationsDir: migrations({ "1_empty": "" }),
    });

    expect(code).toBe(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
