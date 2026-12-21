import { createHash, randomUUID } from 'node:crypto';
import {
  SubjectOperationRequestSchema,
  UTS_BROWSER_RECOVERY_GRANT_TYPE,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_ENDPOINTS,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, jwtVerify } from 'jose';

export function fixtureBrowserMintClaims(
  overrides: Partial<UtsAccessTokenClaims> = {}
): UtsAccessTokenClaims {
  const iat = Math.floor(Date.now() / 1000);
  return {
    iss: UTS_ENDPOINTS.development.issuer,
    aud: 'kilo-api',
    scope: 'kilo-api:profile.read',
    env: 'development',
    client_id: 'kilo-web',
    sub: 'synthetic-user',
    sid: randomUUID(),
    jti: randomUUID(),
    iat,
    exp: iat + 300,
    ...overrides,
  };
}

/**
 * A generated `kilo-web` key and an in-process stand-in for the UTS browser-session endpoints of
 * the development issuer, with the contract's form, assertion and answer rules. Synthetic only:
 * every key is generated per test.
 */
export type KiloWebTestKey = { privateJwk: string; publicKey: CryptoKey; kid: string };

export async function generateKiloWebTestKey(): Promise<KiloWebTestKey> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(privateKey);
  if (jwk.x === undefined || jwk.d === undefined) throw new Error('no key material');
  const kid = `kilo-web-${await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x })}`;
  const privateJwk = JSON.stringify({
    kty: 'OKP',
    crv: 'Ed25519',
    alg: 'EdDSA',
    use: 'sig',
    kid,
    x: jwk.x,
    d: jwk.d,
  });
  return { privateJwk, publicKey, kid };
}

/** The P-384 twin of `generateKiloWebTestKey`: same shape, ES384 key material. */
export async function generateKiloWebEs384TestKey(): Promise<KiloWebTestKey> {
  const { publicKey, privateKey } = await generateKeyPair('ES384', { extractable: true });
  const jwk = await exportJWK(privateKey);
  if (jwk.x === undefined || jwk.y === undefined || jwk.d === undefined) {
    throw new Error('no key material');
  }
  const kid = `kilo-web-${await calculateJwkThumbprint({ kty: 'EC', crv: 'P-384', x: jwk.x, y: jwk.y })}`;
  const privateJwk = JSON.stringify({
    kty: 'EC',
    crv: 'P-384',
    alg: 'ES384',
    use: 'sig',
    kid,
    x: jwk.x,
    y: jwk.y,
    d: jwk.d,
  });
  return { privateJwk, publicKey, kid };
}

/** How the session signed in at UTS: its methods and, for SSO, the verified WorkOS ids. */
export type FakeSignIn = { amr: string[]; sso_connection?: string; sso_organization?: string };

export type FakeSession = FakeSignIn & {
  session_id: string;
  subject: string;
  auth_time: number;
  issued_at: number;
  idle_expires_at: number;
  expires_at: number;
  ended: boolean;
};

type PendingCode = {
  subject: string;
  redirectUri: string;
  challenge: string;
  sessionId: string;
  signIn: FakeSignIn;
  /** The issuer session the authorization approved, when the request carried one. */
  predecessorHandle?: string;
};

export type FakeUtsCall = { path: string; status: number };

export type FakeUts = {
  issuer: string;
  fetch: typeof fetch;
  calls: FakeUtsCall[];
  sessions: Map<string, FakeSession>;
  touches(): number;
  /** What UTS would store after a sign-in: a code for `subject` on `redirectUri`. */
  issueCode(
    subject: string,
    redirectUri: string,
    challenge: string,
    signIn?: FakeSignIn,
    options?: { sessionHandle?: string }
  ): string;
  /** The next call to `path` answers this instead. */
  failNext(path: string, status: number, body: unknown, headers?: HeadersInit): void;
  /** Ages every session so its idle clock is due to move. */
  ageIdle(seconds: number): void;
  /** Each subject end's operation id, in call order. */
  subjectOperations: string[];
  /** The next subject end commits, then fails to publish its feed entries and answers 503. */
  failSubjectPublishNext(): void;
  /** The sessions whose end a subject end published to the feed. */
  published: Set<string>;
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
const now = () => Math.floor(Date.now() / 1000);

export function createFakeUts(key: KiloWebTestKey): FakeUts {
  const issuer = UTS_ENDPOINTS.development.issuer;
  const codes = new Map<string, PendingCode>();
  const sessions = new Map<string, FakeSession>();
  const usedJti = new Set<string>();
  const calls: FakeUtsCall[] = [];
  const forced = new Map<string, { status: number; body: unknown; headers?: HeadersInit }>();
  let touches = 0;
  /** Each committed operation id's batch; a repeated id replays it without ending more. */
  const committed = new Map<string, string[]>();
  const published = new Set<string>();
  const subjectOperations: string[] = [];
  let failPublish = false;

  const json = (status: number, body: unknown, headers?: HeadersInit) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
    });

  /** The contract's client authentication: EdDSA under the key, `typ: client-authentication+jwt`, `aud` the issuer, `jti` once. */
  async function authenticated(form: URLSearchParams, _url: string): Promise<boolean> {
    if (form.get('client_assertion_type') !== UTS_CLIENT_ASSERTION_TYPE) return false;
    try {
      const { payload, protectedHeader } = await jwtVerify(
        form.get('client_assertion') ?? '',
        key.publicKey,
        {
          issuer: 'kilo-web',
          subject: 'kilo-web',
          audience: issuer,
          typ: 'client-authentication+jwt',
          algorithms: ['EdDSA'],
        }
      );
      if (protectedHeader.kid !== key.kid || typeof payload.jti !== 'string') return false;
      if (usedJti.has(payload.jti)) return false;
      usedJti.add(payload.jti);
      return (payload.exp ?? 0) - (payload.iat ?? 0) <= 300;
    } catch {
      return false;
    }
  }

  function sessionFields(session: FakeSession) {
    const { session_id, subject, auth_time, amr, issued_at, idle_expires_at, expires_at } = session;
    const { sso_connection, sso_organization } = session;
    return {
      session_id,
      subject,
      auth_time,
      amr,
      ...(sso_connection === undefined ? {} : { sso_connection }),
      ...(sso_organization === undefined ? {} : { sso_organization }),
      issued_at,
      idle_expires_at,
      expires_at,
    };
  }

  async function handle(url: string, form: URLSearchParams): Promise<Response> {
    const path = url.slice(issuer.length);
    const override = forced.get(path);
    if (override !== undefined) {
      forced.delete(path);
      return json(override.status, override.body, override.headers);
    }
    if (!(await authenticated(form, url))) return json(401, { error: 'invalid_client' });
    if (path === '/token') {
      const code = form.get('code') ?? '';
      const pending = codes.get(code);
      const verifier = form.get('code_verifier') ?? '';
      const grant = form.get('grant_type');
      if (
        (grant !== 'authorization_code' && grant !== UTS_BROWSER_RECOVERY_GRANT_TYPE) ||
        pending === undefined ||
        pending.redirectUri !== form.get('redirect_uri') ||
        pending.challenge !== sha256(verifier)
      ) {
        return json(400, { error: 'invalid_grant' });
      }
      const handleValue = sha256(`${code}.${verifier}`);
      const issued = now();
      const predecessor =
        pending.predecessorHandle === undefined
          ? undefined
          : sessions.get(pending.predecessorHandle);
      let session: FakeSession;
      if (predecessor !== undefined) {
        // Redeeming a code for an approved session rotates its handle: the old one stops working.
        for (const [key, candidate] of sessions) {
          if (candidate === predecessor) sessions.delete(key);
        }
        session = predecessor;
      } else {
        session = {
          session_id: pending.sessionId,
          subject: pending.subject,
          auth_time: issued,
          ...pending.signIn,
          issued_at: issued,
          idle_expires_at: issued + 14 * 24 * 3600,
          expires_at: issued + 30 * 24 * 3600,
          ended: false,
        };
      }
      sessions.set(handleValue, session);
      const token = { access_token: `at-${randomUUID()}`, token_type: 'Bearer', expires_in: 600 };
      return json(200, {
        ...token,
        scope: 'uts:browser-session.read',
        issued_tokens: [{ ...token, audience: 'uts', scope: 'uts:browser-session.read' }],
        session_handle: handleValue,
        ...sessionFields(session),
      });
    }
    const session = sessions.get(form.get('session_handle') ?? '');
    const live = session !== undefined && !session.ended && session.idle_expires_at > now();
    if (path === '/account/browser-sessions/read') {
      return live
        ? json(200, { status: 'active', ...sessionFields(session) })
        : json(401, { error: 'invalid_session' });
    }
    if (path === '/account/browser-sessions/token') {
      if (!live) return json(401, { error: 'invalid_session' });
      if (form.get('scope') !== 'uts:browser-session.read' || form.get('resource') !== issuer) {
        return json(400, { error: 'invalid_scope' });
      }
      touches += 1;
      session.idle_expires_at = Math.min(session.expires_at, now() + 14 * 24 * 3600);
      return json(200, {
        access_token: `at-${randomUUID()}`,
        token_type: 'Bearer',
        expires_in: 600,
        scope: 'uts:browser-session.read',
        session_deadline: session.idle_expires_at,
      });
    }
    if (path === '/account/browser-sessions/end') {
      if (session === undefined) return json(401, { error: 'invalid_session' });
      const first = !session.ended;
      session.ended = true;
      return json(
        200,
        first ? { status: 'ended', session_id: session.session_id } : { status: 'ended' }
      );
    }
    if (path === '/account/browser-sessions/end-all') {
      // A dead or unknown handle ends nothing more, as the issuer answers a repeat.
      let ended = 0;
      if (live) {
        for (const other of sessions.values()) {
          if (other.subject === session.subject && !other.ended) {
            other.ended = true;
            ended += 1;
          }
        }
      }
      return json(200, { status: 'ended', ended });
    }
    return json(404, { error: 'not_found' });
  }

  /**
   * `POST /internal/subjects/end-browser-sessions` with an STS bearer, as UTS answers the Web
   * workload: `sign_out` asked by the subject itself, or one of the outbox's reasons, ends every
   * browser session of the subject. A repeated operation id replays its committed batch
   * (`already_applied`).
   */
  function endSubjectSessions(headers: Headers, rawBody: unknown): Response {
    if (!headers.get('authorization')?.startsWith('Bearer ')) {
      return json(401, { error: 'invalid_token' });
    }
    const request = SubjectOperationRequestSchema.safeParse(
      typeof rawBody === 'string' ? JSON.parse(rawBody) : null
    );
    if (!request.success) return json(400, { error: 'invalid_request' });
    const { operation_id, subject, reason, actor } = request.data;
    subjectOperations.push(operation_id);
    const allowed =
      reason === 'sign_out'
        ? actor === `user:${subject}`
        : reason === 'apple_consent_revoked' || reason === 'workos_relink';
    if (!allowed) return json(409, { outcome: 'refused', error: 'reason_not_allowed' });
    let batch = committed.get(operation_id);
    const outcome = batch === undefined ? 'applied' : 'already_applied';
    if (batch === undefined) {
      batch = [];
      for (const [id, session] of sessions) {
        if (session.subject === subject && !session.ended) {
          session.ended = true;
          batch.push(id);
        }
      }
      committed.set(operation_id, batch);
    }
    if (failPublish) {
      failPublish = false;
      return json(503, { error: 'temporarily_unavailable' }, { 'Retry-After': '1' });
    }
    for (const id of batch) published.add(id);
    return json(200, { outcome, operation_id });
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(`${issuer}/`)) throw new Error(`unexpected request to ${url}`);
    const path = url.slice(issuer.length);
    if (path === '/internal/subjects/end-browser-sessions') {
      const override = forced.get(path);
      forced.delete(path);
      const response = override
        ? json(override.status, override.body, override.headers)
        : endSubjectSessions(new Headers(init?.headers), init?.body);
      calls.push({ path, status: response.status });
      return response;
    }
    if (init?.redirect !== 'manual') throw new Error('redirects must not be followed');
    const body = init.body instanceof URLSearchParams ? init.body : new URLSearchParams();
    const response = await handle(url, body);
    calls.push({ path, status: response.status });
    return response;
  };

  return {
    issuer,
    fetch: fetchImpl,
    calls,
    sessions,
    touches: () => touches,
    issueCode(subject, redirectUri, challenge, signIn = { amr: ['email'] }, options = {}) {
      const code = randomUUID();
      const predecessor =
        options.sessionHandle === undefined ? undefined : sessions.get(options.sessionHandle);
      codes.set(code, {
        subject,
        redirectUri,
        challenge,
        sessionId: predecessor?.session_id ?? randomUUID(),
        signIn,
        ...(options.sessionHandle === undefined
          ? {}
          : { predecessorHandle: options.sessionHandle }),
      });
      return code;
    },
    failNext(path: string, status: number, body: unknown, headers?: HeadersInit): void {
      forced.set(path, { status, body, headers });
    },
    ageIdle(seconds: number): void {
      for (const session of sessions.values()) session.idle_expires_at -= seconds;
    },
    subjectOperations,
    failSubjectPublishNext(): void {
      failPublish = true;
    },
    published,
  };
}
