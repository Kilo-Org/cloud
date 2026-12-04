/**
 * Local end-to-end run of the provider, SSO and email sign-in against
 * `wrangler dev -c wrangler.dev.jsonc`, the local identity store and three stand-in providers this
 * script serves on loopback ports: an
 * OpenID Connect provider (as Google, and as Apple with `form_post` and its ES256 client secret), a
 * GitHub-style OAuth provider, and a WorkOS-style SSO provider. The script acts as the browser: it
 * follows each redirect by hand and keeps the cookies.
 *
 * 1. Google, GitHub and WorkOS SSO each sign in on the CLI's authorization request, which then
 *    issues a code, and the code buys DPoP-bound tokens: sign-in -> code -> token.
 * 2. Apple posts its callback (`form_post`) from its own site.
 * 3. Email: five wrong codes lock the code but not its link; a new email's code signs in, and the
 *    link of another signs in after its confirmation page.
 * 4. Linking refusals: an address GitHub did not verify, SSO with the address of an existing
 *    account, a link without a tier A pass, an address of a domain that requires SSO; and a link
 *    with a tier A pass of the session, which succeeds.
 * 4b. Anonymous starts from one client address: the 11th in a minute is refused with 429.
 * 5. The audit rows of the run name no token, code, binder or address.
 *
 * Synthetic data only: every key and secret is generated for the run, written to a 0600
 * `.dev.vars.local` that `wrangler dev --env-file` reads and the run deletes, and never printed.
 *
 *   UTS_E2E_ADMIN_URL   admin login to the identity-store database (loopback only)
 *   UTS_E2E_APP_URL     app login to the same database, for the Worker's Hyperdrive binding
 *   UTS_E2E_PORT        first of the run's ports (default 9000): Worker, inspector, then the
 *                       three stand-in providers at +3, +4 and +5
 *   UTS_E2E_GUIDED=on  run only the guided migration and exact-subject intake arm
 *
 * The Worker's PAT and replica bindings take their local URLs from the environment, as for any
 * `wrangler dev -c wrangler.dev.jsonc` (README, "Local development").
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  GuidedClaimAnswerSchema,
  GuidedStartAnswerSchema,
  GuidedResumePrepareAnswerSchema,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  TokenExchangeResponseSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_GRANT_TYPES,
  UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
  UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
  UTS_REFRESH_TOKEN_TYPE_URN,
  TokenResponseSchema,
  UtsAccessTokenClaimsSchema,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_ENDPOINTS,
  UTS_GUIDED_CLAIM_PATH,
  UTS_GUIDED_CLAIM_SCOPE,
  UTS_GUIDED_START_PATH,
  UTS_GUIDED_START_SCOPE,
  UTS_GUIDED_PREVIOUS_PATH,
  UTS_GUIDED_RESUME_PATH,
  UTS_GUIDED_RESUME_PREPARE_PATH,
  UTS_GUIDED_RESUME_SCOPE,
  UTS_GUIDED_WEB_PATH,
  UTS_GUIDED_WEB_RETURN_PATH,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import {
  SignJWT,
  calculateJwkThumbprint,
  decodeJwt,
  exportJWK,
  exportPKCS8,
  createRemoteJWKSet,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import pg from 'pg';
import { z } from 'zod';
import { isLoopbackHost } from './connection';

const adminUrl = z.url().parse(process.env.UTS_E2E_ADMIN_URL);
const appUrl = z.url().parse(process.env.UTS_E2E_APP_URL);
for (const url of [adminUrl, appUrl]) {
  if (!isLoopbackHost(new URL(url)))
    throw new Error('the end-to-end run uses a local database only');
}
const PORT = z.coerce
  .number()
  .int()
  .positive()
  .parse(process.env.UTS_E2E_PORT ?? '9000');
const base = `http://127.0.0.1:${PORT}`;
const issuer = UTS_ENDPOINTS.development.issuer;
const OIDC = `http://127.0.0.1:${PORT + 3}`;
const GITHUB = `http://127.0.0.1:${PORT + 4}`;
const WORKOS = `http://127.0.0.1:${PORT + 5}`;
const WEB = `http://localhost:${PORT + 2}`;
const GUIDED = process.env.UTS_E2E_GUIDED === 'on';
const MOBILE_MODE = process.env.UTS_E2E_MOBILE_SELECTED;
const MOBILE_SELECTED = MOBILE_MODE === 'on' || MOBILE_MODE === 'off';
const MCP_SELECTED = process.env.UTS_E2E_MCP_SELECTED === 'on';
const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const CLI_REDIRECT = 'http://127.0.0.1:4100/callback';
const EXTENSION_REDIRECT = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
/** Scopes the registry gives the CLI. */
const SCOPES = 'session-sync:grants.exchange event-service:events.subscribe';
const SSO_DOMAIN = `e2e-${randomBytes(3).toString('hex')}.example.org`;
const SSO_CONNECTION = `conn_${randomBytes(6).toString('hex')}`;
const REQUIRED_DOMAIN = `required-${randomBytes(3).toString('hex')}.example.org`;

/** Every credential and address the run handles; none may appear in an audit row. */
const secrets: string[] = [];
const keep = <T extends string>(value: T): T => {
  secrets.push(value);
  return value;
};
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const b64 = (value: Buffer) => value.toString('base64url');

function log(step: string, detail: unknown) {
  console.log(`${step.padEnd(44)} ${JSON.stringify(detail)}`);
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`check failed: ${message}`);
}

// ---------------------------------------------------------------------------------------------
// The browser: a cookie jar for the Worker's origin, and redirects followed by hand. The Worker
// names its own origin as the issuer (http://localhost:8800); requests to it go to `base`.

const jar = new Map<string, string>();

/**
 * Every cookie the Worker sets is a `__Host-` cookie with `Max-Age` and no `Expires`, so the
 * joined `Set-Cookie` header splits safely before each `__Host-` name.
 */
function storeCookies(response: Response) {
  const joined = response.headers.get('Set-Cookie');
  for (const header of joined === null ? [] : joined.split(/,\s*(?=__Host-)/)) {
    const [pair, ...attributes] = header.split(';');
    const index = pair.indexOf('=');
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    const expired = attributes.some(attribute => attribute.trim().toLowerCase() === 'max-age=0');
    if (expired) jar.delete(name);
    else jar.set(name, keep(value));
  }
}

/** The URL a continue page (the answer to an SSO start form) navigates to. */
async function continueTarget(response: Response): Promise<string> {
  const html = await response.text();
  const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1];
  if (target === undefined) throw new Error(`no continue target (status ${response.status})`);
  return target.replaceAll('&amp;', '&');
}

function toWorker(url: string): URL {
  const target = new URL(url, base);
  if (target.origin === issuer) return new URL(`${target.pathname}${target.search}`, base);
  return target;
}

/**
 * The client address each request carries (`CF-Connecting-IP`, TEST-NET-3): a new one per request,
 * so the anonymous write limit sees one writer only where a step pins `pinnedAddress`.
 */
let pinnedAddress: string | null = null;
let addressCount = 0;

async function browse(url: string, init: RequestInit = {}): Promise<Response> {
  const target = toWorker(url);
  const headers = new Headers(init.headers);
  if (target.origin === base) {
    addressCount += 1;
    headers.set('CF-Connecting-IP', pinnedAddress ?? `203.0.113.${(addressCount % 250) + 1}`);
  }
  if (target.origin === base && jar.size > 0) {
    headers.set('Cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
  }
  const response = await fetch(target, { ...init, headers, redirect: 'manual' });
  if (target.origin === base) storeCookies(response);
  return response;
}

/** Follows redirects until a response is not one, or `stop` matches the next location. */
async function follow(url: string, stop: (location: URL) => boolean, init?: RequestInit) {
  let response = await browse(url, init);
  for (let hop = 0; hop < 10; hop += 1) {
    const location = response.headers.get('Location');
    if (response.status < 300 || response.status >= 400 || location === null) return { response };
    const next = new URL(location, toWorker(url));
    if (stop(next)) return { response, location: next };
    response = await browse(next.toString());
  }
  throw new Error('too many redirects');
}

function formPost(fields: Record<string, string>, origin = base): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin },
    body: new URLSearchParams(fields).toString(),
  };
}

// ---------------------------------------------------------------------------------------------
// Stand-in providers. Each authorization request takes the identity queued for it.

type Identity = { subject: string; email: string; verified: boolean };
const queued: Identity[] = [];
type Grant = {
  identity: Identity;
  redirectUri: string;
  challenge: string | null;
  nonce: string | null;
  clientId: string;
};
const grants = new Map<string, Grant>();
const tokenCalls: string[] = [];

async function readBody(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(z.instanceof(Buffer).parse(chunk));
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

function authorize(url: URL, response: ServerResponse) {
  const identity = queued.shift();
  if (identity === undefined) return json(response, 500, { error: 'no identity queued' });
  const code = randomBytes(16).toString('hex');
  grants.set(code, {
    identity,
    redirectUri: url.searchParams.get('redirect_uri') ?? '',
    challenge: url.searchParams.get('code_challenge'),
    nonce: url.searchParams.get('nonce'),
    clientId: url.searchParams.get('client_id') ?? '',
  });
  const state = url.searchParams.get('state') ?? '';
  if (url.searchParams.get('response_mode') === 'form_post') {
    // Apple answers with a page that posts the code to the redirect URI; the run posts it.
    return json(response, 200, { action: url.searchParams.get('redirect_uri'), code, state });
  }
  const back = new URL(url.searchParams.get('redirect_uri') ?? '');
  back.searchParams.set('code', code);
  back.searchParams.set('state', state);
  response.writeHead(302, { Location: back.toString() });
  response.end();
}

/** The code's grant when the client, redirect URI and PKCE verifier match; null otherwise. */
function redeem(form: URLSearchParams, clientId: string): Grant | null {
  const grant = grants.get(form.get('code') ?? '');
  grants.delete(form.get('code') ?? '');
  if (grant === undefined || grant.clientId !== clientId) return null;
  if (form.get('redirect_uri') !== null && form.get('redirect_uri') !== grant.redirectUri)
    return null;
  if (grant.challenge !== null) {
    const verifier = form.get('code_verifier') ?? '';
    if (b64(sha256(verifier)) !== grant.challenge) return null;
  }
  return grant;
}

async function main() {
  const idp = await generateKeyPair('RS256', { extractable: true });
  const idpJwk = { ...(await exportJWK(idp.publicKey)), kid: 'e2e-idp', alg: 'RS256', use: 'sig' };
  const apple = await generateKeyPair('ES256', { extractable: true });
  const sts = MCP_SELECTED ? await generateKeyPair('EdDSA', { extractable: true }) : null;
  const stsJwk = sts && { ...(await exportJWK(sts.publicKey)), kid: 'e2e-sts', alg: 'EdDSA' };
  const settings = {
    googleSecret: keep(randomBytes(24).toString('base64url')),
    githubSecret: keep(randomBytes(24).toString('base64url')),
    workosKey: keep(`sk_test_${randomBytes(24).toString('hex')}`),
    hashKey: keep(randomBytes(32).toString('base64url')),
  };

  const oidcServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', OIDC);
    if (url.pathname === '/authorize') return authorize(url, response);
    if (url.pathname === '/jwks') return json(response, 200, { keys: [idpJwk] });
    if (url.pathname !== '/token' || request.method !== 'POST') return json(response, 404, {});
    const form = await readBody(request);
    const clientId = form.get('client_id') ?? '';
    tokenCalls.push(clientId);
    if (clientId === 'e2e-apple') {
      // Sign in with Apple: the client secret is an ES256 JWT of the team, for the services id.
      try {
        await jwtVerify(form.get('client_secret') ?? '', apple.publicKey, {
          issuer: 'E2ETEAM',
          subject: 'e2e-apple',
          audience: 'https://appleid.apple.com',
          maxTokenAge: '6m',
        });
      } catch {
        return json(response, 401, { error: 'invalid_client' });
      }
    } else if (form.get('client_secret') !== settings.googleSecret) {
      return json(response, 401, { error: 'invalid_client' });
    }
    const grant = redeem(form, clientId);
    if (grant === null) return json(response, 400, { error: 'invalid_grant' });
    const idToken = await new SignJWT({
      nonce: grant.nonce,
      email: grant.identity.email,
      email_verified:
        clientId === 'e2e-apple' ? String(grant.identity.verified) : grant.identity.verified,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'e2e-idp' })
      .setIssuer(OIDC)
      .setSubject(grant.identity.subject)
      .setAudience(clientId)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(idp.privateKey);
    json(response, 200, { access_token: randomBytes(16).toString('hex'), id_token: idToken });
  });

  const githubTokens = new Map<string, Identity>();
  const githubServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', GITHUB);
    if (url.pathname === '/login/oauth/authorize') return authorize(url, response);
    if (url.pathname === '/login/oauth/access_token') {
      const form = await readBody(request);
      if (form.get('client_secret') !== settings.githubSecret) {
        return json(response, 200, { error: 'incorrect_client_credentials' });
      }
      const grant = redeem(form, form.get('client_id') ?? '');
      if (grant === null) return json(response, 200, { error: 'bad_verification_code' });
      const accessToken = randomBytes(16).toString('hex');
      githubTokens.set(accessToken, grant.identity);
      return json(response, 200, { access_token: accessToken, token_type: 'bearer' });
    }
    const identity = githubTokens.get((request.headers.authorization ?? '').replace('Bearer ', ''));
    if (identity === undefined || request.headers['user-agent'] === undefined) {
      return json(response, 401, { message: 'Bad credentials' });
    }
    if (url.pathname === '/api/user') return json(response, 200, { id: Number(identity.subject) });
    if (url.pathname === '/api/user/emails') {
      return json(response, 200, [
        { email: identity.email, verified: identity.verified, primary: true },
      ]);
    }
    json(response, 404, {});
  });

  const workosServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', WORKOS);
    if (url.pathname === '/sts-jwks' && stsJwk !== null) {
      return json(response, 200, { keys: [stsJwk] });
    }
    if (url.pathname === '/sso/authorize') {
      if (url.searchParams.get('connection') !== SSO_CONNECTION) {
        return json(response, 400, { error: 'unknown connection' });
      }
      return authorize(url, response);
    }
    if (url.pathname !== '/sso/token') return json(response, 404, {});
    const form = await readBody(request);
    if (form.get('client_secret') !== settings.workosKey) return json(response, 401, {});
    const grant = redeem(form, form.get('client_id') ?? '');
    if (grant === null) return json(response, 400, { error: 'invalid_grant' });
    const beforeResponse = beforeWorkosResponse;
    beforeWorkosResponse = undefined;
    await beforeResponse?.();
    json(response, 200, {
      access_token: randomBytes(16).toString('hex'),
      profile: {
        id: grant.identity.subject,
        connection_id: SSO_CONNECTION,
        organization_id: 'org_e2e',
        email: grant.identity.email,
      },
    });
  });

  for (const [server, port] of [
    [oidcServer, PORT + 3],
    [githubServer, PORT + 4],
    [workosServer, PORT + 5],
  ] as const) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.listen(port, '127.0.0.1', resolve);
    await promise;
  }

  const vars = {
    SIGNIN_GOOGLE_CLIENT_ID: 'e2e-google',
    UTS_BROWSER_SESSIONS: GUIDED ? 'on' : 'off',
    ...(MOBILE_SELECTED
      ? {
          UTS_MOBILE_ORG_PENDING_INTERACTIONS_MODE: MOBILE_MODE === 'on' ? 'on' : 'off',
          HOME_WIDGET_GRANT_ENABLED: 'true',
        }
      : {}),
    ...(MCP_SELECTED
      ? {
          UTS_MCP_ORG_PENDING_INTERACTIONS_MODE: 'on',
          DEV_STS_JWKS_URL: `${WORKOS}/sts-jwks`,
        }
      : {}),
    ...(GUIDED
      ? {
          SIGNIN_LINKEDIN_CLIENT_ID: 'e2e-linkedin',
          UTS_GUIDED_WEB_ORIGIN: WEB,
          UTS_EXTENSION_REDIRECT_URIS: EXTENSION_REDIRECT,
          UTS_AUTHORITY_SYNC_MODE: 'on',
        }
      : {}),
    SIGNIN_APPLE_ENABLED: 'true',
    SIGNIN_APPLE_CLIENT_ID: 'e2e-apple',
    SIGNIN_APPLE_TEAM_ID: 'E2ETEAM',
    SIGNIN_APPLE_KEY_ID: 'E2EKEY',
    SIGNIN_GITHUB_CLIENT_ID: 'e2e-github',
    SIGNIN_WORKOS_CLIENT_ID: 'client_e2e',
    // The runtime secrets, as the local bundle a development run reads in place of STS.
    UTS_LOCAL_SECRETS: JSON.stringify({
      SIGNIN_GOOGLE_CLIENT_SECRET: settings.googleSecret,
      ...(GUIDED ? { SIGNIN_LINKEDIN_CLIENT_SECRET: settings.googleSecret } : {}),
      SIGNIN_APPLE_PRIVATE_KEY: await exportPKCS8(apple.privateKey),
      SIGNIN_GITHUB_CLIENT_SECRET: settings.githubSecret,
      SIGNIN_WORKOS_API_KEY: settings.workosKey,
      SIGNIN_EMAIL_HASH_KEY: settings.hashKey,
    }),
    SIGNIN_DEV_ENDPOINTS: JSON.stringify({
      oidc: Object.fromEntries(
        (GUIDED ? ['google', 'apple', 'linkedin'] : ['google', 'apple']).map(provider => [
          provider,
          {
            issuers: [OIDC],
            authorization: `${OIDC}/authorize`,
            token: `${OIDC}/token`,
            jwks: `${OIDC}/jwks`,
          },
        ])
      ),
      github: {
        authorization: `${GITHUB}/login/oauth/authorize`,
        token: `${GITHUB}/login/oauth/access_token`,
        api: `${GITHUB}/api`,
      },
      workos: { authorization: `${WORKOS}/sso/authorize`, token: `${WORKOS}/sso/token` },
    }),
  };
  writeFileSync(
    '.dev.vars.local',
    Object.entries(vars)
      .map(([name, value]) => `${name}='${value}'`)
      .join('\n'),
    { mode: 0o600 }
  );

  const worker: ChildProcess = spawn(
    './node_modules/.bin/wrangler',
    [
      'dev',
      '-c',
      'wrangler.dev.jsonc',
      '--env-file',
      '.dev.vars.local',
      '--port',
      String(PORT),
      '--inspector-port',
      String(PORT + 1),
      '--persist-to',
      `/tmp/uts-signin-e2e-${PORT}`,
      '--var',
      `WEBAUTHN_ORIGINS:http://localhost:${PORT}`,
    ],
    {
      env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: appUrl },
      stdio: ['ignore', 'ignore', 'pipe'],
    }
  );
  const feed =
    MOBILE_SELECTED || MCP_SELECTED
      ? spawn(
          './node_modules/.bin/wrangler',
          [
            'dev',
            '--env',
            'local',
            '--port',
            String(PORT + 6),
            '--inspector-port',
            String(PORT + 7),
            '--persist-to',
            `/tmp/uts-signin-e2e-${PORT}`,
          ],
          { cwd: '../uts-feed', stdio: 'ignore' }
        )
      : null;
  const admin = new pg.Client({ connectionString: adminUrl });
  try {
    for (let attempt = 0; ; attempt += 1) {
      const ready = await fetch(`${base}/.well-known/oauth-authorization-server`).catch(() => null);
      if (ready?.ok) break;
      if (attempt > 90) throw new Error('wrangler dev did not start');
      await sleep(1000);
    }
    await admin.connect();
    await admin.query('SET ROLE uts_owner');
    if (sts !== null) {
      await runMcpSelected(admin, async workload =>
        new SignJWT({
          client_id: workload,
          req: workload,
          scope: UTS_TOKEN_EXCHANGE_STS_SCOPE,
          env: 'staging',
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'e2e-sts', typ: 'at+jwt' })
          .setIssuer('http://localhost:8825')
          .setSubject(`service:${workload}`)
          .setAudience('uts')
          .setJti(randomUUID())
          .setIssuedAt()
          .setExpirationTime('4m')
          .sign(sts.privateKey)
      );
    } else if (MOBILE_SELECTED) await runMobileSelected(admin);
    else if (GUIDED) await runGuided(admin);
    else await run(admin);
  } finally {
    worker.kill('SIGTERM');
    feed?.kill('SIGTERM');
    rmSync('.dev.vars.local', { force: true });
    for (const server of [oidcServer, githubServer, workosServer]) server.close();
    await admin.end().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------

async function dpop() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  return {
    jkt: await calculateJwkThumbprint(jwk, 'sha256'),
    proof: (path = '/token') =>
      new SignJWT({
        jti: randomUUID(),
        htm: 'POST',
        htu: issuer + path,
        iat: Math.floor(Date.now() / 1000),
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk })
        .sign(privateKey),
  };
}

const TokenSchema = z.looseObject({
  access_token: z.string(),
  refresh_token: z.string(),
  issued_tokens: z.array(z.object({ access_token: z.string(), audience: z.string() })),
});

/** A CLI authorization request on the sign-in pages: its URL, PKCE verifier and DPoP key. */
type CliAuthorization = {
  url: string;
  verifier: string;
  key: { jkt: string; proof: (path?: string) => Promise<string> };
};

async function cliAuthorization(): Promise<CliAuthorization> {
  const verifier = keep(randomBytes(32).toString('base64url'));
  const key = await dpop();
  const url = new URL('/authorize', issuer);
  for (const [name, value] of Object.entries({
    client_id: 'kilo-cli',
    redirect_uri: CLI_REDIRECT,
    response_type: 'code',
    scope: SCOPES,
    code_challenge: b64(sha256(verifier)),
    code_challenge_method: 'S256',
    dpop_jkt: key.jkt,
    state: randomUUID(),
    dev_handoff: 'signin',
  })) {
    url.searchParams.set(name, value);
  }
  return { url: url.toString(), verifier, key };
}

/**
 * The code the authorization request ends in, once the browser holds a session. The CLI's
 * loopback request first shows the confirm page (RFC 8252 section 8.6); its same-origin POST of
 * the same URL gives the code.
 */
async function codeOf(authorizeUrl: string, redirect = CLI_REDIRECT): Promise<string> {
  const shown = await browse(authorizeUrl);
  const html = await shown.text();
  const title = /<title>([^<]*)<\/title>/.exec(html)?.[1];
  const confirmation = /name="confirmation" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1];
  check(shown.status === 200 && title === 'Continue to the app', 'the confirm page');
  const response = await browse(authorizeUrl, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: confirmation === undefined ? '' : new URLSearchParams({ confirmation }),
  });
  const location = new URL(response.headers.get('Location') ?? '');
  check(response.status === 302 && location.href.split('?')[0] === redirect, 'code redirect');
  check(location.searchParams.get('iss') === issuer, 'iss in the authorization response');
  check(
    location.searchParams.get('state') === new URL(authorizeUrl).searchParams.get('state'),
    'exact client state in authorization response'
  );
  return keep(location.searchParams.get('code') ?? '');
}

/** Exchanges the code for DPoP-bound tokens and returns the access token's claims. */
async function tokensOf(code: string, cli: CliAuthorization) {
  const response = await fetch(`${base}/token`, {
    method: 'POST',
    headers: { DPoP: await cli.key.proof() },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: CLI_REDIRECT,
      client_id: 'kilo-cli',
      code_verifier: cli.verifier,
    }),
  });
  check(response.status === 200, `token status ${response.status}`);
  const tokens = TokenSchema.parse(await response.json());
  keep(tokens.refresh_token);
  for (const issued of tokens.issued_tokens) keep(issued.access_token);
  return { claims: decodeJwt(tokens.access_token), count: tokens.issued_tokens.length };
}

/** The sign-in page link of a provider on the authorization request's page. */
async function providerLink(authorizeUrl: string, provider: string): Promise<string> {
  const page = await browse(authorizeUrl);
  const html = await page.text();
  const match = new RegExp(`href="(/signin/oauth/${provider}/start\\?[^"]+)"`).exec(html);
  check(page.status === 200 && match !== null, `sign-in page lists ${provider}`);
  return (match?.[1] ?? '').replaceAll('&amp;', '&');
}

/** Signs in through a redirect provider and returns the response of the Worker's callback. */
async function providerSignIn(startUrl: string): Promise<Response> {
  const { location } = await follow(startUrl, next => next.pathname.endsWith('/callback'));
  check(location !== undefined, 'provider redirected back');
  return await browse(location?.toString() ?? '');
}

async function sessionOf(accountEmail: string) {
  const result = await adminClient.query<{ account_id: string; session_id: string; amr: string[] }>(
    `SELECT session.account_id, session.id AS session_id, session.amr::text[] AS amr
     FROM uts.browser_sessions AS session JOIN uts.accounts AS account ON account.id = session.account_id
     WHERE account.primary_email = $1 ORDER BY session.created_at DESC LIMIT 1`,
    [accountEmail]
  );
  return result.rows[0];
}

let adminClient: pg.Client;
let beforeWorkosResponse: (() => Promise<void>) | undefined;

async function runGuided(admin: pg.Client) {
  const legacyEmail = keep(`legacy-${randomUUID()}@example.test`);
  const providerEmail = keep(`new-provider-${randomUUID()}@example.test`);
  const subject = keep(`new-linkedin-${randomUUID()}`);
  const appUserId = randomUUID();
  const intent = randomUUID();
  const identity = { subject, email: providerEmail, verified: true };
  const internal = (path: string, scope: string, body: unknown, workload = 'web') =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer uts-dev-sts:${workload}:${scope}`,
      },
      body: JSON.stringify(body),
    });
  const completionTokenOf = async (response: Response, expectedFlow?: string) => {
    const html = await response.text();
    check(
      response.status === 200 &&
        response.headers.get('Referrer-Policy') === 'strict-origin' &&
        response.headers.get('Location') === null &&
        html.includes(`action="${WEB}${UTS_GUIDED_WEB_RETURN_PATH}"`) &&
        !html.includes(subject) &&
        !html.includes(providerEmail),
      'callback submits a form to the fixed Web origin without profile data'
    );
    check(
      expectedFlow === undefined
        ? !html.includes('name="flow_id"')
        : html.includes(`name="flow_id" value="${expectedFlow}"`),
      'callback selects only the exact flow that launched it'
    );
    const token = /name="completion_token" value="([A-Za-z0-9_-]{43})"/.exec(html)?.[1];
    if (token === undefined) throw new Error('no browser completion token');
    return keep(token);
  };

  async function flowIdOf(response: Response) {
    check(response.status === 409, `guided intake status ${response.status}`);
    const href = /href="([^"]+)"[^>]*>Use previous sign-in<\/a>/.exec(await response.text())?.[1];
    if (href === undefined) throw new Error('guidance has no Web link');
    const target = new URL(href);
    check(
      target.origin === WEB &&
        target.pathname === UTS_GUIDED_WEB_PATH &&
        target.searchParams.size === 1,
      'unknown sign-in gets fixed Web guidance and only a flow selector'
    );
    return z.uuid().parse(target.searchParams.get('flow'));
  }
  const cli = await cliAuthorization();
  const other = new URL((await cliAuthorization()).url);
  other.searchParams.set('client_id', 'kilo-extension');
  other.searchParams.set('redirect_uri', EXTENSION_REDIRECT);
  other.searchParams.set('resource', 'http://localhost:3000');
  other.searchParams.set('scope', 'kilo-api:profile.read');
  const otherUrl = other.toString();
  queued.push({ ...identity, email: legacyEmail });
  const flowId = await flowIdOf(await providerSignIn(await providerLink(cli.url, 'linkedin')));
  queued.push({ ...identity, email: legacyEmail });
  const otherFlow = await flowIdOf(await providerSignIn(await providerLink(otherUrl, 'linkedin')));
  check(
    flowId !== otherFlow && !jar.has('__Host-uts_session'),
    'same browser has two distinct sign-in flows and no session'
  );
  const early = await browse(`${UTS_GUIDED_RESUME_PATH}?flow=${flowId}`, {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  check(
    early.status === 405 && early.headers.get('Set-Cookie') === null,
    'cross-site GET cannot spend a pending browser continuation'
  );

  const startBody = {
    intent_id: intent,
    flow_id: flowId,
    provider: 'linkedin',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  check(
    (await internal(UTS_GUIDED_START_PATH, UTS_GUIDED_START_SCOPE, startBody, 'other')).status ===
      403,
    'non-Web start refused'
  );
  check(
    (await internal(UTS_GUIDED_START_PATH, UTS_GUIDED_CLAIM_SCOPE, startBody)).status === 403,
    'claim scope cannot start'
  );
  const started = await internal(UTS_GUIDED_START_PATH, UTS_GUIDED_START_SCOPE, startBody);
  check(started.status === 200, `guided start status ${started.status}`);
  const launch = GuidedStartAnswerSchema.parse(await started.json());
  keep(launch.launch_token);
  check(
    launch.registration === 'e2e-linkedin' && new URL(launch.launch_url).search === '',
    'launch binds exact registration without query data'
  );
  const launchForm = { launch_token: launch.launch_token, flow_id: flowId };
  check(
    (await fetch(toWorker(launch.launch_url), formPost(launchForm, WEB))).status === 400,
    'a copied launch form in another browser cannot advance the original flow'
  );
  check(
    (await browse(launch.launch_url, formPost(launchForm, 'http://localhost:1'))).status === 403,
    'foreign Origin cannot launch'
  );
  const sent = await browse(launch.launch_url, formPost(launchForm, WEB));
  check(sent.status === 200, `launch form status ${sent.status}`);
  const providerUrl = await continueTarget(sent);
  check(
    !providerUrl.includes(launch.launch_token),
    'provider never receives the launch credential'
  );
  check(
    (await browse(launch.launch_url, formPost(launchForm, WEB))).status === 400,
    'launch is one use'
  );

  queued.push(identity);
  const authorization = await browse(providerUrl);
  const callback = authorization.headers.get('Location');
  if (callback === null) throw new Error('stand-in provided no callback');
  const calls = tokenCalls.length;
  const foreign = await fetch(toWorker(callback), { redirect: 'manual' });
  check(
    foreign.status === 400 && tokenCalls.length === calls,
    'other browser callback refused before token exchange'
  );
  const result = await browse(callback);
  const completionToken = await completionTokenOf(result, flowId);
  check(!jar.has('__Host-uts_session'), 'reconnect minted no UTS session');
  const missing = await internal(UTS_GUIDED_CLAIM_PATH, UTS_GUIDED_CLAIM_SCOPE, {
    intent_id: intent,
  });
  check(missing.status === 400, 'the bare intent cannot claim a completed round trip');
  const wrong = await internal(UTS_GUIDED_CLAIM_PATH, UTS_GUIDED_CLAIM_SCOPE, {
    intent_id: intent,
    completion_token: b64(randomBytes(32)),
  });
  check(
    GuidedClaimAnswerSchema.parse(await wrong.json()).status === 'invalid_receipt',
    'another browser receipt is refused'
  );
  const claimed = await internal(UTS_GUIDED_CLAIM_PATH, UTS_GUIDED_CLAIM_SCOPE, {
    intent_id: intent,
    completion_token: completionToken,
  });
  check(claimed.status === 200, `guided claim status ${claimed.status}`);
  const observation = GuidedClaimAnswerSchema.parse(await claimed.json());
  if (observation.status !== 'verified') throw new Error('no verified guided observation');
  check(
    observation.subject === subject &&
      observation.verified_email === providerEmail &&
      observation.registration === launch.registration,
    'exact new registration observation'
  );
  const replay = await internal(UTS_GUIDED_CLAIM_PATH, UTS_GUIDED_CLAIM_SCOPE, {
    intent_id: intent,
    completion_token: completionToken,
  });
  check(
    JSON.stringify(GuidedClaimAnswerSchema.parse(await replay.json())) ===
      JSON.stringify(observation),
    'trusted Web safely retries an interrupted observation read with the exact receipt'
  );
  check((await browse(callback)).status === 400, 'callback replay refused');

  const accounts = () =>
    admin.query<{ id: string }>('SELECT id FROM uts.accounts WHERE primary_email IN ($1, $2)', [
      legacyEmail,
      providerEmail,
    ]);
  check(
    (await accounts()).rowCount === 0,
    'neither unknown intake nor guided proof created an account'
  );
  const snapshot: AccountImportRequest = {
    app_user_id: appUserId,
    primary_email: legacyEmail,
    status: 'active',
    verified_identities: [
      {
        provider: 'email',
        provider_subject: legacyEmail,
        verified_email: legacyEmail,
        linked_at: observation.observed_at,
        workos_connection_id: null,
      },
      {
        provider: 'linkedin',
        provider_subject: observation.subject,
        verified_email: observation.verified_email,
        linked_at: observation.observed_at,
        workos_connection_id: null,
      },
    ],
    passkeys: [],
    source_version: 1,
    sso_authority: null,
  };
  const firstResume = { flow_id: flowId, intent_id: intent, resume_token: b64(randomBytes(32)) };
  const secondResume = {
    flow_id: otherFlow,
    intent_id: randomUUID(),
    resume_token: b64(randomBytes(32)),
  };
  const prepare = async (form: typeof firstResume, kind: 'provider' | 'mailbox') => {
    const result = await internal(UTS_GUIDED_RESUME_PREPARE_PATH, UTS_GUIDED_RESUME_SCOPE, {
      ...form,
      kind,
      app_user_id: appUserId,
    });
    return GuidedResumePrepareAnswerSchema.parse(await result.json()).status;
  };
  check(
    (await prepare(firstResume, 'provider')) === 'denied',
    'provider receipt cannot resume until exact import exists'
  );
  check(
    (await prepare(secondResume, 'mailbox')) === 'denied',
    'mailbox migration cannot resume until exact import exists'
  );
  const imported = await internal(UTS_ACCOUNT_IMPORT_PATH, UTS_ACCOUNT_IMPORT_SCOPE, snapshot);
  check(imported.status === 200, `import status ${imported.status}`);
  check(
    (await prepare(firstResume, 'provider')) === 'prepared',
    'exact provider import authorizes matching browser continuation'
  );
  check(
    (await prepare(firstResume, 'provider')) === 'prepared',
    'preparing exact receipt twice is idempotent'
  );
  check(
    (await prepare(secondResume, 'mailbox')) === 'prepared',
    'explicit mailbox-only completion prepares independently'
  );
  const crossPost = await browse(
    UTS_GUIDED_RESUME_PATH,
    formPost(firstResume, 'http://localhost:1')
  );
  check(crossPost.status === 403, 'foreign POST cannot spend valid Web completion');
  const crossGet = await browse(`${UTS_GUIDED_RESUME_PATH}?flow=${flowId}`, {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  check(
    crossGet.status === 405 && crossGet.headers.get('Set-Cookie') === null,
    'cross-site GET cannot spend a completed flow'
  );
  const swapped = await browse(
    UTS_GUIDED_RESUME_PATH,
    formPost({ ...secondResume, flow_id: flowId }, WEB)
  );
  check(swapped.status === 400, 'two valid tabs cannot swap resume capabilities');
  const resumed = await browse(UTS_GUIDED_RESUME_PATH, formPost(firstResume, WEB));
  const clientUrl = new URL(cli.url);
  check(
    resumed.status === 303 &&
      resumed.headers.get('Location') === `${clientUrl.pathname}${clientUrl.search}`,
    'the original browser resumes the exact client request'
  );
  const noRepeat = await browse(UTS_GUIDED_RESUME_PATH, formPost(firstResume, WEB));
  check(noRepeat.status === 400, 'the continuation is one use');
  queued.push(identity);
  const known = await providerSignIn(await providerLink(cli.url, 'linkedin'));
  check(known.status === 303, 'known exact imported subject signs in');
  const clientCode = await codeOf(cli.url);
  check(clientCode !== '', 'known migrated sign-in completed the initiating client request');
  const resumedOther = await browse(UTS_GUIDED_RESUME_PATH, formPost(secondResume, WEB));
  check(
    resumedOther.status === 303 &&
      resumedOther.headers.get('Location') === `${other.pathname}${other.search}`,
    'the other valid tab resumes only its original extension request'
  );
  queued.push(identity);
  check(
    (await providerSignIn(await providerLink(otherUrl, 'linkedin'))).status === 303,
    'known migrated subject signs in for the extension'
  );
  check(
    (await codeOf(otherUrl, EXTENSION_REDIRECT)) !== '',
    'second client completed its independent authorization'
  );
  const rows = await accounts();
  check(
    rows.rowCount === 1 && rows.rows[0]?.id === appUserId,
    'only the original Web account is present'
  );
  const signed = await admin.query<{ account_id: string }>(
    'SELECT account_id FROM uts.browser_sessions WHERE account_id = $1',
    [appUserId]
  );
  check(
    signed.rowCount === 2 && signed.rows.every(row => row.account_id === appUserId),
    'session belongs to exactly the original Web account'
  );

  const org = randomUUID();
  const companySubject = keep(`profile_${randomUUID()}`);
  const companyEmail = keep(`member@${SSO_DOMAIN}`);
  await admin.query(
    `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
    VALUES ($1, $2, 'org_e2e')`,
    [org, SSO_CONNECTION]
  );
  await admin.query(
    `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
    VALUES ($1, $2, 'verified', $3, now())`,
    [org, SSO_DOMAIN, randomBytes(32)]
  );
  await admin.query(
    `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version)
    VALUES ($1, 'required', 1)`,
    [org]
  );
  for (const compatible of [false, true]) {
    jar.clear();
    const companyIntent = randomUUID();
    const requested = await internal(UTS_GUIDED_START_PATH, UTS_GUIDED_START_SCOPE, {
      ...startBody,
      flow_id: undefined,
      provider: 'workos',
      intent_id: companyIntent,
      sso_authority: { app_organization_id: org, workos_organization_id: 'org_e2e' },
    });
    check(requested.status === 200, `company start status ${requested.status}`);
    const companyLaunch = GuidedStartAnswerSchema.parse(await requested.json());
    check(
      companyLaunch.workos_connection_id === SSO_CONNECTION,
      'only the synced active connection selected'
    );
    const page = await browse(
      companyLaunch.launch_url,
      formPost({ launch_token: companyLaunch.launch_token }, WEB)
    );
    const target = await continueTarget(page);
    queued.push({
      subject: companySubject,
      email: compatible ? companyEmail : legacyEmail,
      verified: true,
    });
    const callback = await providerSignIn(target);
    const completionToken = await completionTokenOf(callback);
    const claimedCompany = await internal(UTS_GUIDED_CLAIM_PATH, UTS_GUIDED_CLAIM_SCOPE, {
      intent_id: companyIntent,
      completion_token: completionToken,
    });
    const company = GuidedClaimAnswerSchema.parse(await claimedCompany.json());
    if (!compatible) {
      check(company.status === 'denied', 'unverified WorkOS domain refused');
      continue;
    }
    check(
      company.status === 'verified' &&
        company.subject === companySubject &&
        company.workos_connection_id === SSO_CONNECTION &&
        company.workos_organization_id === 'org_e2e' &&
        company.verified_email === null,
      'exact WorkOS profile is proved, not independent mailbox control'
    );
  }
  const device = await browse(UTS_GUIDED_PREVIOUS_PATH, formPost({ return_to: '/device' }));
  const deviceResume = {
    flow_id: await flowIdOf(device),
    intent_id: randomUUID(),
    resume_token: b64(randomBytes(32)),
  };
  check(
    (await prepare(deviceResume, 'mailbox')) === 'prepared',
    'device flow has explicit completion'
  );
  const resumeDevice = await browse(UTS_GUIDED_RESUME_PATH, formPost(deviceResume, WEB));
  check(
    resumeDevice.headers.get('Location') === '/device',
    'device approval resumes on its own entry point'
  );
  pinnedAddress = '203.0.113.250';
  let limited: Response | null = null;
  for (let index = 0; index <= 10; index += 1) {
    const response = await browse(
      launch.launch_url,
      formPost({ launch_token: b64(randomBytes(32)) }, WEB)
    );
    if (response.status === 429) {
      limited = response;
      break;
    }
  }
  check(
    limited?.headers.has('Retry-After') === true,
    'well-shaped anonymous launch attempts meet a write budget'
  );
  pinnedAddress = null;
  console.log('guided provider HTTP proof: all checks passed');
}

async function createSelectedOrganizationSession(admin: pg.Client) {
  adminClient = admin;
  const organizationId = randomUUID();
  const otherOrganizationId = randomUUID();
  const email = `member@${SSO_DOMAIN}`;
  await admin.query(
    `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
      VALUES ($1, $2, 'org_e2e'), ($3, $4, 'org_e2e_other')`,
    [organizationId, SSO_CONNECTION, otherOrganizationId, `conn_${randomUUID()}`]
  );
  await admin.query(
    `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at) VALUES ($1, $2, 'verified', $3, now())`,
    [organizationId, SSO_DOMAIN, randomBytes(32)]
  );
  await admin.query(
    `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'optional', 1)`,
    [organizationId]
  );
  const providerSubject = `prof_${randomUUID()}`;
  async function signInWithSso(url: string) {
    const target = new URL(url);
    const returnTo = target.pathname + target.search;
    queued.push({ subject: providerSubject, email, verified: false });
    const start = await browse('/signin/sso/start', formPost({ email, return_to: returnTo }));
    check(start.status === 200, `selected organization SSO start ${start.status}`);
    check((await providerSignIn(await continueTarget(start))).status === 303, 'WorkOS callback');
  }
  await signInWithSso((await cliAuthorization()).url);
  const { account_id: subject, session_id: browserSessionId } = await sessionOf(email);
  await admin.query(
    `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $3, 'member', 1), ($2, $3, 'member', 1)`,
    [organizationId, otherOrganizationId, subject]
  );
  return { organizationId, otherOrganizationId, subject, browserSessionId, email, signInWithSso };
}

async function runMobileSelected(admin: pg.Client) {
  const { organizationId, otherOrganizationId, subject, browserSessionId, email, signInWithSso } =
    await createSelectedOrganizationSession(admin);
  const scope = KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE;

  async function mobileAuthorization(requested: string, org?: string) {
    const client = await cliAuthorization();
    const url = new URL(client.url);
    url.searchParams.set('client_id', 'kilo-mobile');
    url.searchParams.set('redirect_uri', MOBILE_REDIRECT);
    url.searchParams.set('scope', requested);
    if (org !== undefined) url.searchParams.set('org', org);
    return { ...client, url: url.toString() };
  }
  async function token(client: CliAuthorization, fields: Record<string, string>, path = '/token') {
    return await fetch(base + path, {
      method: 'POST',
      headers: { DPoP: await client.key.proof(path) },
      body: new URLSearchParams({ client_id: 'kilo-mobile', ...fields }),
    });
  }
  const keySet = createRemoteJWKSet(new URL(`http://127.0.0.1:${PORT + 6}/.well-known/jwks.json`));
  async function readMint(response: Response, expectedScope: string, org?: string) {
    const packet = TokenResponseSchema.parse(await response.json());
    check(response.status === 200 && packet.issued_tokens.length === 1, 'one access token');
    const { payload } = await jwtVerify(packet.issued_tokens[0].access_token, keySet, {
      issuer,
      audience: 'kilo-api',
    });
    const claims = UtsAccessTokenClaimsSchema.parse(payload);
    check(
      claims.sub === subject &&
        claims.client_id === 'kilo-mobile' &&
        claims.scope === expectedScope &&
        claims.org === org &&
        claims.act === undefined &&
        claims.sid !== undefined,
      'exact signed mobile grant claims'
    );
    return { ...claims, refreshToken: packet.refresh_token };
  }
  async function redeem(client: CliAuthorization, code: string, verifier = client.verifier) {
    return await token(client, {
      grant_type: UTS_GRANT_TYPES.authorizationCode,
      code,
      redirect_uri: MOBILE_REDIRECT,
      code_verifier: verifier,
      device_platform: 'ios',
    });
  }
  const personal = await mobileAuthorization(KILO_API_PROFILE_READ_SCOPE);
  const personalGrant = await readMint(
    await redeem(personal, await codeOf(personal.url, MOBILE_REDIRECT)),
    KILO_API_PROFILE_READ_SCOPE
  );
  const selected = await mobileAuthorization(scope, organizationId);
  const personalRefresh = z.string().parse(personalGrant.refreshToken);
  const widget = (client: CliAuthorization, refreshToken: string) =>
    token(client, {
      grant_type: UTS_GRANT_TYPES.tokenExchange,
      subject_token: refreshToken,
      subject_token_type: UTS_REFRESH_TOKEN_TYPE_URN,
      scope: KILO_API_HOME_WIDGET_SCOPE,
    });
  const widgetParent = await mobileAuthorization(KILO_API_HOME_WIDGET_SCOPE);
  const widgetParentGrant = await readMint(
    await redeem(widgetParent, await codeOf(widgetParent.url, MOBILE_REDIRECT)),
    KILO_API_HOME_WIDGET_SCOPE
  );
  const widgetResult = await widget(widgetParent, z.string().parse(widgetParentGrant.refreshToken));
  check(widgetResult.status === 200, `eligible personal widget exchange ${widgetResult.status}`);
  async function widgetProvenance(response: Response) {
    const packet = z
      .looseObject({
        issued_tokens: z.array(z.looseObject({ access_token: z.string() })),
        refresh_token: z.string().optional(),
      })
      .parse(await response.json());
    check(response.status === 200 && packet.issued_tokens.length === 1, 'one widget access token');
    const { payload } = await jwtVerify(packet.issued_tokens[0].access_token, keySet, {
      issuer,
      audience: 'kilo-api',
    });
    const claims = UtsAccessTokenClaimsSchema.parse(payload);
    check(
      claims.scope === KILO_API_HOME_WIDGET_SCOPE &&
        claims.sub === subject &&
        typeof claims.grant_rev === 'number' &&
        claims.grant_rev > 0 &&
        typeof claims.grant_exp === 'number' &&
        claims.grant_exp > Math.floor(Date.now() / 1000),
      'signed widget token carries grant_rev and grant_exp'
    );
    return {
      rev: claims.grant_rev,
      exp: claims.grant_exp,
      sid: claims.sid,
      refresh: packet.refresh_token,
    };
  }
  const exchanged = await widgetProvenance(widgetResult);
  const widgetRefresh = await widgetProvenance(
    await token(widgetParent, {
      grant_type: UTS_GRANT_TYPES.refreshToken,
      refresh_token: z.string().parse(exchanged.refresh),
      scope: KILO_API_HOME_WIDGET_SCOPE,
    })
  );
  check(
    widgetRefresh.sid === exchanged.sid &&
      widgetRefresh.rev === exchanged.rev &&
      widgetRefresh.exp === exchanged.exp,
    'widget refresh preserves grant_rev and grant_exp through the selected-organization wrappers'
  );
  const personalRenewed = await readMint(
    await token(personal, {
      grant_type: UTS_GRANT_TYPES.refreshToken,
      refresh_token: personalRefresh,
      scope: KILO_API_PROFILE_READ_SCOPE,
    }),
    KILO_API_PROFILE_READ_SCOPE
  );
  check(
    personalRenewed.sid === personalGrant.sid && personalRenewed.grant_rev === undefined,
    'ordinary mobile refresh unchanged (no widget provenance claims)'
  );
  console.log(
    `Widget exchange and refresh carry grant_rev/grant_exp (rev ${exchanged.rev}); ordinary refresh unchanged`
  );
  if (MOBILE_MODE === 'off') {
    const response = await browse(selected.url);
    const callback = new URL(response.headers.get('Location') ?? MOBILE_REDIRECT);
    check(
      response.status === 302 && callback.searchParams.get('error') === 'invalid_scope',
      'feature off refuses dedicated scope'
    );
    await admin.query('BEGIN');
    await admin.query(
      'SELECT 1 FROM uts.sso_connections WHERE workos_connection_id = $1 FOR NO KEY UPDATE',
      [SSO_CONNECTION]
    );
    let settled = false;
    const ordinary = signInWithSso((await cliAuthorization()).url).finally(() => {
      settled = true;
    });
    await sleep(1500);
    const blockedWhileHeld = !settled;
    await admin.query('ROLLBACK');
    await ordinary;
    check(blockedWhileHeld, 'ordinary WorkOS callback overlapped the held connection row');
    const ordinarySession = await sessionOf(email);
    const stamped = await admin.query<{ selected_sso_activation: string | null }>(
      'SELECT selected_sso_activation FROM uts.browser_sessions WHERE id = $1',
      [ordinarySession.session_id]
    );
    check(
      ordinarySession.session_id !== browserSessionId &&
        stamped.rows[0].selected_sso_activation !== null,
      'ordinary WorkOS sign-in waited for the held connection row and recorded provenance'
    );
    console.log(
      'Feature off: ordinary WorkOS start and callback completed while the connection row was held'
    );
    console.log('Feature off: selected scope refused, personal and widget controls passed');
    return;
  }
  const wrongOrg = await mobileAuthorization(scope, otherOrganizationId);
  const wrongOrgPage = await (await browse(wrongOrg.url)).text();
  check(
    wrongOrgPage.includes('Sign in with SSO') && !wrongOrgPage.includes('Continue to the app'),
    'wrong target SSO refused despite membership'
  );
  const savedProof = await admin.query<{ selected_sso_activation: string }>(
    'SELECT selected_sso_activation FROM uts.browser_sessions WHERE id = $1',
    [browserSessionId]
  );
  await admin.query(
    'UPDATE uts.browser_sessions SET selected_sso_activation = NULL WHERE id = $1',
    [browserSessionId]
  );
  check(
    (await (await browse(selected.url)).text()).includes('Sign in with SSO'),
    'SSO AMR without recorded activation is refused'
  );
  await admin.query('UPDATE uts.browser_sessions SET selected_sso_activation = $2 WHERE id = $1', [
    browserSessionId,
    savedProof.rows[0].selected_sso_activation,
  ]);
  for (const missingOrEmpty of [null, '']) {
    const invalid = new URL(selected.url);
    if (missingOrEmpty === null) invalid.searchParams.delete('state');
    else invalid.searchParams.set('state', missingOrEmpty);
    const response = await browse(invalid.toString());
    check(
      new URL(response.headers.get('Location') ?? MOBILE_REDIRECT).searchParams.get('error') ===
        'invalid_request',
      'empty or missing state refused'
    );
  }
  const confirmPage = await (await browse(selected.url)).text();
  check(
    confirmPage.includes(`Selected organization: <code>${organizationId}</code>`),
    'confirmation shows the selected organization'
  );
  const confirmation = /name="confirmation" value="([A-Za-z0-9_-]+)"/.exec(confirmPage)?.[1] ?? '';
  const changed = new URL(selected.url);
  changed.searchParams.set('state', randomUUID());
  const changedResponse = await browse(changed.toString(), formPost({ confirmation }));
  check(
    new URL(changedResponse.headers.get('Location') ?? MOBILE_REDIRECT).searchParams.get(
      'error'
    ) === 'access_denied',
    'confirmation cannot approve a changed request'
  );
  const wrongRedirect = new URL(selected.url);
  wrongRedirect.searchParams.set('redirect_uri', `${MOBILE_REDIRECT}/wrong`);
  const rejectedRedirect = await browse(wrongRedirect.toString());
  check(
    rejectedRedirect.status === 400 && !rejectedRedirect.headers.has('Location'),
    'unregistered redirect refused'
  );
  const code = await codeOf(selected.url, MOBILE_REDIRECT);
  check(
    (await redeem(selected, code, randomBytes(32).toString('base64url'))).status === 400,
    'wrong PKCE verifier refused'
  );
  const grant = await readMint(await redeem(selected, code), scope, organizationId);
  const activeRefresh = z.string().parse(grant.refreshToken);
  console.log(
    'WorkOS → browser consent → exact mobile callback → signed selected-organization token'
  );

  const lookup = (grantId: string | undefined, org: string, accountId = subject) =>
    fetch(base + UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer uts-dev-sts:web:${UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE}`,
      },
      body: JSON.stringify({
        subject: accountId,
        grantId,
        clientId: 'kilo-mobile',
        organizationId: org,
        scope,
      }),
    });
  async function current(org: string, accountId = subject, grantId = grant.sid) {
    const response = await lookup(grantId, org, accountId);
    check(response.status === 200, `live authority lookup ${response.status}`);
    return z.object({ current: z.boolean() }).parse(await response.json()).current;
  }
  check(await current(organizationId), 'same organization grant current');
  check(
    !(await current(otherOrganizationId)) && !(await current(organizationId, 'foreign-subject')),
    'other organization and subject denied'
  );
  check(
    (await widget(selected, activeRefresh)).status === 400,
    'selected grant cannot mint widget credential'
  );
  const renew = (client: CliAuthorization, refreshToken: string, requested: string) =>
    token(client, {
      grant_type: UTS_GRANT_TYPES.refreshToken,
      refresh_token: refreshToken,
      scope: requested,
    });
  check(
    (await readMint(await renew(selected, activeRefresh, scope), scope, organizationId)).sid ===
      grant.sid,
    'same exact selected grant renews'
  );
  const introspect = async (client: CliAuthorization, value: string) => {
    const response = await token(client, { token: value }, '/introspect');
    check(response.ok, `introspection ${response.status}`);
    return z.object({ active: z.boolean() }).parse(await response.json()).active;
  };
  const issueTicket = (client: CliAuthorization, refreshToken: string) =>
    token(
      client,
      {
        refresh_token: refreshToken,
        purpose: 'stream',
        resource: 'urn:kilo:service:kilo-api',
      },
      '/tickets'
    );
  check(await introspect(selected, activeRefresh), 'current dedicated grant introspects active');
  check(
    (await issueTicket(selected, activeRefresh)).status === 400,
    'dedicated grant cannot issue tickets'
  );
  check(
    (await issueTicket(personal, personalRefresh)).ok,
    'eligible personal grant still issues tickets'
  );
  await admin.query('BEGIN');
  try {
    await admin.query(`SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1, 0))`, [
      subject,
    ]);
    const busyLookup = await lookup(grant.sid, organizationId);
    const busyRenewal = await renew(selected, activeRefresh, scope);
    check(
      busyLookup.status === 503 && busyLookup.headers.has('Retry-After'),
      'busy lookup is retryable'
    );
    check(
      busyRenewal.status === 503 && busyRenewal.headers.has('Retry-After'),
      'busy renewal is retryable'
    );
  } finally {
    await admin.query('ROLLBACK');
  }
  check(await current(organizationId), 'unchanged grant remains current after contention');
  const intent = randomUUID();
  await admin.query('BEGIN');
  await admin.query(
    `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version, batch_digest, state)
     VALUES ($1, $2, 0, 1, $3, 'prepared')`,
    [intent, subject, randomBytes(32)]
  );
  await admin.query('SELECT uts.mask_held_account($1, $2)', [subject, intent]);
  await admin.query('COMMIT');
  const held = await browse(selected.url);
  check(
    held.status === 503 && held.headers.has('Retry-After'),
    'prepared subject hold is retryable with the existing cookie'
  );
  await admin.query('BEGIN');
  await admin.query('SELECT uts.restore_held_account($1, $2)', [subject, intent]);
  await admin.query(
    `UPDATE uts.authority_holds SET state = 'aborted', resolved_at = now() WHERE intent_id = $1`,
    [intent]
  );
  await admin.query('COMMIT');
  check(
    (await (await browse(selected.url)).text()).includes('Continue to the app'),
    'same browser session recovered after hold abort'
  );
  console.log('Prepared subject hold: retryable, same browser session recovered after abort');
  const unused = await mobileAuthorization(scope, organizationId);
  const unusedCode = await codeOf(unused.url, MOBILE_REDIRECT);
  beforeWorkosResponse = async () => {
    await admin.query(`UPDATE uts.sso_connections SET status = 'inactive' WHERE org_id = $1`, [
      organizationId,
    ]);
    check(!(await current(organizationId)), 'connection revocation invalidates fresh lookup');
    check(!(await introspect(selected, activeRefresh)), 'revoked connection introspects inactive');
    check(
      (await renew(selected, activeRefresh, scope)).status === 400,
      'connection revocation refuses refresh'
    );
    check(
      (await redeem(unused, unusedCode)).status === 400,
      'connection revocation refuses outstanding code'
    );
    await admin.query(`UPDATE uts.sso_connections SET status = 'active' WHERE org_id = $1`, [
      organizationId,
    ]);
  };
  await signInWithSso(selected.url);
  const stale = await sessionOf(email);
  check(
    stale.account_id === subject && stale.session_id !== browserSessionId,
    'stale flow settled only as ordinary sign-in'
  );
  const provenance = await admin.query<{ selected_sso_activation: string | null }>(
    'SELECT selected_sso_activation FROM uts.browser_sessions WHERE id = $1',
    [stale.session_id]
  );
  check(
    provenance.rows[0].selected_sso_activation === null,
    'stale callback did not inherit the new activation'
  );
  console.log('Connection rotated while verified WorkOS response was pending');
  check(
    !(await current(organizationId)) && !(await introspect(selected, activeRefresh)),
    'reactivation does not revive the old grant'
  );
  check(
    (await redeem(unused, unusedCode)).status === 400,
    'reactivation does not revive the old code'
  );
  check(
    (await (await browse(selected.url)).text()).includes('Sign in with SSO'),
    'reactivation requires fresh SSO'
  );
  await signInWithSso(selected.url);
  const replacement = await readMint(
    await redeem(selected, await codeOf(selected.url, MOBILE_REDIRECT)),
    scope,
    organizationId
  );
  const replacementRefresh = z.string().parse(replacement.refreshToken);
  check(
    replacement.sid !== grant.sid && (await current(organizationId, subject, replacement.sid)),
    'fresh SSO issues a new current grant'
  );
  const revoked = await fetch(`${base}/revoke`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: 'kilo-mobile',
      token: replacementRefresh,
      token_type_hint: UTS_GRANT_TYPES.refreshToken,
    }),
  });
  check(
    revoked.ok && !(await current(organizationId, subject, replacement.sid)),
    'explicit grant revocation refuses live lookup'
  );
  check(
    (await renew(selected, replacementRefresh, scope)).status === 400,
    'explicit grant revocation refuses refresh'
  );
  check(
    (
      await readMint(
        await renew(personal, personalRefresh, KILO_API_PROFILE_READ_SCOPE),
        KILO_API_PROFILE_READ_SCOPE
      )
    ).sid === personalGrant.sid,
    'personal grant unchanged'
  );
  console.log(
    'Live lookup, wrong organization/account, revoked connection and grant, and widget isolation passed'
  );
}

async function runMcpSelected(
  admin: pg.Client,
  callerToken: (workload: string) => Promise<string>
) {
  const { organizationId, otherOrganizationId, subject, browserSessionId, email, signInWithSso } =
    await createSelectedOrganizationSession(admin);
  const clientId = 'https://mcp-client.example.com/oauth/client.json';
  const redirectUri = 'https://mcp-client.example.com/oauth/callback';
  const consent = KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE;
  const scope = KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;
  await admin.query(
    `INSERT INTO uts.third_party_clients
      (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
     VALUES ($1, 'MCP fixture', ARRAY[$2], $3, now(), now() + interval '20 minutes')`,
    [
      clientId,
      redirectUri,
      { client_id: clientId, client_name: 'MCP fixture', redirect_uris: [redirectUri] },
    ]
  );

  const authorize = (requestedScope: string, org: string) => {
    const verifier = keep(randomBytes(32).toString('base64url'));
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: b64(sha256(verifier)),
      code_challenge_method: 'S256',
      scope: requestedScope,
      org,
      dev_handoff: 'signin',
    });
    return { url: `${base}/authorize?${query.toString()}`, verifier };
  };
  const token = (fields: Record<string, string>, authorization?: string) =>
    fetch(`${base}/token`, {
      method: 'POST',
      headers: authorization === undefined ? {} : { Authorization: `Bearer ${authorization}` },
      body: new URLSearchParams(fields),
    });
  const readConsent = async (url: string, selected: boolean) => {
    const response = await browse(url);
    const html = await response.text();
    check(
      response.status === 200 && html.includes('id="consent-form"'),
      'explicit consent required'
    );
    const confirmation = /name="confirmation" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1];
    check((confirmation !== undefined) === selected, 'selected organization consent is bound');
    const fields: Record<string, string> = {};
    if (confirmation !== undefined) fields.confirmation = confirmation;
    return fields;
  };
  const refuseConsent = async (url: string, consentFields: Record<string, string>) => {
    const response = await browse(url, formPost({ decision: 'allow', consent, ...consentFields }));
    const location = new URL(response.headers.get('Location') ?? 'about:blank');
    check(
      response.status === 302 &&
        location.searchParams.get('error') === 'access_denied' &&
        !location.searchParams.has('code'),
      'unbound or stale consent form cannot approve the request'
    );
    await readConsent(url, true);
  };
  const authorizeAndRedeem = async (requestedScope: string) => {
    const { url, verifier } = authorize(requestedScope, organizationId);
    const consentFields = await readConsent(url, requestedScope === consent);
    const approved = await browse(
      url,
      formPost({ decision: 'allow', consent: requestedScope, ...consentFields })
    );
    const location = new URL(approved.headers.get('Location') ?? 'about:blank');
    const code = location.searchParams.get('code');
    if (approved.status !== 302 || code === null) {
      throw new Error(`MCP consent did not return a code (${approved.status})`);
    }
    const minted = await token({
      grant_type: UTS_GRANT_TYPES.authorizationCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code: keep(code),
      code_verifier: verifier,
    });
    check(minted.ok, `consent redemption ${minted.status}`);
    return TokenResponseSchema.parse(await minted.json());
  };
  const olderGrant = await authorizeAndRedeem(KILO_MCP_CATALOG_INVOKE_SCOPE);
  const wrongOrg = await browse(authorize(consent, otherOrganizationId).url);
  check((await wrongOrg.text()).includes('Sign in with SSO'), 'wrong target organization refused');
  const mixed = await browse(
    authorize(`${consent} ${KILO_MCP_CATALOG_INVOKE_SCOPE}`, organizationId).url
  );
  check(mixed.status === 400, 'dedicated and ordinary consents cannot be combined');
  const firstRequest = authorize(consent, organizationId);
  const firstForm = await readConsent(firstRequest.url, true);
  await refuseConsent(firstRequest.url, {});
  await refuseConsent(authorize(consent, organizationId).url, firstForm);
  await signInWithSso(firstRequest.url);
  check(
    (await sessionOf(email)).session_id !== browserSessionId,
    'SSO replaced the browser session'
  );
  await refuseConsent(firstRequest.url, firstForm);
  const lateRequest = authorize(consent, organizationId);
  const lateForm = await readConsent(lateRequest.url, true);
  const grant = await authorizeAndRedeem(consent);

  const exchange = async (accessToken: string, workload = 'kilo-mcp') =>
    token(
      {
        grant_type: UTS_GRANT_TYPES.tokenExchange,
        subject_token: accessToken,
        subject_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        resource: 'http://localhost:3000',
        scope,
      },
      keep(await callerToken(workload))
    );
  const subjectToken = keep(grant.issued_tokens[0].access_token);
  check(
    (await exchange(keep(olderGrant.issued_tokens[0].access_token))).status === 400,
    'ordinary consent cannot authorize this scope'
  );
  const webExchange = await exchange(subjectToken, 'web');
  check(
    webExchange.status === 400 &&
      z.object({ error: z.string() }).parse(await webExchange.json()).error === 'invalid_scope',
    'only the MCP broker can exchange'
  );
  const delegated = await exchange(subjectToken);
  check(delegated.ok, `broker exchange ${delegated.status}`);
  const packet = TokenExchangeResponseSchema.parse(await delegated.json());
  const keys = createRemoteJWKSet(new URL(`http://127.0.0.1:${PORT + 6}/.well-known/jwks.json`));
  const { payload } = await jwtVerify(keep(packet.access_token), keys, {
    issuer,
    audience: 'kilo-api',
  });
  const claims = UtsAccessTokenClaimsSchema.parse(payload);
  check(
    claims.sub === subject &&
      claims.client_id === clientId &&
      claims.org === organizationId &&
      claims.sid === decodeJwt(subjectToken).sid &&
      claims.scope === scope &&
      claims.act?.sub === 'kilo-mcp' &&
      claims.req === 'kilo-mcp',
    'exact delegated actor, client, subject, scope, session and organization'
  );

  const lookup = (workload: string, org: string, grantId = claims.sid) =>
    fetch(base + UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer uts-dev-sts:${workload}:${UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE}`,
      },
      body: JSON.stringify({ subject, grantId, clientId, organizationId: org, scope }),
    });
  const current = async (org: string, grantId = claims.sid) => {
    const response = await lookup('web', org, grantId);
    check(response.ok, `Web lookup ${response.status}`);
    return z.strictObject({ current: z.boolean() }).parse(await response.json()).current;
  };
  check(await current(organizationId), 'signed organization grant is current');
  check(!(await current(otherOrganizationId)), 'wrong organization grant is refused');
  check((await lookup('kilo-mcp', organizationId)).status === 403, 'issuer lookup is Web-only');

  await admin.query(`UPDATE uts.sso_connections SET status = 'inactive' WHERE org_id = $1`, [
    organizationId,
  ]);
  check(!(await current(organizationId)), 'inactive WorkOS connection invalidates active grant');
  check(
    (await exchange(subjectToken)).status === 400,
    'inactive connection blocks broker exchange'
  );
  await admin.query(`UPDATE uts.sso_connections SET status = 'active' WHERE org_id = $1`, [
    organizationId,
  ]);
  check(!(await current(organizationId)), 'reactivation does not revive the previous grant');
  await signInWithSso(lateRequest.url);
  await refuseConsent(lateRequest.url, lateForm);
  console.log(
    'Selected MCP consent refuses missing, changed-request, replaced-session and stale-activation forms'
  );
  const freshGrant = await authorizeAndRedeem(consent);
  const freshSubjectToken = keep(freshGrant.issued_tokens[0].access_token);
  const freshDelegated = await exchange(freshSubjectToken);
  check(freshDelegated.ok, 'fresh explicit consent authorizes a new exchange');
  const freshPacket = TokenExchangeResponseSchema.parse(await freshDelegated.json());
  const freshClaims = UtsAccessTokenClaimsSchema.parse(
    (await jwtVerify(keep(freshPacket.access_token), keys, { issuer, audience: 'kilo-api' }))
      .payload
  );
  check(
    freshClaims.sid !== claims.sid && (await current(organizationId, freshClaims.sid)),
    'only freshly consented grant is current'
  );
  const revoked = await fetch(`${base}/revoke`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId,
      token: keep(z.string().parse(freshGrant.refresh_token)),
      token_type_hint: UTS_GRANT_TYPES.refreshToken,
    }),
  });
  check(
    revoked.ok && !(await current(organizationId, freshClaims.sid)),
    'revocation invalidates the current Web lookup'
  );
  check(
    (await exchange(freshSubjectToken)).status === 400,
    'revocation invalidates broker exchange'
  );
  console.log(
    'WorkOS consent, exact RFC 8693 exchange, Web liveness checks and stale SSO/revocation denials passed'
  );
}

async function run(admin: pg.Client) {
  adminClient = admin;
  const existingEmail = keep(`existing-${randomBytes(3).toString('hex')}@example.com`);
  const existingAccount = `e2e:${randomUUID()}`;
  const orgId = randomUUID();
  const requiredOrg = randomUUID();
  await admin.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    existingAccount,
    existingEmail,
  ]);
  await admin.query(
    `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
     VALUES ($1, $2, 'org_e2e')`,
    [orgId, SSO_CONNECTION]
  );
  for (const [org, domain, enforcement] of [
    [orgId, SSO_DOMAIN, 'optional'],
    [requiredOrg, REQUIRED_DOMAIN, 'required'],
  ]) {
    await admin.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [org, domain, randomBytes(32)]
    );
    await admin.query(
      'INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, $2, 1)',
      [org, enforcement]
    );
  }

  // 1a. Google: sign-in -> code -> token.
  const googleEmail = keep(`person-${randomBytes(3).toString('hex')}@gmail.com`);
  {
    jar.clear();
    const cli = await cliAuthorization();
    queued.push({ subject: `g-${randomUUID()}`, email: googleEmail, verified: true });
    const callback = await providerSignIn(await providerLink(cli.url, 'google'));
    check(callback.status === 303, `google callback ${callback.status}`);
    check(jar.has('__Host-uts_session'), 'session cookie');
    check(
      ![...jar.keys()].some(name => name.startsWith('__Host-uts_flow_')),
      'flow cookie cleared'
    );
    const tokens = await tokensOf(await codeOf(cli.url), cli);
    const session = await sessionOf(googleEmail);
    check(tokens.claims.sub === session.account_id, 'token subject is the signed-in account');
    log('1a google sign-in -> code -> token', {
      callback: callback.status,
      account: session.account_id,
      amr: session.amr,
      tokens: tokens.count,
      sub: tokens.claims.sub === session.account_id ? 'session account' : 'other',
      aud: tokens.claims.aud,
    });
  }

  // 1b. GitHub (OAuth 2, no OpenID Connect): sign-in -> code -> token.
  const githubEmail = keep(`coder-${randomBytes(3).toString('hex')}@example.com`);
  {
    jar.clear();
    const cli = await cliAuthorization();
    queued.push({
      subject: String(randomBytes(3).readUIntBE(0, 3)),
      email: githubEmail,
      verified: true,
    });
    const callback = await providerSignIn(await providerLink(cli.url, 'github'));
    check(callback.status === 303, `github callback ${callback.status}`);
    const tokens = await tokensOf(await codeOf(cli.url), cli);
    const session = await sessionOf(githubEmail);
    check(tokens.claims.sub === session.account_id, 'github token subject');
    log('1b github sign-in -> code -> token', {
      callback: callback.status,
      amr: session.amr,
      tokens: tokens.count,
    });
  }

  // 1c. WorkOS SSO: the address picks the connection; sign-in -> code -> token.
  const ssoEmail = keep(`member-${randomBytes(3).toString('hex')}@${SSO_DOMAIN}`);
  {
    jar.clear();
    const cli = await cliAuthorization();
    const page = await (await browse(cli.url)).text();
    const returnTo =
      /name="return_to" value="([^"]+)"/.exec(page)?.[1]?.replaceAll('&amp;', '&') ?? '';
    check(page.includes('Sign in with SSO'), 'sign-in page offers SSO');
    queued.push({
      subject: `prof_${randomBytes(6).toString('hex')}`,
      email: ssoEmail,
      verified: false,
    });
    const start = await browse(
      '/signin/sso/start',
      formPost({ email: ssoEmail, return_to: returnTo })
    );
    check(start.status === 200 && start.headers.get('Location') === null, 'SSO start is a page');
    const toWorkos = new URL(await continueTarget(start));
    check(
      toWorkos.searchParams.get('connection') === SSO_CONNECTION,
      'SSO start names the connection'
    );
    const callback = await providerSignIn(toWorkos.toString());
    check(callback.status === 303, `sso callback ${callback.status}`);
    const tokens = await tokensOf(await codeOf(cli.url), cli);
    const session = await sessionOf(ssoEmail);
    check(
      session.amr[0] === 'sso' && tokens.claims.sub === session.account_id,
      'sso session and token'
    );
    log('1c workos sso sign-in -> code -> token', {
      connection: 'flow connection',
      amr: session.amr,
      tokenAmr: tokens.claims.amr,
      tokens: tokens.count,
    });
  }

  // 1d. An IdP tile selects a connection and starts a fresh, browser-bound sign-in.
  {
    jar.clear();
    const tile = `/signin/sso/start?connection_id=${encodeURIComponent(SSO_CONNECTION)}`;
    const first = await browse(tile);
    const second = await browse(tile);
    check(first.status === 303 && second.status === 303, 'IdP tile redirects to WorkOS');
    const firstTarget = new URL(first.headers.get('Location') ?? '');
    const secondTarget = new URL(second.headers.get('Location') ?? '');
    check(secondTarget.origin === WORKOS, 'tile stays on the loopback WorkOS fixture');
    check(
      secondTarget.searchParams.get('connection') === SSO_CONNECTION,
      'tile selects connection'
    );
    const state = secondTarget.searchParams.get('state');
    check(
      state !== null && state !== firstTarget.searchParams.get('state'),
      'tile uses fresh state'
    );
    const email = keep(`tile-${randomBytes(3).toString('hex')}@${SSO_DOMAIN}`);
    queued.push({ subject: `prof_${randomBytes(6).toString('hex')}`, email, verified: false });
    const callback = await providerSignIn(secondTarget.toString());
    check(callback.status === 303, `tile callback ${callback.status}`);
    check((await sessionOf(email)).amr[0] === 'sso', 'tile establishes a WorkOS session');
    const refused = await browse('/signin/sso/start?connection_id=conn_unknown');
    check(
      refused.status === 404 && refused.headers.get('Location') === null,
      'unknown tile refused'
    );
    log('1d workos IdP tile', {
      start: second.status,
      freshState: true,
      callback: callback.status,
      unknown: refused.status,
    });
  }

  // 2. Apple: the callback is a cross-site form post, and the client secret is an ES256 JWT.
  {
    jar.clear();
    const appleEmail = keep(`relay-${randomBytes(3).toString('hex')}@privaterelay.appleid.com`);
    queued.push({ subject: `a-${randomUUID()}`, email: appleEmail, verified: true });
    const start = await browse('/signin/oauth/apple/start');
    const authorizeAt = new URL(start.headers.get('Location') ?? '');
    check(authorizeAt.searchParams.get('response_mode') === 'form_post', 'apple form_post');
    check(!authorizeAt.searchParams.has('code_challenge'), 'apple without PKCE');
    const page = z
      .object({ action: z.string(), code: z.string(), state: z.string() })
      .parse(await (await fetch(authorizeAt)).json());
    const callback = await browse(
      page.action,
      formPost({ code: page.code, state: page.state }, 'https://appleid.apple.com')
    );
    check(
      callback.status === 303 && callback.headers.get('Location') === '/signin/done',
      'apple signed in'
    );
    const session = await sessionOf(appleEmail);
    log('2 apple form_post sign-in', {
      callback: callback.status,
      amr: session.amr,
      clientSecret: 'ES256 verified by stand-in',
    });
  }

  // 3. Email: five wrong codes lock the code but not its link; then a code and a link sign in.
  {
    jar.clear();
    const email = keep(`mail-${randomBytes(3).toString('hex')}@example.com`);
    const mail = async () => {
      const response = await fetch(`${base}/__dev/mail?to=${encodeURIComponent(email)}`);
      const message = z
        .object({ link: z.string(), code: z.string().nullable() })
        .parse(await response.json());
      keep(message.link);
      if (message.code !== null) keep(message.code);
      return message;
    };
    const sent = await browse(
      '/signin/email/start',
      formPost({ email, return_to: '/signin/done' })
    );
    check(sent.status === 200, `email start ${sent.status}`);
    const first = await mail();
    const wrong = first.code === '000000' ? '111111' : '000000';
    const statuses = [];
    for (let entry = 0; entry < 5; entry += 1) {
      const response = await browse('/signin/email/code', formPost({ email, code: wrong }));
      statuses.push(response.status);
    }
    const right = await browse('/signin/email/code', formPost({ email, code: first.code ?? '' }));
    const stored = await admin.query<{ status: string; attempts: number }>(
      'SELECT status, attempts FROM uts.email_codes WHERE email = $1',
      [email]
    );
    check(statuses.join() === '400,400,400,400,403', `wrong entries ${statuses.join()}`);
    check(right.status === 400, 'the right code is refused once the code is locked');
    check(!jar.has('__Host-uts_session'), 'no session after the lock');
    // Wrong entries by someone else do not lock the owner out: the email's link still works. The
    // token rides in the link's fragment, which `fetch` (like a browser) never sends; the landing
    // page's script posts it, as `linkTokenOf` and the `step` fields do here.
    const linkTokenOf = (link: string) =>
      new URLSearchParams(new URL(link).hash.slice(1)).get('t') ?? '';
    const linkPage = await browse(first.link);
    const token = linkTokenOf(first.link);
    const landingText = await linkPage.text();
    check(
      new URL(first.link).search === '' && !landingText.includes(token),
      'the link carries its token in the fragment and the landing page shows none'
    );
    const lockedCodeLink = await browse('/signin/email/link', formPost({ step: 'confirm', token }));
    check(lockedCodeLink.status === 303 && jar.has('__Host-uts_session'), 'link after the lock');
    log('3a email code wrong 5 times locks', {
      wrongEntries: statuses,
      rightCodeAfter: right.status,
      row: stored.rows[0],
      linkPage: linkPage.status,
      linkOfLockedCode: lockedCodeLink.status,
    });
    jar.clear();

    const cli = await cliAuthorization();
    await browse(
      '/signin/email/start',
      formPost({ email, return_to: new URL(cli.url).pathname + new URL(cli.url).search })
    );
    const second = await mail();
    const signedIn = await browse(
      '/signin/email/code',
      formPost({ email, code: second.code ?? '' })
    );
    check(signedIn.status === 303 && jar.has('__Host-uts_session'), 'email code signs in');
    const tokens = await tokensOf(await codeOf(cli.url), cli);
    const session = await sessionOf(email);
    check(tokens.claims.sub === session.account_id, 'email token subject');

    jar.clear();
    await browse('/signin/email/start', formPost({ email }));
    const third = await mail();
    const landing = await browse(third.link);
    const linkToken = linkTokenOf(third.link);
    const confirm = await browse(
      '/signin/email/link',
      formPost({ step: 'review', token: linkToken })
    );
    const confirmText = await confirm.text();
    check(confirmText.includes(`Sign in as ${email.slice(0, 1)}…@`), 'link page names the address');
    // A link with the token in the query, the form before the fragment, is refused unread.
    const queryForm = await browse(`/signin/email/link?token=${linkToken}`);
    const queryText = await queryForm.text();
    check(
      queryForm.status === 400 &&
        queryText.includes('This link has expired. Request a new link.') &&
        !queryText.includes(linkToken) &&
        queryForm.headers.get('Referrer-Policy') === 'no-referrer',
      'query-form link refused without the token'
    );
    // The same link opened in another browser (no binder cookie) needs a second confirmation.
    const binders = [...jar.entries()];
    jar.clear();
    const otherPage = await (
      await browse('/signin/email/link', formPost({ step: 'review', token: linkToken }))
    ).text();
    const otherUnconfirmed = await browse(
      '/signin/email/link',
      formPost({ step: 'confirm', token: linkToken })
    );
    check(
      otherPage.includes('another browser') && otherUnconfirmed.status === 409,
      'another browser must confirm'
    );
    for (const [name, value] of binders) jar.set(name, value);
    const viaLink = await browse(
      '/signin/email/link',
      formPost({ step: 'confirm', token: linkToken })
    );
    const reuse = await browse(
      '/signin/email/link',
      formPost({ step: 'confirm', token: linkToken })
    );
    check(
      landing.status === 200 &&
        confirm.status === 200 &&
        viaLink.status === 303 &&
        reuse.status === 400,
      'email link once'
    );
    const foreign = await browse(
      '/signin/email/code',
      formPost({ email, code: '123456' }, 'https://evil.example')
    );
    check(foreign.status === 403, 'code posted from another site refused');
    log('3b email code and link sign in', {
      code: signedIn.status,
      tokens: tokens.count,
      linkLandingPage: landing.status,
      linkConfirmPage: confirm.status,
      queryFormLink: queryForm.status,
      otherBrowserUnconfirmed: otherUnconfirmed.status,
      link: viaLink.status,
      linkReuse: reuse.status,
      foreignOrigin: foreign.status,
    });
  }

  // 4. Linking refusals, and a link with a tier A pass of the session.
  {
    jar.clear();
    queued.push({
      subject: String(randomBytes(3).readUIntBE(0, 3)),
      email: existingEmail,
      verified: false,
    });
    const unverified = await providerSignIn('/signin/oauth/github/start');
    queued.push({
      subject: String(randomBytes(3).readUIntBE(0, 3)),
      email: existingEmail,
      verified: true,
    });
    const verified = await providerSignIn('/signin/oauth/github/start');
    check(
      unverified.status === 409 && verified.status === 303,
      'unverified refused, verified links'
    );

    jar.clear();
    const ssoExisting = keep(`existing@${SSO_DOMAIN}`);
    await admin.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      `e2e:${randomUUID()}`,
      ssoExisting,
    ]);
    queued.push({
      subject: `prof_${randomBytes(6).toString('hex')}`,
      email: ssoExisting,
      verified: false,
    });
    const ssoStart = await browse('/signin/sso/start', formPost({ email: ssoExisting }));
    const ssoRefused = await providerSignIn(await continueTarget(ssoStart));

    jar.clear();
    queued.push({
      subject: `g-${randomUUID()}`,
      email: keep(`x@${REQUIRED_DOMAIN}`),
      verified: true,
    });
    const requiresSso = await providerSignIn('/signin/oauth/google/start');

    // Signed in by Google (step 1a), the session links GitHub only with a tier A pass.
    jar.clear();
    queued.push({
      subject: `g-${randomUUID()}`,
      email: keep(`linker-${randomBytes(3).toString('hex')}@gmail.com`),
      verified: true,
    });
    await providerSignIn('/signin/oauth/google/start');
    const linker = await adminClient.query<{ account_id: string; id: string }>(
      `SELECT account_id, id FROM uts.browser_sessions ORDER BY created_at DESC LIMIT 1`
    );
    const noPass = await browse(`/signin/oauth/github/start?intent=link&gate_pass=${randomUUID()}`);
    const pass = await admin.query<{ id: string }>(
      `INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action, satisfied_by, expires_at)
       VALUES ($1, $2, 'a', 'method_add', '{recent_sign_in,email_code}', now() + interval '10 minutes')
       RETURNING id`,
      [linker.rows[0].account_id, linker.rows[0].id]
    );
    queued.push({
      subject: String(randomBytes(3).readUIntBE(0, 3)),
      email: keep(`other-${randomBytes(3).toString('hex')}@example.com`),
      verified: false,
    });
    const linked = await providerSignIn(
      `/signin/oauth/github/start?intent=link&gate_pass=${pass.rows[0].id}`
    );
    const methods = await admin.query<{ provider: string; gate_pass_id: string | null }>(
      'SELECT provider, gate_pass_id FROM uts.sign_in_methods WHERE account_id = $1 ORDER BY added_at',
      [linker.rows[0].account_id]
    );
    check(ssoRefused.status === 409, `sso by email refused ${ssoRefused.status}`);
    check(requiresSso.status === 403, `sso-required domain refused ${requiresSso.status}`);
    check(noPass.status === 403, `link without pass ${noPass.status}`);
    check(linked.status === 303 && methods.rows.length === 2, 'link with pass');
    const existingMethods = await admin.query<{ provider: string }>(
      'SELECT provider FROM uts.sign_in_methods WHERE account_id = $1',
      [existingAccount]
    );
    log('4 linking', {
      githubUnverifiedEmailOfExistingAccount: unverified.status,
      githubVerifiedEmailOfExistingAccount: `${verified.status} (linked: ${existingMethods.rows.map(row => row.provider).join()})`,
      ssoEmailOfExistingAccount: ssoRefused.status,
      googleAddressInSsoRequiredDomain: requiresSso.status,
      linkWithoutTierAPass: noPass.status,
      linkWithTierAPass: `${linked.status} (methods: ${methods.rows.map(row => `${row.provider}${row.gate_pass_id === null ? '' : '+pass'}`).join()})`,
    });
  }

  // 4b. Anonymous starts from one client address: 10 a minute per isolate, then 429.
  {
    jar.clear();
    pinnedAddress = '198.51.100.7';
    const statuses: number[] = [];
    for (let start = 0; start < 11; start += 1) {
      const response = await browse('/signin/oauth/google/start');
      statuses.push(response.status);
    }
    const emailStart = await browse(
      '/signin/email/start',
      formPost({ email: keep(`flood-${randomBytes(3).toString('hex')}@example.com`) })
    );
    const emailPage = await emailStart.text();
    // SSO starts have their own allowance, so an office behind this address still reaches SSO.
    const ssoStart = await browse(
      '/signin/sso/start',
      formPost({ email: keep(`office-${randomBytes(3).toString('hex')}@${SSO_DOMAIN}`) })
    );
    pinnedAddress = null;
    const other = await browse('/signin/oauth/google/start');
    check(
      statuses.slice(0, 10).every(status => status === 302 || status === 303) &&
        statuses[10] === 429 &&
        emailStart.status === 429 &&
        emailStart.headers.get('Retry-After') !== null &&
        emailPage.includes('Too many sign-in attempts') &&
        ssoStart.status === 200 &&
        other.status !== 429,
      `anonymous start limit ${statuses.join()} email ${emailStart.status} sso ${ssoStart.status} other ${other.status}`
    );
    log('4b anonymous start limit', {
      sameAddress: statuses,
      emailStartSameAddress: `${emailStart.status} (page, Retry-After ${emailStart.headers.get('Retry-After')})`,
      ssoStartSameAddress: ssoStart.status,
      otherAddress: other.status,
    });
    jar.clear();
  }

  // 5. The audit rows of the run.
  const rows = await admin.query<{ event_type: string; outcome: string; text: string }>(
    `SELECT event_type, event #>> '{data,outcome}' AS outcome, event::text AS text FROM uts.audit_events ORDER BY id`
  );
  const counts: Record<string, number> = {};
  for (const row of rows.rows) {
    const key = `${row.event_type} ${row.outcome}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const leaked = secrets.filter(
    value => value.length >= 6 && rows.rows.some(row => row.text.includes(value))
  );
  check(leaked.length === 0, `${leaked.length} secret or address values in audit rows`);
  log('5 audit rows (type outcome: count)', counts);
  log('5 values checked against audit rows', { values: secrets.length, found: leaked.length });
  log('stand-in token endpoint calls', { count: tokenCalls.length });

  // Timing of the GitHub callback (identity calls to the stand-in plus the one statement).
  const durations: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    jar.clear();
    queued.push({
      subject: String(1_000_000 + index),
      email: keep(`t${index}-${randomBytes(2).toString('hex')}@example.com`),
      verified: true,
    });
    const start = await browse('/signin/oauth/github/start');
    const { location } = await follow(start.headers.get('Location') ?? '', next =>
      next.pathname.endsWith('/callback')
    );
    const began = performance.now();
    const callback = await browse(location?.toString() ?? '');
    durations.push(performance.now() - began);
    check(callback.status === 303, 'timed callback');
  }
  durations.sort((left, right) => left - right);
  log('callback timing (ms, 20 sign-ins)', {
    p50: Number(durations[9].toFixed(1)),
    p95: Number(durations[18].toFixed(1)),
  });
  console.log('provider sign-in e2e: all checks passed');
}

await main();
