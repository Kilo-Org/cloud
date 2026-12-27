import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type UtsEnvironment,
  type UtsOrgsListItem,
  type UtsOrgsListResponse,
  UTS_GRANT_TYPES,
} from '@kilocode/uts-contracts';
import { and, desc, eq, gt, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import {
  IdentityStoreError,
  type IdentityStore,
  type IdentityStoreRun,
  type IdentityStoreSession,
  type UtsDb,
  type WaitUntil,
  createIdentityStoreSession,
} from '../db/client';
import {
  accounts,
  browserSessions,
  passkeyCredentials,
  stepUps,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../db/schema';
import { recentSignInInterval, subjectNotRevoked } from '../bff/session-queries';
import { recordThirdPartyFamilyRevocations } from '../grants/end';
import type { FeedEntry } from '../revocation/entries';
import { feedEntriesOfTransaction } from '../revocation/store';
import { requiresSelectedOrgProof, sessionAuthorityTarget } from '../sso-authority/prefetch';
import type { OrgsDirectory, SsoAuthority } from '../sso-authority/ports';
import {
  type OrgAuthority,
  type OrgAuthorityAnswer,
  browserSessionProofMatches,
  orgsListOf,
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
} from '../sso-authority/ports';
import {
  authorityAnswerFenced,
  orgAuthorityUnavailable,
  selectedOrgSsoFromBrowser,
} from '../subjects/selected-sso';
import { checkOrgConsentSso, grantConsent, withdrawConsent } from './consent-store';
import { CACHE_MIN, CACHE_MAX } from './limits';
import {
  type ClientMetadata,
  postLogoutRedirectUrisOfDocument,
  servesIdTokenAlg,
} from './metadata';

/** A cached third-party client that may authorize. */
export type ThirdPartyClientRecord = {
  clientId: string;
  name: string;
  redirectUris: string[];
  /** Where `/logout` may return; absent when the document names none (`redirectUris` then count). */
  postLogoutRedirectUris?: string[];
  /** The document asks for ID Tokens in an algorithm UTS does not serve: it gets no OIDC scope. */
  idTokenAlgUnserved?: boolean;
  authorizationCode: boolean;
  deviceGrant: boolean;
};

export type CachedClient =
  | { status: 'blocked' }
  | {
      status: 'active';
      record: ThirdPartyClientRecord;
      etag: string | null;
      /** The parsed freshness lifetime in seconds, preserved by a headerless 304 revalidation. */
      cacheSeconds: number;
      /** When the stored document was fetched; a save names it to replace only this version. */
      fetchedAt: string;
      /** Whether the copy is inside its cache time; a stale copy is revalidated first. */
      fresh: boolean;
    };

export type SaveClientInput = {
  clientId: string;
  metadata: ClientMetadata;
  etag: string | null;
  cacheSeconds: number;
  /**
   * The `fetchedAt` of the row the fetch started from, or null when there was no row. The save
   * replaces only that version, so two fetches committed in reverse order never overwrite the
   * newer document with the older answer.
   */
  expectedFetchedAt: string | null;
};

export type GrantConsentInput = {
  environment: UtsEnvironment;
  sessionTokenHash: Uint8Array;
  clientId: string;
  orgId: string | null;
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
  serviceAccountId?: string | null;
  /** The canonical resource set the request named (`PendingAuthorization.resources`). */
  resources?: readonly string[];
  /**
   * The request carries RFC 9396 `authorization_details`: a consent this call writes approves this
   * request only and never a later one silently (`requires_review`).
   */
  requiresReview?: boolean;
};

export type GrantConsentResult =
  | {
      outcome: 'granted';
      consentId: string;
      selectedSso?: { connection: string; organization: string; activation: string };
    }
  | { outcome: 'no_session' | 'unknown_client' | 'org_denied' | 'gate_required' };

export type FindConsentInput = {
  accountId: string;
  clientId: string;
  orgId: string | null;
  scopes: readonly string[];
  /** The canonical resource set the request named; a consent matches only the same set. */
  resources?: readonly string[];
  selectedOrganizationBrowser?: { sessionId: string; authTime: Date };
};

export type ConsentListing = {
  consentId: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  orgId: string | null;
  grantedAt: Date;
};

export type WithdrawConsentInput = {
  environment: UtsEnvironment;
  sessionTokenHash: Uint8Array;
  consentId: string;
  expectedAccountId?: string;
};

/** One keyset page boundary of the apps listing: the last consent of the page before it. `grantedAt` is the exact PostgreSQL timestamp text, so microsecond precision survives the round trip. */
export type ConsentCursor = { grantedAt: string; consentId: string };

export type AccountConsents = {
  accountId: string;
  primaryEmail: string;
  consents: ConsentListing[];
  /** The boundary of the next page of older consents, or null on the last page. */
  nextCursor: ConsentCursor | null;
};

/** The outcome and the feed entries of the families the statement ended, which the caller publishes. */
export type WithdrawConsentResult =
  | {
      outcome: 'withdrawn';
      endedFamilies: number;
      /** Active consents the account still holds for the same client after this withdrawal. */
      remainingForClient: number;
      feedEntries: FeedEntry[];
    }
  | { outcome: 'wrong_account'; primaryEmail: string }
  | { outcome: 'not_found' }
  | { outcome: 'no_session' };

export type ConsentOrganization = {
  id: string;
  name: string;
  lastConsented: boolean;
  canManageServiceAccounts?: boolean;
  serviceAccounts?: readonly { kiloUserId: string; name: string }[];
};

export type ReadConsentViewInput = {
  accountId: string;
  clientId: string;
  browserSessionId: string;
  rpId: string;
  scopes: readonly string[];
  resources?: readonly string[];
  /** Read the live organizations directory and the most recent active organization consent. */
  organizations: boolean;
  /** Test whether this browser session already holds a fresh gate step-up. */
  freshGateStepUp: boolean;
  /** Read whether the account has a passkey for the relying party. */
  passkey: boolean;
  /** Read the organizations whose active consent the picker can reuse. */
  exactConsentedOrganizations: boolean;
  /**
   * Also return the active consent that matches this request (`findConsent` semantics) in the
   * same statement, so the consent page needs no separate lookup first.
   */
  reusableConsent?: { orgId: string | null };
};

type ConsentViewRow = {
  last_organization?: string | null;
  has_fresh_gate_step_up?: boolean;
  has_passkey?: boolean | null;
  exact_consented_organizations?: (string | null)[] | null;
  reusable_consent_id?: string | null;
};

export type ConsentViewRead = {
  organizations: readonly ConsentOrganization[];
  hasFreshGateStepUp: boolean;
  /**
   * Whether the account has a passkey for the relying party. Undefined when the check was not
   * requested, or when a fresh gate step-up short-circuited the step-up checks.
   */
  hasPasskey: boolean | undefined;
  /**
   * The organizations whose active consent the picker can reuse. Undefined when the check was not
   * requested, or when a fresh gate step-up short-circuited the step-up checks.
   */
  exactConsentedOrganizations: ReadonlySet<string | null> | undefined;
  /** The reusable consent found by the same statement; undefined when not requested. */
  reusableConsentId?: string | null;
};

export type ThirdPartyStore = {
  /** The cached client, or null when UTS has never stored one under this id. */
  readClient(clientId: string): Promise<CachedClient | null>;
  /**
   * Stores a fetched document, replacing only the version named by `expectedFetchedAt` (or
   * creating the row when null). A blocked client keeps its status and its old document; a row
   * another fetch committed first is the newer document and the save answers it unchanged.
   */
  saveClient(input: SaveClientInput): Promise<CachedClient>;
  /**
   * Moves the cache time of a document its host revalidated with `304`, but only while the row is
   * still active and still carries the ETag that was revalidated. A qualified `private` that names
   * `etag` (`omitEtag`) clears the stored ETag (RFC 9111 sections 4.3.4 and 5.2). Answers the
   * authoritative row: a client blocked (or a document replaced) while the revalidation was in
   * flight keeps its current status and redirect URIs. Null when the row no longer exists.
   */
  extendClient(
    clientId: string,
    cacheSeconds: number,
    expectedEtag: string | null,
    omitEtag?: boolean
  ): Promise<CachedClient | null>;
  /**
   * The account's organizations, each with its name, and the most recent active organization
   * consent for this client. The list is the live Web answer; `retry` throws a retryable store
   * error so the page shows its try-again state.
   */
  consentOrganizations(accountId: string, clientId: string): Promise<ConsentOrganization[]>;
  /**
   * The read-only consent screen pre-read: one Postgres statement for the requested subqueries,
   * run concurrently with the live organizations directory when it is needed.
   */
  readConsentView(input: ReadConsentViewInput): Promise<ConsentViewRead>;
  /**
   * The active consent of the account that covers every scope for exactly these resources (none
   * named matches only a consent that named none), or null. A consent written for a request with
   * RFC 9396 details (`requires_review`) never matches: it approved that request only.
   */
  findConsent(input: FindConsentInput): Promise<string | null>;
  /**
   * The organizations (and `null` for the account itself) whose active consent this client holds
   * for exactly these scopes and resources, which `grantConsent` reuses without the tier B check.
   * Only consents the picker offers count: one that names a selected SSO activation is bound to
   * that sign-in.
   */
  exactConsentedOrganizations(
    accountId: string,
    clientId: string,
    scopes: readonly string[],
    resources?: readonly string[]
  ): Promise<ReadonlySet<string | null>>;
  /**
   * Whether this browser session holds a gate step-up completed within 10 minutes: the passkey
   * check the tier B gate accepts beside a recent sign-in.
   */
  hasFreshGateStepUp(accountId: string, browserSessionId: string): Promise<boolean>;
  /** Whether the account has a passkey for the relying party: a step-up needs one to run. */
  hasPasskey(accountId: string, rpId: string): Promise<boolean>;
  /**
   * Read-only pre-check confirming the browser session is live and satisfies the selected
   * organization's SSO policy before inline Service Account creation writes to Web.
   */
  checkOrgConsentSso?(
    sessionTokenHash: Uint8Array,
    orgId: string
  ): Promise<'allowed' | 'org_denied' | 'no_session'>;
  grantConsent(input: GrantConsentInput): Promise<GrantConsentResult>;
  /** The active consents of the account the session cookie names; null without a live session. */
  listConsents(
    sessionTokenHash: Uint8Array,
    cursor?: ConsentCursor | null
  ): Promise<AccountConsents | null>;
  withdrawConsent(input: WithdrawConsentInput): Promise<WithdrawConsentResult>;
  /**
   * Revokes every live grant family of a client whose metadata document now names another client
   * id (CIMD section 6.1), and answers the feed entries of the families it ended, which the caller
   * publishes.
   */
  revokeClientFamilies(clientId: string): Promise<FeedEntry[]>;
};

export type ThirdPartyAccess = <Result>(
  work: (store: ThirdPartyStore) => Promise<Result>
) => Promise<Result>;

export const declaresDeviceGrant = sql<boolean>`${thirdPartyClients.document} @> ${JSON.stringify({ grant_types: [UTS_GRANT_TYPES.deviceCode] })}::jsonb`;

/** Refresh stays eligible when the document omits `grant_types`, never when it lists grants without it. A declared device grant counts: its clients must enumerate `grant_types` for the device grant itself, and that grant's token answer carries the refresh token. Parenthesized so it can sit inside an AND chain. */
export const allowsRefreshGrant = sql<boolean>`(NOT (${thirdPartyClients.document} ? 'grant_types') OR ${thirdPartyClients.document} @> ${JSON.stringify({ grant_types: [UTS_GRANT_TYPES.refreshToken] })}::jsonb OR ${thirdPartyClients.document} @> ${JSON.stringify({ grant_types: [UTS_GRANT_TYPES.deviceCode] })}::jsonb)`;

const clientFields = {
  status: thirdPartyClients.status,
  name: thirdPartyClients.clientName,
  redirectUris: thirdPartyClients.redirectUris,
  // An explicit JSON `null` reads as `false`, so SQL NULL means only that the member is absent.
  postLogoutRedirectUris: sql<unknown>`coalesce(nullif(${thirdPartyClients.document} -> 'post_logout_redirect_uris', 'null'::jsonb), CASE WHEN ${thirdPartyClients.document} ? 'post_logout_redirect_uris' THEN 'false'::jsonb END)`,
  idTokenAlg: sql<unknown>`${thirdPartyClients.document} -> 'id_token_signed_response_alg'`,
  etag: thirdPartyClients.etag,
  fetchedAt: thirdPartyClients.fetchedAt,
  authorizationCode: sql<boolean>`NOT (${thirdPartyClients.document} ? 'grant_types') OR ${thirdPartyClients.document} @> ${JSON.stringify({ grant_types: [UTS_GRANT_TYPES.authorizationCode] })}::jsonb`,
  deviceGrant: declaresDeviceGrant,
  cacheSeconds: thirdPartyClients.cacheSeconds,
};

const clientFresh = gt(thirdPartyClients.cacheExpiresAt, sql`now()`);

/** Exactly the canonical resource set a request named, or none when it named none. */
function sameResources(resources: readonly string[] | undefined): SQL {
  return sql`${thirdPartyConsents.resources} IS NOT DISTINCT FROM ${sql.param(resources ?? null)}::text[]`;
}

/** Maps a live organizations answer and the account's latest organization consent to the picker. */
function consentOrganizationsOf(
  organizations: readonly UtsOrgsListItem[],
  lastOrganization: string | null
): ConsentOrganization[] {
  return organizations.map(organization => ({
    id: organization.id,
    name: organization.name,
    lastConsented: organization.id === lastOrganization,
    ...(organization.role === 'owner' || organization.role === 'admin'
      ? { canManageServiceAccounts: true }
      : {}),
    ...(organization.serviceAccounts !== undefined && organization.serviceAccounts.length > 0
      ? { serviceAccounts: organization.serviceAccounts }
      : {}),
  }));
}

/**
 * One account's live authority in one organization, read before a consent statement's
 * transaction. Without both ports there is no answer, and only a request that names no
 * organization can proceed.
 */
function consentAuthority(
  orgs: OrgsDirectory | null,
  sso: SsoAuthority | null,
  accountId: string | null,
  orgId: string | null,
  requireSsoAuthority = false
): Promise<OrgAuthorityAnswer | null> {
  return accountId === null || orgId === null || orgs === null || sso === null
    ? Promise.resolve(null)
    : resolveOrgAuthorityOrNull({ orgs, sso }, accountId, orgId, { requireSsoAuthority });
}

function cacheWindow(cacheSeconds: number) {
  if (!Number.isInteger(cacheSeconds) || cacheSeconds < CACHE_MIN || cacheSeconds > CACHE_MAX) {
    throw new IdentityStoreError('permanent', {
      sqlState: '22023',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
  }
  return {
    fetchedAt: sql`now()`,
    cacheExpiresAt: sql`now() + make_interval(secs => ${cacheSeconds}::integer)`,
  };
}

function cachedClient(
  clientId: string,
  row: Pick<
    typeof thirdPartyClients.$inferSelect,
    'status' | 'redirectUris' | 'etag' | 'fetchedAt' | 'cacheSeconds'
  > & {
    name: string;
    /** The document's `post_logout_redirect_uris`: null when absent, false for a JSON `null`. */
    postLogoutRedirectUris: unknown;
    /** The document's `id_token_signed_response_alg` as stored. */
    idTokenAlg: unknown;
    fresh: boolean;
    authorizationCode: boolean;
    deviceGrant: boolean;
  }
): CachedClient {
  if (row.status === 'blocked') return { status: 'blocked' };
  const postLogoutRedirectUris = postLogoutRedirectUrisOfDocument(row.postLogoutRedirectUris);
  return {
    status: 'active',
    record: {
      clientId,
      name: row.name,
      redirectUris: row.redirectUris,
      ...(postLogoutRedirectUris === undefined ? {} : { postLogoutRedirectUris }),
      ...(servesIdTokenAlg(row.idTokenAlg) ? {} : { idTokenAlgUnserved: true }),
      authorizationCode: row.authorizationCode,
      deviceGrant: row.deviceGrant,
    },
    etag: row.etag,
    cacheSeconds: row.cacheSeconds,
    fetchedAt: row.fetchedAt,
    fresh: row.fresh,
  };
}

type ThirdPartyStatementRunner = {
  run: IdentityStoreRun;
  release?: () => void;
};

/** Every third-party statement over one identity-store connection. */
export function identityStoreThirdParty(
  store: IdentityStore,
  orgs: OrgsDirectory | null,
  sso: SsoAuthority | null
): ThirdPartyStore {
  return identityStoreThirdPartyWithRunner({ run: work => work(store) }, orgs, sso);
}

function identityStoreThirdPartyWithRunner(
  runner: ThirdPartyStatementRunner,
  orgs: OrgsDirectory | null,
  sso: SsoAuthority | null
): ThirdPartyStore {
  const drizzle = <Result>(work: (db: UtsDb) => PromiseLike<Result>): Promise<Result> =>
    runner.run(store => store.drizzle(work));
  const transaction = <Result>(work: (tx: UtsDb) => PromiseLike<Result>): Promise<Result> =>
    runner.run(store => store.transaction(work));
  const release = (): void => runner.release?.();
  const unavailable = () =>
    new IdentityStoreError('retryable', {
      sqlState: '40001',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
  /**
   * The live authority of a session's stored WorkOS connection, resolved before a consent
   * statement's transaction: a session through a disabled or rotated connection is not live.
   * Undefined without an SSO port. `/signin/apps` consent listings resolve it from the main
   * read-only query projection instead.
   */
  const sessionSsoFor = async (
    sessionTokenHash: Uint8Array
  ): Promise<OrgAuthority | null | undefined> => {
    if (sso === null) return undefined;
    const target = await drizzle(db => sessionAuthorityTarget(db, sessionTokenHash));
    const connection = target?.connection ?? null;
    if (connection === null) return null;
    release();
    return await ssoAuthorityForConnection(sso, connection);
  };
  /**
   * The consent pre-reads: one browser-session target for both the organization authority and
   * the session's connection authority, resolved concurrently. Without an SSO port neither
   * authority applies, so the session query is skipped altogether.
   */
  const consentPrefetch = async (
    sessionTokenHash: Uint8Array,
    orgId: string | null,
    requireSsoAuthority: boolean
  ): Promise<[OrgAuthorityAnswer | null, OrgAuthority | null | undefined]> => {
    if (sso === null) return [null, undefined];
    const target = await drizzle(db => sessionAuthorityTarget(db, sessionTokenHash));
    const connection = target?.connection ?? null;
    // Release only when an external lookup is pending; otherwise the next statement reuses it.
    if (connection !== null || (orgs !== null && target?.accountId != null && orgId !== null)) {
      release();
    }
    return await Promise.all([
      consentAuthority(orgs, sso, target?.accountId ?? null, orgId, requireSsoAuthority),
      connection === null ? null : ssoAuthorityForConnection(sso, connection),
    ]);
  };
  return {
    async readClient(clientId) {
      return drizzle(async db => {
        const [row] = await db
          .select({ ...clientFields, fresh: sql<boolean>`${clientFresh}` })
          .from(thirdPartyClients)
          .where(eq(thirdPartyClients.clientId, clientId));
        return row ? cachedClient(clientId, row) : null;
      });
    },

    async saveClient(input) {
      const { clientId, metadata, etag, cacheSeconds, expectedFetchedAt } = input;
      const { fetchedAt, cacheExpiresAt } = cacheWindow(cacheSeconds);
      return transaction(async tx => {
        // The write replaces only the version the fetch started from: a row that another fetch
        // committed first is the newer document, and the older answer leaves it alone.
        const written =
          expectedFetchedAt === null
            ? await tx.execute<{ fetched_at: string }>(sql`
                INSERT INTO ${thirdPartyClients} (
                  client_id, client_name, redirect_uris, document, etag, fetched_at, cache_expires_at,
                  cache_seconds
                ) VALUES (
                  ${clientId}, ${metadata.client_name}, ${sql.param(metadata.redirect_uris)}::text[],
                  ${JSON.stringify(metadata)}::jsonb, ${etag}, ${fetchedAt}, ${cacheExpiresAt},
                  ${cacheSeconds}
                )
                ON CONFLICT ON CONSTRAINT third_party_clients_pkey DO NOTHING
                RETURNING fetched_at::text AS fetched_at
              `)
            : await tx.execute<{ fetched_at: string }>(sql`
                UPDATE ${thirdPartyClients} SET
                  client_name = ${metadata.client_name},
                  redirect_uris = ${sql.param(metadata.redirect_uris)}::text[],
                  document = ${JSON.stringify(metadata)}::jsonb,
                  etag = ${etag},
                  fetched_at = ${fetchedAt},
                  cache_expires_at = ${cacheExpiresAt},
                  cache_seconds = ${cacheSeconds}
                WHERE client_id = ${clientId}
                  AND status = 'active'
                  AND fetched_at = ${expectedFetchedAt}::timestamptz
                RETURNING fetched_at::text AS fetched_at
              `);
        if (written.rows.length > 0) {
          return cachedClient(clientId, {
            status: 'active',
            name: metadata.client_name,
            redirectUris: metadata.redirect_uris,
            postLogoutRedirectUris:
              metadata.post_logout_redirect_uris === null
                ? false
                : metadata.post_logout_redirect_uris,
            idTokenAlg: metadata.id_token_signed_response_alg,
            authorizationCode:
              metadata.grant_types?.includes(UTS_GRANT_TYPES.authorizationCode) ?? true,
            deviceGrant: metadata.grant_types?.includes(UTS_GRANT_TYPES.deviceCode) ?? false,
            etag,
            cacheSeconds,
            fetchedAt: written.rows[0].fetched_at,
            fresh: true,
          });
        }

        // The row another writer committed decides: a blocked client is refused, and a document
        // that replaced the one the fetch started from answers its own current redirect URIs.
        const [current] = await tx
          .select({ ...clientFields, fresh: sql<boolean>`${clientFresh}` })
          .from(thirdPartyClients)
          .where(eq(thirdPartyClients.clientId, clientId));
        if (!current) throw new Error('client upsert returned no row');
        return cachedClient(clientId, current);
      });
    },

    async extendClient(clientId, cacheSeconds, expectedEtag, omitEtag = false) {
      const { cacheExpiresAt } = cacheWindow(cacheSeconds);
      return transaction(async tx => {
        const [extended] = await tx
          .update(thirdPartyClients)
          // A 304 says the document is the one the row already holds: the cache window moves, and
          // `fetched_at` stays the generation `saveClient`'s compare-and-set replaces, so a fetch
          // that started from it still replaces this row. A qualified `private` naming `etag`
          // forbids a shared cache from storing that field, so the ETag clears with the extension.
          .set(
            omitEtag
              ? { cacheExpiresAt, cacheSeconds, etag: null }
              : { cacheExpiresAt, cacheSeconds }
          )
          .where(
            and(
              eq(thirdPartyClients.clientId, clientId),
              eq(thirdPartyClients.status, 'active'),
              expectedEtag === null
                ? isNull(thirdPartyClients.etag)
                : eq(thirdPartyClients.etag, expectedEtag)
            )
          )
          .returning({ ...clientFields, fresh: sql<boolean>`true` });
        if (extended) return cachedClient(clientId, extended);
        // Another isolate blocked the client or replaced its document while the 304 was in
        // flight. The row it wrote decides: a blocked client is refused, and a replaced document
        // answers its current redirect URIs.
        const [current] = await tx
          .select({ ...clientFields, fresh: sql<boolean>`${clientFresh}` })
          .from(thirdPartyClients)
          .where(eq(thirdPartyClients.clientId, clientId));
        return current ? cachedClient(clientId, current) : null;
      });
    },

    async findConsent(input) {
      if (input.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)) {
        const browser = input.selectedOrganizationBrowser;
        const orgId = input.orgId;
        if (input.scopes.length !== 1 || orgId === null || browser === undefined) return null;
        if (orgs !== null && sso !== null) release();
        const authority = await consentAuthority(orgs, sso, input.accountId, orgId, true);
        return transaction(async tx => {
          // Read-only consent lookup: a fenced (stale) answer finds no consent.
          if (await authorityAnswerFenced(tx, input.accountId, authority)) return null;
          const proof = await selectedOrgSsoFromBrowser(
            tx,
            authority,
            browser.sessionId,
            input.accountId,
            browser.authTime.toISOString(),
            orgId
          );
          if (!proof) return null;
          const { rows } = await tx.execute(sql`SELECT id FROM ${thirdPartyConsents}
            WHERE account_id = ${input.accountId} AND client_id = ${input.clientId} AND org_id = ${orgId}
              AND scopes = ${sql.param(input.scopes)}::text[] AND status = 'active'
              AND selected_sso_activation = ${proof.activation}
              AND NOT requires_review AND ${sameResources(input.resources)}`);
          return typeof rows[0]?.id === 'string' ? rows[0].id : null;
        });
      }
      return drizzle(async db => {
        const [row] = await db
          .select({ id: thirdPartyConsents.id })
          .from(thirdPartyConsents)
          .where(
            and(
              eq(thirdPartyConsents.accountId, input.accountId),
              eq(thirdPartyConsents.clientId, input.clientId),
              sql`${thirdPartyConsents.orgId} IS NOT DISTINCT FROM ${input.orgId}::uuid`,
              sql`${thirdPartyConsents.scopes} @> ${sql.param(input.scopes)}::text[]`,
              sql`${thirdPartyConsents.serviceAccountId} IS NULL`,
              sameResources(input.resources),
              eq(thirdPartyConsents.requiresReview, false),
              eq(thirdPartyConsents.status, 'active')
            )
          )
          .orderBy(desc(thirdPartyConsents.grantedAt))
          .limit(1);
        return row?.id ?? null;
      });
    },

    exactConsentedOrganizations: (accountId, clientId, scopes, resources) =>
      drizzle(async db => {
        const rows = await db
          .select({ orgId: thirdPartyConsents.orgId })
          .from(thirdPartyConsents)
          .where(
            and(
              eq(thirdPartyConsents.accountId, accountId),
              eq(thirdPartyConsents.clientId, clientId),
              // The statement's own test (`consent-store.ts`): the same scope and resource sets,
              // the same status, no selected SSO activation, and not review-bound, so a picker
              // offers exactly what it reuses.
              sql`${thirdPartyConsents.scopes} = ${sql.param(scopes)}::text[]`,
              sameResources(resources),
              isNull(thirdPartyConsents.selectedSsoActivation),
              isNull(thirdPartyConsents.serviceAccountId),
              eq(thirdPartyConsents.requiresReview, false),
              eq(thirdPartyConsents.status, 'active')
            )
          );
        return new Set(rows.map(row => row.orgId));
      }),
    async readConsentView(input) {
      const directory = orgs;
      if (input.organizations && directory === null && input.reusableConsent === undefined) {
        throw unavailable();
      }
      const fields: SQL[] = [];
      if (input.reusableConsent !== undefined) {
        fields.push(sql`(
          SELECT ${thirdPartyConsents.id}
          FROM ${thirdPartyConsents}
          WHERE ${thirdPartyConsents.accountId} = ${input.accountId}
            AND ${thirdPartyConsents.clientId} = ${input.clientId}
            AND ${thirdPartyConsents.orgId} IS NOT DISTINCT FROM ${input.reusableConsent.orgId}::uuid
            AND ${thirdPartyConsents.scopes} @> ${sql.param(input.scopes)}::text[]
            AND ${thirdPartyConsents.serviceAccountId} IS NULL
            AND ${sameResources(input.resources)}
            AND ${thirdPartyConsents.selectedSsoActivation} IS NULL
            AND ${thirdPartyConsents.requiresReview} = false
            AND ${thirdPartyConsents.status} = 'active'
          ORDER BY ${thirdPartyConsents.grantedAt} DESC
          LIMIT 1
        ) AS reusable_consent_id`);
      }
      if (input.organizations) {
        fields.push(sql`(
          SELECT ${thirdPartyConsents.orgId}
          FROM ${thirdPartyConsents}
          WHERE ${thirdPartyConsents.accountId} = ${input.accountId}
            AND ${thirdPartyConsents.clientId} = ${input.clientId}
            AND ${thirdPartyConsents.status} = 'active'
            AND ${thirdPartyConsents.orgId} IS NOT NULL
          ORDER BY ${thirdPartyConsents.grantedAt} DESC, ${thirdPartyConsents.id} DESC
          LIMIT 1
        ) AS last_organization`);
      }
      const gateFresh = input.freshGateStepUp
        ? sql`EXISTS (
            SELECT 1
            FROM ${stepUps}
            WHERE ${stepUps.accountId} = ${input.accountId}
              AND ${stepUps.browserSessionId} = ${input.browserSessionId}
              AND ${stepUps.deviceSessionId} IS NULL
              AND ${stepUps.purpose} = 'gate'
              AND ${stepUps.completedAt} > now() - ${recentSignInInterval}
              AND ${stepUps.expiresAt} > now()
          )`
        : sql`false`;
      if (input.freshGateStepUp) {
        fields.push(sql`(SELECT fresh FROM gate) AS has_fresh_gate_step_up`);
      }
      if (input.passkey) {
        fields.push(sql`CASE WHEN (SELECT fresh FROM gate) THEN NULL ELSE EXISTS (
          SELECT 1
          FROM ${passkeyCredentials}
          WHERE ${passkeyCredentials.accountId} = ${input.accountId}
            AND ${passkeyCredentials.rpId} = ${input.rpId}
        ) END AS has_passkey`);
      }
      if (input.exactConsentedOrganizations) {
        fields.push(sql`CASE WHEN (SELECT fresh FROM gate) THEN NULL ELSE (
          SELECT coalesce(jsonb_agg(${thirdPartyConsents.orgId}), '[]'::jsonb)
          FROM ${thirdPartyConsents}
          WHERE ${thirdPartyConsents.accountId} = ${input.accountId}
            AND ${thirdPartyConsents.clientId} = ${input.clientId}
            AND ${thirdPartyConsents.scopes} = ${sql.param(input.scopes)}::text[]
            AND ${sameResources(input.resources)}
            AND ${thirdPartyConsents.selectedSsoActivation} IS NULL
            AND ${thirdPartyConsents.serviceAccountId} IS NULL
            AND ${thirdPartyConsents.requiresReview} = false
            AND ${thirdPartyConsents.status} = 'active'
        ) END AS exact_consented_organizations`);
      }
      if (fields.length === 0) {
        return {
          organizations: [],
          hasFreshGateStepUp: false,
          hasPasskey: undefined,
          exactConsentedOrganizations: undefined,
        };
      }
      const executeView = () =>
        drizzle(db =>
          db.execute<ConsentViewRow>(
            sql`WITH gate AS (SELECT ${gateFresh} AS fresh) SELECT ${sql.join(fields, sql`, `)}`
          )
        );
      const listOrganizations = (): Promise<UtsOrgsListResponse | null> =>
        input.organizations && directory !== null
          ? (async () => directory({ appUserId: input.accountId }))()
          : Promise.resolve(null);
      const viewOf = (
        row: ConsentViewRow,
        organizations: readonly UtsOrgsListItem[],
        reusableConsentId?: string | null
      ): ConsentViewRead => ({
        organizations: consentOrganizationsOf(organizations, row.last_organization ?? null),
        hasFreshGateStepUp: row.has_fresh_gate_step_up ?? false,
        hasPasskey: row.has_passkey ?? undefined,
        exactConsentedOrganizations:
          row.exact_consented_organizations == null
            ? undefined
            : new Set(row.exact_consented_organizations),
        ...(input.reusableConsent !== undefined && {
          reusableConsentId: reusableConsentId ?? null,
        }),
      });
      if (input.reusableConsent !== undefined) {
        // Resolve the reusable consent before calling the live directory: a repeat authorization
        // returns from the database alone, as `findConsent` did before the lookup was merged.
        const [queryResult] = await Promise.allSettled([executeView()]);
        if (queryResult.status === 'rejected') throw queryResult.reason;
        const row = queryResult.value.rows[0] ?? {};
        const reusableConsentId =
          typeof row.reusable_consent_id === 'string' ? row.reusable_consent_id : null;
        let organizations: readonly UtsOrgsListItem[] = [];
        if (reusableConsentId === null && input.organizations) {
          if (directory === null) throw unavailable();
          release();
          const [listedResult] = await Promise.allSettled([listOrganizations()]);
          if (listedResult.status === 'rejected') throw unavailable();
          if (listedResult.value !== null) {
            const parsed = orgsListOf(listedResult.value);
            if (parsed.kind !== 'ok') throw unavailable();
            organizations = parsed.organizations;
          }
        }
        return viewOf(row, organizations, reusableConsentId);
      }
      const externalListingPending = input.organizations && directory !== null;
      const queryWithRelease = executeView().finally(() => {
        if (externalListingPending) release();
      });
      const [queryResult, listedResult] = await Promise.allSettled([
        queryWithRelease,
        listOrganizations(),
      ]);
      if (queryResult.status === 'rejected') throw queryResult.reason;
      const row = queryResult.value.rows[0] ?? {};
      let organizations: readonly UtsOrgsListItem[] = [];
      if (listedResult.status === 'rejected') throw unavailable();
      if (listedResult.value !== null) {
        const parsed = orgsListOf(listedResult.value);
        if (parsed.kind !== 'ok') throw unavailable();
        organizations = parsed.organizations;
      }
      return viewOf(row, organizations);
    },
    hasFreshGateStepUp: (accountId, browserSessionId) =>
      drizzle(async db => {
        const [row] = await db
          .select({ accountId: stepUps.accountId })
          .from(stepUps)
          .where(
            and(
              eq(stepUps.accountId, accountId),
              eq(stepUps.browserSessionId, browserSessionId),
              isNull(stepUps.deviceSessionId),
              eq(stepUps.purpose, 'gate'),
              gt(stepUps.completedAt, sql`now() - ${recentSignInInterval}`),
              gt(stepUps.expiresAt, sql`now()`)
            )
          )
          .limit(1);
        return row !== undefined;
      }),
    hasPasskey: (accountId, rpId) =>
      drizzle(async db => {
        const [row] = await db
          .select({ credentialId: passkeyCredentials.credentialId })
          .from(passkeyCredentials)
          .where(
            and(eq(passkeyCredentials.accountId, accountId), eq(passkeyCredentials.rpId, rpId))
          )
          .limit(1);
        return row !== undefined;
      }),

    async consentOrganizations(accountId, clientId) {
      if (orgs === null) throw unavailable();
      const directory = orgs;
      const listDirectory = () => directory({ appUserId: accountId });
      const lastOrganization = () =>
        drizzle(db =>
          db
            .select({ id: thirdPartyConsents.orgId })
            .from(thirdPartyConsents)
            .where(
              and(
                eq(thirdPartyConsents.accountId, accountId),
                eq(thirdPartyConsents.clientId, clientId),
                eq(thirdPartyConsents.status, 'active'),
                isNotNull(thirdPartyConsents.orgId)
              )
            )
            .orderBy(desc(thirdPartyConsents.grantedAt), desc(thirdPartyConsents.id))
            .limit(1)
            .then(rows => rows[0]?.id ?? null)
        );
      const lastOrganizationWithRelease = lastOrganization().finally(release);
      const [listedResult, lastOrganizationResult] = await Promise.allSettled([
        listDirectory(),
        lastOrganizationWithRelease,
      ]);
      if (listedResult.status === 'rejected') throw unavailable();
      const listed = orgsListOf(listedResult.value);
      if (listed.kind !== 'ok') throw unavailable();
      if (lastOrganizationResult.status === 'rejected') throw lastOrganizationResult.reason;
      return consentOrganizationsOf(listed.organizations, lastOrganizationResult.value);
    },

    checkOrgConsentSso: async (sessionTokenHash, orgId) => {
      const [authority, sessionSso] = await consentPrefetch(sessionTokenHash, orgId, false);
      return await drizzle(db =>
        checkOrgConsentSso(db, sessionTokenHash, orgId, authority, sessionSso)
      );
    },

    grantConsent: async input => {
      const [authority, sessionSso] = await consentPrefetch(
        input.sessionTokenHash,
        input.orgId,
        requiresSelectedOrgProof(input.scopes)
      );
      return await transaction(tx => grantConsent(tx, input, authority, sessionSso));
    },

    async listConsents(sessionTokenHash, cursor) {
      const rows = await drizzle(async db => {
        const consents = db
          .select({
            consentId: thirdPartyConsents.id,
            accountId: thirdPartyConsents.accountId,
            clientId: thirdPartyConsents.clientId,
            clientName: thirdPartyClients.clientName,
            scopes: thirdPartyConsents.scopes,
            orgId: thirdPartyConsents.orgId,
            grantedAt: thirdPartyConsents.grantedAt,
          })
          .from(thirdPartyConsents)
          .innerJoin(thirdPartyClients, eq(thirdPartyClients.clientId, thirdPartyConsents.clientId))
          .where(eq(thirdPartyConsents.status, 'active'))
          .as('active_consents');
        const rows = await db
          .select({
            accountId: accounts.id,
            primaryEmail: accounts.primaryEmail,
            ssoConnectionId: browserSessions.ssoConnectionId,
            ssoOrganizationId: browserSessions.ssoOrganizationId,
            consent: {
              consentId: consents.consentId,
              clientId: consents.clientId,
              clientName: consents.clientName,
              scopes: consents.scopes,
              orgId: consents.orgId,
              grantedAt: consents.grantedAt,
            },
          })
          .from(browserSessions)
          .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
          .leftJoin(
            consents,
            and(
              eq(consents.accountId, browserSessions.accountId),
              ...(cursor === null || cursor === undefined
                ? []
                : [
                    sql`(${consents.grantedAt} <= ${cursor.grantedAt}::timestamptz AND (${consents.grantedAt} < ${cursor.grantedAt}::timestamptz OR ${consents.consentId} > ${cursor.consentId}::uuid))`,
                  ])
            )
          )
          .where(
            and(
              sql`${browserSessions.tokenHash} = ${sessionTokenHash}`,
              eq(browserSessions.status, 'active'),
              gt(browserSessions.idleExpiresAt, sql`now()`),
              gt(browserSessions.expiresAt, sql`now()`),
              eq(accounts.status, 'active'),
              subjectNotRevoked(db, browserSessions.accountId, browserSessions.createdAt)
            )
          )
          .orderBy(sql`${consents.grantedAt} DESC NULLS LAST`, consents.consentId)
          .limit(201);
        return rows;
      });
      if (rows.length === 0) return null;
      // The `/signin/apps` listing reads only a session whose stored SSO proof still names
      // its live authority; a missing or unavailable authority fails closed. The authority
      // is resolved after the read-only query completes, so no query stays open across it.
      if (sso !== null && rows[0].ssoConnectionId !== null) {
        release();
        const sessionSso = await ssoAuthorityForConnection(sso, rows[0].ssoConnectionId);
        if (sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
        if (!browserSessionProofMatches(sessionSso, rows[0])) return null;
      }
      const listings: ConsentListing[] = [];
      const grantedAtTexts: string[] = [];
      for (const { consent } of rows) {
        if (consent) {
          listings.push({ ...consent, grantedAt: new Date(consent.grantedAt) });
          grantedAtTexts.push(consent.grantedAt);
        }
      }
      const nextCursor =
        listings.length > 200
          ? { grantedAt: grantedAtTexts[199], consentId: listings[199].consentId }
          : null;
      return {
        accountId: rows[0].accountId,
        primaryEmail: rows[0].primaryEmail,
        consents: listings.slice(0, 200),
        nextCursor,
      };
    },

    withdrawConsent: async input => {
      const sessionSso = await sessionSsoFor(input.sessionTokenHash);
      return transaction(tx => withdrawConsent(tx, input, sessionSso));
    },

    revokeClientFamilies: async clientId => {
      const batch = 500;
      const entries: FeedEntry[] = [];
      const revokeFamilyBatches = async () => {
        for (;;) {
          const { revokedFamilies, batchEntries } = await transaction(async tx => {
            const { rows } = await tx.execute<{ id: string }>(sql`
              UPDATE ${thirdPartyGrantFamilies} AS family
              SET status = 'revoked', revoked_at = now(), revoke_reason = 'client_blocked'
              WHERE family.id IN (
                SELECT live.id FROM ${thirdPartyGrantFamilies} AS live
                WHERE live.client_id = ${clientId} AND live.status = 'active'
                ORDER BY live.id LIMIT ${batch} FOR UPDATE OF live
              ) AND family.status = 'active'
              RETURNING family.id
            `);
            if (rows.length === 0) return { revokedFamilies: 0, batchEntries: [] };
            await recordThirdPartyFamilyRevocations(
              tx,
              rows.map(row => row.id)
            );
            return {
              revokedFamilies: rows.length,
              batchEntries: await feedEntriesOfTransaction(tx),
            };
          });
          entries.push(...batchEntries);
          if (revokedFamilies === 0) break;
        }
      };
      // Bounded pre-sweep drains historical active families in 500-row transactions so the
      // atomic consent+family pass below never exceeds statement/transaction timeouts even when
      // a consent accumulated thousands of expired bearer-only families.
      await revokeFamilyBatches();
      // Revoke each batch of active consents and any families created since the pre-sweep in the
      // SAME transaction: locking the consent rows FOR UPDATE blocks any concurrent `exchangeCode`
      // (which locks the consent FOR SHARE) from creating a new family between passes, and the
      // deferred `third_party_consents_require_family_revocation` constraint is satisfied on commit.
      for (;;) {
        const { revokedConsents, batchEntries } = await transaction(async tx => {
          const { rows: consentRows } = await tx.execute<{ id: string }>(sql`
            UPDATE ${thirdPartyConsents} AS consent
            SET status = 'revoked', revoked_at = now()
            WHERE consent.id IN (
              SELECT live.id FROM ${thirdPartyConsents} AS live
              WHERE live.client_id = ${clientId} AND live.status = 'active'
              ORDER BY live.id LIMIT ${batch} FOR UPDATE OF live
            ) AND consent.status = 'active'
            RETURNING consent.id
          `);
          if (consentRows.length === 0) return { revokedConsents: 0, batchEntries: [] };
          const consentIds = consentRows.map(row => row.id);
          const { rows: familyRows } = await tx.execute<{ id: string }>(sql`
            UPDATE ${thirdPartyGrantFamilies} AS family
            SET status = 'revoked', revoked_at = now(), revoke_reason = 'client_blocked'
            WHERE family.consent_id = ANY(${sql.param(consentIds)}::uuid[])
              AND family.status = 'active'
            RETURNING family.id
          `);
          if (familyRows.length > 0) {
            await recordThirdPartyFamilyRevocations(
              tx,
              familyRows.map(row => row.id)
            );
          }
          return {
            revokedConsents: consentRows.length,
            batchEntries: await feedEntriesOfTransaction(tx),
          };
        });
        entries.push(...batchEntries);
        if (revokedConsents === 0) break;
      }
      // Sweep any remaining active families whose consent was already revoked earlier.
      await revokeFamilyBatches();
      return entries;
    },
  };
}

/**
 * Runs each operation in a reuse scope: a connection opens lazily on the first database
 * statement, is shared by sequential statements without an intervening external call, and ends
 * in the background when the operation finishes.
 */
export function thirdPartyAccess(
  connectionString: string,
  context: WaitUntil,
  orgs: OrgsDirectory | null,
  sso: SsoAuthority | null,
  session?: IdentityStoreSession
): ThirdPartyAccess {
  return async work => {
    const scopedSession = session ?? createIdentityStoreSession(connectionString, context);
    const runner: ThirdPartyStatementRunner = {
      run: statement => scopedSession.access(statement),
      release: () => scopedSession.release(),
    };
    const store = identityStoreThirdPartyWithRunner(runner, orgs, sso);
    return await scopedSession.scope(() => work(store));
  };
}
