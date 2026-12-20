import {
  type BotKeySummary,
  BotKeySummarySchema,
  type PatSummary,
  PatSummarySchema,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { IdentityStoreError, type IdentityStore } from '../db/client';
import {
  createOidcTrustPolicy,
  listOidcPoliciesForOrg,
  revokeOidcTrustPolicy,
  type StoredOidcTrustPolicy,
} from '../oidc-exchange/store';
import type { FeedEntry } from '../revocation/entries';
import {
  type OrgAuthority,
  type OrgsDirectory,
  type SsoAuthority,
  orgAuthorityOf,
  orgMembershipOf,
  ssoAuthorityForConnection,
} from '../sso-authority/ports';
import { accountSessionTarget } from '../sso-authority/prefetch';
import { originalConnectionLive } from '../subjects/selected-sso';
import { readBotKeys, readPatsWithProof, validateOrgSession } from './credential-reads';
import { createBotKey, createPat, keepBotKey, revokeBotKey, revokePat } from './credential-writes';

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
 * The outcome and the feed entries the statement wrote (one for `revoked`, none otherwise), which
 * the caller publishes to the feed objects (design 5.6).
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

export type AccountStore = {
  createPat(input: CreatePatInput): Promise<CreatePatResult>;
  listPats(session: ListPatsInput): Promise<ListPatsResult>;
  revokePat(input: RevokePatInput): Promise<RevokeResult>;
  createBotKey(input: CreateBotKeyInput): Promise<CreateBotKeyResult>;
  listBotKeys(session: OrgSession): Promise<ListBotKeysResult>;
  revokeBotKey(input: BotKeyActionInput): Promise<RevokeBotKeyResult>;
  keepBotKey(input: BotKeyActionInput): Promise<KeepBotKeyResult>;
  listOidcPolicies(
    session: OrgSession,
    botUserId?: string
  ): Promise<
    | { outcome: 'listed'; policies: StoredOidcTrustPolicy[] }
    | { outcome: 'invalid_session' | 'not_org_admin' | 'org_sso_required' | 'unavailable' }
  >;
  createOidcPolicy(
    input: OrgSession & {
      botUserId: string;
      name: string;
      issuer: string;
      audience?: string;
      subjectPattern: string;
      extraClaims?: Record<string, string>;
      maxTtlSeconds?: number;
    }
  ): Promise<
    | { outcome: 'created'; policy: StoredOidcTrustPolicy }
    | {
        outcome:
          | 'invalid_session'
          | 'not_org_admin'
          | 'bot_user_not_found'
          | 'org_sso_required'
          | 'unavailable'
          | 'invalid_request';
        message?: string;
      }
  >;
  revokeOidcPolicy(
    input: OrgSession & { policyId: string }
  ): Promise<
    | 'revoked'
    | 'not_found'
    | 'invalid_session'
    | 'not_org_admin'
    | 'org_sso_required'
    | 'unavailable'
  >;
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
export type AccountPorts = {
  orgs: OrgsDirectory;
  sso: SsoAuthority;
};

/**
 * What the live organization check admitted: the policy's authority when SSO is required, and
 * the membership read's `authorityVersion`, which the write fences inside its transaction so a
 * membership change committed after this prefetch cannot be acted on.
 */
type Admission =
  | { kind: 'allowed'; sso: OrgAuthority | null; authorityVersion?: number }
  | { kind: 'not_org_admin' | 'org_sso_required' | 'unavailable' };

/**
 * Whether the caller may act for `orgId` now: Web's live organization list must name an active
 * owner or admin membership, and an organization whose policy requires SSO must serve an
 * authority the session's own WorkOS proof can match. Read before the transaction, so a demotion
 * or a policy change between the BFF's check and this request is refused, and a list that failed
 * is a retry rather than a guess. No organization mirror is read.
 */
async function botKeyAdmission(
  ports: AccountPorts,
  accountId: string,
  orgId: string
): Promise<Admission> {
  const membership = await orgMembershipOf(ports.orgs, accountId, orgId);
  if (membership.kind === 'unavailable') return { kind: 'unavailable' };
  if (membership.kind !== 'ok') return { kind: 'not_org_admin' };
  const { organization } = membership;
  const version =
    membership.authorityVersion === undefined
      ? {}
      : { authorityVersion: membership.authorityVersion };
  if (organization.role !== 'owner' && organization.role !== 'admin')
    return { kind: 'not_org_admin' };
  if (organization.ssoEnforcement !== 'required') return { kind: 'allowed', sso: null, ...version };
  const authority = orgAuthorityOf(
    await ports.sso({ kind: 'organization', appOrganizationId: orgId })
  );
  if (authority.kind === 'unavailable') return { kind: 'unavailable' };
  if (authority.kind !== 'ok') return { kind: 'org_sso_required' };
  return { kind: 'allowed', sso: authority, ...version };
}

/** What the live organization check admitted for an org-bound PAT: any active membership. */
type PatAdmission =
  | { kind: 'allowed'; sso: OrgAuthority | null; authorityVersion?: number }
  | { kind: 'org_denied' | 'org_sso_required' | 'unavailable' };

/**
 * Whether the caller may mint an org-bound PAT now: Web's live organization list must name an
 * active membership (any role, unlike a bot key's owner/admin), and an organization whose policy
 * requires SSO must serve an authority the session's own WorkOS proof can match. Read before the
 * transaction and failed closed, exactly as `botKeyAdmission` does.
 */
async function patAdmission(
  ports: AccountPorts,
  accountId: string,
  orgId: string
): Promise<PatAdmission> {
  const membership = await orgMembershipOf(ports.orgs, accountId, orgId);
  if (membership.kind === 'unavailable') return { kind: 'unavailable' };
  if (membership.kind !== 'ok') return { kind: 'org_denied' };
  const { organization } = membership;
  const version =
    membership.authorityVersion === undefined
      ? {}
      : { authorityVersion: membership.authorityVersion };
  if (organization.ssoEnforcement !== 'required') return { kind: 'allowed', sso: null, ...version };
  const authority = orgAuthorityOf(
    await ports.sso({ kind: 'organization', appOrganizationId: orgId })
  );
  if (authority.kind === 'unavailable') return { kind: 'unavailable' };
  if (authority.kind !== 'ok') return { kind: 'org_sso_required' };
  return { kind: 'allowed', sso: authority, ...version };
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
  session: AccountSession
): Promise<OrgAuthority | null | undefined> {
  const target = await store.drizzle(db => accountSessionTarget(db, session));
  return target === null
    ? undefined
    : target.connection === null
      ? null
      : await ssoAuthorityForConnection(ports.sso, target.connection);
}

export function identityStoreAccount(store: IdentityStore, ports: AccountPorts): AccountStore {
  return {
    async createPat(input) {
      if (input.orgId === null) {
        const sessionSso = await sessionSsoOf(store, ports, input);
        return store.transaction(tx => createPat(tx, input, null, sessionSso));
      }
      const [admission, ssoResult] = await Promise.all([
        patAdmission(ports, input.accountId, input.orgId),
        settle(sessionSsoOf(store, ports, input)),
      ]);
      if (admission.kind !== 'allowed') return { outcome: admission.kind };
      const sessionSso = unwrapSettled(ssoResult);
      return store.transaction(tx =>
        createPat(tx, input, admission.sso, sessionSso, admission.authorityVersion)
      );
    },

    async listPats(session) {
      const row = await store.drizzle(db => readPatsWithProof(db, session));
      if (row === undefined) return { outcome: 'invalid_session' };
      if (row.selectedSsoConnection !== null) {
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
      const sessionSso = await sessionSsoOf(store, ports, input);
      return store.transaction(tx => revokePat(tx, input, sessionSso));
    },

    async createBotKey(input) {
      const [admission, ssoResult, botMembershipResult] = await Promise.all([
        botKeyAdmission(ports, input.accountId, input.orgId),
        settle(sessionSsoOf(store, ports, input)),
        input.botUserId
          ? settle(orgMembershipOf(ports.orgs, input.botUserId, input.orgId))
          : Promise.resolve(null),
      ]);
      if (admission.kind !== 'allowed') return { outcome: admission.kind };
      const sessionSso = unwrapSettled(ssoResult);
      let botMembershipOk = true;
      if (botMembershipResult !== null) {
        const botMembership = unwrapSettled(botMembershipResult);
        if (botMembership.kind === 'unavailable') return { outcome: 'unavailable' };
        botMembershipOk = botMembership.kind === 'ok';
      }
      return store.transaction(tx =>
        createBotKey(
          tx,
          input,
          admission.sso,
          sessionSso,
          admission.authorityVersion,
          botMembershipOk
        )
      );
    },

    async listBotKeys(session) {
      const [admission, ssoResult] = await Promise.all([
        botKeyAdmission(ports, session.accountId, session.orgId),
        settle(sessionSsoOf(store, ports, session)),
      ]);
      if (admission.kind !== 'allowed') return { outcome: admission.kind };
      const sessionSso = unwrapSettled(ssoResult);
      const row = await store.transaction(tx =>
        readBotKeys(tx, session, admission.sso, sessionSso)
      );
      return row.outcome === 'listed'
        ? { outcome: 'listed', botKeys: BotKeyListSchema.parse(row.keys) }
        : row;
    },

    async revokeBotKey(input) {
      const [admission, ssoResult] = await Promise.all([
        botKeyAdmission(ports, input.accountId, input.orgId),
        settle(sessionSsoOf(store, ports, input)),
      ]);
      if (admission.kind !== 'allowed') return { outcome: admission.kind, feedEntries: [] };
      const sessionSso = unwrapSettled(ssoResult);
      return store.transaction(tx =>
        revokeBotKey(tx, input, admission.sso, sessionSso, admission.authorityVersion)
      );
    },

    async keepBotKey(input) {
      const [admission, ssoResult] = await Promise.all([
        botKeyAdmission(ports, input.accountId, input.orgId),
        settle(sessionSsoOf(store, ports, input)),
      ]);
      if (admission.kind !== 'allowed') return admission.kind;
      const sessionSso = unwrapSettled(ssoResult);
      return store.transaction(tx =>
        keepBotKey(tx, input, admission.sso, sessionSso, admission.authorityVersion)
      );
    },

    async listOidcPolicies(session, botUserId) {
      const [admission, ssoResult] = await Promise.all([
        botKeyAdmission(ports, session.accountId, session.orgId),
        settle(sessionSsoOf(store, ports, session)),
      ]);
      if (admission.kind !== 'allowed') return { outcome: admission.kind };
      const sessionSso = unwrapSettled(ssoResult);
      const check = await store.drizzle(db =>
        validateOrgSession(db, session, admission.sso, sessionSso)
      );
      if (check.outcome !== 'valid') return check;
      const policies = await listOidcPoliciesForOrg(store, session.orgId, botUserId);
      return { outcome: 'listed', policies };
    },

    async createOidcPolicy(input) {
      const [admission, ssoResult, botMembershipResult] = await Promise.all([
        botKeyAdmission(ports, input.accountId, input.orgId),
        settle(sessionSsoOf(store, ports, input)),
        settle(orgMembershipOf(ports.orgs, input.botUserId, input.orgId)),
      ]);
      if (admission.kind !== 'allowed') return { outcome: admission.kind };
      const sessionSso = unwrapSettled(ssoResult);
      const check = await store.drizzle(db =>
        validateOrgSession(db, input, admission.sso, sessionSso)
      );
      if (check.outcome !== 'valid') return check;
      const botMembership = unwrapSettled(botMembershipResult);
      if (botMembership.kind === 'unavailable') return { outcome: 'unavailable' };
      if (botMembership.kind !== 'ok') return { outcome: 'bot_user_not_found' };
      try {
        const policy = await createOidcTrustPolicy(store, {
          orgId: input.orgId,
          botUserId: input.botUserId,
          name: input.name,
          issuer: input.issuer,
          audience: input.audience,
          subjectPattern: input.subjectPattern,
          extraClaims: input.extraClaims,
          maxTtlSeconds: input.maxTtlSeconds,
          createdBy: input.accountId,
        });
        return { outcome: 'created', policy };
      } catch (error) {
        if (error instanceof IdentityStoreError) throw error;
        return {
          outcome: 'invalid_request',
          message: error instanceof Error ? error.message : 'invalid OIDC trust policy',
        };
      }
    },

    async revokeOidcPolicy(input) {
      const [admission, ssoResult] = await Promise.all([
        botKeyAdmission(ports, input.accountId, input.orgId),
        settle(sessionSsoOf(store, ports, input)),
      ]);
      if (admission.kind !== 'allowed') return admission.kind;
      const sessionSso = unwrapSettled(ssoResult);
      const check = await store.drizzle(db =>
        validateOrgSession(db, input, admission.sso, sessionSso)
      );
      if (check.outcome !== 'valid') return check.outcome;
      const revoked = await revokeOidcTrustPolicy(
        store,
        input.orgId,
        input.policyId,
        input.accountId
      );
      return revoked ? 'revoked' : 'not_found';
    },
  };
}
