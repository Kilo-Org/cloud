import { TRPCError } from '@trpc/server';

const mintAccountTicket = jest.fn();
const getUserFromAuth = jest.fn();
const signStreamTicket = jest.fn();

jest.mock('server-only', () => ({}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => getUserFromAuth(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: () => ({ client: { mintAccountTicket } }),
}));
jest.mock('@/lib/cloud-agent/stream-ticket', () => ({
  signStreamTicket: (...args: unknown[]) => signStreamTicket(...args),
}));

import { EntryTicketRefusal, mintTerminalTicket, mintUtsEntryTicket } from './uts-entry-ticket';

const SESSION = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG = '11111111-1111-4111-8111-111111111111';
const browser = {
  user: { id: 'user-1' },
  scopedUtsBrowserSession: true as const,
  utsBrowserSession: { handle: 'handle-1' },
};
const stream = { purpose: 'stream' as const, cloudAgentSessionId: SESSION };

beforeEach(() => {
  mintAccountTicket.mockReset();
  getUserFromAuth.mockReset().mockResolvedValue(browser);
  signStreamTicket.mockReset().mockResolvedValue({ ticket: 'legacy', expiresAt: 1 });
  delete process.env.CLOUD_AGENT_ENTRY_TICKET_ISSUER;
});

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof EntryTicketRefusal)) throw new Error('expected a refusal');
  return error.status;
}

describe('mintUtsEntryTicket', () => {
  it('mints for exactly the session, PTY and organization from the browser session', async () => {
    mintAccountTicket.mockResolvedValue({
      kind: 'ok',
      value: { ticket: 't', expires_in: 60, purpose: 'terminal', audience: 'cloud-agent-terminal' },
    });
    const before = Math.floor(Date.now() / 1000);
    const minted = await mintUtsEntryTicket({
      headers: new Headers(),
      userId: 'user-1',
      organizationId: ORG,
      target: { purpose: 'terminal', cloudAgentSessionId: SESSION, ptyId: 'pty_1' },
    });
    expect(mintAccountTicket).toHaveBeenCalledWith('handle-1', {
      scope: 'cloud-agent-next:terminal',
      purpose: 'terminal',
      resource: 'cloud-agent-terminal',
      resource_id: `terminal:${SESSION}:pty_1`,
      org: ORG,
    });
    expect(minted.ticket).toBe('t');
    expect(minted.expiresAt).toBeGreaterThanOrEqual(before + 60);
  });

  it('refuses a bearer caller, another account and a request without a browser session', async () => {
    const args = { userId: 'user-1', target: stream };
    expect(
      await refusal(
        mintUtsEntryTicket({ ...args, headers: new Headers({ Authorization: 'Bearer x' }) })
      )
    ).toBe(410);
    getUserFromAuth.mockResolvedValue({ ...browser, user: { id: 'user-2' } });
    expect(await refusal(mintUtsEntryTicket({ ...args, headers: new Headers() }))).toBe(401);
    getUserFromAuth.mockResolvedValue({ user: { id: 'user-1' } });
    expect(await refusal(mintUtsEntryTicket({ ...args, headers: new Headers() }))).toBe(401);
    expect(mintAccountTicket).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'invalid_session' }, 401],
    [{ kind: 'failed', reason: 'refused', error: null, httpStatus: 403 }, 403],
    [{ kind: 'retryable', reason: 'unavailable', retryAfterSeconds: 2 }, 503],
    [{ kind: 'failed', reason: 'malformed_response', error: null, httpStatus: 200 }, 503],
  ])('maps the issuer answer %j to %i without a legacy fallback', async (answer, status) => {
    mintAccountTicket.mockResolvedValue(answer);
    expect(
      await refusal(
        mintUtsEntryTicket({ headers: new Headers(), userId: 'user-1', target: stream })
      )
    ).toBe(status);
    expect(signStreamTicket).not.toHaveBeenCalled();
  });
});

describe('mintTerminalTicket', () => {
  const params = {
    headers: new Headers(),
    userId: 'user-1',
    cloudAgentSessionId: SESSION,
    ptyId: 'pty_1',
  };

  it('turns a UTS refusal into a tRPC error when selected', async () => {
    process.env.CLOUD_AGENT_ENTRY_TICKET_ISSUER = 'uts';
    mintAccountTicket.mockResolvedValue({ kind: 'invalid_session' });
    const error: unknown = await mintTerminalTicket(params).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(signStreamTicket).not.toHaveBeenCalled();
  });

  it('mints from the request auth a create or refresh already resolved', async () => {
    mintAccountTicket.mockResolvedValue({
      kind: 'ok',
      value: { ticket: 't', expires_in: 60, purpose: 'terminal', audience: 'cloud-agent-terminal' },
    });
    await expect(mintTerminalTicket({ ...params, auth: browser })).resolves.toMatchObject({
      ticket: 't',
    });
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(mintAccountTicket).toHaveBeenCalledWith('handle-1', {
      scope: 'cloud-agent-next:terminal',
      purpose: 'terminal',
      resource: 'cloud-agent-terminal',
      resource_id: `terminal:${SESSION}:pty_1`,
    });
  });
});
