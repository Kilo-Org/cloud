import {
  type BotKeySummary,
  BotKeySummarySchema,
  type PatSummary,
  PatSummarySchema,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { IdentityStore } from '../db/client';
import type { FeedEntry } from '../revocation/entries';
import { readBotKeys, readPats } from './credential-reads';
import { createBotKey, createPat, keepBotKey, revokeBotKey, revokePat } from './credential-writes';

/**
 * The caller: the access token's subject, and the session its `sid` names (a CLI grant, or a
 * `kilo-web` browser session), which the statements match to that subject.
 */
export type AccountSession = { accountId: string; grantId: string };

export type CreatePatInput = AccountSession & {
  environment: UtsEnvironment;
  name: string;
  tokenHash: Uint8Array;
  lastFour: string;
  scope: string;
  orgId: string | null;
  lifetimeDays: number;
};
export type CreatedCredential = { id: string; createdAt: Date; expiresAt: Date };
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
};
export type CreateBotKeyResult =
  | ({ outcome: 'created' } & CreatedCredential)
  | {
      outcome:
        | 'invalid_session'
        | 'gate_required'
        | 'not_org_admin'
        | 'limit_reached'
        | 'rate_limited';
    };

export type ListBotKeysResult =
  | { outcome: 'listed'; botKeys: BotKeySummary[] }
  | { outcome: 'invalid_session' | 'not_org_admin' };

export type BotKeyActionInput = OrgSession & { environment: UtsEnvironment; keyId: string };
export type RevokeBotKeyResult = {
  outcome: RevokeOutcome | 'not_org_admin';
  feedEntries: FeedEntry[];
};
export type KeepBotKeyResult =
  | 'kept'
  | 'not_flagged'
  | 'lapsed'
  | 'not_found'
  | 'invalid_session'
  | 'not_org_admin'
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
    org: z.uuid().nullable(),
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

export function identityStoreAccount(store: IdentityStore): AccountStore {
  return {
    createPat: input => store.transaction(tx => createPat(tx, input)),

    async listPats(session) {
      const row = await store.drizzle(db => readPats(db, session));
      return row === undefined
        ? { outcome: 'invalid_session' }
        : { outcome: 'listed', pats: PatListSchema.parse(row.pats) };
    },

    revokePat: input => store.transaction(tx => revokePat(tx, input)),
    createBotKey: input => store.transaction(tx => createBotKey(tx, input)),

    async listBotKeys(session) {
      const row = await store.transaction(tx => readBotKeys(tx, session));
      if (row === undefined) return { outcome: 'invalid_session' };
      return row.keys === null
        ? { outcome: 'not_org_admin' }
        : { outcome: 'listed', botKeys: BotKeyListSchema.parse(row.keys) };
    },

    revokeBotKey: input => store.transaction(tx => revokeBotKey(tx, input)),
    keepBotKey: input => store.transaction(tx => keepBotKey(tx, input)),
  };
}
