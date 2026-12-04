import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { IdentityStoreError, type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, browserSessions, thirdPartyClients, thirdPartyConsents } from '../db/schema';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';
import type { ClientMetadata } from './metadata';

/** A cached third-party client that may authorize. */
export type ThirdPartyClientRecord = { clientId: string; name: string; redirectUris: string[] };

export type CachedClient =
  | { status: 'blocked' }
  | {
      status: 'active';
      record: ThirdPartyClientRecord;
      etag: string | null;
      /** Whether the copy is inside its cache time; a stale copy is revalidated first. */
      fresh: boolean;
    };

export type SaveClientInput = {
  clientId: string;
  metadata: ClientMetadata;
  etag: string | null;
  cacheSeconds: number;
};

export type GrantConsentInput = {
  environment: UtsEnvironment;
  sessionTokenHash: Uint8Array;
  clientId: string;
  orgId: string | null;
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
};

export type GrantConsentResult =
  | { outcome: 'granted'; consentId: string }
  | { outcome: 'no_session' | 'unknown_client' | 'org_denied' | 'gate_required' };

export type FindConsentInput = {
  accountId: string;
  clientId: string;
  orgId: string | null;
  scopes: readonly string[];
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
};

/** The outcome and the feed entries of the families the statement ended, which the caller publishes. */
export type WithdrawConsentResult =
  | { outcome: 'withdrawn'; endedFamilies: number; feedEntries: FeedEntry[] }
  | { outcome: 'not_found' }
  | { outcome: 'no_session' };

export type ThirdPartyStore = {
  /** The cached client, or null when UTS has never stored one under this id. */
  readClient(clientId: string): Promise<CachedClient | null>;
  /**
   * Stores a fetched document. A blocked client keeps its status and its old document, and
   * answers `blocked`.
   */
  saveClient(input: SaveClientInput): Promise<CachedClient>;
  /** Moves the cache time of a document its host revalidated with `304`. */
  extendClient(clientId: string, cacheSeconds: number): Promise<void>;
  /** The active consent of the account that covers every scope, or null. */
  findConsent(input: FindConsentInput): Promise<string | null>;
  grantConsent(input: GrantConsentInput): Promise<GrantConsentResult>;
  /** The active consents of the account the session cookie names; null without a live session. */
  listConsents(sessionTokenHash: Uint8Array): Promise<ConsentListing[] | null>;
  withdrawConsent(input: WithdrawConsentInput): Promise<WithdrawConsentResult>;
};

export type ThirdPartyAccess = <Result>(
  work: (store: ThirdPartyStore) => Promise<Result>
) => Promise<Result>;

const clientFields = {
  status: thirdPartyClients.status,
  name: thirdPartyClients.clientName,
  redirectUris: thirdPartyClients.redirectUris,
  etag: thirdPartyClients.etag,
};

const clientFresh = gt(thirdPartyClients.cacheExpiresAt, sql`now()`);

function cacheWindow(cacheSeconds: number) {
  if (!Number.isInteger(cacheSeconds) || cacheSeconds < 300 || cacheSeconds > 86400) {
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

const GrantConsentRowSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('granted'), consent_id: z.uuid() }),
  z.object({ outcome: z.enum(['no_session', 'unknown_client', 'org_denied', 'gate_required']) }),
]);

const WithdrawRowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('withdrawn'),
    ended_families: z.number().int().nonnegative(),
    feed_entries: StatementFeedEntriesSchema,
  }),
  z.object({ outcome: z.enum(['not_found', 'no_session']) }),
]);

function cachedClient(
  clientId: string,
  row: Pick<typeof thirdPartyClients.$inferSelect, 'status' | 'redirectUris' | 'etag'> & {
    name: string;
    fresh: boolean;
  }
): CachedClient {
  if (row.status === 'blocked') return { status: 'blocked' };
  return {
    status: 'active',
    record: { clientId, name: row.name, redirectUris: row.redirectUris },
    etag: row.etag,
    fresh: row.fresh,
  };
}

/** Every third-party statement over one identity-store connection. */
export function identityStoreThirdParty(store: IdentityStore): ThirdPartyStore {
  async function one<Row extends z.ZodType>(
    text: string,
    values: readonly unknown[],
    row: Row
  ): Promise<z.output<Row>> {
    const result = await store.maybeOne({ text, values }, row);
    if (result === null) throw new Error('a third-party statement returned no row');
    return result;
  }

  return {
    async readClient(clientId) {
      return store.drizzle(async db => {
        const [row] = await db
          .select({ ...clientFields, fresh: sql<boolean>`${clientFresh}` })
          .from(thirdPartyClients)
          .where(eq(thirdPartyClients.clientId, clientId));
        return row ? cachedClient(clientId, row) : null;
      });
    },

    async saveClient(input) {
      const { clientId, metadata, etag, cacheSeconds } = input;
      const { fetchedAt, cacheExpiresAt } = cacheWindow(cacheSeconds);
      return store.transaction(async tx => {
        const saved = await tx.execute(sql`
          INSERT INTO ${thirdPartyClients} (
            client_id, client_name, redirect_uris, document, etag, fetched_at, cache_expires_at
          ) VALUES (
            ${clientId}, ${metadata.client_name}, ${sql.param(metadata.redirect_uris)}::text[],
            ${JSON.stringify(metadata)}::jsonb, ${etag}, ${fetchedAt}, ${cacheExpiresAt}
          )
          ON CONFLICT ON CONSTRAINT third_party_clients_pkey DO UPDATE SET
            client_name = excluded.client_name,
            redirect_uris = excluded.redirect_uris,
            document = excluded.document,
            etag = excluded.etag,
            fetched_at = excluded.fetched_at,
            cache_expires_at = excluded.cache_expires_at
          WHERE ${thirdPartyClients.status} = 'active'
          RETURNING 1
        `);
        if (saved.rows.length > 0) {
          return cachedClient(clientId, {
            status: 'active',
            name: metadata.client_name,
            redirectUris: metadata.redirect_uris,
            etag,
            fresh: true,
          });
        }

        const [blocked] = await tx.select({ status: thirdPartyClients.status })
          .from(thirdPartyClients)
          .where(eq(thirdPartyClients.clientId, clientId));
        if (blocked?.status !== 'blocked') throw new Error('client upsert returned no row');
        return { status: 'blocked' };
      });
    },

    async extendClient(clientId, cacheSeconds) {
      const window = cacheWindow(cacheSeconds);
      await store.transaction(async tx => {
        await tx.update(thirdPartyClients).set(window)
          .where(and(eq(thirdPartyClients.clientId, clientId), eq(thirdPartyClients.status, 'active')));
      });
    },

    async findConsent(input) {
      return store.drizzle(async db => {
        const [row] = await db.select({ id: thirdPartyConsents.id })
          .from(thirdPartyConsents)
          .where(and(
            eq(thirdPartyConsents.accountId, input.accountId),
            eq(thirdPartyConsents.clientId, input.clientId),
            sql`${thirdPartyConsents.orgId} IS NOT DISTINCT FROM ${input.orgId}::uuid`,
            sql`${thirdPartyConsents.scopes} @> ${sql.param(input.scopes)}::text[]`,
            eq(thirdPartyConsents.status, 'active')
          ))
          .orderBy(desc(thirdPartyConsents.grantedAt))
          .limit(1);
        return row?.id ?? null;
      });
    },

    async grantConsent(input) {
      const row = await one(
        'SELECT * FROM uts.grant_third_party_consent($1, $2, $3, $4, $5)',
        [input.environment, input.sessionTokenHash, input.clientId, input.orgId, input.scopes],
        GrantConsentRowSchema
      );
      return row.outcome === 'granted'
        ? { outcome: 'granted', consentId: row.consent_id }
        : { outcome: row.outcome };
    },

    async listConsents(sessionTokenHash) {
      return store.drizzle(async db => {
        const consents = db.select({
          consentId: thirdPartyConsents.id,
          accountId: thirdPartyConsents.accountId,
          clientId: thirdPartyConsents.clientId,
          clientName: thirdPartyClients.clientName,
          scopes: thirdPartyConsents.scopes,
          orgId: thirdPartyConsents.orgId,
          grantedAt: thirdPartyConsents.grantedAt,
        }).from(thirdPartyConsents)
          .innerJoin(thirdPartyClients, eq(thirdPartyClients.clientId, thirdPartyConsents.clientId))
          .where(eq(thirdPartyConsents.status, 'active'))
          .as('active_consents');
        const rows = await db.select({
          consent: {
            consentId: consents.consentId,
            clientId: consents.clientId,
            clientName: consents.clientName,
            scopes: consents.scopes,
            orgId: consents.orgId,
            grantedAt: consents.grantedAt,
          },
        }).from(browserSessions)
          .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
          .leftJoin(consents, eq(consents.accountId, browserSessions.accountId))
          .where(and(
            sql`${browserSessions.tokenHash} = ${sessionTokenHash}`,
            eq(browserSessions.status, 'active'),
            gt(browserSessions.idleExpiresAt, sql`now()`),
            gt(browserSessions.expiresAt, sql`now()`),
            eq(accounts.status, 'active')
          ))
          .orderBy(sql`${consents.grantedAt} DESC NULLS LAST`, consents.consentId)
          .limit(200);
        if (rows.length === 0) return null;
        const listings: ConsentListing[] = [];
        for (const { consent } of rows) {
          if (consent) listings.push({ ...consent, grantedAt: new Date(consent.grantedAt) });
        }
        return listings;
      });
    },

    async withdrawConsent(input) {
      const row = await one(
        `SELECT result.*, CASE WHEN result.outcome = 'withdrawn'
           THEN uts.feed_entries_of_statement() ELSE '[]'::jsonb END AS feed_entries
         FROM uts.withdraw_third_party_consent($1, $2, $3) AS result`,
        [input.environment, input.sessionTokenHash, input.consentId],
        WithdrawRowSchema
      );
      return row.outcome === 'withdrawn'
        ? {
            outcome: 'withdrawn',
            endedFamilies: row.ended_families,
            feedEntries: row.feed_entries,
          }
        : { outcome: row.outcome };
    },
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function thirdPartyAccess(connectionString: string, context: WaitUntil): ThirdPartyAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreThirdParty(store)));
}
