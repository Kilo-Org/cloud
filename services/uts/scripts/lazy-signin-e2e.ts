import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { parseEnv, stripVTControlCharacters } from 'node:util';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { z } from 'zod';
import { UTS_ENDPOINTS, UTS_SIGN_IN_RESOLVE_PATH } from '@kilocode/uts-contracts';
import { renderLocalWorker } from '../../../dev/local/auth/worker';
import { localIdentityFiles } from '../../../dev/local/auth/state';
import { getWranglerRegistryPath } from '../../../dev/local/wrangler-registry';
import { localDatabaseUrl } from './e2e-store';

// Run only in an isolated checkout with network egress blocked outside loopback. Provision the
// Web database with `pnpm test:db` and the identity store with `bash dev/local/auth/identity-db.sh`.
// This script owns the loopback Web, UTS, local secrets manager and STS processes for the run.
const root = resolve(import.meta.dirname, '../../..');
const service = resolve(root, 'services/uts');
const app = resolve(root, 'apps/web');
const web = 'http://localhost:3000';
const uts = UTS_ENDPOINTS.development.issuer;
const sts = 'http://localhost:8825';
const gateway = 'http://localhost:3010';
const protectedPath = '/organizations/new';
assert(!process.env.VERCEL && !process.env.VERCEL_ENV && !process.env.VERCEL_TARGET_ENV);
const webDatabase = localDatabaseUrl('UTS_E2E_WEB_DB_URL');
const utsDatabase = localDatabaseUrl('UTS_E2E_ADMIN_URL');
assert.notEqual(webDatabase.port, utsDatabase.port, 'use separate fixture databases');
const webDb = new pg.Client({ connectionString: webDatabase.href });
const utsDb = new pg.Client({ connectionString: utsDatabase.href });
const runId = randomUUID();
const email = (label: string) => `${label}-${runId}@example.test`;
const children: { name: string; process: ChildProcess }[] = [];
const scratch = await mkdtemp(join(tmpdir(), 'uts-lazy-signin-'));

function launch(
  name: string,
  dir: string,
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
) {
  const child = spawn(bin, args, {
    cwd: dir,
    env: { ...process.env, ...env, WRANGLER_SEND_METRICS: 'false' },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push({ name, process: child });
  const trace = (chunk: Buffer) => {
    const text = stripVTControlCharacters(chunk.toString());
    for (const line of text.split('\n')) {
      const request = line.match(
        /\b(?:GET|POST) (\/(?:api\/internal\/uts\/sign-in\/resolve|internal\/accounts\/import|api\/auth\/uts\/(?:callback|session)|users\/(?:after-sign-in|continue)|organizations\/new))(?:\?\S*)? (\d{3})\b/
      );
      if (request) console.log(`${name} ${request[1]} ${request[2]}`);
      if (/"event":"uts\.(signin|subjects|internal)\./.test(line)) {
        const fields = line.match(/"(event|outcome|reason|failure|sqlState)":"[A-Za-z0-9_.-]+"/g);
        if (fields) console.log(`${name} ${fields.join(' ')}`);
      }
    }
  };
  child.stdout.on('data', trace);
  child.stderr.on('data', trace);
}

async function ready(name: string, url: string, init?: RequestInit) {
  const child = children.find(entry => entry.name === name)?.process;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child?.exitCode !== null)
      throw new Error(`${name} exited before readiness: ${child?.exitCode}`);
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) }).catch(
      () => null
    );
    if (response?.ok) return;
    await sleep(500);
  }
  throw new Error(`${name} did not become ready`);
}

const oidcKey = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...(await exportJWK(oidcKey.publicKey)), kid: 'fixture', alg: 'RS256', use: 'sig' };
const clients = { google: 'fixture-google', linkedin: 'fixture-linkedin' };
type Provider = keyof typeof clients;
type Identity = { provider: Provider; subject: string; email: string };
type Grant = Identity & { challenge: string; nonce: string; clientId: string; redirect: string };
let selected: Identity | undefined;
let tokenExchanges = 0;
const grants = new Map<string, Grant>();
const provider = createServer(async (request, response) => {
  const json = (status: number, body: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  try {
    const url = new URL(request.url ?? '/', providerOrigin);
    if (url.pathname === '/jwks' && request.method === 'GET') return json(200, { keys: [jwk] });
    if (url.pathname === '/authorize' && request.method === 'GET' && selected) {
      const grant = {
        ...selected,
        challenge: url.searchParams.get('code_challenge') ?? '',
        nonce: url.searchParams.get('nonce') ?? '',
        clientId: url.searchParams.get('client_id') ?? '',
        redirect: url.searchParams.get('redirect_uri') ?? '',
      };
      const state = url.searchParams.get('state');
      if (
        grant.clientId !== clients[grant.provider] ||
        grant.redirect !== `${uts}/signin/oauth/${grant.provider}/callback` ||
        (grant.provider === 'google' &&
          (url.searchParams.get('code_challenge_method') !== 'S256' || !grant.challenge)) ||
        !grant.nonce ||
        !state
      )
        return json(400, { error: 'invalid_authorize' });
      const code = randomUUID();
      grants.set(code, grant);
      const back = new URL(grant.redirect);
      back.searchParams.set('code', code);
      back.searchParams.set('state', state);
      response.writeHead(302, { Location: back.href });
      return response.end();
    }
    if (url.pathname !== '/token' || request.method !== 'POST')
      return json(404, { error: 'not_found' });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(z.instanceof(Buffer).parse(chunk));
    const params = new URLSearchParams(Buffer.concat(chunks).toString());
    const code = params.get('code') ?? '';
    const grant = grants.get(code);
    grants.delete(code);
    const challenge = createHash('sha256')
      .update(params.get('code_verifier') ?? '')
      .digest('base64url');
    if (
      !grant ||
      (grant.challenge && challenge !== grant.challenge) ||
      params.get('redirect_uri') !== grant.redirect
    )
      return json(400, { error: 'invalid_grant' });
    const idToken = await new SignJWT({
      nonce: grant.nonce,
      email: grant.email,
      email_verified: true,
      ...(grant.provider === 'google' ? { hd: 'example.test' } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
      .setIssuer(providerOrigin)
      .setAudience(grant.clientId)
      .setSubject(grant.subject)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(oidcKey.privateKey);
    tokenExchanges += 1;
    return json(200, { access_token: randomUUID(), id_token: idToken, token_type: 'Bearer' });
  } catch {
    return json(500, { error: 'fixture_failed' });
  }
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const address = provider.address();
assert(address && typeof address !== 'string');
const providerOrigin = `http://127.0.0.1:${address.port}`;
const endpoints = {
  issuers: [providerOrigin],
  authorization: `${providerOrigin}/authorize`,
  token: `${providerOrigin}/token`,
  jwks: `${providerOrigin}/jwks`,
};

async function seed(identity: Identity): Promise<string> {
  const id = randomUUID();
  const hostedDomain = identity.provider === 'google' ? 'example.test' : null;
  await webDb.query(
    `INSERT INTO kilocode_users (id, google_user_email, normalized_email, google_user_name,
       google_user_image_url, stripe_customer_id, app_store_account_token, hosted_domain,
       has_validation_stytch)
     VALUES ($1, $2, $2, 'Browser fixture', '', $3, gen_random_uuid(), $4, true)`,
    [id, identity.email, `cus_fixture_${id}`, hostedDomain ?? '@@personal@@']
  );
  await webDb.query(
    `INSERT INTO user_auth_provider
      (kilo_user_id, provider, provider_account_id, email, avatar_url, hosted_domain)
     VALUES ($1, $2, $3, $4, '', $5)`,
    [id, identity.provider, identity.subject, identity.email, hostedDomain]
  );
  return id;
}

let windowStart = 0;
let windowStarts = 0;
/**
 * Every browser shares one loopback address, and the issuer allows that address 10 provider or
 * email sign-in starts in a fixed minute (`shared` in src/signin/limits.ts), so a start past that
 * waits. The issuer's window opens when the first start arrives, a little after this count, so a
 * window here lasts 65 seconds.
 */
async function signInStart() {
  if (Date.now() - windowStart >= 65_000) windowStarts = 0;
  if (windowStarts >= 10) await sleep(windowStart + 65_000 - Date.now());
  if (windowStarts === 0 || windowStarts >= 10) {
    windowStart = Date.now();
    windowStarts = 0;
  }
  windowStarts += 1;
}

async function open(page: Page, identity: Identity) {
  selected = identity;
  const prior = tokenExchanges;
  await page.goto(`${web}/users/sign_in?callbackPath=${encodeURIComponent(protectedPath)}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  const name = identity.provider === 'google' ? 'Continue with Google' : 'Continue with LinkedIn';
  // LinkedIn sits under the page's "Other sign-in options" view.
  if (identity.provider !== 'google') {
    await page.getByRole('button', { name: 'Other sign-in options' }).click();
  }
  await signInStart();
  const [callback] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === uts && url.pathname === `/signin/oauth/${identity.provider}/callback`;
    }),
    page.getByRole('link', { name }).click({ noWaitAfter: true }),
  ]);
  assert.equal(tokenExchanges, prior + 1, 'real Worker exchanged the fixture provider code');
  return callback.status();
}

async function signedInAs(context: BrowserContext, id: string) {
  const response = await context.request.get(`${web}/api/auth/uts/session`);
  assert.equal(response.status(), 200, 'the real Web session is active');
  assert.equal(
    z.object({ status: z.literal('signed_in'), family: z.string() }).parse(await response.json())
      .family,
    'uts'
  );
  const published = await webDb.query(
    `SELECT user_id FROM web_browser_authorities WHERE user_id = $1 AND family = 'uts'`,
    [id]
  );
  const issued = await utsDb.query(
    `SELECT account_id FROM uts.browser_sessions WHERE account_id = $1`,
    [id]
  );
  assert.equal(published.rowCount, 1, 'Web authority published the original Kilo user');
  assert.equal(issued.rowCount, 1, 'UTS session belongs to the original Kilo user');
}

async function openProtectedPage(
  page: Page,
  context: BrowserContext,
  id: string,
  signIn: () => Promise<void>
) {
  const [callback] = await Promise.all([
    page.waitForResponse(
      response => {
        const url = new URL(response.url());
        return url.origin === web && url.pathname === '/api/auth/uts/callback';
      },
      { timeout: 60_000 }
    ),
    signIn(),
  ]);
  assert.equal(callback.status(), 303, 'the BFF completed the issuer authorization');
  await signedInAs(context, id);
  const accountTab = await context.newPage();
  const protectedPage = await accountTab.goto(`${web}${protectedPath}`, {
    waitUntil: 'commit',
    timeout: 60_000,
  });
  assert.equal(
    protectedPage?.status(),
    200,
    'the authenticated browser reached the protected page'
  );
  assert.equal(new URL(accountTab.url()).pathname, protectedPath);
}

async function noLink(
  context: BrowserContext,
  identity: Identity,
  expectedOwners: number,
  storedWebLink = 0
) {
  assert.equal((await context.request.get(`${web}/api/auth/uts/session`)).status(), 401);
  const webOwners = await webDb.query(
    `SELECT id FROM kilocode_users WHERE google_user_email = $1`,
    [identity.email]
  );
  const webLinks = await webDb.query(
    `SELECT kilo_user_id FROM user_auth_provider WHERE provider = $1 AND provider_account_id = $2`,
    [identity.provider, identity.subject]
  );
  const utsLinks = await utsDb.query(
    `SELECT account_id FROM uts.sign_in_methods WHERE provider = $1 AND provider_subject = $2`,
    [identity.provider, identity.subject]
  );
  assert.equal(webOwners.rowCount, expectedOwners, 'no second Web account');
  assert.equal(webLinks.rowCount, storedWebLink, 'Web did not attach another provider subject');
  assert.equal(utsLinks.rowCount, 0, 'new subject did not attach in UTS');
}

/** Clicks the step-up page's tile for `identity`'s provider and answers as that identity. */
async function stepUp(page: Page, identity: Identity) {
  await signInStart();
  selected = identity;
  const prior = tokenExchanges;
  const name = identity.provider === 'google' ? 'Continue with Google' : 'Continue with LinkedIn';
  const [callback] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === uts && url.pathname === `/signin/oauth/${identity.provider}/callback`;
    }),
    page.getByRole('link', { name }).click({ noWaitAfter: true }),
  ]);
  assert.equal(tokenExchanges, prior + 1, 'real Worker exchanged the fixture provider code');
  return callback.status();
}

async function stepUpPage(page: Page) {
  await page.getByRole('status').filter({ hasText: 'Your email address is confirmed.' }).waitFor();
  await page.getByRole('link', { name: 'Continue with LinkedIn' }).waitFor();
  assert.equal(await page.locator('details').count(), 0, 'no tile hides under a disclosure');
  assert.equal(await page.locator('form').count(), 0, 'the step-up page posts nothing');
}

async function methodsOf(id: string) {
  const methods = await webDb.query(
    `SELECT provider FROM user_auth_provider WHERE kilo_user_id = $1 ORDER BY provider`,
    [id]
  );
  return methods.rows.map(row => z.object({ provider: z.string() }).parse(row).provider);
}

async function emailCodes() {
  const rows = await utsDb.query(`SELECT count(*)::int AS count FROM uts.email_codes`);
  return z.object({ count: z.number() }).parse(rows.rows[0]).count;
}

async function hasMailboxProof(context: BrowserContext) {
  return (await context.cookies(uts)).some(cookie => cookie.name === '__Host-uts_mailbox_proof');
}

async function existingAccountPrompt(page: Page, identity: Identity) {
  const alert = page
    .getByRole('alert')
    .filter({ hasText: /You already have a Kilo account with this email/ });
  await alert.waitFor();
  const notice = await alert.textContent();
  assert(notice?.includes(`${identity.email[0]}…@example.test`), 'the prompt masks the email');
  assert(!notice?.includes(identity.email), 'the prompt does not disclose the address');
}

try {
  await webDb.connect();
  await utsDb.connect();
  await utsDb.query('SET ROLE uts_owner');
  const webIdentityPath = localIdentityFiles().web;
  const secretEnv = {
    STS_URL: sts,
    STS_LOCAL_IDENTITY_FILE: webIdentityPath,
    STS_LOCAL_WORKLOAD: 'web',
  };
  const tsx = join(root, 'node_modules/.bin/tsx');
  launch('manager', root, tsx, ['dev/local/auth/manager.ts']);
  launch('STS', join(root, 'services/sts'), tsx, [join(root, 'dev/local/auth/worker.ts')]);
  await ready('manager', 'http://localhost:8826/health');
  await ready('STS', `${sts}/.well-known/jwks.json`);

  const config = z
    .looseObject({ vars: z.record(z.string(), z.unknown()) })
    .parse(renderLocalWorker(service, 0, 'uts'));
  const workerConfig = join(scratch, 'wrangler.json');
  await writeFile(
    workerConfig,
    JSON.stringify({
      ...config,
      vars: {
        ...config.vars,
        SIGNIN_GOOGLE_CLIENT_ID: clients.google,
        SIGNIN_LINKEDIN_CLIENT_ID: clients.linkedin,
        SIGNIN_DEV_ENDPOINTS: JSON.stringify({ oidc: { google: endpoints, linkedin: endpoints } }),
      },
    })
  );
  const database = (role: 'app' | 'import' | 'pat' | 'reader') => {
    const url = new URL(utsDatabase);
    url.username = role === 'import' ? 'uts_import' : `uts_${role}_a`;
    url.password = `uts-local-${role}`;
    return url.href;
  };
  const mailFixtureKey = randomBytes(32).toString('base64url');
  const workerEnvFile = join(scratch, '.dev.vars');
  await writeFile(workerEnvFile, `UTS_DEV_FIXTURE_HANDOFF=${mailFixtureKey}\n`, { mode: 0o600 });
  launch(
    'UTS',
    service,
    './node_modules/.bin/wrangler',
    [
      'dev',
      '--local',
      '--ip',
      '127.0.0.1',
      '--config',
      workerConfig,
      '--persist-to',
      join(scratch, 'worker'),
      '--env-file',
      workerEnvFile,
    ],
    {
      WRANGLER_REGISTRY_PATH: getWranglerRegistryPath(root),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: database('app'),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_IMPORT: database('import'),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_PAT: database('pat'),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_REPLICA: database('reader'),
    }
  );
  await ready('UTS', `${uts}/.well-known/oauth-authorization-server`);

  const fonts = join(scratch, 'fonts.cjs');
  await writeFile(
    fonts,
    `module.exports = new Proxy({}, { get: () => '@font-face { font-family: Fixture; font-style: normal; font-weight: 100 900; src: local("Arial"); }' });\n`
  );
  const webEnv = parseEnv(await readFile(join(root, '.env.local'), 'utf8'));
  launch(
    'Web',
    app,
    process.execPath,
    [
      './node_modules/next/dist/bin/next',
      'dev',
      '--webpack',
      '--hostname',
      '127.0.0.1',
      '--port',
      '3000',
    ],
    {
      ...webEnv,
      ...secretEnv,
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      NODE_OPTIONS: '--dns-result-order=ipv4first',
      APP_URL_OVERRIDE: web,
      PORT: '3000',
      NEXTAUTH_URL: web,
      POSTGRES_URL: webDatabase.href,
      POSTGRES_SCRIPT_URL: webDatabase.href,
      // Web still gates browserSessionSetup() on its own switch; UTS itself no longer reads it.
      UTS_BROWSER_SESSIONS: 'on',
      UTS_ACCOUNT_IMPORT_DRAIN: 'all',
      KILO_API_BASE: web,
      KILO_API_BASE_URL: web,
      NEXT_PUBLIC_KILO_API_BASE_URL: web,
      AI_GATEWAY_BASE_URL: gateway,
      OPENROUTER_BASE_URL: gateway,
      SKIP_STRIPE_API: 'true',
      NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fonts,
      NEXT_TELEMETRY_DISABLED: '1',
    }
  );
  await ready('Web', `${web}/api/auth/uts/start`, {
    headers: { 'sec-fetch-site': 'cross-site' },
    redirect: 'manual',
  });
  const resolver = await fetch(`${web}${UTS_SIGN_IN_RESOLVE_PATH}`, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
  });
  assert.equal(resolver.status, 401, 'the local resolver refuses an unsigned request');
  const start = await fetch(`${web}/api/auth/uts/start`, {
    headers: { 'sec-fetch-site': 'cross-site' },
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
  });
  assert.equal(start.status, 200, 'a cross-site arrival must wait for confirmation');
  assert.equal(start.headers.get('location'), null);
  assert.deepEqual(start.headers.getSetCookie(), []);
  const confirmation = await start.text();
  assert(confirmation.includes('<form method="post"'));
  assert(confirmation.includes(`action="${web}/api/auth/uts/start`));
  await Promise.all([
    fetch(`${web}/users/sign_in?signup=true`, { signal: AbortSignal.timeout(90_000) }).then(
      response => assert.equal(response.status, 200)
    ),
    fetch(`${web}/api/auth/uts/session`, { signal: AbortSignal.timeout(90_000) }).then(response =>
      assert.equal(response.status, 401)
    ),
    fetch(`${web}${protectedPath}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(90_000),
    }).then(response => assert(response.status < 500, 'the protected page compiled')),
  ]);

  const google = { provider: 'google', subject: randomUUID(), email: email('google') } as const;
  const googleId = await seed(google);
  const linkedin = {
    provider: 'linkedin',
    subject: randomUUID(),
    email: email('linkedin'),
  } as const;
  const linkedinId = await seed(linkedin);
  const preexisting = await utsDb.query(`SELECT id FROM uts.accounts WHERE id = ANY($1)`, [
    [googleId, linkedinId],
  ]);
  assert.equal(preexisting.rowCount, 0, 'the accounts must be imported on demand, not preseeded');

  const browser = await chromium.launch({
    executablePath: process.env.UTS_E2E_CHROMIUM,
    args: ['--no-sandbox'],
  });
  try {
    let failed = 0;
    async function scenario(
      label: string,
      run: (page: Page, context: BrowserContext) => Promise<void>
    ) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const seen = new Set<string>();
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        return [web, uts, providerOrigin].includes(url.origin) ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      const responses: string[] = [];
      page.on('response', response => {
        if (!response.request().isNavigationRequest()) return;
        const path = new URL(response.url()).pathname;
        seen.add(path);
        responses.push(`${response.status()} ${path}`);
      });
      page.on('console', message => {
        if (message.text().includes('form-action')) responses.push('form-action violation');
      });
      page.setDefaultTimeout(20_000);
      try {
        await run(page, context);
        assert(
          ![...seen].some(
            path => path.startsWith('/users/move-account') || path.startsWith('/signin/guided')
          )
        );
        console.log(`PASS ${label}`);
      } catch (error) {
        const operation =
          error instanceof Error ? error.message.match(/^[a-zA-Z]+\.[a-zA-Z]+:/)?.[0] : undefined;
        const kind = error instanceof Error ? error.name : 'Error';
        failed += 1;
        console.error(
          `FAIL ${label} (${kind}${operation ? ` ${operation}` : ''}); ${responses.join(', ')}`
        );
      } finally {
        await context.close();
      }
    }

    await scenario('exact Google link signs in as the same Kilo user', async (page, context) => {
      await openProtectedPage(page, context, googleId, async () => {
        assert.equal(await open(page, google), 303);
      });
    });
    await scenario(
      'unknown Google identity reaches a terminal signup page',
      async (page, context) => {
        const identity = { ...google, subject: randomUUID(), email: email('new') };
        assert.equal(await open(page, identity), 503);
        await page.getByRole('heading', { name: 'Create your Kilo account' }).waitFor();
        await page
          .getByText('New account sign-up is unavailable on this server right now.')
          .waitFor();
        await noLink(context, identity, 0);
      }
    );
    await scenario('same email and different Google subject cannot link', async (page, context) => {
      const identity = { ...google, subject: randomUUID() };
      assert.equal(await open(page, identity), 409);
      await existingAccountPrompt(page, identity);
      await noLink(context, identity, 1);
    });
    async function requestEmail(page: Page, to: string, button = 'Email me a sign-in link') {
      await signInStart();
      await page.getByLabel('Email address').fill(to);
      await page.getByRole('button', { name: button }).click();
      await page.getByRole('heading', { name: 'Check your email' }).waitFor();
      const query = new URLSearchParams({ to }).toString();
      const outbox = await fetch(`${uts}/__dev/mail?${query}`, {
        headers: { authorization: `Bearer ${mailFixtureKey}` },
      });
      assert.equal(outbox.status, 200);
      const message = z
        .object({ link: z.url(), code: z.string().nullable() })
        .parse(await outbox.json());
      assert.equal(new URL(message.link).origin, uts);
      return message;
    }
    async function emailFirst(page: Page, account: Identity, method: 'code' | 'link') {
      await page.goto(`${web}/users/sign_in?callbackPath=${encodeURIComponent(protectedPath)}`);
      const message = await requestEmail(page, account.email, 'Continue with email');
      const [answer] = await Promise.all([
        page.waitForResponse(response => {
          const url = new URL(response.url());
          return (
            url.origin === uts &&
            url.pathname === `/signin/email/${method}` &&
            response.request().method() === 'POST'
          );
        }),
        method === 'link'
          ? page.goto(message.link, { waitUntil: 'commit' })
          : (async () => {
              assert(message.code);
              await page.getByLabel('Code', { exact: true }).fill(message.code);
              await page
                .locator('#email-code-form')
                .getByRole('button', { name: 'Sign in' })
                .click();
            })(),
      ]);
      assert.equal(answer.status(), 200);
      await stepUpPage(page);
    }
    await scenario(
      'unsolicited email offers the account providers and enrolls nothing',
      async (page, context) => {
        await emailFirst(page, linkedin, 'link');
        assert(await hasMailboxProof(context));
        await noLink(context, linkedin, 1, 1);
        assert.deepEqual(await methodsOf(linkedinId), ['linkedin']);
      }
    );
    for (const method of ['code', 'link'] as const) {
      await scenario(
        `email ${method} then the LinkedIn tile signs in to the original account with one email`,
        async (page, context) => {
          const account = {
            ...linkedin,
            subject: randomUUID(),
            email: email(`reverse-${method}`),
          };
          const id = await seed(account);
          const codes = await emailCodes();
          await emailFirst(page, account, method);
          await openProtectedPage(page, context, id, async () => {
            assert.equal(await stepUp(page, account), 303);
          });
          assert.deepEqual(await methodsOf(id), ['email', 'linkedin']);
          assert.equal(await emailCodes(), codes + 1, 'the sign-in sent one email');
          assert(!(await hasMailboxProof(context)), 'the settled proof is cleared');
        }
      );
    }
    await scenario(
      'a cleared mailbox proof falls back to the bound email recovery',
      async (page, context) => {
        const account = { ...linkedin, subject: randomUUID(), email: email('cleared-proof') };
        const id = await seed(account);
        await emailFirst(page, account, 'code');
        await context.clearCookies({ name: '__Host-uts_mailbox_proof' });
        assert.equal(await stepUp(page, account), 409);
        const notice = await page.getByRole('alert').innerText();
        assert(notice.includes('in this browser'));
        assert.equal((await context.request.get(`${web}/api/auth/uts/session`)).status(), 401);
        assert.deepEqual(await methodsOf(id), ['linkedin']);
      }
    );
    await scenario(
      'a mailbox proof of another account falls back to the bound email recovery',
      async (page, context) => {
        const proved = { ...linkedin, subject: randomUUID(), email: email('proof-owner') };
        const other = { ...linkedin, subject: randomUUID(), email: email('proof-other') };
        const provedId = await seed(proved);
        const otherId = await seed(other);
        await emailFirst(page, proved, 'link');
        assert.equal(await stepUp(page, other), 409);
        const notice = await page.getByRole('alert').innerText();
        assert(notice.includes('in this browser'));
        assert.equal((await context.request.get(`${web}/api/auth/uts/session`)).status(), 401);
        assert.deepEqual(await methodsOf(provedId), ['linkedin']);
        assert.deepEqual(await methodsOf(otherId), ['linkedin']);
      }
    );
    await scenario(
      'an email link confirmed in another browser seals no proof for the account providers',
      async (page, context) => {
        const account = { ...linkedin, subject: randomUUID(), email: email('other-browser') };
        const id = await seed(account);
        await page.goto(`${web}/users/sign_in?callbackPath=${encodeURIComponent(protectedPath)}`);
        const { link } = await requestEmail(page, account.email, 'Continue with email');
        const other = await browser.newContext({ serviceWorkers: 'block' });
        try {
          await other.route('**/*', route => {
            const url = new URL(route.request().url());
            return [web, uts, providerOrigin].includes(url.origin)
              ? route.continue()
              : route.abort();
          });
          const otherPage = await other.newPage();
          otherPage.setDefaultTimeout(20_000);
          await otherPage.goto(link, { waitUntil: 'commit' });
          const [confirmed] = await Promise.all([
            otherPage.waitForResponse(response => {
              const url = new URL(response.url());
              return (
                url.origin === uts &&
                url.pathname === '/signin/email/link' &&
                response.request().method() === 'POST' &&
                response.request().postData()?.includes('other_browser=confirmed') === true
              );
            }),
            otherPage.locator('#email-link-form').getByRole('button').click(),
          ]);
          assert.equal(confirmed.status(), 409);
          assert.equal(await otherPage.locator('a[href^="/signin/oauth/"]').count(), 0);
          assert(!(await hasMailboxProof(other)), 'another browser holds no mailbox proof');
          assert.equal(await open(otherPage, account), 409);
          const notice = await otherPage.getByRole('alert').innerText();
          assert(notice.includes('in this browser'));
          assert.equal((await other.request.get(`${web}/api/auth/uts/session`)).status(), 401);
        } finally {
          await other.close();
        }
        assert(!(await hasMailboxProof(context)), 'the starting browser redeemed nothing');
        assert.deepEqual(await methodsOf(id), ['linkedin']);
      }
    );
    await scenario(
      'a Google collision with a LinkedIn account offers LinkedIn, then bound email recovery',
      async (page, context) => {
        const account = { ...linkedin, subject: randomUUID(), email: email('collision') };
        const id = await seed(account);
        const identity = { ...google, subject: randomUUID(), email: account.email };
        assert.equal(await open(page, identity), 409);
        await existingAccountPrompt(page, identity);
        assert.equal(await page.locator('#email-recovery-form').count(), 0);
        assert.equal(await page.locator('details').count(), 0);
        assert.equal(await stepUp(page, account), 409);
        const notice = await page.getByRole('alert').innerText();
        assert(notice.includes('in this browser'));
        const message = await requestEmail(page, account.email);
        await openProtectedPage(page, context, id, async () => {
          assert(message.code);
          await page.getByLabel('Code', { exact: true }).fill(message.code);
          await page.locator('#email-code-form').getByRole('button', { name: 'Sign in' }).click();
        });
        assert.deepEqual(await methodsOf(id), ['email', 'linkedin']);
        const googleLinks = await webDb.query(
          `SELECT kilo_user_id FROM user_auth_provider WHERE provider = 'google' AND provider_account_id = $1`,
          [identity.subject]
        );
        assert.equal(googleLinks.rowCount, 0, 'the Google subject did not attach');
      }
    );
    for (const method of ['code', 'link']) {
      await scenario(
        `bound LinkedIn recovery through ${method} signs in to the original account`,
        async (page, context) => {
          const account = {
            ...linkedin,
            subject: randomUUID(),
            email: email(`linkedin-${method}`),
          };
          const id = await seed(account);
          assert.equal(await open(page, account), 409);
          const notice = await page.getByRole('alert').innerText();
          assert(notice.includes('in this browser'));
          assert(!notice.includes(account.email));
          assert.equal(await page.getByLabel('Email address').inputValue(), '');
          const message = await requestEmail(page, account.email);
          await openProtectedPage(page, context, id, async () => {
            if (method === 'link') {
              await page.goto(message.link, { waitUntil: 'commit' });
            } else {
              assert(message.code);
              await page.getByLabel('Code', { exact: true }).fill(message.code);
              await page
                .locator('#email-code-form')
                .getByRole('button', { name: 'Sign in' })
                .click();
            }
          });
          const methods = await webDb.query(
            `SELECT provider, provider_account_id FROM user_auth_provider WHERE kilo_user_id = $1 ORDER BY provider`,
            [id]
          );
          assert.deepEqual(methods.rows, [
            { provider: 'email', provider_account_id: account.email },
            { provider: 'linkedin', provider_account_id: account.subject },
          ]);
        }
      );
    }
    await scenario('a verified mailbox signs in to the original account', async (page, context) => {
      const account = { ...google, subject: randomUUID(), email: email('verified') };
      const id = await seed(account);
      const identity = { ...account, subject: randomUUID() };
      assert.equal(await open(page, identity), 409);
      await existingAccountPrompt(page, identity);
      await noLink(context, identity, 1);
      const { link } = await requestEmail(page, identity.email);
      await openProtectedPage(page, context, id, async () => {
        await page.goto(link, { waitUntil: 'commit' });
      });
    });
    assert.equal(failed, 0, 'all browser scenarios passed');
  } finally {
    await browser.close();
  }
} finally {
  for (const { process: child } of children.reverse()) {
    if (child.pid && child.exitCode === null) process.kill(-child.pid, 'SIGTERM');
  }
  provider.closeAllConnections();
  provider.close();
  await Promise.allSettled([webDb.end(), utsDb.end()]);
  await rm(scratch, { recursive: true, force: true });
}
