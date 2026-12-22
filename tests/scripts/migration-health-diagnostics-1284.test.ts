import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  checkMigrationHealth,
  extractPendingMigrations,
  extractValidationDiagnostics,
  isTimeoutError,
  runMigrationHealthCli,
} from "../../scripts/check-migration-health";

const DB_URL = "postgresql://diag_user:s3cr3t-pass@db.example.internal:5432/mergepay";

describe("Migration health diagnostics enhancements (#1284)", () => {
  describe("subprocess timeout propagation and graceful handling", () => {
    it("passes DEFAULT_COMMAND_TIMEOUT_MS to Prisma commands by default", () => {
      const seenTimeouts: Array<number | undefined> = [];
      const result = checkMigrationHealth({
        databaseUrl: DB_URL,
        execSyncFn: (_cmd, opts) => {
          seenTimeouts.push(opts?.timeout);
          return "";
        },
      });

      expect(result.healthy).toBe(true);
      expect(seenTimeouts).toEqual([
        DEFAULT_COMMAND_TIMEOUT_MS,
        DEFAULT_COMMAND_TIMEOUT_MS,
        DEFAULT_COMMAND_TIMEOUT_MS,
      ]);
    });

    it("handles ETIMEDOUT / SIGTERM gracefully during migrate diff as connection_error", () => {
      const result = checkMigrationHealth({
        databaseUrl: DB_URL,
        commandTimeoutMs: 5000,
        execSyncFn: (cmd) => {
          if (cmd.includes("migrate diff")) {
            throw Object.assign(new Error("Command timed out"), {
              code: "ETIMEDOUT",
              killed: true,
              signal: "SIGTERM",
            });
          }
          return "";
        },
      });

      expect(result.healthy).toBe(false);
      expect(result.statusCode).toBe("connection_error");
      expect(result.message).toContain("timed out");
      expect(result.diagnostics.join("\n")).not.toContain("s3cr3t-pass");
    });

    it("detects SIGTERM-killed subprocesses in isTimeoutError", () => {
      expect(isTimeoutError({ killed: true, signal: "SIGTERM" })).toBe(true);
      expect(isTimeoutError({ code: "ETIMEDOUT" })).toBe(true);
      expect(isTimeoutError(new Error("regular failure"))).toBe(false);
    });

    it("forwards --timeout flag from runMigrationHealthCli to checkMigrationHealth", () => {
      let seenTimeout: number | undefined;
      const log = vi.fn();
      const exit = vi.fn();

      const code = runMigrationHealthCli(
        ["node", "check-migration-health.ts", "--json", "--timeout=4500"],
        log,
        exit,
        {
          databaseUrl: DB_URL,
          execSyncFn: (_cmd, opts) => {
            seenTimeout = opts?.timeout;
            return "";
          },
        }
      );

      expect(code).toBe(0);
      expect(seenTimeout).toBe(4500);
      expect(exit).not.toHaveBeenCalled();
    });
  });

  describe("redacted schema validation diagnostics", () => {
    it("surfaces redacted validation details while stripping credentials", () => {
      const result = checkMigrationHealth({
        databaseUrl: DB_URL,
        execSyncFn: (cmd) => {
          if (cmd.includes("prisma validate")) {
            throw Object.assign(new Error(`Validation failed for ${DB_URL}`), {
              stderr: "Error validating model `Expense`: Missing opposite relation field",
            });
          }
          return "";
        },
      });

      expect(result.healthy).toBe(false);
      expect(result.statusCode).toBe("schema_invalid");
      const joined = result.diagnostics.join("\n");
      expect(joined).toContain("Missing opposite relation field");
      expect(joined).not.toContain("s3cr3t-pass");
      expect(joined).toContain("<DATABASE_URL>");
    });

    it("deduplicates and trims lines in extractValidationDiagnostics", () => {
      const lines = extractValidationDiagnostics(
        `Environment variables loaded from .env\nError: invalid field\nError: invalid field\n  at run (index.js:1:1)`,
        DB_URL
      );
      expect(lines).toEqual(["Error: invalid field"]);
    });
  });

  describe("structured pending migration and drift details", () => {
    it("extracts pending migration names from multiline prisma migrate status output", () => {
      const statusOut = [
        "Following migrations have not yet been applied:",
        "20260401120000_add_audit_index",
        "20260402093000_add_sep24_fields",
      ].join("\n");

      expect(extractPendingMigrations(statusOut)).toEqual([
        "20260401120000_add_audit_index",
        "20260402093000_add_sep24_fields",
      ]);

      const result = checkMigrationHealth({
        databaseUrl: DB_URL,
        execSyncFn: (cmd) => {
          if (cmd.includes("migrate status")) {
            throw Object.assign(new Error("Command failed"), { stdout: statusOut });
          }
          return "";
        },
      });

      expect(result.healthy).toBe(false);
      expect(result.statusCode).toBe("pending_migrations");
      expect(result.pendingMigrationsCount).toBe(2);
      expect(result.pendingMigrations).toEqual([
        "20260401120000_add_audit_index",
        "20260402093000_add_sep24_fields",
      ]);
      expect(result.diagnostics.some((d) => d.includes("20260401120000_add_audit_index"))).toBe(
        true
      );
    });

    it("populates structured driftDetails in JSON output and exits non-zero on schema drift", () => {
      const log = vi.fn();
      const exit = vi.fn();

      const code = runMigrationHealthCli(
        ["node", "check-migration-health.ts", "--json"],
        log,
        exit,
        {
          databaseUrl: DB_URL,
          execSyncFn: (cmd) => {
            if (cmd.includes("migrate diff")) {
              throw Object.assign(new Error("Schema drift detected"), {
                status: 2,
                stdout: [
                  "-- AlterTable",
                  'ALTER TABLE "Expense" ADD COLUMN "notes" TEXT;',
                ].join("\n"),
              });
            }
            return "";
          },
        }
      );

      expect(code).toBe(1);
      expect(exit).toHaveBeenCalledWith(1);
      const report = JSON.parse(log.mock.calls[0][0] as string);
      expect(report.statusCode).toBe("schema_drift");
      expect(report.driftDetails).toContain(
        'ALTER TABLE "Expense" ADD COLUMN "notes" TEXT;'
      );
    });
  });
});
