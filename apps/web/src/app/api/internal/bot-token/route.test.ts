import { NextRequest } from 'next/server';
import { POST } from './route';

function request(token?: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/internal/bot-token', {
    method: 'POST',
    ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
    body: JSON.stringify({ userId: 'bot-internal-watch', organizationId: 'acme' }),
  });
}

describe('POST /api/internal/bot-token', () => {
  it.each([
    ['no credential', undefined],
    ['the retired shared secret', 'legacy-shared-secret'],
    ['an STS bearer', 'header.payload.signature'],
  ])('answers 410 for %s', async (_label, token) => {
    const response = await POST(request(token));

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toEqual({
      error: 'use_uts_bot_token',
      path: '/internal/bot-tokens',
    });
  });
});
