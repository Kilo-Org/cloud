import { timingSafeEqual } from 'node:crypto';
import { encodeBase64Url, UtsFeedIndexSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { withIdentityStore } from './db/client';
import { devMetadataFetcher, devStsCallers } from './dev-clients';
import { DEV_ISSUANCE_OUTBOX_PATH } from './dev-issuance-path';
import {
  type IssuanceFixtureEnv,
  issuanceFixtureOutbox,
  recordFixtureMint,
} from './dev-issuance-receipts';
import { handleDevNoticeRequest } from './dev-notices';
import type { DevUtsFeedDO } from './dev-feed';
import {
  UTS_SIGNER_DO_CLASS,
  doRpcAuthParam,
  mintDoRpcAuth,
  signerRpcIdentity,
} from './dos/rpc-auth';
import { getFeedStub, getLoginRotationStub, getSignerStub } from './dos/stubs';
import { readConfig, type Env, type UtsConfig } from './env';
import { rotationSecretName } from './manager/client';
import { rotationManager } from './manager/key-set';
import { identityStoreBinding } from './grants/binding';
import { handleRequest, type MintOptions } from './http';
import { signerForGrant } from './keys/signer-choice';
import { resetOrgsDirectoryCache, resetSsoAuthorityCache } from './sso-authority/cache';
import {
  DevOrganizationsSchema,
  devOrgsDirectory,
  devSsoAuthority,
  setDevOrganizations,
} from './sso-authority/dev-resolver';
import type { AuthorizationHandoff } from './oauth/authorize';
import { jsonResponse } from './responses';
import { developmentScopes } from './scopes/development-fixtures';
import type { SignInEmail, SignInMailer } from './signin/email/mailer';
import type { ServiceTokenVerifier } from './subjects/service-tokens';
import { deployedStsCallers } from './sts-callers';
import { redeemTicket } from './tickets/routes';
import { ticketAccess } from './tickets/store';
import type { SignerAccess } from './token/mint';

/**
 * Development-only routes and hooks, for the local end-to-end checks. Only `src/dev-index.ts`
 * reaches this module, and only `wrangler.dev.jsonc` uses that entry: its build command fails every
 * Wrangler command but `dev`, so no deploy or version upload can bundle it, and `test/repo` fails
 * any other config that runs it. Each part also
 * stays off unless `UTS_ENVIRONMENT` is `development`, and a token minted here names the
 * development issuer, which no production verifier accepts.
 *
 * `handleDevRequest` never exposes these routes outside `development`: it delegates straight to
 * the deployed `handleRequest`. With `UTS_DEV_REAL_STS === 'true'`, `localStackRequest` runs a
 * deployed-STS local stack whose only reachable development route is the fixture-key-protected
 * `GET /__dev/mail`.
 *
 * * `POST /__dev/sign` signs a caller-supplied claim set through the signer the grant picks.
 * * `POST /__dev/feed/stop` makes one feed object fail every call for a number of seconds
 *   (`src/dev-feed.ts`), for the fail-over check of the local end-to-end run.
 * * `POST /__dev/authority/organizations` replaces the isolate's organization fixture: the SSO
 *   authority and directory a run needs where no Web deployment answers.
 * * The development sign-in hand-off approves every authorization request for one synthetic
 *   account, `DEV_ACCOUNT_ID`, signed in by passkey now, bound to the organization the request
 *   names in `org` (the identity store checks the membership). `dev_decision=deny` on the
 *   authorization request denies it, and a third-party request names its consent in
 *   `dev_consent_id`. The account and any consent must exist in the local identity store. An
 *   authorization request with `dev_handoff=signin` uses the deployed sign-in pages instead, for
 *   the passkey and the provider end-to-end runs.
 * * The OAuth endpoints apply the scope registry plus the development fixture scopes
 *   (`fixture:*`, `src/scopes/development-fixtures.ts`), so the local run has a third-party-safe
 *   scope.
 * * The email sign-in's mail port records each message in the isolate instead of sending it, and
 *   `GET /__dev/mail?to=<address>` answers the newest message for that address (its link and code
 *   are synthetic local values), for the email end-to-end run. It needs no Turnstile check, as it
 *   sends nothing; with the mail settings set (and `SIGNIN_DEV_ENDPOINTS` naming local Mailgun and
 *   Turnstile stand-ins) the entry uses the deployed Mailgun sender and Turnstile check instead.
 * * The notice routes under `/__dev/notices/` and the security view with a development caller
 *   check (`src/dev-notices.ts`).
 * * The `/internal/` routes take a stand-in STS token, `uts-dev-sts:<workload>:<scope>`, for the
 *   subject-operation end-to-end run (`developmentServiceTokens`).
 * * The client metadata fetch of test domains and the stand-in STS token verifier of the broker
 *   exchange, each when its var is set (`src/dev-clients.ts`).
 */
export const DEV_SIGN_PATH = '/__dev/sign';
export const DEV_FEED_STOP_PATH = '/__dev/feed/stop';
export const DEV_MAIL_PATH = '/__dev/mail';
export const DEV_AUTHORITY_FIXTURE_PATH = '/__dev/authority/organizations';

/**
 * `POST /__dev/tickets/redeem` with `{ ticket, audience, purpose, resource }` redeems as the
 * development redeemer `uts-ticket-test`, as its `TicketRedeemer` binding would, for the local
 * end-to-end run, which cannot hold a service binding.
 */
export const DEV_TICKET_REDEEM_PATH = '/__dev/tickets/redeem';
const DevRedeemSchema = z.strictObject({
  ticket: z.unknown(),
  audience: z.unknown(),
  purpose: z.unknown(),
  resource: z.unknown(),
});

async function handleDevTicketRedeem(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig
): Promise<Response> {
  const binding = identityStoreBinding(env);
  const body = DevRedeemSchema.safeParse(await request.json().catch(() => undefined));
  if (request.method !== 'POST' || binding.kind === 'unprovisioned' || !body.success) {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
  const result = await redeemTicket(
    {
      config,
      tickets: ticketAccess(binding.connectionString, ctx, {
        orgs: devOrgsDirectory(),
        sso: devSsoAuthority(),
      }),
    },
    'uts-ticket-test',
    body.data.ticket,
    body.data.audience,
    body.data.purpose,
    body.data.resource
  );
  return jsonResponse(result, result.status === 'redeemed' ? 200 : 400);
}

/**
 * The local organization authority: the isolate's fixture, seeded by
 * `POST /__dev/authority/organizations`, wired like the deployed STS port. `oauthService` memoizes
 * it for the read-only hints and keeps this raw port for the paths that must read Web's current
 * answer.
 */
function devAuthority(env: DevEnv): Pick<MintOptions, 'ssoAuthority' | 'orgsDirectory'> {
  const binding = identityStoreBinding(env);
  if (binding.kind !== 'ready') return {};
  return {
    ssoAuthority: devSsoAuthority(),
    orgsDirectory: devOrgsDirectory(),
  };
}

/** The synthetic account the development hand-off signs in. */
export const DEV_ACCOUNT_ID = 'dev:uts-local';

/**
 * `POST /__dev/manager/write` runs the rotation job's manager steps against the stand-in manager
 * that `MANAGER_BASE_URL` names: it logs in with a login JWT from the manager login key object,
 * creates the secret of a rotation of `uts_app_a` today with a random synthetic value, and
 * describes it. The answer carries only the steps' statuses.
 */
export const DEV_MANAGER_WRITE_PATH = '/__dev/manager/write';

async function devManagerWrite(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const manager = rotationManager(env, config, ctx);
  if (manager === null) return jsonResponse({ error: 'no_manager' }, 400);
  const name = rotationSecretName('uts_app_a', new Date());
  const value = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const created = await manager.createIdentityStoreSecret(name, value);
  const described = await manager.describeIdentityStoreSecret(name);
  return jsonResponse({ name, created, described }, 200);
}

/** `GET /__dev/rotation`: the login rotation object's phase and switch times, without passwords. */
export const DEV_ROTATION_PATH = '/__dev/rotation';

const outbox = new Map<string, SignInEmail>();

const recordingMailer: SignInMailer = async message => {
  outbox.set(message.to, message);
  return 'sent';
};

const DevSignRequestSchema = z.strictObject({
  grantId: z.string().min(1),
  claims: z.unknown(),
});

const DevFeedStopSchema = z.strictObject({
  feed: UtsFeedIndexSchema,
  seconds: z.number().int().min(1).max(300),
});

async function stopFeedObject(request: Request, env: Env, config: UtsConfig): Promise<Response> {
  const body = DevFeedStopSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const until = Date.now() + body.data.seconds * 1000;
  // The local entry exports `DevUtsFeedDO` as `UtsFeedDO` (src/dev-index.ts), so the objects of
  // this namespace have `devStop`; the binding's type names the deployed class.
  const stub = getFeedStub(
    env,
    config,
    body.data.feed
  ) as unknown as DurableObjectStub<DevUtsFeedDO>;
  const result = await stub.devStop(until);
  return jsonResponse({ feed: body.data.feed, result, until }, result === 'stopped' ? 200 : 400);
}

const DEV_STS_TOKEN = /^Bearer uts-dev-sts:([a-z0-9-]{1,64}):([a-z][a-z0-9-]*:[a-z][a-z0-9_.-]*)$/;

/**
 * The development stand-in for the STS token check of the `/internal/` routes: the bearer names
 * its workload and its one scope in clear, and proves nothing. Only this module, which no deploy
 * bundles, passes it; the deployed check is `@kilocode/verify` (src/sts-callers.ts).
 */
export const developmentServiceTokens: ServiceTokenVerifier = async (authorization, scope) => {
  if (authorization === null) return { status: 'missing' };
  const match = DEV_STS_TOKEN.exec(authorization);
  if (match === null) return { status: 'invalid' };
  if (match[2] !== scope) return { status: 'insufficient_scope' };
  return { status: 'verified', workload: match[1] };
};

export const developmentHandoff: AuthorizationHandoff = async (request, pending) => {
  const params = new URL(request.url).searchParams;
  if (params.get('dev_decision') === 'deny') return { status: 'denied' };
  const subject = {
    accountId: DEV_ACCOUNT_ID,
    browserSessionId: null,
    authTime: new Date(),
    provenAuthTime: new Date(),
    amr: ['passkey'] as const,
    orgId: pending.orgHint,
  };
  // The synthetic account has no browser session, so a `kilo-web` request ends `access_denied`;
  // the web BFF's run signs in through the sign-in pages (`dev_handoff=signin`).
  if (pending.client.kind !== 'third_party') {
    return { status: 'approved', approval: { ...subject, clientKind: 'first_party' } };
  }
  const consentId = z.uuid().safeParse(params.get('dev_consent_id'));
  if (!consentId.success) return { status: 'denied' };
  return {
    status: 'approved',
    approval: { ...subject, clientKind: 'third_party', consentId: consentId.data },
  };
};

export type DevEnv = Env &
  IssuanceFixtureEnv & {
    UTS_DEV_REAL_STS?: string;
    UTS_DEV_FIXTURE_HANDOFF?: string;
  };

/**
 * Fixture-key authentication for the real-STS local-stack routes. `UTS_DEV_FIXTURE_HANDOFF` must
 * be exactly 43 base64url characters, and the request must carry `Authorization: Bearer <key>`
 * with that same 43-character value. The values are compared with `timingSafeEqual`; an unset or
 * malformed configured key, a missing or malformed header, and any mismatch reject.
 */
function hasFixtureKey(request: Request, key: string | undefined): boolean {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
    request.headers.get('authorization') ?? ''
  )?.[1];
  return Boolean(
    token &&
    key &&
    /^[A-Za-z0-9_-]{43}$/.test(key) &&
    timingSafeEqual(Buffer.from(token), Buffer.from(key))
  );
}

function recordedMail(searchParams: URLSearchParams): Response {
  const message = outbox.get(searchParams.get('to') ?? '');
  return message === undefined
    ? jsonResponse({ error: 'not_found' }, 404)
    : jsonResponse(message, 200);
}

/**
 * `POST /__dev/authority/organizations` replaces the isolate's organization fixture for the local
 * end-to-end run, which has no Web deployment to ask. The authority caches go with it, so a run
 * that changes a role sees the new answer at once. Synthetic values only, and only in development.
 */
async function handleDevAuthorityFixture(request: Request): Promise<Response> {
  if (request.method !== 'POST') return jsonResponse({ error: 'invalid_request' }, 400);
  const body = DevOrganizationsSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  setDevOrganizations(body.data);
  resetSsoAuthorityCache();
  resetOrgsDirectoryCache();
  return jsonResponse({ organizations: body.data.length }, 200, { 'Cache-Control': 'no-store' });
}

/**
 * The `UTS_DEV_REAL_STS === 'true'` local-stack mode. It runs the deployed request handler with
 * real STS caller verification, while keeping a narrow fixture surface for the local stack:
 *
 * - Every request must have the issuer origin (`config.endpoints.issuer`); any other origin gets
 *   403.
 * - The only reachable development route is `GET /__dev/mail` with a valid fixture key
 *   (`hasFixtureKey`). Every other `/__dev/` path returns 404, including `/__dev/sign`, the
 *   authority fixture, notice routes, issuance outbox, feed stop, ticket redeem, manager write,
 *   and rotation routes.
 * - `/internal/` and other STS-authenticated routes use the deployed `deployedStsCallers`
 *   verifier instead of the `uts-dev-sts` development stand-in. Development-only signer and
 *   authority hooks are absent (`signer: null`, no dev authority), and client metadata fetching
 *   always returns 404.
 *
 * Its authorization hand-off is first-party only. When `x-kilo-local-account` is present, it
 * approves only if all of these hold:
 *
 * - the request carries a valid fixture key;
 * - `x-kilo-local-email` is a valid email whose domain is `example.com`, `example.test`, or a
 *   subdomain of either;
 * - the request has no `pending.orgHint` and its client is not third-party;
 * - the identity store is ready, and the `active_account_matches` function in the
 *   `kilo_dev_fixture` schema confirms that the active account matches the email.
 *
 * Any failed check denies. Without `x-kilo-local-account`, the request falls through to the
 * deployed sign-in pages instead. A fixture approval has `browserSessionId: null` and
 * `clientKind: 'first_party'`, so it cannot approve third-party requests or `confidential_web`
 * (`kilo-web`) browser-session flows; the latter ends `access_denied` because it needs a browser
 * session.
 */
async function localStackRequest(
  request: Request,
  env: DevEnv,
  ctx: ExecutionContext,
  config: UtsConfig
) {
  const url = new URL(request.url);
  if (url.origin !== config.endpoints.issuer) return new Response(null, { status: 403 });
  if (
    url.pathname === DEV_MAIL_PATH &&
    request.method === 'GET' &&
    hasFixtureKey(request, env.UTS_DEV_FIXTURE_HANDOFF)
  ) {
    return recordedMail(url.searchParams);
  }
  if (url.pathname.startsWith('/__dev/')) return new Response(null, { status: 404 });
  return await handleRequest(request, env, ctx, {
    ...deployedStsCallers(config, ctx),
    scopes: developmentScopes,
    signer: null,
    recordingMailer,
    metadataFetcher: async () => new Response(null, { status: 404 }),
    authorizationHandoff: signInPages => async (authorization, pending) => {
      const account = authorization.headers.get('x-kilo-local-account');
      if (account === null) return await signInPages(authorization, pending);
      const email = z.email().safeParse(authorization.headers.get('x-kilo-local-email'));
      if (
        !hasFixtureKey(authorization, env.UTS_DEV_FIXTURE_HANDOFF) ||
        !email.success ||
        !/@(?:[a-z0-9-]+\.)*example\.(?:com|test)$/i.test(email.data) ||
        pending.client.kind === 'third_party' ||
        pending.orgHint != null
      ) {
        return { status: 'denied' };
      }
      const binding = identityStoreBinding(env);
      if (binding.kind !== 'ready') return { status: 'denied' };
      const registered = await withIdentityStore(binding.connectionString, ctx, store =>
        store.maybeOne(
          {
            text: 'SELECT kilo_dev_fixture.active_account_matches($1, $2) AS matches',
            values: [account, email.data],
          },
          z.object({ matches: z.boolean() })
        )
      );
      if (!registered?.matches) return { status: 'denied' };
      return {
        status: 'approved',
        approval: {
          accountId: account,
          browserSessionId: null,
          authTime: new Date(),
          provenAuthTime: new Date(),
          amr: ['passkey'],
          orgId: null,
          clientKind: 'first_party',
        },
      };
    },
  });
}

/**
 * The development entry's fetch handler. Outside `development` it exposes no development routes
 * and delegates straight to the deployed `handleRequest`. In `development`,
 * `UTS_DEV_REAL_STS === 'true'` selects `localStackRequest`; every other development request
 * serves the fixture routes and synthetic sign-in hand-off described above.
 */
export async function handleDevRequest(
  request: Request,
  env: DevEnv,
  ctx: ExecutionContext
): Promise<Response> {
  const config = readConfig(env);
  if (config.environment !== 'development') return await handleRequest(request, env, ctx);
  if (env.UTS_DEV_REAL_STS === 'true') return await localStackRequest(request, env, ctx, config);
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === DEV_ISSUANCE_OUTBOX_PATH && request.method === 'GET') {
    const getOutbox = issuanceFixtureOutbox(env);
    if (getOutbox === null) return jsonResponse({ error: 'not_found' }, 404);
    return jsonResponse(await getOutbox().read(), 200);
  }
  const notices = await handleDevNoticeRequest(request, pathname, env, ctx);
  if (notices !== null) return notices;
  if (pathname === DEV_AUTHORITY_FIXTURE_PATH) {
    return await handleDevAuthorityFixture(request);
  }
  if (pathname === DEV_FEED_STOP_PATH && request.method === 'POST') {
    return await stopFeedObject(request, env, config);
  }
  if (pathname === DEV_MAIL_PATH) return recordedMail(searchParams);
  if (pathname === DEV_TICKET_REDEEM_PATH) {
    return await handleDevTicketRedeem(request, env, ctx, config);
  }
  if (pathname === DEV_MANAGER_WRITE_PATH) {
    return await devManagerWrite(request, env, ctx, config);
  }
  if (pathname === DEV_ROTATION_PATH) {
    const phase = await getLoginRotationStub(env, config).phase();
    return jsonResponse(phase, 200);
  }
  if (pathname !== DEV_SIGN_PATH) {
    // `Kilo-Dev-Signing: unavailable` makes every signer call of the request fail after the grant
    // statement, as a signer object that does not answer would, for the retry check of the local
    // end-to-end run.
    const signer: SignerAccess | null =
      request.headers.get('Kilo-Dev-Signing') === 'unavailable'
        ? async () => ({ status: 'unavailable' })
        : null;
    const stsCallers = devStsCallers(env);
    return await handleRequest(request, env, ctx, {
      authorizationHandoff: signInPages => async (authorization, pending) =>
        new URL(authorization.url).searchParams.get('dev_handoff') === 'signin'
          ? await signInPages(authorization, pending)
          : await developmentHandoff(authorization, pending),
      signer,
      scopes: developmentScopes,
      recordingMailer,
      serviceTokens: developmentServiceTokens,
      botTokenCallers: developmentServiceTokens,
      stsCallers,
      ...devAuthority(env),
      metadataFetcher: devMetadataFetcher(env) ?? ((url, init) => fetch(url, init)),
      runtimeDelegationCallers: async (authorization, scope) => {
        const bearer = authorization?.match(/^Bearer (\S+)$/)?.[1];
        if (stsCallers === null || bearer === undefined) return { status: 'invalid' };
        const checked = await stsCallers(bearer);
        if (checked.status === 'unavailable')
          return { status: 'unavailable', retryAfterSeconds: 2 };
        if (checked.status !== 'verified' || checked.caller.scope !== scope)
          return { status: 'invalid' };
        return { status: 'verified', workload: checked.caller.workload };
      },
      recordMintCompletion: recordFixtureMint(env, ctx),
    });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const body = DevSignRequestSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const signer = signerForGrant(body.data.grantId);
  const auth = doRpcAuthParam(
    await mintDoRpcAuth(env, config, ctx, {
      class: UTS_SIGNER_DO_CLASS,
      method: 'sign',
      object: signerRpcIdentity(config, signer),
    })
  );
  if (auth === 'unavailable') return jsonResponse({ error: 'temporarily_unavailable' }, 503);
  const result = await getSignerStub(env, config, signer).sign(body.data.claims, auth);
  if (result.status === 'refused') return jsonResponse({ error: result.reason }, 400);
  if (result.status === 'unavailable')
    return jsonResponse({ error: 'temporarily_unavailable' }, 503);
  if (result.status === 'misconfigured') return jsonResponse({ error: 'server_error' }, 500);
  return jsonResponse({ signer, kid: result.kid, token: result.token }, 200);
}
