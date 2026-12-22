/**
 * Issues #1219 / #1231 / #1229 — CI must run the migration health and drift
 * checks through the real npm scripts, not just the underlying functions.
 *
 * Every other migration-health test (tests/scripts/check-migration-health*.ts,
 * tests/scripts/migration-health-*.ts, tests/scripts/check-drift.test.ts)
 * imports checkMigrationHealth / runMigrationHealthCli / runDriftDiagnostics
 * directly and calls them in-process. That proves the check logic is
 * correct, but it cannot catch a broken `package.json` script entry, a wrong
 * path, or tsx failing to run the file — exactly the kind of mistake that
 * would make `npm run db:migration-health` silently no-op in CI while every
 * unit test above still passes.
 *
 * This file spawns the real npm scripts in a subprocess (the same pattern
 * tests/gen-sep10-key.test.ts uses for `npm run gen:sep10key`), with
 * DATABASE_URL explicitly removed so the check fails fast on
 * "missing_database_url" instead of waiting out a real connection attempt —
 * keeping these subprocess tests fast without needing a database.
 */
import { describe, expect, it } from "vitest";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

const execAsync = promisify(exec);

/** Run an npm script with DATABASE_URL stripped from the child's env. */
async function runWithoutDatabaseUrl(npmScriptName: string, ...scriptArgs: string[]) {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  const args = scriptArgs.length > 0 ? ` -- ${scriptArgs.join(" ")}` : "";
  try {
    const { stdout } = await execAsync(`npm run --silent ${npmScriptName}${args}`, {
      timeout: 30_000,
      env,
    });
    return { stdout, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; code?: number };
    return { stdout: e.stdout ?? "", code: e.code ?? 1 };
  }
}

/**
 * The CLI prints its pretty-printed JSON report after npm's own banner
 * lines; take everything from the report's opening brace onward.
 */
function lastJsonBlock(stdout: string): unknown {
  const start = stdout.indexOf("{");
  if (start === -1) throw new Error(`No JSON object found in output:\n${stdout}`);
  return JSON.parse(stdout.slice(start));
}

describe("migration health npm script wiring (#1219 / #1231 / #1229)", () => {
  it("`npm run prisma:status -- --json` fails with missing_database_url when DATABASE_URL is unset", { timeout: 30_000 }, async () => {
    const { stdout, code } = await runWithoutDatabaseUrl("prisma:status", "--json");

    expect(code).not.toBe(0);
    const report = lastJsonBlock(stdout);
    expect(report).toMatchObject({ healthy: false, statusCode: "missing_database_url" });
  });

  it("`npm run db:migration-health -- --json` (the CI step name) resolves to the same script", { timeout: 30_000 }, async () => {
    const { stdout, code } = await runWithoutDatabaseUrl("db:migration-health", "--json");

    expect(code).not.toBe(0);
    const report = lastJsonBlock(stdout);
    expect(report).toMatchObject({ healthy: false, statusCode: "missing_database_url" });
  });

  it("every package.json script these issues depend on actually exists and points at a real file", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")
    ) as { scripts: Record<string, string> };

    for (const name of ["prisma:validate", "prisma:check-drift", "prisma:status", "db:migration-health"]) {
      expect(pkg.scripts[name], `package.json is missing the "${name}" script`).toBeTruthy();
    }

    // db:migration-health and prisma:status both run check-migration-health.ts
    // (#1172) — CI uses db:migration-health's name; the acceptance criteria
    // for #1229/#1231 also name prisma:status. Both must resolve to the same
    // file so neither name can drift from the other silently.
    expect(pkg.scripts["db:migration-health"]).toContain("check-migration-health");
    expect(pkg.scripts["prisma:status"]).toContain("check-migration-health");
    expect(fs.existsSync(path.resolve(__dirname, "../../scripts/check-migration-health.ts"))).toBe(
      true
    );
  });
});
