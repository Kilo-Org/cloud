import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { submitUserFeedback } from '@/lib/feedback/submit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@/lib/feedback/submit', () => ({ submitUserFeedback: jest.fn() }));

const mockedSubmit = jest.mocked(submitUserFeedback);

function post(body: unknown, headers: Record<string, string>) {
  return POST(
    new NextRequest('http://localhost:3000/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  );
}

const sameOrigin = { 'sec-fetch-site': 'same-origin' };

describe('POST /feedback', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest
      .mocked(getUserFromAuth)
      .mockResolvedValue({ user: { id: 'user-1' }, authFailedResponse: null } as never);
    mockedSubmit.mockResolvedValue({ id: 'feedback-1' } as never);
  });

  it.each([
    ['a cross-site page', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }],
    ['a request that names no origin', {}],
  ] as [string, Record<string, string>][])(
    'refuses a cookie submission from %s',
    async (_label, headers) => {
      const response = await post({ feedback_text: 'forged' }, headers);

      expect(response.status).toBe(403);
      expect(mockedSubmit).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['the app origin', sameOrigin],
    ['a bearer client', { authorization: 'Bearer synthetic-token' }],
  ] as [string, Record<string, string>][])('stores feedback from %s', async (_label, headers) => {
    const response = await post({ feedback_text: 'It works' }, headers);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: 'feedback-1' });
  });

  it('accepts feedback at the service bounds when the JSON body exceeds 64 KiB', async () => {
    const response = await post(
      {
        feedback_text: 'x'.repeat(50_000),
        context_json: { log: 'x'.repeat(60_000) },
      },
      { authorization: 'Bearer synthetic-token' }
    );

    expect(response.status).toBe(200);
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });

  it('refuses a body over the byte bound with 413', async () => {
    const response = await post(
      { context_json: { log: 'x'.repeat(128 * 1024) } },
      { authorization: 'Bearer synthetic-token' }
    );

    expect(response.status).toBe(413);
    expect(mockedSubmit).not.toHaveBeenCalled();
  });

  it('maps a BAD_REQUEST submission error to 400', async () => {
    mockedSubmit.mockRejectedValueOnce(
      new TRPCError({ code: 'BAD_REQUEST', message: 'Feedback cannot contain NUL characters' })
    );

    const response = await post({ feedback_text: 'bad\u0000text' }, sameOrigin);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Feedback cannot contain NUL characters',
    });
  });

  it.each([
    ['feedback_text', 50_001],
    ['feedback_for', 257],
    ['feedback_batch', 1_001],
    ['source', 257],
  ])('refuses an overlong %s with 400', async (field, length) => {
    const response = await post({ [field]: 'x'.repeat(length) }, sameOrigin);

    expect(response.status).toBe(400);
    expect(mockedSubmit).not.toHaveBeenCalled();
  });
});
