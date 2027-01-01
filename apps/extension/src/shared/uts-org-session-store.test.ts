/* eslint-disable max-classes-per-file, max-lines, vitest/no-hooks -- fake IndexedDB classes model the browser API and each test needs a fresh database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeIndexedDB } from './uts-fake-indexeddb';
import type { OrgSessionRecord } from './uts-org-session-store';
import {
  listOrgSessions,
  listRetiringOrgSessions,
  moveOrgSessionToRetiring,
  onOrgSessionChange,
  orgSessionChanges,
  readOrgSession,
  utsOrgSessionStore,
  writeOrgSession,
  writeRetiringOrgSession,
} from './uts-org-session-store';

const refreshToken = `kilo_rt_${'A'.repeat(65)}`;
const accountId = 'account-1';
const organizationId = '22222222-2222-4222-8222-222222222222';
const identity = { accountId, organizationId };
const revoking = {
  accountId,
  grantId: '33333333-3333-4333-8333-333333333333',
  kind: 'revoking' as const,
  organizationId,
  refreshToken,
};

describe('environment-separated organization storage', () => {
  let fake = new FakeIndexedDB();
  beforeEach(() => {
    fake = new FakeIndexedDB();
    vi.stubGlobal('indexedDB', fake);
  });
  afterEach(() => {
    for (const db of fake.created) {
      if (!db.closed) {
        db.dispatchEvent(new Event('versionchange'));
      }
    }
    vi.unstubAllGlobals();
  });

  it('names a distinct database and channel per environment', () => {
    expect(utsOrgSessionStore('development')).toBe('kilo-uts-org-development');
    expect(utsOrgSessionStore('production')).toBe('kilo-uts-org-production');
    expect(orgSessionChanges('development').name).not.toBe(orgSessionChanges('production').name);
    expect(orgSessionChanges('production').name).toBe(utsOrgSessionStore('production'));
  });

  it('reuses one open connection across reads, writes and listings', async () => {
    await writeOrgSession('development', identity, revoking);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toMatchObject({
      kind: 'revoking',
    });
    await writeRetiringOrgSession('development', identity, revoking);
    await expect(listRetiringOrgSessions('development', identity)).resolves.toHaveLength(2);
    await expect(listOrgSessions('development', accountId)).resolves.toHaveLength(2);
    await moveOrgSessionToRetiring('development', identity, revoking);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(fake).toMatchObject({
      created: [{ closed: false }],
      openCalls: ['kilo-uts-org-development'],
    });
  });

  it('deduplicates concurrent open requests', async () => {
    await Promise.all([
      readOrgSession('development', accountId, organizationId),
      listOrgSessions('development', accountId),
      listRetiringOrgSessions('development', identity),
    ]);
    expect(fake.openCalls).toStrictEqual(['kilo-uts-org-development']);
    expect(fake.created).toHaveLength(1);
  });

  it('keeps a distinct database connection per environment', async () => {
    await writeOrgSession('development', identity, revoking);
    await writeOrgSession('production', identity, revoking);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toMatchObject({
      kind: 'revoking',
    });
    await expect(readOrgSession('production', accountId, organizationId)).resolves.toMatchObject({
      kind: 'revoking',
    });
    expect(fake.openCalls).toStrictEqual(['kilo-uts-org-development', 'kilo-uts-org-production']);
    expect(fake.created).toHaveLength(2);
  });

  it('presents an active record with unreadable keys as revoking', async () => {
    const malformed = {
      account: { grantId: '11111111-1111-4111-8111-111111111111', subject: accountId },
      keys: undefined,
      kind: 'active' as const,
      organizationId,
      refreshToken,
    };
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test stores an active record whose keys cannot be parsed
    await writeOrgSession('development', identity, malformed as unknown as OrgSessionRecord);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toMatchObject({
      accountId,
      kind: 'revoking',
      organizationId,
    });
  });

  it('evicts a failed open so the next operation retries', async () => {
    fake.failNextOpen = 1;
    await expect(readOrgSession('development', accountId, organizationId)).rejects.toThrow(
      'open failed'
    );
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('evicts a synchronous open throw so the next operation retries', async () => {
    fake.throwNextOpen = true;
    await expect(readOrgSession('development', accountId, organizationId)).rejects.toThrow(
      'open threw'
    );
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('closes and evicts the connection on versionchange', async () => {
    await readOrgSession('development', accountId, organizationId);
    const db = fake.created[0]!;
    db.dispatchEvent(new Event('versionchange'));
    expect(db.closed).toBe(true);
    await readOrgSession('development', accountId, organizationId);
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts the connection on close so the next operation reopens', async () => {
    await readOrgSession('development', accountId, organizationId);
    fake.created[0]!.dispatchEvent(new Event('close'));
    await readOrgSession('development', accountId, organizationId);
    expect(fake.openCalls).toHaveLength(2);
  });

  it('retries once on a stale transaction handle', async () => {
    await readOrgSession('development', accountId, organizationId);
    const stale = fake.created[0]!;
    stale.failNextTransaction = true;
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(stale.closed).toBe(true);
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('aborts an in-flight write when its signal aborts', async () => {
    await writeOrgSession('development', identity, revoking);
    const controller = new AbortController();
    const pending = writeOrgSession('development', identity, undefined, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('notifies listeners for active, revoking and cleared live-slot writes', async () => {
    const active = {
      account: {
        grantId: '11111111-1111-4111-8111-111111111111',
        subject: accountId,
      },
      keys: {},
      kind: 'active' as const,
      organizationId,
      refreshToken,
    };
    const changes: unknown[] = [];
    const off = onOrgSessionChange('development', change => changes.push(change));
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test writes a raw active record without real crypto keys
    const activeRecord = active as unknown as OrgSessionRecord;
    await writeOrgSession('development', identity, activeRecord);
    await writeOrgSession('development', identity, revoking);
    await writeOrgSession('development', identity);
    off();
    expect(changes).toStrictEqual([identity, identity, identity]);
  });

  it('broadcasts live-slot writes to other store subscribers', async () => {
    const active = {
      account: {
        grantId: '11111111-1111-4111-8111-111111111111',
        subject: accountId,
      },
      keys: {},
      kind: 'active' as const,
      organizationId,
      refreshToken,
    };
    const receiver = new BroadcastChannel(utsOrgSessionStore('development'));
    const received = Promise.withResolvers<unknown>();
    receiver.addEventListener('message', event => {
      received.resolve(event.data);
    });
    try {
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test writes a raw active record without real crypto keys
      await writeOrgSession('development', identity, active as unknown as OrgSessionRecord);
      await expect(received.promise).resolves.toStrictEqual(identity);
    } finally {
      receiver.close();
    }
  });

  it('does not notify when a live-slot write is aborted', async () => {
    const listener = vi.fn();
    const off = onOrgSessionChange('development', listener);
    const controller = new AbortController();
    const pending = writeOrgSession('development', identity, revoking, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    off();
    expect(listener).not.toHaveBeenCalled();
  });
});
