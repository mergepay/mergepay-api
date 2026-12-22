/**
 * Issue #1101 — structured request logging and correlation ID tracking
 * middleware for Fastify routes.
 *
 * Verifies the canonical middleware in `src/middleware/correlation.ts`:
 * incoming `x-request-id` headers are preserved, missing or malformed IDs are
 * generated, responses always carry `x-request-id`, and the same ID is bound
 * to every request-scoped log line.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import { buildApp } from "../src/app";
import correlationMiddleware, {
  CORRELATION_ID_HEADER,
  REQUEST_ID_HEADER,
  resolveIncomingRequestId,
} from "../src/middleware/correlation";
import { isValidCorrelationId } from "../src/lib/correlation";

describe("correlation ID middleware (#1101)", () => {
  describe("resolveIncomingRequestId", () => {
    it("keeps a valid client-supplied x-request-id", () => {
      expect(
        resolveIncomingRequestId({ [REQUEST_ID_HEADER]: "client-correlation-1" })
      ).toBe("client-correlation-1");
    });

    it("uses x-correlation-id when x-request-id is absent", () => {
      expect(
        resolveIncomingRequestId({ [CORRELATION_ID_HEADER]: "corr-fallback-2" })
      ).toBe("corr-fallback-2");
    });

    it("generates a bounded, log-safe ID when absent or malformed", () => {
      const malformed = [
        {},
        { [REQUEST_ID_HEADER]: "" },
        { [REQUEST_ID_HEADER]: "contains spaces" },
        { [REQUEST_ID_HEADER]: ["duplicate", "headers"] },
        { [REQUEST_ID_HEADER]: "x".repeat(129) },
      ];

      for (const headers of malformed) {
        const resolved = resolveIncomingRequestId(headers);
        expect(isValidCorrelationId(resolved)).toBe(true);
        expect(resolved).not.toBe("contains spaces");
      }
    });

    it("exports a Fastify plugin as the default middleware", () => {
      expect(typeof correlationMiddleware).toBe("function");
    });
  });

  describe("Fastify app integration", () => {
    const lines: Array<Record<string, unknown>> = [];
    let pending = "";
    const capture = new Writable({
      write(chunk, _encoding, callback) {
        pending += chunk.toString();
        const parts = pending.split("\n");
        pending = parts.pop() ?? "";
        for (const part of parts) {
          if (!part.trim()) continue;
          try {
            lines.push(JSON.parse(part) as Record<string, unknown>);
          } catch {
            // Ignore incomplete log lines.
          }
        }
        callback();
      },
    });
    const logger = pino({ level: "trace" }, capture);

    let app: Awaited<ReturnType<typeof buildApp>>;

    beforeAll(async () => {
      app = await buildApp({ logger, rateLimit: "off" });
      app.get("/__correlation/ok", async (request) => {
        request.log.info({ marker: "handler" }, "handler executed");
        return { ok: true };
      });
    });

    afterAll(async () => {
      await app?.close();
    });

    it("returns x-request-id on the response and echoes a client ID", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/__correlation/ok",
        headers: { [REQUEST_ID_HEADER]: "client-request-123" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers[REQUEST_ID_HEADER]).toBe("client-request-123");
      expect(res.headers[CORRELATION_ID_HEADER]).toBe("client-request-123");
    });

    it("generates and returns a new x-request-id when none is supplied", async () => {
      const first = await app.inject({ method: "GET", url: "/__correlation/ok" });
      const second = await app.inject({ method: "GET", url: "/__correlation/ok" });

      const firstId = first.headers[REQUEST_ID_HEADER];
      const secondId = second.headers[REQUEST_ID_HEADER];

      expect(typeof firstId).toBe("string");
      expect(isValidCorrelationId(firstId)).toBe(true);
      expect(typeof secondId).toBe("string");
      expect(isValidCorrelationId(secondId)).toBe(true);
      expect(firstId).not.toBe(secondId);
    });

    it("binds the correlation ID to request, handler, and completion logs", async () => {
      lines.length = 0;
      const res = await app.inject({
        method: "GET",
        url: "/__correlation/ok",
        headers: { [REQUEST_ID_HEADER]: "log-binding-456" },
      });
      await new Promise((resolve) => setImmediate(resolve));

      const correlated = lines.filter(
        (line) => line.correlationId === "log-binding-456"
      );
      const messages = correlated.map((line) => line.msg);

      expect(messages).toContain("request received");
      expect(messages).toContain("handler executed");
      expect(messages).toContain("request completed");
      expect(correlated.every((line) => line.reqId === "log-binding-456")).toBe(true);
      expect(
        correlated.find((line) => line.msg === "handler executed")?.marker
      ).toBe("handler");
      expect(res.headers[REQUEST_ID_HEADER]).toBe("log-binding-456");
    });

    it("replaces a malformed incoming ID with a generated one in logs and headers", async () => {
      lines.length = 0;
      const res = await app.inject({
        method: "GET",
        url: "/__correlation/ok",
        headers: { [REQUEST_ID_HEADER]: "bad id with spaces" },
      });
      await new Promise((resolve) => setImmediate(resolve));

      const responseId = res.headers[REQUEST_ID_HEADER];
      expect(typeof responseId).toBe("string");
      expect(isValidCorrelationId(responseId)).toBe(true);
      expect(responseId).not.toBe("bad id with spaces");
      expect(res.headers[CORRELATION_ID_HEADER]).toBe(responseId);
      expect(lines.some((line) => line.correlationId === responseId)).toBe(true);
    });
  });
});
