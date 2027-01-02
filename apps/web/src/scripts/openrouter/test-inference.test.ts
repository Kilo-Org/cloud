jest.mock('@/scripts/lib/auth', () => ({
  getAuthToken: jest.fn(),
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: jest.fn(),
  TOKEN_EXPIRY: { oneHour: 3600 },
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(),
  },
}));

import { getAuthToken } from '@/scripts/lib/auth';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { run } from '@/scripts/openrouter/test-inference';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_EMAIL = 'user@example.com';

function mockSelectRows(rows: unknown[]) {
  (db.select as jest.Mock).mockReturnValue({
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        limit: jest.fn().mockResolvedValue(rows),
      }),
    }),
  });
}

describe('run', () => {
  let exitSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  test('missing input returns exit code 1 without auth, db, fetch, or process.exit', async () => {
    await expect(run('')).resolves.toEqual({ exitCode: 1 });

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('is required'));
    expect(getAuthToken).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('UUID auth failure returns exit code 1 without fetch or process.exit', async () => {
    (getAuthToken as jest.Mock).mockRejectedValueOnce(new Error('auth unavailable'));

    await expect(run(ORG_ID)).resolves.toEqual({ exitCode: 1 });

    expect(errorSpy).toHaveBeenCalledWith(
      '\n❌ Error:',
      expect.stringContaining('auth unavailable')
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('missing user for email returns exit code 1 without token generation or fetch', async () => {
    mockSelectRows([]);

    await expect(run(USER_EMAIL)).resolves.toEqual({ exitCode: 1 });

    expect(errorSpy).toHaveBeenCalledWith('\n❌ Error:', expect.stringContaining('not found'));
    expect(generateApiToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('non-OK inference response returns exit code 1 without process.exit', async () => {
    (getAuthToken as jest.Mock).mockResolvedValueOnce('token-123');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'bad key' } }), {
        status: 401,
        statusText: 'Unauthorized',
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(run(ORG_ID)).resolves.toEqual({ exitCode: 1 });

    expect(errorSpy).toHaveBeenCalledWith(
      '\n❌ Error:',
      expect.stringContaining('API request failed: bad key')
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('non-OK non-JSON inference response preserves raw error text', async () => {
    (getAuthToken as jest.Mock).mockResolvedValueOnce('token-123');
    fetchMock.mockResolvedValueOnce(
      new Response('upstream gateway unavailable', {
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'Content-Type': 'text/plain' },
      })
    );

    await expect(run(ORG_ID)).resolves.toEqual({ exitCode: 1 });

    expect(errorSpy).toHaveBeenCalledWith(
      '\n❌ Error:',
      expect.stringContaining('API request failed: upstream gateway unavailable')
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('successful inference resolves to undefined without process.exit', async () => {
    (getAuthToken as jest.Mock).mockResolvedValueOnce('token-123');
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: jest.fn().mockResolvedValue({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'anthropic/claude-sonnet-4.5',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Ahoy!' },
            finish_reason: 'stop',
          },
        ],
      }),
    });

    await expect(run(ORG_ID)).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
