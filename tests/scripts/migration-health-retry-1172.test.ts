import { describe, it, expect, vi } from "vitest";
import { checkMigrationHealth } from "../../src/lib/migration-health";

describe("Migration health check retries transient connection errors (#1172)", () => {
  it("retries a connection error and succeeds once the database becomes reachable", () => {
    let call = 0;
    const sleep = vi.fn();
    const mockRunner = (cmd: string) => {
      if (cmd.includes("prisma validate")) return "";
      if (cmd.includes("prisma migrate status")) {
        call += 1;
        if (call === 1) {
          const err = new Error("P1001: Can't reach database server at `localhost`:`5432`");
          throw err;
        }
        return "Database schema is up to date!";
      }
      if (cmd.includes("prisma migrate diff")) return "";
      throw new Error(`unexpected command: ${cmd}`);
    };

    const result = checkMigrationHealth({
      databaseUrl: "postgresql://localhost:5432/test",
      execSyncFn: mockRunner,
      connectionRetries: 2,
      sleepFn: sleep,
    });

    expect(result.healthy).toBe(true);
    expect(result.statusCode).toBe("synced");
    expect(call).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(result.diagnostics.some((line) => line.includes("Retrying migration health check"))).toBe(
      true
    );
  });

  it("gives up and reports connection_error after exhausting retries", () => {
    const sleep = vi.fn();
    const mockRunner = (cmd: string) => {
      if (cmd.includes("prisma validate")) return "";
      if (cmd.includes("prisma migrate status")) {
        throw new Error("P1001: Can't reach database server at `localhost`:`5432`");
      }
      throw new Error(`unexpected command: ${cmd}`);
    };

    const result = checkMigrationHealth({
      databaseUrl: "postgresql://localhost:5432/test",
      execSyncFn: mockRunner,
      connectionRetries: 2,
      sleepFn: sleep,
    });

    expect(result.healthy).toBe(false);
    expect(result.statusCode).toBe("connection_error");
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-connection failures such as schema_invalid", () => {
    let calls = 0;
    const sleep = vi.fn();
    const mockRunner = (cmd: string) => {
      if (cmd.includes("prisma validate")) {
        calls += 1;
        throw new Error("Syntax error in schema.prisma on line 1");
      }
      throw new Error(`unexpected command: ${cmd}`);
    };

    const result = checkMigrationHealth({
      databaseUrl: "postgresql://localhost:5432/test",
      execSyncFn: mockRunner,
      connectionRetries: 2,
      sleepFn: sleep,
    });

    expect(result.statusCode).toBe("schema_invalid");
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
