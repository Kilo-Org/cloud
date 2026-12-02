import { describe, expect, jest, test } from '@jest/globals';
import { generateKeyPair } from 'jose';
import { createKiloWebClient } from './kilo-web-client';

const ISSUER = 'http://localhost:8800';
const HANDLE = 'A'.repeat(43);

function ticketAnswer(audience: string): Response {
  return new Response(
    JSON.stringify({ ticket: 'ticket-value', expires_in: 60, purpose: 'stream', audience }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    }
  );
}

async function clientWith(fetchImpl: typeof fetch) {
  const { privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  return createKiloWebClient({
    issuer: ISSUER,
    signingKey: async () => ({ status: 'ready', key: { kid: 'kilo-web-test', privateKey } }),
    fetch: fetchImpl,
  });
}

const target = {
  scope: 'cloud-agent-next:stream',
  purpose: 'stream' as const,
  resource: 'cloud-agent-stream',
  resource_id: 'stream:session-1',
};

describe('mintAccountTicket', () => {
  test('accepts an answer for the requested purpose and audience', async () => {
    const client = await clientWith(
      jest.fn(async () => ticketAnswer('cloud-agent-stream')) as unknown as typeof fetch
    );
    await expect(client.mintAccountTicket(HANDLE, target)).resolves.toMatchObject({
      kind: 'ok',
      value: { ticket: 'ticket-value', purpose: 'stream', audience: 'cloud-agent-stream' },
    });
  });

  test('refuses an answer whose audience is not the requested resource', async () => {
    const client = await clientWith(
      jest.fn(async () => ticketAnswer('cloud-agent-terminal')) as unknown as typeof fetch
    );
    await expect(client.mintAccountTicket(HANDLE, target)).resolves.toEqual({
      kind: 'failed',
      reason: 'malformed_response',
      error: null,
      httpStatus: 200,
    });
  });
});
