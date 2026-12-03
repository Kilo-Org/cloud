/**
 * Local end-to-end proof of the mobile app's grant-backed Cloud Agent stream ticket:
 * a `kilo-mobile` grant (PKCE, DPoP-bound ES256 key, real UTS email sign-in in Chromium) ->
 * local UTS `POST /tickets` -> the Cloud Agent Next Worker redeeming through its
 * `UTS_TICKET_REDEEMER` binding with `UTS_ENTRY_TICKET_ACCEPT=true` -> WebSocket upgrade of the
 * session's live stream. Prints statuses and error codes only; never a ticket, code, token or key.
 *
 * Needs the local stack (`pnpm dev:start nextjs uts uts-feed cloud-agent-next`) with the Worker's
 * `.dev.vars` holding `UTS_ENTRY_TICKET_ACCEPT=true`, and `CHROMIUM` naming a Chromium binary.
 * Run from `services/uts`: `tsx scripts/managed-stream-ticket-e2e.ts`.
 */
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { type BrowserContext, type Page, chromium } from 'playwright';
import { z } from 'zod';

const WEB = 'http://localhost:3000';
const UTS = 'http://localhost:8800';
const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const READ_SCOPE = 'kilo-api:cloud-agent.sessions.read';
const PROFILE_SCOPE = 'kilo-api:profile.read';
const db = new pg.Client({
  connectionString: 'postgres://postgres:postgres@localhost:5432/postgres',
});
await db.connect();

const results: Array<[string, boolean]> = [];
function expect(step: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push([step, ok]);
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${step.padEnd(70)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`
  );
}

const b64url = (value: Buffer | string) => Buffer.from(value).toString('base64url');

/** A device key as the app holds it: P-256, signing RFC 9449 proofs for one URL each. */
type DeviceKey = { jkt: string; proof(url: string): string };
type Grant = { key: DeviceKey; refreshToken: string };

function deviceKey(): DeviceKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const publicJwk = { crv: 'P-256', kty: 'EC', x: String(jwk.x), y: String(jwk.y) };
  return {
    jkt: b64url(createHash('sha256').update(JSON.stringify(publicJwk)).digest()),
    proof(url: string) {
      const header = b64url(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk }));
      const payload = b64url(
        JSON.stringify({
          htm: 'POST',
          htu: url,
          iat: Math.floor(Date.now() / 1000),
          jti: randomUUID(),
        })
      );
      const signature = sign('sha256', Buffer.from(`${header}.${payload}`), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      });
      return `${header}.${payload}.${b64url(signature)}`;
    },
  };
}

async function form(path: string, key: DeviceKey, fields: Record<string, string | string[]>) {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) body.append(name, item);
  }
  const response = await fetch(UTS + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      DPoP: key.proof(UTS + path),
    },
    body,
    redirect: 'error',
  });
  const json = z.record(z.string(), z.unknown()).parse(await response.json());
  return { status: response.status, json };
}

const resourceOf = (scope: string) => `urn:kilo:service:${scope.split(':')[0]}`;

// ---- fixtures: one synthetic user, imported into the local UTS identity store ----
const run = randomBytes(4).toString('hex');
const user = { id: `mst-${run}`, email: `mst-${run}@example.com` };
await db.query(
  `INSERT INTO kilocode_users (id, google_user_email, google_user_name, google_user_image_url,
     stripe_customer_id, normalized_email, has_validation_stytch, completed_welcome_form,
     total_microdollars_acquired, microdollars_used, api_token_pepper)
   VALUES ($1,$2,'MST','https://example.com/a.png',$3,$2,true,true,20000000,0,$4)`,
  [user.id, user.email, `cus_mst_${user.id}`, randomUUID()]
);
const imported = await fetch(`${UTS}/internal/accounts/import`, {
  method: 'POST',
  headers: {
    authorization: 'Bearer uts-dev-sts:web:uts:accounts.import',
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    app_user_id: user.id,
    primary_email: user.email,
    status: 'active',
    verified_identities: [],
    sso_authority: null,
    passkeys: [],
    source_version: 1,
  }),
});
console.log('fixture import', imported.status);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });

/** The newest sign-in code the development mailbox holds for the user, if any. */
async function newestCode(): Promise<string | undefined> {
  const r = await fetch(`${UTS}/__dev/mail?to=${encodeURIComponent(user.email)}`);
  if (r.status !== 200) return undefined;
  return String(z.object({ code: z.union([z.string(), z.number()]) }).parse(await r.json()).code);
}

/**
 * The UTS email sign-in pages, from the email form up to the redirect the flow ends at. Each
 * sign-in waits for a code newer than the one an earlier sign-in used.
 */
async function emailSignIn(page: Page, until: () => Promise<unknown>) {
  const previous = await newestCode();
  const emailInput = page.locator('input[name=email]').first();
  await emailInput.waitFor();
  await emailInput.fill(user.email);
  await Promise.all([page.waitForURL(`${UTS}/signin/email/start`), emailInput.press('Enter')]);
  let code: string | undefined;
  for (let i = 0; i < 30 && (code === undefined || code === previous); i++) {
    await new Promise(res => setTimeout(res, 300));
    code = await newestCode();
  }
  const codeInput = page.locator('input[name=code]').first();
  await codeInput.fill(code ?? '');
  await Promise.all([until(), codeInput.press('Enter')]);
}

/** The app's sign-in: authorize as `kilo-mobile` for `scopes`, then the DPoP code exchange. */
async function mobileGrant(scopes: string[]): Promise<Grant> {
  const key = deviceKey();
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  const selection = {
    scope: scopes.join(' '),
    resource: [...new Set(scopes.map(resourceOf))],
  };
  const authorize = new URLSearchParams({
    scope: selection.scope,
    client_id: 'kilo-mobile',
    redirect_uri: MOBILE_REDIRECT,
    response_type: 'code',
    state,
    code_challenge_method: 'S256',
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    dpop_jkt: key.jkt,
    dev_handoff: 'signin',
  });
  for (const resource of selection.resource) authorize.append('resource', resource);
  const context: BrowserContext = await browser.newContext();
  const page = await context.newPage();
  let callback: URL | undefined;
  page.on('response', response => {
    const location = response.headers()['location'];
    if (location?.startsWith(MOBILE_REDIRECT)) callback = new URL(location);
  });
  page.on('request', request => {
    if (request.url().startsWith(MOBILE_REDIRECT)) callback = new URL(request.url());
  });
  await page.goto(`${UTS}/authorize?${authorize.toString()}`);
  // The issuer asks the signed-in user to confirm the hand-off to the app before it redirects.
  const confirm = page.getByRole('button', { name: 'Continue' });
  await emailSignIn(page, () => confirm.waitFor({ timeout: 30000 }));
  await confirm.click();
  for (let i = 0; i < 100 && callback === undefined; i++) {
    await new Promise(res => setTimeout(res, 200));
  }
  const landed = new URL(page.url());
  await context.close();
  if (callback?.searchParams.get('state') !== state) {
    throw new Error(`no mobile callback; the sign-in ended at ${landed.origin}${landed.pathname}`);
  }
  const exchanged = await form('/token', key, {
    ...selection,
    grant_type: 'authorization_code',
    client_id: 'kilo-mobile',
    redirect_uri: MOBILE_REDIRECT,
    code: callback.searchParams.get('code') ?? '',
    code_verifier: verifier,
    device_platform: 'android',
  });
  if (exchanged.status !== 200) {
    throw new Error(`code exchange ${exchanged.status} ${String(exchanged.json.error)}`);
  }
  return { key, refreshToken: String(exchanged.json.refresh_token) };
}

async function streamTicket(grant: Grant, cloudAgentSessionId: string, org?: string) {
  const r = await form('/tickets', grant.key, {
    client_id: 'kilo-mobile',
    refresh_token: grant.refreshToken,
    purpose: 'stream',
    resource: 'urn:kilo:service:cloud-agent-stream',
    resource_id: `stream:${cloudAgentSessionId}`,
    ...(org === undefined ? {} : { org }),
  });
  return {
    status: r.status,
    error: r.json.error ?? null,
    audience: r.json.audience ?? null,
    ticket: typeof r.json.ticket === 'string' ? r.json.ticket : '',
  };
}

/** The Worker's answer to a WebSocket upgrade of `/stream`: 101, or the refusal status. */
function upgrade(cloudAgentSessionId: string, ticket: string): Promise<number> {
  return new Promise(resolve => {
    const req = http.request({
      host: 'localhost',
      port: 8794,
      path: `/stream?${new URLSearchParams({ cloudAgentSessionId, ticket }).toString()}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', () => resolve(-1));
    req.end();
  });
}

// ---- a live session of this user, prepared through the real Web app ----
const web = await browser.newContext();
await web.route(`${WEB}/api/auth/uts/start**`, async route => {
  const response = await route.fetch({
    maxRedirects: 0,
    headers: {
      ...route.request().headers(),
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    },
  });
  const location = response.headers()['location'];
  if (!location) return await route.fulfill({ response });
  const url = new URL(location, WEB);
  if (url.href.startsWith(`${UTS}/authorize?`)) url.searchParams.set('dev_handoff', 'signin');
  for (const { name, value } of response.headersArray()) {
    if (name.toLowerCase() !== 'set-cookie') continue;
    const [pair, ...attributes] = value.split(';').map(part => part.trim());
    const eq = pair.indexOf('=');
    const path = attributes.find(a => a.toLowerCase().startsWith('path='));
    await web.addCookies([
      {
        name: pair.slice(0, eq),
        value: pair.slice(eq + 1),
        domain: 'localhost',
        path: path?.slice(5) ?? '/',
        httpOnly: true,
        secure: false,
        sameSite: 'Lax',
      },
    ]);
  }
  await route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: `<script>location.replace(${JSON.stringify(url.toString())})</script>`,
  });
});
const webPage = await web.newPage();
await webPage.goto(`${WEB}/api/auth/uts/start?callbackPath=%2Fprofile`);
await emailSignIn(webPage, () =>
  webPage.waitForURL(u => u.origin === WEB && !u.pathname.startsWith('/api/auth'), {
    timeout: 30000,
  })
);
const prepared = await webPage.evaluate(async () => {
  const r = await fetch('/api/trpc/cloudAgentNext.prepareSession', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'say hi',
      mode: 'code',
      model: 'kilo/fake-deterministic',
      publicRepoUrl: 'https://github.com/octocat/Hello-World',
    }),
  });
  return { status: r.status, body: await r.text() };
});
const live = z
  .object({ result: z.object({ data: z.object({ cloudAgentSessionId: z.string() }) }) })
  .parse(JSON.parse(prepared.body)).result.data.cloudAgentSessionId;
console.log('prepared session', prepared.status);
await web.close();
const other = `workspace_${randomUUID()}`;
await db.query(
  `INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, cloud_agent_session_id, created_on_platform)
   VALUES ($1,$2,$3,'cloud-agent')`,
  [`ses_${randomUUID().replaceAll('-', '')}`, user.id, other]
);

// ---- the app's grant -> UTS ticket -> Worker stream ----
const grant = await mobileGrant([PROFILE_SCOPE, READ_SCOPE]);
const t1 = await streamTicket(grant, live);
expect('mobile grant mints a stream ticket', [t1.status, t1.audience], [200, 'cloud-agent-stream']);
expect('ticket refused on another session of the owner', await upgrade(other, t1.ticket), 401);
expect('ticket opens its own live stream (101)', await upgrade(live, t1.ticket), 101);
expect('replayed ticket refused', await upgrade(live, t1.ticket), 401);

// ---- refusals across the wire ----
const otherOrg = await streamTicket(grant, live, randomUUID());
expect(
  'organization the account is not a member of',
  [otherOrg.status, otherOrg.error],
  [403, 'access_denied']
);
const narrow = await mobileGrant([PROFILE_SCOPE]);
const unscoped = await streamTicket(narrow, live);
expect(
  'grant without the session read scope',
  [unscoped.status, unscoped.error],
  [400, 'invalid_target']
);
const bearer = await form('/token', grant.key, {
  grant_type: 'refresh_token',
  client_id: 'kilo-mobile',
  refresh_token: grant.refreshToken,
  scope: 'cloud-agent-next:stream',
  resource: 'urn:kilo:service:cloud-agent-next',
});
expect(
  'no bearer token for the ticket scope',
  [bearer.status, bearer.json.error],
  [400, 'invalid_scope']
);
const terminal = await form('/tickets', grant.key, {
  client_id: 'kilo-mobile',
  refresh_token: grant.refreshToken,
  purpose: 'terminal',
  resource: 'urn:kilo:service:cloud-agent-terminal',
  resource_id: `terminal:${live}:pty_1`,
});
expect(
  'no terminal ticket from the grant',
  [terminal.status, terminal.json.error],
  [400, 'invalid_target']
);
const foreignKey = await form('/tickets', deviceKey(), {
  client_id: 'kilo-mobile',
  refresh_token: grant.refreshToken,
  purpose: 'stream',
  resource: 'urn:kilo:service:cloud-agent-stream',
  resource_id: `stream:${live}`,
});
expect('another device key', [foreignKey.status, foreignKey.json.error], [400, 'invalid_grant']);
const forged = randomBytes(32).toString('base64url');
expect('UTS-shaped ticket never minted refused', await upgrade(live, forged), 401);

await browser.close();
await db.end();
const failed = results.filter(([, ok]) => !ok);
console.log(`RESULT: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
