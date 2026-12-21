import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type UtsEnvironment,
  type UtsOrgRole,
} from '@kilocode/uts-contracts';
import {
  readIssuerBrowserSession,
  type IssuerSessionRead,
  type SelectedOrganizationSession,
} from '../bff/issuer-session';
import {
  deviceCodeAuthorityTarget,
  deviceFamilyBinding,
  sessionAuthorityTarget,
  type OrgBinding,
} from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  sessionSsoAuthority,
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type OrgsDirectory,
} from '../sso-authority/ports';
import { endIssuerBrowserSession } from '../bff/session-end';
import {
  resolvePersonalGrantSso,
  type PersonalDomainSsoMode,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import {
  type IdentityStore,
  type IdentityStoreRun,
  type IdentityStoreSession,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import type { authMethod, webauthnCeremony } from '../db/tables';
import { and, eq, gt, sql } from 'drizzle-orm';
import {
  browserSessions,
  thirdPartyClients,
  thirdPartyGrantFamilies,
} from '../db/schema';
import type { DeviceContext } from '../grants/store';
import {
  MAX_BACKCHANNEL_LOGOUT_TARGETS,
  type BackchannelLogoutTarget,
} from '../oauth/backchannel-logout-dispatch';
import { backchannelLogoutUriOfDocument } from '../third-party/metadata';
import type { DpopProof } from '../oauth/dpop';
import type { FeedEntry } from '../revocation/entries';
import type { ScopeRegistry } from '../scopes/policy';
import type { SsoAuthority } from '../sso-authority/ports';
import {
  localSsoActivation,
  selectedCliOrgAuthority,
  selectedOrgSsoFromBrowser,
} from '../subjects/selected-sso';
import type { StaffStepUpPurpose } from './passkey/step-up-purpose';
import { ssoRequiredForSignIn } from './identity-settlement';
import { DeviceAuthorityPrefetchMissing, exchangeDeviceCode } from './device/exchange-store';
import {
  createDeviceCode,
  decideDeviceCode,
  readDeviceCode,
  readDeviceEntrySession,
} from './device/store';
import { consumeEmailChallenge, createEmailChallenge } from './native/email-challenge';
import {
  completeSignIn,
  completeStepUp,
  createChallenge,
  readAssertion,
  readPasskeySignal,
  recordPasskeyFailure,
  registerPasskey,
} from './passkey/store';
import {
  completeSecretCrudConfirmation,
  createSecretCrudConfirmation,
  readSecretCrudConfirmation,
  type CompleteConfirmationResult,
  type CreateConfirmationResult,
  type ReadSecretCrudConfirmationResult,
  type SecretCrudConfirmationInput,
} from './secret-crud-confirm-store';
import {
  type EmailNetworkStartCount,
  countEmailNetworkStart,
  countEmailStartAttestationAttempt,
} from './rate-store';

export type AuthMethod = (typeof authMethod.enumValues)[number];

/** The signed-in user of a browser session. */
export type BrowserSession = {
  sessionId: string;
  accountId: string;
  /** The account's primary email, joined from `accounts` by the issuer session read. */
  primaryEmail?: string;
  authTime: Date;
  amr: AuthMethod[];
  /** Whether the session carries a BFF handle (only handle-backed sessions can redeem codes). */
  hasHandle?: boolean;
  /** The WorkOS connection the session signed in through; the issuer's own read supplies it. */
  ssoConnectionId?: string | null;
  ssoOrganizationId?: string | null;
};

export type CliOrgPreflight =
  | { kind: 'anonymous' }
  | { kind: 'not_member' }
  | { kind: 'invalid_sso' }
  | {
      kind: 'eligible';
      session: BrowserSession;
      hasSelectedProof: boolean;
      organizationName?: string | null;
    }
  | {
      kind: 'needs_sso';
      session: BrowserSession;
      activation: string;
      organizationName?: string | null;
      /** The live authority the preflight resolved, reusable by the same request's start. */
      authority?: OrgAuthorityAnswer | null;
    };

/** Where a request came from, for a browser session's row (design 8.2 network fields). */
export type NetworkContext = {
  userAgent: string | null;
  clientIp: string | null;
  asn: number | null;
  country: string | null;
  city: string | null;
};

export type Ceremony = (typeof webauthnCeremony.enumValues)[number];

/**
 * A passkey as WebAuthn options list it (`excludeCredentials`, `allowCredentials`), with the
 * backup-eligible flag its registration recorded.
 */
export type PasskeyDescriptor = {
  credentialId: Uint8Array;
  transports: string[];
  backupEligible: boolean;
};

export type ChallengeInput = {
  ceremony: Ceremony;
  challengeHash: Uint8Array;
  rpId: string;
  /** The session cookie's hash; null for a sign-in. */
  sessionTokenHash: Uint8Array | null;
  /** A registration's user handle when the account has no passkey yet. */
  newUserHandle: Uint8Array | null;
  /** The session the page was rendered for, checked against the live session it reads. */
  expectedSessionId?: string;
  /**
   * A step-up that admits only device-bound passkeys (`UTS_STEP_UP_REQUIRE_HARDWARE_PASSKEY`,
   * src/signin/passkey/hardware.ts).
   */
  deviceBoundOnly?: true;
};

export type ChallengeResult =
  | {
      outcome: 'created';
      /** A registration's user name and handle; null for the other ceremonies. */
      registration: { accountEmail: string; userHandle: Uint8Array } | null;
      /** A registration's passkeys to exclude, or a step-up's passkeys to allow. */
      passkeys: PasskeyDescriptor[];
    }
  // A step-up for an account with no passkey. The outcome names why the session cannot approve,
  // so a device page can offer the sign-in that would; `email` stays in the Worker (the 409 never
  // carries it) and only lets the options route check whether that domain can start SSO.
  | { outcome: 'no_passkey'; recent: boolean; sso: boolean; email: string | null }
  | {
      outcome:
        | 'no_session'
        | 'limit_reached'
        | 'account_managed_by_web'
        | 'gate_required'
        | 'session_mismatch'
        // A device-bound-only step-up for an account whose passkeys are all synced.
        | 'hardware_passkey_required';
    };

export type AssertionInput = {
  ceremony: 'sign_in' | 'step_up';
  challengeHash: Uint8Array;
  credentialId: Uint8Array;
  sessionTokenHash: Uint8Array | null;
  /** The session the page was rendered for, checked against the live session it reads. */
  expectedSessionId?: string;
};

export type StoredPasskey = {
  passkeyId: string;
  accountId: string;
  publicKey: Uint8Array;
  signCount: bigint;
  userHandle: Uint8Array;
  transports: string[];
  backupEligible: boolean;
};

export type AssertionRead =
  | ({ outcome: 'ok' } & StoredPasskey)
  | { outcome: 'unknown_challenge' | 'unknown_passkey' | 'session_mismatch' };

/** The counter move of a verified assertion. */
export type PasskeyUse = {
  challengeHash: Uint8Array;
  passkeyId: string;
  previousCount: bigint;
  newCount: bigint;
  backedUp: boolean;
};

export type SignInInput = PasskeyUse & {
  environment: UtsEnvironment;
  sessionTokenHash: Uint8Array;
  network: NetworkContext;
};

export type SignInResult =
  | { outcome: 'signed_in'; session: BrowserSession }
  | { outcome: 'challenge_used' | 'counter_conflict' | 'account_inactive' }
  // Only after the assertion verified: the page names the address its organization requires.
  | { outcome: 'sso_required'; email: string };

/**
 * What a step-up ceremony was started for: a scope-bound staff purpose on the staff step-up page,
 * whose options and verification both carry the purpose in the stored challenge hash, or the
 * generic step-up that unlocks no staff scope.
 */
export type StepUpPurpose = StaffStepUpPurpose | 'generic';

export type StepUpInput = PasskeyUse & {
  environment: UtsEnvironment;
  sessionTokenHash: Uint8Array;
  /** The session the page was rendered for; a replaced cookie must not complete its step-up. */
  expectedSessionId?: string;
  purpose: StepUpPurpose;
};

export type StepUpResult =
  | { outcome: 'completed'; stepUpId: string; expiresAt: Date; handleUpdated: boolean }
  | { outcome: 'no_session' | 'challenge_used' | 'counter_conflict' | 'session_mismatch' };

export type RegistrationInput = {
  environment: UtsEnvironment;
  challengeHash: Uint8Array;
  sessionTokenHash: Uint8Array;
  credentialId: Uint8Array;
  publicKey: Uint8Array;
  signCount: bigint;
  aaguid: string | null;
  transports: string[];
  backupEligible: boolean;
  backedUp: boolean;
  name: string;
};

/**
 * The passkeys of one WebAuthn user handle, both in base64url as the Level 3 signal methods take
 * them (`userId`, `allAcceptedCredentialIds`).
 */
export type PasskeyUser = { userId: string; credentialIds: string[] };

/**
 * What the passkey page tells the browser's passkey provider through the WebAuthn Level 3 signals:
 * the account's address and its passkeys for the relying party, by user handle. `accepted` holds
 * only where this store is the account's passkey authority (an account Web does not manage): the
 * provider hides every passkey of a user handle that the accepted list omits, so a mirrored list
 * that lags Web must never send it.
 */
export type PasskeySignal = { name: string; users: PasskeyUser[]; accepted: boolean };

export type RegistrationResult =
  // `accepted`: every passkey the account now holds for the registration's relying party.
  | { outcome: 'registered'; passkeyId: string; accepted: PasskeyUser[] }
  | {
      outcome:
        | 'no_session'
        | 'account_managed_by_web'
        | 'challenge_used'
        | 'gate_required'
        | 'already_registered'
        | 'limit_reached';
    };

export type DeviceCodeInput = {
  deviceCodeHash: Uint8Array;
  userCodeHash: Uint8Array;
  clientId: string;
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
  /** The organization a first-party client asked for (`org`), or null for a personal sign-in. */
  orgId: string | null;
  network: NetworkContext;
};

export type DeviceCodeCreated =
  | { outcome: 'created'; expiresAt: Date; interval: number }
  | { outcome: 'user_code_taken' }
  | { outcome: 'too_many_pending' };

/** What the approval page shows of a first-party code's organization (`org`). */
export type DeviceOrganization = {
  id: string;
  /** The organization's display name, where the live authority answered with one. */
  name: string | null;
  /** Whether the session's account is an active member of the organization. */
  member: boolean;
  /** Whether the member's role is excluded from the requested scopes. */
  roleDenied: boolean;
  /** Whether the organization's policy requires SSO. */
  ssoRequired: boolean;
  /** Whether this session may approve the code: member, and its required SSO is satisfied. */
  eligible: boolean;
  /** Whether the refusal can offer the organization's SSO as the one recovery. */
  canStartSso: boolean;
};

/** What the approval page shows of a pending device sign-in (design 5.4). */
export type PendingDevice = {
  /** The row this page names; its decision must match this id and the user code. */
  deviceCodeId: string;
  /** The live session's account: an automatic SSO renewal is bound to it. */
  accountId: string;
  accountEmail: string;
  clientId: string;
  scopes: string[];
  createdAt: Date;
  expiresAt: Date;
  userAgent: string | null;
  country: string | null;
  city: string | null;
  /** Whether the session signed in within the last 10 minutes (a typed code passes on it). */
  recent: boolean;
  /** Whether the session signed in through an SSO connection. */
  sso: boolean;
  /** Whether the account has a passkey for the relying party the page was rendered for. */
  hasPasskey: boolean;
  /** Whether the session holds the fresh gate step-up the decision itself requires. */
  hasFreshStepUp: boolean;
  /** The issuer session this page was rendered for; its decision and step-up are bound to it. */
  sessionId: string;
  /** The organization a first-party code is bound to; absent for a personal sign-in. */
  organization?: DeviceOrganization;
};

export type DeviceCodeRead =
  | ({ outcome: 'pending' } & PendingDevice)
  | ({ outcome: 'pending_third_party' } & PendingDevice)
  | { outcome: 'no_session' | 'unknown_code' | 'too_many_attempts' };

/** The live session of the device entry page, and the state a sign-in start from it reads. */
export type DeviceEntrySession = {
  accountId: string;
  /** The issuer session the entry page was rendered for: an automatic renewal is bound to it. */
  sessionId: string;
  accountEmail: string;
  /** Whether the session signed in within the last 10 minutes (a typed code passes on it). */
  recent: boolean;
  /** Whether the session signed in through an SSO connection. */
  sso: boolean;
  /**
   * The approval state of the session: its passkey for the relying party and its fresh gate
   * step-up. Read whenever a session is present, so the entry page can route a session that
   * cannot approve before the user types a code.
   */
  approval: { hasPasskey: boolean; hasFreshStepUp: boolean } | null;
};

/**
 * Where the user code on the device page came from: typed by the user, or filled in from the
 * verification URL (RFC 8628 `verification_uri_complete`), which someone else may have sent.
 */
export type UserCodeSource = 'typed' | 'link';

/** A user code entered on the device page, and who entered it from where. */
export type UserCodeEntry = {
  userCodeHash: Uint8Array;
  sessionTokenHash: Uint8Array;
  /** The connecting address; its network shares one count of wrong codes. */
  clientIp: string | null;
  /** The relying party whose passkeys can approve this code (design 5.14). */
  rpId: string;
};

export type DeviceDecisionInput = Omit<UserCodeEntry, 'rpId'> & {
  environment: UtsEnvironment;
  source: UserCodeSource;
  approve: boolean;
  /** The pending row the approval page named; the decision matches it and the user code. */
  deviceCodeId: string;
  thirdParty?: {
    orgId: string | null;
    consent: readonly string[];
    scopes: ScopeRegistry;
  };
};

export type DeviceDecision =
  | 'approved'
  | 'denied'
  | 'no_session'
  | 'unknown_code'
  | 'too_many_attempts'
  | 'rate_limited'
  | 'grant_limit'
  | 'consent_required'
  | 'org_denied'
  | 'client_denied'
  | 'gate_required';

export type DeviceExchangeInput = {
  environment: UtsEnvironment;
  deviceCodeHash: Uint8Array;
  clientId: string;
  firstParty?: {
    clientClass: 'desktop' | 'mobile';
    proof: DpopProof;
    grantId: string;
    device: DeviceContext;
  };
  refreshTokenHash: Uint8Array;
  scopes: readonly string[] | null;
  resources: readonly string[] | null;
};

export type DeviceExchangeResult =
  | {
      outcome: 'issued';
      subjectId: string;
      grantId: string;
      orgRole: UtsOrgRole | null;
      orgId: string | null;
      /**
       * The WorkOS organization the approving browser session proved through SSO, from the
       * device session the exchange wrote (or read back on a retry). Null for a sign-in without
       * SSO. Emitted as `sso_org` only while the `UTS_EMIT_SSO_ORG_CLAIM` switch is on.
       */
      ssoOrganizationId: string | null;
      authTime: Date;
      amr: string[];
      tokenIds: string[];
      scopes: string[];
      refreshExpiresAt: Date | null;
    }
  | {
      outcome:
        | 'authorization_pending'
        | 'slow_down'
        | 'access_denied'
        | 'grant_limit'
        | 'expired_token'
        | 'invalid_grant'
        | 'invalid_scope'
        | 'invalid_target'
        | 'dpop_replay';
      feedEntries: FeedEntry[];
      deniedAudited?: true;
    };

export type SignInStore = {
  readSession(
    sessionTokenHash: Uint8Array,
    selectedOrganization?: SelectedOrganizationSession,
    options?: Pick<IssuerSessionRead, 'renew'>
  ): Promise<BrowserSession | null>;
  cliOrgPreflight(
    sessionTokenHash: Uint8Array,
    orgId: string,
    options?: Pick<IssuerSessionRead, 'renew'>
  ): Promise<CliOrgPreflight>;
  endSession(environment: UtsEnvironment, sessionTokenHash: Uint8Array): Promise<FeedEntry[]>;
  listBackchannelLogoutTargets?(
    sessionTokenHash: Uint8Array
  ): Promise<BackchannelLogoutTarget[]>;
  createChallenge(input: ChallengeInput): Promise<ChallengeResult>;
  /** Stores the single-use challenge of one native email start (design 5.5). */
  createEmailChallenge(input: {
    stateHash: Uint8Array;
    binderHash: Uint8Array;
    returnTo: string;
  }): Promise<void>;
  /** Consumes that challenge once; false when it is unknown, used or expired. */
  consumeEmailChallenge(input: { stateHash: Uint8Array; binderHash: Uint8Array }): Promise<boolean>;
  /**
   * Counts one email start of `clientIp`'s network; refused once the network used its 30 starts
   * of the hour already (migration `network_email_sign_in_starts`), with the seconds its window
   * has left. The native endpoint reaches this only after the device proof passed, so a failed
   * proof never spends a send.
   */
  countEmailNetworkStart(clientIp: string | null): Promise<EmailNetworkStartCount>;
  /**
   * Reserves one of a network's Play Integrity attempts (six per hour, three per day): only
   * decode-spending proofs reserve here, so App Attest traffic takes no slot. Its own window,
   * so a failed proof never spends a send that a verified start or the browser sign-in shares.
   */
  countEmailStartAttestationAttempt(clientIp: string | null): Promise<EmailNetworkStartCount>;
  readAssertion(input: AssertionInput): Promise<AssertionRead>;
  completeSignIn(input: SignInInput): Promise<SignInResult>;
  completeStepUp(input: StepUpInput): Promise<StepUpResult>;
  createSecretCrudConfirmation(
    input: SecretCrudConfirmationInput
  ): Promise<CreateConfirmationResult>;
  readSecretCrudConfirmation(input: {
    sessionTokenHash: Uint8Array;
    challengeHash: Uint8Array;
  }): Promise<ReadSecretCrudConfirmationResult>;
  completeSecretCrudConfirmation(
    input: PasskeyUse & { sessionTokenHash: Uint8Array; codeHash: Uint8Array }
  ): Promise<CompleteConfirmationResult>;
  recordPasskeyFailure(
    environment: UtsEnvironment,
    passkeyId: string,
    ceremony: 'sign_in' | 'step_up',
    reason: string
  ): Promise<void>;
  registerPasskey(input: RegistrationInput): Promise<RegistrationResult>;
  /** The passkey page's signal of `accountId`'s passkeys for `rpId`; null without the account. */
  readPasskeySignal(accountId: string, rpId: string): Promise<PasskeySignal | null>;
  createDeviceCode(input: DeviceCodeInput): Promise<DeviceCodeCreated>;
  /** The device entry page's live session and sign-in state, in one store read. */
  readDeviceEntrySession(
    sessionTokenHash: Uint8Array,
    rpId: string
  ): Promise<DeviceEntrySession | null>;
  readDeviceCode(entry: UserCodeEntry): Promise<DeviceCodeRead>;
  decideDeviceCode(input: DeviceDecisionInput): Promise<DeviceDecision>;
  exchangeDeviceCode(input: DeviceExchangeInput): Promise<DeviceExchangeResult>;
};

/** Runs `work` with the sign-in statements of one request's identity-store connection. */
export type SignInAccess = <Result>(
  work: (store: SignInStore) => Promise<Result>
) => Promise<Result>;

/**
 * The live authorities beside the store's own statements. `freshSso` is the authority every
 * settlement reads without a memoized answer, so a policy that changed on Web's side since a page
 * was served is observed at once; the default is the same port, which is correct for a caller
 * that passes an uncached one.
 */
export type SignInPorts = {
  freshSso?: SsoAuthority | null;
  freshOrgs?: OrgsDirectory | null;
  personalDomainSsoMode?: PersonalDomainSsoMode;
  /**
   * One `signInAccess` callback shares the session authority resolution across its statements.
   * Direct `identityStoreSignIn` calls stay unmemoized so a long-lived store observes live
   * authority changes between calls. Defaults to true for `signInAccess`.
   */
  memoizeSessionSso?: boolean;
};

const SESSION_SSO_MEMO_MAX_ENTRIES = 64;
const SESSION_SSO_MEMO_TTL_MS = 30_000;
type SessionAuthorityTarget = NonNullable<Awaited<ReturnType<typeof sessionAuthorityTarget>>>;
type SessionSsoMemoBucket = {
  createdAt: number;
  target?: Promise<SessionAuthorityTarget | null>;
  sso?: Promise<OrgAuthority | null | undefined>;
};
type SessionSsoMemoSlot = {
  memo: Map<string, SessionSsoMemoBucket>;
  key: string;
  bucket: SessionSsoMemoBucket;
};
const sessionTokenKey = (sessionTokenHash: Uint8Array): string =>
  Buffer.from(sessionTokenHash).toString('hex');

/**
 * Each call opens one identity-store connection for its work and closes it in the background,
 * unless the request session is in a reuse scope, where sequential operations share its client.
 */
export function signInAccess(
  connectionString: string,
  context: WaitUntil,
  sso: SsoAuthority | null,
  ports: SignInPorts = {},
  session?: IdentityStoreSession
): SignInAccess {
  const run: IdentityStoreRun =
    session === undefined
      ? work => withIdentityStore(connectionString, context, work)
      : session.access;
  return work =>
    run(store =>
      work(
        identityStoreSignIn(store, sso, {
          ...ports,
          memoizeSessionSso: ports.memoizeSessionSso ?? true,
        })
      )
    );
}

/** Every sign-in statement over one identity-store connection. */
export function identityStoreSignIn(
  store: IdentityStore,
  sso: SsoAuthority | null,
  ports: SignInPorts = {}
): SignInStore {
  const freshSso = ports.freshSso ?? sso;
  const orgs = ports.freshOrgs ?? null;
  const personalMode = ports.personalDomainSsoMode ?? 'observe';
  const personalSsoOf = (binding: OrgBinding | null): Promise<PersonalGrantSso> =>
    freshSso === null
      ? Promise.resolve({
          mode: personalMode,
          sessionSso: undefined,
          domainSso: undefined,
        } satisfies PersonalGrantSso)
      : resolvePersonalGrantSso({ sso: freshSso }, binding, personalMode);
  const unresolvedPersonal: PersonalGrantSso = {
    mode: personalMode,
    sessionSso: undefined,
    domainSso: undefined,
    bindingMissing: true,
  };
  /** The live membership of the session's account, read before the statement's transaction. */
  const authorityFor = async (
    accountId: string | null,
    orgId: string | null,
    requireSsoAuthority?: boolean
  ): Promise<OrgAuthorityAnswer | null> => {
    if (orgId === null) return null;
    if (orgs === null || freshSso === null) return { kind: 'unavailable' };
    if (accountId === null) return null;
    return await resolveOrgAuthorityOrNull({ orgs, sso: freshSso }, accountId, orgId, {
      requireSsoAuthority,
    });
  };
  const sessionSsoOf = async (
    connection: string | null
  ): Promise<OrgAuthority | null | undefined> => {
    if (freshSso === null) return undefined;
    return await sessionSsoAuthority(freshSso, connection);
  };
  const sessionSsoMemo =
    ports.memoizeSessionSso === true ? new Map<string, SessionSsoMemoBucket>() : null;
  const memoBucket = (
    memo: Map<string, SessionSsoMemoBucket>,
    key: string
  ): SessionSsoMemoBucket => {
    const now = Date.now();
    const existing = memo.get(key);
    if (existing !== undefined && now - existing.createdAt < SESSION_SSO_MEMO_TTL_MS) {
      return existing;
    }
    if (existing !== undefined) memo.delete(key);
    if (memo.size >= SESSION_SSO_MEMO_MAX_ENTRIES) {
      const oldest = memo.keys().next().value;
      if (oldest !== undefined) memo.delete(oldest);
    }
    const bucket: SessionSsoMemoBucket = { createdAt: now };
    memo.set(key, bucket);
    return bucket;
  };
  const invalidateSessionSso = (sessionTokenHash: Uint8Array): void => {
    sessionSsoMemo?.delete(sessionTokenKey(sessionTokenHash));
  };
  const sessionSsoSlot = (sessionTokenHash: Uint8Array): SessionSsoMemoSlot | null => {
    if (sessionSsoMemo === null) return null;
    const key = sessionTokenKey(sessionTokenHash);
    return { memo: sessionSsoMemo, key, bucket: memoBucket(sessionSsoMemo, key) };
  };
  const sessionSlotLive = (slot: SessionSsoMemoSlot | null): slot is SessionSsoMemoSlot =>
    slot !== null && slot.memo.get(slot.key) === slot.bucket;
  const sessionTargetInSlot = (
    sessionTokenHash: Uint8Array,
    slot: SessionSsoMemoSlot | null
  ): Promise<SessionAuthorityTarget | null> => {
    if (slot === null) {
      return store.drizzle(db => sessionAuthorityTarget(db, sessionTokenHash));
    }
    if (slot.bucket.target !== undefined) return slot.bucket.target;
    const pending = store.drizzle(db => sessionAuthorityTarget(db, sessionTokenHash));
    const target = pending.catch(error => {
      if (slot.memo.get(slot.key) === slot.bucket) slot.memo.delete(slot.key);
      throw error;
    });
    slot.bucket.target = target;
    return target;
  };
  const sessionAuthorities = async (
    sessionTokenHash: Uint8Array,
    orgId: string | null,
    requireSsoAuthority?: boolean
  ) => {
    const slot = freshSso === null ? null : sessionSsoSlot(sessionTokenHash);
    const target = freshSso === null ? null : await sessionTargetInSlot(sessionTokenHash, slot);
    return Promise.all([
      authorityFor(target?.accountId ?? null, orgId, requireSsoAuthority),
      sessionSsoInSlot(sessionTokenHash, slot, target),
    ]);
  };
  /**
   * The live authority of the session's stored WorkOS connection, resolved before the
   * statement's transaction, for every session-authenticated method: a session signed in
   * through a since-disabled or rotated connection proves nothing. Undefined without an SSO
   * port, when no authority exists to check against.
   */
  const sessionSsoInSlot = async (
    sessionTokenHash: Uint8Array,
    slot: SessionSsoMemoSlot | null,
    knownTarget?: SessionAuthorityTarget | null
  ): Promise<OrgAuthority | null | undefined> => {
    if (freshSso === null) return undefined;
    if (!sessionSlotLive(slot)) {
      const target =
        knownTarget !== undefined ? knownTarget : await sessionTargetInSlot(sessionTokenHash, null);
      return sessionSsoOf(target?.connection ?? null);
    }
    const { memo, key, bucket } = slot;
    if (knownTarget !== undefined && bucket.target === undefined) {
      bucket.target = Promise.resolve(knownTarget);
    }
    const cached = bucket.sso;
    if (cached !== undefined) return await cached;
    let sso: Promise<OrgAuthority | null | undefined>;
    if (knownTarget !== undefined) {
      sso = sessionSsoAuthority(freshSso, knownTarget?.connection ?? null);
    } else {
      sso = sessionTargetInSlot(sessionTokenHash, slot).then(target =>
        sessionSsoAuthority(freshSso, target?.connection ?? null)
      );
    }
    const tracked = sso.then(
      authority => {
        if (authority?.kind === 'unavailable' && memo.get(key) === bucket) {
          memo.delete(key);
        }
        return authority;
      },
      error => {
        if (memo.get(key) === bucket) memo.delete(key);
        throw error;
      }
    );
    bucket.sso = tracked;
    return await tracked;
  };
  const sessionSsoFor = async (
    sessionTokenHash: Uint8Array | null,
    knownTarget?: SessionAuthorityTarget | null
  ): Promise<OrgAuthority | null | undefined> => {
    if (sessionTokenHash === null || freshSso === null) return undefined;
    const slot = sessionSsoSlot(sessionTokenHash);
    return await sessionSsoInSlot(sessionTokenHash, slot, knownTarget);
  };
  return {
    readSession: async (sessionTokenHash, selectedOrganization, options) => {
      const [authority, sessionSso] = await sessionAuthorities(
        sessionTokenHash,
        selectedOrganization?.organizationId ?? null,
        selectedOrganization?.requireSso
      );
      const read = (db: UtsDb) =>
        readIssuerBrowserSession(db, sessionTokenHash, selectedOrganization, authority, {
          renew: options?.renew,
          sessionSso,
        });
      // A selected organization read takes assertAuthorityFence's transaction-scoped advisory
      // lock, so it keeps the explicit transaction to hold that lock across the read.
      return selectedOrganization === undefined ? store.drizzle(read) : store.transaction(read);
    },
    cliOrgPreflight: async (sessionTokenHash, orgId, options) => {
      const [authority, sessionSso] = await sessionAuthorities(sessionTokenHash, orgId);
      return store.drizzle(async tx => {
        const session = await readIssuerBrowserSession(tx, sessionTokenHash, undefined, null, {
          // A cross-site GET /authorize preflight is a passive read: it renews only when the
          // caller proved a same-origin POST.
          renew: options?.renew === true,
          sessionSso,
        });
        if (session === null) return { kind: 'anonymous' };
        const cli = selectedCliOrgAuthority(authority);
        if (cli.kind === 'not_member' || cli.kind === 'invalid_sso') return { kind: cli.kind };
        const organizationName = authority?.kind === 'member' ? authority.organization.name : null;
        if (cli.kind === 'open')
          return { kind: 'eligible', session, hasSelectedProof: false, organizationName };
        const proof = await selectedOrgSsoFromBrowser(
          tx,
          authority,
          session.sessionId,
          session.accountId,
          session.authTime.toISOString(),
          orgId
        );
        return proof !== null &&
          proof.connection === cli.connection &&
          proof.organization === cli.organization
          ? { kind: 'eligible', session, hasSelectedProof: true, organizationName }
          : {
              kind: 'needs_sso',
              session,
              activation: proof?.activation ?? localSsoActivation(session.sessionId, orgId),
              organizationName,
              authority,
            };
      });
    },
    endSession: async (environment, sessionTokenHash) => {
      invalidateSessionSso(sessionTokenHash);
      try {
        return await store.transaction(tx =>
          endIssuerBrowserSession(tx, environment, sessionTokenHash)
        );
      } finally {
        invalidateSessionSso(sessionTokenHash);
      }
    },
    listBackchannelLogoutTargets: async sessionTokenHash => {
      const hash = Buffer.from(
        sessionTokenHash.buffer,
        sessionTokenHash.byteOffset,
        sessionTokenHash.byteLength
      );
      return await store.drizzle(async db => {
        const rows = await db
          .select({
            clientId: thirdPartyGrantFamilies.clientId,
            subject: thirdPartyGrantFamilies.accountId,
            sid: thirdPartyGrantFamilies.id,
            document: thirdPartyClients.document,
          })
          .from(browserSessions)
          .innerJoin(
            thirdPartyGrantFamilies,
            and(
              eq(thirdPartyGrantFamilies.accountId, browserSessions.accountId),
              eq(thirdPartyGrantFamilies.status, 'active'),
              gt(thirdPartyGrantFamilies.expiresAt, sql`now()`)
            )
          )
          .innerJoin(
            thirdPartyClients,
            and(
              eq(thirdPartyClients.clientId, thirdPartyGrantFamilies.clientId),
              eq(thirdPartyClients.status, 'active')
            )
          )
          .where(
            and(
              eq(browserSessions.tokenHash, hash),
              eq(browserSessions.status, 'active'),
              gt(browserSessions.expiresAt, sql`now()`),
              sql`${thirdPartyClients.document} ? 'backchannel_logout_uri'`
            )
          )
          .limit(MAX_BACKCHANNEL_LOGOUT_TARGETS);
        const targets: BackchannelLogoutTarget[] = [];
        for (const row of rows) {
          const uri = backchannelLogoutUriOfDocument(row.document);
          if (uri !== null) {
            targets.push({
              clientId: row.clientId,
              subject: row.subject,
              sid: row.sid,
              backchannelLogoutUri: uri,
            });
          }
        }
        return targets;
      });
    },

    createChallenge: async input => {
      const sessionSso =
        input.ceremony === 'sign_in' ? undefined : await sessionSsoFor(input.sessionTokenHash);
      return store.transaction(tx => createChallenge(tx, input, sessionSso));
    },
    createEmailChallenge: input => store.drizzle(tx => createEmailChallenge(tx, input)),
    consumeEmailChallenge: input => store.drizzle(tx => consumeEmailChallenge(tx, input)),
    countEmailNetworkStart: clientIp => store.drizzle(db => countEmailNetworkStart(db, clientIp)),
    countEmailStartAttestationAttempt: clientIp =>
      store.drizzle(db => countEmailStartAttestationAttempt(db, clientIp)),
    readAssertion: async input => {
      const sessionSso =
        input.ceremony === 'step_up' ? await sessionSsoFor(input.sessionTokenHash) : undefined;
      return store.drizzle(db => readAssertion(db, input, sessionSso));
    },
    completeSignIn: async input => {
      invalidateSessionSso(input.sessionTokenHash);
      try {
        const decision = await store.drizzle(db =>
          ssoRequiredForSignIn(db, freshSso, { kind: 'passkey', passkeyId: input.passkeyId })
        );
        return await store.transaction(tx => completeSignIn(tx, input, decision));
      } finally {
        invalidateSessionSso(input.sessionTokenHash);
      }
    },
    completeStepUp: async input => {
      const sessionSso = await sessionSsoFor(input.sessionTokenHash);
      return store.transaction(tx => completeStepUp(tx, input, sessionSso));
    },
    createSecretCrudConfirmation: async input => {
      const sessionSso = await sessionSsoFor(input.sessionTokenHash);
      return store.transaction(tx => createSecretCrudConfirmation(tx, input, sessionSso));
    },
    readSecretCrudConfirmation: async input => {
      const sessionSso = await sessionSsoFor(input.sessionTokenHash);
      return store.drizzle(tx => readSecretCrudConfirmation(tx, input, sessionSso));
    },
    completeSecretCrudConfirmation: async input => {
      const sessionSso = await sessionSsoFor(input.sessionTokenHash);
      return store.transaction(tx => completeSecretCrudConfirmation(tx, input, sessionSso));
    },
    recordPasskeyFailure: (environment, id, ceremony, reason) =>
      store.transaction(tx => recordPasskeyFailure(tx, environment, id, ceremony, reason)),
    registerPasskey: async input => {
      const sessionSso = await sessionSsoFor(input.sessionTokenHash);
      return store.transaction(tx => registerPasskey(tx, input, sessionSso));
    },
    readPasskeySignal: (accountId, rpId) =>
      store.drizzle(db => readPasskeySignal(db, accountId, rpId)),

    createDeviceCode: input => store.transaction(tx => createDeviceCode(tx, input)),
    readDeviceEntrySession: async (sessionTokenHash, rpId) => {
      const sessionSso = await sessionSsoFor(sessionTokenHash);
      return store.drizzle(tx => readDeviceEntrySession(tx, sessionTokenHash, rpId, sessionSso));
    },
    readDeviceCode: async entry => {
      // A live page needs the code's organization; a terminal lookup (no session, expired,
      // unknown or attempt-limited) is decided by the statement without a Web authority read.
      const sessionSlot = sessionSsoSlot(entry.sessionTokenHash);
      const sessionTarget = await sessionTargetInSlot(entry.sessionTokenHash, sessionSlot);
      // `deviceCodeAuthorityTarget` inner-joins on an active browser session, so without one it
      // cannot match: skip it rather than running a query whose answer is known.
      if (sessionTarget === null) {
        return store.transaction(tx => readDeviceCode(tx, entry, null, undefined));
      }
      // The session's stored connection authority is independent of the code target read, so
      // resolve both together when an active session exists.
      const [authority, sessionSso] = await Promise.all([
        store
          .drizzle(db => deviceCodeAuthorityTarget(db, entry))
          .then(target => (target === null ? null : authorityFor(target.accountId, target.orgId))),
        sessionSsoInSlot(entry.sessionTokenHash, sessionSlot, sessionTarget),
      ]);
      try {
        return await store.transaction(tx => readDeviceCode(tx, entry, authority, sessionSso));
      } catch (error) {
        if (!(error instanceof DeviceAuthorityPrefetchMissing)) throw error;
        const retryAuthority = await authorityFor(error.accountId, error.orgId);
        return store.transaction(tx => readDeviceCode(tx, entry, retryAuthority, sessionSso));
      }
    },
    decideDeviceCode: async input => {
      // A denial reads no organization authority. An approval reads it only for a pending code
      // this session may still act on: the first-party code's own organization, or the one a
      // third-party page selected, so a caller-chosen org id never drives a Web read by itself.
      let authority: OrgAuthorityAnswer | null = null;
      let sessionSso: OrgAuthority | null | undefined;
      if (!input.approve) {
        sessionSso = await sessionSsoFor(input.sessionTokenHash);
      } else {
        // `deviceCodeAuthorityTarget` inner-joins an active browser session, so reuse the
        // request-scoped session target: an absent session skips both the code target read and
        // the outside authority lookup.
        const sessionSlot = sessionSsoSlot(input.sessionTokenHash);
        const sessionTarget = await sessionTargetInSlot(input.sessionTokenHash, sessionSlot);
        if (sessionTarget === null) {
          sessionSso = await sessionSsoInSlot(input.sessionTokenHash, sessionSlot, null);
        } else {
          const requireSso =
            input.thirdParty?.consent.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE) === true;
          [authority, sessionSso] = await Promise.all([
            store
              .drizzle(db => deviceCodeAuthorityTarget(db, input))
              .then(target =>
                authorityFor(
                  target?.accountId ?? null,
                  target === null
                    ? null
                    : input.thirdParty !== undefined
                      ? input.thirdParty.orgId
                      : target.orgId,
                  requireSso
                )
              ),
            sessionSsoInSlot(input.sessionTokenHash, sessionSlot, sessionTarget),
          ]);
        }
      }
      try {
        return await store.transaction(tx => decideDeviceCode(tx, input, authority, sessionSso));
      } catch (error) {
        if (!(error instanceof DeviceAuthorityPrefetchMissing)) throw error;
        authority = await authorityFor(error.accountId, error.orgId, error.requireSsoAuthority);
        return store.transaction(tx => decideDeviceCode(tx, input, authority, sessionSso));
      }
    },
    exchangeDeviceCode: async input => {
      // Most RFC 8628 polls are pending, denied, expired or replayed and need no authority.
      // An approved redemption that commits an organization or SSO proof raises
      // DeviceAuthorityPrefetchMissing from the rolled-back transaction; only then resolve
      // authority outside a transaction and retry once.
      try {
        return await store.transaction(tx =>
          exchangeDeviceCode(tx, input, null, unresolvedPersonal)
        );
      } catch (error) {
        if (!(error instanceof DeviceAuthorityPrefetchMissing)) throw error;
        if (error.orgId !== null) {
          const [authority, sessionSso] = await Promise.all([
            authorityFor(error.accountId, error.orgId, error.requireSsoAuthority),
            error.ssoConnectionId === null
              ? Promise.resolve(undefined)
              : sessionSsoOf(error.ssoConnectionId),
          ]);
          return await store.transaction(tx =>
            exchangeDeviceCode(tx, input, authority, undefined, sessionSso)
          );
        }
        const retryBinding = await store.drizzle(db =>
          deviceFamilyBinding(db, input.deviceCodeHash, input.clientId)
        );
        const personal = await personalSsoOf(retryBinding);
        return await store.transaction(tx => exchangeDeviceCode(tx, input, null, personal));
      }
    },
  };
}
