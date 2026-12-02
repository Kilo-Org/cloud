import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
} from '@kilocode/sts-contracts';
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
  const mintTokens = vi.fn(async () => ({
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
      STS: { mintTokens },
      SESSION_INGEST_WORKER_URL: SESSION_INGEST_PRODUCTION_ORIGIN,
      SECURITY_ANALYSIS_RESULT_READ_AUTH: 'sts',
    },
    mintTokens,
    fetchStub,
    readLegacy: vi.fn(async () => 'Historical result'),
  };
}

afterEach(() => vi.unstubAllGlobals());

it('keeps a command-derived restart on the historical path without minting STS', async () => {
  const { env, readLegacy, fetchStub, mintTokens } = fixture(
    Response.json({ text: 'Scoped result' })
  );
  await expect(
    fetchAnalysisResult(env, { ...target, claim: `manual-restart:${target.claim}` }, readLegacy)
  ).resolves.toBe('Historical result');
  expect(mintTokens).not.toHaveBeenCalled();
  expect(fetchStub).not.toHaveBeenCalled();
});

it('reads just the scoped result using the private proof at the registered receiver', async () => {
  const { env, readLegacy, fetchStub, mintTokens } = fixture(
    Response.json({ text: 'Scoped result' })
  );
  await expect(fetchAnalysisResult(env, target, readLegacy)).resolves.toBe('Scoped result');
  expect(mintTokens).toHaveBeenCalledWith({ tokens: [scope] });
  expect(fetchStub).toHaveBeenCalledWith(
    `${SESSION_INGEST_PRODUCTION_ORIGIN}/internal/security-analysis/result`,
    expect.objectContaining({ body: JSON.stringify(target), redirect: 'error' })
  );
  expect(readLegacy).not.toHaveBeenCalled();
});

it('does not fall back when the scoped receiver rejects a private attempt', async () => {
  const { env, readLegacy } = fixture(new Response(null, { status: 403 }));
  await expect(fetchAnalysisResult(env, target, readLegacy)).rejects.toThrow('403');
  expect(readLegacy).not.toHaveBeenCalled();
});

it('reports the deterministic result bound without falling back', async () => {
  const { env, readLegacy } = fixture(new Response(null, { status: 413 }));
  await expect(fetchAnalysisResult(env, target, readLegacy)).resolves.toEqual({
    kind: 'too_large',
  });
  expect(readLegacy).not.toHaveBeenCalled();
});
