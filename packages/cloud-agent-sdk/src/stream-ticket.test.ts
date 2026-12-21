import {
  buildStreamTicketRequestBody,
  CLOUD_AGENT_STREAM_TICKET_PATH,
  parseStreamTicketResponse,
  readStreamTicketRefusalMessage,
  streamTicketRequestSchema,
} from './stream-ticket';

describe('stream-ticket contract', () => {
  it('declares the canonical route path', () => {
    expect(CLOUD_AGENT_STREAM_TICKET_PATH).toBe('/api/cloud-agent-next/sessions/stream-ticket');
  });

  it('builds a request body that omits an absent or empty organizationId', () => {
    expect(buildStreamTicketRequestBody('session-1', 'org-1')).toEqual({
      cloudAgentSessionId: 'session-1',
      organizationId: 'org-1',
    });
    expect(buildStreamTicketRequestBody('session-1')).toEqual({
      cloudAgentSessionId: 'session-1',
    });
    expect(buildStreamTicketRequestBody('session-1', '')).toEqual({
      cloudAgentSessionId: 'session-1',
    });
    expect(streamTicketRequestSchema.parse(buildStreamTicketRequestBody('session-1'))).toEqual({
      cloudAgentSessionId: 'session-1',
    });
  });

  it('accepts a non-empty ticket and numeric expiresAt', () => {
    expect(parseStreamTicketResponse({ ticket: 'ticket-1', expiresAt: 123 })).toEqual({
      ok: true,
      ticket: 'ticket-1',
      expiresAt: 123,
    });
  });

  it.each([
    [null, 'ticket'],
    [{}, 'ticket'],
    [{ ticket: '', expiresAt: 123 }, 'ticket'],
    [{ ticket: 123, expiresAt: 123 }, 'ticket'],
    [{ ticket: 'ticket-1' }, 'expiresAt'],
    [{ ticket: 'ticket-1', expiresAt: 'soon' }, 'expiresAt'],
  ])('rejects malformed payload %j', (payload, reason) => {
    expect(parseStreamTicketResponse(payload)).toEqual({ ok: false, reason });
  });

  it('reads a non-empty refusal error and falls back otherwise', async () => {
    await expect(
      readStreamTicketRefusalMessage(Response.json({ error: 'Unauthorized' }))
    ).resolves.toBe('Unauthorized');
    await expect(readStreamTicketRefusalMessage(Response.json({ error: '' }))).resolves.toBe(
      undefined
    );
    await expect(readStreamTicketRefusalMessage(Response.json('nope'))).resolves.toBeUndefined();
    await expect(
      readStreamTicketRefusalMessage(new Response('<html>bad</html>', { status: 502 }))
    ).resolves.toBeUndefined();
  });
});
