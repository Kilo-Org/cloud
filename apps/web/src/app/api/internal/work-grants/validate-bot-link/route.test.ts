import { validateBotGrant } from '@/lib/bot-grants';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(async () => ({
    ok: true,
    deployment: {
      environment: 'development',
      issuer: 'https://uts.example.test',
      origin: 'https://app.example.test',
    },
  })),
}));
jest.mock('@/lib/bot-grants', () => ({
  validateBotGrant: jest.fn(async () => true),
}));

const admission = jest.mocked(verifyInternalServiceCall);

const url = 'https://app.example.test/work-grants/validate-bot-link';
const subject = crypto.randomUUID();
const target = `installation:${crypto.randomUUID()}`;
const organizationId = crypto.randomUUID();
const grantId = crypto.randomUUID();
const body = {
  subject,
  purpose: 'slack-bot',
  target,
  organizationId,
  grantId,
};

function post(payload: Record<string, unknown> = body) {
  return POST(
    new Request(url, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-token' },
      body: JSON.stringify(payload),
    })
  );
}

beforeEach(() => {
  jest.mocked(validateBotGrant).mockClear();
  admission.mockClear();
});

it('returns the shared admission response when the request is not admitted', async () => {
  admission.mockResolvedValueOnce({
    ok: false,
    response: Response.json(
      { error: 'temporarily_unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    ),
  });
  const response = await post();
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
  expect(validateBotGrant).not.toHaveBeenCalled();
});

it.each([
  ['slack-bot', 'slack'],
  ['github-bot', 'github'],
  ['discord-bot', 'discord'],
] as const)('maps %s to the canonical %s platform', async (purpose, platform) => {
  const response = await post({ ...body, purpose });
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ valid: true });
  expect(validateBotGrant).toHaveBeenCalledTimes(1);
  expect(validateBotGrant).toHaveBeenCalledWith({
    subject,
    platform,
    integrationId: target.slice('installation:'.length),
    organizationId,
    grantId,
  });
});

it('rejects uppercase installation targets and other invalid link fields', async () => {
  const uppercaseTarget = `installation:${target.slice('installation:'.length).toUpperCase()}`;
  const responses = await Promise.all([
    post({ ...body, target: uppercaseTarget }),
    post({ ...body, target: 'installation:not-a-uuid' }),
    post({ ...body, grantId: 'not-a-uuid' }),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_request' });
  }
  expect(validateBotGrant).not.toHaveBeenCalled();
});
