import { NextRequest } from 'next/server';
import type { SQL } from 'drizzle-orm';
import { decode } from 'next-auth/jwt';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  auth_audit_logs,
  kilocode_users,
  web_browser_authorities,
  web_browser_continuations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  browserSessionResponse,
  browserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  readBrowserAuthority,
  reserveBrowserAuthority,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import { POST as endBrowser } from './route';

type InitialAuthority = Pick<
  BrowserAuthority,
  'binding_hash' | 'generation' | 'state' | 'expires_at' | 'binding_expires_at'
>;
type PendingProof = typeof web_browser_continuations.$inferInsert;
type Jar = Map<string, { pair: string; expiresAt: number }>;

const now = Date.parse('2026-01-01T12:00:00Z');
const unrelated = 'next-auth.session-token=synthetic-untagged';
const unrelatedName = unrelated.split('=')[0];
const oldUser = defineTestUser({ id: 'old-cookie-order-user' });
const newUser = defineTestUser({ id: 'new-cookie-order-user' });
const dialect = new PgDialect();
let authority: BrowserAuthority;
let pending: BrowserContinuation | undefined;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_SESSIONS: 'on',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  jest.spyOn(Date, 'now').mockReturnValue(now);
  pending = undefined;

  // Only the primary persistence ports are replaced. The issuer is not needed for retiring
  // a Web legacy session; no real provider request or database query should be attempted.
  jest.spyOn(db, 'insert').mockImplementation(((table: unknown) => {
    if (table === auth_audit_logs) return { values: () => ({ returning: async () => [] }) };
    if (table === web_browser_authorities) {
      return {
        values: (row: InitialAuthority) => {
          authority = {
            ...row,
            credential_hash: null,
            family: null,
            user_id: null,
            reservation_hash: null,
            reservation_action: null,
            reservation_expires_at: null,
            reservation_rotated: false,
            last_end_hash: null,
          };
          return { returning: async () => [authority] };
        },
      };
    }
    if (table === web_browser_continuations) {
      return {
        values: async (row: PendingProof) => {
          pending = { user_id: null, captcha_guid: null, facts: null, ...row };
        },
      };
    }
    throw new Error('Unexpected fixture insert');
  }) as never);
  jest.spyOn(db, 'select').mockImplementation((() => ({
    from: (table: unknown) => ({
      where: (predicate: SQL) => {
        const locked = async (lock: string) => {
          const { params } = dialect.sqlToQuery(predicate);
          if (table === kilocode_users) {
            expect(params.some(id => id === oldUser.id || id === newUser.id)).toBe(true);
            expect(['share', 'update']).toContain(lock);
            return params
              .filter(id => id === oldUser.id || id === newUser.id)
              .map(id => ({ id, blockedReason: null }));
          }
          if (table === web_browser_authorities) {
            expect(lock).toBe('no key update');
            return params.includes(authority.generation)
              ? [{ generation: authority.generation }]
              : [];
          }
          throw new Error('Unexpected fixture lock');
        };
        return Object.assign(
          Promise.resolve(table === web_browser_continuations ? [{ count: pending ? 1 : 0 }] : []),
          {
            for: locked,
            orderBy: () => ({ for: locked }),
            limit: async () => {
              const { params } = dialect.sqlToQuery(predicate);
              if (table === web_browser_authorities) {
                return params.includes(authority.binding_hash) ? [authority] : [];
              }
              if (table === web_browser_continuations) {
                return pending && params.includes(pending.proof_hash) ? [pending] : [];
              }
              throw new Error('Unexpected fixture select');
            },
          }
        );
      },
    }),
  })) as never);
  jest.spyOn(db, 'update').mockImplementation(((table: unknown) => {
    if (table !== web_browser_authorities) throw new Error('Unexpected fixture update');
    return {
      set: (change: Partial<BrowserAuthority>) => ({
        where: (predicate: SQL) => {
          const { params } = dialect.sqlToQuery(predicate);
          const matches =
            params.includes(authority.binding_hash) &&
            params.includes(authority.generation) &&
            (authority.reservation_hash === null || params.includes(authority.reservation_hash));
          if (matches) authority = { ...authority, ...change };
          const rows = matches ? [{ generation: authority.generation }] : [];
          return Object.assign(Promise.resolve(rows), { returning: async () => rows });
        },
      }),
    };
  }) as never);
  jest.spyOn(db, 'delete').mockImplementation(((table: unknown) => {
    if (table !== web_browser_continuations) throw new Error('Unexpected fixture delete');
    return {
      where: (predicate: SQL) => ({
        returning: async () => {
          const { params } = dialect.sqlToQuery(predicate);
          if (
            !pending ||
            !params.includes(pending.proof_hash) ||
            !params.includes(pending.binding_hash) ||
            !params.includes(pending.generation)
          ) {
            return [];
          }
          const claimed = pending;
          pending = undefined;
          return [claimed];
        },
      }),
    };
  }) as never);
  jest.spyOn(db, 'execute').mockImplementation((async (statement: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(statement);
    if (text.includes('AS authorized')) {
      // sign-out prepare: the user and live authority lock CTE.
      const [userId, , , bindingHash, generation] = params;
      const authorized =
        (userId === oldUser.id || userId === newUser.id) &&
        bindingHash === authority.binding_hash &&
        generation === authority.generation;
      return { rows: [{ authorized }] };
    }
    if (text.includes('WITH live AS')) {
      // sign-out prepare: the live-cap count and continuation insert CTE.
      const [, , proofHash, bindingHash, generation, userId, facts, expiresAt] = params;
      if (
        typeof proofHash !== 'string' ||
        bindingHash !== authority.binding_hash ||
        typeof generation !== 'string' ||
        typeof userId !== 'string'
      ) {
        return { rows: [] };
      }
      pending = {
        proof_hash: proofHash,
        binding_hash: authority.binding_hash,
        generation,
        kind: 'sign_out',
        user_id: userId,
        captcha_guid: null,
        facts: typeof facts === 'string' ? JSON.parse(facts) : null,
        expires_at: typeof expiresAt === 'string' ? new Date(expiresAt).toISOString() : '',
      };
      return { rows: [{ proof_hash: proofHash }] };
    }
    if (text.includes('DELETE FROM web_browser_continuations')) {
      if (
        !pending ||
        !params.includes(pending.proof_hash) ||
        !params.includes(authority.binding_hash) ||
        !params.includes(authority.generation)
      ) {
        return { rows: [] };
      }
      const action =
        pending.facts === 'end_all' ? 'end_all' : pending.facts === 'end' ? 'end' : null;
      if (action === null) return { rows: [] };
      const claimed = pending;
      pending = undefined;
      authority = {
        ...authority,
        reservation_hash: claimed.proof_hash,
        reservation_action: action,
        reservation_rotated: false,
        reservation_expires_at: claimed.expires_at,
      };
      return { rows: [claimed] };
    }
    return { rows: [] };
  }) as never);
  jest
    .spyOn(db, 'transaction')
    .mockImplementation((async (run: (tx: typeof db) => Promise<unknown>) => run(db)) as never);
});

afterEach(() => jest.restoreAllMocks());

function apply(jar: Jar, response: Response): void {
  for (const header of response.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split('; ');
    expect(attributes).toEqual(expect.arrayContaining(['Path=/', 'Secure']));
    expect(attributes.some(attribute => attribute.startsWith('Domain='))).toBe(false);
    const maxAge = attributes.find(attribute => attribute.startsWith('Max-Age='))?.slice(8);
    const expires = attributes.find(attribute => attribute.startsWith('Expires='))?.slice(8);
    const expiresAt =
      maxAge === undefined ? Date.parse(expires ?? '') : now + Number(maxAge) * 1000;
    expect(Number.isFinite(expiresAt)).toBe(true);
    const name = pair.slice(0, pair.indexOf('='));
    if (expiresAt <= now) jar.delete(name);
    else jar.set(name, { pair, expiresAt });
  }
}

function cookieHeader(jar: Jar): string {
  return [...jar.values()].map(cookie => cookie.pair).join('; ');
}

function issuedName(response: Response): string {
  const [header] = response.headers.getSetCookie();
  if (!header) throw new Error('Expected the production scoped cookie');
  return header.slice(0, header.indexOf('='));
}

function webOrigin(): string {
  const setup = browserSessionSetup();
  if (setup === null) throw new Error('Expected the Web session configuration');
  return setup.appOrigin;
}

async function publish(jar: Jar, user: typeof oldUser, operation: string): Promise<Response> {
  const expected = authority;
  expect(
    await reserveBrowserAuthority(expected.binding_hash, expected.generation, operation, 'issue')
  ).toBe(true);
  const response = await publishLegacyBrowserSignIn(
    new NextRequest(`${webOrigin()}/api/auth/uts/legacy-complete`, {
      headers: { cookie: cookieHeader(jar) },
    }),
    expected,
    operation,
    { user, method: 'fake-login', isNewUser: false },
    true
  );
  expect(response.status).toBe(200);
  return response;
}

function end(jar: Jar, body: unknown): Promise<Response> {
  const origin = webOrigin();
  return endBrowser(
    new Request(`${origin}/api/auth/uts/end`, {
      method: 'POST',
      headers: { origin, cookie: cookieHeader(jar), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

async function bootstrap(): Promise<Jar> {
  const jar: Jar = new Map([[unrelatedName, { pair: unrelated, expiresAt: Infinity }]]);
  apply(
    jar,
    browserSessionResponse({ status: 204, setCookies: [await createBrowserBinding(true)] })
  );
  return jar;
}

async function expectNewest(jar: Jar, latest: Response): Promise<void> {
  expect(jar.get(unrelatedName)?.pair).toBe(unrelated);
  expect(authority.user_id).toBe(newUser.id);
  const cookie = jar.get(issuedName(latest))?.pair;
  if (cookie === undefined) throw new Error('New session cookie did not survive delivery');
  const selected = await readBrowserAuthority(cookieHeader(jar), true);
  if (selected.kind !== 'current')
    throw new Error(`Newest authority was not selected: ${selected.kind}`);
  expect(selected.authority.generation).toBe(authority.generation);
  expect(selected.authority.user_id).toBe(newUser.id);
  expect(cookie === `${issuedName(latest)}=${selected.credential}`).toBe(true);
}

test.each(['older first', 'older last'])(
  'late issuance, %s: only the newest session is selected',
  async order => {
    const jar = await bootstrap();
    const old = await publish(jar, oldUser, 'issue-old');
    const acknowledged = new Map(jar);
    apply(acknowledged, old);
    const latest = await publish(acknowledged, newUser, 'issue-new');
    expect(issuedName(old)).not.toBe(issuedName(latest));

    for (const response of order === 'older first' ? [old, latest] : [latest, old])
      apply(jar, response);
    expect(jar.has(issuedName(old))).toBe(order === 'older last');
    await expectNewest(jar, latest);
    const final = await publish(jar, newUser, 'issue-after-late-reply');
    const clears = final.headers.getSetCookie().filter(header => header.includes('Max-Age=0'));
    const clearedNames = clears.map(header => header.split('=')[0]);
    expect(clearedNames).toEqual(
      order === 'older last' ? [issuedName(latest), issuedName(old)] : [issuedName(latest)]
    );
    apply(jar, final);
    expect(jar.has(issuedName(old))).toBe(false);
    expect(jar.has(issuedName(latest))).toBe(false);
    await expectNewest(jar, final);
  }
);

test.each(['older first', 'older last'])(
  'late expiry, %s: the end POST only clears the old generation',
  async order => {
    const jar = await bootstrap();
    const old = await publish(jar, oldUser, 'issue-old');
    apply(jar, old);
    const prepared = await end(jar, { action: 'prepare', revokeAllBrowsers: false });
    expect(prepared.status).toBe(200);
    expect(prepared.headers.getSetCookie()).toEqual([]);
    const { receipt } = await prepared.json();
    const expired = await end(jar, { action: 'commit', receipt });
    expect(expired.status).toBe(200);
    expect(expired.headers.getSetCookie()).toHaveLength(1);
    expect(issuedName(expired)).toBe(issuedName(old));
    expect(expired.headers.getSetCookie()[0]).toContain('Max-Age=0');
    const latest = await publish(jar, newUser, 'issue-new');
    expect(issuedName(expired)).not.toBe(issuedName(latest));

    for (const response of order === 'older first' ? [expired, latest] : [latest, expired])
      apply(jar, response);
    expect(jar.has(issuedName(old))).toBe(false);
    await expectNewest(jar, latest);
    const replay = await end(jar, { action: 'commit', receipt });
    expect(replay.headers.getSetCookie()).toEqual([]);
  }
);

test('the actual bridge writer seals no user identity, profile, roles or raw pepper', async () => {
  const mintedAt = new Date().getTime();
  jest.spyOn(Date, 'now').mockReturnValue(mintedAt);
  const jar = await bootstrap();
  const user = { ...oldUser, web_session_pepper: 'fixture-pepper', is_admin: true };
  const session = await publish(jar, user, 'issue-private-claims');
  const minted = session.headers.getSetCookie()[0].split(';')[0].split('=')[1];
  const claims = await decode({ token: minted, secret: getEnvVariable('NEXTAUTH_SECRET') });
  expect(claims).toEqual({
    webBridgeGeneration: authority.generation,
    webSessionId: expect.any(String),
    webBridgePepperBinding: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    authenticatedAt: Math.floor(mintedAt / 1000),
    authProvider: 'fake-login',
    isNewUser: false,
    iat: expect.any(Number),
    exp: expect.any(Number),
    jti: expect.any(String),
  });
  expect(JSON.stringify(claims)).not.toContain(user.id);
  expect(JSON.stringify(claims)).not.toContain(user.web_session_pepper);
});
