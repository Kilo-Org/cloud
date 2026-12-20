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
import { useTierACodes } from './email/store';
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
  const {
    rows: [checks],
  } = await tx.execute<{ has_passkey: boolean; has_sso: boolean; method_added: boolean }>(sql`
    select ${hasPasskey} as has_passkey, ${hasSso} as has_sso, ${cooled ? sql`${newKey} or ${newMethod}` : sql`false`} as method_added
  `);
  if (
    !session.recent ||
    (checks.has_passkey
      ? !session.amr.includes('passkey')
      : checks.has_sso && !session.amr.includes('sso'))
  ) {
    return deny('gate_required', 'strongest-method sign-in required');
  }
  if (checks.method_added) return deny('cooling_off', 'method added in the last 24 hours');

  const changingEmail = action === 'email_change';
  const codes = await useTierACodes(tx, accountId, {
    emailHash: input.emailHash,
    codeHash: input.codeHash,
    newEmailHash: changingEmail ? input.newEmailHash : null,
    newCodeHash: changingEmail ? input.newCodeHash : null,
  });
  if (!codes.current || (changingEmail && !codes.next))
    return deny('code_invalid', 'email code invalid');
  const consumedIds = codes.next ? [codes.current, codes.next] : [codes.current];
  const gateChecks = changingEmail
    ? ['recent_sign_in', 'email_code', 'email_code_new']
    : ['recent_sign_in', 'email_code'];
  const sessionColumn = g.browserSessionId;
  const eventId = crypto.randomUUID();
  const auditInput = {
    environment,
    type: 'ai.kilo.uts.gate.passed',
    classUid: 3001,
    activityId: 99,
    outcome: 'success',
    outcomeDetail: null,
    accountId,
    attributes: { action, tier: 'a', gateChecks, ...actor },
  };
  const attributes = sql`${JSON.stringify(auditInput.attributes)}::jsonb || jsonb_build_object('gatePassId', pass.id)`;
  const event = auditEventJson(eventId, auditInput, attributes);
  const ids = sql.join(
    consumedIds.map(id => sql`${id}::uuid`),
    sql`, `
  );
  const {
    rows: [pass],
  } = await tx.execute<{ id: string; expires_at: string }>(sql`
    with spent as (
      update ${emailCodes}
      set status = 'consumed', consumed_at = now()
      where ${col(emailCodes.id)} in (${ids})
      returning ${col(emailCodes.id)}
    ),
    pass as (
      insert into ${g} (${col(g.accountId)}, ${col(sessionColumn)}, ${col(g.tier)}, ${col(g.action)}, ${col(g.satisfiedBy)}, ${col(g.expiresAt)}, ${col(g.emailProofId)})
      select ${accountId}::uts.account_id, ${session.id}::uuid, 'a', ${action}::uts.gated_action,
        ${sql.param(gateChecks)}::uts.gate_check[], now() + interval '10 minutes',
        ${action === 'passkey_add' || action === 'method_add' ? codes.current : null}::uuid
      where (select count(*) from spent) = ${consumedIds.length}
      returning ${g.id}, ${g.expiresAt}
    ),
    audited as (
      insert into ${auditEvents} (event_id, event_type, account_id, event)
      select ${eventId}::uuid, 'ai.kilo.uts.gate.passed'::text, ${accountId}::text, ${event}
      from pass
      returning event_id
    )
    select id, expires_at from pass
  `);
  return { outcome: 'opened', gatePassId: pass.id, expiresAt: new Date(pass.expires_at) };
}
