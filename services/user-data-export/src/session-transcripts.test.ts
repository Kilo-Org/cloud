import { SESSION_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { safeError } from './observability';
import {
  createSessionIngestTranscriptReader,
  SessionTranscriptNotFoundError,
  SessionTranscriptReadError,
  SessionTranscriptUnavailableError,
  USER_DATA_EXPORT_SESSION_EXPORT_PATH,
} from './session-transcripts';

const BROKER_KEY = 'synthetic-user-data-export-test-broker-key';
const SESSION_ID = 'ses_12345678901234567890123456';
const USER_ID = 'synthetic-user-canary';

function stsBinding() {
  const mintTokens = vi.fn(async (request: { tokens: { audience: string; scope: string }[] }) => ({
    status: 'ok' as const,
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: 'synthetic-session-export-token',
      jti: 'synthetic-jti',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  }));
  return {
    mintTokens,
    async getBundle(): Promise<never> {
      throw new Error('unused');
    },
  };
}

describe('session-ingest transcript reader', () => {
  it('sends a dedicated scoped token plus owner and tenant to the internal route', async () => {
    const sts = stsBinding();
    const fetch = vi.fn(async () => new Response('synthetic transcript canary'));
    const reader = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      STS: sts,
      SESSION_INGEST: { fetch },
    } as never);

    await expect(
      reader({ sessionId: SESSION_ID, kiloUserId: USER_ID, organizationId: 'synthetic-org' })
    ).resolves.toBe('synthetic transcript canary');

    expect(sts.mintTokens).toHaveBeenCalledWith(
      {
        tokens: [
          {
            audience: 'session-ingest',
            scope: 'session-ingest:session-export.read',
          },
        ],
      },
      expect.any(String)
    );
    expect(fetch).toHaveBeenCalledWith(
      `${SESSION_INGEST_PRODUCTION_ORIGIN}${USER_DATA_EXPORT_SESSION_EXPORT_PATH.replace(':sessionId', SESSION_ID)}`,
      {
        method: 'GET',
        headers: {
          authorization: 'Bearer synthetic-session-export-token',
          'x-kilo-user-id': USER_ID,
          'x-kilo-organization-id': 'synthetic-org',
        },
        redirect: 'manual',
      }
    );
  });

  it('omits the tenant header for a personal export', async () => {
    const fetch = vi.fn(async () => new Response('synthetic personal transcript'));
    const reader = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      STS: stsBinding(),
      SESSION_INGEST: { fetch },
    } as never);

    await expect(reader({ sessionId: SESSION_ID, kiloUserId: USER_ID })).resolves.toBe(
      'synthetic personal transcript'
    );

    const headers = (fetch.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers['x-kilo-organization-id']).toBeUndefined();
  });

  it('fails closed without a binding or mintable token, with a fixed error name', async () => {
    const reader = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      SESSION_INGEST: { fetch: vi.fn() },
    } as never);
    await expect(reader({ sessionId: SESSION_ID, kiloUserId: USER_ID })).rejects.toBeInstanceOf(
      SessionTranscriptUnavailableError
    );

    const unavailable = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      STS: { mintTokens: vi.fn(async () => ({ status: 'denied' })), getBundle: vi.fn() },
      SESSION_INGEST: { fetch: vi.fn() },
    } as never);
    const error = await unavailable({
      sessionId: SESSION_ID,
      kiloUserId: USER_ID,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SessionTranscriptUnavailableError);
    expect(safeError(error)).toEqual({ errorName: 'SessionTranscriptUnavailableError' });
    expect(JSON.stringify(error)).not.toContain(SESSION_ID);
    expect(JSON.stringify(error)).not.toContain(USER_ID);
  });

  it('reports binding readiness so the export can mark the source unavailable before its header', () => {
    const missing = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      SESSION_INGEST: { fetch: vi.fn() },
    } as never);
    expect(missing.isAvailable?.()).toBe(false);

    const present = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      STS: stsBinding(),
      SESSION_INGEST: { fetch: vi.fn() },
    } as never);
    expect(present.isAvailable?.()).toBe(true);
  });

  it('distinguishes a deleted live session from a transcript read failure', async () => {
    const reader = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      STS: stsBinding(),
      SESSION_INGEST: { fetch: vi.fn(async () => new Response('missing', { status: 404 })) },
    } as never);

    const caught = await reader({
      sessionId: SESSION_ID,
      kiloUserId: USER_ID,
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(SessionTranscriptNotFoundError);
    expect(safeError(caught)).toEqual({ errorName: 'SessionTranscriptNotFoundError' });
    expect(JSON.stringify(caught)).not.toContain(SESSION_ID);
    expect(JSON.stringify(caught)).not.toContain(USER_ID);
  });

  it('turns a failed transcript read into a fixed-name error without identifiers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const reader = createSessionIngestTranscriptReader({
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      STS: stsBinding(),
      SESSION_INGEST: { fetch: vi.fn(async () => new Response('failed', { status: 500 })) },
    } as never);

    const caught = await reader({
      sessionId: SESSION_ID,
      kiloUserId: USER_ID,
      organizationId: 'synthetic-org',
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(SessionTranscriptReadError);
    expect((caught as Error).message).not.toContain(SESSION_ID);
    expect((caught as Error).message).not.toContain(USER_ID);
    expect((caught as Error).message).not.toContain('synthetic-org');
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
