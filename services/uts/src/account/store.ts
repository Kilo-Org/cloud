import {
  type BotKeySummary,
  BotKeySummarySchema,
  type PatSummary,
  PatSummarySchema,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  createIdentityStoreSession,
  type IdentityStore,
  identityStoreForSession,
  type IdentityStoreSession,
  type WaitUntil,
} from '../db/client';
import {
  listOidcPoliciesForOrg,
  OidcTrustPolicyInputError,
  OidcTrustPolicyRateLimitError,
  type StoredOidcTrustPolicy,
} from '../oidc-exchange/store';
import type { FeedEntry } from '../revocation/entries';
import {
  type AuthorityPorts,
  type OrgAuthority,
  type OrgMembership,
  orgMembershipOf,
  sessionSsoAuthority,
  ssoAuthorityForConnection,
  ssoAuthorityForOrganization,
} from '../sso-authority/ports';
import {
  resolvePersonalDomainSsoMode,
  type PersonalDomainSsoMode,
} from '../grants/personal-domain-sso-mode';
import { resolvePersonalGrantSso } from '../grants/personal-sso';
import { consumeProof } from '../grants/refresh-queries';
import type { DpopProof } from '../oauth/dpop';
import { accountPersonalTarget, accountSessionTarget } from '../sso-authority/prefetch';
import { assertMembershipAuthorityFence, originalConnectionLive } from '../subjects/selected-sso';
import {
  lockAccountSession,
  readBotKeys,
  readPatsWithProof,
  validateOrgSession,
} from './credential-reads';
import {
  createBotKey,
  createOidcPolicy,
  createPat,
  keepBotKey,
  revokeBotKey,
  revokeOidcPolicy,
  revokePat,
} from './credential-writes';

/**
 * The caller: the access token's subject, the session its `sid` names (a CLI grant, or a
 * `kilo-web` browser session), which the statements match to that subject, and the token's signing
 * `kid`, which every statement refuses while the key is revoked.
 */
export type AccountSession = { accountId: string; grantId: string; kid: string };

export type CreatePatInput = AccountSession & {
  environment: UtsEnvironment;
  name: string;
  tokenHash: Uint8Array;
  lastFour: string;
  scope: string;
  /** Full scope list when minted as a multi-scope PAT; defaults to `[scope]`. */
  scopes?: readonly [string, ...string[]];
  orgId: string | null;
  lifetimeDays: number;
};
export type CreatedCredential = {
  id: string;
  createdAt: Date;
  expiresAt: Date;
  /** WorkOS organization ID stamped when minted under a verified SSO authority (PATs only). */
  ssoOrg?: string | null;
};
/**
 * `gate_required`: no sign-in and no passkey step-up within 10 minutes (design 5.11).
 * `org_denied`: the PAT names an organization the caller cannot act in.
 * `rate_limited`: the account created 20 PATs in the last hour (migration 0019).
 */
export type CreatePatResult =
  | ({ outcome: 'created' } & CreatedCredential)
  | {
      outcome:
        | 'invalid_session'
        | 'gate_required'
        | 'org_denied'
        | 'org_sso_required'
        | 'unavailable'
        | 'limit_reached'
        | 'rate_limited';
    };

export type ListPatsResult =
  | { outcome: 'listed'; pats: PatSummary[] }
  | { outcome: 'invalid_session' };

export type RevokePatInput = AccountSession & {
  environment: UtsEnvironment;
  patId: string;
  /** The caller token's organization: an org-bound caller only revokes its own org's PATs. */
  orgId: string | null;
};
export type RevokeOutcome = 'revoked' | 'already_revoked' | 'not_found' | 'invalid_session';
/**
 * The outcome and the feed entries the statement wrote, which the caller publishes to the feed
 * objects (design 5.6): the recorded entry for `revoked`, the live feed entries for
 * `already_revoked` so a retry can finish publishing, and none for the other outcomes.
 */
export type RevokeResult = { outcome: RevokeOutcome; feedEntries: FeedEntry[] };

type OrgSession = AccountSession & { orgId: string };

export type CreateBotKeyInput = OrgSession & {
  environment: UtsEnvironment;
  name: string;
  tokenHash: Uint8Array;
  lastFour: string;
  scope: string;
  lifetimeDays: number;
  botUserId?: string;
};
export type CreateBotKeyResult =
  | ({ outcome: 'created' } & CreatedCredential)
  | {
      outcome:
        | 'invalid_session'
        | 'gate_required'
        | 'not_org_admin'
        | 'bot_user_not_found'
        | 'org_sso_required'
        | 'unavailable'
        | 'limit_reached'
        | 'rate_limited';
    };

export type ListBotKeysResult =
  | { outcome: 'listed'; botKeys: BotKeySummary[] }
  | { outcome: 'invalid_session' | 'not_org_admin' | 'org_sso_required' | 'unavailable' };

export type BotKeyActionInput = OrgSession & { environment: UtsEnvironment; keyId: string };
export type RevokeBotKeyResult = {
  outcome: RevokeOutcome | 'not_org_admin' | 'org_sso_required' | 'unavailable';
  feedEntries: FeedEntry[];
};
export type KeepBotKeyResult =
  | 'kept'
  | 'not_flagged'
  | 'lapsed'
  | 'not_found'
  | 'invalid_session'
  | 'not_org_admin'
  /** The organization's live policy requires SSO and this session carries no matching proof. */
  | 'org_sso_required'
  /** The live organization list or authority could not be read: the client retries. */
  | 'unavailable'
  /** Keeping a key passes the tier B gate, as a create does. */
  | 'gate_required';

export type ListPatsInput = AccountSession & {
  /** The caller token's organization: an org-bound caller only lists its own org's PATs. */
  orgId: string | null;
};

export type CreateOidcPolicyInput = OrgSession & {
  environment: UtsEnvironment;
  botUserId: string;
  name: string;
  issuer: string;
  audience?: string;
  subjectPattern: string;
  extraClaims?: Record<string, string>;
  maxTtlSeconds?: number;
};
export type CreateOidcPolicyResult =
  | { outcome: 'created'; policy: StoredOidcTrustPolicy }
  | {
      outcome:
        | 'invalid_session'
        | 'gate_required'
        | 'not_org_admin'
        | 'bot_user_not_found'
        | 'org_sso_required'
        | 'unavailable'
        | 'rate_limited'
        | 'invalid_request';
      message?: string;
    };
export type RevokeOidcPolicyInput = OrgSession & {
  environment: UtsEnvironment;
  policyId: string;
};
export type RevokeOidcPolicyResult = RevokeBotKeyResult;

export type AccountStore = {
  consumeDpopProof(proof: DpopProof): Promise<boolean>;
  createPat(input: CreatePatInput): Promise<CreatePatResult>;
  listPats(session: ListPatsInput): Promise<ListPatsResult>;
  revokePat(input: RevokePatInput): Promise<RevokeResult>;
  createBotKey(input: CreateBotKeyInput): Promise<CreateBotKeyResult>;
  listBotKeys(session: OrgSession, botUserId?: string): Promise<ListBotKeysResult>;
  revokeBotKey(input: BotKeyActionInput): Promise<RevokeBotKeyResult>;
  keepBotKey(input: BotKeyActionInput): Promise<KeepBotKeyResult>;
  listOidcPolicies(
    session: OrgSession,
    botUserId?: string
  ): Promise<
    | { outcome: 'listed'; policies: StoredOidcTrustPolicy[] }
    | { outcome: 'invalid_session' | 'not_org_admin' | 'org_sso_required' | 'unavailable' }
  >;
  createOidcPolicy(input: CreateOidcPolicyInput): Promise<CreateOidcPolicyResult>;
  revokeOidcPolicy(input: RevokeOidcPolicyInput): Promise<RevokeOidcPolicyResult>;
};

/** Runs `work` with the account store of one request's identity-store connection. */
export type AccountAccess = <Result>(
  work: (store: AccountStore) => Promise<Result>
) => Promise<Result>;

/** A `timestamptz` inside a `jsonb` value, which carries its UTC offset, as ISO 8601 in UTC. */
const JsonTimeSchema = z.iso
  .datetime({ offset: true })
  .transform(value => new Date(value).toISOString());
const NullableJsonTimeSchema = JsonTimeSchema.nullable();

const PatJsonSchema = z
  .strictObject({
    id: z.uuid(),
    name: z.string(),
    audience: z.string(),
    scope: z.string(),
    scopes: z.array(z.string()).min(1).optional(),
    org: z.uuid().nullable(),
    sso_org: z.string().min(1).nullable().optional(),
    last_four: z.string(),
    created_at: JsonTimeSchema,
    expires_at: JsonTimeSchema,
    last_used_at: NullableJsonTimeSchema,
  })
  .pipe(PatSummarySchema);

const BotKeyJsonSchema = z
  .looseObject({
    created_at: JsonTimeSchema,
    expires_at: JsonTimeSchema,
    last_used_at: NullableJsonTimeSchema,
    flagged_at: JsonTimeSchema.optional(),
    stops_at: JsonTimeSchema.optional(),
    kept_at: JsonTimeSchema.optional(),
  })
  .pipe(BotKeySummarySchema);

const PatListSchema = z.array(PatJsonSchema);
const BotKeyListSchema = z.array(BotKeyJsonSchema);

/** The live authorities a bot-key action is fenced on: Web's organization list and SSO policy. */
export type AccountPorts = AuthorityPorts;
export type AccountStoreOptions = { personalDomainSsoMode?: PersonalDomainSsoMode };

/**
 * What the live organization check admitted: the policy's authority when SSO is required, and
 * the membership read's `authorityVersion`, which the write fences inside its transaction so a
 * membership change committed after this prefetch cannot be acted on.
 */
type AdmissionDenied = 'org_denied' | 'not_org_admin';

type Admission<Denied extends AdmissionDenied> =
  | { allowed: true; sso: OrgAuthority | null; authorityVersion?: number }
  | { allowed: false; outcome: Denied | 'org_sso_required' | 'unavailable' };

/**
 * Whether the caller may act for `orgId` now: Web's live organization list must name an active
 * membership (an owner or admin for a bot key, any role for a PAT), and an organization whose
 * policy requires SSO must serve an authority the session's own WorkOS proof can match. Read
 * before the transaction, so a demotion or a policy change between the BFF's check and this
 * request is refused, and a list that failed is a retry rather than a guess. No organization
 * mirror is read.
 */
async function orgAdmission<Denied extends AdmissionDenied>(
  ports: AccountPorts,
  accountId: string,
  orgId: string,
  denied: Denied,
  requireAdmin: boolean
): Promise<Admission<Denied>> {
  const membership = await orgMembershipOf(ports.orgs, accountId, orgId);
  if (membership.kind === 'unavailable') return { allowed: false, outcome: 'unavailable' };
  if (membership.kind !== 'ok') return { allowed: false, outcome: denied };
  const { organization } = membership;
  const version =
    membership.authorityVersion === undefined
      ? {}
      : { authorityVersion: membership.authorityVersion };
  if (requireAdmin && organization.role !== 'owner' && organization.role !== 'admin')
    return { allowed: false, outcome: denied };
  if (organization.ssoEnforcement !== 'required') return { allowed: true, sso: null, ...version };
  const authority = await ssoAuthorityForOrganization(ports.sso, orgId);
  if (authority.kind === 'unavailable') return { allowed: false, outcome: 'unavailable' };
  if (authority.kind !== 'ok') return { allowed: false, outcome: 'org_sso_required' };
  return { allowed: true, sso: authority, ...version };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

function unwrapSettled<T>(result: Settled<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/**
 * The live authority of the WorkOS connection the caller's session was minted under, resolved
 * before the transaction from the session target: `undefined` when no live target named one (the
 * transaction then answers invalid itself), so every account read and write refuses a session
 * whose original connection has since been disabled or rotated.
 */
async function sessionSsoOf(
  store: IdentityStore,
  ports: AccountPorts,
  session: AccountSession,
  release: () => void,
  releaseAfterTarget = false
): Promise<OrgAuthority | null | undefined> {
  let target: Awaited<ReturnType<typeof accountSessionTarget>>;
  try {
    target = await store.drizzle(db => accountSessionTarget(db, session));
  } finally {
    // Org-scoped operations run outbound admission and membership HTTP calls concurrently: end
    // the session-target connection as soon as its query settles, whether the session carries
    // no SSO connection, is invalid, or the read failed. Sequential operations with no outbound
    // HTTP call keep the connection for their transaction.
    if (releaseAfterTarget) release();
  }
  if (target === null) return undefined;
  if (target.connection === null) return null;
  if (!releaseAfterTarget) release();
  return sessionSsoAuthority(ports.sso, target.connection);
}

type OrgAdmitOutcome<Denied extends AdmissionDenied, Extra> =
  | { admitted: false; outcome: Denied | 'org_sso_required' | 'unavailable' }
  | {
      admitted: true;
      sso: OrgAuthority | null;
      authorityVersion?: number;
      sessionSso: OrgAuthority | null | undefined;
      extra: Extra;
    };

export function identityStoreAccount(
  store: IdentityStore,
  ports: AccountPorts,
  release: () => void = () => undefined,
  options: AccountStoreOptions = {}
): AccountStore {
  const personalMode = resolvePersonalDomainSsoMode(options.personalDomainSsoMode);

  async function admitOrg<Denied extends AdmissionDenied>(
    session: AccountSession,
    orgId: string,
    denied: Denied,
    requireAdmin: boolean
  ): Promise<OrgAdmitOutcome<Denied, null>>;
  async function admitOrg<Denied extends AdmissionDenied, Extra>(
    session: AccountSession,
    orgId: string,
    denied: Denied,
    requireAdmin: boolean,
    extra: Promise<Extra>
  ): Promise<OrgAdmitOutcome<Denied, Settled<Extra>>>;
  async function admitOrg<Denied extends AdmissionDenied, Extra>(
    session: AccountSession,
    orgId: string,
    denied: Denied,
    requireAdmin: boolean,
    extra?: Promise<Extra>
  ): Promise<OrgAdmitOutcome<Denied, unknown>> {
    const [admission, ssoResult, extraResult] = await Promise.all([
      orgAdmission(ports, session.accountId, orgId, denied, requireAdmin),
      settle(sessionSsoOf(store, ports, session, release, true)),
      extra === undefined ? Promise.resolve(null) : settle(extra),
    ]);
    if (!admission.allowed) return { admitted: false, outcome: admission.outcome };
    return {
      admitted: true,
      sso: admission.sso,
      ...(admission.authorityVersion === undefined
        ? {}
        : { authorityVersion: admission.authorityVersion }),
      sessionSso: unwrapSettled(ssoResult),
      extra: extraResult,
    };
  }

  return {
    async consumeDpopProof(proof) {
      return store.drizzle(db => consumeProof(db, proof));
    },

    async createPat(input) {
      if (input.orgId === null) {
        const target = await store.drizzle(db => accountPersonalTarget(db, input));
        if (target !== null && (target.connection != null || target.primaryEmail != null)) {
          release();
        }
        const personal = await resolvePersonalGrantSso(
          ports,
          target === null
            ? null
            : {
                accountId: input.accountId,
                orgId: null,
                ssoConnectionId: target.connection,
                primaryEmail: target.primaryEmail,
              },
          personalMode
        );
        return store.transaction(tx =>
          createPat(tx, input, null, personal.sessionSso, undefined, personal)
        );
      }
      const admitted = await admitOrg(input, input.orgId, 'org_denied', false);
      if (!admitted.admitted) return { outcome: admitted.outcome };
      return store.transaction(tx =>
        createPat(tx, input, admitted.sso, admitted.sessionSso, admitted.authorityVersion)
      );
    },

    async listPats(session) {
      const row = await store.drizzle(db => readPatsWithProof(db, session));
      if (row === undefined) return { outcome: 'invalid_session' };
      if (row.selectedSsoConnection !== null) {
        release();
        const sessionSso = await ssoAuthorityForConnection(ports.sso, row.selectedSsoConnection);
        if (
          !originalConnectionLive(sessionSso, {
            connection: row.selectedSsoConnection,
            organization: row.selectedSsoOrganization,
          })
        )
          return { outcome: 'invalid_session' };
      }
      return { outcome: 'listed', pats: PatListSchema.parse(row.pats) };
    },

    async revokePat(input) {
      const sessionSso = await sessionSsoOf(store, ports, input, release);
      return store.transaction(tx => revokePat(tx, input, sessionSso));
    },

    async createBotKey(input) {
      const botMembershipLookup: Promise<OrgMembership | null> = input.botUserId
        ? orgMembershipOf(ports.orgs, input.botUserId, input.orgId)
        : Promise.resolve(null);
      const admitted = await admitOrg(
        input,
        input.orgId,
        'not_org_admin',
        true,
        botMembershipLookup
      );
      if (!admitted.admitted) return { outcome: admitted.outcome };
      const botMembership = unwrapSettled(admitted.extra);
      let botMembershipOk = true;
      let botAuthorityVersion: number | undefined;
      if (botMembership !== null) {
        if (botMembership.kind === 'unavailable') return { outcome: 'unavailable' };
        botMembershipOk = botMembership.kind === 'ok';
        botAuthorityVersion = botMembership.authorityVersion;
      }
      return store.transaction(tx =>
        createBotKey(
          tx,
          input,
          admitted.sso,
          admitted.sessionSso,
          admitted.authorityVersion,
          botMembershipOk,
          botAuthorityVersion
        )
      );
    },

    async listBotKeys(session, botUserId) {
      const admitted = await admitOrg(session, session.orgId, 'not_org_admin', true);
      if (!admitted.admitted) return { outcome: admitted.outcome };
      const row = await store.transaction(tx =>
        readBotKeys(
          tx,
          session,
          admitted.sso,
          admitted.sessionSso,
          admitted.authorityVersion,
          botUserId
        )
      );
      return row.outcome === 'listed'
        ? { outcome: 'listed', botKeys: BotKeyListSchema.parse(row.keys) }
        : row;
    },

    async revokeBotKey(input) {
      const admitted = await admitOrg(input, input.orgId, 'not_org_admin', true);
      if (!admitted.admitted) return { outcome: admitted.outcome, feedEntries: [] };
      return store.transaction(tx =>
        revokeBotKey(tx, input, admitted.sso, admitted.sessionSso, admitted.authorityVersion)
      );
    },

    async keepBotKey(input) {
      const admitted = await admitOrg(input, input.orgId, 'not_org_admin', true);
      if (!admitted.admitted) return admitted.outcome;
      return store.transaction(tx =>
        keepBotKey(tx, input, admitted.sso, admitted.sessionSso, admitted.authorityVersion)
      );
    },

    async listOidcPolicies(session, botUserId) {
      const admitted = await admitOrg(session, session.orgId, 'not_org_admin', true);
      if (!admitted.admitted) return { outcome: admitted.outcome };
      // One transaction holds the session row and the subject lock across the read, so neither a
      // sign-out nor a membership change can land between the authorization and the list.
      return store.transaction(async tx => {
        await lockAccountSession(tx, session);
        await assertMembershipAuthorityFence(tx, session.accountId, admitted.authorityVersion);
        const check = await validateOrgSession(tx, session, admitted.sso, admitted.sessionSso);
        if (check.outcome !== 'valid') return check;
        const policies = await listOidcPoliciesForOrg(tx, session.orgId, botUserId);
        return { outcome: 'listed' as const, policies };
      });
    },

    async createOidcPolicy(input) {
      const admitted = await admitOrg(
        input,
        input.orgId,
        'not_org_admin',
        true,
        orgMembershipOf(ports.orgs, input.botUserId, input.orgId)
      );
      if (!admitted.admitted) return { outcome: admitted.outcome };
      const botMembership = unwrapSettled(admitted.extra);
      if (botMembership.kind === 'unavailable') return { outcome: 'unavailable' };
      try {
        return await store.transaction(tx =>
          createOidcPolicy(
            tx,
            input,
            admitted.sso,
            admitted.sessionSso,
            admitted.authorityVersion,
            botMembership.kind === 'ok',
            botMembership.authorityVersion
          )
        );
      } catch (error) {
        if (error instanceof OidcTrustPolicyInputError) {
          return { outcome: 'invalid_request', message: error.message };
        }
        if (error instanceof OidcTrustPolicyRateLimitError) return { outcome: 'rate_limited' };
        throw error;
      }
    },

    async revokeOidcPolicy(input) {
      const admitted = await admitOrg(input, input.orgId, 'not_org_admin', true);
      if (!admitted.admitted) return { outcome: admitted.outcome, feedEntries: [] };
      return store.transaction(tx =>
        revokeOidcPolicy(tx, input, admitted.sso, admitted.sessionSso, admitted.authorityVersion)
      );
    },
  };
}

/**
 * Each call runs the account store in one identity-store reuse scope: sequential database
 * statements without an intervening outbound HTTP call share a lazily-opened client, which is
 * released before the live authority reads and ends when the scope finishes.
 */
export function accountAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AccountPorts,
  session?: IdentityStoreSession,
  options: AccountStoreOptions = {}
): AccountAccess {
  return work => {
    const scopedSession = session ?? createIdentityStoreSession(connectionString, context);
    const store = identityStoreForSession(scopedSession);
    return scopedSession.scope(() =>
      work(identityStoreAccount(store, ports, () => scopedSession.release(), options))
    );
  };
}
