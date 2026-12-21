import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildApp } from '../../app.js';
import * as auditService from '../../services/audit.js';
import { AuditAction } from '../../services/audit-actions.js';
import http from 'http';

vi.mock('../../services/audit.js', () => ({
  logActionTx: vi.fn().mockResolvedValue(undefined),
  logAction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../middleware/auth.js', () => ({
  authenticate: (req: any, res: any, next: any) => {
    req.user = { id: 'user-123' };
    next();
  },
}));

// Helper to make requests without supertest
function makeRequest(method: string, path: string, body?: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const app = buildApp();
    const server = http.createServer(app as any);
    server.listen(0, () => {
      const address = server.address() as any;
      const port = address.port;
      const data = body ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          hostname: 'localhost',
          port,
          path,
          method,
          headers: data
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(data),
              }
            : {},
        },
        (res) => {
          let rawData = '';
          res.on('data', (chunk) => {
            rawData += chunk;
          });
          res.on('end', () => {
            server.close();
            let parsed;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              parsed = rawData;
            }
            resolve({ status: res.statusCode || 500, body: parsed });
          });
        }
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      if (data) {
        req.write(data);
      }
      req.end();
    });
  });
}

describe('Treasury Proposal Audit Logging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should log audit action when signing a proposal', async () => {
    await makeRequest('POST', '/api/treasury/proposals/prop-999/sign', { signature: 'validsig' });

    expect(auditService.logActionTx).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        userId: 'user-123',
        action: AuditAction.TREASURY_PROPOSAL_SIGNED,
        entityType: 'treasury_proposal',
        entityId: 'prop-999',
      })
    );
  });

  it('should log audit action when submitting a proposal', async () => {
    await makeRequest('POST', '/api/treasury/proposals/prop-999/submit', {});

    expect(auditService.logActionTx).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        userId: 'user-123',
        action: AuditAction.TREASURY_PROPOSAL_SUBMITTED,
        entityType: 'treasury_proposal',
        entityId: 'prop-999',
      })
    );
  });
});
