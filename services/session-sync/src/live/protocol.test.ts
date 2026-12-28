import {
  encodeLiveEnvelope,
  encodeLiveEnvelopeWithBody,
  LIVE_ENVELOPE_VERSION,
  liveEnvelopeSchema,
  sessionSyncTenantSchema,
} from '@kilocode/session-ingest-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { reconnectHint, sendEnvelope, socketProtocol, socketTicket } from './protocol';

afterEach(() => vi.restoreAllMocks());

describe('jittered reconnect hints', () => {
  it('spreads independent connections across the full one-minute window', () => {
    vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(1 - Number.EPSILON);
    expect([reconnectHint(), reconnectHint(), reconnectHint()]).toEqual([1000, 30_500, 60_000]);
  });
});

describe('socket credential transport', () => {
  it('accepts bearer tickets without putting credentials in URLs', () => {
    const request = new Request('https://session-sync.test/live', {
      headers: { authorization: ['Bearer', 'synthetic-ticket'].join(' ') },
    });
    expect(socketTicket(request)).toBe('synthetic-ticket');
    expect(socketProtocol(request)).toBeUndefined();
  });

  it('selects the browser subprotocol ticket for authentication and response echo', () => {
    const protocol = 'kilo-session-ticket.test.ticket.signature';
    const request = new Request('https://session-sync.test/live', {
      headers: { 'sec-websocket-protocol': `json, ${protocol}` },
    });
    expect(socketTicket(request)).toBe('test.ticket.signature');
    expect(socketProtocol(request)).toBe(protocol);
  });

  it('rejects query tickets even when a valid bearer header is also supplied', () => {
    expect(
      socketTicket(
        new Request('https://session-sync.test/live?ticket=secret', {
          headers: { authorization: ['Bearer', 'synthetic-ticket'].join(' ') },
        })
      )
    ).toBeUndefined();
  });

  it('rejects ambiguous subprotocol tickets and malformed authorization without fallback', () => {
    const protocol = 'kilo-session-ticket.test.ticket.signature';
    expect(
      socketTicket(
        new Request('https://session-sync.test/live', {
          headers: { 'sec-websocket-protocol': `${protocol}, ${protocol}` },
        })
      )
    ).toBeUndefined();
    expect(
      socketTicket(
        new Request('https://session-sync.test/live', {
          headers: { authorization: 'Basic invalid', 'sec-websocket-protocol': protocol },
        })
      )
    ).toBeUndefined();
  });
});

describe('live envelope sends', () => {
  const header = {
    channel: 'control' as const,
    seq: 1,
    from: 'server',
    at: 9,
    type: 'test',
  };

  it('writes the canonical envelope through the socket', () => {
    const sent: string[] = [];
    const ws = {
      send: (text: string) => sent.push(text),
      close: vi.fn(),
    } as unknown as WebSocket;
    expect(sendEnvelope(ws, header, { ok: true })).toBe(true);
    expect(sent).toEqual([encodeLiveEnvelope(header, { ok: true })]);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('contains encoding failures like transport failures', () => {
    const ws = {
      send: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    expect(sendEnvelope(ws, header, 1n)).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(1011, 'Transport unavailable');
  });
});

describe('shared live session contracts', () => {
  it('validates only canonical v1 live envelopes', () => {
    const envelope = {
      v: 1,
      channel: 'events',
      seq: 0,
      from: 'runner',
      at: 1,
      type: 'session.event',
      body: {},
    };
    expect(liveEnvelopeSchema.safeParse(envelope).success).toBe(true);
    expect(liveEnvelopeSchema.safeParse({ ...envelope, v: 2 }).success).toBe(false);
    expect(liveEnvelopeSchema.safeParse({ ...envelope, channel: 'other' }).success).toBe(false);
    expect(liveEnvelopeSchema.safeParse({ ...envelope, seq: -1 }).success).toBe(false);
    expect(liveEnvelopeSchema.safeParse({ ...envelope, seq: 1.5 }).success).toBe(false);
  });

  it('encodes envelopes in the canonical field order and validates via shared schema', () => {
    const encoded = encodeLiveEnvelope(
      { channel: 'events', seq: 7, from: 'runner', at: 42, type: 'session.event' },
      { ok: true }
    );
    expect(encoded).toBe(
      `{"v":${LIVE_ENVELOPE_VERSION},"channel":"events","seq":7,"from":"runner","at":42,"type":"session.event","body":{"ok":true}}`
    );
    const parsed = liveEnvelopeSchema.parse(JSON.parse(encoded));
    expect(parsed).toEqual({
      v: LIVE_ENVELOPE_VERSION,
      channel: 'events',
      seq: 7,
      from: 'runner',
      at: 42,
      type: 'session.event',
      body: { ok: true },
    });
  });

  it('omits the body field when the value has no JSON representation', () => {
    const encoded = encodeLiveEnvelope(
      { channel: 'control', seq: 3, from: 'server', at: 9, type: 'pong' },
      undefined
    );
    expect(encoded).toBe(
      `{"v":${LIVE_ENVELOPE_VERSION},"channel":"control","seq":3,"from":"server","at":9,"type":"pong"}`
    );
    expect(JSON.parse(encoded)).toEqual({
      v: LIVE_ENVELOPE_VERSION,
      channel: 'control',
      seq: 3,
      from: 'server',
      at: 9,
      type: 'pong',
    });
  });

  it('splices a pre-encoded body verbatim with the canonical envelope layout', () => {
    const body = '{"raw":[1,2.5,"x"]}';
    const encoded = encodeLiveEnvelopeWithBody(
      { channel: 'commands', seq: 0, from: 'user-1', at: 1_700_000_000_000, type: 'send' },
      body
    );
    expect(encoded.endsWith(`,"body":${body}}`)).toBe(true);
    expect(liveEnvelopeSchema.safeParse(JSON.parse(encoded)).success).toBe(true);
  });

  it('enforces strict user and organization session tenants', () => {
    expect(sessionSyncTenantSchema.safeParse({ type: 'user', id: 'u' }).success).toBe(true);
    expect(sessionSyncTenantSchema.safeParse({ type: 'user', id: '' }).success).toBe(false);
    expect(sessionSyncTenantSchema.safeParse({ type: 'user', id: 'x'.repeat(257) }).success).toBe(
      false
    );
    const organizationID = '00000000-0000-4000-8000-000000000000';
    expect(
      sessionSyncTenantSchema.safeParse({ type: 'organization', id: organizationID }).success
    ).toBe(true);
    expect(
      sessionSyncTenantSchema.safeParse({ type: 'organization', id: 'organization-1' }).success
    ).toBe(false);
    expect(sessionSyncTenantSchema.safeParse({ type: 'user', id: 'u', extra: true }).success).toBe(
      false
    );
  });
});
