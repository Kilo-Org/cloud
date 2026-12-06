import { and, eq, exists, gt, sql } from 'drizzle-orm';
import type { UtsDb } from '../../db/client';
import {
  accounts,
  browserSessions,
  gatePasses,
  orgSsoPolicies,
  signInFlows,
  signInMethods,
  ssoConnections,
  ssoDomains,
} from '../../db/schema';
import { lockOrganizationAuthorityShared } from '../../subjects/authority-locks';
import { selectedCliOrgAuthority } from '../../subjects/selected-sso';
import {
  addSignInMethod,
  bytes,
  col,
  requireInputs,
  signInWithMethod,
  ssoDomain,
} from '../identity-settlement';
import { auditSessionGateRefusal, liveBrowserSession } from '../passkey/store';
import { claimAccountDeniedAudit } from '../rate-store';
import { writeSignInAudit } from '../store-effects';
import type {
  CompleteFlowInput,
  CompleteFlowResult,
  SsoDispatch,
  StartFlowInput,
  StartFlowResult,
} from './store';

const now = sql<string>`now()`;
const f = signInFlows;
const g = gatePasses;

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

/**
 * The one active connection of the org that verified `domain`, or undefined when there is none or
 * more than one. The SSO start and the sign-in page's address dispatch both read it.
 */
export async function ssoConnectionOf(db: UtsDb, domain: string | null) {
  const matches = await db
    .select({
      id: ssoConnections.id,
      orgId: ssoConnections.orgId,
      externalId: ssoConnections.workosConnectionId,
    })
    .from(ssoDomains)
    .innerJoin(
      ssoConnections,
      and(eq(ssoConnections.orgId, ssoDomains.orgId), eq(ssoConnections.status, 'active'))
    )
    .where(and(eq(ssoDomains.domain, sql`${domain}`), eq(ssoDomains.status, 'verified')))
    .limit(2);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The connection an IdP-initiated SSO start names (`connection_id`): active, on an org whose SSO
 * policy is enforced (`required` or `optional`, so a policy turned `off` and a deleted org both
 * answer nothing), with a verified domain and a WorkOS organization. Undefined otherwise, which
 * the start answers exactly like a domain that names no connection: the ordinary sign-in page. A
 * connection without an organization would start a flow whose return can never name the
 * authority the employee saw.
 */
export async function ssoConnectionById(db: UtsDb, connectionId: string) {
  const matches = await db
    .select({
      id: ssoConnections.id,
      orgId: ssoConnections.orgId,
      externalId: ssoConnections.workosConnectionId,
    })
    .from(ssoConnections)
    .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoConnections.orgId))
    .where(
      and(
        eq(ssoConnections.workosConnectionId, connectionId),
        eq(ssoConnections.status, 'active'),
        sql`${ssoConnections.workosOrganizationId} is not null`,
        sql`${orgSsoPolicies.enforcement} IN ('required', 'optional')`,
        exists(
          db
            .select({ domain: ssoDomains.domain })
            .from(ssoDomains)
            .where(
              and(eq(ssoDomains.orgId, ssoConnections.orgId), eq(ssoDomains.status, 'verified'))
            )
        )
      )
    )
    .limit(2);
  return matches.length === 1 ? matches[0] : undefined;
}

/** The connection an IdP-initiated sign-in names, as its confirmation card shows it. */
export type SsoConnectionCard = {
  connectionId: string;
  /** The org's WorkOS organization; the card is never shown without one. */
  organizationId: string;
  /** The org's verified domains, ascending; never empty for a served connection. */
  domains: string[];
};

/**
 * The card of an IdP-initiated sign-in's connection: the same validity the start enforces (active,
 * policy `required`/`optional`, a WorkOS organization, at least one verified domain), with what
 * the card shows. Undefined for a connection this issuer must not offer.
 */
export async function ssoConnectionCard(
  db: UtsDb,
  connectionId: string
): Promise<SsoConnectionCard | undefined> {
  const [card] = await db
    .select({
      connectionId: ssoConnections.workosConnectionId,
      organizationId: ssoConnections.workosOrganizationId,
      domains: sql<string[]>`array_agg(${ssoDomains.domain} order by ${ssoDomains.domain})`,
    })
    .from(ssoConnections)
    .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoConnections.orgId))
    .innerJoin(
      ssoDomains,
      and(eq(ssoDomains.orgId, ssoConnections.orgId), eq(ssoDomains.status, 'verified'))
    )
    .where(
      and(
        eq(ssoConnections.workosConnectionId, connectionId),
        eq(ssoConnections.status, 'active'),
        sql`${ssoConnections.workosOrganizationId} is not null`,
        sql`${orgSsoPolicies.enforcement} IN ('required', 'optional')`
      )
    )
    .groupBy(ssoConnections.workosConnectionId, ssoConnections.workosOrganizationId)
    .limit(1);
  // The query serves only a connection whose organization is present; the null case names the
  // type, so the card is either complete or absent.
  if (card === undefined || card.organizationId === null) return undefined;
  return { ...card, organizationId: card.organizationId };
}

/**
 * How the sign-in page's address dispatch sends `domain` (src/signin/email/routes.ts): the same
 * single active connection, with the org's enforcement. Only an org that requires SSO starts it at
 * once; an org that enforces SSO optionally offers the choice, and an `off` policy (the sync keeps
 * the connection and domain when enforcement is turned off) leaves the email sign-in as the only
 * way in.
 */
export async function ssoDispatchOf(db: UtsDb, domain: string): Promise<SsoDispatch> {
  const matches = await db
    .select({ enforcement: orgSsoPolicies.enforcement })
    .from(ssoDomains)
    .innerJoin(
      ssoConnections,
      and(eq(ssoConnections.orgId, ssoDomains.orgId), eq(ssoConnections.status, 'active'))
    )
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoDomains.orgId))
    .where(and(eq(ssoDomains.domain, sql`${domain}`), eq(ssoDomains.status, 'verified')))
    .limit(2);
  if (matches.length !== 1) return 'none';
  if (matches[0].enforcement === 'required') return 'sso';
  return matches[0].enforcement === 'optional' ? 'optional' : 'none';
}

/**
 * Whether the connection still shows exactly the organization and verified domains the
 * confirmation card named, on the organization whose lock the start holds, with an active
 * connection and an enforced policy. A connection that lost either, gained another, was
 * disabled, whose policy was turned off, or was reassigned to another organization is no longer
 * the authority the employee confirmed.
 */
async function stillConfirmed(
  tx: UtsDb,
  connection: { id: string; orgId: string },
  confirmed: { organizationId: string; domains: readonly string[] }
): Promise<boolean> {
  const [current] = await tx
    .select({
      organizationId: ssoConnections.workosOrganizationId,
      domains: sql<string[]>`array_agg(${ssoDomains.domain} order by ${ssoDomains.domain})`,
    })
    .from(ssoConnections)
    .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoConnections.orgId))
    .innerJoin(
      ssoDomains,
      and(eq(ssoDomains.orgId, ssoConnections.orgId), eq(ssoDomains.status, 'verified'))
    )
    .where(
      and(
        eq(ssoConnections.id, sql`${connection.id}`),
        eq(ssoConnections.orgId, connection.orgId),
        eq(ssoConnections.status, 'active'),
        sql`${orgSsoPolicies.enforcement} IN ('required', 'optional')`
      )
    )
    .groupBy(ssoConnections.workosOrganizationId);
  return (
    current !== undefined &&
    current.organizationId === confirmed.organizationId &&
    current.domains.length === confirmed.domains.length &&
    current.domains.every((domain, index) => domain === confirmed.domains[index])
  );
}

export async function startFlow(tx: UtsDb, input: StartFlowInput): Promise<StartFlowResult> {
  let connection: { id: string; orgId: string; externalId: string } | undefined;
  const cliOrgSso = input.intent.kind === 'sign_in' ? input.intent.cliOrgSso : undefined;
  if (cliOrgSso !== undefined) {
    if (input.provider !== 'workos') return { outcome: 'sso_changed' };
    const source = await cliOrgSsoSource(tx, cliOrgSso);
    if (!source) return { outcome: 'sso_changed' };
    connection = {
      id: source.authority.id,
      orgId: cliOrgSso.orgId,
      externalId: source.authority.connection,
    };
  } else if (input.provider === 'workos') {
    connection =
      input.ssoConnectionId === null
        ? await ssoConnectionOf(tx, input.ssoDomain)
        : await ssoConnectionById(tx, input.ssoConnectionId);
    if (connection === undefined) return { outcome: 'no_sso_connection' };
    // The confirmation card named the authority the employee saw. The shared organization lock
    // serializes with authority sync (which holds the exclusive lock over the same key before it
    // writes), so the check and the flow insert below are one window: a sync or a disable either
    // committed before it and is seen as `sso_changed`, or waits until this flow has started for
    // exactly the authority the card showed.
    if (input.ssoConfirmed !== null) {
      await lockOrganizationAuthorityShared(tx, connection.orgId);
      if (!(await stillConfirmed(tx, connection, input.ssoConfirmed)))
        return { outcome: 'sso_changed' };
    }
  }
  let sessionId: string | null = null;
  let gatePassId: string | null = null;
  if (input.intent.kind === 'link') {
    const live = await liveBrowserSession(tx, input.intent.sessionTokenHash);
    if (!live) return { outcome: 'no_session' };
    const pass = await tx
      .select({ id: g.id })
      .from(g)
      .where(linkPass(input.intent.gatePassId, live.accountId, live.id));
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
  }
  await tx.execute(sql`
    insert into ${f} (${col(f.stateHash)}, ${col(f.provider)}, ${col(f.binderHash)}, ${col(f.intent)},
      ${col(f.linkSessionId)}, ${col(f.gatePassId)}, ${col(f.ssoConnectionId)}, ${col(f.returnTo)}, ${col(f.expiresAt)})
    values (${bytes(input.stateHash)}, ${input.provider}, ${bytes(input.binderHash)}, ${input.intent.kind},
      ${sessionId}, ${gatePassId}, ${connection?.id ?? null}, ${input.returnTo}, now() + interval '10 minutes')
  `);
  return { outcome: 'started', workosConnectionId: connection?.externalId ?? null };
}

async function cliOrgSsoSource(tx: UtsDb, binding: NonNullable<CompleteFlowInput['cliOrgSso']>) {
  const live = await liveBrowserSession(tx, binding.sessionTokenHash);
  if (live?.id !== binding.sessionId) return;
  const authority = await selectedCliOrgAuthority(tx, live.accountId, binding.orgId);
  if (authority.kind !== 'required' || authority.activation !== binding.activation) return;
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
      connection: ssoConnections.workosConnectionId,
      organization: ssoConnections.workosOrganizationId,
      appOrganizationId: ssoConnections.orgId,
    })
    .from(f)
    .leftJoin(
      ssoConnections,
      and(eq(ssoConnections.id, f.ssoConnectionId), eq(ssoConnections.status, 'active'))
    )
    .where(liveFlow(state, binder, provider));
  return flow ?? null;
}

export async function completeFlow(
  tx: UtsDb,
  input: CompleteFlowInput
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
      connectionId: f.ssoConnectionId,
      returnTo: f.returnTo,
      intent: f.intent,
      linkSessionId: f.linkSessionId,
      gatePassId: f.gatePassId,
      activation: f.selectedSsoActivation,
    });
  if (!flow) return { outcome: 'invalid_state' };

  const { returnTo } = flow;
  let expectedAccount = input.expectedAccount;
  if (input.cliOrgSso !== undefined) {
    const source = await cliOrgSsoSource(tx, input.cliOrgSso);
    if (
      provider !== 'workos' ||
      flow.intent !== 'sign_in' ||
      !source ||
      flow.connectionId !== source.authority.id ||
      flow.activation !== source.authority.activation ||
      identity.workosConnectionId !== source.authority.connection ||
      identity.workosOrganizationId !== source.authority.organization
    )
      return { outcome: 'sso_refused', returnTo };
    expectedAccount = source.accountId;
  }
  let activation: string | null = null;
  if (provider === 'workos') {
    const s = ssoConnections;
    const d = ssoDomains;
    const [connection] = await tx
      .select({
        activation: s.selectedSsoActivation,
        orgMatches: sql<boolean>`(${s.workosOrganizationId} = ${identity.workosOrganizationId}) is true`,
      })
      .from(s)
      .innerJoin(
        d,
        and(eq(d.orgId, s.orgId), eq(d.status, 'verified'), eq(d.domain, ssoDomain(identity.email)))
      )
      .where(
        and(
          eq(s.id, sql`${flow.connectionId}`),
          eq(s.workosConnectionId, sql`${identity.workosConnectionId}`),
          eq(s.status, 'active')
        )
      );
    if (!connection) return { outcome: 'sso_refused', returnTo };
    if (expectedAccount !== undefined && !connection.orgMatches)
      return { outcome: 'sso_refused', returnTo };
    if (connection.orgMatches && connection.activation === flow.activation)
      activation = flow.activation;
  }

  if (flow.intent === 'link') {
    if (flow.linkSessionId === null || flow.gatePassId === null)
      throw new Error('a link flow has no session or pass');
    const b = browserSessions;
    const [live] = await tx
      .select({ id: b.id, accountId: b.accountId, importedAt: accounts.importedAt })
      .from(b)
      .innerJoin(accounts, eq(accounts.id, b.accountId))
      .where(
        and(
          eq(b.id, flow.linkSessionId),
          eq(b.status, 'active'),
          gt(b.idleExpiresAt, now),
          gt(b.expiresAt, now),
          eq(accounts.status, 'active')
        )
      );
    if (!live) return { outcome: 'no_session', returnTo };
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
        ssoConnectionId: flow.connectionId,
        gatePassId: pass.id,
      },
      input.stateHash
    );
    return { outcome: 'linked', returnTo };
  }

  const result = await signInWithMethod(
    tx,
    input,
    {
      provider,
      subject: identity.subject,
      email: identity.email,
      connectionId: flow.connectionId,
    },
    provider === 'workos' ? 'sso' : 'oauth',
    expectedAccount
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
