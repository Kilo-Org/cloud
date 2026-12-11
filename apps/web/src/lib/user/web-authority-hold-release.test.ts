import { afterEach, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import { AuthorityHoldPrepareSchema } from '@kilocode/uts-contracts';
import {
  uts_web_authority_intents,
  uts_web_authority_sender_fences,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createWebAuthorityHoldTransport,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { credentialRemovalAuthorityEvent } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

const issuer = 'https://uts.fixture.invalid';
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-transport', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/uts-bff/web-authority-transport'),
  webAuthorityTransportConfig: () => ({
    issuer: 'https://uts.fixture.invalid',
    mint: async () => 'synthetic',
  }),
}));

const flags = {
  outbox: process.env.UTS_WEB_AUTHORITY_OUTBOX,
  scrub: process.env.UTS_WEB_AUTHORITY_SCRUB,
  hold: process.env.UTS_WEB_AUTHORITY_HOLD,
};
const actor = 'system:fixture';
const subjects: string[] = [];

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(async () => {
  jest.restoreAllMocks();
  restore('UTS_WEB_AUTHORITY_OUTBOX', flags.outbox);
  restore('UTS_WEB_AUTHORITY_SCRUB', flags.scrub);
  restore('UTS_WEB_AUTHORITY_HOLD', flags.hold);
  await db.execute(sql`DELETE FROM ${uts_web_authority_sender_fences}`);
  const ids = subjects.splice(0);
  if (ids.length === 0) return;
  await db.delete(uts_web_authority_intents).where(inArray(uts_web_authority_intents.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
});

it('releases its reservation when readiness never sends the prepare', async () => {
  process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
  const subject = (await insertTestUser()).id;
  const other = (await insertTestUser()).id;
  subjects.push(subject, other);
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject, source_version: 40, hold_required: true });
  // Another subject's live intent keeps readiness unsettled, so this prepare is never sent.
  await db.insert(uts_web_authority_intents).values({
    subject: other,
    intent_id: randomUUID(),
    phase: 'reserved',
    request: {},
    lease_id: randomUUID(),
    due_at: sql`clock_timestamp() + interval '75 seconds'`,
  });
  const fetch = jest.spyOn(globalThis, 'fetch');
  const effects = [
    { kind: 'end-browser-sessions', body: { actor, reason: 'staff_signout' } },
  ] as const;

  await expect(
    runHeldWebAuthorityMutation({
      subject,
      async plan() {
        return { mutation: ['release-fixture', subject], effects };
      },
      async apply() {
        return { value: 'applied', effects };
      },
    })
  ).rejects.toThrow('Try again shortly');

  expect(fetch).not.toHaveBeenCalled();
  await expect(
    db
      .select({ subject: uts_web_authority_intents.subject })
      .from(uts_web_authority_intents)
      .where(inArray(uts_web_authority_intents.subject, [subject, other]))
  ).resolves.toEqual([{ subject: other }]);
});

it('acknowledges a held removal that UTS settled into credential recovery', async () => {
  const operation_id = randomUUID();
  const subject = randomUUID();
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(
      Response.json(
        { outcome: 'refused', error: 'credential_recovery_required', operation_id },
        { status: 409 }
      )
    );
  const removal = credentialRemovalAuthorityEvent(
    { kind: 'passkey', credential_id: 'recovery-fixture-passkey-id' },
    actor
  );
  const effect = AuthorityHoldPrepareSchema.parse({
    intent_id: randomUUID(),
    subject,
    predecessor_version: 1,
    mutation_digest: 'b'.repeat(64),
    effects: [
      { kind: removal.kind, body: { ...removal.body, operation_id, subject, source_version: 2 } },
    ],
  }).effects[0];
  if (!effect) throw new Error('The fixture plan carries one effect');

  const transport = createWebAuthorityHoldTransport({ issuer, mint: async () => 'synthetic' });
  await expect(transport.effect(effect)).resolves.toBe(true);
});
