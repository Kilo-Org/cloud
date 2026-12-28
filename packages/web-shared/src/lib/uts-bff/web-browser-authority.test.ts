import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { inArray, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  kilocode_users,
  web_browser_authorities,
  web_browser_continuations,
} from '@kilocode/db/schema';
import {
  createDeletionInProgressBlockedReason,
  createSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import {
  cleanupExpiredBrowserAuthorityRows,
  consumeBrowserContinuation,
  deleteUserBrowserAuthorities,
  deletedBrowserCookies,
  createBrowserBinding,
  createLegacyBrowserBinding,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserAuthorityWithUser,
  recoverBrowserAuthority,
  replaceOAuthStartWithVerification,
  resetBrowserAuthorityReportForTest,
  registerOpenAiConnectIntent,
  restoreBrowserContinuation,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from './web-browser-authority';

type InitialInsert = Pick<
  BrowserAuthority,
  'binding_hash' | 'generation' | 'state' | 'expires_at' | 'binding_expires_at'
>;
const mockInsert = jest.fn<(row: InitialInsert) => Promise<void>>();
const mockLimit = jest.fn<(size: number) => Promise<BrowserAuthority[]>>();
const mockSelectWhere = jest.fn((_condition: SQL) => ({ limit: mockLimit }));
const mockReturning = jest.fn<() => Promise<{ generation: string }[]>>();
const mockUpdateWhere = jest.fn((_condition: SQL) => ({ returning: mockReturning }));
const mockUpdate = jest.fn((_row: Partial<BrowserAuthority>) => ({ where: mockUpdateWhere }));

const LEGACY = 'next-auth.session-token=synthetic-untagged';
const OLD_GENERATION = '00000000-0000-4000-8000-000000000001';
const NEW_GENERATION = '00000000-0000-4000-8000-000000000002';
const DAY = 24 * 60 * 60 * 1000;
const INITIAL_TTL = 720_000;
let now: number;

beforeEach(() => {
  now = Date.parse('2026-01-01T12:00:00Z');
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.clearAllMocks();
  resetReportWindowsForTest();
  resetBrowserAuthorityReportForTest();
  mockInsert.mockReset().mockResolvedValue(undefined);
  mockLimit.mockReset();
  mockReturning.mockReset();
  // Bind the stubs to the actual drizzle port the authority module imports. Spying after the
  // real module is loaded avoids any jest.mock hoisting/load-order dependency; no query reaches
  // the driver.
  jest.spyOn(db, 'insert').mockImplementation((() => ({
    values: (row: InitialInsert) => ({
      returning: async () => {
        await mockInsert(row);
        return [row];
      },
    }),
  })) as never);
  jest
    .spyOn(db, 'select')
    .mockImplementation((() => ({ from: () => ({ where: mockSelectWhere }) })) as never);
  jest.spyOn(db, 'update').mockImplementation((() => ({ set: mockUpdate })) as never);
  const tx = {
    select: () => ({
      from: () => ({ where: () => ({ for: async () => [{ blockedReason: null }] }) }),
    }),
    update: () => ({ set: mockUpdate }),
  };
  jest
    .spyOn(db, 'transaction')
    .mockImplementation((async (work: (connection: typeof tx) => Promise<unknown>) =>
      work(tx)) as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function response(setCookies: readonly string[]): Response {
  const headers = new Headers();
  for (const cookie of setCookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 204, headers });
}

function responsePair(result: Response, index = 0): string {
  const header = result.headers.getSetCookie()[index];
  if (header === undefined) throw new Error('Expected a Set-Cookie header');
  return header.split(';')[0];
}

// Fixed HTTPS origin and Path=/, with name-keyed replacement and Max-Age taking precedence
// over Expires. An empty value alone is not deletion. This jar only consumes real Responses.
type Jar = Map<string, { pair: string; expiresAt: number }>;
function apply(jar: Jar, result: Response): void {
  for (const header of result.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split('; ');
    expect(attributes).toEqual(
      expect.arrayContaining(['Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure'])
    );
    expect(attributes.some(attribute => attribute.startsWith('Domain='))).toBe(false);
    const name = pair.slice(0, pair.indexOf('='));
    const maxAge = attributes.find(attribute => attribute.startsWith('Max-Age='))?.slice(8);
    const expires = attributes.find(attribute => attribute.startsWith('Expires='))?.slice(8);
    const expiresAt =
      maxAge === undefined ? Date.parse(expires ?? '') : now + Number(maxAge) * 1000;
    expect(Number.isFinite(expiresAt)).toBe(true);
    if (expiresAt <= now) jar.delete(name);
    else jar.set(name, { pair, expiresAt });
  }
}

function cookieHeader(jar: Jar): string | null {
  return (
    [...jar.values()]
      .filter(cookie => cookie.expiresAt > now)
      .map(cookie => cookie.pair)
      .join('; ') || null
  );
}

function syntheticBinding(value: string): string {
  const hash = createHash('sha256').update(value).digest('hex');
  return `__Host-kilo-web-binding-${hash}=${value}`;
}

async function bootstrap() {
  const result = response([await createBrowserBinding(true)]);
  const inserted = mockInsert.mock.lastCall?.[0];
  if (inserted === undefined) throw new Error('Expected a primary insert for the bootstrap');
  const row: BrowserAuthority = {
    ...inserted,
    family: null,
    user_id: null,
    credential_hash: null,
    reservation_hash: null,
    reservation_action: null,
    reservation_rotated: false,
    reservation_expires_at: null,
    last_end_hash: null,
  };
  return { result, row };
}

function publication(generation: string) {
  return {
    generation,
    family: 'nextauth' as const,
    credential: `synthetic-credential-${generation}`,
    userId: `synthetic-user-${generation}`,
    expiresAt: new Date(now + 40 * DAY).toISOString(),
  };
}

async function publish(expected: BrowserAuthority, generation: string, cookie: string | null) {
  const issue = publication(generation);
  mockReturning.mockResolvedValueOnce([{ generation }]);
  const cookies = await publishBrowserAuthority(
    expected,
    'synthetic-reservation',
    issue,
    true,
    cookie
  );
  const update = mockUpdate.mock.lastCall?.[0];
  if (cookies === null || update === undefined)
    throw new Error('Expected an authoritative publication');
  return {
    result: response(cookies),
    row: { ...expected, ...update },
    credential: issue.credential,
  };
}

describe('scoped browser binding publication', () => {
  test.each(['old bootstrap first', 'old bootstrap last'])(
    '%s: selects the newly established authority',
    async order => {
      const old = await bootstrap();
      const next = await bootstrap();
      const jar: Jar = new Map();
      apply(jar, next.result);
      mockLimit.mockResolvedValueOnce([next.row]);
      expect(await readBrowserAuthority(cookieHeader(jar), true)).toEqual({
        kind: 'initial',
        authority: next.row,
      });
      const live = await publish(next.row, NEW_GENERATION, cookieHeader(jar));

      const delivery =
        order === 'old bootstrap first' ? [old.result, live.result] : [live.result, old.result];
      for (const result of delivery) apply(jar, result);
      const header = cookieHeader(jar);
      expect(header?.split('; ')).toEqual(
        expect.arrayContaining([
          responsePair(old.result),
          responsePair(next.result),
          responsePair(live.result),
        ])
      );
      expect(jar.size).toBe(3);
      expect(responsePair(live.result, 1)).toBe(responsePair(next.result));
      expect(live.row.binding_expires_at).toBe(new Date(now + 400 * DAY).toISOString());
      expect(live.row.expires_at).toBe(new Date(now + 30 * DAY).toISOString());
      const update = mockUpdateWhere.mock.lastCall?.[0];
      if (update === undefined) throw new Error('Expected a primary publication guard');
      expect(new PgDialect().sqlToQuery(update).sql).toMatch(/"binding_expires_at" > now\(\)/);
      expect(hasBrowserBinding(header)).toBe(true);
      expect(hasScopedBrowserAuthority(header)).toBe(true);

      const rows = order === 'old bootstrap first' ? [live.row, old.row] : [old.row, live.row];
      mockLimit.mockResolvedValueOnce(rows);
      expect(await readBrowserAuthority(header, true)).toEqual({
        kind: 'current',
        authority: live.row,
        credential: live.credential,
      });
      expect(mockLimit).toHaveBeenCalledTimes(2);
      expect(mockLimit).toHaveBeenLastCalledWith(2);
      const where = mockSelectWhere.mock.lastCall?.[0];
      if (where === undefined) throw new Error('Expected a bounded primary lookup');
      const { params } = new PgDialect().sqlToQuery(where);
      expect(params).toEqual(expect.arrayContaining([old.row.binding_hash, live.row.binding_hash]));
      expect(params).toHaveLength(2);
    }
  );

  test('ignores a late cold reply after expiry and an old session cookie after generation changes', async () => {
    const old = await bootstrap();
    const next = await bootstrap();
    const jar: Jar = new Map();
    apply(jar, next.result);
    const first = await publish(next.row, OLD_GENERATION, cookieHeader(jar));
    apply(jar, first.result);

    const second = await publish(first.row, NEW_GENERATION, cookieHeader(jar));
    expect(second.result.headers.getSetCookie()).toHaveLength(2);
    expect(mockUpdate.mock.lastCall?.[0]).not.toHaveProperty('binding_expires_at');
    expect(second.row.binding_expires_at).toBe(first.row.binding_expires_at);
    now += INITIAL_TTL + 1000;
    apply(jar, second.result);
    apply(jar, old.result);
    const header = cookieHeader(jar);
    expect(header).not.toContain(responsePair(old.result));
    expect(header).not.toContain(responsePair(first.result));
    expect(header).toContain(responsePair(second.result));
    mockLimit.mockResolvedValueOnce([second.row]);
    expect(await readBrowserAuthority(header, true)).toEqual({
      kind: 'current',
      authority: second.row,
      credential: second.credential,
    });

    const retainedExpired = `${header}; ${responsePair(old.result)}`;
    mockLimit.mockResolvedValueOnce([old.row, second.row]);
    expect(await readBrowserAuthority(retainedExpired, true)).toEqual({
      kind: 'current',
      authority: second.row,
      credential: second.credential,
    });
    mockLimit.mockResolvedValueOnce([second.row]);
    expect(await readBrowserAuthority(retainedExpired, true)).toEqual({ kind: 'unavailable' });
  });

  test('cannot promote a different binding or extend a cold candidate past its primary deadline', async () => {
    const a = await bootstrap();
    const b = await bootstrap();
    const issue = publication(NEW_GENERATION);
    expect(
      await publishBrowserAuthority(a.row, 'receipt', issue, true, responsePair(b.result))
    ).toBeNull();
    expect(await publishBrowserAuthority(a.row, 'receipt', issue, true, null)).toBeNull();
    now += INITIAL_TTL;
    expect(
      await publishBrowserAuthority(a.row, 'receipt', issue, true, responsePair(a.result))
    ).toBeNull();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  test('a mismatched or malformed original credential cannot publish or emit a cleanup', async () => {
    const { result, row } = await bootstrap();
    const binding = responsePair(result);
    const live = await publish(row, OLD_GENERATION, binding);
    const issue = publication(NEW_GENERATION);
    mockUpdate.mockClear();
    for (const header of [
      `${binding}; __Host-kilo-web-authority-${OLD_GENERATION}=bad-digest`,
      `${binding}; ${binding}; ${responsePair(live.result)}`,
      binding,
    ]) {
      expect(await publishBrowserAuthority(live.row, 'issue', issue, true, header)).toBeNull();
    }
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe('scoped browser binding selection', () => {
  test('two unused candidates are signed out and cleared, then their cookie expiry permits a fresh start', async () => {
    const a = await bootstrap();
    const b = await bootstrap();
    const jar: Jar = new Map();
    apply(jar, a.result);
    apply(jar, b.result);
    const before = cookieHeader(jar);
    expect(a.row.binding_expires_at).toBe(new Date(now + INITIAL_TTL).toISOString());
    expect(b.row.binding_expires_at).toBe(a.row.binding_expires_at);
    expect(a.result.headers.getSetCookie()[0]).not.toContain('Max-Age=');
    expect(hasBrowserBinding(before)).toBe(true);
    expect(hasScopedBrowserAuthority(before)).toBe(false);
    mockLimit.mockResolvedValueOnce([b.row, a.row]);
    const stale = await readBrowserAuthority(`${LEGACY}; ${before}`, true);
    expect(stale).toEqual({ kind: 'stale' });
    const names = [responsePair(a.result), responsePair(b.result)].map(pair =>
      pair.slice(0, pair.indexOf('='))
    );
    expect(staleBrowserAuthorityCookies(stale, `${LEGACY}; ${before}`, true)).toEqual(
      names.map(name => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`)
    );
    expect(cookieHeader(jar)).toBe(before);
    expect(mockInsert).toHaveBeenCalledTimes(2);
    expect(mockUpdate).not.toHaveBeenCalled();

    now += INITIAL_TTL;
    expect(cookieHeader(jar)).toBeNull();
    expect(await readBrowserAuthority(LEGACY, true)).toEqual({ kind: 'unbound' });
    expect(mockLimit).toHaveBeenCalledTimes(1);
    const fresh = await bootstrap();
    apply(jar, fresh.result);
    mockLimit.mockResolvedValueOnce([fresh.row]);
    expect(await readBrowserAuthority(cookieHeader(jar), true)).toEqual({
      kind: 'initial',
      authority: fresh.row,
    });
  });

  test('a publication in flight still answers retry while unused candidates compete', async () => {
    const a = await bootstrap();
    const b = await bootstrap();
    const header = `${responsePair(a.result)}; ${responsePair(b.result)}`;
    mockLimit.mockResolvedValueOnce([
      {
        ...a.row,
        reservation_hash: 'synthetic-reservation',
        reservation_action: 'issue',
        reservation_expires_at: new Date(now + 60_000).toISOString(),
      },
      b.row,
    ]);
    expect(await readBrowserAuthority(header, true)).toEqual({ kind: 'unavailable' });
  });

  test('an invalid reservation keeps competing unused bindings on retry and clears nothing', async () => {
    const a = await bootstrap();
    const b = await bootstrap();
    const header = `${responsePair(a.result)}; ${responsePair(b.result)}`;
    mockLimit.mockResolvedValueOnce([
      {
        ...a.row,
        reservation_hash: 'synthetic-reservation',
        reservation_action: 'issue',
        reservation_expires_at: null,
      },
      b.row,
    ]);
    const selected = await readBrowserAuthority(header, true);
    expect(selected).toEqual({ kind: 'unavailable' });
    expect(staleBrowserAuthorityCookies(selected, header, true)).toEqual([]);
  });

  test('an unused binding with a credential for another generation is signed out and cleared', async () => {
    const candidate = await bootstrap();
    const binding = responsePair(candidate.result);
    const foreign = `__Host-kilo-web-authority-${OLD_GENERATION}=foreign-credential`;
    const header = `${binding}; ${foreign}`;
    mockLimit.mockResolvedValueOnce([candidate.row]);
    const selected = await readBrowserAuthority(header, true);
    expect(selected).toEqual({ kind: 'stale' });
    expect(staleBrowserAuthorityCookies(selected, header, true)).toEqual([
      `${binding.slice(0, binding.indexOf('='))}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
      `__Host-kilo-web-authority-${OLD_GENERATION}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    ]);
  });

  test('a malformed cookie answers unavailable and reports cookie_parse in the plain read', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = 'a'.repeat(43);
    const malformed = `__Host-kilo-web-authority-malformed=${value}`;
    expect(await readBrowserAuthority(malformed, true)).toEqual({ kind: 'unavailable' });
    expect(mockLimit).not.toHaveBeenCalled();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'browser_authority_unreadable',
      outcome: 'unavailable',
      reason: 'cookie_parse',
      count: 1,
    });
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(value);
  });

  test('a malformed cookie reports cookie_parse in the joined read', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = 'b'.repeat(43);
    expect(
      await readBrowserAuthorityWithUser(`__Host-kilo-web-authority-malformed=${value}`, true)
    ).toEqual({ kind: 'unavailable' });
    expect(mockLimit).not.toHaveBeenCalled();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'browser_authority_unreadable',
      outcome: 'unavailable',
      reason: 'cookie_parse',
    });
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(value);
  });

  test('a past binding deadline is signed out, not a retry', async () => {
    const initial = await bootstrap();
    now += INITIAL_TTL + 1000;
    mockLimit.mockResolvedValueOnce([initial.row]);
    expect(await readBrowserAuthority(responsePair(initial.result), true)).toEqual({
      kind: 'stale',
    });

    const live = await bootstrap();
    const published = await publish(live.row, OLD_GENERATION, responsePair(live.result));
    const expiredBinding = {
      ...published.row,
      binding_expires_at: new Date(now - 1000).toISOString(),
    };
    mockLimit.mockResolvedValueOnce([expiredBinding]);
    expect(
      await readBrowserAuthority(
        `${responsePair(live.result)}; ${responsePair(published.result)}`,
        true
      )
    ).toEqual({ kind: 'stale' });
  });

  test('an expired binding with a live reservation keeps the retry answer and clears nothing', async () => {
    const initial = await bootstrap();
    now += INITIAL_TTL + 1000;
    const header = responsePair(initial.result);
    mockLimit.mockResolvedValueOnce([
      {
        ...initial.row,
        reservation_hash: 'synthetic-reservation',
        reservation_action: 'issue',
        reservation_expires_at: new Date(now + 60_000).toISOString(),
      },
    ]);
    const selected = await readBrowserAuthority(header, true);
    expect(selected).toEqual({ kind: 'unavailable' });
    expect(staleBrowserAuthorityCookies(selected, header, true)).toEqual([]);
  });

  test('a bounded diagnostic names the reason and no cookie, user or session value', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const initial = await bootstrap();
    const header = responsePair(initial.result);
    now += INITIAL_TTL + 1000;
    mockLimit.mockResolvedValueOnce([initial.row]);
    expect(await readBrowserAuthority(header, true)).toEqual({ kind: 'stale' });
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({
      event: 'browser_authority_unreadable',
      outcome: 'stale',
      reason: 'expired_binding',
      count: 1,
    });
    expect(line).not.toContain(initial.row.binding_hash);
    expect(line).not.toContain(initial.row.generation);
    expect(line).not.toContain(header.slice(header.indexOf('=') + 1));

    mockLimit.mockResolvedValueOnce([initial.row]);
    expect(await readBrowserAuthority(header, true)).toEqual({ kind: 'stale' });
    expect(warn).toHaveBeenCalledTimes(1);

    now += REPORT_WINDOW_MS;
    mockLimit.mockResolvedValueOnce([initial.row]);
    expect(await readBrowserAuthority(header, true)).toEqual({ kind: 'stale' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(warn.mock.calls[1]?.[0]))).toMatchObject({
      reason: 'expired_binding',
      count: 2,
    });
  });

  test('multiple established bindings fail closed even when just one credential is present', async () => {
    const a = await bootstrap();
    const b = await bootstrap();
    const first = await publish(a.row, OLD_GENERATION, responsePair(a.result));
    const second = await publish(b.row, NEW_GENERATION, responsePair(b.result));
    const both = [
      responsePair(a.result),
      responsePair(b.result),
      responsePair(first.result),
      responsePair(second.result),
    ];
    mockLimit.mockResolvedValueOnce([second.row, first.row]);
    const competing = await readBrowserAuthority(both.join('; '), true);
    expect(competing).toEqual({ kind: 'unavailable', competing: true });
    expect(staleBrowserAuthorityCookies(competing, both.join('; '), true)).toEqual([]);
    // An ended row that still names a subject is a row fault, not a clean ended binding.
    mockLimit.mockResolvedValueOnce([first.row, { ...second.row, state: 'ended' }]);
    expect(await readBrowserAuthority(both.slice(0, 3).reverse().join('; '), true)).toEqual({
      kind: 'unavailable',
    });
  });

  async function liveBesideEnded() {
    const a = await bootstrap();
    const b = await bootstrap();
    const live = await publish(a.row, OLD_GENERATION, responsePair(a.result));
    const ended: BrowserAuthority = { ...b.row, state: 'ended', generation: NEW_GENERATION };
    const endedBinding = responsePair(b.result);
    const jar: Jar = new Map();
    apply(jar, b.result);
    apply(jar, a.result);
    apply(jar, live.result);
    return { live, ended, endedBinding, jar };
  }

  test('a sole live binding is selected beside a clean ended one, whose cookie alone is expired', async () => {
    const { live, ended, endedBinding, jar } = await liveBesideEnded();
    const header = cookieHeader(jar);
    mockLimit.mockResolvedValueOnce([ended, live.row]);
    const selected = await readBrowserAuthority(header, true);
    expect(selected).toEqual({
      kind: 'current',
      authority: live.row,
      credential: live.credential,
      superseded: [ended.binding_hash],
    });
    expect(staleBrowserAuthorityCookies(selected, header, true)).toEqual([
      `${endedBinding.slice(0, endedBinding.indexOf('='))}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    ]);

    apply(jar, response(staleBrowserAuthorityCookies(selected, header, true)));
    expect(cookieHeader(jar)).not.toContain(endedBinding);
    mockLimit.mockResolvedValueOnce([live.row]);
    expect(await readBrowserAuthority(cookieHeader(jar), true)).toEqual({
      kind: 'current',
      authority: live.row,
      credential: live.credential,
    });
  });

  test('an ended binding with a publication in flight still competes with a live one', async () => {
    const { live, ended, jar } = await liveBesideEnded();
    const header = cookieHeader(jar);
    mockLimit.mockResolvedValueOnce([
      live.row,
      {
        ...ended,
        reservation_hash: 'synthetic-reservation',
        reservation_action: 'issue',
        reservation_expires_at: new Date(now + 60_000).toISOString(),
      },
    ]);
    const selected = await readBrowserAuthority(header, true);
    expect(selected).toEqual({ kind: 'unavailable', competing: true });
    expect(staleBrowserAuthorityCookies(selected, header, true)).toEqual([]);
  });

  test('only clean ended bindings select the most recently ended one and expire the rest', async () => {
    const a = await bootstrap();
    const b = await bootstrap();
    const older: BrowserAuthority = { ...a.row, state: 'ended', generation: OLD_GENERATION };
    const newer: BrowserAuthority = {
      ...b.row,
      state: 'ended',
      generation: NEW_GENERATION,
      expires_at: new Date(now + DAY).toISOString(),
    };
    const olderBinding = responsePair(a.result);
    const header = `${olderBinding}; ${responsePair(b.result)}`;
    mockLimit.mockResolvedValueOnce([older, newer]);
    const selected = await readBrowserAuthority(header, true);
    expect(selected).toEqual({ kind: 'ended', authority: newer, superseded: [older.binding_hash] });
    expect(staleBrowserAuthorityCookies(selected, header, true)).toEqual([
      `${olderBinding.slice(0, olderBinding.indexOf('='))}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    ]);
  });

  test('malformed markers, invalid name binding, duplicates and excess candidates do not query primary', async () => {
    const valid = syntheticBinding('a'.repeat(43));
    const tooMany = Array.from({ length: 9 }, (_, index) =>
      syntheticBinding(String(index).repeat(43))
    ).join('; ');
    for (const candidate of [
      '__Host-kilo-web-binding-missing-value',
      `__Host-kilo-web-binding=${'a'.repeat(43)}`,
      valid.replace(/=.*/, `=${'b'.repeat(43)}`),
      `${valid}; ${valid}`,
      tooMany,
    ]) {
      const header = `${LEGACY}; ${candidate}`;
      expect(hasBrowserBinding(header)).toBe(true);
      expect(await readBrowserAuthority(header, true)).toEqual({ kind: 'unavailable' });
    }
    expect(mockLimit).not.toHaveBeenCalled();
  });

  test('on HTTPS, unprefixed planted cookies and unrelated bulk neither select nor spoil the authority', async () => {
    const candidate = await bootstrap();
    const binding = responsePair(candidate.result);
    const live = await publish(candidate.row, NEW_GENERATION, binding);
    const planted = `kilo-web-authority-${OLD_GENERATION}=planted; kilo-web-binding-${'c'.repeat(64)}=${'c'.repeat(43)}`;
    const header = `${'padding='.padEnd(32 * 1024, 'a')}; ${planted}; ${binding}; ${responsePair(live.result)}`;
    mockLimit.mockResolvedValueOnce([live.row]);
    expect(await readBrowserAuthority(header, true)).toMatchObject({ kind: 'current' });
    expect(await readBrowserAuthority(`${planted}; ${LEGACY}`, true)).toEqual({ kind: 'unbound' });
    jest.replaceProperty(process, 'env', { ...process.env, VERCEL: '1' });
    expect(hasScopedBrowserAuthority(`${planted}; ${LEGACY}`)).toBe(false);
    expect(hasScopedBrowserAuthority(`__Host-${planted}; ${LEGACY}`)).toBe(true);
  });

  test('unknown and uncheckable bindings and malformed credentials never become legacy authority', async () => {
    const candidate = await bootstrap();
    const binding = responsePair(candidate.result);
    const live = await publish(candidate.row, NEW_GENERATION, binding);
    const valid = responsePair(live.result);
    const header = `${binding}; ${valid}; ${LEGACY}`;
    mockLimit.mockResolvedValueOnce([]);
    expect(await readBrowserAuthority(header, true)).toEqual({ kind: 'stale' });
    mockLimit.mockRejectedValueOnce(new Error('unavailable test primary'));
    expect(await readBrowserAuthority(header, true)).toEqual({ kind: 'unavailable' });
    mockLimit.mockResolvedValueOnce([live.row]);
    expect(
      await readBrowserAuthority(
        `${binding}; ${valid.replace(/=.*/, '=bad-proof')}; ${LEGACY}`,
        true
      )
    ).toEqual({ kind: 'unavailable' });
    const tagged = `__Host-kilo-web-authority-malformed; ${LEGACY}`;
    expect(hasScopedBrowserAuthority(tagged)).toBe(true);
    expect(await readBrowserAuthority(tagged, true)).toEqual({ kind: 'unavailable' });
    expect(hasBrowserBinding(LEGACY)).toBe(false);
    expect(hasScopedBrowserAuthority(LEGACY)).toBe(false);
    expect(mockLimit).toHaveBeenCalledTimes(3);
  });

  test('binding presence mirrors the strict parser: unprefixed and case-variant spellings are absent on HTTPS', () => {
    const secureRuntime = { VERCEL: '1' };
    expect(hasBrowserBinding('kilo-web-binding-abc=planted', secureRuntime)).toBe(false);
    expect(hasBrowserBinding('__HOST-kilo-web-binding-abc=planted', secureRuntime)).toBe(false);
    expect(hasBrowserBinding('__Host-KILO-WEB-BINDING-abc=planted', secureRuntime)).toBe(false);
    expect(hasBrowserBinding('__Host-kilo-web-binding-abc=real', secureRuntime)).toBe(true);
    // Local development (no Vercel runtime) keeps the bare name.
    expect(hasBrowserBinding('kilo-web-binding-abc=local', {})).toBe(true);
  });

  test.each([
    ['confirmed production labels', { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }],
    ['production NODE_ENV', { NODE_ENV: 'production' }],
    ['an HTTPS app origin override', { APP_URL_OVERRIDE: 'https://app.example.test' }],
  ])('binding presence ignores bare cookies on an HTTPS runtime (%s)', (_label, runtime) => {
    expect(hasBrowserBinding('kilo-web-binding-abc=planted', runtime)).toBe(false);
    expect(hasBrowserBinding('__Host-kilo-web-binding-abc=real', runtime)).toBe(true);
  });

  test('binding presence keeps bare cookies when an explicit HTTP override serves development', () => {
    const runtime = { NODE_ENV: 'production', APP_URL_OVERRIDE: 'http://app.example.test' };
    expect(hasBrowserBinding('kilo-web-binding-abc=local', runtime)).toBe(true);
    expect(hasBrowserBinding('__Host-kilo-web-binding-abc=real', runtime)).toBe(true);
  });

  test('binding presence defaults to the process runtime environment', () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    expect(hasBrowserBinding('kilo-web-binding-abc=planted')).toBe(false);
    expect(hasBrowserBinding('__Host-kilo-web-binding-abc=real')).toBe(true);
  });

  test('an authority cookie without its binding cookie reads as signed out and is expired', async () => {
    const candidate = await bootstrap();
    const binding = responsePair(candidate.result);
    const live = await publish(candidate.row, NEW_GENERATION, binding);
    const jar: Jar = new Map();
    apply(jar, live.result);
    // The browser keeps the authority cookie but loses its binding cookie.
    expect(jar.delete(binding.slice(0, binding.indexOf('=')))).toBe(true);
    const orphan = cookieHeader(jar);
    expect(hasBrowserBinding(orphan)).toBe(false);
    expect(hasScopedBrowserAuthority(orphan)).toBe(true);

    const selected = await readBrowserAuthority(orphan, true);
    expect(selected).toEqual({ kind: 'unbound' });
    apply(jar, response(staleBrowserAuthorityCookies(selected, orphan, true)));
    expect(cookieHeader(jar)).toBeNull();
    expect(mockLimit).not.toHaveBeenCalled();

    // Both cookies present but the authority store is unreachable: still a retryable state.
    mockLimit.mockRejectedValueOnce(new Error('synthetic unavailable primary'));
    const bound = `${binding}; ${responsePair(live.result)}`;
    expect(await readBrowserAuthority(bound, true)).toEqual({ kind: 'unavailable' });
  });

  test('verified snapshots expire only the observed names other than the current generation', async () => {
    const { result, row } = await bootstrap();
    const binding = responsePair(result);
    // UUID order is neither issue order nor authority.
    const old = await publish(row, NEW_GENERATION, binding);
    const latest = await publish(
      old.row,
      OLD_GENERATION,
      `${binding}; ${responsePair(old.result)}`
    );
    const header = `${binding}; ${responsePair(old.result)}; ${responsePair(latest.result)}; ${LEGACY}`;
    mockLimit.mockResolvedValueOnce([latest.row]);
    const selected = await readBrowserAuthority(header, true);
    expect(selected.kind).toBe('current');
    expect(staleBrowserAuthorityCookies(selected, header, true)).toEqual([
      `__Host-kilo-web-authority-${NEW_GENERATION}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    ]);
    expect(mockLimit).toHaveBeenCalledTimes(1);

    mockLimit.mockRejectedValueOnce(new Error('synthetic unavailable primary'));
    const unavailable = await readBrowserAuthority(header, true);
    expect(staleBrowserAuthorityCookies(unavailable, header, true)).toEqual([]);
    const malformed = `${header}; __Host-kilo-web-authority-malformed=value`;
    expect(
      staleBrowserAuthorityCookies(await readBrowserAuthority(malformed, true), malformed, true)
    ).toEqual([]);
    const other = await bootstrap();
    mockLimit.mockResolvedValueOnce([latest.row, { ...other.row, state: 'ended' }]);
    const otherBinding = responsePair(other.result);
    const withEnded = `${otherBinding}; ${header}`;
    expect(
      staleBrowserAuthorityCookies(await readBrowserAuthority(withEnded, true), withEnded, true)
    ).toEqual([
      `${otherBinding.slice(0, otherBinding.indexOf('='))}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
      `__Host-kilo-web-authority-${NEW_GENERATION}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    ]);
  });
});

test('a missing credential publishes only for the authority account', async () => {
  const { result, row } = await bootstrap();
  const binding = responsePair(result);
  const live = await publish(row, NEW_GENERATION, binding);
  const account = live.row.user_id;
  if (account === null) throw new Error('Expected the published account');

  const sameGeneration = '00000000-0000-4000-8000-000000000003';
  mockReturning.mockResolvedValueOnce([{ generation: sameGeneration }]);
  const same = await publishBrowserAuthority(
    live.row,
    'issue',
    { ...publication(sameGeneration), userId: account },
    true,
    binding
  );
  expect(same).not.toBeNull();

  const otherGeneration = '00000000-0000-4000-8000-000000000004';
  mockReturning.mockResolvedValueOnce([{ generation: otherGeneration }]);
  const other = await publishBrowserAuthority(
    live.row,
    'issue',
    publication(otherGeneration),
    true,
    binding
  );
  expect(other).toBeNull();
});

test('issuer hard expiry, not cookie maximum, can settle the original UTS authority', async () => {
  const { result, row } = await bootstrap();
  const binding = responsePair(result);
  const issuerExpiry = now + 40 * DAY;
  mockReturning.mockResolvedValueOnce([{ generation: NEW_GENERATION }]);
  const cookies = await publishBrowserAuthority(
    row,
    'issue',
    {
      ...publication(NEW_GENERATION),
      family: 'uts',
      expiresAt: new Date(issuerExpiry).toISOString(),
    },
    true,
    binding
  );
  expect(cookies?.[0]).toContain(`Max-Age=${(30 * DAY) / 1000}`);
  const live = { ...row, ...mockUpdate.mock.lastCall?.[0] };
  expect(live.expires_at).toBe(new Date(issuerExpiry + 1000).toISOString());
  now = issuerExpiry + 999;
  mockLimit.mockResolvedValueOnce([live]);
  expect(await readBrowserAuthority(`${binding}; ${LEGACY}`, true)).toEqual({
    kind: 'missing_credential',
    authority: live,
  });
  now++;
  mockLimit.mockResolvedValueOnce([live]);
  const selected = await readBrowserAuthority(`${binding}; ${LEGACY}`, true);
  if (selected.kind !== 'recoverable') throw new Error('Expected issuer hard-expiry proof');
  expect(selected.retirement).toBe('expired');
  mockReturning.mockResolvedValueOnce([]);
  expect(await recoverBrowserAuthority(selected, `${binding}; ${LEGACY}`, true)).toBeUndefined();
  const where = mockUpdateWhere.mock.lastCall?.[0];
  if (where === undefined) throw new Error('Expected a fenced recovery update');
  const condition = new PgDialect().sqlToQuery(where);
  expect(condition.sql).toMatch(/"expires_at" <= now\(\)/);
  expect(condition.params).toEqual(
    expect.arrayContaining([row.binding_hash, NEW_GENERATION, 'live'])
  );
  expect(mockUpdate.mock.lastCall?.[0]).toMatchObject({
    state: 'ended',
    family: null,
    credential_hash: null,
  });
});

test('a missing local JWT can only settle through the binding/generation fence', async () => {
  const { result, row } = await bootstrap();
  const binding = responsePair(result);
  const live = await publish(row, NEW_GENERATION, binding);
  mockLimit.mockResolvedValueOnce([live.row]);
  const selected = await readBrowserAuthority(`${binding}; ${LEGACY}`, true);
  expect(selected).toEqual({ kind: 'recoverable', authority: live.row, retirement: 'local' });
});

test('a signed-out NextAuth generation ends only through its own live NextAuth row', async () => {
  const { result, row } = await bootstrap();
  const binding = responsePair(result);
  const live = await publish(row, NEW_GENERATION, binding);
  const header = `${binding}; ${responsePair(live.result)}`;
  mockLimit.mockResolvedValueOnce([live.row]);
  const selected = await readBrowserAuthority(header, true);
  if (selected.kind !== 'current') throw new Error('Expected the live NextAuth generation');
  const retired: BrowserAuthority = {
    ...live.row,
    state: 'ended',
    generation: '00000000-0000-4000-8000-000000000004',
    family: null,
    user_id: null,
    credential_hash: null,
  };
  mockUpdate.mockClear();
  mockReturning.mockResolvedValueOnce([retired]);
  const recovered = await recoverBrowserAuthority(selected, header, true);
  expect(recovered?.authority).toBe(retired);
  expect(recovered?.setCookies.map(cookie => cookie.split('=')[0])).toEqual([
    `__Host-kilo-web-authority-${NEW_GENERATION}`,
  ]);
  expect(mockUpdate.mock.lastCall?.[0]).toMatchObject({
    state: 'ended',
    family: null,
    user_id: null,
    credential_hash: null,
  });
  const where = mockUpdateWhere.mock.lastCall?.[0];
  if (where === undefined) throw new Error('Expected a fenced end');
  expect(new PgDialect().sqlToQuery(where).params).toEqual(
    expect.arrayContaining([row.binding_hash, NEW_GENERATION, 'live', 'nextauth'])
  );
});

test('recovery never claims an expired sign-out everywhere that already rotated the pepper', async () => {
  const { result, row } = await bootstrap();
  const binding = responsePair(result);
  const live = await publish(row, NEW_GENERATION, binding);
  const header = `${binding}; ${responsePair(live.result)}`;
  mockLimit.mockResolvedValueOnce([live.row]);
  const selected = await readBrowserAuthority(header, true);
  if (selected.kind !== 'current') throw new Error('Expected the live NextAuth generation');
  mockReturning.mockResolvedValueOnce([]);
  expect(await recoverBrowserAuthority(selected, header, true)).toBeUndefined();
  const where = mockUpdateWhere.mock.lastCall?.[0];
  if (where === undefined) throw new Error('Expected a fenced end');
  const condition = new PgDialect().sqlToQuery(where);
  expect(condition.sql).toMatch(/"reservation_rotated" = \$\d+/);
  expect(condition.params).toContain(false);
});

test('expired cleanup removes an expired binding whatever reservation it held, a rotated one included', async () => {
  // The cleanup is one delete whose rows only the database decides, so this runs on the primary.
  jest.restoreAllMocks();
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  const row = (
    reservation: Partial<typeof web_browser_authorities.$inferInsert>
  ): typeof web_browser_authorities.$inferInsert => ({
    binding_hash: `cleanup-${randomUUID()}`,
    generation: randomUUID(),
    state: 'live',
    family: 'nextauth',
    credential_hash: 'synthetic-credential-hash',
    user_id: `synthetic-user-${randomUUID()}`,
    expires_at: at(-DAY),
    binding_expires_at: at(-DAY),
    ...reservation,
  });
  const rotated = row({
    reservation_hash: 'synthetic-end-all',
    reservation_action: 'end_all',
    reservation_rotated: true,
    reservation_expires_at: at(-DAY),
  });
  const reserved = row({
    reservation_hash: 'synthetic-live-end',
    reservation_action: 'end',
    reservation_expires_at: at(DAY),
  });
  const current = row({ binding_expires_at: at(DAY) });
  const rows = [rotated, reserved, current];
  const hashes = rows.map(value => value.binding_hash);
  await db.insert(web_browser_authorities).values(rows);
  try {
    await cleanupExpiredBrowserAuthorityRows(new Date());

    const remaining = await db
      .select({ binding: web_browser_authorities.binding_hash })
      .from(web_browser_authorities)
      .where(inArray(web_browser_authorities.binding_hash, hashes));
    expect(remaining.map(value => value.binding).sort()).toEqual(
      [reserved.binding_hash, current.binding_hash].sort()
    );
  } finally {
    await db
      .delete(web_browser_authorities)
      .where(inArray(web_browser_authorities.binding_hash, hashes));
  }
});

test.each(['publication first', 'deletion first', 'deletion in progress'] as const)(
  'user-row fencing protects the binding tombstone in %s',
  async order => {
    const { result, row } = await bootstrap();
    const binding = responsePair(result);
    const issue = publication(NEW_GENERATION);
    const current = await publish(row, OLD_GENERATION, binding);
    let stored: BrowserAuthority = { ...current.row, user_id: issue.userId };
    const expected = stored;
    let factsRemain = true;
    let blockedReason: string | null = null;
    const operations: string[] = [];
    const ownerHasLock = Promise.withResolvers<void>();
    const ownerCanCommit = Promise.withResolvers<void>();
    const dialect = new PgDialect();
    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: (predicate: SQL) => ({
            for: async (mode: string) => {
              expect(table).toBe(kilocode_users);
              expect(dialect.sqlToQuery(predicate).params).toContain(issue.userId);
              expect(mode).toBe('update');
              operations.push('publication user lock');
              if (order === 'publication first') {
                ownerHasLock.resolve();
                await ownerCanCommit.promise;
              }
              return [{ blockedReason }];
            },
          }),
        }),
      }),
      update: (table: unknown) => ({
        set: (change: Partial<BrowserAuthority>) => ({
          where: (predicate: SQL) => ({
            returning: async () => {
              expect(table).toBe(web_browser_authorities);
              const params = dialect.sqlToQuery(predicate).params;
              if (change.state === 'ended') {
                operations.push('erase authority');
                expect(params).toContain(issue.userId);
                expect(change).not.toHaveProperty('binding_expires_at');
                expect(change).toMatchObject({
                  user_id: null,
                  credential_hash: null,
                  family: null,
                  reservation_hash: null,
                  reservation_expires_at: null,
                  reservation_action: null,
                  reservation_rotated: false,
                  last_end_hash: 'account-deleted',
                });
                stored = {
                  ...stored,
                  ...change,
                  expires_at: stored.binding_expires_at,
                  generation: '00000000-0000-4000-8000-000000000003',
                };
                return [{ binding: stored.binding_hash }];
              }
              operations.push('publish authority');
              expect(params).toEqual(
                expect.arrayContaining([expected.binding_hash, expected.generation, 'issue'])
              );
              stored = { ...stored, ...change };
              return [{ generation: stored.generation }];
            },
          }),
        }),
      }),
      delete: (table: unknown) => ({
        where: async (predicate: SQL) => {
          expect(table).toBe(web_browser_continuations);
          expect(dialect.sqlToQuery(predicate).params).toEqual(
            expect.arrayContaining([issue.userId, stored.binding_hash])
          );
          operations.push('erase facts');
          factsRemain = false;
        },
      }),
    };
    let prior = Promise.resolve();
    jest.spyOn(db, 'transaction').mockImplementation(((
      work: (connection: typeof tx) => Promise<unknown>
    ) => {
      const queued = prior.then(() => work(tx));
      prior = queued.then(() => undefined);
      return queued;
    }) as never);
    const anonymize = () =>
      db.transaction(async connection => {
        operations.push('deletion user lock');
        blockedReason = createSoftDeletedBlockedReason();
        if (order === 'deletion first') {
          ownerHasLock.resolve();
          await ownerCanCommit.promise;
        }
        await deleteUserBrowserAuthorities(connection, issue.userId);
      });
    const publishPending = () =>
      publishBrowserAuthority(
        expected,
        'operation',
        issue,
        true,
        `${binding}; ${responsePair(current.result)}`
      );

    if (order === 'deletion in progress') {
      blockedReason = createDeletionInProgressBlockedReason();
      await expect(publishPending()).resolves.toBeNull();
      expect(operations).toEqual(['publication user lock']);
      return;
    }

    const first = order === 'publication first' ? publishPending() : anonymize();
    await ownerHasLock.promise;
    const second = order === 'publication first' ? anonymize() : publishPending();
    ownerCanCommit.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    if (order === 'publication first') {
      expect(firstResult).toEqual(
        expect.arrayContaining([expect.stringContaining(`kilo-web-authority-${NEW_GENERATION}=`)])
      );
      expect(operations).toEqual([
        'publication user lock',
        'publish authority',
        'deletion user lock',
        'erase authority',
        'erase facts',
      ]);
    } else {
      expect(secondResult).toBeNull();
      expect(operations).toEqual([
        'deletion user lock',
        'erase authority',
        'erase facts',
        'publication user lock',
      ]);
    }
    expect(stored.state).toBe('ended');
    expect(stored.user_id).toBeNull();
    expect(stored.binding_expires_at).toBe(expected.binding_expires_at);
    expect(factsRemain).toBe(false);
    mockLimit.mockResolvedValueOnce([stored]);
    expect(
      await readBrowserAuthority(`${binding}; ${responsePair(current.result)}; ${LEGACY}`, true)
    ).toEqual({ kind: 'ended', authority: stored });
    const oldHeader = `${binding}; ${responsePair(current.result)}; ${LEGACY}`;
    expect(deletedBrowserCookies({ kind: 'ended', authority: stored }, oldHeader, true)).toEqual([
      `__Host-kilo-web-authority-${OLD_GENERATION}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    ]);
  }
);

test('proof loss rolls back the authority-first claim transaction', async () => {
  const { row } = await bootstrap();
  const operations: string[] = [];
  let held = false;
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          for: async () => {
            operations.push('lock authority');
            held = true;
            return [{ generation: row.generation }];
          },
        }),
      }),
    }),
    delete: (table: unknown) => ({
      where: () => ({
        returning: async () => {
          expect(table).toBe(web_browser_continuations);
          expect(held).toBe(true);
          operations.push('proof missing');
          return [];
        },
      }),
    }),
  };
  jest.spyOn(db, 'transaction').mockImplementation((async (
    work: (connection: typeof tx) => Promise<unknown>
  ) => {
    try {
      return await work(tx);
    } catch (error) {
      held = false;
      operations.push('rollback');
      throw error;
    }
  }) as never);
  await expect(
    consumeBrowserContinuation('stale-receipt', row, 'legacy_sign_in', 'issue')
  ).resolves.toBeUndefined();
  expect(operations).toEqual(['lock authority', 'proof missing', 'rollback']);
  expect(held).toBe(false);
});

test.each([null, 'subject-bound-operation'])(
  'settles a claimed continuation as %s inside the claim transaction',
  async claimedOperation => {
    const { row } = await bootstrap();
    const continuation = {
      binding_hash: row.binding_hash,
      generation: row.generation,
      kind: 'uts_start',
      expires_at: new Date(now + 600_000).toISOString(),
    } as BrowserContinuation;
    const events: string[] = [];
    const mockCommitClaim = jest.fn<(update: Partial<BrowserAuthority>) => void>();
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => {
              events.push('lock');
              return [{ generation: row.generation }];
            },
          }),
        }),
      }),
      update: () => ({
        set: (update: Partial<BrowserAuthority>) => ({
          where: () => {
            events.push('bind');
            mockCommitClaim(update);
            return { returning: async () => [{ generation: row.generation }] };
          },
        }),
      }),
      delete: () => ({
        where: () => ({
          returning: async () => {
            events.push('consume');
            return [continuation];
          },
        }),
      }),
    };
    jest.spyOn(db, 'transaction').mockImplementation((async (
      work: (connection: typeof tx) => Promise<unknown>
    ) => {
      try {
        const result = await work(tx);
        events.push('commit');
        return result;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
    }) as never);

    const result = await consumeBrowserContinuation('state', row, 'uts_start', 'issue', {
      onClaim: proof => {
        expect(proof).toBe(continuation);
        return claimedOperation;
      },
    });
    if (claimedOperation === null) {
      expect(result).toBeUndefined();
      expect(events).toEqual(['lock', 'consume', 'rollback']);
      expect(mockCommitClaim).not.toHaveBeenCalled();
    } else {
      expect(result).toBe(continuation);
      expect(events).toEqual(['lock', 'consume', 'bind', 'commit']);
      expect(mockCommitClaim).toHaveBeenCalledWith({
        reservation_hash: createHash('sha256').update(claimedOperation).digest('hex'),
        reservation_action: 'issue',
        reservation_rotated: false,
        reservation_expires_at: continuation.expires_at,
      });
    }
  }
);

test.each(['recovery first', 'recovery last'] as const)(
  '%s: recovery clears exactly observed predecessors and preserves a newer publication',
  async order => {
    const { result, row } = await bootstrap();
    const jar: Jar = new Map([[LEGACY.split('=')[0], { pair: LEGACY, expiresAt: Infinity }]]);
    apply(jar, result);
    const original = await publish(row, OLD_GENERATION, cookieHeader(jar));
    apply(jar, original.result);
    const lateName = '__Host-kilo-web-authority-00000000-0000-4000-8000-000000000003';
    jar.set(lateName, { pair: `${lateName}=observed-old`, expiresAt: Infinity });
    const expired = { ...original.row, expires_at: new Date(now).toISOString() };
    const selected = { kind: 'recoverable', authority: expired, retirement: 'expired' } as const;
    const retired: BrowserAuthority = {
      ...expired,
      state: 'ended',
      generation: '00000000-0000-4000-8000-000000000004',
      credential_hash: null,
      family: null,
      user_id: null,
    };
    const oldHeader = cookieHeader(jar);
    mockUpdate.mockClear();
    expect(
      await recoverBrowserAuthority(
        selected,
        `${oldHeader}; ${responsePair(original.result)}`,
        true
      )
    ).toBeUndefined();
    expect(mockUpdate).not.toHaveBeenCalled();
    mockReturning.mockResolvedValueOnce([retired]);
    const recovered = await recoverBrowserAuthority(selected, oldHeader, true);
    if (!recovered) throw new Error('Expected the original-generation CAS to win');
    expect(recovered.setCookies.map(header => header.split('=')[0])).toEqual([
      `__Host-kilo-web-authority-${OLD_GENERATION}`,
      lateName,
    ]);
    const cleanup = response(recovered.setCookies);
    const afterRecovery = new Map(jar);
    apply(afterRecovery, cleanup);
    const latest = await publish(recovered.authority, NEW_GENERATION, cookieHeader(afterRecovery));
    for (const reply of order === 'recovery first'
      ? [cleanup, latest.result]
      : [latest.result, cleanup]) {
      apply(jar, reply);
    }
    expect(cookieHeader(jar)).toContain(LEGACY);
    expect(cookieHeader(jar)).not.toContain(lateName);
    expect(cookieHeader(jar)).not.toContain(responsePair(original.result));
    mockLimit.mockResolvedValueOnce([latest.row]);
    expect(await readBrowserAuthority(cookieHeader(jar), true)).toEqual({
      kind: 'current',
      authority: latest.row,
      credential: latest.credential,
    });
  }
);

test.each(['store', 'replace'] as const)(
  '%s requires a matched live subject but permits absent optional CAPTCHA',
  async action => {
    const { row } = await bootstrap();
    const userId = 'oauth/google/fixture';
    const captcha = 'c35250a3-523c-4aac-a4dc-9d952824bc83';
    const dialect = new PgDialect();
    const operations: string[] = [];
    let users: { id: string; blockedReason: string | null }[] = [];
    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: (predicate: SQL) => ({
            orderBy: () => ({
              for: async (mode: string) => {
                expect(table).toBe(kilocode_users);
                expect(mode).toBe('share');
                expect(dialect.sqlToQuery(predicate).params).toContain(captcha);
                operations.push('user');
                return users;
              },
            }),
            for: async (mode: string) => {
              expect(table).toBe(web_browser_authorities);
              expect(mode).toBe('no key update');
              expect(dialect.sqlToQuery(predicate).params).toEqual(
                expect.arrayContaining([row.binding_hash, row.generation])
              );
              operations.push('authority');
              return [row];
            },
          }),
        }),
      }),
      insert: (table: unknown) => ({
        values: async () => {
          expect(table).toBe(web_browser_continuations);
          operations.push('write');
        },
      }),
      update: (table: unknown) => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              expect(table).toBe(web_browser_continuations);
              operations.push('write');
              return [{ hash: 'synthetic' }];
            },
          }),
        }),
      }),
    };
    jest
      .spyOn(db, 'transaction')
      .mockImplementation((async (work: (connection: typeof tx) => Promise<unknown>) =>
        work(tx)) as never);
    const submit = (subject: string | null) =>
      action === 'store'
        ? storeBrowserContinuation('proof', row, {
            kind: 'legacy_sign_in',
            user_id: subject,
            captcha_guid: captcha,
          })
            .then(() => true)
            .catch(() => false)
        : replaceOAuthStartWithVerification('state', 'proof', row, {}, captcha, subject);

    for (const observed of [
      [],
      [{ id: captcha, blockedReason: null }],
      [{ id: userId, blockedReason: createDeletionInProgressBlockedReason() }],
      [{ id: userId, blockedReason: createSoftDeletedBlockedReason() }],
    ]) {
      users = observed;
      operations.length = 0;
      expect(await submit(userId)).toBe(false);
      expect(operations).toEqual(['user']);
    }
    users = [{ id: userId, blockedReason: null }];
    operations.length = 0;
    expect(await submit(userId)).toBe(true);
    expect(operations).toEqual(['user', 'authority', 'write']);
    users = [];
    operations.length = 0;
    expect(await submit(null)).toBe(true);
    expect(operations).toEqual(['user', 'authority', 'write']);
  }
);

test('a successor publication consumes the deletion sentinel instead of carrying it into a later end', async () => {
  const { result, row } = await bootstrap();
  const retired = { ...row, state: 'ended', last_end_hash: 'account-deleted' } as const;
  const latest = await publish(retired, NEW_GENERATION, responsePair(result));
  expect(latest.row.last_end_hash).toBeNull();
  const ordinaryEnd = { ...retired, last_end_hash: latest.row.last_end_hash };
  expect(
    deletedBrowserCookies({ kind: 'ended', authority: ordinaryEnd }, responsePair(result), true)
  ).toBeNull();
});

test('a rollback restores the exact claimed continuation without overwriting a live claim', async () => {
  const { row } = await bootstrap();
  const continuation = {
    proof_hash: 'synthetic-proof-hash',
    binding_hash: row.binding_hash,
    generation: row.generation,
    kind: 'uts_start' as const,
    user_id: null,
    captcha_guid: null,
    facts: null,
    expires_at: new Date(now + 600_000).toISOString(),
  };
  const onConflictDoNothing = jest.fn(async () => undefined);
  const values = jest.fn((_row: BrowserContinuation) => ({ onConflictDoNothing }));
  jest.mocked(db.insert).mockImplementation((() => ({ values })) as never);

  await restoreBrowserContinuation(continuation);

  expect(db.insert).toHaveBeenCalledWith(web_browser_continuations);
  expect(values).toHaveBeenCalledWith(continuation);
  expect(onConflictDoNothing).toHaveBeenCalledTimes(1);
});

test('a sign-in reclaims an expired end-all that never rotated, but never a rotated one', async () => {
  // Claimability is decided by the database predicate, so this runs on the primary.
  jest.restoreAllMocks();
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  const row = (rotated: boolean): typeof web_browser_authorities.$inferInsert => ({
    binding_hash: `reclaim-${randomUUID()}`,
    generation: randomUUID(),
    state: 'live',
    family: 'uts',
    credential_hash: 'synthetic-credential-hash',
    user_id: `synthetic-user-${randomUUID()}`,
    expires_at: at(DAY),
    binding_expires_at: at(DAY),
    reservation_hash: 'synthetic-abandoned-end-all',
    reservation_action: 'end_all',
    reservation_rotated: rotated,
    reservation_expires_at: at(-DAY),
  });
  const unrotated = row(false);
  const rotated = row(true);
  const hashes = [unrotated.binding_hash, rotated.binding_hash];
  await db.insert(web_browser_authorities).values([unrotated, rotated]);
  try {
    const claim = async (inserted: typeof unrotated) => {
      const [authority] = await db
        .select()
        .from(web_browser_authorities)
        .where(inArray(web_browser_authorities.binding_hash, [inserted.binding_hash]));
      const state = `synthetic-state-${randomUUID()}`;
      await storeBrowserContinuation(state, authority, { kind: 'uts_start' });
      const claimed = await consumeBrowserContinuation(
        state,
        authority,
        'uts_start',
        'issue',
        'synthetic-operation'
      );
      const [after] = await db
        .select()
        .from(web_browser_authorities)
        .where(inArray(web_browser_authorities.binding_hash, [inserted.binding_hash]));
      return { claimed, after };
    };

    const healed = await claim(unrotated);
    expect(healed.claimed).toBeDefined();
    expect(healed.after).toMatchObject({ reservation_action: 'issue', reservation_rotated: false });
    expect(healed.after.reservation_hash).not.toBe('synthetic-abandoned-end-all');

    const kept = await claim(rotated);
    expect(kept.claimed).toBeUndefined();
    expect(kept.after).toMatchObject({
      reservation_hash: 'synthetic-abandoned-end-all',
      reservation_action: 'end_all',
      reservation_rotated: true,
    });
  } finally {
    await db
      .delete(web_browser_continuations)
      .where(inArray(web_browser_continuations.binding_hash, hashes));
    await db
      .delete(web_browser_authorities)
      .where(inArray(web_browser_authorities.binding_hash, hashes));
  }
});

test('deletion compares captcha_guid as a typed UUID only for UUID user IDs', async () => {
  const user = randomUUID();
  const capture = async (userId: string) => {
    let predicate: SQL | undefined;
    const connection = {
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [],
          }),
        }),
      }),
      delete: () => ({
        where: async (where: SQL) => {
          predicate = where;
        },
      }),
    };
    await deleteUserBrowserAuthorities(connection as never, userId);
    if (predicate === undefined) throw new Error('Expected a continuation delete predicate');
    return new PgDialect().sqlToQuery(predicate);
  };

  const uuidQuery = await capture(user);
  expect(uuidQuery.sql).not.toContain('::text');
  expect(uuidQuery.sql).toMatch(/"captcha_guid" = \$\d+/);
  expect(uuidQuery.params).toEqual([user, user]);

  const other = 'oauth/google/fixture';
  const otherQuery = await capture(other);
  expect(otherQuery.sql).not.toContain('captcha_guid');
  expect(otherQuery.params).toEqual([other]);
});

function legacyBindingTransaction(events: string[]) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          for: async () => {
            events.push('lock');
            return [{ blocked_at: null, blocked_reason: null, web_session_pepper: null }];
          },
        }),
        innerJoin: () => ({
          where: () => ({
            for: async () => {
              events.push('lookup');
              return [];
            },
          }),
        }),
      }),
    }),
    insert: () => ({
      values: async () => {
        events.push('insert');
      },
    }),
  };
}

test.each(['createLegacyBrowserBinding', 'registerOpenAiConnectIntent'] as const)(
  '%s reads the NextAuth secret before opening the binding transaction',
  async operation => {
    const events: string[] = [];
    const prior = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async () => {
      events.push('secret');
      return 'synthetic-nextauth-secret';
    });
    const tx = legacyBindingTransaction(events);
    jest.spyOn(db, 'transaction').mockImplementation((async (
      work: (connection: typeof tx) => Promise<unknown>
    ) => {
      events.push('transaction');
      return work(tx);
    }) as never);
    try {
      const userId = randomUUID();
      const session = { userId, webSessionId: randomUUID(), webSessionPepper: null };
      if (operation === 'createLegacyBrowserBinding') {
        await createLegacyBrowserBinding(true, session);
      } else {
        await registerOpenAiConnectIntent({
          intentId: randomUUID(),
          userId,
          cookieHeader: null,
          secure: true,
          lifetimeSeconds: 900,
          unboundSession: { ...session, family: 'nextauth' },
        });
      }
    } finally {
      globalThis.__kilocodeServerSecretRead = prior;
    }
    expect(events[0]).toBe('secret');
    expect(events[1]).toBe('transaction');
  }
);

test('registerOpenAiConnectIntent skips the NextAuth secret for non-legacy unbound sessions', async () => {
  const events: string[] = [];
  const prior = globalThis.__kilocodeServerSecretRead;
  installServerSecretRead(async () => {
    events.push('secret');
    return 'synthetic-nextauth-secret';
  });
  const tx = legacyBindingTransaction(events);
  jest.spyOn(db, 'transaction').mockImplementation((async (
    work: (connection: typeof tx) => Promise<unknown>
  ) => {
    events.push('transaction');
    return work(tx);
  }) as never);
  try {
    const userId = randomUUID();
    const result = await registerOpenAiConnectIntent({
      intentId: randomUUID(),
      userId,
      cookieHeader: null,
      secure: true,
      lifetimeSeconds: 900,
      unboundSession: {
        userId,
        webSessionId: randomUUID(),
        webSessionPepper: null,
        family: 'uts',
      },
    });
    expect(result).not.toBeNull();
  } finally {
    globalThis.__kilocodeServerSecretRead = prior;
  }
  expect(events).not.toContain('secret');
  expect(events).toContain('transaction');
});
