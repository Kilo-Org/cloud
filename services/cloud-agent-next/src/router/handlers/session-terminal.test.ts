import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '../../types.js';

const { access, getStub } = vi.hoisted(() => ({ access: vi.fn(), getStub: vi.fn() }));
vi.mock('../../session-access.js', () => ({ requireCurrentSessionAccess: access }));
vi.mock('../../sandbox-session/session-stub.js', () => ({ getSandboxSessionStub: getStub }));

import { router } from '../auth.js';
import { createSessionTerminalHandlers } from './session-terminal.js';

const sessionId = 'workspace_12345678-1234-1234-1234-123456789abc';

function caller(terminalCreate: ReturnType<typeof vi.fn>) {
  getStub.mockReturnValue({
    terminalCreate,
    terminalResize: vi.fn(),
    terminalClose: vi.fn(),
  });
  const context = {
    userId: 'user_fixture',
    authToken: 'synthetic-token',
    request: new Request('https://worker.test/trpc'),
    env: {},
  } as unknown as TRPCContext;
  return router(createSessionTerminalHandlers()).createCaller(context);
}

beforeEach(() => {
  vi.clearAllMocks();
  access.mockResolvedValue({ kiloSessionId: 'ses_fixture', organizationId: null });
});

/**
 * The terminal route owns the HTTP mapping of the authorization outcomes: an
 * unavailable access check is a retryable service failure, never a denial.
 */
describe('terminal creation error mapping', () => {
  it('maps an unavailable authorization result to SERVICE_UNAVAILABLE', async () => {
    const create = caller(
      vi.fn().mockResolvedValue({
        success: false,
        error: 'Terminal access is temporarily unavailable',
      })
    );
    await expect(create.createTerminal({ cloudAgentSessionId: sessionId })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Terminal access is temporarily unavailable',
    });
  });

  it('maps a denied authorization result to FORBIDDEN', async () => {
    const create = caller(
      vi.fn().mockResolvedValue({
        success: false,
        error: 'Terminal access denied: session access is unavailable',
      })
    );
    await expect(create.createTerminal({ cloudAgentSessionId: sessionId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
