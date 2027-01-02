import { describe, expect, it, vi } from 'vitest';
import type * as UtsContracts from '@kilocode/uts-contracts';
import type * as SharedStreamTicket from './shared/stream-ticket.js';
import jwt from 'jsonwebtoken';
import {
  mintPreviewSessionToken,
  validatePreviewEntryTicket,
  validatePreviewSessionToken,
  validateStreamTicket,
} from './auth.js';

const secret = 'test-secret';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKTREE_ID = 'worktree_22222222-2222-4222-8222-222222222222';

const FENCE = {
  provider: 'cloudflare-containers',
  logicalSandboxId: 'workspace-container',
  allocationRef: 'allocation-ref',
} as const;

describe('preview session token', () => {
  const claims = {
    userId: 'user-1',
    cloudAgentSessionId: SESSION_ID,
    port: 5173,
    ...FENCE,
  } as const;

  it('round-trips its claims and organization', () => {
    const now = Math.floor(Date.now() / 1000);
    const token = mintPreviewSessionToken({ ...claims, organizationId: 'org-1' }, secret, now);
    expect(validatePreviewSessionToken(token, secret)).toEqual({
      success: true,
      claims: { ...claims, organizationId: 'org-1' },
      expiresAt: now + 3600,
    });
  });

  it('round-trips a workspace target', () => {
    const now = Math.floor(Date.now() / 1000);
    const token = mintPreviewSessionToken(
      { userId: 'user-1', worktreeId: WORKTREE_ID, port: 5173, ...FENCE },
      secret,
      now
    );
    expect(validatePreviewSessionToken(token, secret)).toEqual({
      success: true,
      claims: { userId: 'user-1', worktreeId: WORKTREE_ID, port: 5173, ...FENCE },
      expiresAt: now + 3600,
    });
  });

  it('rejects a legacy cookie that has no allocation fence', () => {
    const token = jwt.sign(
      {
        type: 'preview_session',
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: 5173,
      },
      secret,
      { algorithm: 'HS256', expiresIn: 3600, audience: 'cloud-agent-preview-session' }
    );
    expect(validatePreviewSessionToken(token, secret)).toMatchObject({
      success: false,
      error: 'Invalid preview claims',
    });
  });

  it('rejects a token that names both target kinds', () => {
    const ambiguous = jwt.sign(
      {
        type: 'preview_session',
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        worktreeId: WORKTREE_ID,
        port: 5173,
        ...FENCE,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      secret,
      { algorithm: 'HS256', audience: 'cloud-agent-preview-session' }
    );
    expect(validatePreviewSessionToken(ambiguous, secret)).toMatchObject({ success: false });
  });

  it('rejects a missing secret and a missing token', () => {
    expect(validatePreviewSessionToken('token', null)).toMatchObject({ success: false });
    expect(validatePreviewSessionToken(null, secret)).toMatchObject({ success: false });
  });

  it('rejects a token signed with another secret', () => {
    const token = mintPreviewSessionToken(claims, 'other-secret');
    expect(validatePreviewSessionToken(token, secret)).toMatchObject({ success: false });
  });

  it('dual-verifies preview sessions across the dedicated-secret cutover', () => {
    const dedicated = 'dedicated-preview-secret';
    const dedicatedToken = mintPreviewSessionToken(claims, dedicated);
    const legacyToken = mintPreviewSessionToken(claims, secret);
    const wrongToken = mintPreviewSessionToken(claims, 'wrong-secret');

    expect(validatePreviewSessionToken(dedicatedToken, [dedicated, secret])).toMatchObject({
      success: true,
    });
    expect(validatePreviewSessionToken(legacyToken, [dedicated, secret])).toMatchObject({
      success: true,
    });
    expect(validatePreviewSessionToken(wrongToken, [dedicated, secret])).toMatchObject({
      success: false,
    });
    // Merge state: only the legacy secret configured.
    expect(validatePreviewSessionToken(legacyToken, [undefined, secret])).toMatchObject({
      success: true,
    });
    expect(validatePreviewSessionToken(dedicatedToken, [undefined, secret])).toMatchObject({
      success: false,
    });
  });

  it('rejects a stream ticket presented as a preview session token', () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'preview',
        userId: 'u',
        cloudAgentSessionId: SESSION_ID,
      },
      secret,
      { algorithm: 'HS256', expiresIn: '1 minute', audience: 'cloud-agent-preview-session' }
    );
    expect(validatePreviewSessionToken(ticket, secret)).toMatchObject({
      success: false,
      error: 'Invalid preview session type',
    });
  });

  it('rejects an expired preview session token', () => {
    const token = mintPreviewSessionToken(claims, secret, Math.floor(Date.now() / 1000) - 7200);
    expect(validatePreviewSessionToken(token, secret)).toMatchObject({ success: false });
  });
});

describe('preview entry ticket', () => {
  function entryTicket(payload: Record<string, unknown>, audience = 'cloud-agent-preview') {
    return jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'preview',
        userId: 'user-1',
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        port: 5173,
        nonce: 'nonce-1',
        ...payload,
      },
      secret,
      { algorithm: 'HS256', expiresIn: 60, audience }
    );
  }

  it('returns the claims, nonce and expiry of a valid entry ticket', () => {
    const ticket = entryTicket({ organizationId: 'org-1' });
    const { exp } = jwt.decode(ticket) as { exp: number };
    expect(validatePreviewEntryTicket(ticket, secret)).toEqual({
      success: true,
      claims: {
        userId: 'user-1',
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        port: 5173,
        organizationId: 'org-1',
      },
      nonce: 'nonce-1',
      expiresAtMs: exp * 1000,
    });
  });

  it('accepts a workspace-target entry ticket', () => {
    const ticket = entryTicket({
      cloudAgentSessionId: undefined,
      worktreeId: WORKTREE_ID,
    });
    expect(validatePreviewEntryTicket(ticket, secret)).toMatchObject({
      success: true,
      claims: {
        userId: 'user-1',
        worktreeId: WORKTREE_ID,
        port: 5173,
      },
    });
  });

  it('rejects an entry ticket that names both target kinds', () => {
    expect(
      validatePreviewEntryTicket(entryTicket({ worktreeId: WORKTREE_ID }), secret)
    ).toMatchObject({ success: false });
  });

  it('rejects an entry ticket without a nonce', () => {
    expect(validatePreviewEntryTicket(entryTicket({ nonce: undefined }), secret)).toMatchObject({
      success: false,
    });
  });

  it('rejects a ticket for another purpose, audience or without a port', () => {
    expect(validatePreviewEntryTicket(entryTicket({ purpose: 'terminal' }), secret)).toMatchObject({
      success: false,
    });
    expect(
      validatePreviewEntryTicket(entryTicket({}, 'cloud-agent-terminal'), secret)
    ).toMatchObject({ success: false });
    expect(validatePreviewEntryTicket(entryTicket({ port: undefined }), secret)).toMatchObject({
      success: false,
    });
  });

  it('derives the stream ticket audience from the shared UTS contract', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      CLOUD_AGENT_STREAM_TICKET_AUDIENCE: 'sentinel-stream-audience',
    }));
    try {
      const freshAuth = await import('./auth.js');
      expect(freshAuth.STREAM_TICKET_AUDIENCE).toBe('sentinel-stream-audience');
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('validates the preview entry audience from the shared preview contract', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      UTS_PREVIEW_TICKET_AUDIENCE: 'sentinel-preview-audience',
    }));
    try {
      const freshAuth = await import('./auth.js');
      const ticket = entryTicket({}, 'sentinel-preview-audience');
      expect(freshAuth.validatePreviewEntryTicket(ticket, secret)).toMatchObject({ success: true });
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('rejects the preview session token presented as an entry ticket', () => {
    const token = mintPreviewSessionToken(
      {
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: 5173,
        ...FENCE,
      },
      secret
    );
    expect(validatePreviewEntryTicket(token, secret)).toMatchObject({ success: false });
  });
});

describe('validateStreamTicket', () => {
  it('returns a configuration error when NEXTAUTH_SECRET is missing', () => {
    expect(validateStreamTicket('ticket', null, 'cloud-agent-stream')).toEqual({
      success: false,
      error: 'NEXTAUTH_SECRET is not configured on the worker',
    });
  });

  it('returns Ticket expired for expired stream tickets', () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
      },
      secret,
      { algorithm: 'HS256', expiresIn: -1, audience: 'cloud-agent-stream' }
    );

    expect(validateStreamTicket(ticket, secret, 'cloud-agent-stream')).toEqual({
      success: false,
      error: 'Ticket expired',
    });
  });

  it('returns the payload for valid stream tickets', () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
      },
      secret,
      { algorithm: 'HS256', expiresIn: '1 minute', audience: 'cloud-agent-stream' }
    );

    expect(validateStreamTicket(ticket, secret, 'cloud-agent-stream')).toMatchObject({
      success: true,
      payload: {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
        exp: expect.any(Number),
      },
    });
  });

  it.each(['cloud-agent-stream', 'cloud-agent-preview'])(
    'requires an expiry claim on a ticket for the %s audience',
    audience => {
      const ticket = jwt.sign(
        {
          type: 'stream_ticket',
          userId: 'user-1',
          cloudAgentSessionId: 'session-1',
        },
        secret,
        { algorithm: 'HS256', noTimestamp: true, audience }
      );

      expect(validateStreamTicket(ticket, secret, audience)).toEqual({
        success: false,
        error: 'Invalid ticket payload',
      });
    }
  );

  it('rejects a stream ticket presented with the preview audience', () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
      },
      secret,
      { algorithm: 'HS256', expiresIn: '1 minute', audience: 'cloud-agent-stream' }
    );

    expect(validateStreamTicket(ticket, secret, 'cloud-agent-preview')).toEqual({
      success: false,
      error: 'Invalid ticket audience',
    });
  });

  it.each(['abc', 'aaa.bbb', 'aaaa.bbbb.cccc'])(
    'reports a value that is not a JWT as malformed: %s',
    ticket => {
      expect(validateStreamTicket(ticket, secret, 'cloud-agent-stream')).toEqual({
        success: false,
        error: 'Ticket malformed',
      });
    }
  );

  it('reports a ticket clipped after the second dot as malformed', () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
      },
      secret,
      { algorithm: 'HS256', expiresIn: '1 minute', audience: 'cloud-agent-stream' }
    );
    const clipped = `${ticket.split('.').slice(0, 2).join('.')}.`;

    expect(validateStreamTicket(clipped, secret, 'cloud-agent-stream')).toEqual({
      success: false,
      error: 'Ticket malformed',
    });
  });

  it('reports a JWT header with a payload that is not JSON as malformed', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from('not json').toString('base64url');
    const ticket = `${header}.${payload}.signature`;

    expect(validateStreamTicket(ticket, secret, 'cloud-agent-stream')).toEqual({
      success: false,
      error: 'Ticket malformed',
    });
  });

  it('dual-verifies stream tickets across the dedicated-secret cutover', () => {
    const dedicated = 'dedicated-stream-secret';
    const sign = (key: string) =>
      jwt.sign({ type: 'stream_ticket', userId: 'user-1', cloudAgentSessionId: 'session-1' }, key, {
        algorithm: 'HS256',
        expiresIn: '1 minute',
        audience: 'cloud-agent-stream',
      });

    expect(
      validateStreamTicket(sign(dedicated), [dedicated, secret], 'cloud-agent-stream')
    ).toMatchObject({
      success: true,
    });
    expect(
      validateStreamTicket(sign(secret), [dedicated, secret], 'cloud-agent-stream')
    ).toMatchObject({
      success: true,
    });
    expect(
      validateStreamTicket(sign('wrong-secret'), [dedicated, secret], 'cloud-agent-stream')
    ).toEqual({ success: false, error: 'Invalid ticket signature' });
    // Merge state: only the legacy secret configured.
    expect(
      validateStreamTicket(sign(secret), [undefined, secret], 'cloud-agent-stream')
    ).toMatchObject({
      success: true,
    });
    expect(
      validateStreamTicket(sign(dedicated), [undefined, secret], 'cloud-agent-stream')
    ).toEqual({
      success: false,
      error: 'Invalid ticket signature',
    });
  });

  it('reports a ticket signed with another secret as an invalid signature', () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
      },
      secret,
      { algorithm: 'HS256', expiresIn: '1 minute', audience: 'cloud-agent-stream' }
    );

    expect(validateStreamTicket(ticket, 'another-secret', 'cloud-agent-stream')).toEqual({
      success: false,
      error: 'Invalid ticket signature',
    });
  });

  it('reports a token with a disallowed algorithm as an invalid algorithm', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
        exp: Math.floor(Date.now() / 1000) + 60,
      })
    ).toString('base64url');
    const ticket = `${header}.${payload}.signature`;

    expect(validateStreamTicket(ticket, secret, 'cloud-agent-stream')).toEqual({
      success: false,
      error: 'Invalid ticket algorithm',
    });
  });

  it('reports a ticket that is not yet valid as not active', () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'session-1',
      },
      secret,
      {
        algorithm: 'HS256',
        notBefore: '1 hour',
        expiresIn: '2 hours',
        audience: 'cloud-agent-stream',
      }
    );

    expect(validateStreamTicket(ticket, secret, 'cloud-agent-stream')).toEqual({
      success: false,
      error: 'Ticket not active',
    });
  });

  it('validates through the shared stream ticket payload schema', async () => {
    const safeParse = vi.fn(() => ({ success: false as const, error: { issues: [] } }));
    vi.resetModules();
    vi.doMock('./shared/stream-ticket.js', async importOriginal => {
      const actual = await importOriginal<typeof SharedStreamTicket>();
      const streamTicketPayloadSchema = {
        safeParse,
      } as unknown as typeof actual.streamTicketPayloadSchema;
      return { ...actual, streamTicketPayloadSchema };
    });
    try {
      const freshAuth = await import('./auth.js');
      const ticket = jwt.sign(
        {
          type: 'stream_ticket',
          userId: 'user-1',
          cloudAgentSessionId: 'session-1',
        },
        secret,
        { algorithm: 'HS256', expiresIn: '1 minute', audience: 'cloud-agent-stream' }
      );

      expect(freshAuth.validateStreamTicket(ticket, secret, 'cloud-agent-stream')).toEqual({
        success: false,
        error: 'Invalid ticket payload',
      });
      expect(safeParse).toHaveBeenCalled();
    } finally {
      vi.doUnmock('./shared/stream-ticket.js');
      vi.resetModules();
    }
  });
});
