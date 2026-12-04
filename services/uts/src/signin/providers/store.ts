import type { UtsEnvironment, UtsOAuthProvider } from '@kilocode/uts-contracts';
import { and, eq } from 'drizzle-orm';
import { accounts, signInMethods } from '../../db/schema';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../../db/client';
import { completeEmailLink, finishEmailSignIn, readEmailLink, startEmail, verifyEmailCode } from '../email/store';
import type { NetworkContext } from '../store';
import { completeFlow, readFlow, startFlow } from './flow-store';

/** Persistence for provider callbacks and email sign-in. */

/** A provider in the identity store's terms: an OAuth or OpenID Connect provider, or WorkOS. */
export type FlowProvider = UtsOAuthProvider | 'workos';

export type FlowIntent =
  | { kind: 'sign_in' }
  /** Adds the method to the session's account; consumes the session's tier A pass. */
  | { kind: 'link'; sessionTokenHash: Uint8Array; gatePassId: string };

export type StartFlowInput = {
  environment: UtsEnvironment;
  stateHash: Uint8Array;
  binderHash: Uint8Array;
  provider: FlowProvider;
  intent: FlowIntent;
  /** The domain of the address an SSO sign-in starts with; null for other providers. */
  ssoDomain: string | null;
  returnTo: string;
};

export type StartFlowResult =
  | { outcome: 'started'; workosConnectionId: string | null }
  | { outcome: 'no_session' | 'gate_required' | 'no_sso_connection' };

/** What the provider said about the user, after UTS checked it. */
export type ProviderIdentity = {
  /** The provider's stable user id (`sub`, GitHub's or Discord's numeric id, WorkOS's profile id). */
  subject: string;
  /** Only OIDC provides a token issuer. It has been verified against the registration. */
  issuer?: string;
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
};

export type CompleteFlowInput = {
  environment: UtsEnvironment;
  stateHash: Uint8Array;
  binderHash: Uint8Array;
  provider: FlowProvider;
  identity: ProviderIdentity;
  sessionTokenHash: Uint8Array;
  network: NetworkContext;
  /** The id an account created by this sign-in takes (`newAccountId`, src/signin/flows.ts). */
  expectedAccount?: string;
  newAccountId: string;
};

/** A sign-in that ended in a new browser session. */
export type SignedIn = {
  sessionId: string;
  accountId: string;
  accountCreated: boolean;
  methodLinked: boolean;
};

/** Refusals of a sign-in that the account settlement decides (`uts.settle_new_method`). */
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
  | {
      outcome: AccountRefusal | 'sso_refused' | 'no_session' | 'gate_required' | 'method_in_use';
      returnTo: string;
    };

export type StartEmailInput = {
  email: string;
  emailHash: Uint8Array;
  linkHash: Uint8Array;
  codeHash: Uint8Array;
  /** The SHA-256 of the starting browser's binder cookie, which the link checks. */
  binderHash: Uint8Array;
  returnTo: string;
};

/**
 * `send_limited`: codes are stopped for the address and its 5 link-only emails of the hour are
 * spent (migration 0020); nothing was stored, so nothing may be mailed.
 */
export type StartEmailResult =
  | { outcome: 'stored'; withCode: boolean; expiresAt: Date }
  | { outcome: 'sso_required' | 'send_limited' };

export type RedeemedEmail = {
  outcome: 'redeemed_email';
  returnTo: string;
  email: string;
};

export type ResolvedEmailSignIn = Pick<VerifyCodeInput, 'environment' | 'sessionTokenHash' | 'network' | 'newAccountId'> & {
  proof: RedeemedEmail;
  method: 'email_code' | 'email_link';
  expectedAccount: string;
};

export type VerifyCodeInput = {
  environment: UtsEnvironment;
  emailHash: Uint8Array;
  codeHash: Uint8Array;
  sessionTokenHash: Uint8Array;
  network: NetworkContext;
  newAccountId: string;
  redeemOnly?: boolean;
};

export type VerifyCodeResult =
  | RedeemedEmail
  | { outcome: 'signed_in'; returnTo: string; signedIn: SignedIn }
  | { outcome: 'invalid_code'; entriesLeft: number; returnTo: string | null }
  | { outcome: 'codes_stopped' }
  /** The client network entered 30 wrong codes this hour (design 5.3); nothing was counted. */
  | { outcome: 'network_limited' }
  | { outcome: 'code_locked'; returnTo: string }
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
  newAccountId: string;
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
export type EmailLinkRead = { email: string; binderHash: Uint8Array; returnTo: string } | null;

export type ProviderSignInStore = {
  startFlow(input: StartFlowInput): Promise<StartFlowResult>;
  readFlow(
    stateHash: Uint8Array,
    binderHash: Uint8Array,
    provider: FlowProvider
  ): Promise<{ intent: 'sign_in' | 'link'; returnTo: string; connection: string | null } | null>;
  completeFlow(input: CompleteFlowInput): Promise<CompleteFlowResult>;
  localSignInOwner(provider: FlowProvider | 'email', subject: string, email?: string): Promise<{ nativeId?: string; exact?: true; emailInUse: boolean }>;
  startEmail(input: StartEmailInput): Promise<StartEmailResult>;
  verifyEmailCode(input: VerifyCodeInput): Promise<VerifyCodeResult>;
  completeEmailLink(input: EmailLinkInput): Promise<EmailLinkResult>;
  finishResolvedEmail(input: ResolvedEmailSignIn): Promise<Extract<VerifyCodeResult, { outcome: 'signed_in' | AccountRefusal }>>;
  readEmailLink(linkHash: Uint8Array): Promise<EmailLinkRead>;
};

/** Runs `work` with the statements of one request's identity-store connection. */
export type ProviderSignInAccess = <Result>(
  work: (store: ProviderSignInStore) => Promise<Result>
) => Promise<Result>;

export function providerSignInAccess(
  connectionString: string,
  context: WaitUntil
): ProviderSignInAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreProviderSignIn(store)));
}

export function identityStoreProviderSignIn(store: IdentityStore): ProviderSignInStore {
  return {
    startFlow: input => store.transaction(tx => startFlow(tx, input)),
    readFlow: (state, binder, provider) =>
      store.drizzle(db => readFlow(db, state, binder, provider)),
    completeFlow: input => store.transaction(tx => completeFlow(tx, input)),
    localSignInOwner: (provider, subject, email) => store.drizzle(async db => {
      const m = signInMethods;
      const [owner] = await db.select({ id: m.accountId, legacyRef: m.legacyCredentialRef })
        .from(m).where(and(eq(m.provider, provider), eq(m.providerSubject, subject)));
      if (owner)
        return { nativeId: owner.legacyRef === null ? owner.id : undefined, exact: true, emailInUse: false };
      if (email === undefined) return { emailInUse: false };
      const [holder] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.primaryEmail, email)).limit(1);
      return { emailInUse: holder !== undefined };
    }),

    startEmail: input => store.transaction(tx => startEmail(tx, input)),
    verifyEmailCode: input => store.transaction(tx => verifyEmailCode(tx, input)),
    completeEmailLink: input => store.transaction(tx => completeEmailLink(tx, input)),
    finishResolvedEmail: input => store.transaction(tx =>
      finishEmailSignIn(tx, input, input.proof, input.method, input.expectedAccount)
    ),
    readEmailLink: linkHash => store.drizzle(db => readEmailLink(db, linkHash)),
  };
}
