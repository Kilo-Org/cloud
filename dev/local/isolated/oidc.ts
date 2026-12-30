import { createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto';
import { createServer, type Server } from 'node:http';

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
      if (options.length === 0) continue;
      fields.push({
        name,
        type: 'select',
        value: options.find(option => option.selected)?.value ?? options[0]!.value,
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

export class BrowserClient {
  readonly jar = new CookieJar();
  readonly origin: string;
  private readonly log: (message: string) => void;

  constructor(origin: string, log: (message: string) => void = () => undefined) {
    this.origin = origin;
    this.log = log;
  }

  async request(
    url: string | URL,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<Response> {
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

  async submit(
    form: ParsedForm,
    overrides: {
      fields?: Record<string, string | undefined>;
      includeAllCheckboxes?: boolean;
      postOrigin?: string;
      referer?: string;
    }
  ): Promise<Response> {
    const body = new URLSearchParams();
    for (const field of form.fields) {
      if (field.type === 'submit') continue;
      if (field.type === 'checkbox') {
        if (field.checked || overrides.includeAllCheckboxes === true) {
          body.append(field.name, field.value);
        }
        continue;
      }
      if (overrides.fields !== undefined && Object.hasOwn(overrides.fields, field.name)) {
        const override = overrides.fields[field.name];
        if (override !== undefined) body.append(field.name, override);
        continue;
      }
      body.append(field.name, field.value);
    }
    if (overrides.fields !== undefined) {
      for (const [name, value] of Object.entries(overrides.fields)) {
        if (value === undefined) continue;
        if (!body.has(name)) body.append(name, value);
      }
    }
    const actionUrl = new URL(form.action);
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      origin: overrides.postOrigin ?? this.origin,
    };
    if (overrides.referer !== undefined) headers.referer = overrides.referer;
    if (form.method === 'GET') {
      for (const [key, value] of body) actionUrl.searchParams.set(key, value);
      return await this.request(actionUrl);
    }
    this.log(`submit form ${actionUrl.pathname}=${[...new Set(body.keys())].join(',')}`);
    return await this.request(actionUrl, {
      method: 'POST',
      headers,
      body: body.toString(),
    });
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

async function responseSnippet(response: Response): Promise<string> {
  try {
    return snippet(await response.text());
  } catch {
    return '';
  }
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

function assertLoopbackUrl(value: string, label: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error(`${label} is not a loopback http URL: ${value}`);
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
  const [headerPart, payloadPart, signaturePart] = input.idToken.split('.');
  if (headerPart === undefined || payloadPart === undefined || signaturePart === undefined) {
    throw new Error('ID token is not a compact JWS');
  }
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as {
    alg: string;
    kid?: string;
  };
  const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
  const jwksResponse = await fetch(assertLoopbackUrl(input.jwksUri, 'jwks_uri'));
  if (!jwksResponse.ok) throw new Error(`JWKS request failed: ${jwksResponse.status}`);
  const jwks = (await jwksResponse.json()) as { keys: Array<Record<string, unknown>> };
  const jwk = jwks.keys.find(key => header.kid === undefined || key.kid === header.kid);
  if (jwk === undefined) throw new Error('No JWKS key matches the ID token kid');
  const signingInput = Buffer.from(`${headerPart}.${payloadPart}`);
  const signature = Buffer.from(signaturePart, 'base64url');
  let valid = false;
  if (header.alg === 'ML-DSA-87') {
    const publicKey =
      jwk.kty === 'OKP'
        ? { kty: jwk.kty, crv: jwk.crv, x: jwk.x }
        : { kty: jwk.kty, alg: jwk.alg, pub: jwk.pub };
    const algorithm = jwk.kty === 'OKP' ? String(jwk.crv) : String(jwk.alg);
    const key = await globalThis.crypto.subtle.importKey(
      'jwk',
      publicKey as never,
      algorithm,
      false,
      ['verify']
    );
    valid = await globalThis.crypto.subtle.verify(algorithm, key, signature, signingInput);
  } else if (header.alg === 'EdDSA' && jwk.kty === 'OKP') {
    const key = await globalThis.crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x } as never,
      String(jwk.crv),
      false,
      ['verify']
    );
    valid = await globalThis.crypto.subtle.verify(String(jwk.crv), key, signature, signingInput);
  } else if (header.alg === 'RS256')
    valid = verifySignature(
      'RSA-SHA256',
      signingInput,
      createPublicKey({ key: jwk as never, format: 'jwk' }),
      signature
    );
  else if (header.alg === 'ES256')
    valid = verifySignature(
      'sha256',
      signingInput,
      { key: createPublicKey({ key: jwk as never, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      signature
    );
  else if (header.alg === 'PS256')
    valid = verifySignature(
      'sha256',
      signingInput,
      { key: createPublicKey({ key: jwk as never, format: 'jwk' }), padding: 6, saltLength: 32 },
      signature
    );
  if (!valid) throw new Error(`ID token signature verification failed (${header.alg})`);

  if (payload.iss !== input.issuer) throw new Error('ID token issuer mismatch');
  const aud = payload.aud;
  const audienceMatches =
    typeof aud === 'string'
      ? aud === input.clientId
      : Array.isArray(aud) && aud.includes(input.clientId);
  if (!audienceMatches) throw new Error('ID token audience mismatch');
  if (payload.nonce !== input.nonce) throw new Error('ID token nonce mismatch');
  if (payload.email !== input.email) throw new Error('ID token email mismatch');
  if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) {
    throw new Error('ID token is expired');
  }
  return { alg: header.alg, emailVerified: payload.email_verified === true };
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
  let url = new URL(input.startUrl);
  const uts = new URL(input.utsOrigin);
  let codeRequested = false;
  for (let step = 0; step < 40; step += 1) {
    const response = await input.browser.request(url, {
      headers: { referer: `${input.utsOrigin}/` },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) throw new Error('Redirect without Location');
      const next = new URL(location, url);
      if (next.origin === input.callbackOrigin) {
        if (input.stopBeforeCallback !== true) {
          await fetch(next, { signal: AbortSignal.timeout(5000) });
        }
        return next;
      }
      if (next.origin !== uts.origin && next.origin !== input.callbackOrigin) {
        throw new Error(`Unexpected redirect origin ${next.origin}`);
      }
      url = next;
      continue;
    }
    if (!response.ok) {
      throw new Error(
        `Authorization page returned ${response.status} at ${url.pathname}: ${await responseSnippet(response)}`
      );
    }
    const html = await response.text();
    if (/<meta[^>]+http-equiv=["']refresh["']/i.test(html)) {
      const refresh = /url=([^"'>\s]+)/i.exec(html)?.[1];
      if (refresh !== undefined) {
        url = new URL(decodeHtml(refresh), url);
        continue;
      }
    }
    const forms = parseForms(html, url);
    const emailForm = forms.find(
      form =>
        form.method === 'POST' &&
        form.fields.some(field => field.name === 'email') &&
        !form.fields.some(field => field.name === 'code')
    );
    const codeForm = forms.find(
      form => form.method === 'POST' && form.fields.some(field => field.name === 'code')
    );
    const signupForm = forms.find(
      form =>
        form.method === 'POST' &&
        (new URL(form.action).pathname.endsWith('/signin/create') ||
          (/signin\/create/.test(form.action) && form.fields.some(field => field.name === 'id')))
    );
    const logoutForm = forms.find(
      form => form.method === 'POST' && form.fields.some(field => field.name === 'logout_binding')
    );
    const consentForm = forms.find(
      form =>
        form.method === 'POST' &&
        (form.fields.some(field => field.name === 'decision') ||
          form.fields.some(field => field.name === 'confirmation'))
    );
    if (input.logout === true && (logoutForm !== undefined || consentForm !== undefined)) {
      const response2 = await input.browser.submit(logoutForm ?? consentForm!, {
        postOrigin: input.utsOrigin,
        referer: url.toString(),
      });
      if (response2.status >= 300 && response2.status < 400) {
        const location = response2.headers.get('location');
        if (location !== null) {
          const next = new URL(location, url);
          if (next.origin === input.callbackOrigin) {
            await fetch(next, { signal: AbortSignal.timeout(5000) });
            return next;
          }
          url = next;
          continue;
        }
      }
      throw new Error(
        `Logout confirmation returned ${response2.status}: ${await responseSnippet(response2)}`
      );
    }
    if (consentForm !== undefined) {
      const overrides: Record<string, string | undefined> = {};
      for (const field of consentForm.fields) {
        if (field.name === 'decision') overrides.decision = 'allow';
        if (field.name === 'organization') {
          const personal = field.options?.find(option => option.value === 'personal');
          overrides.organization = personal?.value ?? field.value;
        }
      }
      const submitted = await input.browser.submit(consentForm, {
        fields: overrides,
        includeAllCheckboxes: true,
        postOrigin: input.utsOrigin,
        referer: url.toString(),
      });
      if (submitted.status >= 300 && submitted.status < 400) {
        const location = submitted.headers.get('location');
        if (location === null) throw new Error('Consent redirect without Location');
        const next = new URL(location, url);
        if (next.origin === input.callbackOrigin) {
          await fetch(next, { signal: AbortSignal.timeout(5000) });
          return next;
        }
        if (next.origin !== uts.origin)
          throw new Error(`Unexpected consent redirect ${next.origin}`);
        url = next;
        continue;
      }
      if (!submitted.ok) {
        throw new Error(
          `Consent submission failed (${submitted.status}): ${await responseSnippet(submitted)}`
        );
      }
      const submittedHtml = await submitted.text();
      const retryForm = parseForms(submittedHtml, url).find(form =>
        form.fields.some(field => field.name === 'decision')
      );
      if (retryForm === undefined) {
        throw new Error(`Consent page did not redirect: ${snippet(submittedHtml)}`);
      }
      url = url;
      continue;
    }
    if (emailForm !== undefined) {
      const submitted = await input.browser.submit(emailForm, {
        fields: {
          email: input.email,
          'cf-turnstile-response': 'local-action:email-sign-in',
        },
        postOrigin: input.utsOrigin,
        referer: url.toString(),
      });
      if (submitted.status >= 300 && submitted.status < 400) {
        const location = submitted.headers.get('location');
        if (location === null) throw new Error('Sign-in start redirect without Location');
        url = new URL(location, url);
        if (url.origin === input.callbackOrigin) {
          await fetch(url, { signal: AbortSignal.timeout(5000) });
          return url;
        }
        continue;
      }
      if (!submitted.ok) {
        throw new Error(
          `Email sign-in start failed (${submitted.status}): ${await responseSnippet(submitted)}`
        );
      }
      url = new URL(submitted.url || url.toString());
      const retryHtml = await submitted.text();
      const nextForms = parseForms(retryHtml, url);
      const nextCode = nextForms.find(form => form.fields.some(field => field.name === 'code'));
      if (nextCode === undefined) {
        throw new Error(`Email start did not reach code form: ${snippet(retryHtml)}`);
      }
      const code = await input.getCode(input.email);
      const verified = await input.browser.submit(nextCode, {
        fields: { code },
        postOrigin: input.utsOrigin,
        referer: url.toString(),
      });
      if (verified.status >= 300 && verified.status < 400) {
        const location = verified.headers.get('location');
        if (location === null) throw new Error('Email verification redirect without Location');
        const next = new URL(location, url);
        if (next.origin === input.callbackOrigin) {
          await fetch(next, { signal: AbortSignal.timeout(5000) });
          return next;
        }
        url = next;
        continue;
      }
      if (!verified.ok) {
        throw new Error(
          `Email code verification failed (${verified.status}): ${await responseSnippet(verified)}`
        );
      }
      url = new URL(verified.url || url.toString());
      const verifiedHtml = await verified.text();
      const formsAfterCode = parseForms(verifiedHtml, url);
      const createForm = formsAfterCode.find(
        form =>
          form.method === 'POST' &&
          (new URL(form.action).pathname.endsWith('/signin/create') ||
            form.fields.some(field => field.name === 'id'))
      );
      if (createForm !== undefined) {
        const created = await input.browser.submit(createForm, {
          fields: { 'cf-turnstile-response': 'local-action:create-account' },
          postOrigin: input.utsOrigin,
          referer: url.toString(),
        });
        if (created.status >= 300 && created.status < 400) {
          const location = created.headers.get('location');
          if (location === null) throw new Error('Account create redirect without Location');
          const next = new URL(location, url);
          if (next.origin === input.callbackOrigin) {
            await fetch(next, { signal: AbortSignal.timeout(5000) });
            return next;
          }
          url = next;
          continue;
        }
        if (!created.ok) {
          throw new Error(
            `Account creation failed (${created.status}): ${await responseSnippet(created)}`
          );
        }
        url = new URL(created.url || url.toString());
        const createdHtml = await created.text();
        const afterCreate = parseForms(createdHtml, url);
        const consentAfterCreate = afterCreate.find(form =>
          form.fields.some(field => field.name === 'decision' || field.name === 'confirmation')
        );
        if (consentAfterCreate !== undefined) {
          url = new URL(created.url || url.toString());
          continue;
        }
        throw new Error(
          `Account creation did not return to authorization: ${snippet(createdHtml)}`
        );
      }
      url = new URL(verified.url || url.toString());
      if (url.toString() === input.startUrl && codeRequested) {
        throw new Error('Sign-in loop detected');
      }
      codeRequested = true;
      continue;
    }
    if (codeForm !== undefined) {
      const code = await input.getCode(input.email);
      const verified = await input.browser.submit(codeForm, {
        fields: { code },
        postOrigin: input.utsOrigin,
        referer: url.toString(),
      });
      if (verified.status >= 300 && verified.status < 400) {
        const location = verified.headers.get('location');
        if (location === null) throw new Error('Email verification redirect without Location');
        url = new URL(location, url);
        continue;
      }
      if (!verified.ok) {
        throw new Error(
          `Email code verification failed (${verified.status}): ${await responseSnippet(verified)}`
        );
      }
      url = new URL(verified.url || url.toString());
      const verifiedHtml = await verified.text();
      const nextForm = parseForms(verifiedHtml, url).find(form => form.method === 'POST');
      if (
        nextForm !== undefined &&
        nextForm.fields.some(
          field => field.name === 'id' || field.name === 'decision' || field.name === 'confirmation'
        )
      ) {
        // Handled by the next loop iteration via re-render below.
        const submitted2 = nextForm.fields.some(field => field.name === 'id')
          ? await input.browser.submit(nextForm, {
              fields: { 'cf-turnstile-response': 'local-action:create-account' },
              postOrigin: input.utsOrigin,
              referer: url.toString(),
            })
          : await input.browser.submit(nextForm, {
              fields: nextForm.fields.some(field => field.name === 'decision')
                ? { decision: 'allow' }
                : {},
              includeAllCheckboxes: true,
              postOrigin: input.utsOrigin,
              referer: url.toString(),
            });
        if (submitted2.status >= 300 && submitted2.status < 400) {
          const location = submitted2.headers.get('location');
          if (location !== null) {
            const nextAfter = new URL(location, url);
            if (nextAfter.origin === input.callbackOrigin) {
              await fetch(nextAfter, { signal: AbortSignal.timeout(5000) });
              return nextAfter;
            }
            url = nextAfter;
            continue;
          }
        }
        if (!submitted2.ok) {
          throw new Error(
            `Sign-in follow-up failed (${submitted2.status}): ${await responseSnippet(submitted2)}`
          );
        }
      }
      continue;
    }
    if (signupForm !== undefined) {
      const submitted = await input.browser.submit(signupForm, {
        fields: { 'cf-turnstile-response': 'local-action:create-account' },
        postOrigin: input.utsOrigin,
        referer: url.toString(),
      });
      if (submitted.status >= 300 && submitted.status < 400) {
        const location = submitted.headers.get('location');
        if (location === null) throw new Error('Sign-up redirect without Location');
        const next = new URL(location, url);
        if (next.origin === input.callbackOrigin) {
          await fetch(next, { signal: AbortSignal.timeout(5000) });
          return next;
        }
        url = next;
        continue;
      }
      if (!submitted.ok) {
        throw new Error(
          `Sign-up failed (${submitted.status}): ${await responseSnippet(submitted)}`
        );
      }
      url = new URL(submitted.url || url.toString());
      continue;
    }
    throw new Error(`Unsupported sign-in page at ${url.pathname}: ${snippet(html)}`);
  }
  throw new Error('Authorization did not finish');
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
  const discoveryResponse = await fetch(
    new URL('/.well-known/openid-configuration', input.utsOrigin)
  );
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
    jwks_uri: discovery.jwks_uri,
  })) {
    assertLoopbackUrl(value, label);
  }

  const callback = await callbackServer();
  try {
    const registrationBody = {
      client_name: 'PF0 local OIDC verification',
      redirect_uris: [callback.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    const registration = await fetch(discovery.registration_endpoint, {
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
      callbackOrigin: new URL(callback.redirectUri).origin,
      email: input.email,
      getCode: input.getCode,
    });
    if (callbackUrl.searchParams.get('state') !== state) {
      throw new Error('Authorization callback state mismatch');
    }
    const error = callbackUrl.searchParams.get('error');
    if (error !== null) throw new Error(`Authorization failed: ${error}`);
    const code = callbackUrl.searchParams.get('code');
    if (code === null) throw new Error('Authorization callback has no code');

    const exchange = await fetch(discovery.token_endpoint, {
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
      callbackOrigin: new URL(callback.redirectUri).origin,
      email: input.email,
      getCode: input.getCode,
      logout: true,
    });
    if (logoutRedirect.searchParams.get('state') !== logoutState) {
      throw new Error('Logout redirect state mismatch');
    }

    const promptNone = new URL(discovery.authorization_endpoint);
    promptNone.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callback.redirectUri,
      response_type: 'code',
      scope: 'openid email',
      state: base64url(randomBytes(8)),
      nonce: base64url(randomBytes(8)),
      code_challenge: createHash('sha256')
        .update(base64url(randomBytes(16)))
        .digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'none',
    }).toString();
    const afterLogout = await browser.request(promptNone);
    let afterLogoutError = '';
    if (afterLogout.status >= 300 && afterLogout.status < 400) {
      const location = afterLogout.headers.get('location');
      if (location !== null) {
        const next = new URL(location, promptNone);
        afterLogoutError = next.searchParams.get('error') ?? '';
        if (next.origin === new URL(callback.redirectUri).origin) {
          await fetch(next, { signal: AbortSignal.timeout(5000) });
        }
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
