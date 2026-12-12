import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeJwt } from 'jose';

const readSecret = vi.hoisted(() => vi.fn(async () => 'test-nextauth-secret'));
vi.mock('./secrets.js', () => ({ readCloudAgentNextSecret: readSecret }));

const { readSessionIngestExport, readSessionIngestMessagesPage } =
  await import('./session-ingest-read.js');
const { SESSION_INGEST_AUDIENCE } =
  await import('@kilocode/worker-utils/internal-service-token-audiences');

const env = { KILO_SESSION_INGEST_URL: 'https://ingest.test' } as never;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Session Ingest read adapter', () => {
  it('mints a short-lived internal-service assertion for the exact owner', async () => {
    const fetchMock = vi.fn(async () => Response.json({ info: {}, messages: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await readSessionIngestExport(env, undefined, {
      kiloUserId: 'user-1',
      organizationId: null,
      kiloSessionId: 'ses_12345678901234567890123456',
    });

    expect(result.kind).toBe('ok');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ingest.test/api/session/ses_12345678901234567890123456/export');
    const token = String((init.headers as Record<string, string>).authorization).replace(
      /^Bearer /,
      ''
    );
    const claims = decodeJwt(token);
    expect(claims.aud).toBe(SESSION_INGEST_AUDIENCE);
    expect(claims.kiloUserId).toBe('user-1');
    expect(claims.version).toEqual(expect.any(Number));
    expect(Number(claims.exp) - Number(claims.iat)).toBeLessThanOrEqual(3600);
  });

  it('refuses a cleartext non-loopback origin before sending the assertion', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      readSessionIngestExport(
        { KILO_SESSION_INGEST_URL: 'http://ingest.example.test' } as never,
        undefined,
        {
          kiloUserId: 'user-1',
          organizationId: null,
          kiloSessionId: 'ses_12345678901234567890123456',
        }
      )
    ).resolves.toEqual({ kind: 'unavailable', code: 'fetch_failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a Docker-alias spoof whose hostname is not loopback', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      readSessionIngestExport(
        { KILO_SESSION_INGEST_URL: 'http://host.docker.internal.example.test' } as never,
        undefined,
        {
          kiloUserId: 'user-1',
          organizationId: null,
          kiloSessionId: 'ses_12345678901234567890123456',
        }
      )
    ).resolves.toEqual({ kind: 'unavailable', code: 'fetch_failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes the inclusive clone cut and the organization claim', async () => {
    const fetchMock = vi.fn(async () => Response.json({ info: {}, messages: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await readSessionIngestExport(env, undefined, {
      kiloUserId: 'user-1',
      organizationId: '11111111-1111-4111-8111-111111111111',
      kiloSessionId: 'ses_12345678901234567890123456',
      upToMessageId: 'msg_cut',
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'https://ingest.test/api/session/ses_12345678901234567890123456/export?upToMessageId=msg_cut'
    );
    const token = String((init.headers as Record<string, string>).authorization).replace(
      /^Bearer /,
      ''
    );
    expect(decodeJwt(token).organizationId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('separates a missing session, a denied read and an outage', async () => {
    const answers = [
      new Response(null, { status: 404 }),
      new Response(null, { status: 403 }),
      new Response(null, { status: 503 }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answers.shift() ?? new Response(null, { status: 500 }))
    );
    const params = {
      kiloUserId: 'user-1',
      organizationId: null,
      kiloSessionId: 'ses_12345678901234567890123456',
    };
    await expect(readSessionIngestExport(env, undefined, params)).resolves.toEqual({
      kind: 'missing',
    });
    await expect(readSessionIngestExport(env, undefined, params)).resolves.toMatchObject({
      kind: 'denied',
    });
    await expect(readSessionIngestExport(env, undefined, params)).resolves.toMatchObject({
      kind: 'unavailable',
    });
  });

  it('carries the clone cut refusal from the export 404 body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ success: false, error: 'clone_cut_not_found' }, { status: 404 })
      )
    );
    await expect(
      readSessionIngestExport(env, undefined, {
        kiloUserId: 'user-1',
        organizationId: null,
        kiloSessionId: 'ses_12345678901234567890123456',
        upToMessageId: 'msg_missing',
      })
    ).resolves.toEqual({ kind: 'cut_not_found' });
  });

  it('converts the container-facing Docker alias to a loopback origin for its own requests', async () => {
    const fetchMock = vi.fn(async () => Response.json({ info: {}, messages: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await readSessionIngestExport(
      { KILO_SESSION_INGEST_URL: 'http://host.docker.internal:11921' } as never,
      undefined,
      {
        kiloUserId: 'user-1',
        organizationId: null,
        kiloSessionId: 'ses_12345678901234567890123456',
      }
    );
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe('http://127.0.0.1:11921/api/session/ses_12345678901234567890123456/export');
  });

  it('reads one bounded legacy messages page', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          success: true,
          kiloSessionId: 'ses_12345678901234567890123456',
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        })
      )
    );
    await expect(
      readSessionIngestMessagesPage(env, undefined, {
        kiloUserId: 'user-1',
        organizationId: null,
        kiloSessionId: 'ses_12345678901234567890123456',
        limit: 50,
        before: 'cursor-1',
      })
    ).resolves.toMatchObject({
      kind: 'ok',
      page: { kiloSessionId: 'ses_12345678901234567890123456' },
    });
    const [url] = (vi.mocked(fetch).mock.calls[0] ?? []) as unknown as [string];
    expect(url).toContain('/messages?limit=50&before=cursor-1');
  });
});
