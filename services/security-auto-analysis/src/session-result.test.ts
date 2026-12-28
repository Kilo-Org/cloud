import {
  SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES,
  SECURITY_ANALYSIS_RESULT_PATH,
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
} from '@kilocode/sts-contracts';
import type { MintResult } from '@kilocode/sts-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchAnalysisResult } from './session-result.js';

const target = {
  findingId: crypto.randomUUID(),
  cloudAgentSessionId: 'agent_fixture',
  kiloSessionId: 'ses_12345678901234567890123456',
  claim: crypto.randomUUID(),
};
const scope = STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ;

function fixture(response: Response) {
  const mintTokens = vi.fn(async (): Promise<MintResult> => ({
    status: 'ok' as const,
    tokens: [
      {
        ...scope,
        status: 'issued' as const,
        token: 'fixture-service-token',
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  }));
  const fetchStub = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal('fetch', fetchStub);
  return {
    env: {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
      STS: { mintTokens },
      SESSION_INGEST_WORKER_URL: SESSION_INGEST_PRODUCTION_ORIGIN,
    },
    mintTokens,
    fetchStub,
    readLegacy: vi.fn(async () => 'Historical result'),
  };
}

afterEach(() => vi.unstubAllGlobals());

it('pins the shared security analysis result endpoint path', () => {
  expect(SECURITY_ANALYSIS_RESULT_PATH).toBe('/internal/security-analysis/result');
});

it('keeps an existing private claim on its selected legacy reader after activation', async () => {
  const { env, readLegacy, fetchStub, mintTokens } = fixture(
    Response.json({ text: 'Scoped result' })
  );
  await expect(fetchAnalysisResult(env, target, false, readLegacy)).resolves.toBe(
    'Historical result'
  );
  expect(mintTokens).not.toHaveBeenCalled();
  expect(fetchStub).not.toHaveBeenCalled();
});

it('keeps a command-derived restart on the historical path without minting STS', async () => {
  const { env, readLegacy, fetchStub, mintTokens } = fixture(
    Response.json({ text: 'Scoped result' })
  );
  await expect(
    fetchAnalysisResult(
      env,
      { ...target, claim: `manual-restart:${target.claim}` },
      false,
      readLegacy
    )
  ).resolves.toBe('Historical result');
  expect(mintTokens).not.toHaveBeenCalled();
  expect(fetchStub).not.toHaveBeenCalled();
});

it('refuses a command-derived restart marked for scoped reads without falling back', async () => {
  const { env, readLegacy, fetchStub, mintTokens } = fixture(
    Response.json({ text: 'Scoped result' })
  );
  await expect(
    fetchAnalysisResult(
      env,
      { ...target, claim: `manual-restart:${target.claim}` },
      true,
      readLegacy
    )
  ).resolves.toEqual({ kind: 'refused' });
  expect(readLegacy).not.toHaveBeenCalled();
  expect(mintTokens).not.toHaveBeenCalled();
  expect(fetchStub).not.toHaveBeenCalled();
});

it('reads just the scoped result using the private proof at the registered receiver', async () => {
  const { env, readLegacy, fetchStub, mintTokens } = fixture(
    Response.json({ text: 'Scoped result' })
  );
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).resolves.toBe('Scoped result');
  expect(mintTokens).toHaveBeenCalledWith({ tokens: [scope] }, expect.any(String));
  expect(fetchStub).toHaveBeenCalledWith(
    `${SESSION_INGEST_PRODUCTION_ORIGIN}${SECURITY_ANALYSIS_RESULT_PATH}`,
    expect.objectContaining({ body: JSON.stringify(target), redirect: 'manual' })
  );
  expect(readLegacy).not.toHaveBeenCalled();
});

it('fails a scoped read on a redirect without requesting its target', async () => {
  const { env, readLegacy, fetchStub } = fixture(
    new Response(null, {
      status: 307,
      headers: { Location: 'https://elsewhere.test/security-result' },
    })
  );
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).rejects.toMatchObject({
    name: 'SessionIngestHttpError',
    httpStatus: 307,
    message: 'Session ingest result read failed with 307',
  });
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(fetchStub).toHaveBeenCalledWith(
    `${SESSION_INGEST_PRODUCTION_ORIGIN}${SECURITY_ANALYSIS_RESULT_PATH}`,
    expect.objectContaining({ redirect: 'manual' })
  );
  expect(readLegacy).not.toHaveBeenCalled();
});

it.each([401, 403, 404])('ends a scoped read after a receiver refusal (%s)', async status => {
  const { env, readLegacy } = fixture(new Response(null, { status }));
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).resolves.toEqual({
    kind: 'refused',
  });
  expect(readLegacy).not.toHaveBeenCalled();
});

it('ends a scoped read after a broker denial without calling the receiver', async () => {
  const { env, readLegacy, mintTokens, fetchStub } = fixture(
    Response.json({ text: 'Scoped result' })
  );
  mintTokens.mockResolvedValue({
    status: 'ok',
    tokens: [{ ...scope, status: 'denied', reason: 'scope_not_allowed' }],
  });
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).resolves.toEqual({
    kind: 'refused',
  });
  expect(fetchStub).not.toHaveBeenCalled();
  expect(readLegacy).not.toHaveBeenCalled();
});

it('leaves temporary receiver failures retryable without changing credential family', async () => {
  const { env, readLegacy } = fixture(new Response(null, { status: 503 }));
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).rejects.toMatchObject({
    name: 'SessionIngestHttpError',
    httpStatus: 503,
  });
  expect(readLegacy).not.toHaveBeenCalled();
});

it('rejects a malformed scoped result response as retryable upstream validation', async () => {
  const { env, readLegacy } = fixture(Response.json({ text: 123 }));
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).rejects.toMatchObject({
    name: 'UpstreamResponseValidationError',
    retryable: true,
  });
  expect(readLegacy).not.toHaveBeenCalled();
});

it('rejects a scoped result above the shared text bound as retryable validation', async () => {
  const { env, readLegacy } = fixture(
    Response.json({ text: 'a'.repeat(SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES + 1) })
  );
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).rejects.toMatchObject({
    name: 'UpstreamResponseValidationError',
    retryable: true,
  });
  expect(readLegacy).not.toHaveBeenCalled();
});

it('reports the deterministic result bound without falling back', async () => {
  const { env, readLegacy } = fixture(new Response(null, { status: 413 }));
  await expect(fetchAnalysisResult(env, target, true, readLegacy)).resolves.toEqual({
    kind: 'too_large',
  });
  expect(readLegacy).not.toHaveBeenCalled();
});
