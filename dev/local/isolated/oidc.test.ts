import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import type * as jose from '../../../services/uts/node_modules/jose';
import { BrowserClient, driveToCallback, verifyThirdPartyOidc } from './oidc';
import { signInAndOnboardWebUser } from './product-flow';

const uts = 'http://localhost:8800';
const web = 'http://localhost:3000';
const callback = `${web}/api/auth/uts/callback?code=once&state=web`;
const outside = 'http://localhost:9900';
const email = 'local@example.test';
const user = { email, utsOrigin: uts, webOrigin: web, getCode: async () => '123456' };

function mockFetch(
  t: TestContext,
  respond: (url: URL, request: Request) => Response | Promise<Response>
) {
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    return respond(new URL(request.url), request);
  });
  return requests;
}

function redirect(location: string) {
  return new Response(null, { status: 303, headers: { location } });
}

function refresh(target: string) {
  return new Response(
    `<meta http-equiv="refresh" content="0;url=${target.replaceAll('&', '&amp;')}">`
  );
}

function form(action: string, body = '<button>Continue</button>') {
  return new Response(`<form action="${action}" method="post">${body}</form>`);
}

function authorize(startUrl = `${uts}/authorize`) {
  return driveToCallback({
    ...user,
    browser: new BrowserClient(uts),
    startUrl,
    callbackOrigin: web,
    stopBeforeCallback: true,
  });
}

test('UTS processes POST pages in place, including a relative consent retry and meta callback', async t => {
  const requests = mockFetch(t, async (url, request) => {
    const fields = new URLSearchParams(await request.text());
    switch (url.pathname) {
      case '/authorize':
        return form('/signin/email', '<input name="email">');
      case '/signin/email':
        assert.equal(fields.get('email'), email);
        assert.equal(fields.get('cf-turnstile-response'), 'local-action:email-sign-in');
        return form('email/code', `<input name="email" value="${email}"><input name="code">`);
      case '/signin/email/code':
        assert.equal(fields.get('code'), '123456');
        return form('/signin/create', '<input name="id" value="signup">');
      case '/signin/create':
        assert.equal(fields.get('cf-turnstile-response'), 'local-action:create-account');
        return form(
          '/consent/allow',
          `<select name="organization"><option value="org" selected></option><option value="personal"></option></select>
          <input type="checkbox" name="scope" value="email"><button name="decision" value="deny">Deny</button>`
        );
      case '/consent/allow':
        assert.deepEqual(Object.fromEntries(fields), {
          organization: 'personal',
          scope: 'email',
          decision: 'allow',
        });
        return form('confirm', '<input name="confirmation" value="retry">');
      case '/consent/confirm':
        assert.equal(fields.get('confirmation'), 'retry');
        assert.equal(request.headers.get('referer'), `${uts}/consent/allow`);
        return refresh(callback);
      default:
        assert.fail(`Unexpected request to ${url.pathname}`);
    }
  });
  assert.equal((await authorize()).href, callback);
  assert.deepEqual(
    requests.map(request => request.method),
    ['GET', 'POST', 'POST', 'POST', 'POST', 'POST']
  );
});

test('Web consumes the direct code verification callback once with the transaction cookie', async t => {
  let signedIn = false;
  const requests = mockFetch(t, (url, request) => {
    switch (url.pathname) {
      case '/api/profile':
        return signedIn
          ? Response.json({ user: { id: 'user', email } })
          : new Response(null, { status: 401 });
      case '/api/auth/uts/start': {
        const response = form('/continue');
        response.headers.set('set-cookie', 'transaction=web; HttpOnly');
        return response;
      }
      case '/continue':
        return refresh(`${uts}/authorize?client_id=web&state=web`);
      case '/authorize':
        assert.equal(url.origin, uts);
        assert.equal(url.searchParams.get('state'), 'web');
        return form('/signin/email/code', '<input name="code">');
      case '/signin/email/code':
        return redirect(callback);
      case '/api/auth/uts/callback':
        assert.equal(request.headers.get('cookie'), 'transaction=web');
        signedIn = true;
        return form('/finish/submit');
      case '/finish/submit':
        return redirect('done');
      case '/finish/done':
        return new Response('Welcome');
      case '/api/auth/account-verification':
        return Response.json({ status: true });
      case '/api/profile/balance':
        return Response.json({ balance: 10 });
      case '/api/openrouter/models':
        return Response.json({ data: [] });
      default:
        assert.fail(`Unexpected request to ${url.pathname}`);
    }
  });
  assert.equal((await signInAndOnboardWebUser(user)).userId, 'user');
  assert.equal(requests.filter(request => request.url === callback).length, 1);
});

function scriptedFetch(t: TestContext, responses: Response[]) {
  const pending = [...responses];
  return mockFetch(t, url => {
    const response = pending.shift();
    assert.ok(response, `Unexpected request to ${url.origin}${url.pathname}`);
    return response;
  });
}

for (const [step, start, ...responses] of [
  ['start', outside],
  ['meta refresh', undefined, refresh('https://external.invalid')],
  ['form targeting the callback', undefined, form(callback, '<input name="email">')],
  ['POST redirect', undefined, form('/signin/email', '<input name="email">'), redirect(outside)],
] as const) {
  test(`UTS rejects an unexpected origin before fetching it: ${step}`, async t => {
    const requests = scriptedFetch(t, responses);
    await assert.rejects(authorize(start), /Unexpected navigation origin/);
    assert.equal(requests.length, responses.length);
  });
}

test('a repeated UTS form response exhausts the authorization budget without refetching the page', async t => {
  const requests = mockFetch(t, () => form('/confirm', '<input name="confirmation">'));
  await assert.rejects(authorize(), /Navigation exceeded 40 steps/);
  assert.equal(requests.length, 40);
  assert.ok(requests.slice(1).every(request => request.method === 'POST'));
});

const webHandoff = () => [redirect(`${uts}/authorize`), redirect(callback)];
for (const [step, ...responses] of [
  ['start form', form(outside)],
  ['start meta refresh', refresh(outside)],
  ['callback meta refresh', ...webHandoff(), refresh(uts)],
  ['callback form', ...webHandoff(), form(uts)],
  ['callback POST redirect', ...webHandoff(), form('/continue'), redirect(outside)],
] as const) {
  test(`Web rejects an unexpected origin at ${step}`, async t => {
    const requests = scriptedFetch(t, [new Response(null, { status: 401 }), ...responses]);
    await assert.rejects(signInAndOnboardWebUser(user), /Unexpected navigation origin/);
    assert.equal(requests.length, 1 + responses.length);
  });
}

test('Web counts meta refreshes, submissions and HTTP redirects against one callback budget', async t => {
  let steps = 0;
  mockFetch(t, url => {
    if (url.pathname === '/api/profile') return new Response(null, { status: 401 });
    if (url.pathname === '/api/auth/uts/start') return redirect(`${uts}/authorize`);
    if (url.origin === uts) return redirect(callback);
    steps += 1;
    assert.ok(steps <= 12);
    if (url.pathname === '/loop') return form('/submit');
    if (url.pathname === '/submit') return redirect('/again');
    return refresh('/loop');
  });
  await assert.rejects(signInAndOnboardWebUser(user), /Navigation exceeded 12 steps/);
  assert.equal(steps, 12);
});

const now = 1_800_000_000;
const clientId = 'local-client';

async function verifyDcr(
  t: TestContext,
  options: {
    claims?: Record<string, unknown>;
    keyAlg?: string;
    afterLogout?: (redirectUri: string, state: string) => Response;
  } = {}
) {
  t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
  const { SignJWT }: typeof jose = createRequire(
    new URL('../../../services/uts/package.json', import.meta.url)
  )('jose');
  const { subtle } = webcrypto;
  const alg = 'ML-DSA-87';
  const key = await subtle.importKey('raw-seed', new Uint8Array(32).fill(1), alg, true, ['sign']);
  const jwk = await subtle.exportKey('jwk', await subtle.getPublicKey(key, ['verify']));
  let nonce: string | null = null;
  let authorizationRedirect = '';
  let logoutRedirect = '';
  mockFetch(t, async (url, request) => {
    const params = url.searchParams;
    switch (url.pathname) {
      case '/.well-known/openid-configuration':
        return Response.json({
          issuer: uts,
          authorization_endpoint: `${uts}/authorize`,
          registration_endpoint: `${uts}/register`,
          token_endpoint: `${uts}/token`,
          userinfo_endpoint: `${uts}/userinfo`,
          revocation_endpoint: `${uts}/revoke`,
          end_session_endpoint: `${uts}/logout`,
          jwks_uri: 'http://localhost:8801/jwks',
        });
      case '/register':
        return Response.json({ client_id: clientId });
      case '/authorize': {
        const uri = params.get('redirect_uri');
        const state = params.get('state');
        assert.ok(uri && state);
        if (params.get('prompt') === 'none') {
          return (
            options.afterLogout?.(uri, state) ??
            new Response('The authorization needs the user', { status: 400 })
          );
        }
        nonce = params.get('nonce');
        authorizationRedirect = `${uri}?state=${state}&code=once`;
        const code = form('/signin/email/code', '<input name="code">');
        code.headers.set('set-cookie', 'login=uts');
        return code;
      }
      case '/signin/email/code':
        return redirect(authorizationRedirect);
      case '/callback':
        assert.equal(request.redirect, 'error');
        assert.equal(request.headers.has('cookie'), false);
        return new Response('ok');
      case '/token': {
        const idToken = await new SignJWT({
          iss: uts,
          sub: 'user',
          aud: clientId,
          nonce,
          email,
          email_verified: true,
          iat: now,
          exp: now + 60,
          ...options.claims,
        })
          .setProtectedHeader({ alg, kid: 'test' })
          .sign(key);
        return Response.json({ id_token: idToken, access_token: 'local' });
      }
      case '/jwks':
        assert.equal(request.redirect, 'manual');
        return Response.json({ keys: [{ ...jwk, alg: options.keyAlg ?? alg, kid: 'test' }] });
      case '/userinfo':
        return Response.json({ email, email_verified: true });
      case '/logout':
        logoutRedirect = `${params.get('post_logout_redirect_uri')}?state=${params.get('state')}`;
        return form('/logout/confirm', '<input name="logout_binding" value="local">');
      case '/logout/confirm':
        return redirect(logoutRedirect);
      default:
        assert.fail(`Unexpected request to ${url.pathname}`);
    }
  });
  return verifyThirdPartyOidc(user);
}

test('DCR verifies a signed multi-audience ID token within skew and accepts the local prompt=none refusal', async t => {
  const result = await verifyDcr(t, {
    claims: { aud: [clientId, 'other'], azp: clientId, iat: now + 2, nbf: now + 2 },
  });
  assert.equal(result.idTokenAlg, 'ML-DSA-87');
  assert.equal(result.afterLogoutError, 'login_required');
});

test('DCR rejects a mismatched JWKS algorithm before importing the key', async t => {
  await assert.rejects(verifyDcr(t, { keyAlg: 'ML-DSA-65' }), { code: 'ERR_JWKS_NO_MATCHING_KEY' });
});

for (const [name, claims, reason] of [
  ['future nbf', { nbf: now + 30 }, /nbf/],
  ['future iat', { iat: now + 30 }, /iat/],
  ['missing iat', { iat: undefined }, /iat/],
  ['expired token', { iat: now - 60, exp: now - 30 }, /exp/],
  ['wrong azp', { azp: 'other' }, /azp/],
  ['missing multi-audience azp', { aud: [clientId, 'other'] }, /azp/],
] as const) {
  test(`DCR rejects signed ID token with ${name}`, async t => {
    await assert.rejects(verifyDcr(t, { claims }), reason);
  });
}

test('post-logout callback accepts login_required with the prompt state', async t => {
  const result = await verifyDcr(t, {
    afterLogout: (uri, state) => redirect(`${uri}?error=login_required&state=${state}`),
  });
  assert.equal(result.loggedOut, true);
});

test('post-logout redirect rejects login_required from a different origin even with matching state', async t => {
  await assert.rejects(
    verifyDcr(t, {
      afterLogout: (_, state) => redirect(`${outside}?error=login_required&state=${state}`),
    }),
    /Unexpected navigation origin/
  );
});

test('post-logout redirect rejects login_required with unrelated state', async t => {
  await assert.rejects(
    verifyDcr(t, { afterLogout: uri => redirect(`${uri}?error=login_required&state=other`) }),
    /state mismatch/
  );
});
