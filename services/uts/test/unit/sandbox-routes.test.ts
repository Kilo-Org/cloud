import { randomUUID } from 'node:crypto';
import {
  SANDBOX_GRANT_DENIALS,
  SANDBOX_TOKEN_DENIALS,
  UTS_ENDPOINTS,
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_MINT_SCOPE,
  UTS_SANDBOX_TOKEN_PATH,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import { SignableClaimsSchema } from '../../src/keys/claims';
import type { FeedPublish } from '../../src/revocation/publish';
import { handleSandboxRequest, type SandboxRouteDeps } from '../../src/sandbox/routes';
import type {
  SandboxGrantInput,
  SandboxGrantResult,
  SandboxGrantStore,
  SandboxTokenInput,
  SandboxTokenResult,
} from '../../src/sandbox/store';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';

/**
 * The sandbox grant routes (src/sandbox/routes.ts) over a stub caller, store and signer: the
 * switch, the caller admission, the request refusals, and the claims of a minted broker token.
 */

const ISSUER = UTS_ENDPOINTS.development.issuer;
const ACCOUNT = 'user-1';
const GRANT = '0198a3f2-0000-7000-8000-000000000001';
const ORG = '0198a3f2-0000-7000-8000-000000000002';
const NOW = 1_800_000_000;
const PERSONAL = 'kilo-api:profile.read';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:3000'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const caller: ServiceTokenVerifier = async (authorization, scope) => {
  if (authorization === null) return { status: 'missing' };
  const [workload, granted] = authorization.replace(/^Bearer /, '').split(' ');
  if (granted === undefined) return { status: 'invalid' };
  if (granted !== scope) return { status: 'insufficient_scope' };
  return { status: 'verified', workload };
};

function body(value: unknown): RequestInit {
  return { method: 'POST', body: JSON.stringify(value) };
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`${ISSUER}${path}`, init);
}

type Stub = {
  issue?: SandboxGrantResult | Error;
  mint?: SandboxTokenResult | Error;
  signed?: 'signed' | 'unavailable' | 'misconfigured' | 'already_expired';
  /** Epoch milliseconds. */
  now?: () => number;
  callers?: ServiceTokenVerifier;
  publish?: FeedPublish;
  end?: SandboxGrantStore['end'];
};

function deps(stub: Stub = {}) {
  const issues: SandboxGrantInput[] = [];
  const mints: SandboxTokenInput[] = [];
  const claims: unknown[] = [];
  const value: SandboxRouteDeps = {
    config,
    callers: stub.callers ?? caller,
    sign: async (_grantId, signed) => {
      claims.push(...signed.map(item => SignableClaimsSchema.parse(item)));
      const status = stub.signed ?? 'signed';
      if (status === 'already_expired') return { status: 'misconfigured', reason: status };
      return status === 'signed' ? { status, tokens: ['signed-token'] } : { status };
    },
    grants: async work =>
      await work({
        async issue(input) {
          issues.push(input);
          if (stub.issue instanceof Error) throw stub.issue;
          return stub.issue ?? { outcome: 'issued', grantId: GRANT, expiresAt: NOW + 3600 };
        },
        async mint(input) {
          mints.push(input);
          if (stub.mint instanceof Error) throw stub.mint;
          return (
            stub.mint ?? {
              outcome: 'issued',
              tokenId: '0198a3f2-0000-7000-8000-000000000003',
              accountId: ACCOUNT,
              orgId: null,
              grantId: GRANT,
              issuedAt: NOW,
              expiresAt: NOW + 300,
            }
          );
        },
        end: stub.end ?? (async () => null),
      }),
    publish: stub.publish ?? (async () => 'published'),
    now: stub.now ?? (() => NOW * 1000),
  };
  return { value, issues, mints, claims };
}

const issueBody = {
  sub: ACCOUNT,
  session_id: 'sess-1:0',
  authorization_id: 'auth-1',
  allocation_id: 'alloc-1',
  scopes: [PERSONAL, 'kilo-api:auto-routing.read'],
  ttl: 3600,
};

describe('the sandbox grant routes', () => {
  it('leaves another path alone', async () => {
    expect(
      await handleSandboxRequest(request('/elsewhere'), '/elsewhere', deps().value)
    ).toBeNull();
  });

  it('refuse a method other than POST', async () => {
    const { value } = deps();
    for (const path of [UTS_SANDBOX_GRANT_PATH, UTS_SANDBOX_TOKEN_PATH]) {
      const response = await handleSandboxRequest(request(path), path, value);
      expect(response?.status).toBe(405);
    }
  });

  it('refuse a missing token, another scope, and another workload', async () => {
    const { value } = deps();
    const missing = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, body(issueBody)),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(missing?.status).toBe(401);

    const anotherScope = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, {
        ...body(issueBody),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` },
      }),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(anotherScope?.status).toBe(403);
    expect(anotherScope?.headers.get('WWW-Authenticate')).toContain('insufficient_scope');

    const anotherWorkload = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, {
        ...body(issueBody),
        headers: { Authorization: `Bearer web ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
      }),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(anotherWorkload?.status).toBe(403);
    expect(anotherWorkload?.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="uts", error="insufficient_scope"'
    );
  });

  it('issue one grant with a canonical scope set, and answer an existing one the same', async () => {
    const { value, issues } = deps();
    const headers = { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` };
    const response = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, { ...body(issueBody), headers }),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ grant_id: GRANT, expires_at: NOW + 3600 });
    expect(issues).toEqual([
      {
        accountId: ACCOUNT,
        orgId: null,
        sessionId: 'sess-1:0',
        authorizationId: 'auth-1',
        allocationId: 'alloc-1',
        scopes: ['kilo-api:auto-routing.read', PERSONAL],
        ttlSeconds: 3600,
        requestedAt: new Date(NOW * 1000 - 10_000),
      },
    ]);

    const existing = deps({ issue: { outcome: 'existing', grantId: GRANT, expiresAt: NOW + 60 } });
    const again = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, { ...body(issueBody), headers }),
      UTS_SANDBOX_GRANT_PATH,
      existing.value
    );
    expect(again?.status).toBe(200);
    expect(await again?.json()).toEqual({ grant_id: GRANT, expires_at: NOW + 60 });
  });

  it('records when the issue request arrived, before verifying the caller', async () => {
    let clock = NOW * 1000;
    const { value, issues } = deps({
      now: () => clock,
      callers: async (authorization, scope) => {
        clock += 5_000;
        return await caller(authorization, scope);
      },
    });
    const response = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, {
        ...body(issueBody),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
      }),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(response?.status).toBe(200);
    expect(issues.map(issue => issue.requestedAt)).toEqual([new Date(NOW * 1000 - 10_000)]);
  });

  it('pass the organization the body names', async () => {
    const { value, issues } = deps();
    const response = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, {
        ...body({ ...issueBody, org: ORG }),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
      }),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(response?.status).toBe(200);
    expect(issues[0].orgId).toBe(ORG);
  });

  it('refuse a malformed body and answer every store denial with a reason of the closed list', async () => {
    const { value } = deps();
    const malformed = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, {
        ...body({ sub: ACCOUNT }),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
      }),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(malformed?.status).toBe(400);

    const { value: bareValue, issues: bareIssues } = deps();
    for (const session_id of ['sess-1', 'sess-1:', 'sess-1:01']) {
      const bare = await handleSandboxRequest(
        request(UTS_SANDBOX_GRANT_PATH, {
          ...body({ ...issueBody, session_id }),
          headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
        }),
        UTS_SANDBOX_GRANT_PATH,
        bareValue
      );
      expect(bare?.status).toBe(400);
    }
    expect(bareIssues).toEqual([]);

    for (const outcome of SANDBOX_GRANT_DENIALS) {
      const denied = deps({ issue: { outcome } });
      const response = await handleSandboxRequest(
        request(UTS_SANDBOX_GRANT_PATH, {
          ...body(issueBody),
          headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
        }),
        UTS_SANDBOX_GRANT_PATH,
        denied.value
      );
      expect(response?.status).toBe(403);
      expect(await response?.json()).toEqual({
        error: 'access_denied',
        error_description: outcome,
      });
      expect(SANDBOX_GRANT_DENIALS).toContain(outcome);
    }
  });

  it('answer 503 while the identity store is not bound', async () => {
    const { value } = deps();
    const routes = [
      { path: UTS_SANDBOX_GRANT_PATH, scope: UTS_SANDBOX_GRANT_ISSUE_SCOPE, body: issueBody },
      {
        path: UTS_SANDBOX_TOKEN_PATH,
        scope: UTS_SANDBOX_TOKEN_MINT_SCOPE,
        body: { grant_id: GRANT, scope: PERSONAL },
      },
    ];
    for (const route of routes) {
      const response = await handleSandboxRequest(
        request(route.path, {
          ...body(route.body),
          headers: { Authorization: `Bearer cloud-agent-next ${route.scope}` },
        }),
        route.path,
        { ...value, grants: null }
      );
      expect(response?.status).toBe(503);
    }
  });

  it('mint one token for the grant scope, with the grant and workload claims', async () => {
    const { value, mints, claims } = deps();
    const response = await handleSandboxRequest(
      request(UTS_SANDBOX_TOKEN_PATH, {
        ...body({ grant_id: GRANT, scope: PERSONAL }),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` },
      }),
      UTS_SANDBOX_TOKEN_PATH,
      value
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      access_token: 'signed-token',
      token_type: 'Bearer',
      expires_in: 300,
      audience: 'kilo-api',
      scope: PERSONAL,
    });
    expect(mints).toEqual([{ grantId: GRANT, scope: PERSONAL }]);
    const parsed = UtsAccessTokenClaimsSchema.parse(claims[0]);
    expect(parsed).toMatchObject({
      iss: ISSUER,
      aud: 'kilo-api',
      sub: ACCOUNT,
      client_id: 'cloud-agent-next',
      iat: NOW,
      exp: NOW + 300,
      scope: PERSONAL,
      sid: GRANT,
      act: { sub: 'cloud-agent-next' },
      req: 'cloud-agent-next',
      env: 'development',
    });
    expect(parsed.org).toBeUndefined();
  });

  it('signs the canonical grant id and absolute times returned by the store', async () => {
    const canonical = 'a198a3f2-0000-7000-8000-000000000001';
    const { value, claims } = deps({
      mint: {
        outcome: 'issued',
        grantId: canonical,
        tokenId: '0198a3f2-0000-7000-8000-000000000003',
        accountId: ACCOUNT,
        orgId: ORG,
        issuedAt: NOW - 17,
        expiresAt: NOW + 93,
      },
    });
    const response = await handleSandboxRequest(
      request(UTS_SANDBOX_TOKEN_PATH, {
        ...body({ grant_id: canonical.toUpperCase(), scope: PERSONAL }),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` },
      }),
      UTS_SANDBOX_TOKEN_PATH,
      value
    );
    expect(response?.status).toBe(200);
    expect(claims[0]).toMatchObject({
      iat: NOW - 17,
      exp: NOW + 93,
      org: ORG,
      sid: canonical,
      sandbox_grant: true,
    });
  });

  it('retries publishing the bound launch revocation without accepting the mint scope', async () => {
    const entries = [
      {
        kind: 'sandbox_grant',
        id: GRANT,
        revokedAt: NOW,
        expiresAt: NOW + 600,
        revokedBefore: null,
      },
    ] as const;
    const publish = vi
      .fn<FeedPublish>()
      .mockResolvedValueOnce('unpublished')
      .mockResolvedValueOnce('published');
    const ends: unknown[] = [];
    const { value } = deps({
      publish,
      end: async input => {
        ends.push(input);
        return input.allocationId === 'alloc-1' ? [...entries] : null;
      },
    });
    const send = (scope: string, allocation_id = 'alloc-1', extra = {}) =>
      handleSandboxRequest(
        request(UTS_SANDBOX_GRANT_PATH, {
          method: 'DELETE',
          body: JSON.stringify({
            session_id: 'sess-1:0',
            authorization_id: 'auth-1',
            allocation_id,
            ...extra,
          }),
          headers: { Authorization: `Bearer cloud-agent-next ${scope}` },
        }),
        UTS_SANDBOX_GRANT_PATH,
        value
      );
    expect((await send(UTS_SANDBOX_TOKEN_MINT_SCOPE))?.status).toBe(403);
    expect(
      (await send(UTS_SANDBOX_GRANT_ISSUE_SCOPE, 'alloc-1', { grant_id: GRANT }))?.status
    ).toBe(400);
    expect((await send(UTS_SANDBOX_GRANT_ISSUE_SCOPE, 'wrong'))?.status).toBe(403);
    expect((await send(UTS_SANDBOX_GRANT_ISSUE_SCOPE))?.status).toBe(503);
    expect((await send(UTS_SANDBOX_GRANT_ISSUE_SCOPE))?.status).toBe(204);
    expect(publish.mock.calls).toEqual([[entries], [entries]]);
    expect(ends.at(-1)).toEqual({
      environment: 'development',
      sessionId: 'sess-1:0',
      authorizationId: 'auth-1',
      allocationId: 'alloc-1',
    });
  });

  it('answers 204 for retiring a key that never had a grant', async () => {
    const publish = vi.fn<FeedPublish>().mockResolvedValue('published');
    const { value } = deps({ publish, end: async () => [] });
    const response = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, {
        method: 'DELETE',
        body: JSON.stringify({
          session_id: 'sess-1:0',
          authorization_id: 'auth-1',
          allocation_id: 'alloc-1',
        }),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
      }),
      UTS_SANDBOX_GRANT_PATH,
      value
    );
    expect(response?.status).toBe(204);
    expect(publish.mock.calls).toEqual([[[]]]);
  });

  it('answer every statement denial as access_denied with a reason of the closed list', async () => {
    for (const outcome of SANDBOX_TOKEN_DENIALS) {
      const { value } = deps({ mint: { outcome } });
      const response = await handleSandboxRequest(
        request(UTS_SANDBOX_TOKEN_PATH, {
          ...body({ grant_id: GRANT, scope: PERSONAL }),
          headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` },
        }),
        UTS_SANDBOX_TOKEN_PATH,
        value
      );
      expect(response?.status).toBe(403);
      expect(await response?.json()).toEqual({
        error: 'access_denied',
        error_description: outcome,
      });
      expect(SANDBOX_TOKEN_DENIALS).toContain(outcome);
    }
  });

  it('answer grant_ended when the grant expires before signing, at the signer, or before the answer', async () => {
    const send = (stub: Stub) => {
      const routeDeps = deps(stub);
      return {
        claims: routeDeps.claims,
        response: handleSandboxRequest(
          request(UTS_SANDBOX_TOKEN_PATH, {
            ...body({ grant_id: GRANT, scope: PERSONAL }),
            headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` },
          }),
          UTS_SANDBOX_TOKEN_PATH,
          routeDeps.value
        ),
      };
    };
    const ended = { error: 'access_denied', error_description: 'grant_ended' };

    const before = send({ now: () => (NOW + 300) * 1000 });
    const beforeResponse = await before.response;
    expect(beforeResponse?.status).toBe(403);
    expect(await beforeResponse?.json()).toEqual(ended);
    expect(before.claims).toEqual([]);

    const atSigner = await send({ signed: 'already_expired' }).response;
    expect(atSigner?.status).toBe(403);
    expect(await atSigner?.json()).toEqual(ended);

    let reads = 0;
    const during = await send({
      now: () => (reads++ === 0 ? NOW : NOW + 300) * 1000,
    }).response;
    expect(during?.status).toBe(403);
    expect(await during?.json()).toEqual(ended);
  });

  it('answer a signer failure as 503 or 500', async () => {
    const headers = { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` };
    const unavailable = deps({ signed: 'unavailable' });
    expect(
      (
        await handleSandboxRequest(
          request(UTS_SANDBOX_TOKEN_PATH, {
            ...body({ grant_id: GRANT, scope: PERSONAL }),
            headers,
          }),
          UTS_SANDBOX_TOKEN_PATH,
          unavailable.value
        )
      )?.status
    ).toBe(503);
    const misconfigured = deps({ signed: 'misconfigured' });
    expect(
      (
        await handleSandboxRequest(
          request(UTS_SANDBOX_TOKEN_PATH, {
            ...body({ grant_id: GRANT, scope: PERSONAL }),
            headers,
          }),
          UTS_SANDBOX_TOKEN_PATH,
          misconfigured.value
        )
      )?.status
    ).toBe(500);
  });

  it('fails closed when the store returns an unrecognized denial outcome', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const issue = await handleSandboxRequest(
      request(UTS_SANDBOX_GRANT_PATH, {
        ...body(issueBody),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_GRANT_ISSUE_SCOPE}` },
      }),
      UTS_SANDBOX_GRANT_PATH,
      deps({ issue: { outcome: 'unexpected_outcome' } as unknown as SandboxGrantResult }).value
    );
    expect(issue?.status).toBe(500);
    expect(await issue?.json()).toEqual({ error: 'server_error' });

    const mint = await handleSandboxRequest(
      request(UTS_SANDBOX_TOKEN_PATH, {
        ...body({ grant_id: GRANT, scope: PERSONAL }),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` },
      }),
      UTS_SANDBOX_TOKEN_PATH,
      deps({ mint: { outcome: 'unexpected_outcome' } as unknown as SandboxTokenResult }).value
    );
    expect(mint?.status).toBe(500);
    expect(await mint?.json()).toEqual({ error: 'server_error' });
    error.mockRestore();
  });

  it('logs a denial without a stack when it refuses a caller', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { value } = deps({ mint: { outcome: 'unknown_grant' } });
    await handleSandboxRequest(
      request(UTS_SANDBOX_TOKEN_PATH, {
        ...body({ grant_id: randomUUID(), scope: PERSONAL }),
        headers: { Authorization: `Bearer cloud-agent-next ${UTS_SANDBOX_TOKEN_MINT_SCOPE}` },
      }),
      UTS_SANDBOX_TOKEN_PATH,
      value
    );
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts.sandbox_token.refused',
        reason: 'unknown_grant',
        workload: 'cloud-agent-next',
      })
    );
    warn.mockRestore();
  });
});
