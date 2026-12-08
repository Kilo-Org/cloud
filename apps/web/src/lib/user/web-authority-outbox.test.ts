import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organization_sso_domains,
  organizations,
  uts_account_import_outbox,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  insertTestUser as seedUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  advanceUserAuthorityVersion,
  captureDeletedUserAuthority,
  credentialRemovalAuthorityEvent,
  primaryEmailAuthorityEvent,
  enqueueSsoAuthority,
  enqueueUserAuthority,
  lockWebAuthoritySenderFence,
  UnfencedWebAuthorityWriterError,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { ssoAuthorityIntentSchema } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { markOrganizationAsDeleted } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { reconcileWebOrganizationMemberships } from '@kilocode/web-shared/lib/uts-bff/web-membership-reconciliation';
import {
  acquireUtsImportDrain,
  claimUtsImportBatch,
  releaseUtsImportDrain,
  settleUtsImport,
} from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { blockUser } from './block';

const lookupSso = async () => null;
const flag = process.env.UTS_WEB_AUTHORITY_OUTBOX;
const scrub = process.env.UTS_WEB_AUTHORITY_SCRUB;
const copy = process.env.UTS_WEB_ACCOUNT_COPY;
const browserSessions = process.env.UTS_BROWSER_SESSIONS;
const actor = 'system:proof';
const fixtureIds: string[] = [];
const repairTransport = { issuer: 'http://127.0.0.1:8800', mint: async () => 'synthetic' };
const legacyAuthority = () => (process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on');
const reconcile = (userId: string, ...orgIds: string[]) =>
  reconcileWebOrganizationMemberships(userId, orgIds, {
    transport: repairTransport,
    signal: AbortSignal.timeout(5_000),
  });
const queuedFor = (subject: string) =>
  db.select().from(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, subject));

async function insertTestUser() {
  const user = await seedUser();
  fixtureIds.push(user.id);
  return user;
}

describe('sso authority intent shape', () => {
  const base = { actor, released: false };

  it('normalizes the legacy single-domain intent', () => {
    expect(ssoAuthorityIntentSchema.parse({ ...base, domain: 'legacy.example' })).toEqual({
      ...base,
      domains: ['legacy.example'],
    });
    expect(ssoAuthorityIntentSchema.parse({ ...base, domain: null })).toEqual({
      ...base,
      domains: [],
    });
  });

  it('keeps the domain-set intent', () => {
    expect(
      ssoAuthorityIntentSchema.parse({ ...base, domains: ['a.example', 'b.example'] })
    ).toEqual({ ...base, domains: ['a.example', 'b.example'] });
  });
});

beforeEach(() => {
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  process.env.UTS_WEB_ACCOUNT_COPY = 'off';
  process.env.UTS_BROWSER_SESSIONS = 'off';
});

afterEach(async () => {
  if (flag === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  else process.env.UTS_WEB_AUTHORITY_OUTBOX = flag;
  if (scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
  else process.env.UTS_WEB_AUTHORITY_SCRUB = scrub;
  if (copy === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
  else process.env.UTS_WEB_ACCOUNT_COPY = copy;
  if (browserSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = browserSessions;
  const ids = fixtureIds.splice(0);
  if (ids.length === 0) return;
  await db.delete(uts_account_import_outbox).where(inArray(uts_account_import_outbox.user_id, ids));
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
});

describe('Web lifecycle authority outbox', () => {
  it('repairs one historical direct membership once, even when discovery overlaps', async () => {
    legacyAuthority();
    const user = await insertTestUser();
    const org = await createTestOrganization('Historical membership', user.id, 0);
    const unrelated = await createTestOrganization('Unrequested membership', user.id, 0);
    const operations: unknown[] = [];
    const projections = Promise.withResolvers<void>();
    let initialReads = 0;
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (new URL(String(url)).pathname.endsWith('/membership-projection')) {
        expect(body).toEqual({ subject: user.id, organization_ids: [org.id] });
        if (operations.length === 0) {
          if (++initialReads === 2) projections.resolve();
          await projections.promise;
          return Response.json({ outcome: 'active', memberships: [] });
        }
        return Response.json({
          outcome: 'active',
          memberships: [
            { organization_id: org.id, role: 'owner', status: 'active', source_version: 3 },
          ],
        });
      }
      operations.push(body);
      return Response.json({ outcome: 'applied', operation_id: body.operation_id });
    });
    try {
      await Promise.all([reconcile(user.id, org.id), reconcile(user.id, org.id)]);
      await expect(reconcile(user.id, org.id)).resolves.toEqual({ pendingOrganizationIds: [] });
      expect(operations).toEqual([
        expect.objectContaining({
          subject: user.id,
          app_organization_id: org.id,
          role: 'owner',
          repair: { kind: 'missing' },
        }),
      ]);
      expect(operations).not.toContainEqual(
        expect.objectContaining({ app_organization_id: unrelated.id })
      );
      expect(await queuedFor(user.id)).toEqual([]);
    } finally {
      fetch.mockRestore();
    }
  });

  it('imports a missing target account before dispatching its versioned membership', async () => {
    process.env.UTS_WEB_ACCOUNT_COPY = 'on';
    const user = await insertTestUserAndGoogleAuth({
      google_user_email: `${randomUUID()}@gmail.com`,
    });
    fixtureIds.push(user.id);
    const org = await createTestOrganization('Mirror-gated repair', user.id, 0);
    const other = await insertTestUser();
    await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, other.id));
    const marker = (subject: string) =>
      db.query.uts_account_import_outbox.findFirst({
        where: eq(uts_account_import_outbox.user_id, subject),
      });
    const sequence: string[] = [];
    let imported = false;
    let version = 0;
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      sequence.push(path);
      const body = JSON.parse(String(init?.body));
      if (path === '/internal/authority/membership-projection') {
        if (!imported) return Response.json({ outcome: 'absent' });
        return Response.json({
          outcome: 'active',
          memberships:
            version === 0
              ? []
              : [
                  {
                    organization_id: org.id,
                    role: 'owner',
                    status: 'active',
                    source_version: version,
                  },
                ],
        });
      }
      if (path === '/internal/accounts/import') {
        expect(body).toMatchObject({ mode: 'web_mirror', app_user_id: user.id });
        await expect(marker(user.id)).resolves.toMatchObject({
          status: 'pending',
          source_version: body.source_version,
        });
        imported = true;
        return Response.json({
          outcome: 'imported',
          account_id: user.id,
          source_version: body.source_version,
        });
      }
      expect(path).toBe('/internal/authority/membership');
      version = body.source_version;
      await expect(marker(user.id)).resolves.toMatchObject({
        status: 'completed',
        source_version: version,
      });
      return Response.json({ outcome: 'applied', operation_id: body.operation_id });
    });
    try {
      await expect(reconcile(user.id, org.id)).resolves.toEqual({ pendingOrganizationIds: [] });
      expect(sequence).toEqual([
        '/internal/authority/membership-projection',
        '/internal/accounts/import',
        '/internal/authority/membership',
        '/internal/authority/membership-projection',
      ]);
      await expect(marker(other.id)).resolves.toMatchObject({ status: 'pending', attempts: 0 });
      expect(await queuedFor(user.id)).toEqual([]);
    } finally {
      fetch.mockRestore();
    }
  });

  it.each([
    ['absent', 'off'],
    ['inactive', 'on'],
  ])('reports the %s UTS account as pending with account copy %s', async (outcome, copyMode) => {
    legacyAuthority();
    process.env.UTS_WEB_ACCOUNT_COPY = copyMode;
    const user = await insertTestUser();
    const org = await createTestOrganization('Account not ready', user.id, 0);
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ outcome }));
    try {
      await expect(reconcile(user.id, org.id)).resolves.toEqual({
        pendingOrganizationIds: [org.id],
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await queuedFor(user.id)).toEqual([]);
      await expect(
        db.query.uts_account_import_outbox.findFirst({
          where: eq(uts_account_import_outbox.user_id, user.id),
        })
      ).resolves.toBeUndefined();
    } finally {
      fetch.mockRestore();
    }
  });

  /** Copy mode with a drain that covers every subject, as production runs it. */
  function copyMode(overrides: Record<string, string> = {}) {
    return jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'development',
      UTS_WEB_ACCOUNT_COPY: 'on',
      UTS_BROWSER_SESSIONS: 'off',
      UTS_WEB_AUTHORITY_SCRUB: 'on',
      UTS_WEB_AUTHORITY_OUTBOX: 'off',
      UTS_ACCOUNT_IMPORT_DRAIN: 'all',
      ...overrides,
    });
  }

  /** Claims this subject's pending account import through the drain's real claim statement. */
  async function claimImportFor(userId: string) {
    let lease = await acquireUtsImportDrain();
    for (let attempt = 0; lease === null && attempt < 5; attempt++) {
      await sleep(200);
      lease = await acquireUtsImportDrain();
    }
    if (lease === null) throw new Error('missing import drain lease');
    const claims = await claimUtsImportBatch(lease, { mode: 'canary', userId }, 4);
    return { lease, claims };
  }

  function recordingSender(sent: string[]) {
    return async (row: { kind: string }) => {
      sent.push(row.kind);
      return { state: 'done' as const };
    };
  }

  async function credentialRemovalFor(userId: string) {
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        userId,
        credentialRemovalAuthorityEvent(
          { kind: 'identity', provider: 'github', provider_subject: `github-${userId}` },
          actor
        )
      )
    );
  }

  it('holds a credential removal while its fresh import is pending and claimed in flight', async () => {
    const flags = copyMode();
    try {
      const user = await insertTestUser();
      await credentialRemovalFor(user.id);
      const sent: string[] = [];
      const send = recordingSender(sent);
      await expect(drainWebAuthority({ lookupSso, send })).resolves.toMatchObject({ claimed: 0 });
      expect(sent).toEqual([]);

      const { lease, claims } = await claimImportFor(user.id);
      try {
        expect(claims).toHaveLength(1);
        const claim = claims[0];
        if (!claim) throw new Error('missing import claim');
        expect(claim.userId).toBe(user.id);
        await expect(
          db.query.uts_account_import_outbox.findFirst({
            where: eq(uts_account_import_outbox.user_id, user.id),
          })
        ).resolves.toMatchObject({ attempts: 1, claim_id: expect.any(String) });
        // The claimed import is still the snapshot this removal waits for.
        await expect(drainWebAuthority({ lookupSso, send })).resolves.toMatchObject({
          claimed: 0,
        });
        expect(sent).toEqual([]);
        await expect(
          settleUtsImport(lease, claim, { status: 'completed', reason: 'imported' }, 0)
        ).resolves.toBe('completed');
      } finally {
        await releaseUtsImportDrain(lease);
      }

      await expect(drainWebAuthority({ lookupSso, send })).resolves.toMatchObject({
        claimed: 1,
        done: 1,
      });
      expect(sent).toEqual(['credential-removal']);
    } finally {
      flags.restore();
    }
  });

  it.each([
    ['refused', { status: 'refused', reason: 'workos_authority_unsynced' }],
    ['conflict', { status: 'conflict', reason: 'identity_taken' }],
  ] as const)(
    'releases a credential removal when the claimed account import ends %s',
    async (_outcome, settlement) => {
      const flags = copyMode();
      try {
        const user = await insertTestUser();
        await credentialRemovalFor(user.id);
        const { lease, claims } = await claimImportFor(user.id);
        try {
          const claim = claims[0];
          if (!claim) throw new Error('missing import claim');
          await expect(settleUtsImport(lease, claim, settlement, 0)).resolves.toBe(
            settlement.status
          );
        } finally {
          await releaseUtsImportDrain(lease);
        }

        const sent: string[] = [];
        await expect(
          drainWebAuthority({ lookupSso, send: recordingSender(sent) })
        ).resolves.toMatchObject({ claimed: 1, done: 1 });
        expect(sent).toEqual(['credential-removal']);
      } finally {
        flags.restore();
      }
    }
  );

  it('releases a credential removal when the pending import is in a retry backoff', async () => {
    const flags = copyMode();
    try {
      const user = await insertTestUser();
      await credentialRemovalFor(user.id);
      await db
        .update(uts_account_import_outbox)
        .set({
          attempts: 3,
          claim_id: null,
          last_outcome: 'mailbox_proof_correction_pending',
        })
        .where(eq(uts_account_import_outbox.user_id, user.id));
      const sent: string[] = [];
      await expect(
        drainWebAuthority({ lookupSso, send: recordingSender(sent) })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
      expect(sent).toEqual(['credential-removal']);
    } finally {
      flags.restore();
    }
  });

  it.each([
    ['off', { UTS_ACCOUNT_IMPORT_DRAIN: 'off' }],
    ['a canary for another account', { UTS_ACCOUNT_IMPORT_DRAIN: 'canary' }],
  ] as const)(
    'releases a credential removal when the import drain is %s',
    async (_case, overrides) => {
      const flags = copyMode({
        ...overrides,
        UTS_ACCOUNT_IMPORT_CANARY_ID: randomUUID(),
      });
      try {
        const user = await insertTestUser();
        await credentialRemovalFor(user.id);
        const sent: string[] = [];
        await expect(
          drainWebAuthority({ lookupSso, send: recordingSender(sent) })
        ).resolves.toMatchObject({ claimed: 1, done: 1 });
        expect(sent).toEqual(['credential-removal']);
      } finally {
        flags.restore();
      }
    }
  );

  it('releases a credential removal that a later session end would otherwise deadlock', async () => {
    const flags = copyMode();
    try {
      const user = await insertTestUser();
      await withWebAuthorityWriter(tx =>
        enqueueUserAuthority(
          tx,
          user.id,
          credentialRemovalAuthorityEvent(
            { kind: 'identity', provider: 'github', provider_subject: `github-${user.id}` },
            actor
          ),
          { kind: 'end-browser-sessions', body: { actor, reason: 'workos_relink' } }
        )
      );
      // The session end blocks the import claim, so holding the removal would stop both drains.
      const blocked = await claimImportFor(user.id);
      try {
        expect(blocked.claims).toEqual([]);
      } finally {
        await releaseUtsImportDrain(blocked.lease);
      }

      const sent: string[] = [];
      const send = recordingSender(sent);
      await expect(drainWebAuthority({ lookupSso, send })).resolves.toMatchObject({
        claimed: 1,
        done: 1,
      });
      await expect(drainWebAuthority({ lookupSso, send })).resolves.toMatchObject({
        claimed: 1,
        done: 1,
      });
      expect(sent.sort()).toEqual(['credential-removal', 'end-browser-sessions']);

      // With both effects settled, the import is claimable and no drain is wedged.
      const next = await claimImportFor(user.id);
      try {
        expect(next.claims).toHaveLength(1);
      } finally {
        await releaseUtsImportDrain(next.lease);
      }
    } finally {
      flags.restore();
    }
  });

  it('drains an unconfirmed mailbox move while the account import is pending', async () => {
    const flags = copyMode();
    try {
      const user = await insertTestUser();
      await withWebAuthorityWriter(tx =>
        enqueueUserAuthority(
          tx,
          user.id,
          primaryEmailAuthorityEvent(`fixture-${user.id}@example.invalid`, actor)
        )
      );
      const sent: string[] = [];
      await expect(
        drainWebAuthority({ lookupSso, send: recordingSender(sent) })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
      expect(sent).toEqual(['email']);
      await expect(
        db.query.uts_account_import_outbox.findFirst({
          where: eq(uts_account_import_outbox.user_id, user.id),
        })
      ).resolves.toMatchObject({ status: 'pending' });
    } finally {
      flags.restore();
    }
  });

  it('supersedes only the targeted no_subject receipt with a fresh ordered operation for the current role', async () => {
    legacyAuthority();
    const user = await insertTestUser();
    const org = await createTestOrganization('Stale receipt', user.id, 0);
    const unrelated = await createTestOrganization('Other stale receipt', user.id, 0);
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'membership', body: { actor, app_organization_id: org.id, role: 'member' } },
        { kind: 'membership', body: { actor, app_organization_id: unrelated.id, role: 'member' } }
      )
    );
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { operation_id } = JSON.parse(String(init?.body));
      return Response.json({ outcome: 'no_subject', operation_id });
    });
    try {
      const send = createWebAuthoritySender(repairTransport);
      await expect(drainWebAuthority({ lookupSso, send })).resolves.toMatchObject({ dead: 1 });
      await expect(drainWebAuthority({ lookupSso, send })).resolves.toMatchObject({ dead: 1 });
      const before = await queuedFor(user.id);
      const old = before.find(row => row.body.app_organization_id === org.id);
      expect(old).toMatchObject({ dead_reason: 'membership_reconciliation_required' });
      fetch.mockImplementation(async url =>
        new URL(String(url)).pathname.endsWith('/membership-projection')
          ? Response.json({ outcome: 'active', memberships: [] })
          : new Response(null, { status: 503 })
      );
      await expect(reconcile(user.id, org.id)).resolves.toEqual({
        pendingOrganizationIds: [org.id],
      });
      const after = await queuedFor(user.id);
      expect(after).toContainEqual(
        before.find(row => row.body.app_organization_id === unrelated.id)
      );
      const repair = after.find(row => row.body.app_organization_id === org.id);
      expect(repair).toMatchObject({
        dead_reason: null,
        body: { role: 'owner', repair: { kind: 'missing' } },
      });
      expect(repair?.operation_id).not.toBe(old?.operation_id);
      expect(repair?.source_version).toBeGreaterThan(old?.source_version ?? Infinity);
      await expect(reconcile(user.id, org.id)).resolves.toEqual({
        pendingOrganizationIds: [org.id],
      });
      expect(await queuedFor(user.id)).toEqual(after);
    } finally {
      fetch.mockRestore();
    }
  });

  it('logs a dead-lettered operation with its identity and reason', async () => {
    legacyAuthority();
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'access_block' },
      })
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        drainWebAuthority({
          lookupSso,
          send: async () => ({ state: 'dead', reason: 'invalid_event' }),
        })
      ).resolves.toMatchObject({ dead: 1 });
      const deadLogs = warn.mock.calls.filter(
        ([line]) => line === '[uts-web-authority] operation dead-lettered'
      );
      expect(deadLogs).toEqual([
        [
          '[uts-web-authority] operation dead-lettered',
          expect.objectContaining({ deadReason: 'invalid_event', kind: 'revoke', attempts: 1 }),
        ],
      ]);
      expect(deadLogs[0][1]).toMatchObject({ operationId: expect.any(String) });
    } finally {
      warn.mockRestore();
    }
    expect(await queuedFor(user.id)).toEqual([
      expect.objectContaining({ dead_reason: 'invalid_event', lease_id: null }),
    ]);
  });

  it('redacts an unknown outbox kind in the dead-letter log', async () => {
    legacyAuthority();
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, user.id));
    await db.insert(uts_web_authority_outbox).values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: user.id,
      source_version: 999_999,
      kind: 'bogus_kind',
      body: {},
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        drainWebAuthority({
          lookupSso,
          send: async () => ({ state: 'dead', reason: 'invalid_event' }),
        })
      ).resolves.toMatchObject({ dead: 1 });
      const deadLogs = warn.mock.calls.filter(
        ([line]) => line === '[uts-web-authority] operation dead-lettered'
      );
      expect(deadLogs).toEqual([
        [
          '[uts-web-authority] operation dead-lettered',
          expect.objectContaining({ deadReason: 'invalid_event', kind: 'unknown', attempts: 1 }),
        ],
      ]);
      expect(deadLogs[0][1]).toMatchObject({ operationId: expect.any(String) });
    } finally {
      warn.mockRestore();
    }
  });

  it('does not use stale discovery after authoritative removal or repair a Web tombstone', async () => {
    legacyAuthority();
    const user = await insertTestUser();
    const org = await createTestOrganization('Concurrent removal', user.id, 0);
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await withWebAuthorityWriter(async tx => {
        await tx
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, user.id),
              eq(organization_memberships.organization_id, org.id)
            )
          );
        await tx.insert(organization_membership_removals).values({
          organization_id: org.id,
          kilo_user_id: user.id,
          previous_role: 'owner',
        });
        await enqueueUserAuthority(tx, user.id, {
          kind: 'membership',
          body: { actor, app_organization_id: org.id, role: null },
        });
      });
      return Response.json({ outcome: 'active', memberships: [] });
    });
    try {
      await reconcile(user.id, org.id);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await queuedFor(user.id)).toEqual([
        expect.objectContaining({ body: { actor, app_organization_id: org.id, role: null } }),
      ]);
      await db.insert(organization_memberships).values({
        organization_id: org.id,
        kilo_user_id: user.id,
        role: 'owner',
      });
      await expect(reconcile(user.id, org.id)).resolves.toEqual({ pendingOrganizationIds: [] });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  });

  it('rejects an unmarked writer without waiting for the sender lock', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await lockWebAuthoritySenderFence(tx);
      locked.resolve();
      await release.promise;
    });
    let submission: Promise<void> | undefined;
    try {
      await locked.promise;
      submission = db.transaction(tx =>
        enqueueUserAuthority(tx, user.id, {
          kind: 'revoke',
          body: { actor, reason: 'access_block' },
        })
      );
      await expect(Promise.race([submission, sleep(1500, 'lock taken')])).rejects.toBeInstanceOf(
        UnfencedWebAuthorityWriterError
      );
    } finally {
      release.resolve();
      await Promise.allSettled([holder, submission]);
    }
  });

  it('leaves the legacy mutation in place without creating an event by default', async () => {
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    const user = await insertTestUser();
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(true);
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
    await expect(drainWebAuthority({ lookupSso })).resolves.toEqual({ enabled: false });
  });

  it('does not capture or dispatch personal payloads before sticky scrub is enabled', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    delete process.env.UTS_WEB_AUTHORITY_SCRUB;
    const user = await insertTestUser();
    await db.transaction(async tx => {
      await tx
        .update(kilocode_users)
        .set({ google_user_email: 'changed@example.invalid' })
        .where(eq(kilocode_users.id, user.id));
      await enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('changed@example.invalid', actor)
      );
    });
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([]);
    await expect(
      db
        .select()
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, user.id))
    ).resolves.toEqual([]);
    await expect(drainWebAuthority({ lookupSso })).resolves.toEqual({ enabled: false });
  });

  it('does not accept an ordinary email success as proof of an unconfirmed move', async () => {
    const operation_id = randomUUID();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ outcome: 'applied', operation_id }));
    try {
      const event = primaryEmailAuthorityEvent('fixture@example.invalid', actor);
      const send = createWebAuthoritySender({
        issuer: 'http://127.0.0.1:8800',
        mint: async () => 'synthetic',
      });
      await expect(
        send({ ...event, operation_id, subject: randomUUID(), source_version: 1, attempts: 1 })
      ).resolves.toEqual({ state: 'retry' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        new URL('http://127.0.0.1:8800/internal/authority/email-unconfirmed'),
        expect.any(Object)
      );
    } finally {
      fetch.mockRestore();
    }
  });

  it.each(['mismatched', 'generic', 'connection'] as const)(
    'marks only a matching no-write SSO 409 receipt safe to supersede (%s)',
    async shape => {
      const operation_id = randomUUID();
      const response =
        shape === 'generic'
          ? {}
          : {
              outcome: 'retry_later',
              error: shape === 'connection' ? 'connection_conflict' : 'domain_conflict',
              operation_id: shape === 'mismatched' ? randomUUID() : operation_id,
            };
      const fetch = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json(response, { status: 409 }));
      try {
        const send = createWebAuthoritySender({
          issuer: 'http://127.0.0.1:8800',
          mint: async () => 'synthetic',
        });
        const result = await send({
          kind: 'sso-organization',
          operation_id,
          subject: randomUUID(),
          source_version: 1,
          attempts: 1,
          body: {
            actor,
            workos_organization_id: 'org_fixture',
            workos_connection_ids: ['conn_fixture'],
            verified_domains: ['fixture.example.invalid'],
            enforcement: 'required',
          },
        });
        expect(result.state).toBe('retry');
        // Both conflicts write nothing, and only a matching receipt proves that.
        if (shape === 'connection')
          expect(result).toMatchObject({ confirmedSsoConnectionConflict: true });
        else expect(result).not.toHaveProperty('confirmedSsoConnectionConflict');
        expect(result).not.toHaveProperty('confirmedSsoDomainConflict');
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        fetch.mockRestore();
      }
    }
  );

  it('rolls back the block and stable outbox operation together', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await expect(
      withWebAuthorityWriter(async tx => {
        expect(await blockUser({ kiloUserId: user.id, reason: 'proof', dbOrTx: tx })).toBe(true);
        expect(await tx.select().from(uts_web_authority_outbox)).toHaveLength(1);
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(true);
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(false);
    const events = await db.select().from(uts_web_authority_outbox);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'revoke', body: { reason: 'access_block' } });
  });

  it('keeps a retry at the front of the subject and reuses the exact receipt across claims', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'revoke', body: { actor, reason: 'access_block' } },
        { kind: 'unblock', body: { actor, reason: 'access_unblock' } }
      )
    );
    const deliveries: { id: string; version: number; kind: string }[] = [];
    const first = await drainWebAuthority({
      lookupSso,
      send: async row => {
        deliveries.push({ id: row.operation_id, version: row.source_version, kind: row.kind });
        return { state: 'retry', retryAfter: 77 };
      },
    });
    expect(first).toMatchObject({ retry: 1, claimed: 1 });
    await expect(
      drainWebAuthority({ lookupSso, send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ claimed: 0 });
    const operation = deliveries[0];
    if (!operation) throw new Error('missing claim');
    await db
      .update(uts_web_authority_outbox)
      .set({ due_at: sql`now()` })
      .where(eq(uts_web_authority_outbox.operation_id, operation.id));
    async function deliver(row: { operation_id: string; source_version: number; kind: string }) {
      deliveries.push({ id: row.operation_id, version: row.source_version, kind: row.kind });
      return { state: 'done' as const };
    }
    await expect(drainWebAuthority({ lookupSso, send: deliver })).resolves.toMatchObject({
      claimed: 1,
      done: 1,
    });
    await expect(drainWebAuthority({ lookupSso, send: deliver })).resolves.toMatchObject({
      claimed: 1,
      done: 1,
    });
    expect(deliveries[1]).toEqual(operation);
    expect(deliveries[2]).toMatchObject({ version: operation.version + 1, kind: 'unblock' });
  });

  it.each(['retry', 'invalid_event'] as const)(
    'sends a block before an older mailbox %s',
    async disposition => {
      process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
      const user = await insertTestUser();
      await withWebAuthorityWriter(tx =>
        enqueueUserAuthority(
          tx,
          user.id,
          primaryEmailAuthorityEvent('fixture@example.invalid', actor)
        )
      );
      await drainWebAuthority({
        lookupSso,
        send: async () =>
          disposition === 'retry'
            ? { state: 'retry', retryAfter: 120 }
            : { state: 'dead', reason: disposition },
      });
      await blockUser({ kiloUserId: user.id, reason: 'fixture' });
      const sent: string[] = [];
      await expect(
        drainWebAuthority({
          lookupSso,
          send: async row => {
            sent.push(row.kind);
            return { state: 'done' };
          },
        })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
      expect(sent).toEqual(['revoke']);
    }
  );

  it('scrubs personal payloads while capture is paused and sends the terminal row on resume', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
    );
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    await db.transaction(tx => captureDeletedUserAuthority(tx, user.id, actor));
    await expect(
      drainWebAuthority({
        lookupSso,
        send: async () => {
          throw new Error('must not send while paused');
        },
      })
    ).resolves.toEqual({ enabled: false });
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([
      expect.objectContaining({ kind: 'revoke', body: { actor, reason: 'account_deleted' } }),
    ]);
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    await expect(
      drainWebAuthority({ lookupSso, send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ done: 1 });
  });

  it('rolls back the account write when sticky scrub cannot reach an existing authority table', async () => {
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
    const user = await insertTestUser();
    await expect(
      db.transaction(async tx => {
        await tx.execute(
          sql`ALTER TABLE web_uts_authority.uts_web_authority_outbox RENAME TO unavailable_outbox_fixture`
        );
        await tx
          .update(kilocode_users)
          .set({ google_user_name: 'not committed' })
          .where(eq(kilocode_users.id, user.id));
        await captureDeletedUserAuthority(tx, user.id, actor);
      })
    ).rejects.toThrow();
    await expect(
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) })
    ).resolves.toMatchObject({ google_user_name: user.google_user_name });
    const { rows } = await db.execute(
      sql`SELECT to_regclass('web_uts_authority.uts_web_authority_outbox') IS NOT NULL AS restored`
    );
    expect(rows[0]?.restored).toBe(true);
  });

  it('supersedes pending personal payloads on deletion and cannot queue against the tombstone', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
    );
    const before = await db
      .select()
      .from(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, user.id));
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'unblock',
        body: { actor, reason: 'access_unblock' },
      })
    );
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    const events = await db.select().from(uts_web_authority_outbox);
    expect(events).toEqual([
      expect.objectContaining({ kind: 'revoke', body: { actor, reason: 'account_deleted' } }),
    ]);
    expect(events[0]?.source_version).toBeGreaterThan(before[0]?.source_version ?? 0);
    await expect(
      drainWebAuthority({ lookupSso, send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ done: 1 });
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'unblock',
        body: { actor, reason: 'access_unblock' },
      })
    );
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
  });

  it('closes parent policy and both membership scopes when the parent is deleted', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const parent = await createTestOrganization('Synthetic parent', user.id, 0);
    const child = await createTestOrganization('Synthetic child', user.id, 0);
    fixtureIds.push(parent.id, child.id);
    const domain = 'parent.example.invalid';
    await withWebAuthorityWriter(async tx => {
      await tx.insert(organization_sso_domains).values({ organization_id: parent.id, domain });
      await tx
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await enqueueSsoAuthority(tx, parent.id, { actor, domains: [domain], released: false });
    });
    await markOrganizationAsDeleted(parent.id);
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, parent.id, { actor, domains: [domain], released: false })
    );
    const rows = await db
      .select()
      .from(uts_web_authority_outbox)
      .orderBy(uts_web_authority_outbox.source_version);
    expect(rows.filter(row => row.stream === 'organization')).toEqual([
      expect.objectContaining({
        subject: parent.id,
        body: expect.objectContaining({ domains: [], released: true, organizationDeleted: true }),
      }),
    ]);
    expect(rows.filter(row => row.kind === 'membership').map(row => row.body)).toMatchObject([
      { app_organization_id: parent.id, role: null },
      { app_organization_id: child.id, role: null },
    ]);
  });

  it.each([null, 'verified-c.example.invalid'])(
    'delivers %s after a superseded unverified SSO intent',
    async correction => {
      process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
      const user = await insertTestUser();
      const org = await createTestOrganization('Synthetic org', user.id, 0);
      fixtureIds.push(org.id);
      const initial = 'verified-a.example.invalid';
      const updateSso = (ssoDomain: string | null) =>
        withWebAuthorityWriter(async tx => {
          await tx
            .delete(organization_sso_domains)
            .where(eq(organization_sso_domains.organization_id, org.id));
          if (ssoDomain) {
            await tx
              .insert(organization_sso_domains)
              .values({ organization_id: org.id, domain: ssoDomain });
          }
          await enqueueSsoAuthority(tx, org.id, {
            actor,
            domains: ssoDomain ? [ssoDomain] : [],
            released: false,
          });
        });
      const applied: unknown[] = [];
      const dispatch = () =>
        drainWebAuthority({
          lookupSso: async () => ({
            id: 'org_fixture',
            connectionIds: ['conn_fixture'],
            verifiedDomains: correction ? [initial, correction] : [initial],
          }),
          send: async row => {
            applied.push(row.body);
            return { state: 'done' };
          },
        });
      await updateSso(initial);
      await expect(dispatch()).resolves.toMatchObject({ done: 1 });
      await updateSso('unverified-b.example.invalid');
      await expect(dispatch()).resolves.toMatchObject({ retry: 1 });
      await updateSso(correction);
      await expect(dispatch()).resolves.toMatchObject({ done: 1, retry: 0 });
      expect(applied).toEqual([
        expect.objectContaining({ enforcement: 'required', verified_domains: [initial] }),
        expect.objectContaining({
          enforcement: correction ? 'required' : 'optional',
          verified_domains: correction ? [correction] : [],
        }),
      ]);
    }
  );

  it('keeps a released binding until UTS acknowledges, then clears it', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const org = await createTestOrganization('Synthetic org', user.id, 0);
    fixtureIds.push(org.id);
    const binding = db
      .select({ workos: uts_web_authority_versions.workos_organization_id })
      .from(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, org.id));
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: org.id,
      source_version: 1,
      workos_organization_id: 'org_released',
    });
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, org.id, {
        actor,
        domain: null,
        released: true,
        workosOrganizationId: 'org_released',
      })
    );
    let during: { workos: string | null }[] = [];
    await expect(
      drainWebAuthority({
        lookupSso,
        send: async row => {
          expect(row.body).toMatchObject({
            enforcement: 'off',
            workos_organization_id: 'org_released',
          });
          // The payload is frozen but UTS has not acknowledged it, so a deletion that supersedes
          // this release still finds the binding it has to name.
          during = await binding;
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ done: 1 });
    expect(during).toEqual([{ workos: 'org_released' }]);
    // Only the acknowledgement forgets the binding.
    expect(await binding).toEqual([{ workos: null }]);
  });

  it('records a live binding at the freeze and keeps it after settlement', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const org = await createTestOrganization('Synthetic org', user.id, 0);
    fixtureIds.push(org.id);
    const domain = 'live.example.invalid';
    await withWebAuthorityWriter(async tx => {
      await tx
        .update(organizations)
        .set({ sso_domain: domain })
        .where(eq(organizations.id, org.id));
      await enqueueSsoAuthority(tx, org.id, { actor, domain, released: false });
    });
    const binding = db
      .select({ workos: uts_web_authority_versions.workos_organization_id })
      .from(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, org.id));
    let during: { workos: string | null }[] = [];
    await expect(
      drainWebAuthority({
        lookupSso: async () => ({
          id: 'org_live',
          connectionIds: ['conn_live'],
          verifiedDomains: [domain],
        }),
        send: async row => {
          expect(row.body).toMatchObject({
            enforcement: 'required',
            workos_organization_id: 'org_live',
          });
          // The frozen payload records the binding it enforces.
          during = await binding;
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ done: 1 });
    expect(during).toEqual([{ workos: 'org_live' }]);
    // A live binding stays recorded after its sync settles.
    expect(await binding).toEqual([{ workos: 'org_live' }]);
  });

  it('never freezes a superseded SSO intent during organization deletion', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const org = await createTestOrganization('Synthetic org', user.id, 0);
    fixtureIds.push(org.id);
    const domain = 'scope.example.invalid';
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, org.id, { actor, domains: [domain], released: false })
    );
    const observedLookup = Promise.withResolvers<void>();
    const returnLookup = Promise.withResolvers<void>();
    const sent: string[] = [];
    const dispatch = drainWebAuthority({
      async lookupSso() {
        observedLookup.resolve();
        await returnLookup.promise;
        return { id: 'org_fixture', connectionIds: ['conn_fixture'], verifiedDomains: [domain] };
      },
      async send(row) {
        sent.push(row.kind);
        return { state: 'done' };
      },
    });
    await observedLookup.promise;
    await withWebAuthorityWriter(async tx => {
      const version = await tx.execute(
        sql`SELECT pg_backend_pid() AS pid FROM web_uts_authority.uts_web_authority_versions WHERE subject = ${org.id} FOR UPDATE`
      );
      const pid = version.rows[0]?.pid;
      if (typeof pid !== 'number') throw new Error('missing version lock owner');
      returnLookup.resolve();
      for (let attempt = 0; attempt < 40; attempt++) {
        await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
        const { rows } = await tx.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid)) LIMIT 1`
        );
        if (rows.length > 0) {
          await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
          await markOrganizationAsDeleted(org.id, tx);
          return;
        }
        await sleep(15);
      }
      throw new Error('dispatcher did not reach the organization-version lock');
    });
    await expect(dispatch).resolves.toMatchObject({ expired: 1 });
    expect(sent).toEqual([]);
    await expect(
      db.select().from(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, org.id))
    ).resolves.toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ released: true, organizationDeleted: true }),
      }),
    ]);
  });

  it('replaces a frozen connection-conflict SSO operation with a newer event', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const org = await createTestOrganization('Synthetic org', user.id, 0);
    fixtureIds.push(org.id);
    const domain = 'connection.example.invalid';
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, org.id, { actor, domain, released: false })
    );
    // The receiver confirms the connection conflict wrote nothing, which freezes the materialized
    // operation with its proof.
    const send = jest.fn(async () => ({
      state: 'retry' as const,
      confirmedSsoConnectionConflict: true as const,
    }));
    await expect(
      drainWebAuthority({
        lookupSso: async () => ({
          id: 'org_fixture',
          connectionIds: ['conn_fixture'],
          verifiedDomains: [domain],
        }),
        send,
      })
    ).resolves.toMatchObject({ retry: 1 });
    const [frozen] = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, org.id));
    expect(frozen.body).toMatchObject({ prewrite_connection_conflict: true });

    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, org.id, { actor, domain, released: false })
    );
    const rows = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, org.id));
    expect(rows).toEqual([expect.objectContaining({ subject: org.id, attempts: 0 })]);
    expect(rows[0].body).not.toHaveProperty('prewrite_connection_conflict');
  });
});
