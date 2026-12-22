/**
 * Zod validation for the treasury signature-collector route (issue #1171).
 *
 * `POST /treasury/proposals/:id/signatures` used to check its body with a
 * bare `z.string().min(1)`, unlike every other signed-envelope route in the
 * app (SEP-10 verify, the group-scoped proposal `/sign` route, the direct
 * treasury submit route), which all reject a malformed or non-canonical XDR
 * with the shared `signedXdrRequestSchema` before the request reaches
 * cryptographic verification. This pins that the route now shares the same
 * schema and the same 400 behavior.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const h = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => {}),
  requireMembership: vi.fn(async () => {}),
  submitSignature: vi.fn(async () => ({
    status: "submitted",
    totalWeight: 10,
    requiredWeight: 10,
    stellarTxHash: "hash",
  })),
  findUnique: vi.fn(async () => ({ groupId: "group_1" })),
}));

vi.mock("../../src/services/access", () => ({
  requireAdmin: h.requireAdmin,
  requireMembership: h.requireMembership,
}));

vi.mock("../../src/services/treasury-signatures", () => ({
  treasurySignaturesService: {
    submitSignature: h.submitSignature,
  },
}));

vi.mock("../../src/db", () => ({
  prisma: {
    treasuryTxProposal: {
      findUnique: h.findUnique,
    },
  },
}));

import treasurySignatureRoutes from "../../src/routes/treasury-signatures";
import errorHandlerPlugin from "../../src/plugins/error-handler";

describe("POST /treasury/proposals/:id/signatures — body validation (#1171)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    h.findUnique.mockResolvedValue({ groupId: "group_1" });
    app = Fastify();
    await app.register(errorHandlerPlugin);
    app.decorate("authenticate", async (req: any) => {
      req.user = { id: "user_1", stellarPublicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
    });
    await app.register(treasurySignatureRoutes);
    await app.ready();
  });

  it("rejects a non-base64 signedXdr with 400 before the service is called", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/treasury/proposals/prop_1/signatures",
      payload: { signedXdr: "not base64 at all!!" },
    });

    expect(res.statusCode).toBe(400);
    expect(h.submitSignature).not.toHaveBeenCalled();
  });

  it("rejects canonical base64 that is not valid transaction XDR", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/treasury/proposals/prop_1/signatures",
      payload: { signedXdr: Buffer.from("not an xdr envelope").toString("base64") },
    });

    expect(res.statusCode).toBe(400);
    expect(h.submitSignature).not.toHaveBeenCalled();
  });

  it("rejects a missing signedXdr field", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/treasury/proposals/prop_1/signatures",
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(h.submitSignature).not.toHaveBeenCalled();
  });
});
