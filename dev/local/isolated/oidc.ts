import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type * as jose from '../../../services/uts/node_modules/jose';

export type FormField = {
  name: string;
  type: string;
  value: string;
  checked: boolean;
  options?: Array<{ value: string; selected: boolean }>;
};

export type ParsedForm = {
  action: string;
  method: 'GET' | 'POST';
  fields: FormField[];
};

function decodeHtml(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'");
}

function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(
    attributes
  );
  if (!match) return undefined;
  return decodeHtml(match[2] ?? match[3] ?? match[4] ?? '');
}

export function parseForms(html: string, pageUrl: URL): ParsedForm[] {
  const forms: ParsedForm[] = [];
  const formPattern = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  for (const match of html.matchAll(formPattern)) {
    const attributes = match[1] ?? '';
    const body = match[2] ?? '';
    const action = new URL(attribute(attributes, 'action') ?? '', pageUrl).toString();
    const method =
      (attribute(attributes, 'method') ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const fields: FormField[] = [];
    for (const input of body.matchAll(/<input\b([^>]*?)\/?>/gi)) {
      const attrs = input[1] ?? '';
      const name = attribute(attrs, 'name');
      if (name === undefined || name === '') continue;
      const type = (attribute(attrs, 'type') ?? 'text').toLowerCase();
      fields.push({
        name,
        type,
        value: attribute(attrs, 'value') ?? '',
        checked: /\bchecked\b/i.test(attrs),
      });
    }
    for (const select of body.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
      const attrs = select[1] ?? '';
      const name = attribute(attrs, 'name');
      if (name === undefined || name === '') continue;
      const options: Array<{ value: string; selected: boolean }> = [];
      for (const option of (select[2] ?? '').matchAll(/<option\b([^>]*)>/gi)) {
        const optAttrs = option[1] ?? '';
        const value = attribute(optAttrs, 'value') ?? '';
        options.push({ value, selected: /\bselected\b/i.test(optAttrs) });
      }
      const first = options[0];
      if (first === undefined) continue;
      fields.push({
        name,
        type: 'select',
        value: options.find(option => option.selected)?.value ?? first.value,
        checked: false,
        options,
      });
    }
    for (const textarea of body.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
      const attrs = textarea[1] ?? '';
      const name = attribute(attrs, 'name');
      if (name === undefined || name === '') continue;
      fields.push({
        name,
        type: 'textarea',
        value: decodeHtml(textarea[2] ?? ''),
        checked: false,
      });
    }
    for (const button of body.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
      const attrs = button[1] ?? '';
      const name = attribute(attrs, 'name');
      if (name === undefined || name === '') continue;
      fields.push({
        name,
        type: 'submit',
        value: attribute(attrs, 'value') ?? '',
        checked: false,
      });
    }
    forms.push({ action, method, fields });
  }
  return forms;
}

export class CookieJar {
  private readonly cookies = new Map<string, string>();

  capture(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const values = headers.getSetCookie
      ? headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter((value): value is string => value !== null);
    for (const header of values) {
      const first = header.split(';')[0] ?? '';
      const separator = first.indexOf('=');
      if (separator <= 0) continue;
      const name = first.slice(0, separator).trim();
      const value = first.slice(separator + 1).trim();
      if (value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

type BrowserRequest = { method?: string; headers?: Record<string, string>; body?: string };
type Submission = {
  form: ParsedForm;
  fields?: Record<string, string | (() => Promise<string>)>;
  includeAllCheckboxes?: boolean;
};

function checkOrigin(url: URL, origin: string, handoffOrigin?: string): void {
  if (url.origin !== origin && url.origin !== handoffOrigin) {
    throw new Error(`Unexpected navigation origin ${url.origin}`);
  }
  assertLoopbackUrl(url, 'Navigation target');
}

function redirectLocation(response: Response): string | undefined {
  if (response.status < 300 || response.status >= 400) return undefined;
  const location = response.headers.get('location');
  if (!location) throw new Error('Redirect without Location');
  return location;
}

function metaRefresh(html: string): string | undefined {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (attribute(tag, 'http-equiv')?.toLowerCase() !== 'refresh') continue;
    const content = attribute(tag, 'content') ?? '';
    return /\burl\s*=\s*['"]?([^'"]+)/i.exec(content)?.[1]?.trim();
  }
  return undefined;
}

export class BrowserClient {
  readonly jar = new CookieJar();
  readonly origin: string;
  private readonly log: (message: string) => void;

  constructor(origin: string, log: (message: string) => void = () => undefined) {
    this.origin = assertLoopbackUrl(origin, 'Browser origin').origin;
    this.log = log;
  }

  async request(
    url: string | URL,
    init: BrowserRequest = {},
    origin = this.origin
  ): Promise<Response> {
    checkOrigin(new URL(url), origin);
    const headers: Record<string, string> = {
      accept: 'text/html,application/xhtml+xml',
      ...(init.headers ?? {}),
    };
    const cookie = this.jar.header();
    if (cookie !== '') headers.cookie = cookie;
    const response = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    this.jar.capture(response);
    return response;
  }

  private async formRequest(
    { form, fields, includeAllCheckboxes }: Submission,
    origin: string,
    referer: string
  ): Promise<{ url: URL; init: BrowserRequest }> {
    const url = new URL(form.action);
    checkOrigin(url, origin);
    const body = new URLSearchParams();
    for (const field of form.fields) {
      if (field.type === 'submit') continue;
      if (field.type === 'checkbox') {
        if (field.checked || includeAllCheckboxes === true) {
          body.append(field.name, field.value);
        }
        continue;
      }
      body.append(field.name, field.value);
    }
    for (const [name, value] of Object.entries(fields ?? {})) {
      body.set(name, typeof value === 'function' ? await value() : value);
    }
    if (form.method === 'GET') {
      for (const [key, value] of body) url.searchParams.set(key, value);
      return { url, init: {} };
    }
    this.log(`submit form ${url.pathname}=${[...new Set(body.keys())].join(',')}`);
    return {
      url,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin, referer },
        body: body.toString(),
      },
    };
  }

  async navigate(input: {
    startUrl: URL;
    initialRequest?: BrowserRequest;
    formReferer?: string;
    origin?: string;
    handoffOrigin?: string;
    maxSteps: number;
    selectForm: (forms: ParsedForm[]) => Submission | undefined;
  }): Promise<{ url: URL; response: Response; body: string }> {
    const origin = assertLoopbackUrl(input.origin ?? this.origin, 'Navigation origin').origin;
    const handoff =
      input.handoffOrigin === undefined
        ? undefined
        : assertLoopbackUrl(input.handoffOrigin, 'Handoff origin').origin;
    let url = input.startUrl;
    let init = input.initialRequest ?? {};
    for (let step = 0; step < input.maxSteps; step += 1) {
      const response = await this.request(url, init, origin);
      if (response.url) {
        url = new URL(response.url);
        checkOrigin(url, origin);
      }
      const location = redirectLocation(response);
      const body = location === undefined ? await response.text() : '';
      const target = location ?? (response.ok ? metaRefresh(body) : undefined);
      if (target !== undefined) {
        url = new URL(target, url);
        checkOrigin(url, origin, handoff);
        if (url.origin === handoff) return { url, response, body };
        init = { headers: { referer: `${origin}/` } };
        continue;
      }
      const submission = response.ok ? input.selectForm(parseForms(body, url)) : undefined;
      if (!submission) {
        if (handoff !== undefined) {
          throw new Error(`No handoff at ${url.pathname} (${response.status}): ${snippet(body)}`);
        }
        return { url, response, body };
      }
      ({ url, init } = await this.formRequest(submission, origin, input.formReferer ?? url.href));
    }
    throw new Error(`Navigation exceeded ${input.maxSteps} steps at ${url.pathname}`);
  }
}

function snippet(body: string): string {
  return body
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function callbackServer(): Promise<{
  redirectUri: string;
  waitForRedirect(timeoutMs: number): Promise<URL>;
  nextRedirect(timeoutMs: number): Promise<URL>;
  close(): Promise<void>;
}> {
  const redirects: URL[] = [];
  const waiters: Array<(url: URL) => void> = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter(url);
    else redirects.push(url);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Loopback callback server has no port'));
        return;
      }
      const redirectUri = `http://127.0.0.1:${address.port}/callback`;
      const take = (timeoutMs: number): Promise<URL> => {
        const queued = redirects.shift();
        if (queued !== undefined) return Promise.resolve(queued);
        return new Promise((res, rej) => {
          const timer = setTimeout(
            () => rej(new Error('Timed out waiting for loopback redirect')),
            timeoutMs
          );
          waiters.push(url => {
            clearTimeout(timer);
            res(url);
          });
        });
      };
      resolve({
        redirectUri,
        waitForRedirect: take,
        nextRedirect: take,
        close: () =>
          new Promise(done => {
            server.close(() => done());
          }),
      });
    });
  });
}

type Discovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  revocation_endpoint: string;
  registration_endpoint: string;
  end_session_endpoint: string;
  jwks_uri: string;
};

function assertLoopbackUrl(value: string | URL, label: string): URL {
  const url = value instanceof URL ? value : new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error(`${label} is not a loopback http URL`);
  }
  return url;
}

async function verifyIdToken(input: {
  idToken: string;
  jwksUri: string;
  issuer: string;
  clientId: string;
  nonce: string;
  email: string;
}): Promise<{ alg: string; emailVerified: boolean }> {
  const utsRequire = createRequire(new URL('../../../services/uts/package.json', import.meta.url));
  const { createRemoteJWKSet, jwtVerify }: typeof jose = utsRequire('jose');
  const keys = createRemoteJWKSet(assertLoopbackUrl(input.jwksUri, 'jwks_uri'));
  const { protectedHeader, payload } = await jwtVerify(input.idToken, keys, {
    algorithms: ['ML-DSA-87', 'EdDSA', 'RS256', 'ES256', 'PS256'],
    issuer: input.issuer,
    audience: input.clientId,
    requiredClaims: ['iat', 'exp'],
    maxTokenAge: 600,
    clockTolerance: 5,
  });
  if (
    payload.iat === undefined ||
    payload.exp === undefined ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= payload.iat ||
    (payload.nbf !== undefined && (!Number.isFinite(payload.nbf) || payload.nbf >= payload.exp))
  ) {
    throw new Error('Invalid ID token lifetime');
  }
  if (Array.isArray(payload.aud) && payload.aud.some(aud => typeof aud !== 'string')) {
    throw new Error('Invalid ID token audience');
  }
  const multipleAudiences = Array.isArray(payload.aud) && payload.aud.length > 1;
  if ((multipleAudiences || payload.azp !== undefined) && payload.azp !== input.clientId) {
    throw new Error('ID token azp mismatch');
  }
  if (payload.nonce !== input.nonce) throw new Error('ID token nonce mismatch');
  if (payload.email !== input.email) throw new Error('ID token email mismatch');
  return { alg: protectedHeader.alg, emailVerified: payload.email_verified === true };
}

async function visitCallback(url: URL): Promise<void> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Loopback callback failed (${response.status})`);
}

function checkState(url: URL, expected: string, label: string): void {
  const states = url.searchParams.getAll('state');
  if (states.length !== 1 || states[0] !== expected) throw new Error(`${label} state mismatch`);
}

export async function driveToCallback(input: {
  browser: BrowserClient;
  startUrl: string;
  utsOrigin: string;
  callbackOrigin: string;
  email: string;
  getCode: (email: string) => Promise<string>;
  logout?: boolean;
  stopBeforeCallback?: boolean;
}): Promise<URL> {
  const { url } = await input.browser.navigate({
    startUrl: new URL(input.startUrl),
    initialRequest: { headers: { referer: `${input.utsOrigin}/` } },
    origin: input.utsOrigin,
    handoffOrigin: input.callbackOrigin,
    maxSteps: 40,
    selectForm(forms): Submission | undefined {
      const posts = forms.filter(form => form.method === 'POST');
      const withField = (...names: string[]) =>
        posts.find(form => form.fields.some(field => names.includes(field.name)));
      const consent = withField('decision', 'confirmation');
      if (input.logout) {
        const form = withField('logout_binding') ?? consent;
        return form && { form };
      }
      if (consent) {
        const fields: Record<string, string> = {};
        for (const field of consent.fields) {
          if (field.name === 'decision') fields.decision = 'allow';
          if (
            field.name === 'organization' &&
            field.options?.some(option => option.value === 'personal')
          ) {
            fields.organization = 'personal';
          }
        }
        return { form: consent, fields, includeAllCheckboxes: true };
      }
      const code = withField('code');
      if (code) return { form: code, fields: { code: () => input.getCode(input.email) } };
      const signup =
        posts.find(form => new URL(form.action).pathname.endsWith('/signin/create')) ??
        withField('id');
      if (signup) {
        return { form: signup, fields: { 'cf-turnstile-response': 'local-action:create-account' } };
      }
      const email = withField('email');
      if (email) {
        return {
          form: email,
          fields: { email: input.email, 'cf-turnstile-response': 'local-action:email-sign-in' },
        };
      }
      return undefined;
    },
  });
  if (!input.stopBeforeCallback) await visitCallback(url);
  return url;
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export type ThirdPartyOidcVerification = {
  issuer: string;
  registration: 'loopback-dcr';
  scopes: string[];
  pkce: 'S256';
  idTokenAlg: string;
  idTokenEmailVerified: boolean;
  userinfoEmailVerified: boolean;
  refreshRotated: boolean;
  revocationRejected: boolean;
  loggedOut: boolean;
  logoutConfirmPage: boolean;
  afterLogoutError: string;
};

export async function verifyThirdPartyOidc(input: {
  utsOrigin: string;
  email: string;
  getCode: (email: string) => Promise<string>;
  log?: (message: string) => void;
}): Promise<ThirdPartyOidcVerification> {
  const log = input.log ?? (() => undefined);
  const issuer = assertLoopbackUrl(input.utsOrigin, 'UTS origin');
  const discoveryResponse = await fetch(new URL('/.well-known/openid-configuration', issuer), {
    redirect: 'error',
  });
  if (!discoveryResponse.ok) {
    throw new Error(`OIDC discovery failed: ${discoveryResponse.status}`);
  }
  const discovery = (await discoveryResponse.json()) as Discovery;
  if (discovery.issuer !== input.utsOrigin) {
    throw new Error(`Unexpected UTS issuer ${discovery.issuer}`);
  }
  for (const [label, value] of Object.entries({
    authorization_endpoint: discovery.authorization_endpoint,
    token_endpoint: discovery.token_endpoint,
    userinfo_endpoint: discovery.userinfo_endpoint,
    revocation_endpoint: discovery.revocation_endpoint,
    registration_endpoint: discovery.registration_endpoint,
    end_session_endpoint: discovery.end_session_endpoint,
  })) {
    checkOrigin(assertLoopbackUrl(value, label), issuer.origin);
  }
  assertLoopbackUrl(discovery.jwks_uri, 'jwks_uri');

  const callback = await callbackServer();
  try {
    const callbackOrigin = new URL(callback.redirectUri).origin;
    const registrationBody = {
      client_name: 'PF0 local OIDC verification',
      redirect_uris: [callback.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    const registration = await fetch(discovery.registration_endpoint, {
      redirect: 'error',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registrationBody),
    });
    if (registration.status !== 201 && registration.status !== 200) {
      throw new Error(
        `Dynamic client registration failed (${registration.status}): ${await registration.text()}`
      );
    }
    const registered = (await registration.json()) as { client_id?: string };
    const clientId = registered.client_id;
    if (typeof clientId !== 'string' || clientId === '') {
      throw new Error('Dynamic client registration returned no client_id');
    }
    log(`registered loopback client ${clientId}`);

    const verifier = base64url(randomBytes(32));
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const state = base64url(randomBytes(16));
    const nonce = base64url(randomBytes(16));
    const authorizationUrl = new URL(discovery.authorization_endpoint);
    authorizationUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callback.redirectUri,
      response_type: 'code',
      scope: 'openid email',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();

    const browser = new BrowserClient(input.utsOrigin, log);
    const callbackUrl = await driveToCallback({
      browser,
      startUrl: authorizationUrl.toString(),
      utsOrigin: input.utsOrigin,
      callbackOrigin,
      email: input.email,
      getCode: input.getCode,
    });
    checkState(callbackUrl, state, 'Authorization callback');
    const error = callbackUrl.searchParams.get('error');
    if (error !== null) throw new Error(`Authorization failed: ${error}`);
    const code = callbackUrl.searchParams.get('code');
    if (code === null) throw new Error('Authorization callback has no code');

    const exchange = await fetch(discovery.token_endpoint, {
      redirect: 'error',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callback.redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    if (exchange.status !== 200) {
      throw new Error(`Token exchange failed (${exchange.status}): ${await exchange.text()}`);
    }
    const tokens = (await exchange.json()) as {
      access_token?: string;
      id_token?: string;
      refresh_token?: string;
    };
    if (typeof tokens.access_token !== 'string' || typeof tokens.id_token !== 'string') {
      throw new Error('Token response is missing access_token or id_token');
    }
    const idToken = await verifyIdToken({
      idToken: tokens.id_token,
      jwksUri: discovery.jwks_uri,
      issuer: discovery.issuer,
      clientId,
      nonce,
      email: input.email,
    });
    if (!idToken.emailVerified) throw new Error('ID token email is not verified');

    const userinfoResponse = await fetch(discovery.userinfo_endpoint, {
      redirect: 'error',
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (!userinfoResponse.ok) throw new Error(`Userinfo failed: ${userinfoResponse.status}`);
    const userinfo = (await userinfoResponse.json()) as {
      email?: string;
      email_verified?: boolean;
    };
    if (userinfo.email !== input.email || userinfo.email_verified !== true) {
      throw new Error('Userinfo did not confirm the verified email');
    }

    let refreshRotated = false;
    let currentRefreshToken = tokens.refresh_token;
    if (currentRefreshToken !== undefined) {
      const refreshed = await fetch(discovery.token_endpoint, {
        redirect: 'error',
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: currentRefreshToken,
          client_id: clientId,
        }).toString(),
      });
      if (refreshed.status !== 200) {
        throw new Error(`Refresh failed (${refreshed.status}): ${await refreshed.text()}`);
      }
      const rotated = (await refreshed.json()) as { refresh_token?: string };
      if (
        typeof rotated.refresh_token !== 'string' ||
        rotated.refresh_token === currentRefreshToken
      ) {
        throw new Error('Refresh token did not rotate');
      }
      refreshRotated = true;
      currentRefreshToken = rotated.refresh_token;
    }

    let revocationRejected = false;
    if (currentRefreshToken !== undefined) {
      const revoke = await fetch(discovery.revocation_endpoint, {
        redirect: 'error',
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: currentRefreshToken,
          token_type_hint: 'refresh_token',
          client_id: clientId,
        }).toString(),
      });
      if (!revoke.ok) throw new Error(`Refresh revocation failed: ${revoke.status}`);
      const afterRevoke = await fetch(discovery.token_endpoint, {
        redirect: 'error',
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: currentRefreshToken,
          client_id: clientId,
        }).toString(),
      });
      if (afterRevoke.status === 200) throw new Error('Revoked refresh token was accepted');
      const body = (await afterRevoke.json().catch(() => ({}))) as { error?: string };
      if (body.error !== 'invalid_grant') {
        throw new Error(`Revoked refresh token error was ${body.error ?? afterRevoke.status}`);
      }
      revocationRejected = true;
    }

    const logoutState = base64url(randomBytes(12));
    const logoutUrl = new URL(discovery.end_session_endpoint);
    logoutUrl.search = new URLSearchParams({
      id_token_hint: tokens.id_token,
      client_id: clientId,
      post_logout_redirect_uri: callback.redirectUri,
      state: logoutState,
    }).toString();
    const logoutRedirect = await driveToCallback({
      browser,
      startUrl: logoutUrl.toString(),
      utsOrigin: input.utsOrigin,
      callbackOrigin,
      email: input.email,
      getCode: input.getCode,
      logout: true,
    });
    checkState(logoutRedirect, logoutState, 'Logout redirect');

    const promptNone = new URL(discovery.authorization_endpoint);
    const promptState = base64url(randomBytes(8));
    promptNone.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callback.redirectUri,
      response_type: 'code',
      scope: 'openid email',
      state: promptState,
      nonce: base64url(randomBytes(8)),
      code_challenge: createHash('sha256')
        .update(base64url(randomBytes(16)))
        .digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'none',
    }).toString();
    const afterLogout = await browser.request(promptNone);
    let afterLogoutError = '';
    const location = redirectLocation(afterLogout);
    if (location !== undefined) {
      const next = new URL(location, promptNone);
      checkOrigin(next, issuer.origin, callbackOrigin);
      checkState(next, promptState, 'Post-logout authorization');
      afterLogoutError = next.searchParams.get('error') ?? '';
      if (next.origin === callbackOrigin && afterLogoutError === 'login_required') {
        await visitCallback(next);
      }
    } else if (afterLogout.status === 400) {
      const text = await afterLogout.text();
      if (
        text.includes('login_required') ||
        /authorization needs the user/i.test(text) ||
        /sign-in request cannot continue/i.test(text)
      ) {
        afterLogoutError = 'login_required';
      } else {
        afterLogoutError = `http400:${snippet(text)}`;
      }
    }
    if (afterLogoutError !== 'login_required') {
      throw new Error(
        `Expected login_required after logout, received ${afterLogoutError || afterLogout.status}`
      );
    }

    return {
      issuer: discovery.issuer,
      registration: 'loopback-dcr',
      scopes: ['openid', 'email'],
      pkce: 'S256',
      idTokenAlg: idToken.alg,
      idTokenEmailVerified: idToken.emailVerified,
      userinfoEmailVerified: userinfo.email_verified,
      refreshRotated,
      revocationRejected,
      loggedOut: true,
      logoutConfirmPage: true,
      afterLogoutError,
    };
  } finally {
    await callback.close();
  }
}
