import { and, eq, exists, gt, sql } from 'drizzle-orm';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { auditInsertRow } from '../audit/write';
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
  if (!session.recent) return deny('gate_required', 'strongest-method sign-in required');
  const changingEmail = action === 'email_change';
  const cooled = ['passkey_remove', 'method_remove', 'email_change'].includes(action);
  const emailProof = action === 'passkey_add' || action === 'method_add';
  const gateChecks = changingEmail
    ? ['recent_sign_in', 'email_code', 'email_code_new']
    : ['recent_sign_in', 'email_code'];
  const p = passkeyCredentials;
  const m = signInMethods;
  const emailHash = bytes(input.emailHash as Uint8Array);
  const codeHash = bytes(input.codeHash as Uint8Array);
  const newEmailHash = changingEmail ? bytes(input.newEmailHash as Uint8Array) : null;
  const newCodeHash = changingEmail ? bytes(input.newCodeHash as Uint8Array) : null;
  const auditRow = auditInsertRow(
    crypto.randomUUID(),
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
  const {
    rows: [result],
  } = await tx.execute<{
    outcome: string;
    gate_pass_id: string | null;
    expires_at: string | null;
  }>(sql`
    with gate_checks as (
      select
        exists (select 1 from ${p} where ${col(p.accountId)} = ${accountId}) as has_passkey,
        exists (
          select 1 from ${m}
          where ${col(m.accountId)} = ${accountId} and ${col(m.provider)} = 'workos'
        ) as has_sso,
        case when ${cooled}::boolean then
          exists (
            select 1 from ${p}
            where ${col(p.accountId)} = ${accountId} and ${col(p.addedAt)} > ${yesterday}
          )
          or exists (
            select 1 from ${m}
            where ${col(m.accountId)} = ${accountId} and ${col(m.addedAt)} > ${yesterday}
          )
        else false end as method_added,
        ${sql.param(session.amr)}::uts.auth_method[] as amr
    ),
    gate_decision as (
      select case
        when has_passkey and not (amr @> array['passkey']::uts.auth_method[])
          then 'gate_required'
        when not has_passkey and has_sso and not (amr @> array['sso']::uts.auth_method[])
          then 'gate_required'
        when method_added then 'cooling_off'
        else 'ok'
      end as status
      from gate_checks
    ),
    current_code as (
      select c.id, c.code_hash, c.attempts
      from ${emailCodes} c
      where (select status from gate_decision) = 'ok'
        and c.account_id = ${accountId}
        and c.purpose = 'tier_a'
        and c.address = 'current'
        and c.status = 'pending'
        and c.email_hash = ${emailHash}
        and c.expires_at > now()
      order by c.created_at desc
      limit 1
      for update
    ),
    new_code as (
      select c.id, c.code_hash, c.attempts
      from ${emailCodes} c
      where (select status from gate_decision) = 'ok'
        and ${changingEmail}::boolean
        and c.account_id = ${accountId}
        and c.purpose = 'tier_a'
        and c.address = 'new'
        and c.status = 'pending'
        and c.email_hash = ${newEmailHash}
        and c.expires_at > now()
      order by c.created_at desc
      limit 1
      for update
    ),
    code_state as (
      select
        exists (
          select 1 from current_code c
          where c.code_hash is not null and c.code_hash = ${codeHash}
        ) as current_matched,
        exists (
          select 1 from new_code c
          where ${changingEmail}::boolean
            and c.code_hash is not null
            and c.code_hash = ${newCodeHash}
        ) as new_matched
    ),
    code_decision as (
      select case
        when current_matched and (not (${changingEmail}::boolean) or new_matched) then 'ok'
        else 'code_invalid'
      end as status
      from code_state
    ),
    target_codes as (
      select c.id, true as matched
      from current_code c
      cross join code_decision d
      where d.status = 'ok'
        and c.code_hash is not null
        and c.code_hash = ${codeHash}
      union all
      select c.id, true as matched
      from new_code c
      cross join code_decision d
      where d.status = 'ok'
        and ${changingEmail}::boolean
        and c.code_hash is not null
        and c.code_hash = ${newCodeHash}
      union all
      select c.id, false as matched
      from current_code c
      cross join code_decision d
      where d.status = 'code_invalid'
        and not (c.code_hash is not null and c.code_hash = ${codeHash})
      union all
      select c.id, false as matched
      from new_code c
      cross join code_decision d
      where d.status = 'code_invalid'
        and ${changingEmail}::boolean
        and not (c.code_hash is not null and c.code_hash = ${newCodeHash})
    ),
    updated_codes as (
      update ${emailCodes} as e
      set attempts = case when t.matched then e.attempts else (e.attempts + 1)::smallint end,
        status = case
          when t.matched then 'consumed'::uts.email_code_status
          when e.attempts + 1 >= 5 then 'exhausted'::uts.email_code_status
          else 'pending'::uts.email_code_status
        end,
        consumed_at = case when t.matched then now() else e.consumed_at end
      from target_codes t
      where e.id = t.id
      returning e.id, t.matched
    ),
    inserted_pass as (
      insert into ${g} (${col(g.accountId)}, ${col(g.browserSessionId)},
        ${col(g.tier)}, ${col(g.action)}, ${col(g.satisfiedBy)}, ${col(g.expiresAt)},
        ${col(g.emailProofId)})
      select
        ${accountId},
        ${session.id},
        'a',
        ${action},
        ${sql.param(gateChecks)}::uts.gate_check[],
        now() + interval '10 minutes',
        case when ${emailProof}::boolean
          then (select u.id from updated_codes u where u.matched limit 1)
          else null
        end
      from code_decision d
      where d.status = 'ok'
        and (select count(*) from updated_codes u where u.matched) = ${changingEmail ? 2 : 1}
      returning id, expires_at
    ),
    inserted_audit as (
      insert into ${auditEvents} (event_id, event_type, account_id, event)
      select
        ${auditRow.eventId},
        ${auditRow.type},
        ${auditRow.accountId},
        jsonb_set(
          ${auditRow.event}::jsonb,
          '{data,attributes,gatePassId}',
          to_jsonb(inserted_pass.id)
        )
      from inserted_pass
      returning 1
    )
    select
      case
        when gd.status <> 'ok' then gd.status
        when cd.status <> 'ok' then cd.status
        else 'opened'
      end as outcome,
      p.id as gate_pass_id,
      p.expires_at
    from gate_decision gd
    cross join code_decision cd
    left join inserted_pass p on true
  `);
  if (result.outcome === 'gate_required')
    return deny('gate_required', 'strongest-method sign-in required');
  if (result.outcome === 'cooling_off')
    return deny('cooling_off', 'method added in the last 24 hours');
  if (result.outcome === 'code_invalid') return deny('code_invalid', 'email code invalid');
  if (result.gate_pass_id === null || result.expires_at === null) {
    throw new Error('tier A gate pass insert returned no pass');
  }
  return {
    outcome: 'opened',
    gatePassId: result.gate_pass_id,
    expiresAt: new Date(result.expires_at),
  };
}
