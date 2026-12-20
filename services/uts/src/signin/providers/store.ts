import { Buffer } from 'node:buffer';
import type { UtsEnvironment, UtsOAuthProvider } from '@kilocode/uts-contracts';
import type { RecoveryTransfer } from '../email/recovery';
import { and, eq } from 'drizzle-orm';
import { accounts, browserSessions, signInFlows, signInMethods } from '../../db/schema';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type IdentityStoreRun,
  type IdentityStoreSession,
  type UtsDb,
  type WaitUntil,
} from '../../db/client';
import type { CliOrgSsoBinding } from '../cli-org-continuation';
import {
  completeEmailLink,
  finishEmailSignIn,
  readEmailLink,
  readRecoveryDeadline,
  settleEmailStart,
  startEmail,
  verifyEmailCode,
} from '../email/store';
import type { AuthMethod, NetworkContext } from '../store';
import { beginSignUp, completeSignUp, consumeSignUp, readSignUp } from '../signup/store';
import {
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type OrgsDirectory,
  type SignInOrgAdmission,
  type SsoAuthority,
  orgMembershipOf,
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  ssoAuthorityForDomain,
} from '../../sso-authority/ports';
import { liveBrowserSession } from '../passkey/store';
import { sessionAuthorityTarget } from '../../sso-authority/prefetch';
import {
  type MembershipCheck,
  type SsoDecision,
  signInAccount,
  ssoDecisionForAccount,
  ssoDomain,
  ssoRequiredForDomain,
} from '../identity-settlement';
import {
  claimWebLink,
  completeFlow,
  consumeFlow,
  readFlow,
  reserveExchangeAttempt,
  startFlow,
} from './flow-store';

/** Persistence for provider callbacks and email sign-in. */

/** A provider in the identity store's terms: an OAuth or OpenID Connect provider, or WorkOS. */
export type FlowProvider = UtsOAuthProvider | 'workos';

export type FlowIntent =
  | { kind: 'sign_in'; cliOrgSso?: CliOrgSsoSource }
  /** Adds the method to the session's account; consumes the session's tier A pass. */
  | { kind: 'link'; sessionTokenHash: Uint8Array; gatePassId: string }
  /**
   * The same link, started by `kilo-web` through a sealed `method-add` handoff: the start binds
   * the handoff's session, account and open pass to the browser's own `SameSite=Lax` issuer
   * session cookie (`sessionTokenHash`) so a leaked handoff URL cannot be opened in another
   * browser. Stored as a `link` flow whose return path names the app page (`appLinkReturnTo`).
   */
  | {
      kind: 'web_link';
      sessionId: string;
      accountId: string;
      gatePassId: string;
      sessionTokenHash: Uint8Array;
    };

type CliOrgSsoSource = CliOrgSsoBinding & { sessionTokenHash: Uint8Array };

export type StartFlowInput = {
  environment: UtsEnvironment;
  stateHash: Uint8Array;
  binderHash: Uint8Array;
  provider: FlowProvider;
  intent: FlowIntent;
  /** The domain of the address an SSO sign-in starts with; null for other providers. */
  ssoDomain: string | null;
  /**
   * The WorkOS connection an IdP-initiated SSO start names (`connection_id` from the app's sign-in
   * endpoint); null for every other start, which selects the address's domain instead.
   */
  ssoConnectionId: string | null;
  /**
   * What that connection's confirmation card showed: the organization and verified domains the
   * employee confirmed. Re-checked inside the start's own statement; null for every start that
   * shows no card.
   */
  ssoConfirmed: { organizationId: string; domains: readonly string[] } | null;
  returnTo: string;
  /**
   * The live authority a CLI organization's preflight already resolved in the same request. Omitted
   * by callers that have none, which resolve it live inside the store.
   */
  cliAuthority?: OrgAuthorityAnswer | null;
  /**
   * The live authority an IdP confirmation already resolved in the same request. Omitted by callers
   * that have none, which resolve it live inside the store.
   */
  ssoAuthority?: OrgAuthority | null;
};

export type StartFlowResult =
  | { outcome: 'started'; workosConnectionId: string | null }
  | {
      outcome:
        | 'no_session'
        | 'gate_required'
        | 'no_sso_connection'
        | 'sso_changed'
        | 'sso_unavailable';
    };

/**
 * What the provider showed about the person beyond the identity: the OAuth client the provider
 * authenticated this sign-in under, and the display facts a new Web account starts with. Only a
 * provider answer fills it; no request value reaches it.
 */
export type ProviderProfile = {
  /** The OAuth client the provider authenticated this sign-in under (`credentials.clientId`). */
  clientId: string;
  name?: string;
  imageUrl?: string;
  /** Google's verified `hd` claim only (never another provider's). */
  hostedDomain?: string;
};

/** What the provider said about the user, after UTS checked it. */
export type ProviderIdentity = {
  /** The provider's stable user id (`sub`, GitHub's or Discord's numeric id, WorkOS's profile id). */
  subject: string;
  /** Only OIDC provides a token issuer. It has been verified against the registration. */
  issuer?: string;
  /** Upstream OIDC session id (`sid`) from the verified ID token, when provided. */
  sid?: string;
  /** Lower case; null when the provider gave none. */
  email: string | null;
  /** The provider proved control of `email` (src/signin/providers/specs.ts). */
  emailProven: boolean;
  /** The WorkOS connection an SSO profile names; null for other providers. */
  workosConnectionId: string | null;
  /**
   * The WorkOS organization an SSO profile names; null for other providers and for a connection
   * without one. The sign-in records it on the session for the web BFF (migration 0013).
   */
  workosOrganizationId: string | null;
  /** The profile facts the provider gave; absent where the provider gave none. */
  profile?: ProviderProfile;
};

export type CompleteFlowInput = {
  environment: UtsEnvironment;
  stateHash: Uint8Array;
  binderHash: Uint8Array;
  provider: FlowProvider;
  identity: ProviderIdentity;
  sessionTokenHash: Uint8Array;
  network: NetworkContext;
  expectedAccount?: string;
  /**
   * The hash of the issuer session cookie the callback presented, for an automatic device
   * renewal: its stored return path names that session, and the settlement refuses unless the
   * request's session is still the live one of the same account.
   */
  currentSessionTokenHash?: Uint8Array;
  cliOrgSso?: CliOrgSsoBinding & { sessionTokenHash: Uint8Array | null };
  /**
   * The live authority of the connection the identity named, resolved by the caller before the
   * transaction. Null for a provider that is not WorkOS.
   */
  authority?: OrgAuthority | null;
  /**
   * The local account owning (provider, subject), read by the callback before its transaction;
   * present when that read hit and no `resolve` step could have changed the row since.
   */
  prefetchedMethod?: { id: string; email: string | null; importedAt: string | null };
  /**
   * The SSO admission of the account the sign-in would open a session for (WorkOS included),
   * resolved before the transaction; the settlement re-reads the account's domain under its lock.
   */
  sso?: SsoDecision;
  /**
   * Whether an imported WorkOS account still holds an active membership in the resolved
   * organization, read from Web's live organization list before the transaction.
   */
  membership?: MembershipCheck | null;
  /**
   * The live authority of the linking (or CLI-org) session's stored WorkOS connection,
   * resolved by the wrapper before the transaction; undefined without an SSO port.
   */
  sessionSso?: OrgAuthority | null;
};

/** A sign-in that ended in a new browser session. */
export type SignedIn = {
  sessionId: string;
  accountId: string;
  accountCreated: boolean;
  methodLinked: boolean;
  /** The session's insertion time, for an authorization code's `auth_time`. */
  authTime: Date;
  /** The method that opened the session, for the code's `amr`. */
  amr: readonly AuthMethod[];
};

/** Refusals of sign-in by an exact stored method. */
export type AccountRefusal =
  | 'link_required'
  | 'email_required'
  | 'email_unverified'
  | 'account_missing'
  | 'sso_required'
  | 'account_blocked';

export type CompleteFlowResult =
  | { outcome: 'signed_in'; returnTo: string; signedIn: SignedIn }
  | { outcome: 'linked'; returnTo: string }
  | { outcome: 'invalid_state' }
  /** The live SSO authority read failed; the flow stays issued and a retry can complete it. */
  | { outcome: 'authority_unavailable' }
  | {
      outcome:
        | AccountRefusal
        | 'sso_refused'
        | 'no_session'
        | 'gate_required'
        | 'method_in_use'
        | 'account_managed_by_web';
      returnTo: string;
    };

export type ClaimWebLinkInput = {
  stateHash: Uint8Array;
  binderHash: Uint8Array;
  provider: UtsOAuthProvider;
  subject: string;
  /** The provider address only when the provider proved it; null otherwise. */
  verifiedEmail: string | null;
};

export type ClaimWebLinkResult =
  | { outcome: 'claimed'; accountId: string; returnTo: string }
  | { outcome: 'local' }
  | { outcome: 'invalid_state' }
  | { outcome: 'no_session' | 'gate_required'; returnTo: string };

export type StartEmailInput = {
  environment: UtsEnvironment;
  email: string;
  emailHash: Uint8Array;
  /**
   * The hash of the address's mailbox with any `+tag` dropped (`sendLimitAddress`): the key of
   * the per-mailbox send caps and code stop, so tagged spellings never get limits of their own.
   */
  sendLimitHash: Uint8Array;
  linkHash: Uint8Array;
  codeHash: Uint8Array;
  /** The SHA-256 of the starting browser's binder cookie, which the link checks. */
  binderHash: Uint8Array;
  returnTo: string;
  /** The connecting address; its network may start at most 30 emails an hour. */
  clientIp: string | null;
  /** Whether this start itself passed Turnstile (browser starts), as opposed to device attestation. */
  turnstilePassed: boolean;
  recovery?: RecoveryTransfer;
};

/**
 * `rate_limited`: the starting network used its 30 starts of the hour (migration
 * `network_email_sign_in_starts`), so nothing was stored and nothing may be mailed;
 * `retryAfterSeconds` is the seconds its window has left.
 * `send_limited`: codes are stopped for the address and its 5 link-only emails of the hour are
 * spent (migration 0020); nothing was stored, so nothing may be mailed.
 */
export type StartEmailResult =
  | { outcome: 'stored'; id: string; withCode: boolean; expiresAt: Date }
  | { outcome: 'rate_limited'; retryAfterSeconds: number }
  | { outcome: 'sso_required' | 'send_limited' | 'invalid_recovery' };

export type RedeemedEmail = {
  outcome: 'redeemed_email';
  returnTo: string;
  email: string;
  /** Whether the redeemed challenge's own start passed Turnstile. */
  turnstilePassed: boolean;
  /** Whether the browser that redeemed the challenge is the one that started it. */
  bound: boolean;
  mailboxRecovery?: string;
};

export type ResolvedEmailSignIn = Pick<
  VerifyCodeInput,
  'environment' | 'sessionTokenHash' | 'network'
> & {
  proof: RedeemedEmail;
  method: 'email_code' | 'email_link';
  expectedAccount: string;
  /** The local account owning the email method, read by the caller before this statement. */
  prefetchedMethod?: { id: string; email: string | null; importedAt: string | null };
  recoveryObservedAt?: string;
};

export type VerifyCodeInput = {
  environment: UtsEnvironment;
  emailHash: Uint8Array;
  purpose?: 'sign_in' | 'mailbox_recovery';
  /** The send-limit hash of the address (`StartEmailInput.sendLimitHash`). */
  sendLimitHash: Uint8Array;
  codeHash: Uint8Array;
  sessionTokenHash: Uint8Array;
  network: NetworkContext;
  /** The SHA-256 of every email binder cookie the request carries: the starts this browser made. */
  binderHashes: readonly Uint8Array[];
  /**
   * Where a code entered without its start's binder returns instead of the start's stored path,
   * which another browser may have chosen.
   */
  unboundReturnTo: string;
  redeemOnly?: boolean;
};

export type RecoveryDeadlineInput = Pick<VerifyCodeInput, 'emailHash' | 'binderHashes'>;

export type VerifyCodeResult =
  | RedeemedEmail
  | { outcome: 'signed_in'; returnTo: string; signedIn: SignedIn }
  /**
   * `bound`: the request holds the binder of the start whose code it was compared with, so it may
   * learn the entries left; false for every other browser and when no code was waiting.
   */
  | {
      outcome: 'invalid_code';
      entriesLeft: number;
      returnTo: string | null;
      bound: boolean;
      recoveryDeadline?: Date;
    }
  /**
   * `bound` names whether this browser holds the start's binder. A caller without it must read
   * `codes_stopped` and `code_locked` exactly like an unbound `invalid_code`: neither outcome
   * may tell it that a sign-in is pending or stopped for the address.
   */
  | { outcome: 'codes_stopped'; bound?: boolean }
  /** The client network entered 30 wrong codes this hour (design 5.3); nothing was counted. */
  | { outcome: 'network_limited' }
  | { outcome: 'code_locked'; returnTo: string; bound?: boolean }
  | { outcome: AccountRefusal; returnTo: string };

export type EmailLinkInput = {
  environment: UtsEnvironment;
  linkHash: Uint8Array;
  /** The SHA-256 of the request's binder cookie for this email, or null without one. */
  binderHash: Uint8Array | null;
  /** The user confirmed a link opened in another browser than the one that asked for it. */
  otherBrowser: boolean;
  sessionTokenHash: Uint8Array;
  network: NetworkContext;
  redeemOnly?: boolean;
};

export type EmailLinkResult =
  | RedeemedEmail
  | { outcome: 'signed_in'; returnTo: string; signedIn: SignedIn }
  | { outcome: 'invalid_link' }
  | { outcome: 'confirm_other_browser'; returnTo: string }
  | { outcome: AccountRefusal; returnTo: string };

/**
 * What the link's confirmation page shows: the address, and whether this browser asked. Its
 * `returnTo` is where the link's sign-in returns, which sets the page's `form-action`.
 */
export type EmailLinkRead = {
  email: string;
  binderHash: Uint8Array;
  returnTo: string;
  recovery?: boolean;
} | null;

/** The session method a new account's first sign-in records. */
export type SignUpMethod = 'oauth' | 'email_code' | 'email_link';

/** The provider a pending sign-up came from: a provider, WorkOS, or the proven mailbox. */
export type SignUpProvider = FlowProvider | 'email';

/** A proven identity waiting for one click on the create card (src/signin/signup/store.ts). */
export type BeginSignUpInput = {
  environment: UtsEnvironment;
  provider: SignUpProvider;
  subject: string;
  email: string;
  emailProven: boolean;
  method: SignUpMethod;
  /** Whether the start that proved this identity already passed Turnstile. */
  turnstilePassed: boolean;
  returnTo: string;
  clientId: string | null;
  hostedDomain: string | null;
  name: string | null;
  imageUrl: string | null;
  vercelJa4?: string;
  providerIssuer?: string | null;
  providerSid?: string | null;
};

/** The pending sign-up a card reads: the identity, the one admission id and the return path. */
export type PendingSignUp = {
  id: string;
  admissionId: string;
  provider: SignUpProvider;
  subject: string;
  email: string;
  emailProven: boolean;
  method: SignUpMethod;
  turnstilePassed: boolean;
  clientId: string | null;
  hostedDomain: string | null;
  name: string | null;
  imageUrl: string | null;
  returnTo: string;
  vercelJa4: string | null;
  providerIssuer?: string | null;
  providerSid?: string | null;
};

export type CompleteSignUpInput = {
  environment: UtsEnvironment;
  id: string;
  cookieHash: Uint8Array;
  /** The Web account the create made; a different account is refused. */
  expectedAccount: string;
  sessionTokenHash: Uint8Array;
  network: NetworkContext;
};

export type CompleteSignUpResult =
  | {
      outcome: 'signed_in';
      signedIn: SignedIn;
      returnTo: string;
      provider: SignUpProvider;
      method: SignUpMethod;
    }
  | { outcome: AccountRefusal | 'expired' };

export type ProviderSignInStore = {
  startFlow(input: StartFlowInput): Promise<StartFlowResult>;
  readFlow(
    stateHash: Uint8Array,
    binderHash: Uint8Array,
    provider: FlowProvider
  ): Promise<{
    intent: 'sign_in' | 'link';
    returnTo: string;
    connection: string | null;
    organization: string | null;
    appOrganizationId: string | null;
  } | null>;
  /**
   * Counts one provider code exchange of the live flow, before its callback spends the provider's
   * code; false once the flow counted two or is no longer live. `readFlow` itself never writes.
   */
  reserveExchangeAttempt(
    stateHash: Uint8Array,
    binderHash: Uint8Array,
    provider: FlowProvider
  ): Promise<boolean>;
  /**
   * Ends a live flow without a sign-in: a resolver refusal that no retry of the same challenge can
   * change spends it, so one challenge cannot drive more lookups. False when the flow was not live.
   */
  consumeFlow(
    stateHash: Uint8Array,
    binderHash: Uint8Array,
    provider: FlowProvider
  ): Promise<boolean>;
  /**
   * The live issuer session a token hash names, when one may still act: the callback compares it
   * with a renewal's bound session before it offers a form bound to that session. Reads only.
   */
  readRenewalSession?(
    tokenHash: Uint8Array
  ): Promise<{ sessionId: string; accountId: string } | null>;
  completeFlow(input: CompleteFlowInput): Promise<CompleteFlowResult>;
  /**
   * Claims a `kilo-web` link flow of a Web-managed account before UTS asks Web to attach the
   * method: spends the flow and its open Tier A pass under lock after re-reading the live session.
   * `local` leaves the flow issued for `completeFlow`: the account is not Web-managed. A store
   * without it (a test stand-in) completes every link through `completeFlow`.
   */
  claimWebLink?(input: ClaimWebLinkInput): Promise<ClaimWebLinkResult>;
  localSignInOwner(provider: FlowProvider | 'email', subject: string): Promise<string | undefined>;
  /**
   * The local account owning (provider, subject), including the facts admission reads. Optional
   * so minimal test stand-ins that only implement `localSignInOwner` still work.
   */
  localSignInOwnerAccount?: (
    provider: FlowProvider | 'email',
    subject: string
  ) => Promise<{ id: string; email: string | null; importedAt: string | null } | undefined>;
  /**
   * Settles one stored start once its mailer answered: a delivered start supersedes the
   * address's earlier pending codes, an undelivered one exhausts only itself so the code
   * already in the user's inbox stays valid.
   */
  settleEmailStart(input: {
    emailHash: Uint8Array;
    sendLimitHash: Uint8Array;
    id: string;
    delivered: boolean;
  }): Promise<void>;
  startEmail(input: StartEmailInput): Promise<StartEmailResult>;
  verifyEmailCode(input: VerifyCodeInput): Promise<VerifyCodeResult>;
  readRecoveryDeadline(input: RecoveryDeadlineInput): Promise<Date | undefined>;
  completeEmailLink(input: EmailLinkInput): Promise<EmailLinkResult>;
  finishResolvedEmail(
    input: ResolvedEmailSignIn
  ): Promise<Extract<VerifyCodeResult, { outcome: 'signed_in' | AccountRefusal }>>;
  readEmailLink(linkHash: Uint8Array): Promise<EmailLinkRead>;
  beginSignUp(input: BeginSignUpInput): Promise<{ id: string; secret: string }>;
  readSignUp(id: string, cookieHash: Uint8Array): Promise<PendingSignUp | null>;
  /** Ends a pending sign-up after a terminal create refusal, so its binder cannot replay it. */
  consumeSignUp(id: string, cookieHash: Uint8Array): Promise<void>;
  completeSignUp(input: CompleteSignUpInput): Promise<CompleteSignUpResult>;
};

/** Runs `work` with the statements of one request's identity-store connection. */
export type ProviderSignInAccess = <Result>(
  work: (store: ProviderSignInStore) => Promise<Result>
) => Promise<Result>;

export function providerSignInAccess(
  connectionString: string,
  context: WaitUntil,
  sso: SsoAuthority | null,
  ports: ProviderSignInPorts = {},
  session?: IdentityStoreSession
): ProviderSignInAccess {
  return async work => {
    const scopedSession = session ?? createIdentityStoreSession(connectionString, context);
    const runner: ProviderStatementRunner = {
      run: statement => scopedSession.access(statement),
      release: () => scopedSession.release(),
    };
    const store = identityStoreProviderSignInWithRunner(runner, sso, ports);
    return await scopedSession.scope(() => work(store));
  };
}

/**
 * The live ports the sign-in store reads besides its own statements. `freshSso` is the authority
 * every admission reads without a memoized answer: the paths that show, confirm, start and
 * complete a WorkOS flow, and every non-WorkOS settlement, so a change on Web's side between a
 * page and its POST is observed at once; the default is the same port, which is correct for a
 * caller that passes an uncached one. `orgs` is Web's live organization list, which proves an
 * imported account still belongs.
 */
export type ProviderSignInPorts = {
  freshSso?: SsoAuthority | null;
  orgs?: OrgsDirectory | null;
  signInOrgAdmission?: SignInOrgAdmission | null;
};

/**
 * The authority a start binds, resolved before its transaction: the domain the sign-in names or
 * the connection the identity provider named. Null for a provider that is not WorkOS.
 */
async function startAuthority(
  sso: SsoAuthority | null,
  input: StartFlowInput
): Promise<OrgAuthority | null> {
  if (input.provider !== 'workos') return null;
  if (input.intent.kind === 'sign_in' && input.intent.cliOrgSso !== undefined) return null;
  if (sso === null) return { kind: 'unavailable' };
  if (input.ssoConnectionId !== null)
    return await ssoAuthorityForConnection(sso, input.ssoConnectionId);
  if (input.ssoDomain !== null) return await ssoAuthorityForDomain(sso, input.ssoDomain);
  return null;
}

/**
 * Whether the WorkOS method this sign-in names belongs to an imported account and, if it does,
 * whether that account still holds an active membership in the organization the authority
 * resolved. Read before the transaction; the settlement refuses a `denied` and retries an
 * `unavailable`, so a person Web removed never keeps signing in through WorkOS.
 */
async function importedMembership(
  method: { id: string; email: string | null; importedAt: string | null } | null,
  orgs: OrgsDirectory | null,
  signInOrgAdmission: SignInOrgAdmission | null,
  authority: Extract<OrgAuthority, { kind: 'ok' }>
): Promise<MembershipCheck> {
  if (method === null) return { kind: 'unavailable' };
  if (method.importedAt === null) return { kind: 'member' };
  if (signInOrgAdmission !== null) {
    const admitted = await signInOrgAdmission({
      appUserId: method.id,
      appOrganizationId: authority.appOrganizationId,
    });
    return { kind: admitted };
  }
  if (orgs === null) return { kind: 'unavailable' };
  const membership = await orgMembershipOf(orgs, method.id, authority.appOrganizationId);
  if (membership.kind === 'unavailable') return { kind: 'unavailable' };
  return membership.kind === 'ok' ? { kind: 'member' } : { kind: 'denied' };
}

/**
 * A redeem-only email statement consumes the proof and never settles a sign-in, so it reads no
 * live SSO policy: the resolved settlement that follows reads its own.
 */
const REDEEM_ONLY: SsoDecision = { checkedAccountId: null, checkedDomain: '', required: false };

type ProviderStatementRunner = {
  run: IdentityStoreRun;
  release?: () => void;
};

export function identityStoreProviderSignIn(
  store: IdentityStore,
  sso: SsoAuthority | null,
  ports: ProviderSignInPorts = {}
): ProviderSignInStore {
  return identityStoreProviderSignInWithRunner({ run: work => work(store) }, sso, ports);
}

function identityStoreProviderSignInWithRunner(
  runner: ProviderStatementRunner,
  sso: SsoAuthority | null,
  ports: ProviderSignInPorts = {}
): ProviderSignInStore {
  const drizzle = <Result>(work: (db: UtsDb) => PromiseLike<Result>): Promise<Result> =>
    runner.run(store => store.drizzle(work));
  const transaction = <Result>(work: (tx: UtsDb) => PromiseLike<Result>): Promise<Result> =>
    runner.run(store => store.transaction(work));
  const release = (): void => runner.release?.();
  const freshSso = ports.freshSso ?? sso;
  /**
   * The account a sign-in or sign-up subject names, read once before its transaction, and the
   * live SSO admission of that account, resolved without pinning a connection across Web's read.
   */
  const signInDecisionFor = async (
    subject: Parameters<typeof signInAccount>[1]
  ): Promise<SsoDecision> => {
    const account = await drizzle(db => signInAccount(db, subject));
    if (account !== null && ssoDomain(account.email) !== '') release();
    return await ssoDecisionForAccount(freshSso, account);
  };
  const orgs = ports.orgs ?? null;
  const signInOrgAdmission = ports.signInOrgAdmission ?? null;
  /** The CLI organization's live authority, read before the flow's transaction. */
  const cliAuthorityOf = async (
    binding: (CliOrgSsoBinding & { sessionTokenHash: Uint8Array | null }) | undefined
  ) => {
    if (binding === undefined) return null;
    const { sessionTokenHash, orgId } = binding;
    if (sessionTokenHash === null) return null;
    if (orgs === null || freshSso === null) return null;
    const session = await drizzle(db => sessionAuthorityTarget(db, sessionTokenHash));
    if (session === null) return null;
    release();
    return await resolveOrgAuthorityOrNull({ orgs, sso: freshSso }, session.accountId, orgId);
  };
  // The authority of a path that must observe Web's current answer: a card's POST, its start and
  // the callback's verification never serve a memoized result.
  return {
    startFlow: async input => {
      const cliBinding = input.intent.kind === 'sign_in' ? input.intent.cliOrgSso : undefined;
      const authorityExternal =
        input.ssoAuthority === undefined &&
        input.provider === 'workos' &&
        cliBinding === undefined &&
        (input.ssoConnectionId !== null || input.ssoDomain !== null);
      // `startAuthority` leaves the Worker for Web; `cliAuthorityOf` runs its DB read first and
      // releases before its own outbound call, so only an external authority releases here.
      if (authorityExternal) release();
      const authority =
        input.ssoAuthority !== undefined
          ? input.ssoAuthority
          : await startAuthority(freshSso, input);
      const cliAuthority =
        input.cliAuthority !== undefined ? input.cliAuthority : await cliAuthorityOf(cliBinding);
      return await transaction(tx => startFlow(tx, input, authority, cliAuthority));
    },
    readFlow: (state, binder, provider) => drizzle(db => readFlow(db, state, binder, provider)),
    claimWebLink: async input => {
      let sessionSso: OrgAuthority | null | undefined;
      if (freshSso !== null) {
        const connection = await drizzle(async db => {
          const [row] = await db
            .select({ connection: browserSessions.ssoConnectionId })
            .from(signInFlows)
            .innerJoin(browserSessions, eq(browserSessions.id, signInFlows.linkSessionId))
            .where(
              and(
                eq(signInFlows.stateHash, Buffer.from(input.stateHash)),
                eq(signInFlows.binderHash, Buffer.from(input.binderHash)),
                eq(signInFlows.provider, input.provider),
                eq(signInFlows.status, 'issued')
              )
            );
          return row?.connection ?? null;
        });
        if (connection !== null) release();
        sessionSso =
          connection === null ? null : await ssoAuthorityForConnection(freshSso, connection);
      }
      return await transaction(tx => claimWebLink(tx, input, sessionSso));
    },
    reserveExchangeAttempt: (state, binder, provider) =>
      drizzle(db => reserveExchangeAttempt(db, state, binder, provider)),
    consumeFlow: (state, binder, provider) =>
      transaction(tx => consumeFlow(tx, state, binder, provider)),
    readRenewalSession: async tokenHash => {
      const sessionTarget =
        freshSso === null ? null : await drizzle(db => sessionAuthorityTarget(db, tokenHash));
      const connection = sessionTarget?.connection ?? null;
      if (connection !== null) release();
      const sessionSso =
        freshSso === null
          ? undefined
          : connection === null
            ? null
            : await ssoAuthorityForConnection(freshSso, connection);
      return transaction(async tx => {
        const live = await liveBrowserSession(tx, tokenHash, sessionSso);
        return live === undefined ? null : { sessionId: live.id, accountId: live.accountId };
      });
    },
    completeFlow: async input => {
      const authorityExternal =
        input.authority === undefined &&
        input.provider === 'workos' &&
        input.identity.workosConnectionId !== null &&
        freshSso !== null;
      const cliSessionTokenHash = input.cliOrgSso?.sessionTokenHash ?? null;
      const needsSession = freshSso !== null && cliSessionTokenHash !== null;
      const prefetchedMethod = input.prefetchedMethod;
      // Authority resolution leaves the Worker: end a held connection first, then start it so it
      // runs alongside the DB prefetch below.
      if (authorityExternal) release();
      const authorityPromise: Promise<OrgAuthority | null> =
        input.authority !== undefined
          ? Promise.resolve(input.authority)
          : authorityExternal
            ? ssoAuthorityForConnection(
                freshSso as SsoAuthority,
                input.identity.workosConnectionId as string
              )
            : Promise.resolve(null);
      // The prefetch below is awaited before Promise.all: keep a rejection handler attached now so
      // an authority failure arriving first is not reported as unhandled (Promise.all still sees it).
      void authorityPromise.catch(() => undefined);
      let method: { id: string; email: string | null; importedAt: string | null } | null;
      let session: Awaited<ReturnType<typeof sessionAuthorityTarget>> | null = null;
      if (prefetchedMethod !== undefined && !needsSession) {
        method = prefetchedMethod;
      } else {
        const prefetch = await drizzle(async db => {
          const readMethod =
            prefetchedMethod !== undefined
              ? prefetchedMethod
              : await (async () => {
                  const [row] = await db
                    .select({
                      id: accounts.id,
                      email: accounts.primaryEmail,
                      importedAt: accounts.importedAt,
                    })
                    .from(signInMethods)
                    .innerJoin(accounts, eq(accounts.id, signInMethods.accountId))
                    .where(
                      and(
                        eq(signInMethods.provider, input.provider),
                        eq(signInMethods.providerSubject, input.identity.subject)
                      )
                    );
                  return row ?? null;
                })();
          const readSession =
            freshSso !== null && cliSessionTokenHash !== null
              ? await sessionAuthorityTarget(db, cliSessionTokenHash)
              : null;
          return { method: readMethod, session: readSession };
        });
        method = prefetch.method;
        session = prefetch.session;
      }
      const ssoExternal = method !== null && ssoDomain(method.email) !== '';
      const membershipExternal =
        input.provider === 'workos' &&
        method !== null &&
        method.importedAt !== null &&
        (signInOrgAdmission !== null || orgs !== null);
      const cliExternal =
        input.cliOrgSso !== undefined &&
        cliSessionTokenHash !== null &&
        orgs !== null &&
        freshSso !== null &&
        session !== null;
      const sessionSsoExternal =
        freshSso !== null && cliSessionTokenHash !== null && (session?.connection ?? null) !== null;
      // End the prefetch connection before waiting on any outbound authority or membership calls.
      if (
        authorityExternal ||
        ssoExternal ||
        membershipExternal ||
        cliExternal ||
        sessionSsoExternal
      )
        release();
      const ssoDecisionPromise = ssoDecisionForAccount(freshSso, method);
      const membershipPromise = authorityPromise.then(async authority =>
        input.provider === 'workos' && authority?.kind === 'ok'
          ? await importedMembership(method, orgs, signInOrgAdmission, authority)
          : null
      );
      const cliAuthorityPromise =
        input.cliOrgSso !== undefined &&
        cliSessionTokenHash !== null &&
        orgs !== null &&
        freshSso !== null &&
        session !== null
          ? resolveOrgAuthorityOrNull(
              { orgs, sso: freshSso },
              session.accountId,
              input.cliOrgSso.orgId
            )
          : Promise.resolve(null);
      const sessionConnection = session?.connection ?? null;
      const sessionSsoPromise =
        freshSso === null
          ? Promise.resolve(undefined)
          : cliSessionTokenHash === null
            ? Promise.resolve(null)
            : sessionConnection === null
              ? Promise.resolve(null)
              : ssoAuthorityForConnection(freshSso, sessionConnection);
      const [authority, ssoDecision, membership, cliAuthority, sessionSso] = await Promise.all([
        authorityPromise,
        ssoDecisionPromise,
        membershipPromise,
        cliAuthorityPromise,
        sessionSsoPromise,
      ]);
      return await transaction(tx =>
        completeFlow(
          tx,
          { ...input, authority, sso: ssoDecision, membership, sessionSso },
          cliAuthority
        )
      );
    },
    localSignInOwner: (provider, subject) =>
      drizzle(async db => {
        const m = signInMethods;
        const [owner] = await db
          .select({ id: m.accountId })
          .from(m)
          .where(and(eq(m.provider, provider), eq(m.providerSubject, subject)));
        return owner?.id;
      }),
    localSignInOwnerAccount: (provider, subject) =>
      drizzle(async db => {
        const [owner] = await db
          .select({
            id: accounts.id,
            email: accounts.primaryEmail,
            importedAt: accounts.importedAt,
          })
          .from(signInMethods)
          .innerJoin(accounts, eq(accounts.id, signInMethods.accountId))
          .where(
            and(eq(signInMethods.provider, provider), eq(signInMethods.providerSubject, subject))
          );
        return owner ?? undefined;
      }),

    startEmail: async input => {
      // The domain authority read leaves the Worker for STS: no connection is checked out for a
      // start that answers `sso_required`, and any held connection is released before the read.
      release();
      if (await ssoRequiredForDomain(freshSso, input.email)) return { outcome: 'sso_required' };
      return await transaction(tx => startEmail(tx, input));
    },
    settleEmailStart: input => transaction(tx => settleEmailStart(tx, input)),
    readRecoveryDeadline: input => drizzle(db => readRecoveryDeadline(db, input)),
    verifyEmailCode: async input => {
      const decision =
        input.redeemOnly === true
          ? REDEEM_ONLY
          : await signInDecisionFor({ kind: 'email_code', emailHash: input.emailHash });
      return await transaction(tx => verifyEmailCode(tx, input, decision));
    },
    completeEmailLink: async input => {
      const decision =
        input.redeemOnly === true
          ? REDEEM_ONLY
          : await signInDecisionFor({ kind: 'email_link', linkHash: input.linkHash });
      return await transaction(tx => completeEmailLink(tx, input, decision));
    },
    finishResolvedEmail: async input => {
      if (input.proof.mailboxRecovery !== undefined && input.recoveryObservedAt === undefined)
        return { outcome: 'link_required', returnTo: input.proof.returnTo };
      const prefetched = input.prefetchedMethod;
      let decision: SsoDecision;
      if (prefetched !== undefined) {
        if (ssoDomain(prefetched.email) !== '') release();
        decision = await ssoDecisionForAccount(freshSso, prefetched);
      } else {
        decision = await signInDecisionFor({
          kind: 'method',
          provider: 'email',
          subject: input.proof.email,
        });
      }
      return await transaction(tx =>
        finishEmailSignIn(tx, input, input.proof, input.method, input.expectedAccount, decision)
      );
    },
    readEmailLink: linkHash => drizzle(db => readEmailLink(db, linkHash)),
    beginSignUp: input => transaction(tx => beginSignUp(tx, input)),
    readSignUp: (id, cookieHash) => drizzle(db => readSignUp(db, id, cookieHash)),
    consumeSignUp: (id, cookieHash) => transaction(tx => consumeSignUp(tx, id, cookieHash)),
    completeSignUp: async input => {
      const decision = await signInDecisionFor({ kind: 'signup', id: input.id });
      return await transaction(tx => completeSignUp(tx, input, decision));
    },
  };
}
