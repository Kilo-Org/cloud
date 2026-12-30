import {
  type UtsAuthorizationDetails,
  type UtsDecisionBinding,
  type UtsEnvironment,
  type UtsOrgRole,
} from '@kilocode/uts-contracts';
import type { JtiUse } from '../bff/client-auth';
import type { IdentityStore, WaitUntil } from '../db/client';
import type { clientKind } from '../db/tables';
import type { ClientIdTokenAlg } from '../keys/ed25519';
import type { DpopProof } from '../oauth/dpop';
import type { FeedEntry } from '../revocation/entries';
import {
  browserSessionConnectionById,
  codeBinding,
  grantBinding,
  grantBindingByToken,
  requiresSelectedOrgProof,
  thirdPartyBindingByToken,
  thirdPartyFamilyBinding,
  type OrgBinding,
} from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthority,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import { delegatedServiceAccountMembership } from '../subjects/service-account';
import { exchangeDelegated } from '../token/delegated-store';
import { exchangeCode, issueCode } from './codes';
import { introspectRefresh, refreshFirstParty } from './first-party-refresh';
import { resolvePersonalDomainSsoMode } from './personal-domain-sso-mode';
import {
  observePersonalDomainSso,
  resolvePersonalGrantSso,
  type PersonalDomainSsoMode,
  type PersonalGrantFlow,
  type PersonalGrantSso,
} from './personal-sso';
import {
  consumeJtiUse,
  consumePushedAuthorizationRequest,
  insertPushedAuthorizationRequest,
  REFRESH_GRANT_LOCK_TIMEOUT_MS,
  type RefreshInvalidScopeReason,
  type StorePushedRequestInput,
  type StorePushedRequestResult,
} from './refresh-queries';
import { refreshThirdParty, revokeRefresh } from './third-party-refresh';
import { exchangeWidget } from './widget';

export type { PersonalDomainSsoMode } from './personal-sso';

/** The grant store's switches; an absent mode keeps the personal domain-SSO check observing. */
export type GrantStoreOptions = {
  personalDomainSsoMode?: PersonalDomainSsoMode;
  /** Where deferred observe-mode domain-SSO probes are scheduled. */
  waitUntil?: WaitUntil;
};

/** Where a device sign-in came from, for the user's device list (design 8.2, network fields). */
export type DeviceContext = {
  label: string;
  platform: string;
  clientIp: string | null;
  asn: number | null;
  country: string | null;
  city: string | null;
};

export type IssueCodeInput = {
  environment: UtsEnvironment;
  /** The local opt-in extension callbacks enrolled for a development run, when configured. */
  extensionRedirectUris?: readonly string[];
  codeHash: Uint8Array;
  client:
    | { kind: 'first_party'; clientId: string; dpopJkt: Uint8Array }
    /** The web BFF: no DPoP key; `browserSessionId` names the session it will hold a handle to. */
    | { kind: 'confidential_web'; clientId: string }
    | { kind: 'third_party'; clientId: string; consentId: string };
  accountId: string;
  browserSessionId: string | null;
  redirectUri: string;
  audiences: readonly string[];
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
  orgId: string | null;
  codeChallenge: string;
  authTime: Date;
  /** Read only without a browser session; otherwise the session's own stored value counts. */
  provenAuthTime?: Date | null;
  amr: readonly string[];
  serviceAccountId?: string | null;
  /**
   * The OIDC `nonce` (OIDC Core 3.1.2.1), stored only beside an OIDC scope; null or absent
   * otherwise (the native sign-in never requests an OIDC scope).
   */
  nonce?: string | null;
  /** The RFC 9396 `authorization_details` the user approved, stored only for a third-party code. */
  authorizationDetails?: UtsAuthorizationDetails | null;
  /**
   * True only for a `kilo-mobile` browser code approved after Turnstile on the confirmation page.
   */
  mobileBrowserVerified?: boolean;
};

/**
 * `orgRole`: the caller's role in `orgId`, null without an organization.
 * `invalid_scope`: a requested scope is limited to membership roles the caller does not hold
 * (`orgScopeRefusal` in `src/scopes/policy.ts`); nothing was stored.
 */
export type IssueCodeResult =
  | { outcome: 'issued'; orgRole: UtsOrgRole | null }
  | {
      outcome:
        | 'access_denied'
        | 'consent_required'
        | 'grant_limit'
        | 'invalid_scope'
        | 'rate_limited';
    };

/** `scopes` and `resources` null mean "not named in the request". */
type TokenSelection = { scopes: readonly string[] | null; resources: readonly string[] | null };

export type ExchangeCodeInput = TokenSelection & {
  environment: UtsEnvironment;
  codeHash: Uint8Array;
  clientId: string;
  /** Null only when a single-URI CIMD third-party client omitted `redirect_uri` (OAuth 2.1 §4.1.1). */
  redirectUri: string | null;
  codeChallenge: string;
  binding:
    | {
        kind: 'first_party';
        proof: DpopProof;
        clientClass: 'desktop' | 'mobile';
        device: DeviceContext;
      }
    | { kind: 'third_party' };
  /** Derived from the code (`grantIdOfCode`), so every attempt with one code names one grant. */
  grantId: string;
  refreshTokenHash: Uint8Array;
};

export type FirstPartyRefreshInput = TokenSelection & {
  environment: UtsEnvironment;
  tokenHash: Uint8Array;
  grantId: string;
  clientId: string;
  proof: DpopProof;
  /**
   * Optional organization ID for a `kilo-cli` silent org-scoped token mint from a primary
   * (account-scoped) refresh grant. Null or omitted mints under the grant's own binding.
   */
  requestedOrgId?: string | null;
  /** Optional observer for which validation gate refused an `invalid_scope` outcome. */
  onInvalidScope?: (reason: RefreshInvalidScopeReason) => void;
};

export type ThirdPartyRefreshInput = TokenSelection & {
  environment: UtsEnvironment;
  tokenHash: Uint8Array;
  clientId: string;
  newTokenHash: Uint8Array;
  selectedMcpEnabled?: boolean;
};

/** What a mint statement returns for the claims of its tokens. */
export type Minted = {
  subjectId: string;
  orgId: string | null;
  /**
   * The WorkOS organization the interactive sign-in proved, from its browser or device session.
   * Null or absent for a grant without an SSO sign-in. Emitted as `sso_org`.
   */
  ssoOrganizationId?: string | null;
  /**
   * The subject's membership role in `orgId`, read by the mint statement (migration 0005) or, for
   * a third-party refresh, from the live authority the refresh re-checks; null without an
   * organization.
   */
  orgRole: UtsOrgRole | null;
  authTime: Date;
  amr: string[];
  /** One `jti` per token, in the order of `scopes`. */
  tokenIds: string[];
  scopes: string[];
  /** The widget grant's issuer revision and deadline, for a statement that returns them. */
  grantRevision?: number;
  grantExpiresAt?: Date;
  /**
   * Database transaction time at which the mint was authorized, when returned by the store.
   * Used as the access token's `iat` so a concurrent revocation cutoff committed right after
   * the mint transaction can never land earlier than the signed `iat`.
   */
  mintTime?: Date;
  /** The signed approval-decision binding, from the consumed confirmation record only. */
  decisionBinding?: UtsDecisionBinding;
  /**
   * The ID Token inputs of an authorization code exchange that chose an OIDC scope (OIDC Core
   * 3.1.3.3): the code's `nonce`, and the primary email when the scope grants `email`.
   */
  oidc?: {
    nonce: string | null;
    email: { address: string; verified: boolean } | null;
    sid?: string;
    /** The algorithm the client document asks for (`id_token_signed_response_alg`). */
    signedResponseAlg?: ClientIdTokenAlg;
    /** When the user proved who they are, where the sign-in did; else `authTime` stands. */
    provenAuthTime?: Date;
  };
  /**
   * The RFC 9396 `authorization_details` of a third-party grant authorized with them: the token
   * response returns them and every token carries them as its `authorization_details` claim.
   */
  authorizationDetails?: UtsAuthorizationDetails;
};

type SelectionFailure = 'invalid_grant' | 'invalid_scope' | 'invalid_target';

/**
 * `dpop_replay`: the proof's `jti` was recorded under its key before. A failed exchange carries
 * the feed entries its statement wrote: a second use of a code revokes the grant the code created.
 */
export type ExchangeResult =
  | ({ outcome: 'issued'; refreshExpiresAt: Date | null } & Minted)
  | {
      outcome: SelectionFailure | 'dpop_replay' | 'grant_limit';
      feedEntries: FeedEntry[];
      /** The statement already wrote a denied audit row for this refusal (a reused code). */
      deniedAudited?: true;
    };
export type FirstPartyRefreshResult =
  | ({ outcome: 'issued'; isChildGrant?: true } & Minted)
  | {
      outcome:
        | SelectionFailure
        | 'dpop_mismatch'
        | 'dpop_replay'
        | 'org_denied'
        | 'interaction_required'
        | 'invalid_request';
    }
  /**
   * A prepared authority hold masks the account temporarily: the same grant works once it clears,
   * so the endpoint answers a retryable 503 and the client keeps its credentials.
   */
  | { outcome: 'temporarily_unavailable' };
/** A failed third-party refresh carries the feed entries of a family that reuse revoked. */
export type ThirdPartyRefreshResult =
  | ({ outcome: 'issued'; familyId: string; refreshExpiresAt: Date } & Minted)
  | { outcome: SelectionFailure | 'reuse_detected'; feedEntries: FeedEntry[] }
  /** The token rotated under 30 seconds ago: the client retries later with the same token. */
  | { outcome: 'slow_down'; retryAfterSeconds: number };

export type RevokeInput = { environment: UtsEnvironment; tokenHash: Uint8Array; clientId: string };
/** The outcome and the feed entries the statement wrote, which the caller publishes. */
export type RevokeResult = {
  outcome: 'revoked' | 'already_revoked' | 'unknown' | 'client_mismatch';
  feedEntries: FeedEntry[];
};

export type IntrospectInput = {
  tokenHash: Uint8Array;
  clientId: string;
  /** The verified DPoP proof of a first-party request (RFC 7662 section 2.1). */
  proof: DpopProof;
};
export type ActiveRefreshToken = {
  kind: (typeof clientKind.enumValues)[number];
  grantId: string;
  subjectId: string;
  scopes: string[];
  issuedAt: Date;
  expiresAt: Date;
};
export type IntrospectResult =
  | ({ outcome: 'active' } & ActiveRefreshToken)
  | { outcome: 'inactive' | 'dpop_replay' }
  /** A prepared authority hold masks the account temporarily: the caller retries, never discards. */
  | { outcome: 'temporarily_unavailable' };

/**
 * The store step of the RFC 8693 broker exchange (migration 0012), after the Worker verified the
 * caller and the subject token. `grantId` is the subject token's `sid`: a consent family for a
 * third-party client, a refresh grant for a first-party one.
 */
export type DelegatedExchangeInput = {
  environment: UtsEnvironment;
  clientKind: (typeof clientKind.enumValues)[number];
  accountId: string;
  clientId: string;
  grantId: string;
  orgId: string | null;
  subjectScope: string;
  subjectIssuedAt: Date;
  subjectTokenId: string;
  subjectKid: string;
  scope: string;
  /** The calling workload: `act.sub` and `req` of the new token. */
  actor: string;
  lifetimeSeconds: number;
};

/** `issued` names the one token the caller signs; nothing else was written but the audit row. */
export type DelegatedExchangeResult =
  | { outcome: 'issued'; tokenId: string }
  | { outcome: 'invalid_grant' | 'invalid_scope' };

/**
 * The store step of the home-widget exchange (migration 0024), after the Worker verified the DPoP
 * proof and the form. `parentTokenHash` and `parentGrantId` name the mobile app's grant;
 * `widgetGrantId` and `widgetTokenHash` the new widget grant; `orgId` the organization the
 * request names, null when it names none.
 */
export type HomeWidgetExchangeInput = {
  environment: UtsEnvironment;
  parentTokenHash: Uint8Array;
  parentGrantId: string;
  clientId: string;
  proof: DpopProof;
  widgetGrantId: string;
  widgetTokenHash: Uint8Array;
  scope: string;
  orgId: string | null;
};

/**
 * `issued` carries the feed entry of the widget grant it replaced (empty when there was none),
 * which the caller publishes. No other outcome wrote anything but at most one denied audit row.
 */
export type HomeWidgetExchangeResult =
  | ({ outcome: 'issued'; refreshExpiresAt: Date; feedEntries: FeedEntry[] } & Minted)
  | {
      outcome:
        | 'invalid_grant'
        | 'invalid_scope'
        | 'dpop_mismatch'
        | 'dpop_replay'
        | 'org_denied'
        | 'temporarily_unavailable';
    }
  | { outcome: 'rate_limited'; retryAfterSeconds: number };

export type GrantStore = {
  issueCode(input: IssueCodeInput): Promise<IssueCodeResult>;
  exchangeCode(input: ExchangeCodeInput): Promise<ExchangeResult>;
  refreshFirstParty(input: FirstPartyRefreshInput): Promise<FirstPartyRefreshResult>;
  refreshThirdParty(input: ThirdPartyRefreshInput): Promise<ThirdPartyRefreshResult>;
  revoke(input: RevokeInput): Promise<RevokeResult>;
  introspect(input: IntrospectInput): Promise<IntrospectResult>;
  exchangeDelegated(input: DelegatedExchangeInput): Promise<DelegatedExchangeResult>;
  exchangeHomeWidget(input: HomeWidgetExchangeInput): Promise<HomeWidgetExchangeResult>;
  /**
   * Records a single-use id (a `kilo-web` client assertion or a pushed authorization request) in
   * the `dpop_proofs` ledger until it expires; false when the id was used before.
   */
  consumeJti(use: JtiUse): Promise<boolean>;
  storePushedRequest(input: StorePushedRequestInput): Promise<StorePushedRequestResult>;
  consumePushedRequest(input: {
    requestHash: Uint8Array;
    clientId: string;
  }): Promise<string | null>;
};

/** Runs `work` with the grant store of one request's identity-store connection. */
export type GrantsAccess = <Result>(
  work: (grants: GrantStore) => Promise<Result>
) => Promise<Result>;

/** The database operations the grant statements need from their store connection. */
export type GrantStoreConnection = Pick<IdentityStore, 'drizzle' | 'transaction'>;

/**
 * Whether evaluating this binding reaches an outbound Web/WorkOS authority port. A personal grant
 * reads SSO only when it carries a connection or primary email, and a requested organization adds
 * an authority read to a personal refresh.
 */
function bindingReachesAuthority(
  binding: OrgBinding | null,
  mode: PersonalDomainSsoMode,
  requestedOrgId: string | null = null
): boolean {
  return (
    binding !== null &&
    (binding.orgId != null ||
      requestedOrgId !== null ||
      binding.ssoConnectionId != null ||
      (mode === 'enforce' && binding.primaryEmail != null))
  );
}

/**
 * Every grant statement over one identity-store connection. Each organization-bound statement
 * reads the account's live authority before it opens its transaction; no transaction waits on
 * Web and no statement reads a membership mirror. `release` closes any held identity-store client
 * before outbound authority lookups so a primary connection never waits on external HTTP.
 */
export function identityStoreGrants(
  store: GrantStoreConnection,
  ports: AuthorityPorts,
  options: GrantStoreOptions = {},
  release?: () => void
): GrantStore {
  const mode = resolvePersonalDomainSsoMode(options.personalDomainSsoMode);
  const authorityOf = (binding: OrgBinding | null) =>
    binding === null
      ? Promise.resolve<OrgAuthorityAnswer | null>(null)
      : resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId, {
          requireSsoAuthority: binding.requireSsoAuthority === true,
        });

  const personalSsoOf = async (binding: OrgBinding | null): Promise<PersonalGrantSso> => {
    // Observe-mode domain SSO cannot refuse a personal grant, so keep only the original
    // connection check on the critical path and defer the primary-email domain probe until
    // after the statement commits.
    if (mode === 'observe' && binding !== null && binding.orgId === null) {
      const sessionSso =
        binding.ssoConnectionId == null
          ? null
          : await ssoAuthorityForConnection(ports.sso, binding.ssoConnectionId);
      return { mode, sessionSso, domainSso: undefined };
    }
    return resolvePersonalGrantSso(ports, binding, mode);
  };

  const observePersonalDomain = async (
    binding: OrgBinding | null,
    personal: PersonalGrantSso,
    meta: {
      flow: PersonalGrantFlow;
      clientKind: 'first_party' | 'third_party';
      grantId?: string;
    }
  ): Promise<void> => {
    if (
      mode !== 'observe' ||
      binding === null ||
      binding.orgId !== null ||
      binding.primaryEmail == null ||
      personal.domainSso !== undefined
    ) {
      return;
    }
    release?.();
    const probe = observePersonalDomainSso(ports, {
      primaryEmail: binding.primaryEmail,
      sessionSso: personal.sessionSso,
      proof: {
        connection: binding.ssoConnectionId ?? null,
        organization: binding.ssoOrganizationId ?? null,
      },
      meta,
    });
    if (options.waitUntil !== undefined) {
      options.waitUntil.waitUntil(probe.catch(() => undefined));
    } else {
      await probe;
    }
  };

  // A personal binding already resolved its original connection inside `personal`; an
  // organization-bound one resolves the stored WorkOS connection authority alongside its
  // organization authority so the grant statement can check it even when SSO is not required.
  const sessionSsoOf = (binding: OrgBinding | null): Promise<OrgAuthority | null> =>
    binding === null || binding.orgId === null || binding.ssoConnectionId == null
      ? Promise.resolve(null)
      : ssoAuthorityForConnection(ports.sso, binding.ssoConnectionId);

  return {
    async issueCode(input) {
      const { accountId, orgId, browserSessionId, scopes } = input;
      // Read the approving browser session before any outbound lookup: its connection authority
      // is only resolved after the database client has completed and been released.
      const browserSession =
        browserSessionId === null
          ? null
          : await store.drizzle(db => browserSessionConnectionById(db, browserSessionId));
      const sessionSsoConnection =
        browserSession === null ||
        browserSession.connection == null ||
        browserSession.organization === null
          ? null
          : browserSession.connection;
      // A scope that carries the selected organization's proof asks Web for that authority even
      // where the policy is optional, so the code stores a proof the exchange re-checks. The
      // approving browser session's WorkOS connection is resolved alongside it for every
      // organization-bound code, so an optional-SSO org still records the original connection.
      if (orgId !== null || sessionSsoConnection !== null) release?.();
      const [authority, sessionSso, serviceAccount] = await Promise.all([
        resolveOrgAuthorityOrNull(ports, accountId, orgId, {
          requireSsoAuthority: requiresSelectedOrgProof(scopes),
        }),
        sessionSsoConnection === null
          ? Promise.resolve<OrgAuthority | null>(null)
          : ssoAuthorityForConnection(ports.sso, sessionSsoConnection),
        delegatedServiceAccountMembership(ports.orgs, {
          orgId,
          serviceAccountId: input.serviceAccountId,
        }),
      ]);
      return store.transaction(tx => issueCode(tx, input, authority, sessionSso, serviceAccount));
    },
    async exchangeCode(input) {
      const binding = await store.drizzle(db => codeBinding(db, input.codeHash));
      if (binding === null) return { outcome: 'invalid_grant', feedEntries: [] };
      if (bindingReachesAuthority(binding, mode)) release?.();
      const [authority, personal, sessionSso, serviceAccount] = await Promise.all([
        authorityOf(binding),
        personalSsoOf(binding),
        sessionSsoOf(binding),
        delegatedServiceAccountMembership(ports.orgs, binding),
      ]);
      const result = await store.transaction(tx =>
        exchangeCode(tx, input, authority, personal, binding, sessionSso, serviceAccount)
      );
      if (result.outcome === 'issued') {
        await observePersonalDomain(binding, personal, {
          flow: 'authorization_code',
          clientKind: input.binding.kind,
          grantId: input.grantId,
        });
      }
      return result;
    },
    async refreshFirstParty(input) {
      const requestedOrgId = input.requestedOrgId?.toLowerCase() ?? null;
      const binding = await store.drizzle(db => grantBindingByToken(db, input.tokenHash));
      if (bindingReachesAuthority(binding, mode, requestedOrgId)) release?.();
      // For a silent org mint from a primary (personal) grant, read the requested organization's
      // live membership and SSO policy before opening the transaction.
      const [authority, personal, sessionSso] = await Promise.all([
        binding !== null && binding.orgId === null && requestedOrgId !== null
          ? resolveOrgAuthorityOrNull(ports, binding.accountId, requestedOrgId, {
              requireSsoAuthority: false,
            })
          : authorityOf(binding),
        personalSsoOf(binding),
        sessionSsoOf(binding),
      ]);
      const result = await store.transaction(
        tx => refreshFirstParty(tx, { ...input, requestedOrgId }, authority, sessionSso, personal),
        { lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS }
      );
      if (result.outcome === 'issued') {
        await observePersonalDomain(binding, personal, {
          flow: 'first_party_refresh',
          clientKind: 'first_party',
          grantId: binding?.grantId ?? undefined,
        });
      }
      return result;
    },
    async refreshThirdParty(input) {
      const binding = await store.drizzle(db => thirdPartyBindingByToken(db, input.tokenHash));
      if (bindingReachesAuthority(binding, mode)) release?.();
      const [authority, personal, sessionSso, serviceAccount] = await Promise.all([
        authorityOf(binding),
        personalSsoOf(binding),
        sessionSsoOf(binding),
        delegatedServiceAccountMembership(ports.orgs, binding),
      ]);
      const result = await store.transaction(tx =>
        refreshThirdParty(tx, input, authority, sessionSso, personal, serviceAccount)
      );
      if (result.outcome === 'issued') {
        await observePersonalDomain(binding, personal, {
          flow: 'third_party_refresh',
          clientKind: 'third_party',
          grantId: binding?.grantId ?? undefined,
        });
      }
      return result;
    },
    revoke: input => store.transaction(tx => revokeRefresh(tx, input)),

    async introspect(input) {
      const binding = await store.drizzle(db => grantBindingByToken(db, input.tokenHash));
      if (bindingReachesAuthority(binding, mode)) release?.();
      const [authority, personal, sessionSso] = await Promise.all([
        authorityOf(binding),
        personalSsoOf(binding),
        sessionSsoOf(binding),
      ]);
      const result = await store.transaction(
        tx => introspectRefresh(tx, input, authority, sessionSso, personal),
        { lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS }
      );
      if (result.outcome === 'active') {
        await observePersonalDomain(binding, personal, {
          flow: 'introspection',
          clientKind: 'first_party',
          grantId: binding?.grantId ?? undefined,
        });
      }
      return result;
    },

    async exchangeDelegated(input) {
      // `grantId` names a consent family for a third-party client and a refresh grant for a
      // first-party one, so the live authority is read from the table that holds it.
      const binding = await store.drizzle(db =>
        input.clientKind === 'third_party'
          ? thirdPartyFamilyBinding(db, input.grantId)
          : grantBinding(db, input.grantId)
      );
      if (bindingReachesAuthority(binding, mode)) release?.();
      const personal = await personalSsoOf(binding);
      const [authority, sessionSso] = await Promise.all([
        authorityOf(binding),
        // A personal binding already resolved its original connection inside `personal`; an
        // organization-bound one still needs it for the delegated original-connection check.
        binding === null || binding.orgId === null
          ? Promise.resolve(personal.sessionSso ?? null)
          : sessionSsoOf(binding),
      ]);
      const result = await store.transaction(tx =>
        exchangeDelegated(tx, input, authority, sessionSso, personal)
      );
      if (result.outcome === 'issued') {
        await observePersonalDomain(binding, personal, {
          flow: 'delegated_exchange',
          clientKind: input.clientKind,
          grantId: input.grantId,
        });
      }
      return result;
    },

    async exchangeHomeWidget(input) {
      // Canonicalize the requested organization before authority reads and the statement so a
      // case variant of a stored uuid never reaches an outbound lookup or the audit attributes.
      const orgId = input.orgId?.toLowerCase() ?? null;
      const canonicalInput = { ...input, orgId };
      const parent = await store.drizzle(db =>
        grantBindingByToken(db, canonicalInput.parentTokenHash)
      );
      if (bindingReachesAuthority(parent, mode, orgId)) release?.();
      const [authority, personal, sessionSso] = await Promise.all([
        parent === null
          ? Promise.resolve<OrgAuthorityAnswer | null>(null)
          : resolveOrgAuthorityOrNull(ports, parent.accountId, parent.orgId ?? orgId, {
              requireSsoAuthority: parent.requireSsoAuthority === true,
            }),
        personalSsoOf(parent),
        sessionSsoOf(parent),
      ]);
      const result = await store.transaction(tx =>
        exchangeWidget(tx, canonicalInput, authority, sessionSso, personal)
      );
      if (result.outcome === 'issued') {
        await observePersonalDomain(parent, personal, {
          flow: 'home_widget',
          clientKind: 'first_party',
          grantId: parent?.grantId ?? input.parentGrantId,
        });
      }
      return result;
    },

    consumeJti: use => store.drizzle(db => consumeJtiUse(db, use)),
    storePushedRequest: async input => {
      if (input.dpopProof === undefined) {
        return store.drizzle(db => insertPushedAuthorizationRequest(db, input));
      }
      const collisionRollback = new Error('pushed request hash collision');
      try {
        return await store.transaction(async tx => {
          const result = await insertPushedAuthorizationRequest(tx, input);
          // Roll back `dpop_proofs` consumption on a hash collision so the retry with a fresh id succeeds.
          if (result === 'collision') throw collisionRollback;
          return result;
        });
      } catch (error) {
        if (error === collisionRollback) return 'collision';
        throw error;
      }
    },
    consumePushedRequest: input =>
      store.drizzle(db => consumePushedAuthorizationRequest(db, input)),
  };
}
