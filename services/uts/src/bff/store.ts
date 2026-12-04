import type { UtsEnvironment, UtsTicketPurpose } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';
import { ORG_ROLES } from '../db/enums';
import type { Minted } from '../grants/store';
import type { FeedEntry } from '../revocation/entries';
import type { JtiUse } from './client-auth';
import { endAllWebSessions, endWebSession, revokeWebDevice } from './session-end';
import { bridgeLegacySession, currentHandleSession, exchangeWebCode } from './session-exchange';
import { acceptClientAssertion, liveWebSession } from './session-queries';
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
  | { outcome: 'invalid_grant' | 'invalid_scope' | 'invalid_target' | 'assertion_replay' };

export type HandleInput = {
  environment: UtsEnvironment;
  handleHash: Uint8Array;
  assertion: JtiUse;
};

export type ReadResult =
  | { outcome: 'active'; session: WebSession }
  | { outcome: 'invalid_session' | 'assertion_replay' };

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
  | { outcome: 'invalid_session' | 'org_denied' | 'assertion_replay' };

/** `orgId`: the organization the token binds to, or null for none. */
export type MintInput = HandleInput & { scope: string; stepUp: boolean; orgId: string | null };
/** `org_denied`: the subject cannot act in the named organization for this scope (design 5.8). */
export type MintResult =
  | ({ outcome: 'issued'; sessionId: string; sessionDeadline: Date } & TimedMint)
  | { outcome: 'invalid_session' | 'org_denied' | 'step_up_required' | 'assertion_replay' };

/** A revoking call's outcome and the feed entries to publish (also on a repeat). */
export type EndResult =
  | { outcome: 'ended'; sessionId: string; feedEntries: FeedEntry[] }
  | { outcome: 'already_ended'; feedEntries: FeedEntry[] }
  /** `invalid_session`: the handle names no stored session (never issued, or replaced). */
  | { outcome: 'invalid_session' | 'assertion_replay' };
export type EndAllResult =
  | { outcome: 'ended'; ended: number; feedEntries: FeedEntry[] }
  | { outcome: 'assertion_replay' };
export type DeviceRevokeResult =
  | { outcome: 'ended'; feedEntries: FeedEntry[] }
  | { outcome: 'invalid_session' | 'assertion_replay' };

export type BridgeInput = {
  environment: UtsEnvironment;
  accountId: string;
  authTime: Date;
  /** Null unless the authority check confirmed the WorkOS ids. */
  sso: { connection: string; organization: string | null } | null;
  assertion: JtiUse;
  subjectToken: JtiUse;
  handleHash: Uint8Array;
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
};
export type BridgeResult =
  | ({ outcome: 'issued' } & SessionTokens)
  | { outcome: 'invalid_grant' | 'invalid_scope' | 'assertion_replay' };

export type WebSessionStore = {
  exchangeCode(input: WebCodeInput): Promise<WebCodeResult>;
  read(input: Omit<HandleInput, 'environment'>): Promise<ReadResult>;
  issueTicket(input: IssueTicketInput): Promise<IssueTicketResult>;
  mint(input: MintInput): Promise<MintResult>;
  end(input: HandleInput): Promise<EndResult>;
  endAll(input: HandleInput): Promise<EndAllResult>;
  revokeDevice(input: HandleInput & { sid: string }): Promise<DeviceRevokeResult>;
  bridge(input: BridgeInput): Promise<BridgeResult>;
};

/** Runs `work` with the statements of one request's identity-store connection. */
export type WebSessionAccess = <Result>(
  work: (store: WebSessionStore) => Promise<Result>
) => Promise<Result>;

export function webSessionAccess(connectionString: string, context: WaitUntil): WebSessionAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreWebSessions(store)));
}

const TokenColumns = {
  token_ids: z.array(z.uuid()).min(1),
  token_scopes: z.array(z.string()).min(1),
  mint_time: z.date(),
};

const failure = <const Outcomes extends readonly [string, ...string[]]>(outcomes: Outcomes) =>
  z.object({ outcome: z.enum(outcomes) });

const MintRowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('issued'),
    subject_id: z.string().min(1).max(255),
    web_session_id: z.uuid(),
    session_deadline: z.date(),
    signed_in_at: z.date(),
    sign_in_methods: z.array(z.string()).min(1),
    ...TokenColumns,
    bound_org_id: z.uuid().nullable(),
    org_role: z.enum(ORG_ROLES).nullable(),
  }),
  failure(['invalid_session', 'org_denied', 'step_up_required', 'assertion_replay']),
]);

/** Every browser-session statement over one identity-store connection. */
export function identityStoreWebSessions(store: IdentityStore): WebSessionStore {
  async function one<Row extends z.ZodType>(
    text: string,
    values: readonly unknown[],
    row: Row
  ): Promise<z.output<Row>> {
    const result = await store.maybeOne({ text, values }, row);
    if (result === null) throw new Error('a browser-session function returned no row');
    return result;
  }
  const handleValues = (input: HandleInput) => [
    input.environment,
    input.handleHash,
    input.assertion.jkt,
    input.assertion.jti,
    input.assertion.expiresAt,
  ];

  return {
    exchangeCode: input => store.transaction(tx => exchangeWebCode(tx, input)),

    async read(input) {
      return store.transaction(async tx => {
        const { jkt, jti, expiresAt } = input.assertion;
        if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt))) {
          return { outcome: 'assertion_replay' };
        }
        const live = await liveWebSession(tx, input.handleHash);
        if (!live) return { outcome: 'invalid_session' };
        return { outcome: 'active', session: currentHandleSession(live) };
      });
    },

    async issueTicket(input) {
      return store.transaction(tx => issueWebSessionTicket(tx, input));
    },

    async mint(input) {
      const row = await one(
        'SELECT *, now() AS mint_time FROM uts.mint_web_session_token($1, $2, $3, $4, $5, $6, $7, $8)',
        [...handleValues(input), input.scope, input.stepUp, input.orgId],
        MintRowSchema
      );
      if (row.outcome !== 'issued') return { outcome: row.outcome };
      return {
        outcome: 'issued',
        sessionId: row.web_session_id,
        sessionDeadline: row.session_deadline,
        mintTime: row.mint_time,
        subjectId: row.subject_id,
        orgId: row.bound_org_id,
        orgRole: row.org_role,
        authTime: row.signed_in_at,
        amr: row.sign_in_methods,
        tokenIds: row.token_ids,
        scopes: row.token_scopes,
      };
    },

    end: input => store.transaction(tx => endWebSession(tx, input)),
    endAll: input => store.transaction(tx => endAllWebSessions(tx, input)),

    revokeDevice: input => store.transaction(tx => revokeWebDevice(tx, input)),

    bridge: input => store.transaction(tx => bridgeLegacySession(tx, input)),
  };
}
