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

const now = sql<string>`now()`;
const recent = sql<string>`now() - ${recentSignInInterval}`;
const yesterday = sql<string>`now() - interval '24 hours'`;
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

type ValidatedTierA = TierAInput & { emailHash: Uint8Array; codeHash: Uint8Array };
type OpenResult =
  | { outcome: 'opened'; gatePassId: string; expiresAt: Date }
  | { outcome: 'gate_required' | 'cooling_off' | 'code_invalid' };
type GateSession = {
  id: string;
  accountId: string;
  amr: typeof deviceSessions.$inferSelect.amr;
  recent: boolean;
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
            recent: sql<boolean>`${d.authTime} > ${recent} and ${d.authTime} <= ${now}`,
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
            recent: sql<boolean>`${b.tokenHash} is not null and ${b.authTime} > ${recent} and ${b.authTime} <= ${now}`,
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

function validateTierA(input: TierAInput): asserts input is ValidatedTierA {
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

async function openTierA(
  tx: UtsDb,
  input: ValidatedTierA,
  session: GateSession
): Promise<OpenResult> {
  const { accountId } = session;
  const { environment, action } = input;
  const deny = async (
    outcome: 'gate_required' | 'cooling_off' | 'code_invalid',
    reason: string
  ) => {
    await auditSessionGateRefusal(tx, environment, session, action, reason);
    return { outcome };
  };
  if (!session.recent) return deny('gate_required', 'strongest-method sign-in required');
  const strongest = session.amr.includes('passkey')
    ? session.amr.includes('sso')
      ? sql<boolean>`true`
      : sql<boolean>`(exists (
          select 1 from ${passkeyCredentials} as pc where pc.account_id = ${accountId})
        or not exists (
          select 1 from ${signInMethods} as sm
          where sm.account_id = ${accountId} and sm.provider = 'workos'))`
    : session.amr.includes('sso')
      ? sql<boolean>`not exists (
          select 1 from ${passkeyCredentials} as pc where pc.account_id = ${accountId})`
      : sql<boolean>`not exists (
          select 1 from ${passkeyCredentials} as pc where pc.account_id = ${accountId})
        and not exists (
          select 1 from ${signInMethods} as sm
          where sm.account_id = ${accountId} and sm.provider = 'workos')`;
  const cooled = ['passkey_remove', 'method_remove', 'email_change'].includes(action);
  const cooling = cooled
    ? sql<boolean>`(exists (
          select 1 from ${passkeyCredentials} as pc
          where pc.account_id = ${accountId} and pc.added_at > ${yesterday}))
        or (exists (
          select 1 from ${signInMethods} as sm
          where sm.account_id = ${accountId} and sm.added_at > ${yesterday}))`
    : sql<boolean>`false`;
  const changingEmail = action === 'email_change';
  const gateChecks = changingEmail
    ? ['recent_sign_in', 'email_code', 'email_code_new']
    : ['recent_sign_in', 'email_code'];
  const emailProof = action === 'passkey_add' || action === 'method_add';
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
      attributes: { action, tier: 'a', gateChecks, sessionId: session.id },
    },
    new Date().toISOString()
  );
  const newEmailHash =
    changingEmail && input.newEmailHash !== null ? bytes(input.newEmailHash) : null;
  const newCodeHash = changingEmail && input.newCodeHash !== null ? bytes(input.newCodeHash) : null;
  const {
    rows: [row],
  } = await tx.execute<{
    outcome: 'opened' | 'gate_required' | 'cooling_off' | 'code_invalid';
    gate_pass_id: string | null;
    expires_at: string | Date | null;
  }>(sql`
    with precheck as (
      select
        (${strongest}) as strongest_ok,
        (${cooling}) as cooling_off
    ),
    allowed as (
      select 1 as ok from precheck where strongest_ok and not cooling_off
    ),
    current_candidate as materialized (
      select c.id, c.code_hash
      from ${emailCodes} as c
      where exists (select 1 from allowed)
        and c.account_id = ${accountId}
        and c.purpose = 'tier_a'
        and c.address = 'current'
        and c.status = 'pending'
        and c.email_hash = ${bytes(input.emailHash)}
        and c.expires_at > now()
      order by c.created_at desc
      limit 1
      for update
    ),
    new_candidate as materialized (
      select c.id, c.code_hash
      from ${emailCodes} as c
      where exists (select 1 from allowed)
        and ${changingEmail ? sql`true` : sql`false`}
        and c.account_id = ${accountId}
        and c.purpose = 'tier_a'
        and c.address = 'new'
        and c.status = 'pending'
        and c.email_hash = ${newEmailHash}::bytea
        and c.expires_at > now()
        and (select count(*) from current_candidate) >= 0
      order by c.created_at desc
      limit 1
      for update
    ),
    candidates as (
      select 'current' as address, current_candidate.id, current_candidate.code_hash,
        ${bytes(input.codeHash)}::bytea as expected_hash
      from current_candidate
      union all
      select 'new' as address, new_candidate.id, new_candidate.code_hash,
        ${newCodeHash}::bytea as expected_hash
      from new_candidate
      where ${changingEmail ? sql`true` : sql`false`}
    ),
    increments as (
      update ${emailCodes} as c
      set attempts = attempts + 1,
        status = case when attempts + 1 >= 5 then 'exhausted'::uts.email_code_status else status end
      from candidates
      where c.id = candidates.id
        and candidates.code_hash is distinct from candidates.expected_hash
      returning c.id
    ),
    decision as (
      select
        (select id from current_candidate
          where code_hash is not distinct from ${bytes(input.codeHash)}) as current_id,
        ${changingEmail ? sql`(select id from new_candidate where code_hash is not distinct from ${newCodeHash})` : sql`null::uuid`} as new_id
    ),
    decision_state as (
      select current_id, new_id,
        current_id is not null
          and ${changingEmail ? sql`new_id is not null` : sql`true`} as codes_ok
      from decision
    ),
    consumed as (
      update ${emailCodes} as c
      set status = 'consumed', consumed_at = now()
      from decision_state
      where decision_state.codes_ok
        and (c.id = decision_state.current_id or c.id = decision_state.new_id)
      returning c.id
    ),
    inserted_pass as (
      insert into ${g} (${col(g.accountId)}, ${col(g.browserSessionId)}, ${col(g.tier)},
        ${col(g.action)}, ${col(g.satisfiedBy)}, ${col(g.expiresAt)}, ${col(g.emailProofId)})
      select ${accountId}::uts.account_id, ${session.id}::uuid, 'a'::uts.gate_tier,
        ${action}::uts.gated_action, ${sql.param(gateChecks)}::uts.gate_check[],
        now() + interval '10 minutes',
        ${emailProof ? sql`decision_state.current_id` : sql`null::uuid`}
      from decision_state
      where decision_state.codes_ok
      returning ${g.id}, ${g.expiresAt}
    ),
    inserted_audit as (
      insert into ${auditEvents} (event_id, event_type, account_id, event)
      select ${eventId}::uuid, ${'ai.kilo.uts.gate.passed'}, ${accountId},
        jsonb_set(${auditEvent}::jsonb, '{data,attributes,gatePassId}',
          to_jsonb(inserted_pass.id))
      from inserted_pass
      returning 1
    )
    select
      case
        when not precheck.strongest_ok then 'gate_required'
        when precheck.cooling_off then 'cooling_off'
        when not decision_state.codes_ok then 'code_invalid'
        else 'opened'
      end as outcome,
      inserted_pass.id as gate_pass_id,
      inserted_pass.expires_at as expires_at
    from precheck, decision_state
    left join inserted_pass on true
  `);
  if (row.outcome === 'opened') {
    if (row.gate_pass_id === null || row.expires_at === null)
      throw new Error('tier A gate pass insert returned no row');
    return {
      outcome: 'opened',
      gatePassId: row.gate_pass_id,
      expiresAt: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
    };
  }
  if (row.outcome === 'gate_required')
    return deny('gate_required', 'strongest-method sign-in required');
  if (row.outcome === 'cooling_off')
    return deny('cooling_off', 'method added in the last 24 hours');
  return deny('code_invalid', 'email code invalid');
}
