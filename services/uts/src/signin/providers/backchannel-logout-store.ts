import { UTS_FIRST_PARTY_CLIENTS, type UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../../audit/write';
import {
  endBrowserSessionsOf,
  endDeviceGrantsOf,
  revokeBackchannelOidcFamiliesForSessions,
} from '../../bff/session-end';
import { type UtsDb, type WaitUntil, withIdentityStore } from '../../db/client';
import {
  authorizationCodes,
  backchannelLogoutTokens,
  browserSessions,
  deviceCodes,
  deviceSessions,
  gatePasses,
  refreshGrants,
  revocations,
  sandboxGrants,
  sessionIngestRuntimeParents,
  signInMethods,
  signInPendingSignups,
  thirdPartyGrantFamilies,
} from '../../db/schema';
import type { Env, UtsConfig } from '../../env';
import { identityStoreBinding } from '../../grants/binding';
import {
  flushThirdPartyFamilyFeedEntries,
  revokeFirstPartyGrants,
  revokeThirdPartyFamilies,
} from '../../grants/end';
import { FeedEntriesSchema, grantFeedExpiry } from '../../revocation/entries';
import { feedPublisher } from '../../revocation/publish';
import { feedEntriesOfTransaction, verifiedFeedEntries } from '../../revocation/store';
import { lockSubject } from '../../subjects/authority-locks';
import {
  SUBJECT_REVOCATION_KEEP_MINUTES,
  writeSubjectRevocationCutoff,
} from '../../subjects/revocation-cutoff';
import type { Window } from '../../windows';
import { lockAccount } from '../identity-settlement';
import {
  LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
  type BackchannelLogoutDeps,
  type BackchannelLogoutResult,
  type OpenAiBackchannelLogoutConfig,
  type VerifiedLogoutToken,
} from './backchannel-logout';
import { markLoggedOut } from './backchannel-logout-markers';

const refusals = new Map<string, Window>();
const now = sql`now()`;
const MAX_ACCOUNTS_PER_SUBJECT = 8;

const NATIVE_FIRST_PARTY_CLIENT_IDS = UTS_FIRST_PARTY_CLIENTS.filter(
  client => client.kind === 'public_native'
).map(client => client.clientId);

async function resolveOpenAiAccounts(tx: UtsDb, sub: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ accountId: signInMethods.accountId })
    .from(signInMethods)
    .where(and(eq(signInMethods.provider, 'openai'), eq(signInMethods.providerSubject, sub)))
    .limit(MAX_ACCOUNTS_PER_SUBJECT);
  return rows.map(row => row.accountId).sort();
}

/**
 * Consumes the parked OpenAI sign-ups this token logs out, so their card can no longer start a
 * session: the rows of the `sid` (and of `sub`, when the token names both), or every row of the
 * `sub` of a user logout. The app role cannot delete a live row (`guard_provider_sign_in_retention`).
 * An expired row counts too: a completion that began before the expiry can still hold its lock, and
 * this statement must wait for the session it commits.
 */
async function consumeParkedSignUps(tx: UtsDb, token: VerifiedLogoutToken): Promise<void> {
  await tx
    .update(signInPendingSignups)
    // Not `now()`: a row parked after this transaction began would then hold a `consumed_at` before
    // its `created_at`, which the table refuses.
    .set({ consumedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(signInPendingSignups.provider, 'openai'),
        isNull(signInPendingSignups.consumedAt),
        token.sub === undefined ? undefined : eq(signInPendingSignups.subject, token.sub),
        token.sid === undefined
          ? undefined
          : and(
              eq(signInPendingSignups.providerIssuer, token.issuer),
              eq(signInPendingSignups.clientId, token.clientId),
              eq(signInPendingSignups.providerSid, token.sid)
            )
      )
    );
}

/**
 * Applies one verified OpenAI Back-Channel Logout Token atomically in one transaction:
 *
 * 1. Serializes duplicate deliveries for `(issuer, clientId, jti)` with a transaction advisory lock.
 * 2. If `(issuer, clientId, jti)` was already processed, returns `replayed` with its recorded
 *    revocation feed entries without touching any newer sessions.
 * 3. Otherwise marks the session or user as logged out, for a provider callback that has not
 *    parked its sign-up yet, and consumes the sign-ups already parked.
 * 4. Executes either session logout (`sid` present, never widening an unknown `sid` to
 *    user logout; verifies account ownership when `sub` is also present) or user logout (`sub`
 *    present without `sid`, ending every browser and device session and renewable credential).
 * 5. Writes the write-once receipt row (`backchannel_logout_tokens`) with its feed entries so
 *    retries re-publish missed feed entries and replays are ignored until `exp + 5s`.
 */
export async function applyBackchannelLogout(
  tx: UtsDb,
  environment: UtsEnvironment,
  token: VerifiedLogoutToken
): Promise<BackchannelLogoutResult> {
  const lockKey = JSON.stringify(['bcl', token.issuer, token.clientId, token.jti]);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

  const [existing] = await tx
    .select({ feedEntries: backchannelLogoutTokens.feedEntries })
    .from(backchannelLogoutTokens)
    .where(
      and(
        eq(backchannelLogoutTokens.issuer, token.issuer),
        eq(backchannelLogoutTokens.clientId, token.clientId),
        eq(backchannelLogoutTokens.jti, token.jti)
      )
    );
  if (existing !== undefined) {
    return {
      outcome: 'replayed',
      feedEntries: await verifiedFeedEntries(tx, FeedEntriesSchema.parse(existing.feedEntries)),
    };
  }

  // Before the account and session reads: `completeSignUp` locks its parked row first, then the
  // account. Taking the locks in that order avoids a deadlock, and a completion that wins the row
  // has committed its session by the time the reads below run.
  await markLoggedOut(tx, token);
  await consumeParkedSignUps(tx, token);

  const subAccounts = token.sub === undefined ? null : await resolveOpenAiAccounts(tx, token.sub);
  const affectedAccounts = new Set<string>();
  let browserSessionCount = 0;
  let deviceGrantCount = 0;
  const scope: 'user' | 'session' = token.sid !== undefined ? 'session' : 'user';

  if (token.sid !== undefined) {
    const sid = token.sid;
    // If `sub` was provided alongside `sid` and matches no local account, zero sessions belong
    // to that user. Never fall back to user logout when `sid` is present.
    if (subAccounts === null || subAccounts.length > 0) {
      const browserPredicate = and(
        eq(browserSessions.status, 'active'),
        eq(browserSessions.providerIssuer, token.issuer),
        eq(browserSessions.providerClientId, token.clientId),
        eq(browserSessions.providerSid, sid),
        subAccounts === null ? undefined : inArray(browserSessions.accountId, subAccounts)
      );
      const devicePredicate = and(
        eq(deviceSessions.status, 'active'),
        eq(deviceSessions.providerIssuer, token.issuer),
        eq(deviceSessions.providerClientId, token.clientId),
        eq(deviceSessions.providerSid, sid),
        subAccounts === null ? undefined : inArray(deviceSessions.accountId, subAccounts)
      );
      // Lock every candidate subject exclusively in sorted order before touching sessions or codes,
      // matching `exchangeCode` / `exchangeDeviceCode` (`lockSubjectShared` -> code -> session) so
      // concurrent code redemptions serialize instead of deadlocking.
      const candidateSubjects = new Set<string>(subAccounts ?? []);
      if (subAccounts === null) {
        const matchingBrowsers = await tx
          .selectDistinct({ accountId: browserSessions.accountId })
          .from(browserSessions)
          .where(browserPredicate);
        const matchingDevices = await tx
          .selectDistinct({ accountId: deviceSessions.accountId })
          .from(deviceSessions)
          .where(devicePredicate);
        for (const row of matchingBrowsers) candidateSubjects.add(row.accountId);
        for (const row of matchingDevices) candidateSubjects.add(row.accountId);
      }
      for (const subject of [...candidateSubjects].sort()) {
        await lockSubject(tx, subject);
      }

      // Revoke bound OIDC families BEFORE updating browser_sessions with deferred feed writes so
      // `uts.revocation_feed_meta` is never held while acquiring family or browser-session locks
      // across one or more accounts, and audit counts stay exact.
      const pendingBrowsers = await tx
        .select({ id: browserSessions.id, accountId: browserSessions.accountId })
        .from(browserSessions)
        .where(browserPredicate)
        .orderBy(browserSessions.id)
        .for('update');
      const revokedFamiliesByAccount = new Map<string, number>();
      const deferredFamilyFeedIds: string[] = [];
      if (pendingBrowsers.length > 0) {
        const browsersByAccount = new Map<string, string[]>();
        for (const row of pendingBrowsers) {
          const list = browsersByAccount.get(row.accountId) ?? [];
          list.push(row.id);
          browsersByAccount.set(row.accountId, list);
        }
        for (const accountId of [...browsersByAccount.keys()].sort()) {
          const sessionIds = browsersByAccount.get(accountId);
          if (sessionIds === undefined) continue;
          const revokedFamilyIds = await revokeBackchannelOidcFamiliesForSessions(
            tx,
            accountId,
            sessionIds,
            'session_ended',
            deferredFamilyFeedIds
          );
          revokedFamiliesByAccount.set(accountId, revokedFamilyIds.length);
        }
      }

      const revokedBrowsers = await tx
        .update(browserSessions)
        .set({ status: 'revoked', revokedAt: now, revokeReason: 'session_ended' })
        .where(browserPredicate)
        .returning({ id: browserSessions.id, accountId: browserSessions.accountId });
      await flushThirdPartyFamilyFeedEntries(tx, deferredFamilyFeedIds);
      browserSessionCount = revokedBrowsers.length;
      const grantMatches = sql`EXISTS (
        SELECT 1 FROM ${deviceSessions}
        WHERE ${devicePredicate} AND ${deviceSessions.id} = ${refreshGrants.deviceSessionId}
      )`;
      const revokedGrants = await revokeFirstPartyGrants(
        tx,
        grantMatches,
        'session_ended',
        'credential'
      );
      deviceGrantCount += revokedGrants.filter(grant => grant.root).length;
      for (const grant of revokedGrants) affectedAccounts.add(grant.accountId);
      const revokedDevices = await tx
        .update(deviceSessions)
        .set({ status: 'revoked', revokedAt: now, revokeReason: 'session_ended' })
        .where(devicePredicate)
        .returning({ accountId: deviceSessions.accountId });
      for (const row of revokedDevices) affectedAccounts.add(row.accountId);
      for (const row of revokedBrowsers) affectedAccounts.add(row.accountId);

      // Write audit events before deleting issued native codes so `guard_authorization_code_delete`
      // sees the same-transaction `backchannel_logout.applied` evidence.
      for (const accountId of [...affectedAccounts].sort()) {
        await writeAuditEvent(tx, {
          environment,
          type: 'ai.kilo.uts.backchannel_logout.applied',
          classUid: 3002,
          activityId: 2,
          accountId,
          actor: { kind: 'system', id: 'backchannel_logout' },
          outcome: 'success',
          attributes: {
            provider: 'openai',
            scope: 'session',
            browserSessions: revokedBrowsers.filter(row => row.accountId === accountId).length,
            deviceGrants: revokedGrants.filter(row => row.accountId === accountId && row.root)
              .length,
            thirdPartyFamilies: revokedFamiliesByAccount.get(accountId) ?? 0,
          },
        });
      }

      if (revokedBrowsers.length > 0) {
        const browserIds = revokedBrowsers.map(row => row.id);
        await tx
          .update(deviceCodes)
          .set({
            status: 'denied',
            deniedAt: now,
            approvedAt: null,
            gatePassId: null,
            authTime: null,
            amr: null,
            selectedSsoConnection: null,
            selectedSsoOrganization: null,
            selectedSsoActivation: null,
          })
          .where(
            and(
              eq(deviceCodes.status, 'approved'),
              inArray(
                deviceCodes.gatePassId,
                tx
                  .select({ id: gatePasses.id })
                  .from(gatePasses)
                  .where(inArray(gatePasses.browserSessionId, browserIds))
              )
            )
          );

        if (NATIVE_FIRST_PARTY_CLIENT_IDS.length > 0) {
          await tx
            .delete(authorizationCodes)
            .where(
              and(
                eq(authorizationCodes.status, 'issued'),
                eq(authorizationCodes.clientKind, 'first_party'),
                inArray(authorizationCodes.clientId, NATIVE_FIRST_PARTY_CLIENT_IDS),
                inArray(authorizationCodes.browserSessionId, browserIds)
              )
            );
        }
      }
    }
  } else if (subAccounts !== null) {
    for (const accountId of subAccounts) {
      await lockSubject(tx, accountId);
      if (!(await lockAccount(tx, accountId))) continue;
      affectedAccounts.add(accountId);
      // Account-wide `revokeThirdPartyFamilies` immediately below revokes, counts, and enqueues
      // all OIDC families for `accountId` with reason `session_ended`.
      const browsersEnded = await endBrowserSessionsOf(
        tx,
        accountId,
        'session_ended',
        'credential',
        undefined,
        { revokeOidcFamilies: false }
      );
      browserSessionCount += browsersEnded;
      const thirdPartyFamiliesEnded = (
        await revokeThirdPartyFamilies(
          tx,
          eq(thirdPartyGrantFamilies.accountId, accountId),
          'session_ended',
          'credential'
        )
      ).length;
      // Write the audit row before `endDeviceGrantsOf` deletes issued first-party native auth codes
      // so `guard_authorization_code_delete` accepts the same-transaction deletion.
      await writeAuditEvent(tx, {
        environment,
        type: 'ai.kilo.uts.backchannel_logout.applied',
        classUid: 3002,
        activityId: 2,
        accountId,
        actor: { kind: 'system', id: 'backchannel_logout' },
        outcome: 'success',
        attributes: {
          provider: 'openai',
          scope: 'user',
          browserSessions: browsersEnded,
          thirdPartyFamilies: thirdPartyFamiliesEnded,
        },
      });
      const devicesEnded = await endDeviceGrantsOf(tx, accountId, 'session_ended', 'credential');
      deviceGrantCount += devicesEnded.deviceGrants;
      // `endDeviceGrantsOf` uses `codeScope = 'first_party'` (filtering out `https://` third-party
      // device codes). Deny any remaining approved third-party device codes for this account too,
      // matching the session-logout branch so no approved device code survives user logout.
      await tx
        .update(deviceCodes)
        .set({
          status: 'denied',
          deniedAt: now,
          approvedAt: null,
          gatePassId: null,
          authTime: null,
          amr: null,
          selectedSsoConnection: null,
          selectedSsoOrganization: null,
          selectedSsoActivation: null,
        })
        .where(and(eq(deviceCodes.accountId, accountId), eq(deviceCodes.status, 'approved')));

      // End active session-ingest runtime parents and publish each parent's `runtime_lease` entry
      // so live runtime tokens cannot keep verifying.
      const endedParents = await tx
        .update(sessionIngestRuntimeParents)
        .set({ endedAt: now })
        .where(
          and(
            eq(sessionIngestRuntimeParents.accountId, accountId),
            isNull(sessionIngestRuntimeParents.endedAt)
          )
        )
        .returning({ id: sessionIngestRuntimeParents.id });
      if (endedParents.length !== 0) {
        await tx.execute(sql`
          INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
          SELECT 'runtime_lease'::uts.revocation_kind, id, ${grantFeedExpiry}
          FROM unnest(${sql.param(endedParents.map(row => row.id))}::text[]) AS ids(id)
          ON CONFLICT (kind, subject_id) DO NOTHING
        `);
      }

      // Ending an active sandbox grant fires `sandbox_grants_feed_end`, which publishes its
      // `sandbox_grant` feed entry and closes runtime-handle minting and verification.
      await tx
        .update(sandboxGrants)
        .set({ status: 'ended', endedAt: now })
        .where(and(eq(sandboxGrants.accountId, accountId), eq(sandboxGrants.status, 'active')));

      // A user logout also advances the account's revocation cutoff and publishes the matching
      // `subject` feed entry so tokens issued before this logout cannot verify or refresh.
      await writeSubjectRevocationCutoff(tx, accountId, SUBJECT_REVOCATION_KEEP_MINUTES);
    }
  }

  const feedEntries = await feedEntriesOfTransaction(tx);
  const expiresAtIso = new Date(
    (token.exp + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS) * 1000
  ).toISOString();
  await tx.execute(sql`
    INSERT INTO ${backchannelLogoutTokens} (issuer, client_id, jti, expires_at, feed_entries)
    VALUES (${token.issuer}, ${token.clientId}, ${token.jti}, ${expiresAtIso}::timestamptz, ${JSON.stringify(feedEntries)}::jsonb)
  `);

  return {
    outcome: 'applied',
    scope,
    accounts: affectedAccounts.size,
    browserSessions: browserSessionCount,
    deviceGrants: deviceGrantCount,
    feedEntries,
  };
}

export function openAiBackchannelLogoutDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  openAiConfig: OpenAiBackchannelLogoutConfig
): BackchannelLogoutDeps {
  const binding = identityStoreBinding(env);
  const publish = feedPublisher(env, config, context);
  return {
    config: openAiConfig,
    store:
      binding.kind === 'unprovisioned'
        ? null
        : {
            apply: token =>
              withIdentityStore(binding.connectionString, context, store =>
                store.transaction(tx => applyBackchannelLogout(tx, config.environment, token))
              ),
            publish,
          },
    refusals,
  };
}
