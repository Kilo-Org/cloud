import { UTS_REFRESH_TOKEN_PREFIX } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFakeIndexedDB } from './uts-fake-indexeddb.test-support';
import type { FakeIndexedDBInstallation } from './uts-fake-indexeddb.test-support';
import {
  listOrgSessions,
  listRetiringOrgSessions,
  onOrgSessionChange,
  orgRecordKey,
  readOrgSession,
  retiringRecordKey,
  writeOrgSession,
} from './uts-org-session-store';
import type { OrgSessionChange, OrgSessionRecord } from './uts-org-session-store';

const refreshToken = `${UTS_REFRESH_TOKEN_PREFIX}${'A'.repeat(65)}`;

async function makeKeys(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
}

function activeRecord(
  keys: CryptoKeyPair,
  subject: string,
  organizationId: string
): Extract<OrgSessionRecord, { kind: 'active' }> {
  return {
    account: { grantId: crypto.randomUUID(), subject },
    keys,
    kind: 'active',
    organizationId,
    refreshToken,
  };
}

describe('organization session store', () => {
  let indexedDB: FakeIndexedDBInstallation;

  beforeEach(() => {
    indexedDB = installFakeIndexedDB();
  });

  afterEach(() => {
    indexedDB.restore();
  });

  it('notifies listeners only when the live grant is cleared', async () => {
    const identity = {
      accountId: 'synthetic-account',
      organizationId: crypto.randomUUID(),
    };
    const changes: OrgSessionChange[] = [];
    const unsubscribe = onOrgSessionChange('development', change => {
      changes.push(change);
    });
    try {
      const keys = await makeKeys();
      await writeOrgSession(
        'development',
        identity,
        activeRecord(keys, identity.accountId, identity.organizationId)
      );
      expect(changes).toEqual([]);
      const stored = await readOrgSession(
        'development',
        identity.accountId,
        identity.organizationId
      );
      expect(stored?.kind).toBe('active');
      expect(stored?.kind === 'active' ? stored.keys.publicKey : undefined).toBe(keys.publicKey);

      await writeOrgSession('development', identity);
      expect(changes).toEqual([identity]);
      expect(
        await readOrgSession('development', identity.accountId, identity.organizationId)
      ).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('normalizes unreadable active keys and scans only matching records', async () => {
    const accountId = 'synthetic-account';
    const organizationId = crypto.randomUUID();
    const otherOrganizationId = crypto.randomUUID();
    const keys = await makeKeys();
    const invalidActive = {
      ...activeRecord(keys, accountId, organizationId),
      keys: { privateKey: 'unreadable', publicKey: 'unreadable' },
    };
    const revoking = {
      accountId,
      grantId: crypto.randomUUID(),
      kind: 'revoking' as const,
      organizationId,
      refreshToken,
    };
    const otherRevoking = {
      accountId,
      grantId: crypto.randomUUID(),
      kind: 'revoking' as const,
      organizationId: otherOrganizationId,
      refreshToken,
    };
    const validActive = activeRecord(keys, accountId, otherOrganizationId);
    indexedDB.seed(
      'kilo-uts-org-development',
      'sessions',
      orgRecordKey(accountId, organizationId),
      invalidActive
    );
    indexedDB.seed(
      'kilo-uts-org-development',
      'sessions',
      retiringRecordKey({ accountId, organizationId }, revoking.grantId),
      revoking
    );
    indexedDB.seed(
      'kilo-uts-org-development',
      'sessions',
      retiringRecordKey({ accountId, organizationId: otherOrganizationId }, otherRevoking.grantId),
      otherRevoking
    );
    indexedDB.seed(
      'kilo-uts-org-development',
      'sessions',
      orgRecordKey(accountId, otherOrganizationId),
      validActive
    );
    indexedDB.seed('kilo-uts-org-development', 'sessions', 'corrupt', { kind: 'broken' });

    const live = await readOrgSession('development', accountId, organizationId);
    expect(live).toEqual({
      accountId,
      grantId: invalidActive.account.grantId,
      kind: 'revoking',
      organizationId,
      refreshToken,
    });

    const retiring = await listRetiringOrgSessions('development', { accountId, organizationId });
    expect(retiring).toEqual([
      {
        key: retiringRecordKey({ accountId, organizationId }, revoking.grantId),
        record: revoking,
      },
    ]);

    const all = await listOrgSessions('development', accountId);
    expect(
      all.map(entry => ({
        kind: entry.record.kind,
        key: entry.key,
        organizationId: entry.record.organizationId,
      }))
    ).toEqual(
      expect.arrayContaining([
        {
          kind: 'revoking',
          key: orgRecordKey(accountId, organizationId),
          organizationId,
        },
        {
          kind: 'revoking',
          key: retiringRecordKey({ accountId, organizationId }, revoking.grantId),
          organizationId,
        },
        {
          kind: 'active',
          key: orgRecordKey(accountId, otherOrganizationId),
          organizationId: otherOrganizationId,
        },
        {
          kind: 'revoking',
          key: retiringRecordKey(
            { accountId, organizationId: otherOrganizationId },
            otherRevoking.grantId
          ),
          organizationId: otherOrganizationId,
        },
      ])
    );
    expect(all).toHaveLength(4);
  });

  it('aborts a write when the signal is already aborted', async () => {
    const identity = { accountId: 'synthetic-account', organizationId: crypto.randomUUID() };
    const keys = await makeKeys();
    const record = activeRecord(keys, identity.accountId, identity.organizationId);
    await writeOrgSession('development', identity, record);
    const controller = new AbortController();
    controller.abort();
    await expect(
      writeOrgSession('development', identity, undefined, controller.signal)
    ).rejects.toThrow();
    expect(
      await readOrgSession('development', identity.accountId, identity.organizationId)
    ).toEqual(record);
  });
});
