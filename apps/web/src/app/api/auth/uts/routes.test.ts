const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockNextAuthHttpHandler = jest.fn<Promise<Response>, [NextRequest, unknown]>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('@/lib/user/next-auth-options', () => ({
  nextAuthHttpHandler: (...args: [NextRequest, unknown]) => mockNextAuthHttpHandler(...args),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<{ publishBrowserAuthority: typeof publishBrowserAuthority }>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return { ...actual, publishBrowserAuthority: jest.fn(actual.publishBrowserAuthority) };
});

import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  web_browser_authorities,
  web_browser_continuations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { cookies } from 'next/headers';
import { NextRequest } from 'next/server';
import { RequestCookies } from 'next/dist/server/web/spec-extension/cookies';
import type { ReadonlyRequestCookies } from 'next/dist/server/web/spec-extension/adapters/request-cookies';
import { encode } from 'next-auth/jwt';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  cleanupExpiredBrowserAuthorityRows,
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeUts,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  readWebSessionPepper,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { setAuthActionSinkForTest, type AuthActionEvent } from '@/lib/auth/auth-audit';
import { readBrowserCohortId, readBrowserCohortLaunch } from '@/lib/auth/browser-session-cohort';
import { GET as start } from './start/route';
import { GET as callback } from './callback/route';
import { GET as cohortStart } from './cohort-start/route';
import { GET as session } from './session/route';
import { POST as end } from './end/route';
import { POST as revokeLegacy } from '../revoke-web-session/route';
import { GET as nextAuthGet, POST as nextAuthPost } from '../[...nextauth]/route';
import { GET as reconcileViaCron } from '@/app/api/cron/uts-browser-retirement/route';

const APP = 'http://localhost:3000';
const REDIRECT_URI = `${APP}/api/auth/uts/callback`;

let uts: FakeUts;

beforeEach(async () => {
  const key = await generateKiloWebTestKey();
  uts = createFakeUts(key);
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_KILO_WEB_CLIENT_KEY = key.privateJwk;
  jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
  mockHeaders.mockReset();
});

afterEach(() => {
  delete process.env.UTS_BROWSER_SESSIONS;
  delete process.env.UTS_KILO_WEB_CLIENT_KEY;
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  delete process.env.UTS_BROWSER_COHORT_KEY;
  jest.restoreAllMocks();
});

const firstPair = (setCookie: string) => setCookie.split(';')[0];

function navigation(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    headers: { 'sec-fetch-site': 'same-origin', host: new URL(url).host, ...headers },
  });
}

/** The request's cookies, as both `headers()` and NextAuth's `cookies()` read them. */
function browserSends(cookie: string | null) {
  const headers = new Headers(cookie === null ? {} : { cookie });
  mockHeaders.mockResolvedValue(headers);
  jest.mocked(cookies).mockResolvedValue({
    getAll: () => new RequestCookies(headers).getAll(),
  } as ReadonlyRequestCookies);
}

function selectBrowserSigner(value: string) {
  installServerSecretRead(
    Object.assign(async (name: string, env: string) => (name === 'NEXTAUTH_SECRET' ? value : env), {
      fromSts: (name: string) => name === 'NEXTAUTH_SECRET',
    })
  );
}

async function startWithBinding() {
  const url = `${APP}/api/auth/uts/start?callbackPath=/profile`;
  const bootstrap = await start(navigation(url));
  const setCookie = bootstrap.headers.getSetCookie()[0];
  if (!setCookie || new URL(bootstrap.headers.get('location') ?? '').origin !== APP) {
    throw new Error('Expected a first-party browser binding bootstrap');
  }
  const binding = firstPair(setCookie);
  return { started: await start(navigation(url, { cookie: binding })), binding };
}

/** The start route, a fake UTS sign-in, and the callback; the browser's cookies afterwards. */
async function signIn(userId: string) {
  const { started, binding } = await startWithBinding();
  const transaction = firstPair(started.headers.getSetCookie()[0]);
  const { verifier } = JSON.parse(
    Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
  ) as { verifier: string };
  const location = new URL(started.headers.get('Location') ?? '');
  const code = uts.issueCode(
    userId,
    REDIRECT_URI,
    createHash('sha256').update(verifier).digest('base64url')
  );
  const query = new URLSearchParams({
    code,
    state: location.searchParams.get('state') ?? '',
    iss: uts.issuer,
  });
  const completed = await callback(
    new NextRequest(`${REDIRECT_URI}?${query}`, {
      headers: { cookie: `${binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
    })
  );
  const issued = completed.headers.getSetCookie().map(firstPair);
  const authority = issued.find(pair => pair.startsWith('kilo-web-authority-'));
  const issuedBinding = issued.find(pair => pair.startsWith('kilo-web-binding-'));
  if (authority === undefined || issuedBinding === undefined) {
    throw new Error('Expected a scoped authority and binding cookie');
  }
  return {
    started,
    completed,
    transaction,
    authority,
    binding: issuedBinding,
    cookie: `${issuedBinding}; ${authority}`,
  };
}

function pairName(pair: string): string {
  const separator = pair.indexOf('=');
  return separator === -1 ? pair : pair.slice(0, separator);
}

async function prepareEnd(cookie: string, revokeAllBrowsers: boolean) {
  const response = await end(
    new Request(`${APP}/api/auth/uts/end`, {
      method: 'POST',
      headers: { cookie, host: 'localhost:3000', origin: APP, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'prepare', revokeAllBrowsers }),
    })
  );
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([]);
  const body = (await response.json()) as { status: string; receipt: string };
  expect(body.status).toBe('prepared');
  return body.receipt;
}

function commitEnd(cookie: string, receipt: string) {
  return end(
    new Request(`${APP}/api/auth/uts/end`, {
      method: 'POST',
      headers: { cookie, host: 'localhost:3000', origin: APP, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'commit', receipt }),
    })
  );
}

function rollbackAction(path: 'revoke' | 'end', cookie: string) {
  browserSends(cookie);
  const headers = { cookie, origin: APP, 'content-type': 'application/json' };
  return path === 'revoke'
    ? revokeLegacy(new Request(`${APP}/api/auth/revoke-web-session`, { method: 'POST', headers }))
    : end(
        new Request(`${APP}/api/auth/uts/end`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'prepare', revokeAllBrowsers: true }),
        })
      );
}

async function unscopedBrowserCookie(userId: string) {
  const token = await encode({
    token: {
      sub: userId,
      kiloUserId: userId,
      webSessionPepper: await readWebSessionPepper(userId),
    },
    secret: getEnvVariable('NEXTAUTH_SECRET'),
  });
  return `next-auth.session-token=${token}`;
}

async function expectBrowserLockWaiter(holderPid: number) {
  let waiting = false;
  for (let poll = 0; poll < 2000 && !waiting; poll++) {
    const { rows } = await db.execute(sql`
      SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
      AND wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))`);
    waiting = rows.length > 0;
  }
  expect(waiting).toBe(true);
}

describe('initial binding after issuer rollback', () => {
  test.each(['revoke', 'end'] as const)(
    '%s revokes the old session and allows fresh reauthentication',
    async path => {
      const user = await insertTestUser();
      const { binding } = await startWithBinding();
      const legacy = await unscopedBrowserCookie(user.id);
      const oldCookie = `${binding}; ${legacy}`;
      const oldPepper = await readWebSessionPepper(user.id);
      if (path === 'revoke') {
        expect((await rollbackAction(path, oldCookie)).status).toBe(409);
        expect((await readWebSessionPepper(user.id)) === oldPepper).toBe(true);
      }
      process.env.UTS_BROWSER_SESSIONS = 'off';
      browserSends(oldCookie);
      expect(
        (await session(navigation(`${APP}/api/auth/uts/session`, { cookie: oldCookie }))).status
      ).toBe(200);

      const response = await rollbackAction(path, oldCookie);
      expect(response.status).toBe(200);
      if (path === 'end') {
        expect(await response.json()).toEqual({ status: 'ended' });
        expect(response.headers.getSetCookie().map(firstPair)).toEqual([
          'next-auth.session-token=',
        ]);
      } else {
        expect(response.headers.getSetCookie()).toEqual([]);
      }
      expect((await readWebSessionPepper(user.id)) === oldPepper).toBe(false);
      expect(
        (await session(navigation(`${APP}/api/auth/uts/session`, { cookie: oldCookie }))).status
      ).toBe(401);

      const freshCookie = `${binding}; ${await unscopedBrowserCookie(user.id)}`;
      browserSends(freshCookie);
      expect(
        (await session(navigation(`${APP}/api/auth/uts/session`, { cookie: freshCookie }))).status
      ).toBe(200);
      expect(uts.calls).toEqual([]);
    }
  );

  test.each(['revoke', 'end'] as const)(
    '%s waits for a live claim but clears an expired issue',
    async path => {
      const user = await insertTestUser();
      const binding = firstPair(await createBrowserBinding(false));
      const selected = await readBrowserAuthority(binding, false);
      if (selected.kind !== 'initial') throw new Error('Expected an initial binding');
      const { binding_hash, generation } = selected.authority;
      await expect(
        reserveBrowserAuthority(binding_hash, generation, 'pending', 'issue')
      ).resolves.toBe(true);
      const cookie = `${binding}; ${await unscopedBrowserCookie(user.id)}`;
      process.env.UTS_BROWSER_SESSIONS = 'off';
      expect((await rollbackAction(path, cookie)).status).toBe(path === 'revoke' ? 409 : 503);
      await db
        .update(web_browser_authorities)
        .set({ reservation_expires_at: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(web_browser_authorities.binding_hash, binding_hash));
      expect((await rollbackAction(path, cookie)).status).toBe(200);
      expect(await readBrowserAuthority(cookie, false)).toMatchObject({
        kind: 'initial',
        authority: { reservation_action: null },
      });
      expect((await session(navigation(`${APP}/api/auth/uts/session`, { cookie }))).status).toBe(
        401
      );
    }
  );

  test('rollback refuses ambiguous, invalid, tagged and established legacy fallback without rotation', async () => {
    const user = await insertTestUser();
    const legacy = await unscopedBrowserCookie(user.id);
    const oldPepper = await readWebSessionPepper(user.id);
    const binding = firstPair(await createBrowserBinding(false));
    const other = firstPair(await createBrowserBinding(false));
    const scoped = await signIn(user.id);
    process.env.UTS_BROWSER_SESSIONS = 'off';
    for (const [candidate, endStatus] of [
      [`${binding}; ${other}`, 503],
      [`${binding}x`, 503],
      [`${scoped.binding}`, 409],
      [scoped.cookie, 200],
    ] as const) {
      const cookie = `${candidate}; ${legacy}`;
      const refused = await rollbackAction('revoke', cookie);
      expect(refused.status).toBe(409);
      expect(refused.headers.getSetCookie()).toEqual([]);
      const preparation = await rollbackAction('end', cookie);
      expect(preparation.status).toBe(endStatus);
      if (endStatus === 200) expect(await preparation.json()).toMatchObject({ status: 'prepared' });
      expect(preparation.headers.getSetCookie()).toEqual([]);
      expect((await readWebSessionPepper(user.id)) === oldPepper).toBe(true);
    }
  });

  test.each(['issuance', 'reauthentication'] as const)(
    'revoke cannot reuse authority after queued %s',
    async winner => {
      const user = await insertTestUser();
      const binding = firstPair(await createBrowserBinding(false));
      const initial = await readBrowserAuthority(binding, false);
      if (initial.kind !== 'initial') throw new Error('Expected initial browser binding');
      const originalPepper = await readWebSessionPepper(user.id);
      const oldCookie = `${binding}; ${await unscopedBrowserCookie(user.id)}`;
      const replacement = winner === 'issuance' ? await insertTestUser() : null;
      let winningPepper = originalPepper;
      process.env.UTS_BROWSER_SESSIONS = 'off';

      const locked = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const holder = db.transaction(async tx => {
        await tx
          .select({ id: kilocode_users.id })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, user.id))
          .for('update');
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        locked.resolve(rows[0].pid);
        await release.promise;
        if (replacement) {
          const { binding_hash, generation } = initial.authority;
          const operation = 'concurrent-issue';
          expect(await reserveBrowserAuthority(binding_hash, generation, operation, 'issue')).toBe(
            true
          );
          const published = await publishBrowserAuthority(
            initial.authority,
            operation,
            {
              generation: randomUUID(),
              family: 'nextauth',
              userId: replacement.id,
              credential: 'concurrent-session',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
            false,
            binding
          );
          expect(published).not.toBeNull();
        } else {
          await revokeWebSessions(user.id, tx);
          const [row] = await tx
            .select({ pepper: kilocode_users.web_session_pepper })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, user.id));
          if (!row) throw new Error('Expected the reauthenticating account');
          winningPepper = row.pepper;
        }
      });
      const holderPid = await Promise.race([
        locked.promise,
        holder.then(() => {
          throw new Error('Missing lock');
        }),
      ]);
      const attempt = rollbackAction('revoke', oldCookie);
      try {
        await expectBrowserLockWaiter(holderPid);
      } finally {
        release.resolve();
        await holder;
      }
      const response = await attempt;
      expect(response.status).toBe(409);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect((await readWebSessionPepper(user.id)) === winningPepper).toBe(true);
    }
  );
});

describe('UTS browser session routes', () => {
  test('every route is absent while the switch is off', async () => {
    delete process.env.UTS_BROWSER_SESSIONS;
    expect((await start(navigation(`${APP}/api/auth/uts/start`))).status).toBe(404);
    expect((await callback(new NextRequest(`${REDIRECT_URI}?code=x&state=y`))).status).toBe(404);
    expect((await session()).status).toBe(404);
    expect((await end(new Request(`${APP}/api/auth/uts/end`, { method: 'POST' }))).status).toBe(
      404
    );
  });

  test('start redirects to the UTS authorization endpoint with the fixed callback', async () => {
    const { started: response } = await startWithBinding();
    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:8800/authorize');
    expect(location.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(location.searchParams.get('client_id')).toBe('kilo-web');
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.getSetCookie()[0]).toMatch(
      /^kilo-web-tx-[A-Za-z0-9_-]{43}=[A-Za-z0-9_-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/
    );
  });

  test('start refuses another origin and a navigation from another site', async () => {
    expect((await start(navigation('http://localhost:4000/api/auth/uts/start'))).status).toBe(403);
    expect(
      (await start(navigation(`${APP}/api/auth/uts/start`, { 'sec-fetch-site': 'cross-site' })))
        .status
    ).toBe(403);
  });

  test('the callback publishes the scoped authority and binding cookies; a forged state does not', async () => {
    const user = await insertTestUser();
    const { completed, transaction, authority, binding } = await signIn(user.id);
    expect(completed.status).toBe(303);
    expect(completed.headers.get('Location')).toBe(`${APP}/profile`);
    const cookies = completed.headers.getSetCookie();
    expect(cookies).toHaveLength(3);
    expect(firstPair(cookies[0] ?? '')).toBe(authority);
    expect(firstPair(cookies[1] ?? '')).toBe(binding);
    expect(cookies[2]).toBe(`${pairName(transaction)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('SameSite=Lax');

    const forged = await callback(
      new NextRequest(`${REDIRECT_URI}?code=x&state=${'y'.repeat(43)}&iss=${uts.issuer}`, {
        headers: { cookie: transaction },
      })
    );
    expect(forged.status).toBe(400);
    expect(forged.headers.getSetCookie()).toEqual([]);
  });

  test('two first setup tabs keep their independent launches', async () => {
    const user = await insertTestUser();
    const legacy = await unscopedBrowserCookie(user.id);
    process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
    process.env.UTS_BROWSER_SESSION_COHORT = 'all';
    browserSends(legacy);
    const select = (callbackPath: string) =>
      cohortStart(
        navigation(`${APP}/api/auth/uts/cohort-start?${new URLSearchParams({ callbackPath })}`, {
          cookie: legacy,
        })
      );
    const [first, second] = await Promise.all([select('/profile'), select('/organizations')]);
    expect([first.status, second.status]).toEqual([303, 303]);
    const firstUrl = first.headers.get('location') ?? '';
    const secondUrl = second.headers.get('location') ?? '';
    const pairs = [...first.headers.getSetCookie(), ...second.headers.getSetCookie()].map(
      firstPair
    );
    const jar = new Map(pairs.map(pair => [pairName(pair), pair]));
    const selectionCookie = [legacy, ...jar.values()].join('; ');
    browserSends(selectionCookie);
    const bootstrap = (url: string) => start(navigation(url, { cookie: selectionCookie }));
    const [a, b] = await Promise.all([bootstrap(firstUrl), bootstrap(secondUrl)]);
    expect([a.headers.get('location'), b.headers.get('location')]).toEqual([firstUrl, secondUrl]);
    expect(a.headers.getSetCookie()).toHaveLength(1);
    expect(a.headers.getSetCookie().map(firstPair)).toEqual(
      b.headers.getSetCookie().map(firstPair)
    );
    const cookie = [selectionCookie, ...b.headers.getSetCookie().map(firstPair)].join('; ');
    browserSends(cookie);
    const launch = (url: string) => start(navigation(url, { cookie }));
    const [firstLaunch, secondLaunch] = await Promise.all([launch(firstUrl), launch(secondUrl)]);
    expect([firstLaunch.status, secondLaunch.status]).toEqual([303, 303]);
    expect(firstLaunch.headers.get('location')).not.toBe(secondLaunch.headers.get('location'));
  });

  test('rotation preserves an established assignment and its in-flight launch', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const previous = 'synthetic-cohort-root-before-rotation';
    const active = 'synthetic-cohort-root-after-rotation';
    process.env.UTS_BROWSER_SESSION_COHORT = 'all';
    process.env.UTS_BROWSER_COHORT_KEY = previous;
    const select = (cookie: string) => {
      browserSends(cookie);
      return cohortStart(
        navigation(`${APP}/api/auth/uts/cohort-start?callbackPath=/profile`, { cookie })
      );
    };
    const selected = await select(cookie);
    expect(selected.status).toBe(303);
    const [oldAssignment, oldLaunch] = selected.headers.getSetCookie().map(firstPair);
    const id = readBrowserCohortId(oldAssignment, false, { active: previous });
    expect(id).not.toBeNull();
    process.env.UTS_BROWSER_COHORT_KEY = JSON.stringify({ active, previous });
    const renewed = await select(`${cookie}; ${oldAssignment}`);
    expect(renewed.status).toBe(303);
    const [renewedAssignment, newLaunch] = renewed.headers.getSetCookie().map(firstPair);
    expect(readBrowserCohortId(renewedAssignment, false, { active })).toBe(id);
    expect(readBrowserCohortId(renewedAssignment, false, { active: previous })).toBeNull();
    const attempt =
      new URL(renewed.headers.get('location') ?? '').searchParams.get('attempt') ?? '';
    const proofFrom = (active: string) =>
      readBrowserCohortLaunch({
        secure: false,
        keys: { active },
        cookieHeader: newLaunch,
        attempt,
      });
    expect(proofFrom(active)).toMatchObject({ cohortId: id, subject: user.id });
    expect(proofFrom(previous)).toBeNull();

    const carried = `${cookie}; ${renewedAssignment}; ${oldLaunch}`;
    browserSends(carried);
    const launch = () =>
      start(navigation(selected.headers.get('location') ?? '', { cookie: carried }));
    process.env.UTS_BROWSER_COHORT_KEY = active;
    const wrongKey = await launch();
    expect(wrongKey.status).toBe(403);
    expect(wrongKey.headers.getSetCookie()).toEqual([]);
    process.env.UTS_BROWSER_COHORT_KEY = JSON.stringify({ active, previous });
    const continued = await launch();
    expect(continued.status).toBe(303);
    const state = new URL(continued.headers.get('location') ?? '').searchParams.get('state') ?? '';
    expect(await readBrowserContinuation(state, 'uts_start')).toMatchObject({
      facts: { launch_cohort_id: id, expected_subject: user.id },
    });
  });

  test('a contended attempt cannot start twice, even after a freeze', async () => {
    const user = await insertTestUser();
    const prior = await signIn(user.id);
    process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
    process.env.UTS_BROWSER_SESSION_COHORT = 'all';
    browserSends(prior.cookie);
    const selection = await cohortStart(
      navigation(`${APP}/api/auth/uts/cohort-start?callbackPath=/profile`, { cookie: prior.cookie })
    );
    expect(selection.status).toBe(303);
    const url = selection.headers.get('location') ?? '';
    const cookie = [prior.cookie, ...selection.headers.getSetCookie().map(firstPair)].join('; ');
    browserSends(cookie);
    const launch = () => start(navigation(url, { cookie }));
    const selected = await readBrowserAuthority(cookie, false);
    if (selected.kind !== 'current') throw new Error('Expected a current binding');
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx
        .select({ hash: web_browser_authorities.binding_hash })
        .from(web_browser_authorities)
        .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash))
        .for('no key update');
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      locked.resolve(rows[0].pid);
      await release.promise;
    });
    const holderPid = await Promise.race([
      locked.promise,
      holder.then(() => {
        throw new Error('Missing lock');
      }),
    ]);
    const launches = Promise.all([launch(), launch()]);
    try {
      await expectBrowserLockWaiter(holderPid);
    } finally {
      release.resolve();
      await holder;
    }
    const [left, right] = await launches;
    expect([left.status, right.status].sort()).toEqual([303, 409]);
    expect((left.status === 409 ? left : right).headers.getSetCookie()).toEqual([]);
    process.env.UTS_BROWSER_SESSION_COHORT = 'off';
    const replay = await launch();
    expect(replay.status).toBe(409);
    expect(replay.headers.getSetCookie()).toEqual([]);
  });

  test('a started attempt stays spent when its first binding expires', async () => {
    const user = await insertTestUser();
    const legacy = await unscopedBrowserCookie(user.id);
    const binding = firstPair(await createBrowserBinding(false));
    const prior = await readBrowserAuthority(binding, false);
    if (prior.kind !== 'initial') throw new Error('Expected an initial binding');
    process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
    process.env.UTS_BROWSER_SESSION_COHORT = 'all';
    const initial = `${legacy}; ${binding}`;
    browserSends(initial);
    const selection = await cohortStart(
      navigation(`${APP}/api/auth/uts/cohort-start?callbackPath=/profile`, { cookie: initial })
    );
    expect(selection.status).toBe(303);
    const url = selection.headers.get('location') ?? '';
    const carried = [legacy, ...selection.headers.getSetCookie().map(firstPair)].join('; ');
    const launch = (cookie: string) => {
      browserSends(cookie);
      return start(navigation(url, { cookie }));
    };
    expect((await launch(`${carried}; ${binding}`)).status).toBe(303);
    await db
      .update(web_browser_authorities)
      .set({ binding_expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, prior.authority.binding_hash));
    await cleanupExpiredBrowserAuthorityRows(new Date());
    expect(await readBrowserAuthority(binding, false)).toEqual({ kind: 'unavailable' });
    const replacement = await launch(carried);
    expect(replacement.headers.get('location')).toBe(url);
    const nextBinding = replacement.headers.getSetCookie().map(firstPair).join('; ');
    const replay = await launch(`${carried}; ${nextBinding}`);
    expect(replay.status).toBe(409);
    expect(replay.headers.getSetCookie()).toEqual([]);
  });

  test('cohort recovery retries when the continuation could not persist', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const selected = await readBrowserAuthority(cookie, false);
    if (selected.kind !== 'current') throw new Error('Expected a current session');
    await db
      .update(web_browser_authorities)
      .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash));
    process.env.UTS_BROWSER_SESSION_COHORT = 'staff';
    const recover = () =>
      start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, { cookie }));
    await db.execute(sql`ALTER TABLE web_browser_continuations
      ADD CONSTRAINT synthetic_recovery_availability CHECK (kind <> 'uts_start') NOT VALID`);
    try {
      const deferred = await recover();
      expect(deferred.status).toBe(503);
      expect(deferred.headers.getSetCookie().some(value => value.startsWith('kilo-web-tx-'))).toBe(
        false
      );
      expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'recoverable' });
    } finally {
      await db.execute(
        sql`ALTER TABLE web_browser_continuations DROP CONSTRAINT synthetic_recovery_availability`
      );
    }
    const response = await recover();
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe(uts.issuer);
    expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'ended' });
  });

  test('a cancelled recovery can restart only on its own recovery binding', async () => {
    const [owner, other] = await Promise.all([insertTestUser(), insertTestUser()]);
    const recovered = await signIn(owner.id);
    const ordinary = await signIn(other.id);
    const receipt = await prepareEnd(ordinary.cookie, false);
    expect((await commitEnd(ordinary.cookie, receipt)).status).toBe(200);
    const before = await readBrowserAuthority(recovered.cookie, false);
    if (before.kind !== 'current') throw new Error('Expected the original session');
    await db
      .update(web_browser_authorities)
      .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, before.authority.binding_hash));
    process.env.UTS_BROWSER_SESSION_COHORT = 'all';
    process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
    const launch = (cookie: string) =>
      start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, { cookie }));
    const first = await launch(recovered.cookie);
    expect(first.status).toBe(303);
    const firstUrl = new URL(first.headers.get('location') ?? '');
    const transaction = firstPair(first.headers.getSetCookie()[0]);
    const query = new URLSearchParams({
      iss: uts.issuer,
      state: firstUrl.searchParams.get('state') ?? '',
      error: 'access_denied',
    });
    const cancelled = await callback(
      new NextRequest(`${REDIRECT_URI}?${query}`, {
        headers: { cookie: `${recovered.binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
      })
    );
    expect(cancelled.status).toBe(400);
    expect(cancelled.headers.getSetCookie().map(firstPair)).toEqual([`${pairName(transaction)}=`]);
    expect((await launch(ordinary.binding)).status).toBe(403);
    expect((await launch('')).status).toBe(403);
    const restarted = await launch(recovered.binding);
    expect(restarted.status).toBe(303);
    const restartUrl = new URL(restarted.headers.get('location') ?? '');
    expect(restartUrl.origin).toBe(uts.issuer);
    expect(restartUrl.searchParams.get('state')).not.toBe(firstUrl.searchParams.get('state'));
  });

  test('selector and verified launch preserve temporary session-check retry information', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    browserSends(cookie);
    process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
    process.env.UTS_BROWSER_SESSION_COHORT = 'all';
    const select = () =>
      cohortStart(navigation(`${APP}/api/auth/uts/cohort-start?callbackPath=/profile`, { cookie }));
    const refuseRead = () =>
      uts.failNext(
        '/account/browser-sessions/read',
        503,
        { error: 'temporarily_unavailable' },
        { 'Retry-After': '17' }
      );
    refuseRead();
    const unavailable = await select();
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('retry-after')).toBe('17');
    expect(unavailable.headers.getSetCookie()).toEqual([]);
    const selected = await select();
    expect(selected.status).toBe(303);
    const launchCookie = [cookie, ...selected.headers.getSetCookie().map(firstPair)].join('; ');
    browserSends(launchCookie);
    const begin = () =>
      start(navigation(selected.headers.get('location') ?? '', { cookie: launchCookie }));
    refuseRead();
    const deferred = await begin();
    expect(deferred.status).toBe(503);
    expect(deferred.headers.get('retry-after')).toBe('17');
    expect(deferred.headers.getSetCookie()).toEqual([]);
    expect((await begin()).status).toBe(303);
  });

  test('a cohort launch refused for an orphan authority cookie expires it, so the next launch can bind', async () => {
    const user = await insertTestUser();
    const { authority: orphan } = await signIn(user.id);
    const legacy = await unscopedBrowserCookie(user.id);
    process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
    process.env.UTS_BROWSER_SESSION_COHORT = 'all';
    browserSends(legacy);
    const selected = await cohortStart(
      navigation(`${APP}/api/auth/uts/cohort-start?callbackPath=/profile`, { cookie: legacy })
    );
    expect(selected.status).toBe(303);
    const launchUrl = selected.headers.get('location') ?? '';
    const launchCookie = [legacy, ...selected.headers.getSetCookie().map(firstPair)].join('; ');

    // The browser still holds an authority cookie whose binding cookie is gone.
    const withOrphan = `${launchCookie}; ${orphan}`;
    expect(await readBrowserAuthority(withOrphan, false)).toEqual({ kind: 'unbound' });
    browserSends(withOrphan);
    const refused = await start(navigation(launchUrl, { cookie: withOrphan }));
    expect(refused.status).toBe(403);
    expect(refused.headers.getSetCookie()).toEqual([
      `${pairName(orphan)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`,
    ]);

    // Once that expiry applies, the same launch mints a binding and the next request is not stuck.
    browserSends(launchCookie);
    const bound = await start(navigation(launchUrl, { cookie: launchCookie }));
    expect(bound.status).toBe(303);
    expect(bound.headers.get('location')).toBe(launchUrl);
    const binding = bound.headers.getSetCookie().map(firstPair);
    expect(binding).toHaveLength(1);
    const next = await readBrowserAuthority(`${launchCookie}; ${binding.join('; ')}`, false);
    expect(next.kind).toBe('initial');
  });

  test.each(['direct', 'retry', 'expiry'] as const)(
    'replacement survives publication failure and reconciles retirement (%s)',
    async settlement => {
      const retirementUnavailable = settlement !== 'direct';
      const user = await insertTestUser();
      const scoped = await signIn(user.id);
      const credential = scoped.authority.slice(scoped.authority.indexOf('=') + 1);
      const priorCookie = `kilo-web-session=${credential}`;
      browserSends(priorCookie);
      expect((await session()).status).toBe(200);
      const [prior] = uts.sessions.values();
      process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
      process.env.UTS_BROWSER_SESSION_COHORT = 'all';
      const selected = await cohortStart(
        navigation(`${APP}/api/auth/uts/cohort-start?callbackPath=/profile`, {
          cookie: priorCookie,
        })
      );
      expect(selected.status).toBe(303);
      const launchUrl = selected.headers.get('location') ?? '';
      let cookie = [priorCookie, ...selected.headers.getSetCookie().map(firstPair)].join('; ');
      browserSends(cookie);
      const bootstrap = await start(navigation(launchUrl, { cookie }));
      expect(bootstrap.headers.get('location')).toBe(launchUrl);
      cookie = [cookie, ...bootstrap.headers.getSetCookie().map(firstPair)].join('; ');
      browserSends(cookie);
      const started = await start(navigation(launchUrl, { cookie }));
      expect(started.status).toBe(303);
      const location = new URL(started.headers.get('location') ?? '');
      const transaction = firstPair(started.headers.getSetCookie()[0]);
      const code = uts.issueCode(
        user.id,
        REDIRECT_URI,
        location.searchParams.get('code_challenge') ?? ''
      );
      cookie = `${cookie}; ${transaction}`;
      browserSends(cookie);
      const query = new URLSearchParams({
        code,
        state: location.searchParams.get('state') ?? '',
        iss: uts.issuer,
      });
      const request = new NextRequest(`${REDIRECT_URI}?${query}`, {
        headers: { cookie, 'sec-fetch-site': 'cross-site' },
      });
      jest
        .mocked(publishBrowserAuthority)
        .mockRejectedValueOnce(new Error('Synthetic publication failure'));
      const retry = await callback(request);
      expect(retry.status).toBe(503);
      expect(retry.headers.getSetCookie()).toEqual([]);
      expect(prior?.ended).toBe(false);
      expect((await session()).status).toBe(200);
      if (retirementUnavailable) {
        uts.failNext('/account/browser-sessions/end', 503, { error: 'temporarily_unavailable' });
      }
      const completed = await callback(request);
      expect(completed.status).toBe(303);
      expect(prior?.ended).toBe(!retirementUnavailable);
      expect(completed.headers.getSetCookie().map(firstPair)).toContain('kilo-web-session=');
      const successor = completed.headers
        .getSetCookie()
        .map(firstPair)
        .filter(
          pair => pair.startsWith('kilo-web-authority-') || pair.startsWith('kilo-web-binding-')
        )
        .join('; ');
      browserSends(successor);
      expect((await session()).status).toBe(200);
      if (retirementUnavailable) {
        const selected = await readBrowserAuthority(successor, false);
        if (selected.kind !== 'current') throw new Error('Expected a current successor');
        const id = `uts-session-retirement:${selected.authority.generation}`;
        const readJobs = () =>
          db
            .select({ facts: web_browser_continuations.facts })
            .from(web_browser_continuations)
            .where(eq(web_browser_continuations.proof_hash, id));
        const jobs = await readJobs();
        expect(jobs).toHaveLength(1);
        const [predecessorHandle] = credential.split('.');
        expect(JSON.stringify(jobs[0]?.facts).includes(predecessorHandle)).toBe(false);
        const originalCohortKey = getEnvVariable('UTS_BROWSER_COHORT_KEY');
        const oldReader = globalThis.__kilocodeServerSecretRead;
        const startTime = Date.now();
        const clock = jest.spyOn(Date, 'now');
        const run = (authorize: boolean) =>
          reconcileViaCron(
            new Request(`${APP}/api/cron/uts-browser-retirement`, {
              headers: authorize
                ? { authorization: `Bearer ${getEnvVariable('CRON_SECRET')}` }
                : {},
            })
          );
        const countEnds = () =>
          uts.calls.filter(call => call.path === '/account/browser-sessions/end').length;
        const attempts = countEnds();
        try {
          selectBrowserSigner('synthetic-rotated-browser-signer');
          process.env.UTS_BROWSER_COHORT_KEY = JSON.stringify({
            active: 'synthetic-rotated-cohort-root',
            previous: originalCohortKey,
          });
          expect((await run(false)).status).toBe(401);
          expect((await run(true)).status).toBe(204);
          expect(countEnds()).toBe(attempts);
          clock.mockReturnValue(startTime + 5 * 60_000);
          uts.failNext('/account/browser-sessions/end', 503, { error: 'temporarily_unavailable' });
          expect((await run(true)).status).toBe(204);
          expect(countEnds()).toBe(attempts + 1);
          expect((await readJobs()).length).toBe(1);
          expect((await session()).status).toBe(200);
          if (settlement === 'retry') {
            clock.mockReturnValue(startTime + 10 * 60_000);
            expect((await run(true)).status).toBe(204);
            expect(countEnds()).toBe(attempts + 2);
            expect(prior?.ended).toBe(true);
            expect((await session()).status).toBe(200);
          } else {
            clock.mockReturnValue(startTime + 31 * 24 * 60 * 60_000);
            expect((await run(true)).status).toBe(204);
            expect(countEnds()).toBe(attempts + 1);
            await cleanupExpiredBrowserAuthorityRows(new Date(Date.now()));
          }
          expect((await readJobs()).length).toBe(0);
        } finally {
          globalThis.__kilocodeServerSecretRead = oldReader;
          clock.mockRestore();
        }
      }
    }
  );

  test.each(['scoped', 'pre-authority'] as const)(
    'non-staff setup keeps the %s session when the callback returns a different account',
    async prior => {
      const user = await insertTestUser({ id: `oauth/github:cohort-${prior}`, is_admin: false });
      const other = await insertTestUser();
      let cookie: string;
      if (prior === 'scoped') {
        ({ cookie } = await signIn(user.id));
      } else {
        const token = await encode({
          token: {
            sub: user.id,
            kiloUserId: user.id,
            webSessionPepper: await readWebSessionPepper(user.id),
          },
          secret: getEnvVariable('NEXTAUTH_SECRET'),
        });
        cookie = `next-auth.session-token=${token}`;
      }
      const original = await readBrowserAuthority(cookie, false);
      expect(original.kind).toBe(prior === 'scoped' ? 'current' : 'unbound');

      process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-signing-fixture';
      process.env.UTS_BROWSER_SESSION_COHORT = 'all';
      browserSends(cookie);
      const selected = await cohortStart(
        navigation(`${APP}/api/auth/uts/cohort-start?callbackPath=/profile`, { cookie })
      );
      expect(selected.status).toBe(303);
      const launchUrl = selected.headers.get('location') ?? '';
      expect(new URL(launchUrl).searchParams.has('attempt')).toBe(true);
      cookie = [cookie, ...selected.headers.getSetCookie().map(firstPair)].join('; ');

      delete process.env.UTS_BROWSER_SESSION_COHORT;
      browserSends(cookie);
      let started = await start(navigation(launchUrl, { cookie }));
      if (prior === 'pre-authority') {
        expect(started.status).toBe(303);
        expect(started.headers.get('location')).toBe(launchUrl);
        cookie = [cookie, ...started.headers.getSetCookie().map(firstPair)].join('; ');
        browserSends(cookie);
        started = await start(navigation(launchUrl, { cookie }));
      }
      expect(started.status).toBe(303);
      const saved = await readBrowserAuthority(cookie, false);
      if (saved.kind !== 'initial' && saved.kind !== 'current') {
        throw new Error('Expected a scoped start generation');
      }
      const transaction = firstPair(started.headers.getSetCookie()[0]);
      const { verifier } = JSON.parse(
        Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
      ) as { verifier: string };
      const state = new URL(started.headers.get('location') ?? '').searchParams.get('state') ?? '';
      expect(await readBrowserContinuation(state, 'uts_start')).toMatchObject({
        binding_hash: saved.authority.binding_hash,
        generation: saved.authority.generation,
        facts: { expected_subject: user.id },
      });
      const code = uts.issueCode(
        other.id,
        REDIRECT_URI,
        createHash('sha256').update(verifier).digest('base64url')
      );
      const query = new URLSearchParams({ code, state, iss: uts.issuer });
      const callbackCookie = `${cookie}; ${transaction}`;
      browserSends(callbackCookie);
      const request = new NextRequest(`${REDIRECT_URI}?${query}`, {
        headers: { cookie: callbackCookie, 'sec-fetch-site': 'cross-site' },
      });
      uts.failNext('/token', 503, { error: 'temporarily_unavailable' });
      const retry = await callback(request);
      expect(retry.status).toBe(503);
      expect(retry.headers.getSetCookie()).toEqual([]);
      const refused = await callback(request);
      expect(refused.status).toBe(403);
      expect(refused.headers.getSetCookie()).toEqual([
        `${pairName(transaction)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`,
      ]);
      expect([...uts.sessions.values()].find(value => value.subject === other.id)?.ended).toBe(
        true
      );
      if (prior === 'scoped') {
        expect([...uts.sessions.values()].find(value => value.subject === user.id)?.ended).toBe(
          false
        );
      }
      const after = await readBrowserAuthority(cookie, false);
      expect(after).toMatchObject({
        kind: saved.kind,
        authority: {
          generation: saved.authority.generation,
          user_id: saved.authority.user_id,
          reservation_action: null,
        },
      });
      browserSends(cookie);
      const stillSignedIn = await session();
      expect(stillSignedIn.status).toBe(200);
      expect(await stillSignedIn.json()).toMatchObject({
        status: 'signed_in',
        family: prior === 'scoped' ? 'uts' : 'nextauth',
      });
    }
  );

  test('the session route reports status without account or credential data', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const response = await session();
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ status: 'signed_in', family: 'uts', expires: expect.any(String) });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(user.id);
    expect(serialized).not.toContain(user.google_user_email);
    expect(serialized).not.toContain(authority.split('=')[1]?.split('.')[0]);
    for (const value of uts.sessions.values()) expect(serialized).not.toContain(value.session_id);
  });

  test('a session UTS reads as ended keeps every cookie for an explicit end; no account answers', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    for (const value of uts.sessions.values()) value.ended = true;
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: `${cookie}; next-auth.session-token=other-account` })
    );
    const calls = uts.calls.length;

    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls.slice(calls).map(call => call.path)).toEqual([
      '/account/browser-sessions/read',
    ]);
  });

  test('an untracked fixed UTS cookie answers ended, writes no cookie and is never adopted', async () => {
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: 'kilo-web-session=garbage; next-auth.session-token=other-account' })
    );

    const response = await session();
    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('an untracked fixed UTS cookie beside a scoped authority is ignored, never adopted', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    mockHeaders.mockResolvedValue(
      new Headers({
        cookie: `${cookie}; kilo-web-session=other; next-auth.session-token=other-account`,
      })
    );

    const response = await session();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'signed_in', family: 'uts' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('a status read with no session cookie answers signed_out and writes no cookie', async () => {
    browserSends(null);

    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'signed_out' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('checks a scoped legacy session with the selected signer and keeps its cookie when the signer is missing', async () => {
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const selected = 'scoped-session-signer-fixture';
    try {
      selectBrowserSigner(selected);
      const user = await insertTestUser();
      const binding = firstPair(await createBrowserBinding(false));
      const initial = await readBrowserAuthority(binding, false);
      if (initial.kind !== 'initial') throw new Error('Expected an initial browser binding');
      const operation = 'issue-selected-session';
      const { binding_hash, generation } = initial.authority;
      const reserved = await reserveBrowserAuthority(binding_hash, generation, operation, 'issue');
      if (!reserved) throw new Error('Could not reserve the initial browser binding');

      const issued = await publishLegacyBrowserSignIn(
        navigation(`${APP}/api/auth/uts/legacy-complete`, { cookie: binding }),
        initial.authority,
        operation,
        { user, method: 'fake-login', isNewUser: false },
        false
      );
      const [sessionCookie] = issued.headers.getSetCookie();
      if (!sessionCookie) throw new Error('Expected a scoped browser session cookie');
      browserSends(`${binding}; ${firstPair(sessionCookie)}`);
      const response = await session();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'signed_in', family: 'nextauth' });

      selectBrowserSigner('   ');
      const unavailable = await session();
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('Retry-After')).toBe('60');
      expect(await unavailable.json()).toEqual({ status: 'unavailable' });
      expect(unavailable.headers.getSetCookie()).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('a pre-deploy NextAuth cookie survives moving the same signer bytes to the selected source', async () => {
    const user = await insertTestUser();
    const preDeploySigner = '  pre-deploy-browser-signer-fixture  ';
    const token = {
      sub: user.id,
      kiloUserId: user.id,
      webSessionPepper: await readWebSessionPepper(user.id),
    };
    const existing = await encode({ token, secret: preDeploySigner });
    const wrongKey = await encode({ token, secret: 'different-browser-signer-fixture' });
    const priorRead = globalThis.__kilocodeServerSecretRead;
    try {
      selectBrowserSigner(preDeploySigner);

      browserSends(`next-auth.session-token=${existing}`);
      const live = await session();
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({
        status: 'signed_in',
        family: 'nextauth',
        expires: expect.any(String),
      });
      expect(live.headers.getSetCookie()).toEqual([]);

      browserSends(`next-auth.session-token=${wrongKey}`);
      const rejected = await session();
      expect(rejected.status).toBe(401);
      expect(await rejected.json()).toEqual({ status: 'signed_out' });
      expect(rejected.headers.getSetCookie()).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('a legacy NextAuth session read is unavailable with no cookie mutation if the selected signer is empty', async () => {
    browserSends('next-auth.session-token=existing-legacy-cookie');
    const priorRead = globalThis.__kilocodeServerSecretRead;
    try {
      selectBrowserSigner('');
      const response = await session();
      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Retry-After')).toBe('60');
      expect(await response.json()).toEqual({ status: 'unavailable' });
      expect(response.headers.getSetCookie()).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('a delayed status read of a signed-out NextAuth session writes no cookie a newer sign-in set', async () => {
    const user = await insertTestUser();
    const token = await encode({
      token: {
        sub: user.id,
        kiloUserId: user.id,
        webSessionPepper: await readWebSessionPepper(user.id),
      },
      secret: getEnvVariable('NEXTAUTH_SECRET'),
    });
    browserSends(`next-auth.session-token=${token}`);
    const live = await session();
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({
      status: 'signed_in',
      family: 'nextauth',
      expires: expect.any(String),
    });

    // The sign-out rotates the pepper; this tab's read still carries the old cookie.
    await revokeWebSessions(user.id);
    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'signed_out' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('a session UTS could not check answers 503 and keeps every cookie', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: `${cookie}; next-auth.session-token=other-account` })
    );
    uts.failNext(
      '/account/browser-sessions/read',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await session();
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(await response.json()).toEqual({ status: 'unavailable' });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('end refuses another origin, then prepares and commits with its original receipt', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    const prepareBody = JSON.stringify({ action: 'prepare', revokeAllBrowsers: false });
    const post = (headers: Record<string, string>) =>
      end(
        new Request(`${APP}/api/auth/uts/end`, {
          method: 'POST',
          headers: {
            cookie,
            host: 'localhost:3000',
            'content-type': 'application/json',
            ...headers,
          },
          body: prepareBody,
        })
      );

    expect((await post({})).status).toBe(403);
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);

    const receipt = await prepareEnd(cookie, false);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    const ended = await commitEnd(cookie, receipt);
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ status: 'ended' });
    const cleared = ended.headers.getSetCookie();
    expect(cleared).toHaveLength(1);
    expect(pairName(firstPair(cleared[0] ?? ''))).toBe(pairName(authority));
    expect(cleared[0]).toContain('Max-Age=0');
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);

    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    const after = await session();
    expect(after.status).toBe(401);
    // The committed end leaves the stale scoped cookie naming no session, so the server
    // reports it as signed out rather than as an ended UTS handle.
    expect(await after.json()).toEqual({ status: 'signed_out' });
    expect(after.headers.getSetCookie()).toEqual([]);
  });

  test('end refuses another scheme or origin with no end, cookie or audit event', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    const events: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => events.push(event));
    try {
      const prepareBody = JSON.stringify({ action: 'prepare', revokeAllBrowsers: false });
      const post = (url: string, headers: Record<string, string>) =>
        end(
          new Request(url, {
            method: 'POST',
            headers: { cookie, 'content-type': 'application/json', ...headers },
            body: prepareBody,
          })
        );
      const endUrl = `${APP}/api/auth/uts/end`;
      const refused: Array<[string, Record<string, string>]> = [
        // Same host, other scheme: the browser posted from, or to, HTTPS.
        [endUrl, { host: 'localhost:3000', origin: 'https://localhost:3000' }],
        [endUrl, { host: 'localhost:3000', 'x-forwarded-proto': 'https', origin: APP }],
        [endUrl, { host: 'localhost:3000', origin: 'http://localhost:3001' }],
        [endUrl, { host: 'localhost:3000', origin: 'null' }],
        [endUrl, { host: 'localhost:3000', 'sec-fetch-site': 'same-site' }],
        // A matching Origin on a host other than the registered app origin.
        [
          'http://127.0.0.1:3000/api/auth/uts/end',
          { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
        ],
        [endUrl, { 'x-forwarded-host': 'evil.example', origin: 'http://evil.example' }],
        // The development bind address counts only with the registered loopback host.
        ['http://0.0.0.0:3000/api/auth/uts/end', { origin: APP }],
        [
          'http://127.0.0.1:3000/api/auth/uts/end',
          { host: 'localhost:3000', 'x-forwarded-host': 'localhost:3000', origin: APP },
        ],
      ];
      for (const [url, headers] of refused) {
        const response = await post(url, headers);
        expect(response.status).toBe(403);
        expect(response.headers.getSetCookie()).toEqual([]);
      }
      expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toEqual([]);
      expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
      expect(events).toEqual([]);

      // Next forwards the origin the browser addressed from a server bound to `0.0.0.0`.
      const prepared = await post('http://0.0.0.0:3000/api/auth/uts/end', {
        host: 'localhost:3000',
        'x-forwarded-host': 'localhost:3000',
        'x-forwarded-proto': 'http',
        'sec-fetch-site': 'same-origin',
      });
      expect(prepared.status).toBe(200);
      expect(prepared.headers.getSetCookie()).toEqual([]);
      const { receipt } = (await prepared.json()) as { receipt: string };
      const ended = await commitEnd(cookie, receipt);
      expect(ended.status).toBe(200);
      const cleared = ended.headers.getSetCookie().map(firstPair);
      expect(cleared).toHaveLength(1);
      expect(pairName(cleared[0] ?? '')).toBe(pairName(authority));
      expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
      expect(events.map(event => [event.action, event.outcome])).toEqual([
        ['auth.sign_out', 'success'],
      ]);
    } finally {
      setAuthActionSinkForTest(null);
    }
  });

  test('a status read of a session the app refuses ends nothing and keeps every cookie', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    await revokeWebSessions(user.id);
    const pepper = await readWebSessionPepper(user.id);
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: `${cookie}; next-auth.session-token=other-account` })
    );
    const calls = uts.calls.length;

    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls.slice(calls).map(call => call.path)).toEqual([
      '/account/browser-sessions/read',
    ]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    expect(await readWebSessionPepper(user.id)).toBe(pepper);
  });

  test('a sign-out whose end UTS did not confirm reaches UTS on retry, after a status read', async () => {
    const END_PATH = '/account/browser-sessions/end';
    const endCalls = () => uts.calls.filter(call => call.path === END_PATH);
    const user = await insertTestUser();
    const { cookie: signInCookie, authority } = await signIn(user.id);
    const cookie = `${signInCookie}; next-auth.session-token=other-account`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const receipt = await prepareEnd(cookie, true);
    uts.failNext(END_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    const unfinished = await commitEnd(cookie, receipt);
    expect(unfinished.status).toBe(503);
    expect(unfinished.headers.get('Retry-After')).toBe('7');
    expect(unfinished.headers.getSetCookie()).toEqual([]);

    // The end-all commit rotated the pepper before UTS failed, so the status read is ended and
    // the UTS handle stays for the explicit retry.
    const between = await session();
    expect(between.status).toBe(401);
    expect(await between.json()).toEqual({ status: 'ended' });
    expect(between.headers.getSetCookie()).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    expect(endCalls().map(call => call.status)).toEqual([503]);

    const retried = await commitEnd(cookie, receipt);
    expect(retried.status).toBe(200);
    expect(endCalls().map(call => call.status)).toEqual([503, 200]);
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
    const cleared = retried.headers.getSetCookie().map(firstPair);
    expect(cleared).toHaveLength(1);
    expect(pairName(cleared[0] ?? '')).toBe(pairName(authority));
  });

  test('an end UTS committed but answered 503 is asked again after a status read reads it ended', async () => {
    const END_PATH = '/account/browser-sessions/end';
    const endCalls = () => uts.calls.filter(call => call.path === END_PATH);
    const user = await insertTestUser();
    const { cookie: signInCookie, authority } = await signIn(user.id);
    const cookie = `${signInCookie}; next-auth.session-token=other-account`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const receipt = await prepareEnd(cookie, false);
    // UTS commits the end, then cannot publish its feed entry and answers 503.
    for (const value of uts.sessions.values()) value.ended = true;
    uts.failNext(END_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    const unfinished = await commitEnd(cookie, receipt);
    expect(unfinished.status).toBe(503);
    expect(unfinished.headers.getSetCookie()).toEqual([]);

    const between = await session();
    expect(between.status).toBe(401);
    expect(await between.json()).toEqual({ status: 'ended' });
    expect(between.headers.getSetCookie()).toEqual([]);
    expect(endCalls().map(call => call.status)).toEqual([503]);

    const retried = await commitEnd(cookie, receipt);
    expect(retried.status).toBe(200);
    expect(endCalls().map(call => call.status)).toEqual([503, 200]);
    const cleared = retried.headers.getSetCookie().map(firstPair);
    expect(cleared).toHaveLength(1);
    expect(pairName(cleared[0] ?? '')).toBe(pairName(authority));
  });
});

describe('a NextAuth sign-in where the browser holds a UTS cookie', () => {
  const NEW_SESSION =
    'next-auth.session-token=new-session; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax';
  const CLEARED_STATE = 'next-auth.state=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';

  /** NextAuth answers the callback with `setCookies`; the browser sent `cookie`. */
  function completeNextAuthSignIn(
    cookie: string,
    { setCookies = [NEW_SESSION, CLEARED_STATE], json = false } = {}
  ) {
    const headers = new Headers(json ? {} : { Location: `${APP}/users/after-sign-in` });
    for (const value of setCookies) headers.append('Set-Cookie', value);
    mockNextAuthHttpHandler.mockResolvedValue(
      json
        ? new Response(JSON.stringify({ url: `${APP}/users/after-sign-in` }), { headers })
        : new Response(null, { status: 302, headers })
    );
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    return json
      ? nextAuthPost(
          new NextRequest(`${APP}/api/auth/callback/email`, {
            method: 'POST',
            headers: { cookie },
          }),
          { params: Promise.resolve({ nextauth: ['callback', 'email'] }) }
        )
      : nextAuthGet(
          new NextRequest(`${APP}/api/auth/callback/google?code=c&state=s`, {
            headers: { cookie },
          }),
          { params: Promise.resolve({ nextauth: ['callback', 'google'] }) }
        );
  }

  async function utsCookie() {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    return { user, cookie };
  }

  function expectWithheld(response: Response) {
    expect(response.status).toBe(503);
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  }

  test('a raw NextAuth session is withheld while a scoped UTS cookie is present', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    const endCalls = uts.calls.filter(call => call.path === '/account/browser-sessions/end').length;

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toHaveLength(
      endCalls
    );
  });

  test('a raw NextAuth session is withheld before any UTS end, even when that end would fail', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    uts.failNext(
      '/account/browser-sessions/end',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toEqual([]);
  });

  test('an untracked fixed UTS cookie is refused without adoption or a UTS call', async () => {
    const response = await completeNextAuthSignIn('kilo-web-session=garbage');
    expectWithheld(response);
    expect(uts.calls).toEqual([]);
  });

  test('a raw NextAuth session is withheld after a pepper rotation, without ending UTS', async () => {
    const { user, cookie } = await utsCookie();
    await revokeWebSessions(user.id);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    const endCalls = uts.calls.filter(call => call.path === '/account/browser-sessions/end').length;

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toHaveLength(
      endCalls
    );
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('a raw NextAuth session is withheld even while the UTS session still admits the browser', async () => {
    const { cookie } = await utsCookie();

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('a raw NextAuth session is withheld before a configured UTS end failure can run', async () => {
    const { user, cookie } = await utsCookie();
    await revokeWebSessions(user.id);
    uts.failNext(
      '/account/browser-sessions/end',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test("an unchecked UTS session withholds a JSON sign-in and names the sign-in page for NextAuth's client", async () => {
    const { cookie } = await utsCookie();
    uts.failNext(
      '/account/browser-sessions/read',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie, {
      json: true,
      setCookies: [NEW_SESSION, CLEARED_STATE, 'kilo-device=fixture; Path=/; HttpOnly'],
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      url: `${APP}/users/sign_in?error=SIGN-IN-UNFINISHED`,
    });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a callback without a scoped sign-in continuation is fenced before UTS', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    const calls = jest.mocked(globalThis.fetch).mock.calls.length;

    // This callback carries no stored `oauth_start` continuation, so the fence refuses it before
    // any browser-session read: a NextAuth answer cannot pass through, and UTS is never asked to
    // end the stale session. The 302 pass-through of a NextAuth answer that issues no session is
    // covered for the unscoped callback in `../[...nextauth]/route.test.ts`.
    const response = await completeNextAuthSignIn(cookie, {
      setCookies: ['next-auth.session-token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'],
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      url: `${APP}/users/sign_in?error=SIGN-IN-UNFINISHED`,
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(jest.mocked(globalThis.fetch).mock.calls).toHaveLength(calls);
  });
});
