import {
  STS_ISSUERS,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
} from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import {
  encodeSessionTranscriptClaims,
  SESSION_TRANSCRIPT_CLAIMS_HEADER,
  SESSION_TRANSCRIPT_TOKEN_AUDIENCE,
  SESSION_TRANSCRIPT_TOKEN_ISSUER,
  SESSION_TRANSCRIPT_TOKEN_SCHEME,
  type SessionTranscriptClaims,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { stsBinding } from '../test/sts-fixture';
import { authorizeTranscript, type AuthEnv } from './auth';

const NEXTAUTH_SECRET = 'synthetic-nextauth-secret-0123456789abcdef';
const SESSION_ID = 'ses_transcript123';
const OTHER_SESSION_ID = 'ses_transcript999';
const USER = 'oauth/transcript-owner';
const ORGANIZATION = '00000000-0000-4000-8000-000000000001';
// Nothing listens on port 1, so any database access fails like an outage.
const UNREACHABLE_DATABASE = 'postgresql://synthetic:synthetic@127.0.0.1:1/none';

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${STS_ISSUERS.production}/.well-known/jwks.json`) {
        return Response.json(signer.jwks);
      }
      return new Response('unexpected', { status: 599 });
    })
  );
});

function env(): AuthEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: NEXTAUTH_SECRET }),
    HYPERDRIVE: { connectionString: UNREACHABLE_DATABASE } as Hyperdrive,
    ENVIRONMENT: 'production',
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: 'https://session-sync.test',
  };
}

function claims(overrides: Partial<SessionTranscriptClaims> = {}): SessionTranscriptClaims {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: USER,
    sessionID: SESSION_ID,
    organizationID: ORGANIZATION,
    env: 'production',
    iat: now,
    exp: now + 60,
    ...overrides,
  };
}

async function stsRequest(
  payload: SessionTranscriptClaims,
  options: { workload?: string; scope?: string; sessionID?: string } = {}
): Promise<Request> {
  const token = await signToken(
    signer,
    serviceClaims({
      issuer: STS_ISSUERS.production,
      workload: options.workload ?? 'session-ingest',
      audience: STS_SESSION_SYNC_TRANSCRIPT_READ.audience,
      scope: options.scope ?? STS_SESSION_SYNC_TRANSCRIPT_READ.scope,
    })
  );
  return new Request(`https://session-sync.test/v1/sessions/${options.sessionID ?? SESSION_ID}`, {
    headers: {
      authorization: `Bearer ${token}`,
      [SESSION_TRANSCRIPT_CLAIMS_HEADER]: encodeSessionTranscriptClaims(payload),
    },
  });
}

async function validStsToken(): Promise<string> {
  return signToken(
    signer,
    serviceClaims({
      issuer: STS_ISSUERS.production,
      workload: 'session-ingest',
      audience: STS_SESSION_SYNC_TRANSCRIPT_READ.audience,
      scope: STS_SESSION_SYNC_TRANSCRIPT_READ.scope,
    })
  );
}
function rawTranscriptRequest(headers: Record<string, string>): Request {
  return new Request(`https://session-sync.test/v1/sessions/${SESSION_ID}`, { headers });
}

async function legacyRequest(payload: SessionTranscriptClaims): Promise<Request> {
  const { sub, iat, exp, ...rest } = payload;
  const token = await new SignJWT(rest)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(SESSION_TRANSCRIPT_TOKEN_ISSUER)
    .setAudience(SESSION_TRANSCRIPT_TOKEN_AUDIENCE)
    .setSubject(sub)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(new TextEncoder().encode(NEXTAUTH_SECRET));
  return new Request(`https://session-sync.test/v1/sessions/${SESSION_ID}`, {
    headers: { authorization: `${SESSION_TRANSCRIPT_TOKEN_SCHEME} ${token}` },
  });
}

describe('authorizeTranscript', () => {
  it.each(['session-ingest', 'web'])(
    'admits %s with claims matching the path session and organization',
    async workload => {
      const principal = await authorizeTranscript(await stsRequest(claims(), { workload }), env());
      expect(principal).toEqual({
        userID: USER,
        tenant: { type: 'organization', id: ORGANIZATION },
      });
    }
  );

  it('refuses STS claims for another session', async () => {
    const result = await authorizeTranscript(
      await stsRequest(claims({ sessionID: OTHER_SESSION_ID })),
      env()
    );
    expect(result).toBeInstanceOf(Response);
    if (result instanceof Response) expect(result.status).toBe(401);
  });

  it('refuses STS claims with a malformed organization id', async () => {
    const result = await authorizeTranscript(
      await stsRequest(claims({ organizationID: 'not-a-uuid' })),
      env()
    );
    expect(result).toBeInstanceOf(Response);
    if (result instanceof Response) expect(result.status).toBe(401);
  });

  it('refuses expired STS claims', async () => {
    const now = Math.floor(Date.now() / 1000);
    const result = await authorizeTranscript(
      await stsRequest(claims({ iat: now - 120, exp: now - 61 })),
      env()
    );
    expect(result).toBeInstanceOf(Response);
    if (result instanceof Response) expect(result.status).toBe(401);
  });

  it('refuses STS claims issued in the future or living past the TTL', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const payload of [
      claims({ iat: now + 600, exp: now + 660 }),
      claims({ iat: now, exp: now + 120 }),
      claims({ env: 'development' }),
    ]) {
      const result = await authorizeTranscript(await stsRequest(payload), env());
      expect(result).toBeInstanceOf(Response);
      if (result instanceof Response) expect(result.status).toBe(401);
    }
  });

  it('refuses an STS token with the wrong scope or workload', async () => {
    for (const request of [
      await stsRequest(claims(), { scope: STS_SESSION_SYNC_INTERNAL_CALL.scope }),
      await stsRequest(claims(), { workload: 'cloud-agent-next' }),
    ]) {
      const result = await authorizeTranscript(request, env());
      expect(result).toBeInstanceOf(Response);
      if (result instanceof Response) expect([401, 403]).toContain(result.status);
    }
  });

  it('still admits the legacy SessionTranscript credential', async () => {
    const principal = await authorizeTranscript(await legacyRequest(claims()), env());
    expect(principal).toEqual({
      userID: USER,
      tenant: { type: 'organization', id: ORGANIZATION },
    });
  });

  it('refuses claims whose session id is a lone surrogate instead of throwing', async () => {
    const result = await authorizeTranscript(
      await stsRequest(claims({ sessionID: 'ses_\ud800x' })),
      env()
    );
    expect(result).toBeInstanceOf(Response);
    if (result instanceof Response) expect(result.status).toBe(401);
  });

  it('refuses a claims header without a valid STS bearer instead of falling through', async () => {
    const claimsHeader = encodeSessionTranscriptClaims(claims());
    const headerCases: Record<string, string>[] = [
      { [SESSION_TRANSCRIPT_CLAIMS_HEADER]: claimsHeader },
      { authorization: 'Basic dXNlcjpwYXNz', [SESSION_TRANSCRIPT_CLAIMS_HEADER]: claimsHeader },
      {
        authorization: 'Bearer not-a-valid-sts-token',
        [SESSION_TRANSCRIPT_CLAIMS_HEADER]: claimsHeader,
      },
    ];
    for (const headers of headerCases) {
      const result = await authorizeTranscript(rawTranscriptRequest(headers), env());
      expect(result).toBeInstanceOf(Response);
      if (result instanceof Response) expect(result.status).toBe(401);
    }
  });

  it('refuses a valid STS bearer with a malformed claims header', async () => {
    const token = await validStsToken();
    const b64 = (text: string) =>
      btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    for (const header of [
      'not-base64url!!',
      b64('not json'),
      b64('{}'),
      b64(JSON.stringify({ sub: USER })),
    ]) {
      const result = await authorizeTranscript(
        rawTranscriptRequest({
          authorization: `Bearer ${token}`,
          [SESSION_TRANSCRIPT_CLAIMS_HEADER]: header,
        }),
        env()
      );
      expect(result).toBeInstanceOf(Response);
      if (result instanceof Response) expect(result.status).toBe(401);
    }
  });

  it('leaves a Bearer without the claims header to the human credential checks', async () => {
    const request = new Request(`https://session-sync.test/v1/sessions/${SESSION_ID}`, {
      headers: { authorization: 'Bearer human-token' },
    });
    expect(await authorizeTranscript(request, env())).toBeUndefined();
  });
});
