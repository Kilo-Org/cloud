import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { and, eq, sql } from 'drizzle-orm';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import type { OrganizationAuthorityHoldRequest } from '@kilocode/uts-contracts';
import {
  organizations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  uts_web_organization_authority_intents as intents,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createUtsAuthorityHeartbeat } from '@kilocode/web-shared/lib/uts-bff/account-import-readiness';
import {
  createOrganizationAuthorityHoldTransport,
  drainWebOrganizationAuthorityHold,
  runHeldWebOrganizationAuthorityMutation,
  requiresWebOrganizationAuthorityHold,
  assertNoHeldOrganizationAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-organization-authority-hold';
import {
  enqueueOrganizationAuthority,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

const proof = process.env.UTS_WEB_ORG_AUTHORITY_LOCAL_RECEIVER === 'on' ? describe : describe.skip;
const issuer = 'http://127.0.0.1:8806/';
const flags = [
  'UTS_WEB_AUTHORITY_SCRUB',
  'UTS_WEB_AUTHORITY_OUTBOX',
  'UTS_WEB_AUTHORITY_HOLD',
  'UTS_WEB_ORGANIZATION_AUTHORITY_HOLD',
] as const;
let key: KeyObject;
let organizationId: string;
const previous = { ...process.env };

async function mint(scope: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (object: object) => Buffer.from(JSON.stringify(object)).toString('base64url');
  const token = `${encode({ alg: 'EdDSA', typ: 'at+jwt', kid: 'web-hold-proof' })}.${encode({
    scope,
    client_id: 'web',
    req: 'web',
    env: 'staging',
    iss: STS_ISSUERS.staging,
    aud: 'uts',
    sub: 'service:web',
    jti: randomUUID(),
    iat: now,
    exp: now + 300,
  })}`;
  return `${token}.${sign(null, Buffer.from(token), key).toString('base64url')}`;
}
const send = createOrganizationAuthorityHoldTransport(issuer, () => mint('uts:authority.sync'));
const sendHeartbeat = createUtsAuthorityHeartbeat(issuer, ({ scope }) => mint(scope));
async function pulse(signal: AbortSignal) {
  const { rows } = await db.execute<{ generation: string }>(
    sql`SELECT txid_current()::text AS generation`
  );
  return (
    (await sendHeartbeat(signal, {
      accept_by: Date.now() + 14_750,
      generation: Number(rows[0].generation),
    })) === 'accepted'
  );
}

function expire() {
  const url = new URL(process.env.UTS_WEB_ORG_HOLD_LOCAL_ADMIN_URL ?? '');
  if (url.hostname !== '127.0.0.1' || url.port !== '55436' || url.pathname !== '/uts') {
    throw new Error('The organization proof accepts only its local disposable store');
  }
  execFileSync(
    'psql',
    [
      '--dbname',
      url.href,
      '--set',
      'ON_ERROR_STOP=1',
      '--command',
      "SET ROLE uts_owner; UPDATE uts.web_authority_readiness SET fresh_until = '-infinity' WHERE environment = 'development'",
    ],
    { stdio: 'ignore' }
  );
}

async function setup() {
  for (const flag of flags) process.env[flag] = 'on';
  organizationId = randomUUID();
  await db
    .insert(organizations)
    .values({ id: organizationId, name: 'Synthetic held organization' });
  await db.insert(uts_web_authority_versions).values({
    stream: 'organization',
    subject: organizationId,
    source_version: 10,
    hold_required: true,
  });
  expect(await pulse(AbortSignal.timeout(5000))).toBe(true);
}

function change(name: string, beforeApply?: () => Promise<void>, transport = send) {
  const effect = { kind: 'bootstrap', actor: 'system:hold-fixture' } as const;
  return runHeldWebOrganizationAuthorityMutation(
    {
      organizationId,
      beforeApply,
      async plan(tx) {
        const [org] = await tx
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, organizationId))
          .for('update');
        return org
          ? {
              domains: [],
              mutation: ['fixture', org.name, name],
              effect,
            }
          : null;
      },
      async apply(tx) {
        await tx.update(organizations).set({ name }).where(eq(organizations.id, organizationId));
        return {
          value: name,
          effect,
          workosOrganizationId: 'org_synthetic',
        };
      },
    },
    transport
  );
}

proof('Web organization authority state against signed UTS HTTP', () => {
  beforeAll(() => {
    const path = process.env.UTS_WEB_HOLD_LOCAL_PRIVATE_KEY;
    if (!path) throw new Error('Missing ephemeral Ed25519 fixture key');
    key = createPrivateKey(readFileSync(path));
  });
  afterEach(async () => {
    for (const flag of flags) {
      const value = previous[flag];
      if (value === undefined) delete process.env[flag];
      else process.env[flag] = value;
    }
    await db.delete(intents).where(eq(intents.organization_id, organizationId));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, organizationId));
    await db.delete(organizations).where(eq(organizations.id, organizationId));
  });

  it('does not contact the provider when readiness is stale, then commits exactly once when fresh', async () => {
    await setup();
    const editProvider = jest.fn(async () => undefined);
    expire();
    await expect(change('refused', editProvider)).rejects.toThrow('SSO changes are paused');
    expect(editProvider).not.toHaveBeenCalled();
    await expect(drainWebOrganizationAuthorityHold(send)).resolves.toBe('idle');
    expect(await pulse(AbortSignal.timeout(5000))).toBe(true);
    await expect(change('committed', editProvider)).resolves.toBe('committed');
    expect(editProvider).toHaveBeenCalledTimes(1);
    await expect(drainWebOrganizationAuthorityHold(send)).resolves.toBe('committed');
  }, 15_000);

  it('keeps provider ambiguity held without committing or attempting an abort after lease expiry', async () => {
    await setup();
    const editProvider = jest.fn(async () => {
      throw new Error('synthetic lost provider response');
    });
    await expect(change('must not commit', editProvider)).rejects.toThrow('SSO changes are paused');
    const [intent] = await db
      .select()
      .from(intents)
      .where(eq(intents.organization_id, organizationId));
    expect(intent?.phase).toBe('external_pending');
    if (!intent) throw new Error('missing provider custody');
    await expect(
      send({ action: 'status', app_organization_id: organizationId, intent_id: intent.intent_id })
    ).resolves.toMatchObject({ outcome: 'prepared' });
    await db
      .update(intents)
      .set({ due_at: sql`clock_timestamp()` })
      .where(eq(intents.organization_id, organizationId));
    await expect(drainWebOrganizationAuthorityHold(send)).resolves.toBe(
      'external_reconciliation_required'
    );
    await expect(change('must not overtake', editProvider)).rejects.toThrow(
      'SSO changes are paused'
    );
    expect(editProvider).toHaveBeenCalledTimes(1);
    expect(
      await db
        .select({ name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
    ).toEqual([{ name: 'Synthetic held organization' }]);
  }, 15_000);

  it('fences a delayed organization prepare before removing the local reservation', async () => {
    await setup();
    let delayed: OrganizationAuthorityHoldRequest | undefined;
    await expect(
      change('uncommitted', undefined, async request => {
        if (request.action === 'prepare') delayed = request;
        return null;
      })
    ).rejects.toThrow('SSO changes are paused');
    if (!delayed) throw new Error('Missing delayed organization prepare');
    await db
      .update(intents)
      .set({ due_at: sql`clock_timestamp()` })
      .where(eq(intents.organization_id, organizationId));
    await expect(drainWebOrganizationAuthorityHold(send)).resolves.toBe('aborted');
    await expect(send(delayed)).resolves.toMatchObject({ outcome: 'refused' });
    await expect(
      send({
        action: 'cancel',
        app_organization_id: organizationId,
        intent_id: delayed.intent_id,
      })
    ).resolves.toEqual({
      outcome: 'canceled',
      app_organization_id: organizationId,
      intent_id: delayed.intent_id,
    });
  });
});

describe('organization authority keys', () => {
  const held = randomUUID();
  const unheld = randomUUID();
  const previousEnv = {
    scrub: process.env.UTS_WEB_AUTHORITY_SCRUB,
    outbox: process.env.UTS_WEB_AUTHORITY_OUTBOX,
  };

  beforeAll(async () => {
    process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    await db.insert(uts_web_authority_versions).values([
      { stream: 'organization', subject: held, source_version: 10, hold_required: true },
      { stream: 'organization', subject: unheld, source_version: 5, hold_required: false },
    ]);
  });

  afterAll(async () => {
    for (const [key, value] of [
      ['UTS_WEB_AUTHORITY_SCRUB', previousEnv.scrub],
      ['UTS_WEB_AUTHORITY_OUTBOX', previousEnv.outbox],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db
      .delete(uts_web_authority_outbox)
      .where(
        and(
          eq(uts_web_authority_outbox.stream, 'organization'),
          eq(uts_web_authority_outbox.subject, unheld)
        )
      );
    await db.delete(uts_web_authority_versions).where(eq(uts_web_authority_versions.subject, held));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, unheld));
  });

  it('treats both UUID spellings as one held organization', async () => {
    await expect(requiresWebOrganizationAuthorityHold(held.toUpperCase())).resolves.toBe(true);
    await expect(
      db.transaction(tx => assertNoHeldOrganizationAuthority(tx, [held.toUpperCase()]))
    ).rejects.toThrow('paused');
    await expect(
      db.transaction(tx => assertNoHeldOrganizationAuthority(tx, [unheld]))
    ).resolves.toBeUndefined();
  });

  it('enqueues an organization under the canonical key', async () => {
    await withWebAuthorityWriter(tx =>
      enqueueOrganizationAuthority(tx, unheld.toUpperCase(), {
        kind: 'sso-organization',
        body: { actor: 'system:fixture', domain: null, released: true },
      })
    );
    await expect(
      db
        .select({ subject: uts_web_authority_outbox.subject })
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, unheld.toUpperCase()))
    ).resolves.toEqual([]);
    await expect(
      db
        .select({ subject: uts_web_authority_outbox.subject })
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, unheld))
    ).resolves.toEqual([{ subject: unheld }]);
  });
});
