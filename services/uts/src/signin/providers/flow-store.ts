import { UTS_SIGN_IN_FLOW_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import type { UtsDb } from '../../db/client';
import { accounts, browserSessions, gatePasses, signInFlows, signInMethods } from '../../db/schema';
import { subjectNotRevoked } from '../../bff/session-queries';
import {
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type SsoAuthority,
  browserSessionProofMatches,
  ssoAuthorityForConnection,
  ssoAuthorityForDomain,
} from '../../sso-authority/ports';
import { lockOrganizationAuthorityShared } from '../../subjects/authority-locks';
import {
  assertAuthorityFence,
  localSsoActivation,
  orgAuthorityUnavailable,
  selectedCliOrgAuthority,
} from '../../subjects/selected-sso';
import { readDeviceRenewal } from '../device/continuation';
import {
  addSignInMethod,
  bytes,
  col,
  lockAccount,
  requireInputs,
  signInWithMethod,
  ssoDomain,
} from '../identity-settlement';
import { lockReplacedSession } from '../../bff/session-end';
import { auditSessionGateRefusal, liveBrowserSession } from '../passkey/store';
import { claimAccountDeniedAudit } from '../rate-store';
import { writeSignInAudit } from '../store-effects';
import { loggedOutUpstream } from './backchannel-logout-markers';
import type {
  ClaimWebLinkInput,
  ClaimWebLinkResult,
  CompleteFlowInput,
  CompleteFlowResult,
  StartFlowInput,
  StartFlowResult,
} from './store';

const now = sql<string>`now()`;
const f = signInFlows;
const g = gatePasses;

/**
 * The live link session a flow or handoff names, read FOR SHARE once the account is locked, with
 * the subject-revocation fence: a sign-out, revocation, expiry or blocked account between the
 * handoff and this statement refuses the link.
 */
async function liveLinkSession(tx: UtsDb, sessionId: string, accountId: string) {
  const b = browserSessions;
  const [live] = await tx
    .select({
      id: b.id,
      accountId: b.accountId,
      importedAt: accounts.importedAt,
      ssoConnectionId: b.ssoConnectionId,
      ssoOrganizationId: b.ssoOrganizationId,
    })
    .from(b)
    .innerJoin(accounts, eq(accounts.id, b.accountId))
    .where(
      and(
        eq(b.id, sessionId),
        eq(b.accountId, accountId),
        eq(b.status, 'active'),
        gt(b.idleExpiresAt, now),
        gt(b.expiresAt, now),
        eq(accounts.status, 'active'),
        subjectNotRevoked(tx, b.accountId, b.createdAt)
      )
    )
    .for('share');
  return live;
}

function linkPass(id: string, accountId: string, sessionId: string) {
  return and(
    eq(g.id, id),
    eq(g.accountId, accountId),
    eq(g.browserSessionId, sessionId),
    eq(g.tier, 'a'),
    eq(g.action, 'method_add'),
    eq(g.status, 'open'),
    gt(g.expiresAt, now)
  );
}

/** What a started flow records about the organization — and the connection — it belongs to. */
export type SsoFlowConnection = { appOrganizationId: string; workosConnectionId: string };

function flowConnectionOf(authority: OrgAuthority): SsoFlowConnection | undefined {
  return authority.kind === 'ok' && authority.workosConnectionId !== null
    ? {
        appOrganizationId: authority.appOrganizationId,
        workosConnectionId: authority.workosConnectionId,
      }
    : undefined;
}

/**
 * The one connection the organization whose policy holds `domain` offers. The SSO start and the
 * sign-in page's address dispatch both read it; an organization with no policy that claims the
 * domain, or with more than one connection, answers nothing.
 */
export async function ssoConnectionOf(
  sso: SsoAuthority,
  domain: string | null
): Promise<SsoFlowConnection | undefined> {
  if (domain === null) return undefined;
  return flowConnectionOf(await ssoAuthorityForDomain(sso, domain));
}

/** The connection an IdP-initiated sign-in names, as its confirmation card shows it. */
export type SsoConnectionCard = {
  connectionId: string;
  /** The organization's WorkOS organization; the card is never shown without one. */
  organizationId: string;
  /** The organization's verified domains, ascending; never empty for a served connection. */
  domains: string[];
  appOrganizationId: string;
};

/**
 * The card of an IdP-initiated sign-in's connection from an authority already read: a live
 * connection whose organization's policy the authority serves, with a WorkOS organization and at
 * least one verified domain. Undefined for a connection this issuer must not offer.
 */
export function ssoConnectionCardOf(
  connectionId: string,
  authority: OrgAuthority
): SsoConnectionCard | undefined {
  if (
    authority.kind !== 'ok' ||
    authority.verifiedDomains.length === 0 ||
    !authority.workosConnectionIds.includes(connectionId)
  )
    return undefined;
  return {
    connectionId,
    organizationId: authority.workosOrganizationId,
    domains: [...authority.verifiedDomains].sort(),
    appOrganizationId: authority.appOrganizationId,
  };
}

/**
 * The card of an IdP-initiated sign-in's connection, read live from the authority. Undefined for a
 * connection this issuer must not offer.
 */
export async function ssoConnectionCard(
  sso: SsoAuthority,
  connectionId: string
): Promise<SsoConnectionCard | undefined> {
  return ssoConnectionCardOf(connectionId, await ssoAuthorityForConnection(sso, connectionId));
}

/**
 * How the sign-in page's address dispatch sends `domain` (src/signin/email/routes.ts): only an
 * organization whose policy requires SSO starts it at once, and an organization whose policy
 * enforces it optionally offers the choice. A domain no policy claims keeps the email sign-in as
 * the only way in.
 */
export type SsoDispatch = 'none' | 'optional' | 'sso' | 'unavailable';

export async function ssoDispatchOf(sso: SsoAuthority, domain: string): Promise<SsoDispatch> {
  const authority = await ssoAuthorityForDomain(sso, domain);
  if (authority.kind === 'unavailable') return 'unavailable';
  if (authority.kind !== 'ok') return 'none';
  return authority.enforcement === 'required' ? 'sso' : 'optional';
}

/**
 * Whether the authority the start just resolved still shows exactly the organization and verified
 * domains the confirmation card named. A connection that lost either, gained another, was
 * disabled, whose policy was turned off, or was reassigned to another organization is no longer
 * the authority the employee confirmed.
 */
export function stillConfirmed(
  authority: OrgAuthority,
  confirmed: { organizationId: string; domains: readonly string[] }
): boolean {
  if (authority.kind !== 'ok') return false;
  const domains = [...authority.verifiedDomains].sort();
  return (
    authority.workosOrganizationId === confirmed.organizationId &&
    domains.length === confirmed.domains.length &&
    domains.every((domain, index) => domain === confirmed.domains[index])
  );
}

export async function startFlow(
  tx: UtsDb,
  input: StartFlowInput,
  authority: OrgAuthority | null,
  cliAuthority: OrgAuthorityAnswer | null
): Promise<StartFlowResult> {
  let connection:
    | {
        appOrganizationId: string;
        workosConnectionId: string;
        workosOrganizationId: string | null;
      }
    | undefined;
  const cliOrgSso = input.intent.kind === 'sign_in' ? input.intent.cliOrgSso : undefined;
  if (cliOrgSso !== undefined) {
    if (input.provider !== 'workos') return { outcome: 'sso_changed' };
    const source = await cliOrgSsoSource(tx, cliOrgSso, cliAuthority);
    if (!source) return { outcome: 'sso_changed' };
    connection = {
      // The flow records the policy source that owns the connection: a child organization that
      // inherits its parent's policy names the parent here, while the child stays bound on the
      // continuation and the live membership check.
      appOrganizationId: source.authority.appOrganizationId,
      workosConnectionId: source.authority.connection,
      workosOrganizationId: source.authority.organization,
    };
  } else if (input.provider === 'workos') {
    // A failed live read is not an absence: the caller answers retryably instead of telling the
    // employee their domain has no connection.
    if (authority?.kind === 'unavailable') return { outcome: 'sso_unavailable' };
    if (authority === null || authority.kind !== 'ok') return { outcome: 'no_sso_connection' };
    const target =
      input.ssoConnectionId === null
        ? flowConnectionOf(authority)
        : authority.workosConnectionIds.includes(input.ssoConnectionId)
          ? {
              appOrganizationId: authority.appOrganizationId,
              workosConnectionId: input.ssoConnectionId,
            }
          : undefined;
    if (target === undefined) return { outcome: 'no_sso_connection' };
    connection = {
      appOrganizationId: target.appOrganizationId,
      workosConnectionId: target.workosConnectionId,
      workosOrganizationId: authority.workosOrganizationId,
    };
    // The card named the organization and domains the employee saw. A sync that changed either
    // meanwhile is no longer the authority they confirmed, so the caller shows the card again.
    if (input.ssoConfirmed !== null && !stillConfirmed(authority, input.ssoConfirmed)) {
      await lockOrganizationAuthorityShared(tx, authority.appOrganizationId);
      return { outcome: 'sso_changed' };
    }
  }
  let sessionId: string | null = null;
  let gatePassId: string | null = null;
  if (input.intent.kind === 'web_link') {
    if (input.provider === 'workos') return { outcome: 'gate_required' };
    const { accountId } = input.intent;
    if (!(await lockAccount(tx, accountId))) return { outcome: 'no_session' };
    // Require the starting browser's own issuer session cookie to name the exact live session and
    // account inside the sealed handoff, preventing forced account-linking (OAuth link CSRF).
    const cookieSession = await liveBrowserSession(tx, input.intent.sessionTokenHash);
    if (
      !cookieSession ||
      cookieSession.id !== input.intent.sessionId ||
      cookieSession.accountId !== accountId
    ) {
      return { outcome: 'no_session' };
    }
    const live = await liveLinkSession(tx, input.intent.sessionId, accountId);
    if (!live) return { outcome: 'no_session' };
    // The handoff's pass, still open and locked through the insert. A handoff starts one flow
    // only: any flow already stored for the pass (issued or spent) means the handoff was used,
    // so a copied link-start URL can never start a second link on the same pass.
    const pass = await tx
      .select({ id: g.id })
      .from(g)
      .where(linkPass(input.intent.gatePassId, live.accountId, live.id))
      .for('update');
    const used = await tx
      .select({ stateHash: f.stateHash })
      .from(f)
      .where(eq(f.gatePassId, input.intent.gatePassId))
      .limit(1);
    if (pass.length === 0 || used.length !== 0) return { outcome: 'gate_required' };
    sessionId = live.id;
    gatePassId = input.intent.gatePassId;
  } else if (input.intent.kind === 'link') {
    const live = await liveBrowserSession(tx, input.intent.sessionTokenHash);
    if (!live) return { outcome: 'no_session' };
    // The pass row is locked through the insert, so concurrent starts on one pass run one at a
    // time and the supersession below leaves exactly one issued flow.
    const pass = await tx
      .select({ id: g.id })
      .from(g)
      .where(linkPass(input.intent.gatePassId, live.accountId, live.id))
      .for('update');
    if (pass.length === 0) {
      await auditSessionGateRefusal(
        tx,
        input.environment,
        live,
        'method_add',
        'tier A pass required'
      );
      return { outcome: 'gate_required' };
    }
    sessionId = live.id;
    gatePassId = input.intent.gatePassId;
    // One gate pass keeps at most one issued link flow: a new start spends the earlier ones, so
    // repeated starts on one pass cannot pile up rows. A flow another transaction holds is being
    // completed, which spends it and then this pass: skipping it, instead of waiting, keeps the
    // completion's flow-then-pass lock order from meeting this start's pass-then-flow order.
    const superseded = tx
      .select({ stateHash: f.stateHash })
      .from(f)
      .where(and(eq(f.gatePassId, gatePassId), eq(f.status, 'issued')))
      .for('update', { skipLocked: true });
    await tx
      .update(f)
      .set({ status: 'consumed', consumedAt: now })
      .where(inArray(f.stateHash, superseded));
  }
  // The marker binds this flow to its session and its grants locally; it is compared only against
  // other UTS rows. No WorkOS flow writes one of its own: a CLI flow carries the marker its
  // preflight answered only for its own start check, never into this row.
  await tx.execute(sql`
    insert into ${f} (${col(f.stateHash)}, ${col(f.provider)}, ${col(f.binderHash)}, ${col(f.intent)},
      ${col(f.linkSessionId)}, ${col(f.gatePassId)},
      ${col(f.workosConnectionId)}, ${col(f.workosOrganizationId)}, ${col(f.appOrganizationId)},
      ${col(f.selectedSsoActivation)}, ${col(f.returnTo)}, ${col(f.expiresAt)})
    values (${bytes(input.stateHash)}, ${input.provider}, ${bytes(input.binderHash)}, ${input.intent.kind === 'sign_in' ? 'sign_in' : 'link'},
      ${sessionId}, ${gatePassId}, ${connection?.workosConnectionId ?? null},
      ${connection?.workosOrganizationId ?? null}, ${connection?.appOrganizationId ?? null},
      ${null}, ${input.returnTo}, now() + make_interval(secs => ${UTS_SIGN_IN_FLOW_LIFETIME_SECONDS}))
  `);
  return { outcome: 'started', workosConnectionId: connection?.workosConnectionId ?? null };
}

async function cliOrgSsoSource(
  tx: UtsDb,
  binding: NonNullable<CompleteFlowInput['cliOrgSso']>,
  cliAuthority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
) {
  const initial = await liveBrowserSession(tx, binding.sessionTokenHash, sessionSso);
  if (initial?.id !== binding.sessionId) return;
  // Lock the account, then re-read the session under the lock: a sign-out or subject
  // revocation that committed between the first read and this lock must not let the
  // completion land afterward.
  if (!(await lockAccount(tx, initial.accountId))) return;
  await assertAuthorityFence(tx, initial.accountId, cliAuthority);
  const live = await liveBrowserSession(tx, binding.sessionTokenHash, sessionSso, true);
  if (!live || live.id !== initial.id || live.accountId !== initial.accountId) return;
  const authority = selectedCliOrgAuthority(cliAuthority);
  if (authority.kind !== 'required') return;
  // A session that already proved this organization answers its own marker; the start must echo
  // exactly that (its local derived marker when the flow pinned none). Before the session proves
  // it, the marker comes from the signed continuation the preflight answered: a PR 2b local marker
  // or a PR 2a mirror marker both stand, and the flow row keeps neither (the pin trigger decides).
  if (
    live.ssoConnectionId === authority.connection &&
    live.ssoOrganizationId === authority.organization
  ) {
    const marker = live.selectedSsoActivation ?? localSsoActivation(live.id, binding.orgId);
    if (binding.activation !== marker) return;
  }
  return { accountId: live.accountId, authority };
}

function liveFlow(state: Uint8Array, binder: Uint8Array, provider: CompleteFlowInput['provider']) {
  return and(
    eq(f.stateHash, bytes(state)),
    eq(f.binderHash, bytes(binder)),
    eq(f.provider, provider),
    eq(f.status, 'issued'),
    gt(f.expiresAt, now)
  );
}

export async function readFlow(
  db: UtsDb,
  state: Uint8Array,
  binder: Uint8Array,
  provider: CompleteFlowInput['provider']
) {
  const [flow] = await db
    .select({
      intent: f.intent,
      returnTo: f.returnTo,
      connection: f.workosConnectionId,
      organization: f.workosOrganizationId,
      appOrganizationId: f.appOrganizationId,
      createdAt: f.createdAt,
    })
    .from(f)
    .where(liveFlow(state, binder, provider));
  if (flow === undefined) return null;
  return { ...flow, startedAt: new Date(flow.createdAt) };
}

/**
 * Counts one provider code exchange of a live flow before its callback asks the provider; false
 * once the flow counted two or is no longer live. Only `exchange_attempts` changes, by one, as the
 * `sign_in_flow_exchange_attempts` trigger allows.
 */
export async function reserveExchangeAttempt(
  db: UtsDb,
  state: Uint8Array,
  binder: Uint8Array,
  provider: CompleteFlowInput['provider']
): Promise<boolean> {
  const counted = await db
    .update(f)
    .set({ exchangeAttempts: sql`${f.exchangeAttempts} + 1` })
    .where(and(liveFlow(state, binder, provider), lt(f.exchangeAttempts, 2)))
    .returning({ exchangeAttempts: f.exchangeAttempts });
  return counted.length !== 0;
}

/** Spends a live flow without a sign-in; a flow already spent or expired stays as it is. */
export async function consumeFlow(
  tx: UtsDb,
  state: Uint8Array,
  binder: Uint8Array,
  provider: CompleteFlowInput['provider'],
  intent?: 'sign_in'
): Promise<boolean> {
  const consumed = await tx
    .update(f)
    .set({ status: 'consumed', consumedAt: now })
    .where(and(liveFlow(state, binder, provider), intent && eq(f.intent, intent)))
    .returning({ stateHash: f.stateHash });
  return consumed.length === 1;
}

/**
 * Claims a `kilo-web` link flow of a Web-managed account (src/signin/link-handoff.ts) before the
 * callback asks Web to attach the method. The flow is locked first, then the account, then the
 * session is re-read live and the open pass spent: the same flow-then-account-then-pass order
 * `completeFlow` takes, so the two never deadlock. A flow whose account UTS manages itself is
 * left issued (`local`) for `completeFlow`, which adds the method in its own statement. Spending
 * the flow and the pass before the Web call means one handoff reaches Web at most once.
 */
export async function claimWebLink(
  tx: UtsDb,
  input: ClaimWebLinkInput,
  sessionSso?: OrgAuthority | null
): Promise<ClaimWebLinkResult> {
  const [flow] = await tx
    .select({
      intent: f.intent,
      returnTo: f.returnTo,
      linkSessionId: f.linkSessionId,
      gatePassId: f.gatePassId,
    })
    .from(f)
    .where(liveFlow(input.stateHash, input.binderHash, input.provider))
    .for('update');
  if (!flow || flow.intent !== 'link' || flow.linkSessionId === null || flow.gatePassId === null)
    return { outcome: 'invalid_state' };
  const returnTo = flow.returnTo;
  const [candidate] = await tx
    .select({ accountId: browserSessions.accountId, importedAt: accounts.importedAt })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(eq(browserSessions.id, flow.linkSessionId));
  if (!candidate) return { outcome: 'no_session', returnTo };
  if (candidate.importedAt === null) return { outcome: 'local' };
  await tx
    .update(f)
    .set({
      status: 'consumed',
      consumedAt: now,
      methodProofHash: sql`sha256(convert_to(jsonb_build_array(${input.subject}::text, ${input.verifiedEmail}::text)::text, 'UTF8'))`,
    })
    .where(eq(f.stateHash, bytes(input.stateHash)));
  if (!(await lockAccount(tx, candidate.accountId))) return { outcome: 'no_session', returnTo };
  const live = await liveLinkSession(tx, flow.linkSessionId, candidate.accountId);
  if (!live || live.importedAt === null) return { outcome: 'no_session', returnTo };
  if (sessionSso !== undefined && live.ssoConnectionId !== null) {
    if (sessionSso === null || sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
    if (!browserSessionProofMatches(sessionSso, live)) return { outcome: 'no_session', returnTo };
  }
  const [pass] = await tx
    .update(g)
    .set({ status: 'consumed', consumedAt: now })
    .where(linkPass(flow.gatePassId, live.accountId, live.id))
    .returning({ id: g.id });
  if (!pass) return { outcome: 'gate_required', returnTo };
  return { outcome: 'claimed', accountId: live.accountId, returnTo };
}

export async function completeFlow(
  tx: UtsDb,
  input: CompleteFlowInput,
  cliAuthority: OrgAuthorityAnswer | null
): Promise<CompleteFlowResult> {
  const { provider, identity, environment } = input;
  requireInputs(
    environment,
    input.stateHash,
    input.binderHash,
    provider,
    identity.subject,
    identity.emailProven,
    input.sessionTokenHash
  );
  // The live authority read failed: answer retryably and leave the flow issued, so a retry can
  // still complete it. Marking it consumed would turn a transient outage into a terminal refusal.
  if (provider === 'workos' && input.authority?.kind === 'unavailable')
    return { outcome: 'authority_unavailable' };
  const verifiedEmail = identity.emailProven || provider === 'workos' ? identity.email : null;
  const [flow] = await tx
    .update(f)
    .set({
      status: 'consumed',
      consumedAt: now,
      methodProofHash: sql`case when ${f.intent} = 'link'
        then sha256(convert_to(jsonb_build_array(${identity.subject}::text, ${verifiedEmail}::text)::text, 'UTF8')) end`,
    })
    .where(liveFlow(input.stateHash, input.binderHash, provider))
    .returning({
      workosConnectionId: f.workosConnectionId,
      workosOrganizationId: f.workosOrganizationId,
      appOrganizationId: f.appOrganizationId,
      returnTo: f.returnTo,
      intent: f.intent,
      linkSessionId: f.linkSessionId,
      gatePassId: f.gatePassId,
      activation: f.selectedSsoActivation,
      createdAt: f.createdAt,
    });
  if (!flow) return { outcome: 'invalid_state' };
  // Before any account lock, as `applyBackchannelLogout` takes these locks first too. A logout that
  // waits for them reads the session this transaction commits; one that already ran refuses it. A
  // link opens no session, so a logout does not concern it.
  if (
    provider === 'openai' &&
    flow.intent === 'sign_in' &&
    identity.issuer !== undefined &&
    identity.profile !== undefined &&
    (await loggedOutUpstream(tx, {
      issuer: identity.issuer,
      clientId: identity.profile.clientId,
      subject: identity.subject,
      sid: identity.sid ?? null,
      startedAt: flow.createdAt,
    }))
  )
    return { outcome: 'invalid_state' };

  // After `loggedOutUpstream` and before any account or session lock: matches
  // `applyBackchannelLogout`'s `(bcl-sid, bcl-sub) -> subject -> accounts` lock order so a
  // concurrent OpenAI logout cannot deadlock against a re-authenticating browser session.
  if (flow.intent !== 'link') {
    await lockReplacedSession(
      tx,
      input.replacedSessionTokenHash,
      input.sso ?? { checkedAccountId: null }
    );
  }

  // An automatic device renewal is bound in its own stored return path, so no browser cookie
  // can drop the binding. The initiating session must still be the request's live one, and the
  // settlement may only open a session for that account; a sign-out, revocation, expiry or
  // replacement refuses here without creating a session.
  const renewal = readDeviceRenewal(flow.returnTo);
  const returnTo = renewal?.returnTo ?? flow.returnTo;
  if (renewal?.kind === 'invalid') return { outcome: 'invalid_state' };
  let expectedAccount = input.expectedAccount;
  if (renewal?.kind === 'bound') {
    if (input.currentSessionTokenHash === undefined) return { outcome: 'invalid_state' };
    // Account first, then the initiating session: the same order every sign-in statement takes
    // (`lockAccount` before touching a session), so a concurrent sign-out serializes before or
    // after this renewal instead of slipping between the check and the new session.
    if (!(await lockAccount(tx, renewal.binding.accountId))) return { outcome: 'invalid_state' };
    const [source] = await tx
      .select({ id: browserSessions.id, accountId: browserSessions.accountId })
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.tokenHash, bytes(input.currentSessionTokenHash)),
          eq(browserSessions.status, 'active'),
          gt(browserSessions.idleExpiresAt, now),
          gt(browserSessions.expiresAt, now),
          subjectNotRevoked(tx, browserSessions.accountId, browserSessions.createdAt)
        )
      )
      .for('update');
    if (
      !source ||
      source.id !== renewal.binding.sessionId ||
      source.accountId !== renewal.binding.accountId
    )
      return { outcome: 'invalid_state' };
    expectedAccount = renewal.binding.accountId;
  }
  if (input.cliOrgSso !== undefined) {
    const source = await cliOrgSsoSource(tx, input.cliOrgSso, cliAuthority, input.sessionSso);
    if (
      provider !== 'workos' ||
      flow.intent !== 'sign_in' ||
      !source ||
      flow.workosConnectionId !== source.authority.connection ||
      flow.workosOrganizationId !== source.authority.organization ||
      identity.workosConnectionId !== source.authority.connection ||
      identity.workosOrganizationId !== source.authority.organization
    )
      return { outcome: 'sso_refused', returnTo };
    expectedAccount = source.accountId;
  }
  let activation: string | null = null;
  if (provider === 'workos') {
    const authority = input.authority ?? null;
    const domain = ssoDomain(identity.email);
    if (
      authority === null ||
      authority.kind !== 'ok' ||
      flow.workosConnectionId === null ||
      flow.workosConnectionId !== identity.workosConnectionId ||
      flow.appOrganizationId !== authority.appOrganizationId ||
      flow.workosOrganizationId !== authority.workosOrganizationId ||
      !authority.workosConnectionIds.includes(identity.workosConnectionId) ||
      domain === '' ||
      !authority.verifiedDomains.includes(domain)
    )
      return { outcome: 'sso_refused', returnTo };
    if (
      expectedAccount !== undefined &&
      identity.workosOrganizationId !== flow.workosOrganizationId
    )
      return { outcome: 'sso_refused', returnTo };
    if (identity.workosOrganizationId === flow.workosOrganizationId) activation = flow.activation;
  }

  if (flow.intent === 'link') {
    if (flow.linkSessionId === null || flow.gatePassId === null)
      throw new Error('a link flow has no session or pass');
    const [candidate] = await tx
      .select({ accountId: browserSessions.accountId })
      .from(browserSessions)
      .where(eq(browserSessions.id, flow.linkSessionId));
    if (!candidate) return { outcome: 'no_session', returnTo };
    // Lock the account, then re-read the linking session FOR SHARE under the lock with the
    // subject-revocation predicate: a sign-out or revocation between the flow's start and
    // this completion must not let the linked method land afterward.
    if (!(await lockAccount(tx, candidate.accountId))) return { outcome: 'no_session', returnTo };
    const live = await liveLinkSession(tx, flow.linkSessionId, candidate.accountId);
    if (!live) return { outcome: 'no_session', returnTo };
    const sessionSso = input.sessionSso;
    if (sessionSso !== undefined && live.ssoConnectionId !== null) {
      if (sessionSso === null || sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
      if (!browserSessionProofMatches(sessionSso, live)) return { outcome: 'no_session', returnTo };
    }
    const m = signInMethods;
    const [owner] = await tx
      .select({ id: m.accountId })
      .from(m)
      .where(and(eq(m.provider, provider), eq(m.providerSubject, identity.subject)));
    if (owner?.id === live.accountId) return { outcome: 'linked', returnTo };
    if (live.importedAt !== null) return { outcome: 'account_managed_by_web', returnTo };
    if (owner) {
      if (await claimAccountDeniedAudit(tx, live.accountId)) {
        await writeSignInAudit(
          tx,
          environment,
          'ai.kilo.uts.sign_in_method.linked',
          3001,
          99,
          'denied',
          'method_in_use',
          live.accountId,
          { provider, reason: 'method_in_use' }
        );
      }
      return { outcome: 'method_in_use', returnTo };
    }
    const [pass] = await tx
      .update(g)
      .set({ status: 'consumed', consumedAt: now })
      .where(linkPass(flow.gatePassId, live.accountId, live.id))
      .returning({ id: g.id });
    if (!pass) {
      await auditSessionGateRefusal(tx, environment, live, 'method_add', 'tier A pass required');
      return { outcome: 'gate_required', returnTo };
    }
    await addSignInMethod(
      tx,
      environment,
      {
        accountId: live.accountId,
        provider,
        providerSubject: identity.subject,
        verifiedEmail,
        workosConnectionId: flow.workosConnectionId,
        gatePassId: pass.id,
      },
      input.stateHash
    );
    return { outcome: 'linked', returnTo };
  }

  const providerSession =
    identity.issuer !== undefined &&
    identity.sid !== undefined &&
    identity.profile?.clientId !== undefined &&
    identity.profile.clientId.length > 0
      ? { issuer: identity.issuer, clientId: identity.profile.clientId, sid: identity.sid }
      : undefined;
  const result = await signInWithMethod(
    tx,
    providerSession === undefined ? input : { ...input, providerSession },
    {
      provider,
      subject: identity.subject,
      email: identity.email,
      connectionId: identity.workosConnectionId,
      // The verified profile's own organization, never the flow's: an imported account may only
      // sign in when the person proved this organization, whatever account the flow expected.
      workosOrganizationId: identity.workosOrganizationId,
    },
    provider === 'workos' ? 'sso' : 'oauth',
    expectedAccount,
    input.sso ?? { checkedAccountId: null, checkedDomain: '', required: false },
    input.authority ?? null,
    input.membership ?? null
  );
  if (result.outcome === 'signed_in' && provider === 'workos') {
    await tx
      .update(browserSessions)
      .set({
        ssoConnectionId: identity.workosConnectionId,
        ssoOrganizationId: identity.workosOrganizationId,
        selectedSsoActivation: activation,
      })
      .where(eq(browserSessions.id, result.signedIn.sessionId));
  }
  return { ...result, returnTo };
}
