import jwt from 'jsonwebtoken';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { signPreviewTicket, signStreamTicket } from './stream-ticket';

type DecodedTicket = jwt.JwtPayload & {
  type: string;
  purpose?: string;
  userId: string;
  cloudAgentSessionId?: string;
  worktreeId?: string;
  organizationId?: string;
  port?: number;
};

const WORKSPACE_ID = 'workspace_12345678-1234-4234-9234-123456789abc';
const WORKTREE_ID = 'worktree_12345678-1234-4234-9234-123456789abc';

function decode(ticket: string): DecodedTicket {
  return jwt.decode(ticket) as DecodedTicket;
}

describe('signPreviewTicket', () => {
  it('mints a 60s preview entry ticket with the preview audience', async () => {
    const before = Math.floor(Date.now() / 1000);
    const { ticket, expiresAt } = await signPreviewTicket({
      userId: 'user_1',
      cloudAgentSessionId: WORKSPACE_ID,
      port: 5173,
    });

    const decoded = decode(ticket);
    expect(decoded.aud).toBe('cloud-agent-preview');
    expect(decoded.purpose).toBe('preview');
    expect(decoded.port).toBe(5173);
    expect(decoded.userId).toBe('user_1');
    expect(decoded.cloudAgentSessionId).toBe(WORKSPACE_ID);
    expect(decoded.organizationId).toBeUndefined();
    expect(decoded.exp).toBeDefined();
    expect(decoded.iat).toBeDefined();
    expect(decoded.exp! - decoded.iat!).toBe(60);
    expect(decoded.exp).toBeGreaterThanOrEqual(before + 60);
    expect(expiresAt).toBe(decoded.exp);

    expect(() =>
      jwt.verify(ticket, getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
        audience: 'cloud-agent-preview',
      })
    ).not.toThrow();
    expect(() =>
      jwt.verify(ticket, getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
        audience: 'cloud-agent-stream',
      })
    ).toThrow();
  });

  it('mints a worktree target without a session id', async () => {
    const { ticket } = await signPreviewTicket({
      userId: 'user_1',
      worktreeId: WORKTREE_ID,
      port: 5173,
    });

    const decoded = decode(ticket);
    expect(decoded.aud).toBe('cloud-agent-preview');
    expect(decoded.purpose).toBe('preview');
    expect(decoded.port).toBe(5173);
    expect(decoded.worktreeId).toBe(WORKTREE_ID);
    expect(decoded.cloudAgentSessionId).toBeUndefined();
  });

  it('carries the organization when one is supplied', async () => {
    const { ticket } = await signPreviewTicket({
      userId: 'user_1',
      cloudAgentSessionId: WORKSPACE_ID,
      port: 5173,
      organizationId: 'org_1',
    });

    expect(decode(ticket).organizationId).toBe('org_1');
  });

  it('returns an expiry that equals the token expiry when the clock advances during signing', async () => {
    let calls = 0;
    const now = jest.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return 1_800_000_000_000 + calls * 1_000;
    });

    try {
      const { ticket, expiresAt } = await signPreviewTicket({
        userId: 'user_1',
        cloudAgentSessionId: WORKSPACE_ID,
        port: 5173,
      });

      const decoded = decode(ticket);
      expect(decoded.exp! - decoded.iat!).toBe(60);
      expect(expiresAt).toBe(decoded.exp);
    } finally {
      now.mockRestore();
    }
  });
});

describe('dedicated stream ticket secret', () => {
  const dedicated = 'dedicated-stream-ticket-secret-fixture';

  afterEach(() => {
    delete process.env.CLOUD_AGENT_STREAM_TICKET_SECRET;
  });

  it('signs with the dedicated secret when one is provisioned', async () => {
    process.env.CLOUD_AGENT_STREAM_TICKET_SECRET = dedicated;
    const { ticket } = await signStreamTicket({ userId: 'u', cloudAgentSessionId: 's' });

    expect(() =>
      jwt.verify(ticket, dedicated, { algorithms: ['HS256'], audience: 'cloud-agent-stream' })
    ).not.toThrow();
    expect(() =>
      jwt.verify(ticket, getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
        audience: 'cloud-agent-stream',
      })
    ).toThrow();
  });

  it('falls back to NEXTAUTH_SECRET when no dedicated secret is provisioned', async () => {
    const { ticket } = await signStreamTicket({ userId: 'u', cloudAgentSessionId: 's' });

    expect(() =>
      jwt.verify(ticket, getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
        audience: 'cloud-agent-stream',
      })
    ).not.toThrow();
  });
});

describe('signStreamTicket', () => {
  it('keeps the stream audience for explicit and unspecified stream purposes', async () => {
    const explicit = decode(
      (await signStreamTicket({ purpose: 'stream', userId: 'u', cloudAgentSessionId: 's' })).ticket
    );
    const defaulted = decode(
      (await signStreamTicket({ userId: 'u', cloudAgentSessionId: 's' })).ticket
    );

    expect(explicit.aud).toBe('cloud-agent-stream');
    expect(defaulted.aud).toBe('cloud-agent-stream');
  });

  it('signs the mobile UTS key provenance without changing the 60s stream TTL', async () => {
    const { ticket } = await signStreamTicket({
      userId: 'u',
      cloudAgentSessionId: 's',
      utsGrantKid: 'fixture-key',
    });
    const decoded = decode(ticket);
    expect(decoded.utsGrantKid).toBe('fixture-key');
    expect(decoded.exp! - decoded.iat!).toBe(60);
  });
});
