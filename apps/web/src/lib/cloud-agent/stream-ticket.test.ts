import jwt from 'jsonwebtoken';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import type * as EntryTicketModule from '@cloud-agent-shared/entry-ticket';
import { signStreamTicket, type StreamTicketPayload } from './stream-ticket';

jest.mock('@cloud-agent-shared/entry-ticket', () => {
  const actual = jest.requireActual<typeof EntryTicketModule>('@cloud-agent-shared/entry-ticket');
  const base = actual.streamTicketPayloadSchema;
  return {
    ...actual,
    streamTicketPayloadSchema: {
      ...base,
      parse: (input: unknown) => ({
        ...base.parse(input),
        sentinelClaim: 'entry-ticket-sentinel',
      }),
    },
  };
});

type DecodedTicket = jwt.JwtPayload & {
  type: string;
  purpose?: string;
  userId: string;
  cloudAgentSessionId?: string;
};

function decode(ticket: string): DecodedTicket {
  return jwt.decode(ticket) as DecodedTicket;
}

describe('dedicated stream ticket secret', () => {
  const dedicated = 'dedicated-stream-ticket-secret-fixture';

  afterEach(() => {
    delete process.env.CLOUD_AGENT_STREAM_TICKET_SECRET;
  });

  it('signs with the dedicated secret when one is provisioned', async () => {
    process.env.CLOUD_AGENT_STREAM_TICKET_SECRET = dedicated;
    const { ticket } = await signStreamTicket({ userId: 'u', cloudAgentSessionId: 's' });

    expect(() =>
      jwt.verify(ticket, dedicated, { algorithms: ['HS384'], audience: 'cloud-agent-stream' })
    ).not.toThrow();
    expect(() =>
      jwt.verify(ticket, getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS384'],
        audience: 'cloud-agent-stream',
      })
    ).toThrow();
  });

  it('falls back to NEXTAUTH_SECRET when no dedicated secret is provisioned', async () => {
    const { ticket } = await signStreamTicket({ userId: 'u', cloudAgentSessionId: 's' });

    expect(() =>
      jwt.verify(ticket, getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS384'],
        audience: 'cloud-agent-stream',
      })
    ).not.toThrow();
  });
});

describe('stream ticket audience derivation', () => {
  it('signs with the shared UTS stream audience', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/uts-contracts', () => ({
      ...jest.requireActual('@kilocode/uts-contracts'),
      CLOUD_AGENT_STREAM_TICKET_AUDIENCE: 'sentinel-stream-audience',
    }));
    try {
      const fresh = await import('./stream-ticket');
      const { ticket } = await fresh.signStreamTicket({ userId: 'u', cloudAgentSessionId: 's' });
      expect((jwt.decode(ticket) as jwt.JwtPayload).aud).toBe('sentinel-stream-audience');
    } finally {
      jest.dontMock('@kilocode/uts-contracts');
      jest.resetModules();
    }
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

  it('signs with the stream audience even for a legacy preview purpose', async () => {
    const legacyPayload = {
      purpose: 'preview',
      userId: 'u',
      cloudAgentSessionId: 's',
      port: 5173,
    } as unknown as StreamTicketPayload;
    const decoded = decode((await signStreamTicket(legacyPayload)).ticket);

    expect(decoded.aud).toBe('cloud-agent-stream');
    expect(decoded.exp! - decoded.iat!).toBe(60);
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

  it('parses claims through the shared entry-ticket schema before signing', async () => {
    const { ticket } = await signStreamTicket({ userId: 'u', cloudAgentSessionId: 's' });

    expect(decode(ticket)).toMatchObject({ sentinelClaim: 'entry-ticket-sentinel' });
  });

  it('rejects an invalid UTS grant id at mint time', async () => {
    await expect(
      signStreamTicket({
        userId: 'u',
        cloudAgentSessionId: 's',
        utsGrantId: 'not-a-uuid',
      })
    ).rejects.toThrow();
  });
});
