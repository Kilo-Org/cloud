import { and, eq, exists, gt, sql } from 'drizzle-orm';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { auditEventJson } from '../audit/write';
import { recentSignInInterval } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import {
  auditEvents,
  browserSessions,
  deviceSessions,
  emailCodes,
  gatePasses,
  passkeyCredentials,
  signInMethods,
  stepUps,
} from '../db/schema';
import { bytes, col, dbInputError, requireInputs } from './identity-settlement';
import { auditSessionGateRefusal, liveBrowserSession } from './passkey/store';
import { EMAIL_CODE_MAX_ATTEMPTS, RATE_ATTESTATION_DAY_WINDOW } from './rate-limits';

const now = sql<string>`now()`;
const recent = sql<string>`now() - ${recentSignInInterval}`;
const yesterday = sql<string>`now() - ${RATE_ATTESTATION_DAY_WINDOW}`;
const g = gatePasses;

type TierBCheck = 'recent_sign_in' | 'passkey';
type Action = typeof g.$inferInsert.action;

type TierAInput = {
  environment: UtsEnvironment;
  action: Action;
  emailHash: Uint8Array | null;
  codeHash: Uint8Array | null;
  newEmailHash: Uint8Array | null;
  newCodeHash: Uint8Array | null;
};

type OpenResult =
  | { outcome: 'opened'; gatePassId: string; expiresAt: Date }
  | { outcome: 'gate_required' | 'cooling_off' | 'code_invalid' };
type GateSession = {
  id: string;
  accountId: string;
  amr: typeof deviceSessions.$inferSelect.amr;
  /** The user proved who they are within the window; a silent provider sign-in does not count. */
  provenRecent: boolean;
};

export async function tierBChecks(
  tx: UtsDb,
  accountId: string,
  browserSessionId: string | null,
  deviceSessionId: string | null
): Promise<TierBCheck[] | null> {
  if ((browserSessionId === null) === (deviceSessionId === null)) return null;
  const step = stepUps;
  const hasStepUp = exists(
    tx
      .select({ one: sql`1` })
      .from(step)
      .where(
        and(
          eq(step.accountId, accountId),
          gt(step.completedAt, recent),
          eq(step.purpose, 'gate'),
          gt(step.expiresAt, now),
          sql`${step.browserSessionId} is not distinct from ${browserSessionId}::uuid`,
          sql`${step.deviceSessionId} is not distinct from ${deviceSessionId}::uuid`
        )
      )
  );
  const b = browserSessions;
  const d = deviceSessions;
  const [row] =
    browserSessionId === null
      ? await tx
          .select({
            recent: sql<boolean>`${d.provenAuthTime} > ${recent} and ${d.provenAuthTime} <= ${now}`,
            step: hasStepUp,
          })
          .from(d)
          .where(
            and(
              eq(d.id, sql`${deviceSessionId}`),
              eq(d.accountId, accountId),
              eq(d.status, 'active')
            )
          )
      : await tx
          .select({
            recent: sql<boolean>`${b.tokenHash} is not null and ${b.provenAuthTime} > ${recent} and ${b.provenAuthTime} <= ${now}`,
            step: hasStepUp,
          })
          .from(b)
          .where(
            and(
              eq(b.id, browserSessionId),
              eq(b.accountId, accountId),
              eq(b.status, 'active'),
              gt(b.idleExpiresAt, now),
              gt(b.expiresAt, now)
            )
          );
  if (!row) return null;
  const checks: TierBCheck[] = [];
  if (row.recent) checks.push('recent_sign_in');
  if (row.step) checks.push('passkey');
  return checks;
}

function validateTierA(input: TierAInput) {
  if (
    !['passkey_add', 'passkey_remove', 'method_add', 'method_remove', 'email_change'].includes(
      input.action
    )
  )
    throw dbInputError('22023');
  const addingEmail = input.action === 'email_change';
  if (addingEmail !== (input.newEmailHash !== null && input.newCodeHash !== null))
    throw dbInputError('22023');
  if (
    addingEmail &&
    (input.emailHash === null
      ? input.newEmailHash === null
      : input.newEmailHash !== null && bytes(input.emailHash).equals(input.newEmailHash))
  )
    throw dbInputError('22023');
}

export async function openBrowserTierAGatePass(
  tx: UtsDb,
  input: TierAInput & { sessionTokenHash: Uint8Array }
): Promise<OpenResult | { outcome: 'no_session' }> {
  requireInputs(
    input.environment,
    input.sessionTokenHash,
    input.action,
    input.emailHash,
    input.codeHash
  );
  validateTierA(input);
  const session = await liveBrowserSession(tx, input.sessionTokenHash);
  if (!session) return { outcome: 'no_session' };
  return openTierA(tx, input, session);
}

async function openTierA(tx: UtsDb, input: TierAInput, session: GateSession): Promise<OpenResult> {
  const { accountId } = session;
  const { environment, action } = input;
  const actor = { sessionId: session.id };
  const deny = async (
    outcome: 'gate_required' | 'cooling_off' | 'code_invalid',
    reason: string
  ) => {
    await auditSessionGateRefusal(tx, environment, session, action, reason);
    return { outcome };
  };
  const p = passkeyCredentials;
  const m = signInMethods;
  const hasPasskey = exists(
    tx
      .select({ one: sql`1` })
      .from(p)
      .where(eq(p.accountId, accountId))
  );
  const hasSso = exists(
    tx
      .select({ one: sql`1` })
      .from(m)
      .where(and(eq(m.accountId, accountId), eq(m.provider, 'workos')))
  );
  const cooled = ['passkey_remove', 'method_remove', 'email_change'].includes(action);
  const newKey = exists(
    tx
      .select({ one: sql`1` })
      .from(p)
      .where(and(eq(p.accountId, accountId), gt(p.addedAt, yesterday)))
  );
  const newMethod = exists(
    tx
      .select({ one: sql`1` })
      .from(m)
      .where(and(eq(m.accountId, accountId), gt(m.addedAt, yesterday)))
  );
  if (!session.provenRecent) return deny('gate_required', 'strongest-method sign-in required');
  const {
    rows: [checks],
  } = await tx.execute<{ has_passkey: boolean; has_sso: boolean; method_added: boolean }>(sql`
    select ${hasPasskey} as has_passkey, ${hasSso} as has_sso, ${cooled ? sql`${newKey} or ${newMethod}` : sql`false`} as method_added
  `);
  if (
    checks.has_passkey
      ? !session.amr.includes('passkey')
      : checks.has_sso && !session.amr.includes('sso')
  ) {
    return deny('gate_required', 'strongest-method sign-in required');
  }
  if (checks.method_added) return deny('cooling_off', 'method added in the last 24 hours');

  const changingEmail = action === 'email_change';
  if (input.emailHash === null || input.codeHash === null) throw dbInputError('22004');
  const currentHash = bytes(input.emailHash);
  const currentCodeHash = bytes(input.codeHash);
  const newHash = input.newEmailHash === null ? null : bytes(input.newEmailHash);
  const newCodeHash = input.newCodeHash === null ? null : bytes(input.newCodeHash);
  const gateChecks = changingEmail
    ? ['recent_sign_in', 'email_code', 'email_code_new']
    : ['recent_sign_in', 'email_code'];
  const eventId = crypto.randomUUID();
  const auditEvent = auditEventJson(
    eventId,
    {
      environment,
      type: 'ai.kilo.uts.gate.passed',
      classUid: 3001,
      activityId: 99,
      outcome: 'success',
      outcomeDetail: null,
      accountId,
      attributes: { action, tier: 'a', gateChecks, ...actor },
    },
    new Date().toISOString()
  );
  const c = emailCodes;
  const {
    rows: [pass],
  } = await tx.execute<{
    valid: boolean;
    gate_pass_id: string | null;
    expires_at: string | null;
  }>(sql`
    with candidates as (
      select distinct on (c.address) c.id
      from ${c} as c
      where c.purpose = 'tier_a'
        and c.account_id = ${accountId}
        and c.status = 'pending'
        and c.expires_at > now()
        and (
          (c.address = 'current' and c.email_hash = ${currentHash}::bytea)
          ${changingEmail ? sql`or (c.address = 'new' and c.email_hash = ${newHash}::bytea)` : sql``}
        )
      order by c.address, c.created_at desc, c.id desc
    ),
    locked as (
      select c.id, c.address, c.attempts,
        coalesce(c.code_hash = ${currentCodeHash}::bytea, false) as current_match,
        coalesce(c.code_hash = ${newCodeHash}::bytea, false) as new_match
      from ${c} as c
      join candidates as t on t.id = c.id
      where c.status = 'pending' and c.expires_at > now()
      order by c.id
      for update of c
    ),
    summary as (
      select
        coalesce(bool_or(l.address = 'current' and l.current_match), false)
          and (${changingEmail ? sql`coalesce(bool_or(l.address = 'new' and l.new_match), false)` : sql`true`}) as valid
      from locked as l
    ),
    updated as (
      update ${c} as c
      set attempts = c.attempts + 1,
        status = case when c.attempts + 1 >= ${EMAIL_CODE_MAX_ATTEMPTS} then 'exhausted'::uts.email_code_status
          else 'pending'::uts.email_code_status end
      from locked as l, summary as s
      where c.id = l.id
        and not s.valid
        and ((l.address = 'current' and not l.current_match)
          ${changingEmail ? sql`or (l.address = 'new' and not l.new_match)` : sql``})
      returning c.id
    ),
    consumed as (
      update ${c} as c
      set status = 'consumed'::uts.email_code_status, consumed_at = now()
      from locked as l, summary as s
      where c.id = l.id and s.valid
      returning c.id
    ),
    inserted as (
      insert into ${g} (${col(g.accountId)}, ${col(g.browserSessionId)}, ${col(g.tier)}, ${col(g.action)}, ${col(g.satisfiedBy)}, ${col(g.expiresAt)}, ${col(g.emailProofId)})
      select ${accountId}, ${session.id}, 'a', ${action}, ${sql.param(gateChecks)}::uts.gate_check[], now() + ${recentSignInInterval},
        ${
          action === 'passkey_add' || action === 'method_add'
            ? sql`(select id from locked where address = 'current')`
            : sql`null`
        }
      from summary as s
      where s.valid
      returning ${g.id}, ${g.expiresAt}
    ),
    audited as (
      insert into ${auditEvents} (event_id, event_type, account_id, event)
      select ${eventId}, ${'ai.kilo.uts.gate.passed'}, ${accountId},
        jsonb_set(${auditEvent}::jsonb, '{data,attributes,gatePassId}', to_jsonb(inserted.id::text))
      from inserted
      returning event_id
    )
    select s.valid, inserted.id as gate_pass_id, inserted.expires_at as expires_at
    from summary as s
    left join inserted on true
  `);
  if (!pass?.valid || pass.gate_pass_id === null || pass.expires_at === null)
    return deny('code_invalid', 'email code invalid');
  return {
    outcome: 'opened',
    gatePassId: pass.gate_pass_id,
    expiresAt: new Date(pass.expires_at),
  };
}
