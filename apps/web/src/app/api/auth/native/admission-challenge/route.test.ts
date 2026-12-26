jest.mock('@/lib/auth/native-admission', () => ({
  issueAdmissionChallenge: jest.fn(),
  ChallengeRateLimitError: class ChallengeRateLimitError extends Error {},
}));

import { issueAdmissionChallenge } from '@/lib/auth/native-admission';
import { POST } from './route';

const mockIssueAdmissionChallenge = jest.mocked(issueAdmissionChallenge);

function createRequest(
  headers: Record<string, string>,
  body = JSON.stringify({ platform: 'ios' })
): Request {
  return new Request('http://localhost:3000/api/auth/native/admission-challenge', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

describe('POST /api/auth/native/admission-challenge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIssueAdmissionChallenge.mockResolvedValue({ challenge: 'challenge-1', expiresIn: 120 });
  });

  it('rejects oversized JSON without issuing a challenge', async () => {
    const response = await POST(createRequest({}, ' '.repeat(1024) + '{"platform":"ios"}'));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'PAYLOAD_TOO_LARGE' });
    expect(mockIssueAdmissionChallenge).not.toHaveBeenCalled();
  });

  it('refuses a submission a browser declares cross-origin without spending a challenge', async () => {
    for (const headers of [
      { 'sec-fetch-site': 'cross-site' },
      { origin: 'https://evil.example', host: 'localhost:3000' },
    ] as Record<string, string>[]) {
      const response = await POST(createRequest(headers));
      expect(response.status).toBe(403);
    }
    expect(mockIssueAdmissionChallenge).not.toHaveBeenCalled();
  });

  it.each(['ios', 'android'])('accepts the %s platform', async platform => {
    const response = await POST(createRequest({}, JSON.stringify({ platform })));

    expect(response.status).toBe(200);
    expect(mockIssueAdmissionChallenge).toHaveBeenCalled();
  });

  it.each([
    ['missing', {}],
    ['empty', { platform: '' }],
    ['unrecognized', { platform: 'windows' }],
  ])('rejects %s platform without issuing a challenge', async (_label, body) => {
    const response = await POST(createRequest({}, JSON.stringify(body)));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'INVALID_REQUEST' });
    expect(mockIssueAdmissionChallenge).not.toHaveBeenCalled();
  });

  it('issues the challenge for the platform-observed address', async () => {
    const response = await POST(
      createRequest({
        'x-vercel-forwarded-for': '203.0.113.7, 70.41.3.18',
        'x-forwarded-for': '192.0.2.11, 10.0.0.1',
        'x-real-ip': '198.51.100.4',
      })
    );

    expect(response.status).toBe(200);
    expect(mockIssueAdmissionChallenge).toHaveBeenCalledWith(expect.anything(), '203.0.113.7');
  });

  it('answers a retryable 503 when a server secret cannot be read', async () => {
    mockIssueAdmissionChallenge.mockRejectedValue(
      Object.assign(new Error('STS did not return a usable bundle'), {
        name: 'SecretUnavailableError',
        reason: 'unavailable',
      })
    );

    const response = await POST(createRequest({ 'x-vercel-forwarded-for': '203.0.113.7' }));

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
  });

  it('keeps one challenge bucket for one platform address', async () => {
    await POST(createRequest({ 'x-vercel-forwarded-for': '203.0.113.7' }));
    await POST(
      createRequest({
        'x-vercel-forwarded-for': '203.0.113.7',
        'x-forwarded-for': '192.0.2.44, 10.0.0.1',
        'x-real-ip': '198.51.100.4',
      })
    );

    const addresses = mockIssueAdmissionChallenge.mock.calls.map(call => call[1]);
    expect(addresses).toEqual(['203.0.113.7', '203.0.113.7']);
  });
});
