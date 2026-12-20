import { and, eq, sql } from 'drizzle-orm';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  auditEvents,
  browserSessions,
  deviceSessions,
  emailCodes,
  knownNetworks,
  notices,
  passkeyCredentials,
  revocations,
  signInMethods,
  signInPendingSignups,
  signIns,
} from '../db/schema';
import { auditEventJson } from '../audit/write';
import { KNOWN_SIGN_IN_CONTEXT_DAYS } from '../notices/store';
import type { OrgAuthority, SsoAuthority } from '../sso-authority/ports';
import { proofMatches, ssoAuthorityForDomain } from '../sso-authority/ports';
import { mailboxDomain } from '../subjects/credential-authority';
import { browserSessionAbsoluteInterval, browserSessionIdleInterval } from '../bff/session-queries';
import type { AccountRefusal, SignedIn } from './providers/store';
import type { AuthMethod, NetworkContext } from './store';
import { claimAccountDeniedAudit } from './rate-store';
import { writeSignInAudit, writeSignInNotice } from './store-effects';

type Method = typeof signInMethods.$inferInsert;
type Provider = Method['provider'];
type Identity = {
  provider: Provider;
  subject: string;
  email: string | null;
  connectionId: string | null;
  /** The WorkOS organization the profile named; null for every other provider. */
  workosOrganizationId: string | null;
};
export type ProviderSessionBinding = {
  issuer: string;
  clientId: string;
  sid: string;
};

type SessionInput = {
  environment: UtsEnvironment;
  network: NetworkContext;
  sessionTokenHash: Uint8Array;
  providerSession?: ProviderSessionBinding;
};
type Result = { outcome: 'signed_in'; signedIn: SignedIn } | { outcome: AccountRefusal };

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
  if (email === null) return '';
  const at = email.lastIndexOf('@');
  return at === -1 ? '' : email.slice(at + 1).toLowerCase();
}

/** A live authority read that failed: the caller may retry the whole request. */
export function authorityUnavailable() {
  return new IdentityStoreError('retryable', {
    sqlState: '40001',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

/**
 * Whether the organization whose policy holds `email`'s domain requires SSO, read from the live
 * authority before the caller's transaction. A failed read throws retryable, and a policy the
 * authority refuses to apply (`misconfigured`) requires SSO too: a domain whose organization
 * demands it is never admitted a weaker method because the provider side is broken.
 */
export async function ssoRequiredForDomain(
  sso: SsoAuthority | null,
  email: string | null
): Promise<boolean> {
  return email === null ? false : requiresSso(await liveDomainAuthority(sso, email));
}

async function liveDomainAuthority(sso: SsoAuthority | null, email: string) {
  if (sso === null) throw authorityUnavailable();
  const authority = await ssoAuthorityForDomain(sso, ssoDomain(email));
  if (authority.kind === 'unavailable') throw authorityUnavailable();
  return authority;
}

function requiresSso(authority: OrgAuthority) {
  if (authority.kind === 'misconfigured') return true;
  return authority.kind === 'ok' && authority.enforcement === 'required';
}

/**
 * The SSO admission a sign-in carried into its transaction: the account whose primary email
 * domain the pre-transaction read checked, and whether that domain's organization requires SSO.
 * The transaction re-reads the account under its lock and refuses when the domain changed, so a
 * concurrent mailbox change never signs in on the stale pre-lock decision.
 */
export type SsoDecision = {
  /** The account whose primary email domain was checked; null when no account matched. */
  checkedAccountId: string | null;
  /** That account's primary email domain, lower case; '' when it holds none. */
  checkedDomain: string;
  /** Whether the organization whose policy holds that domain requires SSO. */
  required: boolean;
  /**
   * The live authority of that domain's organization when it requires SSO: a WorkOS sign-in is
   * that organization's SSO only through its own WorkOS organization and connection.
   */
  domainAuthority?: OrgAuthority;
};

/**
 * The explicit sign-in admission for an imported account, read from Web before the transaction:
 * `member` holds an active membership, `invited` holds a live WorkOS restoration invitation
 * newer than any removal (the session it opens carries `restorationInvite` and no membership),
 * `denied` refuses, and `unavailable` refuses with a retry: a removed member must never keep
 * signing in through an identity provider that still accepts them.
 */
export type MembershipCheck =
  | { kind: 'member' }
  | { kind: 'invited' }
  | { kind: 'denied' }
  | { kind: 'unavailable' };

/** The sign-in an SSO gate applies to: the account it would open a session for, however found. */
export type SignInSubject =
  | { kind: 'method'; provider: Provider; subject: string }
  | { kind: 'email_code'; emailHash: Uint8Array }
  | { kind: 'email_link'; linkHash: Uint8Array }
  | { kind: 'passkey'; passkeyId: string }
  | { kind: 'signup'; id: string };

/**
 * The account a sign-in would open a session for, and its primary email, read before the caller's
 * transaction: the account and address the organization SSO policy applies to. Null when no
 * account matches, which every caller treats as no policy to apply.
 */
async function signInAccount(
  db: UtsDb,
  subject: SignInSubject
): Promise<{ id: string; email: string | null } | null> {
  const m = signInMethods;
  const ofMethod = async (provider: Provider, methodSubject: string) => {
    const [row] = await db
      .select({ id: accounts.id, email: accounts.primaryEmail })
      .from(m)
      .innerJoin(accounts, eq(accounts.id, m.accountId))
      .where(and(eq(m.provider, provider), eq(m.providerSubject, methodSubject)));
    return row ?? null;
  };
  switch (subject.kind) {
    case 'method':
      return await ofMethod(subject.provider, subject.subject);
    case 'email_code':
    case 'email_link': {
      const hash = subject.kind === 'email_code' ? subject.emailHash : subject.linkHash;
      const [row] = await db
        .select({ email: emailCodes.email })
        .from(emailCodes)
        .where(
          and(
            eq(
              subject.kind === 'email_code' ? emailCodes.emailHash : emailCodes.linkHash,
              bytes(hash)
            ),
            eq(emailCodes.purpose, 'sign_in')
          )
        )
        .orderBy(sql`${emailCodes.createdAt} desc`)
        .limit(1);
      return row?.email == null ? null : await ofMethod('email', row.email);
    }
    case 'passkey': {
      const [row] = await db
        .select({ id: accounts.id, email: accounts.primaryEmail })
        .from(passkeyCredentials)
        .innerJoin(accounts, eq(accounts.id, passkeyCredentials.accountId))
        .where(eq(passkeyCredentials.id, subject.passkeyId));
      return row ?? null;
    }
    case 'signup': {
      const [row] = await db
        .select({ provider: signInPendingSignups.provider, subject: signInPendingSignups.subject })
        .from(signInPendingSignups)
        .where(eq(signInPendingSignups.id, subject.id));
      return row === undefined ? null : await ofMethod(row.provider, row.subject);
    }
  }
}

/**
 * The SSO admission of the sign-in account, resolved from the live authority before the caller's
 * transaction: the account and domain it checked, and whether that domain's organization requires
 * SSO. A failed authority read throws retryable, so a sign-in method the organization may refuse
 * never runs on a guess.
 */
export async function ssoDecisionForAccount(
  sso: SsoAuthority | null,
  account: { id: string; email: string | null } | null
): Promise<SsoDecision> {
  if (account === null) return { checkedAccountId: null, checkedDomain: '', required: false };
  const domain = ssoDomain(account.email);
  if (domain === '' || account.email === null)
    return { checkedAccountId: account.id, checkedDomain: domain, required: false };
  const domainAuthority = await liveDomainAuthority(sso, account.email);
  return {
    checkedAccountId: account.id,
    checkedDomain: domain,
    required: requiresSso(domainAuthority),
    domainAuthority,
  };
}

export async function ssoRequiredForSignIn(
  db: UtsDb,
  sso: SsoAuthority | null,
  subject: SignInSubject
): Promise<SsoDecision> {
  return ssoDecisionForAccount(sso, await signInAccount(db, subject));
}

export async function lockAccount(tx: UtsDb, accountId: string) {
  const [account] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for('no key update');
  return account !== undefined;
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
  attributes: Record<string, unknown>,
  touchMethodId?: string
) {
  const b = browserSessions;
  const { userAgent, clientIp, asn, country, city } = input.network;
  const tokenHash = bytes(input.sessionTokenHash);
  const providerSession = input.providerSession;
  const details = JSON.stringify({
    sessionKind: 'browser',
    deviceKind: 'browser',
    country: country ?? undefined,
    city: city ?? undefined,
    methods: [method],
  });
  const eventId = crypto.randomUUID();
  const auditInput = {
    environment: input.environment,
    type: 'ai.kilo.uts.session.created',
    classUid: 3002,
    activityId: 1,
    outcome: 'success',
    outcomeDetail: null,
    accountId,
    attributes,
  };
  const auditAttributes = sql`${JSON.stringify({ method, sessionKind: 'browser', country, asn })}::jsonb
    || jsonb_build_object('sessionId', new_session.id) || ${JSON.stringify(attributes)}::jsonb`;
  const touchMethod =
    touchMethodId === undefined
      ? sql``
      : sql`,
    method_touch AS (
      update ${signInMethods}
      set ${col(signInMethods.lastUsedAt)} = now()
      where ${col(signInMethods.id)} = ${touchMethodId}
        and ${col(signInMethods.accountId)} = ${accountId}
        and exists (select 1 from new_session)
      returning 1
    )`;
  // Every caller holds `lockAccount`, so the session insert sees a revocation that committed while
  // the sign-in waited. Its `revoked_before` is later than this transaction's `now()`, the new
  // session's `auth_time`, so the session would be born revoked: no row is inserted, every
  // downstream CTE is gated on the session row, and the caller retries in a fresh transaction.
  // The session, sign-in history, notice, optional method touch, and audit event then commit in
  // one statement, keeping the account and method row locks short. The prune probe sees the
  // statement's snapshot, excluding the row just inserted, and fires one row early so concurrent
  // sign-ins still prune.
  const { rows } = await tx.execute<{
    id: string;
    auth_time: Date;
    needs_prune: boolean;
  }>(sql`
    with new_session as (
      insert into ${b} (${col(b.accountId)}, ${col(b.tokenHash)}, ${col(b.authTime)}, ${col(b.amr)},
        ${col(b.idleExpiresAt)}, ${col(b.expiresAt)}, ${col(b.userAgent)}, ${col(b.clientIp)},
        ${col(b.asn)}, ${col(b.country)}, ${col(b.city)}, ${col(b.providerIssuer)},
        ${col(b.providerClientId)}, ${col(b.providerSid)})
      select ${accountId}, ${tokenHash}, now(), array[${method}::uts.auth_method],
        now() + ${browserSessionIdleInterval}, now() + ${browserSessionAbsoluteInterval}, ${userAgent}, ${clientIp}, ${asn}, ${country}, ${city},
        ${providerSession?.issuer ?? null}, ${providerSession?.clientId ?? null}, ${providerSession?.sid ?? null}
      from ${accounts} as a
      where a.${col(accounts.id)} = ${accountId}
        and (a.${col(accounts.revokedBefore)} is null or a.${col(accounts.revokedBefore)} < now())
        and not exists (
          select 1 from ${revocations} as r
          where r.${col(revocations.kind)} = 'subject'
            and r.${col(revocations.subjectId)} = a.${col(accounts.id)}
            and r.${col(revocations.revokedBefore)} >= now()
        )
      returning ${b.id}, ${b.authTime}
    ),
    baseline as (
      select (
        exists (select 1 from ${knownNetworks} where account_id = ${accountId})
        or exists (select 1 from ${signIns} where account_id = ${accountId})
        or exists (select 1 from ${deviceSessions}
          where account_id = ${accountId} and status = 'active' and id <> new_session.id)
        or exists (select 1 from ${b}
          where account_id = ${accountId} and status = 'active' and id <> new_session.id)
      ) as known,
      case
        when ${asn}::integer is not null then 'as' || ${asn}::integer
        when ${clientIp}::inet is not null then 'net:' ||
          network(set_masklen(${clientIp}::inet, case family(${clientIp}::inet) when 4 then 24 else 48 end))::text
      end as network_key
      from new_session
    ),
    known_network as (
      insert into ${knownNetworks} as known (account_id, network_key, first_seen_at, last_seen_at)
      select ${accountId}, baseline.network_key, now(), now()
      from baseline
      where baseline.network_key is not null
      on conflict (account_id, network_key) do update set
        last_seen_at = now(),
        first_seen_at = case when known.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
          then now() else known.first_seen_at end
      returning first_seen_at = now() as fresh
    ),
    network_new as (
      select exists (select 1 from known_network where fresh) as fresh
    ),
    new_notice as (
      insert into ${notices} (account_id, kind, details)
      select ${accountId}, 'new_device_network', ${details}::jsonb
      from baseline, network_new
      where baseline.known and network_new.fresh
      returning id
    ),
    inserted_sign_in as (
      insert into ${signIns} (
        account_id, session_kind, browser_session_id, device_session_id, amr,
        device_label, platform, client_ip, asn, country, city, new_device, new_network, notice_id
      )
      select
        ${accountId}, 'browser', new_session.id, null,
        array[${method}::uts.auth_method], nullif(left(${userAgent}, 128), ''), null,
        ${clientIp}, ${asn}, ${country}, ${city},
        true, network_new.fresh, (select id from new_notice)
      from new_session, network_new
      returning 1
    ),
    audit_insert as (
      insert into ${auditEvents} (event_id, event_type, account_id, event)
      select ${eventId}, ${auditInput.type}, ${accountId},
        ${auditEventJson(eventId, auditInput, auditAttributes)}
      from new_session
    )${touchMethod}
    select new_session.id, new_session.auth_time,
      exists (
        select 1 from ${signIns}
        where ${col(signIns.accountId)} = ${accountId}
        offset 48 limit 1
      ) as needs_prune
    from new_session
  `);
  const row = rows[0];
  if (row === undefined) throw authorityUnavailable();
  if (row.needs_prune === true) {
    await tx.execute(sql`
      DELETE FROM ${signIns} WHERE id IN (
        SELECT id FROM ${signIns} WHERE account_id = ${accountId}
        ORDER BY signed_in_at DESC, id DESC OFFSET 50
      )
    `);
  }
  return { id: row.id, authTime: new Date(row.auth_time) };
}

async function insertMethod(tx: UtsDb, input: Omit<Method, 'lastUsedAt'>, flowHash: Uint8Array) {
  const m = signInMethods;
  const gate = input.gatePassId ?? null;
  // A live method names its WorkOS connection by the provider's own id; UTS holds no connection
  // mirror, so there is no local uuid to store beside it.
  const { rows } = await tx.execute<{ id: string }>(sql`
    insert into ${m} (${col(m.accountId)}, ${col(m.provider)}, ${col(m.providerSubject)},
      ${col(m.verifiedEmail)}, ${col(m.workosConnectionId)},
      ${col(m.gatePassId)}, ${col(m.lastUsedAt)}, ${col(m.providerFlowHash)})
    values (${input.accountId}, ${input.provider}, ${input.providerSubject}, ${input.verifiedEmail ?? null},
      ${input.workosConnectionId ?? null}, ${gate}, case when ${gate}::uuid is null then now() end,
      ${bytes(flowHash)})
    returning ${m.id}
  `);
  return rows[0].id;
}

export async function addSignInMethod(
  tx: UtsDb,
  environment: UtsEnvironment,
  input: Omit<Method, 'lastUsedAt'>,
  flowHash: Uint8Array
) {
  const methodId = await insertMethod(tx, input, flowHash);
  const auditId = await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.sign_in_method.linked',
    3001,
    99,
    'success',
    null,
    input.accountId,
    { methodId, provider: input.provider, linkedBy: 'gate_pass', gatePassId: input.gatePassId }
  );
  await writeSignInNotice(
    tx,
    input.accountId,
    'sign_in_method_changed',
    { change: 'added', provider: input.provider },
    auditId
  );
}

export async function signInWithMethod(
  tx: UtsDb,
  input: SessionInput & { recoveryObservedAt?: string },
  identity: Identity,
  method: AuthMethod,
  expectedAccount: string | undefined,
  sso: SsoDecision,
  authority: OrgAuthority | null,
  membership: MembershipCheck | null
): Promise<Result> {
  const { environment } = input;
  const m = signInMethods;
  const matchingMethod = and(
    eq(m.provider, identity.provider),
    eq(m.providerSubject, identity.subject)
  );
  const recoveryObservedAt = input.recoveryObservedAt;
  // Locate the method, lock both rows in accounts-then-methods order, and read every field the
  // settlement needs in one statement. A recovery cutoff is evaluated in the projection so an
  // earlier OAuth recovery proof surviving an account reset is a link refusal, not a missing
  // account.
  const [known] = await tx
    .select({
      id: m.id,
      accountId: accounts.id,
      status: accounts.status,
      email: accounts.primaryEmail,
      workosConnectionId: m.workosConnectionId,
      verifiedEmail: m.verifiedEmail,
      importedAt: accounts.importedAt,
      recoveryAllowed:
        recoveryObservedAt === undefined
          ? sql<boolean>`true`
          : sql<boolean>`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${recoveryObservedAt}::timestamptz)`,
      touchLastUsedAt: sql<boolean>`(${m.lastUsedAt} is null or ${m.lastUsedAt} < now() - interval '1 hour')`,
    })
    .from(accounts)
    .innerJoin(m, eq(m.accountId, accounts.id))
    .where(matchingMethod)
    .for('no key update');
  if (!known) return { outcome: 'account_missing' };
  const { accountId } = known;
  if (expectedAccount !== undefined && accountId !== expectedAccount)
    return { outcome: 'link_required' };
  if (
    !known.recoveryAllowed ||
    (identity.provider === 'workos' && known.workosConnectionId !== identity.connectionId) ||
    (identity.provider === 'email' && known.verifiedEmail !== identity.subject)
  )
    return { outcome: 'link_required' };
  const attributes = { method, provider: identity.provider };
  if (known.status !== 'active') {
    await accountSignInDenied(tx, environment, accountId, 'account_blocked', attributes);
    return { outcome: 'account_blocked' };
  }
  if (known.importedAt !== null && identity.provider === 'workos') {
    if (
      !proofMatches(authority ?? { kind: 'absent' }, {
        connection: identity.connectionId,
        organization: identity.workosOrganizationId,
      }) ||
      identity.email === null ||
      mailboxDomain(known.email) !== mailboxDomain(identity.email)
    )
      return { outcome: 'sso_required' };
    // A WorkOS identity provider keeps accepting a person the organization removed. The live
    // organization list is the authority, read before this transaction: no active membership
    // means no session, and a list that could not be read is a retry.
    if (membership === null || membership.kind === 'unavailable') throw authorityUnavailable();
    if (membership.kind === 'denied') {
      await accountSignInDenied(tx, environment, accountId, 'sso_required', attributes);
      return { outcome: 'sso_required' };
    }
  }
  // The policy decision was read before the lock. The account's mailbox is the gate, so its
  // current domain proves the decision still applies; a change (or an account the read did not
  // find) is a retry, never an admission on the stale answer. A WorkOS sign-in checks it too, so a
  // `required: false` read before a concurrent mailbox move never skips the check below.
  if (sso.checkedAccountId !== accountId || ssoDomain(known.email) !== sso.checkedDomain)
    throw authorityUnavailable();
  if (identity.provider === 'workos' && sso.required) {
    // The account's primary domain requires SSO: only an identity from that organization's own
    // WorkOS organization and connection is its SSO. A WorkOS identity linked through another
    // organization's connection is not.
    if (
      !proofMatches(sso.domainAuthority ?? { kind: 'absent' }, {
        connection: identity.connectionId,
        organization: identity.workosOrganizationId,
      })
    ) {
      await accountSignInDenied(tx, environment, accountId, 'sso_required', attributes);
      return { outcome: 'sso_required' };
    }
  }
  if (identity.provider !== 'workos' && sso.required) {
    await accountSignInDenied(tx, environment, accountId, 'sso_required', attributes);
    return { outcome: 'sso_required' };
  }
  const accountCreated = false;
  const methodLinked = false;
  const session = await openBrowserSession(
    tx,
    input,
    accountId,
    method,
    {
      provider: identity.provider,
      accountCreated,
      methodLinked,
      ...(membership?.kind === 'invited' ? { restorationInvite: true } : {}),
    },
    known.touchLastUsedAt ? known.id : undefined
  );

  return {
    outcome: 'signed_in',
    signedIn: {
      sessionId: session.id,
      accountId,
      accountCreated,
      methodLinked,
      authTime: session.authTime,
      amr: [method],
    },
  };
}
