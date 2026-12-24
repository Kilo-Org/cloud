import { UTS_ACCOUNT_AUDIENCE, isOidcScope, oidcClaimsOf } from '@kilocode/uts-contracts';
import { and, eq, gt, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type AccessTokenKeys, BEARER, verifyUtsAccessToken } from '../account/bearer';
import { tokenKidLive } from '../account/credential-reads';
import {
  accountError,
  credentialInvalid,
  credentialMissing,
  dependencyUnavailable,
  insufficientScope,
  methodNotAllowed,
} from '../account/responses';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { primaryEmailVerified } from '../db/email-verification';
import { accounts, revocations, thirdPartyClients, thirdPartyGrantFamilies } from '../db/schema';
import type { UtsConfig } from '../env';
import { jsonResponse } from '../responses';
import { releaseRefusal, reserveRefusal } from '../signin/limits';
import { requestNetwork } from '../signin/network';
import { type Window, windowRetryAfter } from '../windows';
import { identifyClient } from './clients';
import { RETRY_AFTER_SECONDS, failureResponse } from './errors';

/**
 * GET or POST /userinfo (OIDC Core 1.0 section 5.3): the claims of the account an OIDC access
 * token names. The token is a UTS access token for the `uts` audience whose one scope is an OIDC
 * scope (`uts:openid` or `uts:openid.email`), sent as `Authorization: Bearer` (RFC 6750 section
 * 2.1) only. Only a third-party client holds an OIDC scope, and its token names its grant family
 * (`sid`); an ID token (`typ: JWT`, no `scope`) never verifies as an access token, so it answers
 * 401 like any other invalid token.
 *
 * The signature alone does not keep a token live here: one read-only statement checks the account
 * is active and not revoked at or after the token's `iat`, the grant family is the token's own,
 * active and unexpired, and the token's signing key is not revoked. `email_verified` is true only
 * when a sign-in method proved the account's primary email; the address is released only for
 * `uts:openid.email`. Profile claims stay with the web app, so none are served.
 *
 * Two limits per isolate bound the work: one network address gets a number of refused calls a
 * minute, reserved before the signature check, and one account gets `READS_PER_MINUTE` reads,
 * counted before the store statement opens its connection.
 */

/** The verified `/userinfo` reads one account may cause in one isolate a minute. */
const READS_PER_MINUTE = 120;
const accountReads = new Map<string, Window>();

function tooManyRequests(retryAfterSeconds: number): Response {
  return accountError('too_many_requests', 429, 'too many requests; retry later', {
    'Retry-After': String(retryAfterSeconds),
  });
}

export type UserinfoQuery = {
  accountId: string;
  familyId: string;
  clientId: string;
  iatSeconds: number;
  kid: string;
  includeEmail: boolean;
};

/** The account's claims while the token's grant is live, or null once anything above ended it. */
export type UserinfoAccount = { email: string | null; emailVerified: boolean } | null;

export type UserinfoRead = (query: UserinfoQuery) => Promise<UserinfoAccount>;

export type UserinfoDeps = {
  config: UtsConfig;
  keys: AccessTokenKeys;
  readUserinfo: UserinfoRead;
  nowSeconds: () => number;
};

const FamilyIdSchema = z.uuid();

/** Each call opens one primary connection for its one read-only statement. */
export function identityStoreUserinfo(connectionString: string, context: WaitUntil): UserinfoRead {
  return query =>
    withIdentityStore(connectionString, context, store =>
      store.drizzle(async db => {
        const family = thirdPartyGrantFamilies;
        const issuedAt = sql`to_timestamp(${query.iatSeconds}::float8)`;
        const [row] = await db
          .select({
            email: accounts.primaryEmail,
            verified: primaryEmailVerified(),
          })
          .from(accounts)
          .innerJoin(family, eq(family.accountId, accounts.id))
          .innerJoin(thirdPartyClients, eq(thirdPartyClients.clientId, family.clientId))
          .where(
            and(
              eq(accounts.id, query.accountId),
              eq(accounts.status, 'active'),
              // A token carries whole seconds, as the feed compares a subject cutoff.
              sql`(date_trunc('second', ${accounts.revokedBefore}) >= ${issuedAt}) IS NOT TRUE`,
              notExists(
                db
                  .select({ id: revocations.id })
                  .from(revocations)
                  .where(
                    and(
                      eq(revocations.kind, 'subject'),
                      eq(revocations.subjectId, query.accountId),
                      sql`date_trunc('second', ${revocations.revokedBefore}) >= ${issuedAt}`
                    )
                  )
              ),
              eq(family.id, query.familyId),
              eq(family.clientId, query.clientId),
              eq(family.status, 'active'),
              eq(thirdPartyClients.status, 'active'),
              gt(family.expiresAt, sql`now()`),
              ...tokenKidLive(db, query.kid)
            )
          )
          .limit(1);
        if (row === undefined) return null;
        return query.includeEmail
          ? { email: row.email, emailVerified: row.verified }
          : { email: null, emailVerified: false };
      })
    );
}

export async function handleUserinfo(request: Request, deps: UserinfoDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST');
  const authorization = request.headers.get('Authorization');
  if (authorization === null) return credentialMissing(deps.config);
  const token = BEARER.exec(authorization)?.[1];
  if (token === undefined) {
    return credentialInvalid(deps.config, 'the access token is not valid for this route');
  }
  const slot = reserveRefusal(requestNetwork(request).clientIp, 'userinfo');
  if (!slot.allowed) return tooManyRequests(slot.retryAfterSeconds);
  const response = await answerUserinfo(token, deps);
  // Only a refused token keeps the slot: relying parties share egress addresses, so served
  // claims, a throttled account and an outage never spend the address's window.
  if (response.status !== 401 && response.status !== 403) releaseRefusal(slot.reservation);
  return response;
}

async function answerUserinfo(token: string, deps: UserinfoDeps): Promise<Response> {
  const verified = await verifyUtsAccessToken(
    token,
    deps.config,
    deps.keys,
    UTS_ACCOUNT_AUDIENCE,
    deps.nowSeconds()
  );
  if (verified.status === 'unavailable') return dependencyUnavailable(RETRY_AFTER_SECONDS);
  if (verified.status === 'invalid') {
    return credentialInvalid(deps.config, 'the access token is not valid for this route');
  }
  const { claims, kid } = verified;
  if (!isOidcScope(claims.scope)) return insufficientScope(deps.config, 'openid');
  const familyId = FamilyIdSchema.safeParse(claims.sid);
  if (!familyId.success || identifyClient(claims.client_id).kind !== 'third_party') {
    return credentialInvalid(deps.config, 'the access token is not valid for this route');
  }
  const retryAfter = windowRetryAfter(accountReads, READS_PER_MINUTE, claims.sub, Date.now());
  if (retryAfter !== null) return tooManyRequests(retryAfter);
  const includeEmail = oidcClaimsOf(claims.scope).email;
  let account: UserinfoAccount;
  try {
    account = await deps.readUserinfo({
      accountId: claims.sub,
      familyId: familyId.data,
      clientId: claims.client_id,
      iatSeconds: claims.iat,
      kid,
      includeEmail,
    });
  } catch (error) {
    return failureResponse(error, 'userinfo');
  }
  if (account === null) {
    return credentialInvalid(deps.config, 'the access token has been revoked');
  }
  return jsonResponse(
    {
      sub: claims.sub,
      ...(includeEmail && account.email !== null
        ? { email: account.email, email_verified: account.emailVerified }
        : {}),
    },
    200,
    { Pragma: 'no-cache' }
  );
}
