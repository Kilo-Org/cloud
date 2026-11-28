import { createHmac } from 'node:crypto';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

const IDENTITY_SECRET = 'a1b2c3d4';

describe('GET /api/pylon/identity', () => {
  beforeEach(() => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { google_user_email: 'user@example.com', google_user_name: 'Test User' },
      authFailedResponse: null,
    } as never);
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    delete process.env.PYLON_IDENTITY_SECRET;
  });

  it('hashes the email with the secret read for this request', async () => {
    process.env.PYLON_IDENTITY_SECRET = IDENTITY_SECRET;

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      email: 'user@example.com',
      name: 'Test User',
      emailHash: createHmac('sha256', Buffer.from(IDENTITY_SECRET, 'hex'))
        .update('user@example.com')
        .digest('hex'),
    });
  });

  it('answers 503 when the secret is not configured', async () => {
    const response = await GET();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'Pylon not configured' });
  });

  it('reads the secret as optional and answers 503 when the installed read has none', async () => {
    process.env.PYLON_IDENTITY_SECRET = IDENTITY_SECRET;
    const read = jest.fn(async (_name: string, _optional: boolean) => '');
    installServerSecretRead(read);

    const response = await GET();

    expect(read).toHaveBeenCalledWith('PYLON_IDENTITY_SECRET', true);
    expect(response.status).toBe(503);
  });

  it('fails closed when the installed read rejects', async () => {
    process.env.PYLON_IDENTITY_SECRET = IDENTITY_SECRET;
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    await expect(GET()).rejects.toThrow('STS unavailable');
  });
});
