/**
 * Migration health check: the script's contract with its callers (#1102).
 *
 * `scripts/check-migration-health.ts` is what `npm run db:migration-health` and
 * `npm run prisma:status` run in CI and before a deploy. The checks themselves
 * live in src/lib/migration-health.ts and are covered one state at a time in
 * tests/scripts/ and src/__tests__/. This file pins what the script promises
 * the pipeline that runs it, without a database:
 *
 *   - every health state maps to one exit code: 0 for a synced schema, 1 for
 *     every unhealthy state (drift, pending, failed, unreachable, ...). Each
 *     state also yields a parseable `--json` report and a human-readable
 *     report naming the same status, and neither ever contains the database
 *     password;
 *   - the checks short-circuit in order (validate, migration files,
 *     `migrate status`, `migrate diff`), so no later Prisma command runs once
 *     an earlier one has decided the result;
 *   - importing the script has no side effects: it re-exports the library and
 *     only runs the check when executed directly;
 *   - by default the report goes to `console.log` and an unhealthy result
 *     calls `process.exit(1)`;
 *   - `--timeout` is honoured only when it is a positive integer, and
 *     `--retries` only when it is a non-negative integer.
 *
 * Prisma itself is never invoked: each test hands the check a fake command
 * runner that answers the way the Prisma CLI does. The script's real run
 * against PostgreSQL is CI's `migration` job (#1166), which requires it to
 * fail before the migrations are deployed and to pass after.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as library from "../src/lib/migration-health";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_CONNECTION_RETRIES,
  runMigrationHealthCli,
  type CommandRunner,
  type MigrationHealthStatusCode,
} from "../src/lib/migration-health";

const DB_PASSWORD = "s3cret-pw";
const DB_URL = `postgresql://mergepay:${DB_PASSWORD}@db.internal:5432/mergepay`;

// ─── A fake Prisma CLI ───────────────────────────────────────────────────────

type PrismaStep = "validate" | "status" | "diff";

function stepOf(cmd: string): PrismaStep {
  if (cmd.includes("prisma validate")) return "validate";
  if (cmd.includes("prisma migrate status")) return "status";
  if (cmd.includes("prisma migrate diff")) return "diff";
  throw new Error(`unexpected command: ${cmd}`);
}

/** A failed command, shaped like the error `execSync` throws. */
function cliFailure(output: string, status = 1): Error {
  return Object.assign(new Error(`Command failed with exit code ${status}`), {
    status,
    stdout: output,
    stderr: "",
  });
}

/**
 * A Prisma CLI stand-in. Each step prints its answer (exit 0) or throws it (a
 * non-zero exit); a step without an answer succeeds silently. The steps run
 * and the timeout each was given are recorded in order.
 */
function fakePrisma(answers: Partial<Record<PrismaStep, string | Error>> = {}) {
  const ran: PrismaStep[] = [];
  const timeouts: Array<number | undefined> = [];
  const runner: CommandRunner = (cmd, opts) => {
    const step = stepOf(cmd);
    ran.push(step);
    timeouts.push(opts?.timeout);
    const answer = answers[step];
    if (answer instanceof Error) throw answer;
    return answer ?? "";
  };
  return { runner, ran, timeouts };
}

// What `prisma migrate status` / `migrate diff` print in each situation. The
// failure outputs carry the connection string, so the reports below have to
// redact it.
const UP_TO_DATE = "4 migrations found in prisma/migrations\n\nDatabase schema is up to date!";
const PENDING =
  "Following migration have not yet been applied:\n20261201000000_add_receipts\n\n" +
  "To apply migrations in production run prisma migrate deploy.";
const FAILED =
  "Following migration have failed:\n20261201000000_add_receipts\n\n" +
  "During development if the failed migration(s) have not been deployed to a production database you can then fix the migration(s) and run prisma migrate dev.";
const DIVERGED =
  "Your local migration history and the migrations table from your database are different:\n\n" +
  "The last common migration is: 20261101000000_init";
const DRIFT_SQL =
  `-- Connected to ${DB_URL}\n-- AlterTable\nALTER TABLE "users" ADD COLUMN "nickname" TEXT;`;
const UNREACHABLE = `Error: P1001: Can't reach database server at \`${DB_URL}\``;
const INVALID_SCHEMA = `error: Error validating datasource \`db\`: the URL ${DB_URL} is not valid`;

// ─── Migration directories ───────────────────────────────────────────────────

const tempDirs: string[] = [];

/** A prisma/migrations stand-in: one folder per entry, `null` = no migration.sql. */
function migrationsDir(files: Record<string, string | null>): string {
  const root = mkdtempSync(join(tmpdir(), "mergepay-migrations-"));
  tempDirs.push(root);
  for (const [name, sql] of Object.entries(files)) {
    mkdirSync(join(root, name));
    if (sql !== null) writeFileSync(join(root, name, "migration.sql"), sql);
  }
  return root;
}

const validMigrations = () =>
  migrationsDir({ "20261101000000_init": 'CREATE TABLE "users" ("id" TEXT);' });

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ─── Every state, end to end through the CLI adapter ─────────────────────────

interface StateCase {
  answers?: Partial<Record<PrismaStep, string | Error>>;
  databaseUrl?: string;
  migrations?: () => string;
  exitCode: 0 | 1;
  /** The Prisma commands that must run, in order; nothing after them may. */
  ran: PrismaStep[];
}

// Keyed by status code, so a state added to `MigrationHealthStatusCode` without
// a row here is a type error in this table.
const STATES: Record<MigrationHealthStatusCode, StateCase> = {
  synced: {
    answers: { status: UP_TO_DATE },
    exitCode: 0,
    ran: ["validate", "status", "diff"],
  },
  schema_drift: {
    answers: { status: UP_TO_DATE, diff: cliFailure(DRIFT_SQL, 2) },
    exitCode: 1,
    ran: ["validate", "status", "diff"],
  },
  drift_check_error: {
    answers: { status: UP_TO_DATE, diff: cliFailure("error: unexpected argument '--exit-code'", 1) },
    exitCode: 1,
    ran: ["validate", "status", "diff"],
  },
  pending_migrations: {
    answers: { status: PENDING },
    exitCode: 1,
    ran: ["validate", "status"],
  },
  failed_migration: {
    answers: { status: cliFailure(FAILED) },
    exitCode: 1,
    ran: ["validate", "status"],
  },
  history_diverged: {
    answers: { status: cliFailure(DIVERGED) },
    exitCode: 1,
    ran: ["validate", "status"],
  },
  connection_error: {
    answers: { status: cliFailure(UNREACHABLE) },
    exitCode: 1,
    ran: ["validate", "status"],
  },
  invalid_migration_files: {
    migrations: () =>
      migrationsDir({ "20261101000000_init": "SELECT 1;", "20261201000000_add_receipts": "" }),
    exitCode: 1,
    ran: ["validate"],
  },
  schema_invalid: {
    answers: { validate: cliFailure(INVALID_SCHEMA) },
    exitCode: 1,
    ran: ["validate"],
  },
  missing_database_url: {
    databaseUrl: "",
    exitCode: 1,
    ran: [],
  },
};

function runState(state: StateCase, args: string[]) {
  const prisma = fakePrisma(state.answers);
  const output: string[] = [];
  const exit = vi.fn();
  const returned = runMigrationHealthCli(args, (message) => output.push(message), exit, {
    databaseUrl: state.databaseUrl ?? DB_URL,
    execSyncFn: prisma.runner,
    migrationsDir: (state.migrations ?? validMigrations)(),
    // One attempt per state: the fake runner answers every attempt the same
    // way, and retrying a connection error is covered by --retries below and
    // tests/scripts/migration-health-retry-1172.test.ts.
    connectionRetries: 0,
  });
  return { returned, exit, output: output.join("\n"), ran: prisma.ran };
}

describe("migration health CLI: one exit code per state (#1102)", () => {
  it.each(Object.entries(STATES) as Array<[MigrationHealthStatusCode, StateCase]>)(
    "%s exits with the documented code and a matching --json report",
    (statusCode, state) => {
      const { returned, exit, output, ran } = runState(state, ["--json"]);

      expect(returned).toBe(state.exitCode);
      if (state.exitCode === 0) {
        expect(exit).not.toHaveBeenCalled();
      } else {
        expect(exit).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(1);
      }

      const report = JSON.parse(output);
      expect(report).toMatchObject({ statusCode, healthy: state.exitCode === 0 });
      expect(typeof report.message).toBe("string");
      expect(Array.isArray(report.diagnostics)).toBe(true);
      expect(Array.isArray(report.remediation)).toBe(true);
      // A healthy database needs no next steps; every unhealthy one gets some.
      expect(report.remediation.length > 0).toBe(state.exitCode === 1);

      expect(ran).toEqual(state.ran);
      expect(output).not.toContain(DB_PASSWORD);
    }
  );

  it.each(Object.entries(STATES) as Array<[MigrationHealthStatusCode, StateCase]>)(
    "%s names its status in the human-readable report",
    (statusCode, state) => {
      const { returned, output } = runState(state, []);

      const verdict = returned === 0 ? "HEALTHY" : "UNHEALTHY";
      expect(output).toContain(`STATUS: ${verdict} (${statusCode.toUpperCase()})`);
      expect(output).not.toContain(DB_PASSWORD);
    }
  );

  it("exits 0 on a synced schema only after the drift check has passed", () => {
    const { returned, exit, ran } = runState(STATES.synced, []);

    expect(returned).toBe(0);
    expect(exit).not.toHaveBeenCalled();
    expect(ran.at(-1)).toBe("diff");
  });

  it("exits 1 on schema drift even though every migration is applied", () => {
    const { returned, exit, output } = runState(STATES.schema_drift, ["--json"]);
    const report = JSON.parse(output);

    expect(returned).toBe(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(report.diagnostics).toContain(
      "✅ Database schema is up to date: All migrations successfully applied"
    );
    expect(report.driftDetails.join("\n")).toContain('ADD COLUMN "nickname"');
  });
});

// ─── The script module itself ────────────────────────────────────────────────

describe("scripts/check-migration-health.ts as a module (#1102)", () => {
  it("re-exports the library and does not run the check on import", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const script = await import("../scripts/check-migration-health");

    expect(exit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    for (const name of Object.keys(library) as Array<keyof typeof library>) {
      expect(script[name], `scripts/check-migration-health.ts must re-export ${name}`).toBe(
        library[name]
      );
    }
  });
});

describe("runMigrationHealthCli defaults (#1102)", () => {
  it("prints with console.log and calls process.exit(1) when unhealthy", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const returned = runMigrationHealthCli(["--json"], undefined, undefined, { databaseUrl: "" });

    expect(returned).toBe(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0][0])).statusCode).toBe("missing_database_url");
  });

  it("leaves the process alone when the database is healthy", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const prisma = fakePrisma({ status: UP_TO_DATE });

    const returned = runMigrationHealthCli([], undefined, undefined, {
      databaseUrl: DB_URL,
      execSyncFn: prisma.runner,
      migrationsDir: validMigrations(),
    });

    expect(returned).toBe(0);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("runMigrationHealthCli --timeout (#1102)", () => {
  function timeoutsFor(args: string[], commandTimeoutMs?: number) {
    const prisma = fakePrisma({ status: UP_TO_DATE });
    runMigrationHealthCli(args, () => undefined, () => undefined, {
      databaseUrl: DB_URL,
      execSyncFn: prisma.runner,
      migrationsDir: validMigrations(),
      commandTimeoutMs,
    });
    return prisma.timeouts;
  }

  it.each([
    [["--timeout=5000"], 5000],
    [["--timeout", "7000"], 7000],
    [[], DEFAULT_COMMAND_TIMEOUT_MS],
    [["--timeout=0"], DEFAULT_COMMAND_TIMEOUT_MS],
    [["--timeout=-5"], DEFAULT_COMMAND_TIMEOUT_MS],
    [["--timeout=1.5"], DEFAULT_COMMAND_TIMEOUT_MS],
    [["--timeout=abc"], DEFAULT_COMMAND_TIMEOUT_MS],
    [["--timeout="], DEFAULT_COMMAND_TIMEOUT_MS],
    [["--timeout"], DEFAULT_COMMAND_TIMEOUT_MS],
  ])("%j gives every Prisma command a %i ms timeout", (args, expected) => {
    expect(timeoutsFor(args)).toEqual([expected, expected, expected]);
  });

  it("lets an explicit commandTimeoutMs option win over the flag", () => {
    expect(timeoutsFor(["--timeout=5000"], 1234)).toEqual([1234, 1234, 1234]);
  });
});

describe("runMigrationHealthCli --retries", () => {
  // Attempts at a database that never becomes reachable: each attempt runs
  // `prisma migrate status` once, and fails there with a connection error.
  function attemptsFor(args: string[]) {
    const prisma = fakePrisma({ status: cliFailure(UNREACHABLE) });
    const output: string[] = [];
    const returned = runMigrationHealthCli(args, (message) => output.push(message), () => undefined, {
      databaseUrl: DB_URL,
      execSyncFn: prisma.runner,
      migrationsDir: validMigrations(),
      sleepFn: () => undefined,
    });
    expect(returned).toBe(1);
    expect(output.join("\n")).not.toContain(DB_PASSWORD);
    return prisma.ran.filter((step) => step === "status").length;
  }

  it.each([
    [["--retries=0"], 1],
    [["--retries", "3"], 4],
    [[], DEFAULT_CONNECTION_RETRIES + 1],
    [["--retries=-1"], DEFAULT_CONNECTION_RETRIES + 1],
    [["--retries=1.5"], DEFAULT_CONNECTION_RETRIES + 1],
    [["--retries=abc"], DEFAULT_CONNECTION_RETRIES + 1],
    [["--retries="], DEFAULT_CONNECTION_RETRIES + 1],
    [["--retries"], DEFAULT_CONNECTION_RETRIES + 1],
  ])("%j makes %i attempts at an unreachable database", (args, attempts) => {
    expect(attemptsFor(args)).toBe(attempts);
  });
});
