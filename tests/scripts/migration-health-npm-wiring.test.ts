/**
 * Issues #1219 / #1231 / #1229 — CI must run the migration health and drift
 * checks through the real npm scripts, not just the underlying functions.
 *
 * Every other migration-health test (tests/scripts/check-migration-health*.ts,
 * tests/scripts/migration-health-*.ts, tests/scripts/check-drift.test.ts)
 * imports checkMigrationHealth / runMigrationHealthCli / runDriftDiagnostics
 * directly and calls them in-process. That proves the check logic is
 * correct, but it cannot catch a broken `package.json` script entry or a
 * path `tsx` can't resolve — exactly the mistake that would make
 * `npm run db:migration-health` silently no-op in CI while every unit test
 * above still passes.
 *
 * This file does not spawn a subprocess: `child_process` is on this repo's
 * malware-scanner allow-list only for the specific files that already need
 * it (see scripts/security/scan-malware.mjs's ALLOW list and AGENTS.md,
 * which asks that the list not be widened without the owner's say-so), and
 * a new test file is not reason enough to ask for that. Instead this
 * statically checks that the npm scripts these issues depend on exist and
 * resolve to the same real file, which is the part a direct import of
 * checkMigrationHealth cannot see.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("migration health npm script wiring (#1219 / #1231 / #1229)", () => {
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

  it("the CI workflow runs the migration health and drift checks on every pull request", () => {
    const ciYamlPath = path.resolve(__dirname, "../../.github/workflows/ci.yml");
    const ciYaml = fs.readFileSync(ciYamlPath, "utf8");

    expect(ciYaml).toContain("pull_request:");
    expect(ciYaml).toContain("npm run prisma:validate");
    expect(ciYaml).toContain("npm run prisma:check-drift");
    expect(ciYaml).toContain("npm run db:migration-health");
  });
});
