import { and, eq, exists, gt, inArray, sql } from 'drizzle-orm';
import { auditClientId } from '../audit/write';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import type { UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  deviceSessions,
  emailCodes,
  gatePasses,
  passkeyCredentials,
  refreshGrants,
  signInMethods,
  stepUps,
} from '../db/schema';
import { useTierACode } from './email/store';
import { bytes, col, dbInputError, requireInputs } from './identity-settlement';
import { auditSessionGateRefusal, liveBrowserSession } from './passkey/store';
import { claimGrantDeniedAudit, claimSessionDeniedAudit } from './rate-store';
import { writeSignInAudit } from './store-effects';

const now = sql<string>`now()`;
const recent = sql<string>`now() - interval '10 minutes'`;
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
type GateCaller = { session: GateSession } & (
  | { kind: 'browser' }
  | { kind: 'device'; grantId: string }
);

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

export async function auditAccountGateRefusal(
  tx: UtsDb,
  environment: UtsEnvironment,
  accountId: string,
  grantId: string,
  browserSessionId: string | null,
  clientId: string,
  action: Action
) {
  const claimed =
    browserSessionId === null
      ? await claimGrantDeniedAudit(tx, 'first_party', grantId)
      : await claimSessionDeniedAudit(tx, browserSessionId);
  if (!claimed) return;
  await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.gate.refused',
    3001,
    99,
    'denied',
    'fresh sign-in required',
    accountId,
    {
      action,
      tier: 'b',
      clientId: await auditClientId(clientId),
      ...(browserSessionId === null ? { grantId } : { sessionId: browserSessionId }),
    }
  );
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
  return openTierA(tx, input, { session, kind: 'browser' });
}

export async function openDeviceTierAGatePass(
  tx: UtsDb,
  input: TierAInput & { accountId: string; grantId: string }
): Promise<OpenResult | { outcome: 'invalid_session' }> {
  validateTierA(input);
  const r = refreshGrants;
  const d = deviceSessions;
  const [session] = await tx
    .select({
      id: d.id,
      accountId: d.accountId,
      amr: d.amr,
      recent: sql<boolean>`${d.authTime} > ${recent} and ${d.authTime} <= ${now}`,
    })
    .from(r)
    .innerJoin(d, eq(d.id, r.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, r.accountId))
    .where(
      and(
        eq(r.id, input.grantId),
        eq(r.accountId, input.accountId),
        eq(r.status, 'active'),
        gt(r.expiresAt, now),
        gt(r.idleExpiresAt, now),
        eq(d.status, 'active'),
        eq(accounts.status, 'active')
      )
    );
  if (!session) return { outcome: 'invalid_session' };
  return openTierA(tx, input, { session, kind: 'device', grantId: input.grantId });
}

async function openTierA(tx: UtsDb, input: TierAInput, caller: GateCaller): Promise<OpenResult> {
  const { session } = caller;
  const { accountId } = session;
  const { environment, action } = input;
  const actor = caller.kind === 'browser' ? { sessionId: session.id } : { grantId: caller.grantId };
  const deny = async (
    outcome: 'gate_required' | 'cooling_off' | 'code_invalid',
    reason: string
  ) => {
    if (caller.kind === 'browser')
      await auditSessionGateRefusal(tx, environment, session, action, reason);
    else if (await claimGrantDeniedAudit(tx, 'first_party', caller.grantId)) {
      await writeSignInAudit(
        tx,
        environment,
        'ai.kilo.uts.gate.refused',
        3001,
        99,
        'denied',
        reason,
        accountId,
        { action, tier: 'a', ...actor }
      );
    }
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
  const currentCode = await useTierACode(tx, accountId, 'current', input.emailHash, input.codeHash);
  const newCode = changingEmail
    ? await useTierACode(tx, accountId, 'new', input.newEmailHash, input.newCodeHash)
    : null;
  if (!currentCode || (changingEmail && !newCode))
    return deny('code_invalid', 'email code invalid');
  await tx
    .update(emailCodes)
    .set({ status: 'consumed', consumedAt: now })
    .where(inArray(emailCodes.id, newCode ? [currentCode, newCode] : [currentCode]));
  const gateChecks = changingEmail
    ? ['recent_sign_in', 'email_code', 'email_code_new']
    : ['recent_sign_in', 'email_code'];
  const sessionColumn = caller.kind === 'browser' ? g.browserSessionId : g.deviceSessionId;
  const {
    rows: [pass],
  } = await tx.execute<{ id: string; expires_at: string }>(sql`
    insert into ${g} (${col(g.accountId)}, ${col(sessionColumn)}, ${col(g.tier)}, ${col(g.action)}, ${col(g.satisfiedBy)}, ${col(g.expiresAt)}, ${col(g.emailProofId)})
    values (${accountId}, ${session.id}, 'a', ${action}, ${sql.param(gateChecks)}::uts.gate_check[], now() + interval '10 minutes',
      ${action === 'passkey_add' || action === 'method_add' ? currentCode : null})
    returning ${g.id}, ${g.expiresAt}
  `);
  await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.gate.passed',
    3001,
    99,
    'success',
    null,
    accountId,
    { action, tier: 'a', gateChecks, gatePassId: pass.id, ...actor }
  );
  return { outcome: 'opened', gatePassId: pass.id, expiresAt: new Date(pass.expires_at) };
}
