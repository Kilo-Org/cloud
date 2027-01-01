import { Buffer } from 'node:buffer';
import {
  BotKeyListSchema,
  CreatedBotKeySchema,
  CreatedPatSchema,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  PatListSchema,
  SANDBOX_V1_SCOPES,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  UTS_PATS_MANAGE_SCOPE,
  UTS_SIGNER_KEYS_HOLD_MS,
  UtsPublicJwkSchema,
  UtsTokenKidSchema,
  tokenKid,
  type SignerKeysRead,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import { computeDpopAth } from '@kilocode/verify';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ACCESS_TOKEN_KEYS_FRESH_MS,
  ACCESS_TOKEN_KEYS_LEASE_MS,
  ACCESS_TOKEN_KEYS_MAX_GRACE_MS,
  ACCESS_TOKEN_KEYS_RECHECK_MS,
  type AccessTokenKeyCopy,
  type AccessTokenKeys,
  checkAccountBearer,
  cachedAccessTokenKeys,
} from '../../src/account/bearer';
import {
  readKeySetShard,
  readThroughIsolateShard,
  shardAccessTokenKeys,
} from '../../src/signer-keys';
import type { CredentialNotice } from '../../src/notices/credential';
import {
  type AccountDeps,
  chargeAccountRouteQuota,
  handleAccountRequest,
} from '../../src/account/routes';
import type { AccountAccess, AccountStore } from '../../src/account/store';
import type { FeedEntry } from '../../src/revocation/entries';
import type { SignableClaims } from '../../src/keys/claims';
import { getSignerStub } from '../../src/dos/stubs';
import { lastFour } from '../../src/pat/format';
import { isWellFormedSecret } from '../pat-format-support';
import { recordingPublisher, storeFailure } from './oauth-support';
import { claims, fixtureRpcAuth } from './support';
import { config, env } from './test-env';

/**
 * The account API against the real signer objects and key-set shards of the test pool, with a
 * recording account store in place of the identity store (test/db runs the statements).
 */

const ACCOUNT = 'oauth/account-runtime';
const GRANT = crypto.randomUUID();
const ORG = crypto.randomUUID();

/** An access token for the `uts` audience, signed by `signer` (signer 3 by default). */
async function accessToken(overrides: Partial<SignableClaims> = {}, signer = 3): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const result = await getSignerStub(env, config, signer).sign(
    claims({
      aud: 'uts',
      scope: UTS_PATS_MANAGE_SCOPE,
      sub: ACCOUNT,
      sid: GRANT,
      iat: now,
      exp: now + 600,
      ...overrides,
    }),
    fixtureRpcAuth('signer', 'sign', signer)
  );
  if (result.status !== 'signed') throw new Error(`signing failed: ${result.status}`);
  return result.token;
}

/** The `kid` a signed access token's header names. */
const TokenHeaderSchema = z.looseObject({ kid: UtsTokenKidSchema });
function tokenKidOf(token: string): string {
  const encoded = token.split('.')[0] ?? '';
  return TokenHeaderSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString())).kid;
}

type Call = { method: keyof AccountStore; input: unknown; botUserId?: unknown };

/** An account store that answers with `implementation` and records every call. */
function fakeAccount(implementation: Partial<AccountStore>) {
  const calls: Call[] = [];
  function recorded<Input, Output>(
    method: keyof AccountStore,
    run: ((input: Input, botUserId?: string) => Promise<Output>) | undefined
  ): (input: Input, botUserId?: string) => Promise<Output> {
    return async (input, botUserId) => {
      calls.push({ method, input, ...(botUserId === undefined ? {} : { botUserId }) });
      if (run === undefined) throw new Error(`unexpected ${method} call`);
      return await run(input, botUserId);
    };
  }
  const store: AccountStore = {
    consumeDpopProof: recorded('consumeDpopProof', implementation.consumeDpopProof),
    createPat: recorded('createPat', implementation.createPat),
    listPats: recorded('listPats', implementation.listPats),
    revokePat: recorded('revokePat', implementation.revokePat),
    createBotKey: recorded('createBotKey', implementation.createBotKey),
    listBotKeys: recorded('listBotKeys', implementation.listBotKeys),
    revokeBotKey: recorded('revokeBotKey', implementation.revokeBotKey),
    keepBotKey: recorded('keepBotKey', implementation.keepBotKey),
    listOidcPolicies: recorded('listOidcPolicies', implementation.listOidcPolicies),
    createOidcPolicy: recorded('createOidcPolicy', implementation.createOidcPolicy),
    revokeOidcPolicy: recorded('revokeOidcPolicy', implementation.revokeOidcPolicy),
  };
  const access: AccountAccess = work => work(store);
  return { access, calls };
}

function deps(
  account: AccountAccess,
  overrides: Partial<AccountDeps> = {}
): AccountDeps & { waited: Promise<unknown>[] } {
  const waited: Promise<unknown>[] = [];
  return {
    config,
    account,
    withStoreScope: work => work(),
    releaseStore: () => undefined,
    keys: shardAccessTokenKeys(env, config),
    notices: null,
    publish: recordingPublisher().publish,
    context: { waitUntil: promise => waited.push(promise) },
    nowSeconds: () => Math.floor(Date.now() / 1000),
    waited,
    ...overrides,
  };
}

function request(path: string, init: RequestInit & { token?: string; json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  if (init.token !== undefined) headers.set('Authorization', `Bearer ${init.token}`);
  if (init.json !== undefined) headers.set('Content-Type', 'application/json');
  return new Request(`${config.endpoints.issuer}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });
}

async function call(req: Request, accountDeps: AccountDeps): Promise<Response> {
  const response = await handleAccountRequest(req, new URL(req.url).pathname, accountDeps);
  if (response === null) throw new Error('no account route answered');
  return response;
}

const created = { id: crypto.randomUUID(), createdAt: new Date(), expiresAt: new Date() };

/** The feed entry a credential revoke returns (a 15-minute entry). */
function credentialEntry(kind: 'pat' | 'bot_key' | 'grant', id: string): FeedEntry {
  const now = Date.now();
  return { kind, id, revokedBefore: null, revokedAt: now, expiresAt: now + 15 * 60_000 };
}

describe('account API authentication', () => {
  const unused = fakeAccount({});

  it('answers 401 with the resource metadata when no credential is sent', async () => {
    const response = await call(request('/account/pats'), deps(unused.access));
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${config.endpoints.issuer}/.well-known/oauth-protected-resource"`
    );
  });

  it('refuses a PAT, a malformed value, a token for another audience, and one without sid', async () => {
    const tokens = [
      'kilo_pat_' + 'A'.repeat(49),
      'not-a-token',
      await accessToken({ aud: 'gateway', scope: 'gateway:models.read' }),
      await accessToken({ sid: undefined }),
    ];
    for (const token of tokens) {
      const response = await call(request('/account/pats', { token }), deps(unused.access));
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    }
    expect(unused.calls).toEqual([]);
  });

  it('refuses a token past its expiry and skew, and one whose signature does not verify', async () => {
    const token = await accessToken();
    const later = Math.floor(Date.now() / 1000) + 600 + 61;
    const expired = await call(
      request('/account/pats', { token }),
      deps(unused.access, { nowSeconds: () => later })
    );
    expect(expired.status).toBe(401);
    const [header, payload] = token.split('.');
    const forged = `${header}.${payload}.${Buffer.alloc(64).toString('base64url')}`;
    expect(
      (await call(request('/account/pats', { token: forged }), deps(unused.access))).status
    ).toBe(401);
  });

  it.each(['EdDSA', 'ML-DSA-87'] as const)('checks %s account bearer signatures', async alg => {
    const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
    const jwk = await exportJWK(publicKey);
    const kid = `uts-token-03-${await calculateJwkThumbprint(jwk, 'sha256')}`;
    const now = Math.floor(Date.now() / 1000);
    const sign = (issuer: string) =>
      new SignJWT({
        aud: 'uts',
        sub: ACCOUNT,
        client_id: 'kilo-cli',
        jti: crypto.randomUUID(),
        scope: UTS_PATS_MANAGE_SCOPE,
        sid: GRANT,
        env: 'development',
      })
        .setProtectedHeader({ alg, typ: 'at+jwt', kid })
        .setIssuer(issuer)
        .setIssuedAt(now)
        .setExpirationTime(now + 600)
        .sign(privateKey);

    // The real key-set shard holds no such kid.
    expect(await shardAccessTokenKeys(env, config)(kid)).toEqual({ status: 'unknown' });
    const unknownKid = await call(
      request('/account/pats', { token: await sign(config.endpoints.issuer) }),
      deps(unused.access)
    );
    expect(unknownKid.status).toBe(401);

    // With the key known, the right issuer passes and another issuer is refused.
    const key = UtsPublicJwkSchema.parse({ ...jwk, kid, alg, use: 'sig' });
    const keys: AccessTokenKeys = async wanted =>
      wanted === kid ? { status: 'found', key } : { status: 'unknown' };
    const listing = fakeAccount({ listPats: async () => ({ outcome: 'listed', pats: [] }) });
    const known = await call(
      request('/account/pats', { token: await sign(config.endpoints.issuer) }),
      deps(listing.access, { keys })
    );
    expect(known.status).toBe(200);
    const token = await sign(config.endpoints.issuer);
    const tampered = token.replace(/\.([^.]+)\./, (_, payload: string) => {
      const json = Buffer.from(payload, 'base64url').toString();
      return `.${Buffer.from(`${json} `).toString('base64url')}.`;
    });
    const denied = await call(
      request('/account/pats', { token: tampered }),
      deps(unused.access, { keys })
    );
    expect(denied.status).toBe(401);
    for (const otherAlg of ['EdDSA', 'ML-DSA-87']) {
      const other = await generateKeyPair(otherAlg, { extractable: true });
      const wrong = UtsPublicJwkSchema.parse({
        ...(await exportJWK(other.publicKey)),
        kid,
        alg: otherAlg,
        use: 'sig',
      });
      const response = await call(
        request('/account/pats', { token }),
        deps(unused.access, { keys: async () => ({ status: 'found', key: wrong }) })
      );
      expect(response.status).toBe(401);
    }
    const otherIssuer = await call(
      request('/account/pats', { token: await sign('https://uts.kiloapps.io') }),
      deps(unused.access, { keys })
    );
    expect(otherIssuer.status).toBe(401);
    expect(unused.calls).toEqual([]);
  });

  it('serves only scopes the registry marks as session-bound', async () => {
    const token = await accessToken();
    for (const scope of [
      'kilo-api:profile.read',
      KILO_GATEWAY_INFERENCE_SCOPE,
      'gateway:unknown.read',
    ]) {
      await expect(
        checkAccountBearer(`Bearer ${token}`, scope, config, async () => ({ status: 'unknown' }), 0)
      ).rejects.toThrow('is not registered as session-bound');
    }
  });

  it('refuses a client the scope registry does not allow for the route', async () => {
    for (const clientId of ['https://client.example.com/app', 'kilo-mobile']) {
      const response = await call(
        request('/account/pats', { token: await accessToken({ client_id: clientId }) }),
        deps(unused.access)
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'access_denied' });
    }
    expect(unused.calls).toEqual([]);
  });

  async function dpopFixture(
    scope = UTS_PATS_MANAGE_SCOPE,
    overrides: Partial<SignableClaims> = {}
  ) {
    const pair = await generateKeyPair('ES256', { extractable: true });
    const pub = await exportJWK(pair.publicKey);
    const jkt = await calculateJwkThumbprint(pub);
    const token = await accessToken({ scope, cnf: { jkt }, ...overrides });
    const ath = await computeDpopAth(token);
    return { pair, pub, jkt, token, ath };
  }

  function dpopRequest(
    url: string,
    token: string,
    proof: string,
    init: { method?: string; headers?: Record<string, string> } = {}
  ) {
    return new Request(url, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `DPoP ${token}`,
        DPoP: proof,
        ...init.headers,
      },
    });
  }

  async function dpopProofFor(
    fixture: Awaited<ReturnType<typeof dpopFixture>>,
    htu: string,
    jti: string,
    htm = 'GET',
    iat = Math.floor(Date.now() / 1000)
  ) {
    return await new SignJWT({ jti, htm, htu, iat, ath: fixture.ath })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: fixture.pub })
      .sign(fixture.pair.privateKey);
  }

  it('rejects replayed DPoP proofs through the shared account store', async () => {
    const fixture = await dpopFixture();
    const htu = `${config.endpoints.issuer}/account/pats`;
    const proof = await dpopProofFor(fixture, htu, `acct-dpop-${crypto.randomUUID()}`);
    const seen = new Set<string>();
    const store = fakeAccount({
      listPats: async () => ({ outcome: 'listed', pats: [] }),
      consumeDpopProof: async ({ jkt: jktBytes, jti }) => {
        const key = `${Buffer.from(jktBytes).toString('base64url')}.${jti}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      },
    });
    const first = await call(dpopRequest(htu, fixture.token, proof), deps(store.access));
    expect(first.status).toBe(200);
    const replay = await call(dpopRequest(htu, fixture.token, proof), deps(store.access));
    expect(replay.status).toBe(401);
    expect(replay.headers.get('WWW-Authenticate')).toContain('DPoP');
    expect(await replay.json()).toMatchObject({ error: 'invalid_token' });
  });

  it('fails closed when the DPoP replay store is unavailable', async () => {
    const fixture = await dpopFixture();
    const htu = `${config.endpoints.issuer}/account/pats`;
    const proof = await dpopProofFor(fixture, htu, `acct-dpop-${crypto.randomUUID()}`);
    const store = fakeAccount({
      listPats: async () => ({ outcome: 'listed', pats: [] }),
      consumeDpopProof: async () => {
        throw new Error('database unavailable');
      },
    });
    const response = await call(dpopRequest(htu, fixture.token, proof), deps(store.access));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
  });

  it('charges the route quota before consuming a DPoP proof', async () => {
    const accountId = `oauth/${crypto.randomUUID()}`;
    let wait: number | null = null;
    for (let index = 0; index < 1000 && wait === null; index++) {
      wait = chargeAccountRouteQuota(accountId);
    }
    expect(wait).not.toBeNull();
    const fixture = await dpopFixture(UTS_PATS_MANAGE_SCOPE, { sub: accountId });
    const htu = `${config.endpoints.issuer}/account/pats`;
    const proof = await dpopProofFor(fixture, htu, `acct-dpop-${crypto.randomUUID()}`);
    const store = fakeAccount({
      consumeDpopProof: async () => true,
      listPats: async () => ({ outcome: 'listed', pats: [] }),
    });
    const response = await call(dpopRequest(htu, fixture.token, proof), deps(store.access));
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: 'too_many_requests' });
    expect(store.calls).toEqual([]);
  });

  it('consumes a DPoP proof and serves the route inside one store scope', async () => {
    const fixture = await dpopFixture();
    const htu = `${config.endpoints.issuer}/account/pats`;
    const proof = await dpopProofFor(fixture, htu, `acct-dpop-${crypto.randomUUID()}`);
    let scopes = 0;
    let active = 0;
    const inside = () => {
      expect(scopes).toBe(1);
      expect(active).toBe(1);
    };
    const store = fakeAccount({
      consumeDpopProof: async () => {
        inside();
        return true;
      },
      listPats: async () => {
        inside();
        return { outcome: 'listed', pats: [] };
      },
    });
    const accountDeps = deps(store.access, {
      withStoreScope: work => {
        scopes++;
        active++;
        return work().finally(() => {
          active--;
        });
      },
    });
    const response = await call(dpopRequest(htu, fixture.token, proof), accountDeps);
    expect(response.status).toBe(200);
    expect(scopes).toBe(1);
    expect(store.calls.map(call => call.method)).toEqual(['consumeDpopProof', 'listPats']);
  });

  it('releases the held connection before reading a DPoP-bound create body', async () => {
    const accountId = `oauth/${crypto.randomUUID()}`;
    const fixture = await dpopFixture(UTS_PATS_MANAGE_SCOPE, { sub: accountId });
    const htu = `${config.endpoints.issuer}/account/pats`;
    const proof = await dpopProofFor(fixture, htu, `acct-dpop-${crypto.randomUUID()}`, 'POST');
    let held = false;
    const events: string[] = [];
    // The body's first chunk is queued; the stream asks for more only once the handler has taken
    // it and waits on the rest, which is after the held connection has been released.
    const reachedBody = Promise.withResolvers<void>();
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE })
          )
        );
      },
      pull() {
        reachedBody.resolve();
      },
    });
    const store = fakeAccount({
      consumeDpopProof: async () => {
        held = true;
        events.push('consume');
        return true;
      },
      createPat: async () => {
        held = true;
        events.push('create');
        return { outcome: 'created', ...created };
      },
    });
    const accountDeps = deps(store.access, {
      withStoreScope: work =>
        work().finally(() => {
          held = false;
        }),
      releaseStore: () => {
        if (held) {
          held = false;
          events.push('release');
        }
      },
    });
    const pending = call(
      new Request(htu, {
        method: 'POST',
        headers: {
          Authorization: `DPoP ${fixture.token}`,
          DPoP: proof,
          'Content-Type': 'application/json',
        },
        body,
      }),
      accountDeps
    );
    await reachedBody.promise;
    expect(events).toEqual(['consume', 'release']);
    expect(held).toBe(false);
    bodyController?.close();
    const response = await pending;
    expect(response.status).toBe(201);
    expect(events).toEqual(['consume', 'release', 'create']);
  });

  it('releases the held connection before publishing a DPoP-bound revoke', async () => {
    const accountId = `oauth/${crypto.randomUUID()}`;
    const fixture = await dpopFixture(UTS_PATS_MANAGE_SCOPE, { sub: accountId });
    const patId = crypto.randomUUID();
    const htu = `${config.endpoints.issuer}/account/pats/${patId}`;
    const proof = await dpopProofFor(fixture, htu, `acct-dpop-${crypto.randomUUID()}`, 'DELETE');
    let held = false;
    const events: string[] = [];
    const entry = credentialEntry('pat', patId);
    const store = fakeAccount({
      consumeDpopProof: async () => {
        held = true;
        events.push('consume');
        return true;
      },
      revokePat: async () => {
        held = true;
        events.push('revoke');
        return { outcome: 'revoked', feedEntries: [entry] };
      },
    });
    const feed = recordingPublisher();
    const accountDeps = deps(store.access, {
      withStoreScope: work =>
        work().finally(() => {
          held = false;
        }),
      releaseStore: () => {
        events.push(held ? 'release' : 'release-without-held');
        held = false;
      },
      publish: async entries => {
        events.push(held ? 'publish-while-held' : 'publish');
        return await feed.publish(entries);
      },
    });
    const response = await call(
      dpopRequest(htu, fixture.token, proof, { method: 'DELETE' }),
      accountDeps
    );
    expect(response.status).toBe(204);
    expect(events).toEqual(['consume', 'revoke', 'release', 'publish']);
    expect(feed.batches).toEqual([[entry]]);
  });

  it('does not consume a DPoP proof for an unauthorized scope', async () => {
    const fixture = await dpopFixture();
    const htu = `${config.endpoints.issuer}/account/orgs/${ORG}/bot-keys`;
    const proof = await dpopProofFor(fixture, htu, `acct-dpop-${crypto.randomUUID()}`);
    const response = await call(dpopRequest(htu, fixture.token, proof), deps(unused.access));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'insufficient_scope' });
    expect(unused.calls).toEqual([]);
  });

  it('serves a kilo-web token as its subject and the browser session its sid names, on both routes', async () => {
    const webSession = crypto.randomUUID();
    const store = fakeAccount({
      listPats: async () => ({ outcome: 'listed', pats: [] }),
      listBotKeys: async () => ({ outcome: 'listed', botKeys: [] }),
    });
    const token = await accessToken({ client_id: 'kilo-web', sid: webSession });
    const kid = tokenKidOf(token);
    const pats = await call(request('/account/pats', { token }), deps(store.access));
    expect(pats.status).toBe(200);
    const keys = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        token: await accessToken({
          client_id: 'kilo-web',
          sid: webSession,
          org: ORG,
          scope: UTS_BOT_KEYS_MANAGE_SCOPE,
        }),
      }),
      deps(store.access)
    );
    expect(keys.status).toBe(200);
    expect(store.calls).toEqual([
      { method: 'listPats', input: { accountId: ACCOUNT, grantId: webSession, orgId: null, kid } },
      // The statements read the full token header's kid, so both calls name the token's key.
      {
        method: 'listBotKeys',
        input: { accountId: ACCOUNT, grantId: webSession, orgId: ORG, kid },
      },
    ]);
  });

  it('lets only a kilo-web token naming an organization mint a bot key', async () => {
    const store = fakeAccount({ createBotKey: async () => ({ outcome: 'created', ...created }) });
    const botKey = (overrides: Partial<SignableClaims>) =>
      accessToken({
        client_id: 'kilo-web',
        org: ORG,
        scope: UTS_BOT_KEYS_MANAGE_SCOPE,
        ...overrides,
      });
    const mint = (token: string) =>
      call(
        request(`/account/orgs/${ORG}/bot-keys`, {
          method: 'POST',
          token,
          json: { name: 'deploy bot', scope: KILO_GATEWAY_INFERENCE_SCOPE },
        }),
        deps(store.access)
      );
    const minted = await mint(await botKey({}));
    expect(minted.status).toBe(201);
    expect(await minted.json()).toMatchObject({ org: ORG, created_by: ACCOUNT });
    // The scope registry admits only the BFF, so a CLI token holding the scope is an insufficient
    // scope on the route, before any store statement.
    const cli = await mint(await botKey({ client_id: 'kilo-cli' }));
    expect(cli.status).toBe(403);
    expect(await cli.json()).toMatchObject({ error: 'insufficient_scope' });
    // An organization scope acts for the organization its token names; without one the token
    // cannot reach the route at all.
    const noOrg = await mint(await botKey({ org: undefined }));
    expect(noOrg.status).toBe(403);
    expect(await noOrg.json()).toMatchObject({ error: 'invalid_scope' });
    expect(store.calls).toEqual([
      {
        method: 'createBotKey',
        input: expect.objectContaining({ accountId: ACCOUNT, orgId: ORG }),
      },
    ]);
  });

  it('acts for the kilo-web token subject only: another account’s PAT is not found and its session is not live', async () => {
    const otherAccountPat = crypto.randomUUID();
    const store = fakeAccount({
      // As uts.revoke_pat answers for a PAT of another account (test/db/account.test.ts).
      revokePat: async () => ({ outcome: 'not_found', feedEntries: [] }),
      // As uts.account_session answers for a session of another account.
      createPat: async () => ({ outcome: 'invalid_session' }),
    });
    const token = await accessToken({ client_id: 'kilo-web' });
    const revoked = await call(
      request(`/account/pats/${otherAccountPat}`, { method: 'DELETE', token }),
      deps(store.access)
    );
    expect(revoked.status).toBe(404);
    const created = await call(
      request('/account/pats', {
        method: 'POST',
        token,
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(store.access)
    );
    expect(created.status).toBe(401);
    expect(store.calls.map(entry => entry.input)).toMatchObject([
      { accountId: ACCOUNT, grantId: GRANT, patId: otherAccountPat },
      { accountId: ACCOUNT, grantId: GRANT },
    ]);
  });

  it('answers 403 with the needed scope for a token of another scope', async () => {
    const token = await accessToken({ scope: UTS_BOT_KEYS_MANAGE_SCOPE });
    const response = await call(request('/account/pats', { token }), deps(unused.access));
    expect(response.status).toBe(403);
    expect(response.headers.get('WWW-Authenticate')).toContain(`scope="${UTS_PATS_MANAGE_SCOPE}"`);
  });

  it('indexes signer read times by signer, not by entry position, for out-of-order answers', async () => {
    const now = Date.now();
    const key = (kid: string): UtsPublicJwk => ({
      kty: 'OKP',
      crv: 'Ed25519',
      x: 'A'.repeat(43),
      kid,
      alg: 'EdDSA',
      use: 'sig',
    });
    const kid = tokenKid(0, 'A'.repeat(43));
    const read: () => Promise<SignerKeysRead> = async () => ({
      status: 'answered',
      answer: {
        signers: [
          // Signer 1's read is past the hold; signer 0's is fresh. Entry order is not signer
          // order, so a positional read-time array would age signer 0's key out.
          {
            signer: 1,
            status: 'ok',
            keys: [key(tokenKid(1, 'B'.repeat(43)))],
            readAt: now - UTS_SIGNER_KEYS_HOLD_MS - 1000,
          },
          { signer: 0, status: 'ok', keys: [key(kid)], readAt: now },
        ],
      },
    });
    const lookup = cachedAccessTokenKeys({ copy: null }, read);
    await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
  });

  it('reads the key set once per isolate copy, so tokens under an unknown kid cost no Durable Object call each', async () => {
    const { publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    const unknownKid = `uts-token-03-${await calculateJwkThumbprint(await exportJWK(publicKey), 'sha256')}`;
    let reads = 0;
    const read = async () => {
      reads += 1;
      return await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    };
    const copy: AccessTokenKeyCopy = { copy: null };
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const keys = cachedAccessTokenKeys(copy, read);
      for (let request = 0; request < 50; request += 1) {
        expect(await keys(unknownKid)).toEqual({ status: 'unknown' });
      }
      const token = await accessToken();
      const kid = tokenKidOf(token);
      expect(await keys(kid)).toMatchObject({ status: 'found' });
      expect(reads).toBe(1);
      // An unknown kid reads again once the copy is past the recheck time, since a signer key
      // can be new; a known kid keeps using the copy until it is past its fresh time.
      clock.mockReturnValue(now + ACCESS_TOKEN_KEYS_RECHECK_MS);
      expect(await keys(kid)).toMatchObject({ status: 'found' });
      expect(reads).toBe(1);
      expect(await keys(unknownKid)).toEqual({ status: 'unknown' });
      expect(reads).toBe(2);
      clock.mockReturnValue(now + ACCESS_TOKEN_KEYS_RECHECK_MS + ACCESS_TOKEN_KEYS_FRESH_MS);
      expect(await keys(kid)).toMatchObject({ status: 'found' });
      expect(reads).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('lets a second exchange lookup finish without the first request and keeps its newer key set', async () => {
    const answer = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (answer.status !== 'answered') throw new Error('expected a signer key set');
    const kid = tokenKidOf(await accessToken());
    const old = Promise.withResolvers<SignerKeysRead>();
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValue(answer);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const lookup = cachedAccessTokenKeys({ copy: null }, read, {
      freshMs: 300_000,
      recheckMs: 10_000,
      failureHoldMs: 3_600_000,
    });
    try {
      const first = lookup(kid);
      const second = lookup(kid);
      expect(read).toHaveBeenCalledTimes(2);
      await expect(second).resolves.toMatchObject({ status: 'found' });
      old.resolve({
        status: 'answered',
        answer: {
          ...answer.answer,
          signers: answer.answer.signers.map(signer =>
            signer.status === 'ok'
              ? { ...signer, keys: signer.keys.filter(key => key.kid !== kid) }
              : signer
          ),
        },
      });
      await expect(first).resolves.toEqual({ status: 'unknown' });
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      old.resolve({ status: 'misconfigured' });
      clock.mockRestore();
    }
  });

  it('admits only one warm shard read per recheck window', async () => {
    const answer = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (answer.status !== 'answered') throw new Error('expected a signer key set');
    const kid = tokenKidOf(await accessToken());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const refresh = Promise.withResolvers<SignerKeysRead>();
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockResolvedValueOnce(answer)
      .mockImplementationOnce(() => refresh.promise)
      .mockResolvedValue(answer);
    const held: AccessTokenKeyCopy = { copy: null };
    const options = { freshMs: 300_000, recheckMs: 10_000, failureHoldMs: 3_600_000 };
    const lookup = cachedAccessTokenKeys(held, read, options);
    try {
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      clock.mockReturnValue(now + options.freshMs);
      const pending = lookup(kid);
      const another = cachedAccessTokenKeys(held, read, options)(kid);
      expect(read).toHaveBeenCalledTimes(2);
      await expect(another).resolves.toMatchObject({ status: 'found' });
      refresh.resolve(answer);
      await expect(pending).resolves.toMatchObject({ status: 'found' });
    } finally {
      refresh.resolve(answer);
      clock.mockRestore();
    }
  });

  it('bounds cold shard reads to two concurrent calls and admits another after a read settles', async () => {
    const first = Promise.withResolvers<SignerKeysRead>();
    const second = Promise.withResolvers<SignerKeysRead>();
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockResolvedValue({ status: 'misconfigured' });
    const lookup = cachedAccessTokenKeys({ copy: null }, read);
    const kid = tokenKidOf(await accessToken());
    try {
      const firstLookup = lookup(kid);
      const secondLookup = lookup(kid);
      await expect(lookup(kid)).resolves.toEqual({ status: 'unavailable' });
      expect(read).toHaveBeenCalledTimes(2);
      first.resolve({ status: 'misconfigured' });
      await expect(firstLookup).resolves.toEqual({ status: 'unavailable' });
      await expect(lookup(kid)).resolves.toEqual({ status: 'unavailable' });
      expect(read).toHaveBeenCalledTimes(3);
      second.resolve({ status: 'misconfigured' });
      await expect(secondLookup).resolves.toEqual({ status: 'unavailable' });
    } finally {
      first.resolve({ status: 'misconfigured' });
      second.resolve({ status: 'misconfigured' });
    }
  });

  it('serves a known exchange key through outages for at most its configured hold', async () => {
    const answer = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (answer.status !== 'answered') throw new Error('expected a signer key set');
    const kid = tokenKidOf(await accessToken());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockResolvedValueOnce(answer)
      .mockResolvedValue({ status: 'misconfigured' });
    const lookup = cachedAccessTokenKeys({ copy: null }, read, {
      freshMs: 300_000,
      recheckMs: 10_000,
      failureHoldMs: 3_600_000,
    });
    try {
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      clock.mockReturnValue(now + 299_999);
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      expect(read).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 300_000);
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      expect(read).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(now + 3_600_000);
      await expect(lookup(kid)).resolves.toEqual({ status: 'unavailable' });
    } finally {
      clock.mockRestore();
    }
  });

  it('does not serve the held copy when a shard failure settles after the failure hold', async () => {
    const answer = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (answer.status !== 'answered') throw new Error('expected a signer key set');
    const kid = tokenKidOf(await accessToken());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const failed = Promise.withResolvers<SignerKeysRead>();
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockResolvedValueOnce(answer)
      .mockImplementationOnce(() => failed.promise);
    const lookup = cachedAccessTokenKeys({ copy: null }, read, {
      freshMs: 300_000,
      recheckMs: 10_000,
      failureHoldMs: 3_600_000,
    });
    try {
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      // The re-read starts inside the hold, so the pre-read age still allows the held copy...
      clock.mockReturnValue(now + 3_600_000 - 1);
      const pending = lookup(kid);
      // ...but it settles after the hold, so the expired copy must not be served.
      clock.mockReturnValue(now + 3_600_000);
      failed.resolve({ status: 'misconfigured' });
      await expect(pending).resolves.toEqual({ status: 'unavailable' });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      failed.resolve({ status: 'misconfigured' });
      clock.mockRestore();
    }
  });

  it('reclaims expired cold read leases after abandoned reads and ignores their late settlement', async () => {
    const answer = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (answer.status !== 'answered') throw new Error('expected a signer key set');
    const kid = tokenKidOf(await accessToken());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const abandoned1 = Promise.withResolvers<SignerKeysRead>();
    const abandoned2 = Promise.withResolvers<SignerKeysRead>();
    const replacement1 = Promise.withResolvers<SignerKeysRead>();
    const replacement2 = Promise.withResolvers<SignerKeysRead>();
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockImplementationOnce(() => abandoned1.promise)
      .mockImplementationOnce(() => abandoned2.promise)
      .mockImplementationOnce(() => replacement1.promise)
      .mockImplementationOnce(() => replacement2.promise)
      .mockResolvedValue(answer);
    const lookup = cachedAccessTokenKeys({ copy: null }, read);
    try {
      // Two cold reads never settle (simulating workerd dropping cancelled continuations).
      const pending1 = lookup(kid);
      const pending2 = lookup(kid);
      await expect(lookup(kid)).resolves.toEqual({ status: 'unavailable' });
      expect(read).toHaveBeenCalledTimes(2);
      // Once the lease window expires, both slots are reclaimed for new callers.
      clock.mockReturnValue(now + ACCESS_TOKEN_KEYS_LEASE_MS);
      const rep1 = lookup(kid);
      const rep2 = lookup(kid);
      expect(read).toHaveBeenCalledTimes(4);
      // Late settlement of an expired read must not release a replacement lease.
      abandoned1.resolve({ status: 'misconfigured' });
      await expect(pending1).resolves.toEqual({ status: 'unavailable' });
      await expect(lookup(kid)).resolves.toEqual({ status: 'unavailable' });
      expect(read).toHaveBeenCalledTimes(4);
      // Completing a replacement installs the copy and serves normally.
      replacement1.resolve(answer);
      await expect(rep1).resolves.toMatchObject({ status: 'found' });
      replacement2.resolve(answer);
      await expect(rep2).resolves.toMatchObject({ status: 'found' });
      abandoned2.resolve({ status: 'misconfigured' });
      await expect(pending2).resolves.toEqual({ status: 'unavailable' });
    } finally {
      abandoned1.resolve({ status: 'misconfigured' });
      abandoned2.resolve({ status: 'misconfigured' });
      replacement1.resolve({ status: 'misconfigured' });
      replacement2.resolve({ status: 'misconfigured' });
      clock.mockRestore();
    }
  });

  it('serves a burst of known account keys after an idle copy without 503, and disables grace after a failed refresh', async () => {
    const answer = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (answer.status !== 'answered') throw new Error('expected a signer key set');
    const kid = tokenKidOf(await accessToken());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const healthyRefresh = Promise.withResolvers<SignerKeysRead>();
    const retryRefresh1 = Promise.withResolvers<SignerKeysRead>();
    const retryRefresh2 = Promise.withResolvers<SignerKeysRead>();
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockResolvedValueOnce(answer)
      .mockImplementationOnce(() => healthyRefresh.promise)
      .mockImplementationOnce(() => retryRefresh1.promise)
      .mockImplementationOnce(() => retryRefresh2.promise);
    const lookup = cachedAccessTokenKeys({ copy: null }, read);
    try {
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      // After an idle gap well past freshMs + recheckMs, a three-request burst triggers one refresh
      // and all three succeed without 503.
      clock.mockReturnValue(now + ACCESS_TOKEN_KEYS_FRESH_MS + 60_000);
      const first = lookup(kid);
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      expect(read).toHaveBeenCalledTimes(2);
      // If that refresh fails, warm-refresh grace is disabled until a fresh copy succeeds:
      // concurrent lookups during a subsequent pending retry do not serve the stale copy.
      healthyRefresh.resolve({ status: 'misconfigured' });
      await expect(first).resolves.toEqual({ status: 'unavailable' });
      const second = lookup(kid);
      const third = lookup(kid);
      expect(read).toHaveBeenCalledTimes(4);
      await expect(lookup(kid)).resolves.toEqual({ status: 'unavailable' });
      retryRefresh1.resolve(answer);
      await expect(second).resolves.toMatchObject({ status: 'found' });
      retryRefresh2.resolve(answer);
      await expect(third).resolves.toMatchObject({ status: 'found' });
    } finally {
      healthyRefresh.resolve({ status: 'misconfigured' });
      retryRefresh1.resolve({ status: 'misconfigured' });
      retryRefresh2.resolve({ status: 'misconfigured' });
      clock.mockRestore();
    }
  });

  it('never serves a copy past the hard grace ceiling and waits briefly for a fresh refresh', async () => {
    const answer = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (answer.status !== 'answered') throw new Error('expected a signer key set');
    const kid = tokenKidOf(await accessToken());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const refresh1 = Promise.withResolvers<SignerKeysRead>();
    const refresh2 = Promise.withResolvers<SignerKeysRead>();
    const read = vi
      .fn<() => Promise<SignerKeysRead>>()
      .mockResolvedValueOnce(answer)
      .mockImplementationOnce(() => refresh1.promise)
      .mockImplementationOnce(() => refresh2.promise);
    const lookup = cachedAccessTokenKeys({ copy: null }, read);
    try {
      await expect(lookup(kid)).resolves.toMatchObject({ status: 'found' });
      // Past the 1-hour hard grace ceiling: contenders never immediately receive the stale copy.
      clock.mockReturnValue(now + ACCESS_TOKEN_KEYS_MAX_GRACE_MS);
      const first = lookup(kid);
      const second = lookup(kid);
      // Stagger the waiter's arrival past the in-flight refreshes' start timestamp.
      clock.mockReturnValue(now + ACCESS_TOKEN_KEYS_MAX_GRACE_MS + 5);
      const third = lookup(kid);
      expect(read).toHaveBeenCalledTimes(3);
      // Resolving a refresh publishes fresh keys that the waiting third contender reads.
      refresh1.resolve(answer);
      await expect(first).resolves.toMatchObject({ status: 'found' });
      await expect(third).resolves.toMatchObject({ status: 'found' });
      refresh2.resolve(answer);
      await expect(second).resolves.toMatchObject({ status: 'found' });
    } finally {
      refresh1.resolve({ status: 'misconfigured' });
      refresh2.resolve({ status: 'misconfigured' });
      clock.mockRestore();
    }
  });

  it('keeps no copy of a failed key-set read', async () => {
    let reads = 0;
    const keys = cachedAccessTokenKeys({ copy: null }, async () => {
      reads += 1;
      return { status: 'misconfigured' };
    });
    expect(await keys('uts-token-03-x')).toEqual({ status: 'unavailable' });
    expect(await keys('uts-token-03-x')).toEqual({ status: 'unavailable' });
    expect(reads).toBe(2);
  });

  it('answers 503 for a token of a signer the key-set read did not answer for, never 401', async () => {
    const real = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (real.status !== 'answered') throw new Error(`key-set read answered ${real.status}`);
    // Signer 5's call failed and it holds no copy: the shard answers every other signer.
    const signers = real.answer.signers.map(entry =>
      entry.signer === 5 ? { signer: 5, status: 'unavailable' as const } : entry
    );
    let reads = 0;
    const keys = cachedAccessTokenKeys({ copy: null }, async () => {
      reads += 1;
      return { status: 'answered', answer: { signers } } satisfies SignerKeysRead;
    });
    const listing = fakeAccount({ listPats: async () => ({ outcome: 'listed', pats: [] }) });

    // The signing key exists, so the token is genuine; its signer's outage is a retry, not a sign-out.
    const outage = await call(
      request('/account/pats', { token: await accessToken({}, 5) }),
      deps(listing.access, { keys })
    );
    expect(outage.status).toBe(503);
    expect(outage.headers.get('Retry-After')).toBe('2');
    // The copy remembers the silent signer: no second read, and still a retry.
    expect(
      (
        await call(
          request('/account/pats', { token: await accessToken({}, 5) }),
          deps(listing.access, { keys })
        )
      ).status
    ).toBe(503);
    expect(reads).toBe(1);

    // A made-up kid of a signer that answered is unknown: that token is invalid, not a retry.
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
    const jwk = await exportJWK(publicKey);
    const kid = `uts-token-03-${await calculateJwkThumbprint(jwk, 'sha256')}`;
    const now = Math.floor(Date.now() / 1000);
    const forged = await new SignJWT({
      aud: 'uts',
      sub: ACCOUNT,
      client_id: 'kilo-cli',
      jti: crypto.randomUUID(),
      scope: UTS_PATS_MANAGE_SCOPE,
      sid: GRANT,
      env: 'development',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .setIssuer(config.endpoints.issuer)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(privateKey);
    expect(
      (await call(request('/account/pats', { token: forged }), deps(listing.access, { keys })))
        .status
    ).toBe(401);

    // The valid token of a signer that answered still serves.
    expect(
      (
        await call(
          request('/account/pats', { token: await accessToken() }),
          deps(listing.access, { keys })
        )
      ).status
    ).toBe(200);
    expect(listing.calls.map(entry => entry.method)).toEqual(['listPats']);
  });

  it('answers 503, never 401, when every signer serves old held keys and the signing kid is missing', async () => {
    const real = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (real.status !== 'answered') throw new Error(`key-set read answered ${real.status}`);
    const token = await accessToken({}, 5);
    const kid = tokenKidOf(token);
    const readAt = Date.now() - 60_000;
    // Every object failed and the shard answers each signer's held keys from an earlier read.
    const signers = real.answer.signers.map(entry =>
      entry.status === 'ok'
        ? { ...entry, keys: entry.keys.filter(key => key.kid !== kid), readAt }
        : entry
    );
    const keys = cachedAccessTokenKeys(
      { copy: null },
      async () =>
        ({
          status: 'answered',
          answer: { signers },
        }) satisfies SignerKeysRead
    );
    expect(await keys(kid)).toEqual({ status: 'unavailable' });
    const listing = fakeAccount({ listPats: async () => ({ outcome: 'listed', pats: [] }) });
    const outage = await call(request('/account/pats', { token }), deps(listing.access, { keys }));
    expect(outage.status).toBe(503);
    expect(outage.headers.get('Retry-After')).toBe('2');
  });

  it('answers 503 for a signer the answer names as held, even when its readAt is fresh', async () => {
    const real = await readThroughIsolateShard(shard => readKeySetShard(env, config, shard));
    if (real.status !== 'answered') throw new Error(`key-set read answered ${real.status}`);
    const token = await accessToken({}, 5);
    const kid = tokenKidOf(token);
    const signers = real.answer.signers.map(entry =>
      entry.status === 'ok' && entry.signer === 5
        ? { ...entry, keys: entry.keys.filter(key => key.kid !== kid) }
        : entry
    );
    const keys = cachedAccessTokenKeys(
      { copy: null },
      async () =>
        ({
          status: 'answered',
          answer: { signers, heldSigners: [5] },
        }) satisfies SignerKeysRead
    );
    expect(await keys(kid)).toEqual({ status: 'unavailable' });
    // A signer the answer did not name as held still serves its keys.
    expect(await keys(tokenKidOf(await accessToken()))).toMatchObject({ status: 'found' });
  });

  it('answers 401 on every account route for the kid a revoked-key store refuses', async () => {
    const token = await accessToken({ client_id: 'kilo-web' });
    const kid = tokenKidOf(token);
    const botToken = await accessToken({
      client_id: 'kilo-web',
      org: ORG,
      scope: UTS_BOT_KEYS_MANAGE_SCOPE,
    });
    let seen = 0;
    // The identity store's statements refuse a session whose token kid is revoked (test/db): the
    // route must pass that kid and answer 401, never falling through to another answer.
    const refuse = async (input: { kid: string }) => {
      expect(input.kid).toBe(kid);
      seen += 1;
      return { outcome: 'invalid_session' as const };
    };
    const refuseRevoke = async (input: { kid: string }) => {
      expect(input.kid).toBe(kid);
      seen += 1;
      return { outcome: 'invalid_session' as const, feedEntries: [] };
    };
    const store = fakeAccount({
      listPats: refuse,
      createPat: refuse,
      revokePat: refuseRevoke,
      listBotKeys: refuse,
      createBotKey: refuse,
      revokeBotKey: refuseRevoke,
    });
    const route = (path: string, init: RequestInit & { token?: string; json?: unknown }) =>
      call(request(path, init), deps(store.access));
    const responses = [
      await route('/account/pats', { token }),
      await route('/account/pats', {
        method: 'POST',
        token,
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      await route(`/account/pats/${crypto.randomUUID()}`, { method: 'DELETE', token }),
      await route(`/account/orgs/${ORG}/bot-keys`, { token: botToken }),
      await route(`/account/orgs/${ORG}/bot-keys`, {
        method: 'POST',
        token: botToken,
        json: { name: 'bot', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      await route(`/account/orgs/${ORG}/bot-keys/${crypto.randomUUID()}`, {
        method: 'DELETE',
        token: botToken,
      }),
    ];
    expect(responses.map(response => response.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect(seen).toBe(6);
  });

  it('answers 503 when no key-set shard answers', async () => {
    const keys: AccessTokenKeys = async () => ({ status: 'unavailable' });
    const response = await call(
      request('/account/pats', { token: await accessToken() }),
      deps(unused.access, { keys })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
  });
});

describe('PAT routes', () => {
  it('creates a PAT, shows it once, stores only its hash, and sends the notice', async () => {
    const fake = fakeAccount({ createPat: async () => ({ outcome: 'created', ...created }) });
    const notices: CredentialNotice[] = [];
    const accountDeps = deps(fake.access, {
      notices: async notice => {
        notices.push(notice);
      },
    });
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'ci deploy', scope: KILO_GATEWAY_INFERENCE_SCOPE, expires_in_days: 30 },
      }),
      accountDeps
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = CreatedPatSchema.parse(await response.json());
    expect(isWellFormedSecret('pat', body.token)).toBe(true);
    expect(body).toMatchObject({
      id: created.id,
      audience: KILO_GATEWAY_AUDIENCE,
      last_four: lastFour(body.token),
    });
    const [stored] = fake.calls;
    const expectedHash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.token))
    );
    expect(stored.input).toMatchObject({
      accountId: ACCOUNT,
      grantId: GRANT,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      orgId: null,
      lifetimeDays: 30,
      tokenHash: expectedHash,
    });
    expect(JSON.stringify(stored.input)).not.toContain(body.token);
    await Promise.all(accountDeps.waited);
    expect(notices).toEqual([
      { kind: 'pat_created', accountId: ACCOUNT, credentialId: created.id },
    ]);
  });

  it('refuses a sandbox capability PAT while the rollout names nobody', async () => {
    const fake = fakeAccount({});
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'sandbox', scope: SANDBOX_V1_SCOPES.use },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'access_denied' });
    expect(fake.calls).toHaveLength(0);
  });

  it('mints one sandbox capability PAT for an allowlisted caller', async () => {
    const fake = fakeAccount({ createPat: async () => ({ outcome: 'created', ...created }) });
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'sandbox', scope: SANDBOX_V1_SCOPES.use },
      }),
      deps(fake.access, {
        config: { ...config, sandboxV1EnabledIds: { any: true, ids: new Set() } },
      })
    );
    expect(response.status).toBe(201);
    const body = CreatedPatSchema.parse(await response.json());
    expect(body).toMatchObject({
      audience: 'cloud-agent-next',
      scope: SANDBOX_V1_SCOPES.use,
    });
    expect(fake.calls[0].input).toMatchObject({ scope: SANDBOX_V1_SCOPES.use, orgId: null });
  });

  it('uses 90 days when the request names no lifetime', async () => {
    const fake = fakeAccount({ createPat: async () => ({ outcome: 'created', ...created }) });
    await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(fake.access)
    );
    expect(fake.calls[0].input).toMatchObject({ lifetimeDays: 90 });
  });

  it('answers the RFC 9470 step-up challenge when the gate refuses', async () => {
    const fake = fakeAccount({ createPat: async () => ({ outcome: 'gate_required' }) });
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toMatch(
      /^Bearer error="insufficient_user_authentication", .*max_age="600"$/
    );
  });

  it('answers 429 once the account created 20 PATs in the hour', async () => {
    const fake = fakeAccount({ createPat: async () => ({ outcome: 'rate_limited' }) });
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('3600');
    expect(await response.json()).toMatchObject({ error: 'too_many_requests' });
  });

  it('stops reading a body without a length once it passes 4 KB', async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode(' '.repeat(1024)));
      },
    });
    const response = await call(
      new Request(`${config.endpoints.issuer}/account/pats`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await accessToken()}`,
          'Content-Type': 'application/json',
        },
        body: endless,
      }),
      deps(fakeAccount({}).access)
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_description: 'the body is too large' });
    expect(pulls).toBeLessThan(10);
  });

  it.each([
    ['an unknown scope', { name: 'ci', scope: 'gateway:unknown.read' }, 400, 'invalid_scope'],
    ['a credential scope', { name: 'ci', scope: UTS_PATS_MANAGE_SCOPE }, 400, 'invalid_scope'],
    ['a profile scope', { name: 'ci', scope: 'kilo-api:profile.read' }, 400, 'invalid_scope'],
    ['the retired probe scope', { name: 'ci', scope: 'uts:probe.read' }, 400, 'invalid_scope'],
    [
      'a lifetime over a year',
      { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE, expires_in_days: 366 },
      400,
      'invalid_request',
    ],
    ['an empty name', { name: '  ', scope: KILO_GATEWAY_INFERENCE_SCOPE }, 400, 'invalid_request'],
    [
      'an extra field',
      { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE, audience: 'gateway' },
      400,
      'invalid_request',
    ],
  ])('refuses %s before any statement', async (_name, json, status, error) => {
    const fake = fakeAccount({});
    const response = await call(
      request('/account/pats', { method: 'POST', token: await accessToken(), json }),
      deps(fake.access)
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error });
    expect(fake.calls).toEqual([]);
  });

  it('refuses a PAT for another organization than the token is bound to', async () => {
    const fake = fakeAccount({});
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken({ org: ORG }),
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE, org: crypto.randomUUID() },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'org_mismatch' });
  });

  it('refuses an org-bound PAT for a personal token, before any statement', async () => {
    const fake = fakeAccount({});
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE, org: ORG },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'org_mismatch' });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['uppercase request org', '00000000-0000-4000-8000-000000000ABC', false],
    ['mixed-case request org', '00000000-0000-4000-8000-000000000aBc', false],
    [
      'lowercase request org against uppercase token org',
      '00000000-0000-4000-8000-000000000abc',
      true,
    ],
  ])(
    'accepts %s matching the token org and canonicalizes',
    async (_label, orgInBody, upperToken) => {
      const tokenOrg = upperToken
        ? '00000000-0000-4000-8000-000000000ABC'
        : '00000000-0000-4000-8000-000000000abc';
      const fake = fakeAccount({ createPat: async () => ({ outcome: 'created', ...created }) });
      const response = await call(
        request('/account/pats', {
          method: 'POST',
          token: await accessToken({ org: tokenOrg }),
          json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE, org: orgInBody },
        }),
        deps(fake.access)
      );
      expect(response.status).toBe(201);
      const body = CreatedPatSchema.parse(await response.json());
      expect(body.org).toBe('00000000-0000-4000-8000-000000000abc');
      expect(fake.calls[0].input).toMatchObject({
        orgId: '00000000-0000-4000-8000-000000000abc',
      });
    }
  );

  it('refuses an uppercase distinct org UUID before any statement', async () => {
    const fake = fakeAccount({});
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken({ org: '00000000-0000-4000-8000-000000000abc' }),
        json: {
          name: 'ci',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          org: '00000000-0000-4000-8000-000000000DEF',
        },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'org_mismatch' });
    expect(fake.calls).toEqual([]);
  });

  it('refuses an uppercase org UUID with a personal token before any statement', async () => {
    const fake = fakeAccount({});
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: {
          name: 'ci',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          org: '00000000-0000-4000-8000-000000000ABC',
        },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'org_mismatch' });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['invalid_session', 401],
    ['org_denied', 403],
    ['org_sso_required', 403],
    ['unavailable', 503],
    ['limit_reached', 409],
  ] as const)('answers %s with %i', async (outcome, status) => {
    const fake = fakeAccount({ createPat: async () => ({ outcome }) });
    const response = await call(
      request('/account/pats', {
        method: 'POST',
        token: await accessToken(),
        json: { name: 'ci', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(status);
  });

  it('lists an empty set and a set of PATs', async () => {
    const pat = {
      id: crypto.randomUUID(),
      name: 'ci',
      audience: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      org: null,
      last_four: 'abcd',
      created_at: new Date().toISOString(),
      expires_at: new Date().toISOString(),
      last_used_at: null,
    };
    for (const pats of [[], [pat]]) {
      const fake = fakeAccount({ listPats: async () => ({ outcome: 'listed', pats }) });
      const response = await call(
        request('/account/pats', { token: await accessToken() }),
        deps(fake.access)
      );
      expect(response.status).toBe(200);
      expect(PatListSchema.parse(await response.json())).toEqual({ pats });
    }
  });

  it('revokes idempotently, publishes the feed entry, and answers 404 for no such PAT', async () => {
    const entry = credentialEntry('pat', created.id);
    for (const [outcome, feedEntries, status] of [
      ['revoked', [entry], 204],
      ['already_revoked', [entry], 204],
      ['not_found', [], 404],
      ['invalid_session', [], 401],
    ] as const) {
      const fake = fakeAccount({
        revokePat: async () => ({ outcome, feedEntries: [...feedEntries] }),
      });
      const feed = recordingPublisher();
      const response = await call(
        request(`/account/pats/${created.id}`, { method: 'DELETE', token: await accessToken() }),
        deps(fake.access, { publish: feed.publish })
      );
      expect(response.status).toBe(status);
      expect(fake.calls[0].input).toMatchObject({ patId: created.id, grantId: GRANT });
      expect(feed.batches).toEqual(status === 204 ? [[...feedEntries]] : []);
    }
  });

  it('answers 503 when no feed object took the entry, and the retry finds it revoked', async () => {
    const fake = fakeAccount({
      revokePat: async () => ({
        outcome: 'revoked',
        feedEntries: [credentialEntry('pat', created.id)],
      }),
    });
    const feed = recordingPublisher('unpublished');
    const response = await call(
      request(`/account/pats/${created.id}`, { method: 'DELETE', token: await accessToken() }),
      deps(fake.access, { publish: feed.publish })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(feed.batches).toHaveLength(1);
  });

  it('answers 503 for a retryable store failure and 500 for any other', async () => {
    for (const [failure, status] of [
      ['retryable', 503],
      ['permanent', 500],
    ] as const) {
      const fake = fakeAccount({
        listPats: async () => {
          throw storeFailure(failure);
        },
      });
      const response = await call(
        request('/account/pats', { token: await accessToken() }),
        deps(fake.access)
      );
      expect(response.status).toBe(status);
    }
  });

  it('answers 405 to another method and no route to another path', async () => {
    const fake = fakeAccount({});
    const token = await accessToken();
    expect(
      (await call(request('/account/pats', { method: 'PUT', token }), deps(fake.access))).status
    ).toBe(405);
    expect(
      await handleAccountRequest(request('/account/other'), '/account/other', deps(fake.access))
    ).toBeNull();
  });
});

describe('org bot key routes', () => {
  // Only the web BFF may hold the organization bot-key scope, and only for the organization its
  // token names.
  const botToken = (overrides: Partial<SignableClaims> = {}) =>
    accessToken({
      client_id: 'kilo-web',
      org: ORG,
      scope: UTS_BOT_KEYS_MANAGE_SCOPE,
      ...overrides,
    });

  it('creates a key for the organization in the path', async () => {
    const fake = fakeAccount({ createBotKey: async () => ({ outcome: 'created', ...created }) });
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        method: 'POST',
        token: await botToken(),
        json: { name: 'deploy bot', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(201);
    const body = CreatedBotKeySchema.parse(await response.json());
    expect(isWellFormedSecret('bot_key', body.token)).toBe(true);
    expect(body).toMatchObject({ org: ORG, created_by: ACCOUNT });
    expect(fake.calls[0].input).toMatchObject({ orgId: ORG, accountId: ACCOUNT, lifetimeDays: 90 });
  });

  it('answers 404 bot_user_not_found when the named bot user is not an organization member', async () => {
    const fake = fakeAccount({ createBotKey: async () => ({ outcome: 'bot_user_not_found' }) });
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        method: 'POST',
        token: await botToken(),
        json: {
          name: 'deploy bot',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          bot_user_id: 'bot-sa-11111111-1111-4111-8111-111111111111',
        },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: 'bot_user_not_found',
      error_description: 'the bot user is not an active member of the organization',
    });
  });

  it('answers 404 bot_user_not_found for an OIDC policy whose bot user is absent', async () => {
    const fake = fakeAccount({ createOidcPolicy: async () => ({ outcome: 'bot_user_not_found' }) });
    const response = await call(
      request(`/account/orgs/${ORG}/oidc-policies`, {
        method: 'POST',
        token: await botToken(),
        json: {
          name: 'ci',
          bot_user_id: 'bot-sa-11111111-1111-4111-8111-111111111111',
          issuer: 'https://issuer.example',
          subject_pattern: 'repo:example',
        },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'bot_user_not_found' });
  });

  it('answers 401 insufficient_user_authentication for an OIDC policy without a fresh gate', async () => {
    const fake = fakeAccount({ createOidcPolicy: async () => ({ outcome: 'gate_required' }) });
    const response = await call(
      request(`/account/orgs/${ORG}/oidc-policies`, {
        method: 'POST',
        token: await botToken(),
        json: {
          name: 'ci',
          bot_user_id: `bot-sa-${crypto.randomUUID()}`,
          issuer: 'https://idp.example.com',
          subject_pattern: 'repo:acme/app',
        },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('insufficient_user_authentication');
    expect(await response.json()).toMatchObject({ error: 'insufficient_user_authentication' });
    expect(fake.calls[0]?.input).toMatchObject({
      environment: config.environment,
      orgId: ORG,
      accountId: ACCOUNT,
    });
  });

  it('delivers the credential notice after creating an OIDC policy', async () => {
    const policy = {
      id: crypto.randomUUID(),
      orgId: ORG,
      botUserId: `bot-sa-${crypto.randomUUID()}`,
      name: 'ci',
      issuer: 'https://idp.example.com',
      audience: null,
      subjectPattern: 'repo:acme/app',
      extraClaims: {},
      maxTtlSeconds: 600,
      status: 'active' as const,
      createdBy: ACCOUNT,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    const fake = fakeAccount({ createOidcPolicy: async () => ({ outcome: 'created', policy }) });
    const notices: CredentialNotice[] = [];
    const accountDeps = deps(fake.access, {
      notices: async notice => {
        notices.push(notice);
      },
    });
    const response = await call(
      request(`/account/orgs/${ORG}/oidc-policies`, {
        method: 'POST',
        token: await botToken(),
        json: {
          name: 'ci',
          bot_user_id: policy.botUserId,
          issuer: policy.issuer,
          subject_pattern: policy.subjectPattern,
        },
      }),
      accountDeps
    );
    expect(response.status).toBe(201);
    await Promise.all(accountDeps.waited);
    expect(notices).toEqual([
      { kind: 'oidc_policy_created', accountId: ACCOUNT, credentialId: policy.id },
    ]);
  });

  it('answers 429 once the organization got 20 OIDC policies in the hour', async () => {
    const fake = fakeAccount({ createOidcPolicy: async () => ({ outcome: 'rate_limited' }) });
    const response = await call(
      request(`/account/orgs/${ORG}/oidc-policies`, {
        method: 'POST',
        token: await botToken(),
        json: {
          name: 'ci',
          bot_user_id: `bot-sa-${crypto.randomUUID()}`,
          issuer: 'https://idp.example.com',
          subject_pattern: 'repo:acme/app',
        },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('3600');
    expect(await response.json()).toMatchObject({ error: 'too_many_requests' });
  });

  it('answers 503 until a feed object takes an OIDC policy revoke, and the retry republishes the committed entry', async () => {
    const policyId = crypto.randomUUID();
    const entry = credentialEntry('grant', policyId);
    let revoked = false;
    const fake = fakeAccount({
      revokeOidcPolicy: async () => {
        const outcome = revoked ? 'already_revoked' : 'revoked';
        revoked = true;
        return { outcome, feedEntries: [entry] };
      },
    });
    const revoke = async (publish: AccountDeps['publish']) =>
      await call(
        request(`/account/orgs/${ORG}/oidc-policies/${policyId}`, {
          method: 'DELETE',
          token: await botToken(),
        }),
        deps(fake.access, { publish })
      );

    const down = recordingPublisher('unpublished');
    const unconfirmed = await revoke(down.publish);
    expect(unconfirmed.status).toBe(503);
    expect(unconfirmed.headers.get('Retry-After')).toBe('2');
    expect(down.batches).toEqual([[entry]]);

    const up = recordingPublisher();
    expect((await revoke(up.publish)).status).toBe(204);
    expect(up.batches).toEqual([[entry]]);
  });

  it('answers 404 for an OIDC policy the organization does not hold, publishing nothing', async () => {
    const fake = fakeAccount({
      revokeOidcPolicy: async () => ({ outcome: 'not_found', feedEntries: [] }),
    });
    const feed = recordingPublisher();
    const response = await call(
      request(`/account/orgs/${ORG}/oidc-policies/${crypto.randomUUID()}`, {
        method: 'DELETE',
        token: await botToken(),
      }),
      deps(fake.access, { publish: feed.publish })
    );
    expect(response.status).toBe(404);
    expect(feed.batches).toEqual([]);
  });

  it('always refuses a sandbox capability bot key, even for an allowlisted organization admin', async () => {
    const fake = fakeAccount({});
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        method: 'POST',
        token: await botToken(),
        json: { name: 'deploy bot', scope: SANDBOX_V1_SCOPES.config },
      }),
      deps(fake.access, {
        config: { ...config, sandboxV1EnabledIds: { any: true, ids: new Set() } },
      })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    expect(fake.calls).toHaveLength(0);
  });

  it('answers 429 once the organization got 20 bot keys in the hour', async () => {
    const fake = fakeAccount({ createBotKey: async () => ({ outcome: 'rate_limited' }) });
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        method: 'POST',
        token: await botToken(),
        json: { name: 'deploy bot', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('3600');
  });

  it('refuses a member who is no admin, and a token bound to another organization', async () => {
    const fake = fakeAccount({ listBotKeys: async () => ({ outcome: 'not_org_admin' }) });
    expect(
      (
        await call(
          request(`/account/orgs/${ORG}/bot-keys`, { token: await botToken() }),
          deps(fake.access)
        )
      ).status
    ).toBe(403);
    const bound = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        token: await botToken({ org: crypto.randomUUID() }),
      }),
      deps(fake.access)
    );
    expect(bound.status).toBe(403);
    expect(await bound.json()).toMatchObject({ error: 'org_mismatch' });
    expect(fake.calls).toHaveLength(1);
  });

  it('lists the live keys of each state', async () => {
    const now = new Date().toISOString();
    const fields = {
      org: ORG,
      name: 'bot',
      audience: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      last_four: 'wxyz',
      created_by: ACCOUNT,
      created_at: now,
      expires_at: now,
      last_used_at: null,
    };
    const botKeys = [
      { ...fields, id: crypto.randomUUID(), status: 'active' as const },
      {
        ...fields,
        id: crypto.randomUUID(),
        status: 'flagged' as const,
        flagged_at: now,
        stops_at: now,
      },
      {
        ...fields,
        id: crypto.randomUUID(),
        status: 'kept' as const,
        flagged_at: now,
        kept_by: ACCOUNT,
        kept_at: now,
      },
    ];
    const fake = fakeAccount({ listBotKeys: async () => ({ outcome: 'listed', botKeys }) });
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys`, { token: await botToken() }),
      deps(fake.access)
    );
    expect(BotKeyListSchema.parse(await response.json())).toEqual({ bot_keys: botKeys });
  });

  it('forwards an optional bot_user_id query filter when listing bot keys', async () => {
    const botUserId = `bot-sa-${crypto.randomUUID()}`;
    const fake = fakeAccount({ listBotKeys: async () => ({ outcome: 'listed', botKeys: [] }) });
    const filtered = await call(
      request(`/account/orgs/${ORG}/bot-keys?bot_user_id=${botUserId}`, {
        token: await botToken(),
      }),
      deps(fake.access)
    );
    expect(filtered.status).toBe(200);
    expect(fake.calls[0]).toMatchObject({ method: 'listBotKeys', botUserId });

    const unfiltered = await call(
      request(`/account/orgs/${ORG}/bot-keys`, { token: await botToken() }),
      deps(fake.access)
    );
    expect(unfiltered.status).toBe(200);
    expect(fake.calls[1]).not.toHaveProperty('botUserId');
  });

  it('refuses a create when the caller was demoted or the organization now requires SSO', async () => {
    const demoted = fakeAccount({ createBotKey: async () => ({ outcome: 'not_org_admin' }) });
    const refused = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        method: 'POST',
        token: await botToken(),
        json: { name: 'deploy bot', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(demoted.access)
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'access_denied' });
    const sso = fakeAccount({ createBotKey: async () => ({ outcome: 'org_sso_required' }) });
    const gated = await call(
      request(`/account/orgs/${ORG}/bot-keys`, {
        method: 'POST',
        token: await botToken(),
        json: { name: 'deploy bot', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      }),
      deps(sso.access)
    );
    expect(gated.status).toBe(403);
    expect(await gated.json()).toMatchObject({
      error: 'access_denied',
      error_description: 'the organization requires SSO and this session does not satisfy it',
    });
  });

  it('answers 503 when the live organization check could not read Web', async () => {
    const fake = fakeAccount({ listBotKeys: async () => ({ outcome: 'unavailable' }) });
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys`, { token: await botToken() }),
      deps(fake.access)
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
  });

  it.each([
    ['kept', 204],
    ['not_flagged', 409],
    ['lapsed', 409],
    ['not_found', 404],
    ['not_org_admin', 403],
    ['org_sso_required', 403],
    ['unavailable', 503],
    ['gate_required', 401],
  ] as const)('answers a keep that is %s with %i', async (outcome, status) => {
    const fake = fakeAccount({ keepBotKey: async () => outcome });
    const keyId = crypto.randomUUID();
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys/${keyId}/keep`, {
        method: 'POST',
        token: await botToken(),
      }),
      deps(fake.access)
    );
    expect(response.status).toBe(status);
    expect(fake.calls[0].input).toMatchObject({ orgId: ORG, keyId });
  });

  it('revokes a key and publishes its feed entry', async () => {
    const keyId = crypto.randomUUID();
    const entry = credentialEntry('bot_key', keyId);
    const fake = fakeAccount({
      revokeBotKey: async () => ({ outcome: 'revoked', feedEntries: [entry] }),
    });
    const feed = recordingPublisher();
    const response = await call(
      request(`/account/orgs/${ORG}/bot-keys/${keyId}`, {
        method: 'DELETE',
        token: await botToken(),
      }),
      deps(fake.access, { publish: feed.publish })
    );
    expect(response.status).toBe(204);
    expect(feed.batches).toEqual([[entry]]);
  });

  it('revokes an OIDC policy via revokeResponse: returns 503 on unpublished and 204 on already_revoked retry', async () => {
    const policyId = crypto.randomUUID();
    const entry = credentialEntry('grant', policyId);
    const first = fakeAccount({
      revokeOidcPolicy: async () => ({ outcome: 'revoked', feedEntries: [entry] }),
    });
    const unpublished = recordingPublisher('unpublished');
    const failedPublish = await call(
      request(`/account/orgs/${ORG}/oidc-policies/${policyId}`, {
        method: 'DELETE',
        token: await botToken(),
      }),
      deps(first.access, { publish: unpublished.publish })
    );
    expect(failedPublish.status).toBe(503);
    expect(failedPublish.headers.get('Retry-After')).toBe('2');
    expect(unpublished.batches).toEqual([[entry]]);

    const retry = fakeAccount({
      revokeOidcPolicy: async () => ({ outcome: 'already_revoked', feedEntries: [entry] }),
    });
    const published = recordingPublisher();
    const succeeded = await call(
      request(`/account/orgs/${ORG}/oidc-policies/${policyId}`, {
        method: 'DELETE',
        token: await botToken(),
      }),
      deps(retry.access, { publish: published.publish })
    );
    expect(succeeded.status).toBe(204);
    expect(published.batches).toEqual([[entry]]);
  });
});
