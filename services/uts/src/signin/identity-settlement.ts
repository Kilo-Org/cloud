import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  credentialRemovalFences,
  orgMemberships,
  orgSsoPolicies,
  pendingMailboxMoves,
  signInMethods,
  ssoConnections,
  ssoDomains,
} from '../db/schema';
import { recordBrowserSignIn } from '../notices/sign-in';
import { mailboxDomain } from '../subjects/credential-authority';
import type { AccountRefusal, SignedIn } from './providers/store';
import type { AuthMethod, NetworkContext } from './store';
import { claimAccountDeniedAudit } from './rate-store';
import { writeSignInAudit, writeSignInNotice } from './store-effects';

const now = sql<string>`now()`;

type Method = typeof signInMethods.$inferInsert;
type Provider = Method['provider'];
type Identity = {
  provider: Provider;
  subject: string;
  email: string | null;
  emailProven: boolean;
  connectionId: string | null;
};
type SessionInput = {
  environment: UtsEnvironment;
  network: NetworkContext;
  sessionTokenHash: Uint8Array;
};
type Result = { outcome: 'signed_in'; signedIn: SignedIn } | { outcome: AccountRefusal };
type Settlement =
  | { outcome: 'ok'; accountId: string; accountCreated: boolean; methodLinked: boolean }
  | { outcome: AccountRefusal };

export function dbInputError(sqlState: '22004' | '22023') {
  return new IdentityStoreError('permanent', {
    sqlState,
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

export function requireInputs(...values: unknown[]): void {
  if (values.some(value => value === undefined || value === null)) throw dbInputError('22004');
}

export const bytes = (value: Uint8Array) =>
  Buffer.from(value.buffer, value.byteOffset, value.byteLength);
export const col = ({ name }: { name: string }) => sql.identifier(name);

export function ssoDomain(email: string | null) {
  return sql<string>`split_part(${email}::text, '@', 2)`;
}

export async function ssoRequired(tx: UtsDb, email: string | null) {
  if (email === null) return false;
  const match = await tx
    .select({ orgId: ssoDomains.orgId })
    .from(ssoDomains)
    .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoDomains.orgId))
    .where(
      and(
        eq(ssoDomains.domain, ssoDomain(email)),
        eq(ssoDomains.status, 'verified'),
        eq(orgSsoPolicies.enforcement, 'required')
      )
    )
    .limit(1);
  return match.length !== 0;
}

export async function lockAccount(tx: UtsDb, accountId: string) {
  const [account] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for('no key update');
  return account !== undefined;
}

export async function lockMailbox(tx: UtsDb, email: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'uts.primary_email:' + email}, 0))`
  );
}

export async function accountSignInDenied(
  tx: UtsDb,
  environment: UtsEnvironment,
  accountId: string,
  reason: AccountRefusal,
  attributes: { method: AuthMethod | 'email'; provider?: Provider; passkeyId?: string }
) {
  if (await claimAccountDeniedAudit(tx, accountId)) {
    await writeSignInAudit(
      tx,
      environment,
      'ai.kilo.uts.sign_in.denied',
      3002,
      1,
      'denied',
      reason,
      accountId,
      { ...attributes, reason }
    );
  }
}

export async function openBrowserSession(
  tx: UtsDb,
  input: SessionInput,
  accountId: string,
  method: AuthMethod,
  attributes: Record<string, unknown>
) {
  const b = browserSessions;
  const { userAgent, clientIp, asn, country, city } = input.network;
  const tokenHash = bytes(input.sessionTokenHash);
  const { rows } = await tx.execute<{ id: string; auth_time: Date }>(sql`
    insert into ${b} (${col(b.accountId)}, ${col(b.tokenHash)}, ${col(b.authTime)}, ${col(b.amr)},
      ${col(b.idleExpiresAt)}, ${col(b.expiresAt)}, ${col(b.userAgent)}, ${col(b.clientIp)},
      ${col(b.asn)}, ${col(b.country)}, ${col(b.city)})
    values (${accountId}, ${tokenHash}, now(), array[${method}::uts.auth_method],
      now() + interval '14 days', now() + interval '30 days', ${userAgent}, ${clientIp}, ${asn}, ${country}, ${city})
    returning ${b.id}, ${b.authTime}
  `);
  await recordBrowserSignIn(tx, {
    id: rows[0].id,
    accountId,
    tokenHash,
    deviceKeyHash: null,
    amr: [method],
    userAgent,
    clientIp,
    asn,
    country,
    city,
  });
  await writeSignInAudit(
    tx,
    input.environment,
    'ai.kilo.uts.session.created',
    3002,
    1,
    'success',
    null,
    accountId,
    { method, sessionKind: 'browser', sessionId: rows[0].id, country, asn, ...attributes }
  );
  return { id: rows[0].id, authTime: new Date(rows[0].auth_time) };
}

async function insertMethod(tx: UtsDb, input: Omit<Method, 'lastUsedAt'>) {
  const m = signInMethods;
  const gate = input.gatePassId ?? null;
  const { rows } = await tx.execute<{ id: string }>(sql`
    insert into ${m} (${col(m.accountId)}, ${col(m.provider)}, ${col(m.providerSubject)},
      ${col(m.verifiedEmail)}, ${col(m.ssoConnectionId)}, ${col(m.gatePassId)}, ${col(m.lastUsedAt)})
    values (${input.accountId}, ${input.provider}, ${input.providerSubject}, ${input.verifiedEmail ?? null},
      ${input.ssoConnectionId ?? null}, ${gate}, case when ${gate}::uuid is null then now() end)
    returning ${m.id}
  `);
  return rows[0].id;
}

export async function addSignInMethod(
  tx: UtsDb,
  environment: UtsEnvironment,
  input: Omit<Method, 'lastUsedAt'>,
  linkedBy: string
) {
  const methodId = await insertMethod(tx, input);
  const auditId = await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.sign_in_method.linked',
    3001,
    99,
    'success',
    null,
    input.accountId,
    { methodId, provider: input.provider, linkedBy, gatePassId: input.gatePassId ?? null }
  );
  await writeSignInNotice(
    tx,
    input.accountId,
    'sign_in_method_changed',
    { change: 'added', provider: input.provider },
    auditId
  );
}

async function settleNewMethod(
  tx: UtsDb,
  environment: UtsEnvironment,
  identity: Identity,
  newAccountId: string
): Promise<Settlement> {
  const { email, provider, subject, emailProven, connectionId } = identity;
  if (email !== null) {
    await lockMailbox(tx, email);
    const pending = await tx
      .select({ subject: pendingMailboxMoves.subject })
      .from(pendingMailboxMoves)
      .where(eq(pendingMailboxMoves.primaryEmail, email))
      .limit(1);
    if (pending.length !== 0) return { outcome: 'link_required' };
  }
  if (newAccountId === '') return { outcome: 'account_missing' };
  if (email === null) return { outcome: 'email_required' };

  const ref = sql`sha256(convert_to(${'identity:' + provider + ':' + subject}, 'UTF8'))`;
  const fences = await tx
    .select({ subject: credentialRemovalFences.subject })
    .from(credentialRemovalFences)
    .innerJoin(accounts, eq(accounts.id, credentialRemovalFences.subject))
    .where(
      and(
        eq(accounts.primaryEmail, email),
        or(
          eq(credentialRemovalFences.targetRef, ref),
          eq(credentialRemovalFences.effectiveRef, ref)
        )
      )
    )
    .limit(1);
  if (fences.length !== 0) return { outcome: 'link_required' };
  if (!/^uts_[a-z2-7]{26}$/.test(newAccountId)) throw dbInputError('22023');

  const attributes = {
    method: provider === 'workos' ? 'sso' : provider === 'email' ? 'email' : 'oauth',
    provider,
  } as const;
  const required = await ssoRequired(tx, email);
  const holders = await tx
    .select({ id: accounts.id, status: accounts.status })
    .from(accounts)
    .where(eq(accounts.primaryEmail, email))
    .limit(2);
  const holder = holders.length === 1 ? holders[0] : undefined;
  if (provider !== 'workos' && required) {
    if (holder) await accountSignInDenied(tx, environment, holder.id, 'sso_required', attributes);
    return { outcome: 'sso_required' };
  }
  if (holders.length !== 0) {
    if (!holder) return { outcome: 'link_required' };
    if (provider === 'workos' ? !required : provider !== 'email' || !emailProven) {
      await accountSignInDenied(tx, environment, holder.id, 'link_required', attributes);
      return { outcome: 'link_required' };
    }
    if (holder.status !== 'active') {
      await accountSignInDenied(tx, environment, holder.id, 'account_blocked', attributes);
      return { outcome: 'account_blocked' };
    }
    await addSignInMethod(
      tx,
      environment,
      {
        accountId: holder.id,
        provider,
        providerSubject: subject,
        verifiedEmail: email,
        ssoConnectionId: connectionId,
      },
      provider === 'workos' ? 'sso_required_domain' : 'verified_email'
    );
    return { outcome: 'ok', accountId: holder.id, methodLinked: true, accountCreated: false };
  }
  if (!emailProven && provider !== 'workos') return { outcome: 'email_unverified' };

  await tx.execute(
    sql`insert into ${accounts} (${col(accounts.id)}, ${col(accounts.primaryEmail)}) values (${newAccountId}, ${email})`
  );
  await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.account.created',
    3001,
    1,
    'success',
    null,
    newAccountId,
    attributes
  );
  await insertMethod(tx, {
    accountId: newAccountId,
    provider,
    providerSubject: subject,
    verifiedEmail: email,
    ssoConnectionId: connectionId,
  });
  return { outcome: 'ok', accountId: newAccountId, accountCreated: true, methodLinked: false };
}

export async function signInWithMethod(
  tx: UtsDb,
  input: SessionInput,
  identity: Identity,
  method: AuthMethod,
  newAccountId: string,
  expectedAccount?: string
): Promise<Result> {
  const { environment } = input;
  const m = signInMethods;
  const matchingMethod = and(
    eq(m.provider, identity.provider),
    eq(m.providerSubject, identity.subject)
  );
  const [located] = await tx
    .select({ id: m.id, accountId: m.accountId })
    .from(m)
    .where(matchingMethod);
  if (expectedAccount !== undefined && located?.accountId !== expectedAccount)
    return { outcome: 'link_required' };
  let settled: Settlement;
  if (located) {
    await lockAccount(tx, located.accountId);
    const [known] = await tx
      .select({
        status: accounts.status,
        email: accounts.primaryEmail,
        ssoConnectionId: m.ssoConnectionId,
        verifiedEmail: m.verifiedEmail,
      })
      .from(m)
      .innerJoin(accounts, eq(accounts.id, m.accountId))
      .where(and(eq(m.id, located.id), eq(m.accountId, located.accountId), matchingMethod));
    if (!known) return { outcome: 'link_required' };
    if (expectedAccount !== undefined &&
      ((identity.provider === 'workos' && known.ssoConnectionId !== identity.connectionId) ||
        (identity.provider === 'email' && known.verifiedEmail !== identity.subject)))
      return { outcome: 'link_required' };
    const attributes = { method, provider: identity.provider };
    if (known.status !== 'active') {
      await accountSignInDenied(tx, environment, located.accountId, 'account_blocked', attributes);
      return { outcome: 'account_blocked' };
    }
    if (expectedAccount !== undefined && identity.provider === 'workos' &&
      !located.accountId.startsWith('uts_')) {
      const membership = orgMemberships;
      const connection = ssoConnections;
      const [current] = await tx.select({ orgId: membership.orgId }).from(membership)
        .innerJoin(connection, eq(membership.orgId, connection.orgId))
        .where(and(eq(membership.accountId, located.accountId), eq(membership.status, 'active'),
          eq(connection.id, sql`${identity.connectionId}`), eq(connection.status, 'active')));
      if (!current || identity.email === null || mailboxDomain(known.email) !== mailboxDomain(identity.email))
        return { outcome: 'sso_required' };
    }
    if (identity.provider !== 'workos' && (await ssoRequired(tx, known.email))) {
      await accountSignInDenied(tx, environment, located.accountId, 'sso_required', attributes);
      return { outcome: 'sso_required' };
    }
    await tx
      .update(m)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(m.id, located.id),
          or(isNull(m.lastUsedAt), lt(m.lastUsedAt, sql`now() - interval '1 hour'`))
        )
      );
    settled = {
      outcome: 'ok',
      accountId: located.accountId,
      accountCreated: false,
      methodLinked: false,
    };
  } else {
    settled = await settleNewMethod(tx, environment, identity, newAccountId);
  }
  if (settled.outcome !== 'ok') return settled;
  const { accountId, accountCreated, methodLinked } = settled;
  const session = await openBrowserSession(tx, input, accountId, method, {
    provider: identity.provider,
    accountCreated,
    methodLinked,
  });
  return {
    outcome: 'signed_in',
    signedIn: { sessionId: session.id, accountId, accountCreated, methodLinked },
  };
}
