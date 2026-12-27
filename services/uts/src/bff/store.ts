import type {
  BrowserInheritedMembership,
  BrowserReadProxyMintTarget,
  BrowserRecoveryClearTarget,
  BrowserSecretCrudWriteTarget,
  DeviceGrant,
  UtsEnvironment,
  UtsOAuthProvider,
  UtsTicketPurpose,
} from '@kilocode/uts-contracts';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
} from '../db/client';
import {
  resolvePersonalDomainSsoMode,
  type PersonalDomainSsoMode,
} from '../grants/personal-domain-sso-mode';
import {
  noPersonalGrantSso,
  observePersonalDomainSso,
  resolvePersonalGrantSso,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import type { Minted } from '../grants/store';
import type { FeedEntry } from '../revocation/entries';
import {
  resolveOrgAuthority,
  sessionSsoAuthority,
  type AuthorityPorts,
  type OrgAuthority,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import { mintBrowserToken, prepareBrowserToken } from '../token/browser-store';
import type { JtiUse } from './client-auth';
import { listWebDevices } from './devices';
import { openWebMethodAdd } from './method-add';
import { endAllWebSessions, endWebSession, revokeWebDevice } from './session-end';
import { currentHandleSession, exchangeWebCode } from './session-exchange';
import { codeSessionTarget, liveHandleAuthorityTarget } from '../sso-authority/prefetch';
import { classifyBrowserSession, readWebSessionWithAssertion } from './session-queries';
import { issueWebSessionTicket } from './session-tickets';

/** Browser-session operations record the proof JTI and related writes atomically. */

/** A browser session as the BFF sees it; `authTime` and `amr` are the current handle's sign-in. */
export type WebSession = {
  sessionId: string;
  subject: string;
  authTime: Date;
  amr: string[];
  sso: { connection: string; organization: string | null } | null;
  issuedAt: Date;
  idleExpiresAt: Date;
  expiresAt: Date;
};

type TimedMint = Minted & { mintTime: Date };
type SessionTokens = TimedMint & { session: WebSession };

export type WebCodeInput = {
  environment: UtsEnvironment;
  codeHash: Uint8Array;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  assertion: JtiUse;
  handleHash: Uint8Array;
  scopes: readonly string[] | null;
  resources: readonly string[] | null;
  recovery?: { subject: string; freshAfter: Date };
};

export type WebCodeResult =
  | ({ outcome: 'issued' } & SessionTokens)
  /**
   * A valid code whose account a prepared authority hold masks: retryable, and the code stays
   * unconsumed so the same callback completes once the hold aborts.
   */
  | { outcome: 'account_held' }
  | { outcome: 'invalid_grant' | 'invalid_scope' | 'invalid_target' | 'assertion_replay' };

export type HandleInput = {
  environment: UtsEnvironment;
  handleHash: Uint8Array;
  assertion: JtiUse;
};

export type ReadResult =
  | { outcome: 'active'; session: WebSession }
  | { outcome: 'invalid_session' | 'assertion_replay' }
  /** A prepared authority hold masks the account: the same handle works once it clears. */
  | { outcome: 'temporarily_unavailable' };

/** A ticket minted from the live session, for the purpose and audience its scope fixes (C3). */
export type IssueTicketInput = HandleInput & {
  ticketHash: Uint8Array;
  purpose: UtsTicketPurpose;
  audience: string;
  resource: string | null;
  scope: string;
  orgId: string | null;
};
export type IssueTicketResult =
  | { outcome: 'issued'; expiresAt: Date }
  | {
      outcome: 'invalid_session' | 'org_denied' | 'assertion_replay' | 'temporarily_unavailable';
    };

/** `orgId`: the organization the token binds to, or null for none. */
export type MintInput = HandleInput & {
  scope: string;
  stepUp: boolean;
  orgId: string | null;
  inheritedMembership?: BrowserInheritedMembership;
  /** SHA-256 of the single-use secret-CRUD confirmation code (approve scope only). */
  confirmationCodeHash?: Uint8Array;
  /** The signing-key kid to bind into `decision_binding` (`uts:keys.revoke-kid` scope only). */
  revokeKid?: string;
  /**
   * The credential-recovery clear target to bind into `decision_binding`
   * (`uts:recovery.clear` scope only).
   */
  recoveryClear?: BrowserRecoveryClearTarget;
  /**
   * The production blind-write target to bind into `decision_binding` (`sts:secret-crud` scope
   * only). Optional for non-write secret-CRUD routes and during the expand rollout while older
   * Web instances still mint unbound blind-write tokens.
   */
  secretCrudWrite?: BrowserSecretCrudWriteTarget;
  /**
   * The internal-read-proxy mint target to bind into `decision_binding`
   * (`internal-read-proxy:staff.manage` scope only). Optional because list/revoke calls share
   * this scope without a mint binding and older Web instances still mint unbound tokens during
   * the expand rollout.
   */
  readProxyMint?: BrowserReadProxyMintTarget;
  /** A staff-only scope's account list: only these accounts may be minted it. */
  staff?: { accountIds: ReadonlySet<string> };
  /**
   * The token `jti` a read-only preflight prepared. A confirmation-backed mint passes the
   * preflight's id so the atomic redemption and its audit event name the signed token's exact id.
   */
  tokenId?: string;
};
/** The outcomes a mint statement refuses. */
export type MintRefusalOutcome =
  | 'invalid_session'
  | 'org_denied'
  | 'step_up_required'
  | 'assertion_replay'
  | 'staff_required'
  | 'temporarily_unavailable';
/** `org_denied`: the subject cannot act in the named organization for this scope (design 5.8). */
export type MintResult =
  | ({ outcome: 'issued'; sessionId: string; sessionDeadline: Date } & TimedMint)
  | { outcome: MintRefusalOutcome };
/**
 * The mint a read-only preflight validated, including the token id it reserved for signing. A
 * confirmation-backed caller signs these claims, then commits the confirmation, assertion spend,
 * session touch and audit with `mint(..., tokenId)` once the signer answered.
 */
export type PreparedMint = TimedMint & {
  sessionId: string;
  sessionDeadline: Date;
};
export type PrepareMintResult =
  | ({ outcome: 'prepared' } & PreparedMint)
  | { outcome: MintRefusalOutcome };

/** A Tier A `method_add` pass for a `kilo-web` link start of `provider`. */
export type MethodAddInput = HandleInput & { provider: UtsOAuthProvider };
export type MethodAddResult =
  | {
      outcome: 'opened';
      gatePassId: string;
      sessionId: string;
      accountId: string;
      expiresAt: Date;
    }
  | { outcome: 'invalid_session' | 'assertion_replay' | 'temporarily_unavailable' };

/** A revoking call's outcome and the feed entries to publish (also on a repeat). */
export type EndResult =
  | { outcome: 'ended'; sessionId: string; feedEntries: FeedEntry[] }
  | { outcome: 'already_ended'; feedEntries: FeedEntry[] }
  /** `invalid_session`: the handle names no stored session (never issued, or replaced). */
  | { outcome: 'invalid_session' | 'assertion_replay' };
export type EndAllResult =
  | { outcome: 'ended'; ended: number; replayed?: true; feedEntries: FeedEntry[] }
  | { outcome: 'assertion_replay' | 'invalid_session' | 'temporarily_unavailable' };
export type DeviceRevokeResult =
  | { outcome: 'ended'; feedEntries: FeedEntry[] }
  | { outcome: 'invalid_session' | 'assertion_replay' | 'temporarily_unavailable' };

/** The caller's live device sign-ins, or the reason the handle names none. */
export type DeviceListResult =
  | { outcome: 'listed'; devices: DeviceGrant[] }
  | { outcome: 'invalid_session' | 'assertion_replay' | 'temporarily_unavailable' };

export type WebSessionStore = {
  exchangeCode(input: WebCodeInput): Promise<WebCodeResult>;
  read(input: Omit<HandleInput, 'environment'>): Promise<ReadResult>;
  issueTicket(input: IssueTicketInput): Promise<IssueTicketResult>;
  openMethodAdd(input: MethodAddInput): Promise<MethodAddResult>;
  prepareMint(input: MintInput): Promise<PrepareMintResult>;
  mint(input: MintInput): Promise<MintResult>;
  end(input: HandleInput): Promise<EndResult>;
  endAll(input: HandleInput): Promise<EndAllResult>;
  revokeDevice(input: HandleInput & { sid: string }): Promise<DeviceRevokeResult>;
  listDevices(input: HandleInput): Promise<DeviceListResult>;
};

/** Runs `work` with the statements of one request's identity-store connection. */
export type WebSessionAccess = <Result>(
  work: (store: WebSessionStore) => Promise<Result>
) => Promise<Result>;

export type WebSessionStoreOptions = {
  personalDomainSsoMode?: PersonalDomainSsoMode;
  waitUntil?: WaitUntil;
};

export function webSessionAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  options: WebSessionStoreOptions = {}
): WebSessionAccess {
  return work => {
    const session = createIdentityStoreSession(connectionString, context);
    const store = {
      drizzle: <Result>(work: (db: UtsDb) => PromiseLike<Result>) =>
        session.access(inner => inner.drizzle(work)),
      transaction: <Result>(
        work: (tx: UtsDb) => PromiseLike<Result>,
        options?: Parameters<IdentityStore['transaction']>[1]
      ) => session.access(inner => inner.transaction(work, options)),
    } as unknown as IdentityStore;
    return session.scope(() =>
      work(
        identityStoreWebSessions(store, ports, () => session.release(), {
          ...options,
          waitUntil: { waitUntil: promise => context.waitUntil(promise) },
        })
      )
    );
  };
}

/**
 * The authority an organization-bound session action needs, read before its transaction: the
 * code's or the session handle's account, then that account's live membership.
 */
function authorityOf(
  ports: AuthorityPorts,
  accountId: string,
  orgId: string
): Promise<OrgAuthorityAnswer> {
  return resolveOrgAuthority(ports, accountId, orgId);
}

/**
 * The live authority of the WorkOS connection a stored proof was minted under, resolved before
 * the transaction from the pre-read target: `undefined` when no live target named one (the
 * transaction then answers invalid itself), so every handle read, mint, ticket, and code
 * exchange refuses a session whose original connection has since been disabled or rotated.
 */
async function sessionSsoOf(
  ports: AuthorityPorts,
  target: { connection: string | null } | null
): Promise<OrgAuthority | null | undefined> {
  if (target === null) return undefined;
  return await sessionSsoAuthority(ports.sso, target.connection);
}

/** Every browser-session statement over one identity-store connection. */
export function identityStoreWebSessions(
  store: IdentityStore,
  ports: AuthorityPorts,
  release?: () => void,
  options: WebSessionStoreOptions = {}
): WebSessionStore {
  const personalMode = resolvePersonalDomainSsoMode(options.personalDomainSsoMode);

  async function resolveHandleAuthority(
    orgId: string | null,
    target: {
      accountId: string;
      connection: string | null;
      primaryEmail?: string | null;
    } | null
  ): Promise<{
    authority: OrgAuthorityAnswer | null;
    sessionSso: OrgAuthority | null | undefined;
    personal: PersonalGrantSso;
  }> {
    if (orgId === null) {
      if (target !== null && (target.connection !== null || target.primaryEmail != null)) {
        release?.();
      }
      const personal = await resolvePersonalGrantSso(
        ports,
        target === null
          ? null
          : {
              accountId: target.accountId,
              orgId: null,
              ssoConnectionId: target.connection,
              primaryEmail: target.primaryEmail ?? null,
            },
        personalMode
      );
      return {
        authority: null,
        sessionSso: target === null ? undefined : personal.sessionSso,
        personal,
      };
    }
    if (target !== null) release?.();
    const [authority, sessionSso] = await Promise.all([
      target === null ? null : authorityOf(ports, target.accountId, orgId),
      sessionSsoOf(ports, target),
    ]);
    return { authority, sessionSso, personal: noPersonalGrantSso };
  }

  return {
    async exchangeCode(input) {
      const target = await store.drizzle(db => codeSessionTarget(db, input.codeHash));
      const { authority, sessionSso, personal } = await resolveHandleAuthority(
        target?.orgId ?? null,
        target
      );
      return store.transaction(tx => exchangeWebCode(tx, input, authority, sessionSso, personal));
    },

    async read(input) {
      // One statement inside a bounded transaction decides all outcomes from one snapshot while
      // keeping `BEGIN_BOUNDED`'s 1 s `lock_timeout` on the `uts.dpop_proofs` insert: an ended,
      // expired or revoked session is `invalid_session` whatever the account says; a live
      // session whose active account a prepared hold masks is a retryable 503, answered before
      // the assertion spend so the retrying client's proof still works.
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      if (target !== null && target.connection !== null) release?.();
      const sessionSso = await sessionSsoOf(ports, target);
      const { state, proofAccepted, connectionLive } = await store.transaction(tx =>
        readWebSessionWithAssertion(tx, input.handleHash, input.assertion, sessionSso)
      );
      const admission = classifyBrowserSession(state);
      if (admission === 'held') {
        return { outcome: 'temporarily_unavailable' };
      }
      if (!proofAccepted) return { outcome: 'assertion_replay' };
      if (admission !== 'active' || state === undefined || !connectionLive) {
        return { outcome: 'invalid_session' };
      }
      return { outcome: 'active', session: currentHandleSession(state.session) };
    },

    async issueTicket(input) {
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      const { authority, sessionSso, personal } = await resolveHandleAuthority(input.orgId, target);
      return store.transaction(tx =>
        issueWebSessionTicket(tx, input, authority, sessionSso, personal)
      );
    },

    async openMethodAdd(input) {
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      if (target !== null && target.connection !== null) release?.();
      const sessionSso = await sessionSsoOf(ports, target);
      return store.transaction(tx => openWebMethodAdd(tx, input, sessionSso));
    },

    async prepareMint(input) {
      // Read-only preflight: no assertion spend, confirmation redemption, session touch or audit.
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      const { authority, sessionSso, personal } = await resolveHandleAuthority(input.orgId, target);
      return store.transaction(
        tx => prepareBrowserToken(tx, input, authority, sessionSso, personal),
        { accessMode: 'read only' }
      );
    },

    async mint(input) {
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      if (input.orgId === null && personalMode === 'observe' && target !== null) {
        if (target.connection !== null) release?.();
        const sessionSso = await sessionSsoOf(ports, target);
        const result = await store.transaction(tx =>
          mintBrowserToken(tx, input, null, sessionSso, {
            mode: 'observe',
            sessionSso,
            domainSso: undefined,
          })
        );
        if (result.outcome === 'issued' && target.primaryEmail != null) {
          const probe = observePersonalDomainSso(ports, {
            primaryEmail: target.primaryEmail,
            sessionSso,
            proof: { connection: target.connection, organization: target.organization },
            meta: {
              flow: 'browser_token',
              clientKind: 'first_party',
              grantId: result.sessionId,
            },
            waitUntil: options.waitUntil,
          });
          if (options.waitUntil !== undefined) {
            options.waitUntil.waitUntil(probe.catch(() => undefined));
          } else {
            release?.();
            await probe;
          }
        }
        return result;
      }
      const { authority, sessionSso, personal } = await resolveHandleAuthority(input.orgId, target);
      return store.transaction(tx => mintBrowserToken(tx, input, authority, sessionSso, personal));
    },

    end: input => store.transaction(tx => endWebSession(tx, input)),
    async endAll(input) {
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      if (target !== null && target.connection !== null) release?.();
      const sessionSso = await sessionSsoOf(ports, target);
      return store.transaction(tx => endAllWebSessions(tx, input, sessionSso));
    },

    async revokeDevice(input) {
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      if (target !== null && target.connection !== null) release?.();
      const sessionSso = await sessionSsoOf(ports, target);
      return store.transaction(tx => revokeWebDevice(tx, input, sessionSso));
    },
    listDevices: async input => {
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      if (target !== null && target.connection !== null) release?.();
      const sessionSso = await sessionSsoOf(ports, target);
      return store.transaction(tx => listWebDevices(tx, input, sessionSso));
    },
  };
}
