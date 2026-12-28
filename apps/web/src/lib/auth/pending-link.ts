import 'server-only';
import { randomBytes, randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import * as z from 'zod';
import { and, eq, getTableColumns, isNull, sql } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  passkey_credentials,
  pending_auth_links,
  uts_auth_import_handoffs,
  type PendingAuthLink,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  accountMailboxProofStanding,
  getUserAuthProviders,
  linkAccountToExistingUser,
  type CreateOrUpdateUserArgs,
  type DifferentOAuthFailure,
} from '@/lib/user';
import {
  recordAcceptedUtsAccountImport,
  settleExpiredUtsAuthHandoffs,
} from '@/lib/auth/uts-account-import';
import { hashOpaqueSecret } from './secret-hash';
import { createSignInCode } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { MAGIC_LINK_TOKEN_PURPOSE } from '@kilocode/web-shared/lib/auth/email-code-policy';
import { PENDING_LINK_FAILURES, type PendingLinkFailureReason } from '@kilocode/app-shared/auth';
import type { SsoDomainAuthority } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

const useSecureCookies = NEXTAUTH_URL?.startsWith('https://') ?? false;
export const PENDING_LINK_COOKIE = useSecureCookies
  ? '__Host-pending-auth-link'
  : 'pending-auth-link';
export const PENDING_LINK_TTL_MINUTES = 15;
export const MAX_EMAIL_CODE_SENDS_PER_PENDING_LINK = 3;

export type { PendingLinkFailureReason };

export type PendingLinkResult =
  | { status: 'linked'; provider: AuthProviderId }
  | { status: 'failed'; reason: PendingLinkFailureReason };

type PendingLinkSummaryBase = {
  provider: AuthProviderId;
  /** The email address of the identity being attached (the caller's own claim). */
  email: string;
  displayName: string | null;
  emailCode: boolean;
  expiresAt: string;
  kind: PendingAuthLink['kind'];
  callbackPath: string | null;
  kiloUserId: string;
};

/**
 * Pre-proof, the caller has not shown they own the target account, so the
 * summary names only the identity being attached: no `accountEmail`, no
 * `methods` of the target account leak to whoever holds the pending-link secret.
 */
export type PendingLinkSummary =
  | (PendingLinkSummaryBase & { proven: false })
  | (PendingLinkSummaryBase & {
      proven: true;
      /** The primary address of the account the identity attaches to. */
      accountEmail: string;
      methods: AuthProviderId[];
    });

const secretSchema = z.string().trim().min(1).max(512);

export function hashPendingLinkSecret(secret: string): string {
  return hashOpaqueSecret(secret);
}

function parseSecret(secret: unknown): string | null {
  const parsed = secretSchema.safeParse(secret);
  return parsed.success ? parsed.data : null;
}

/** Rows one expired pending-link delete statement removes at most. */
export const PENDING_AUTH_LINK_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one expired-pending-link cleanup run issues at most. */
export const PENDING_AUTH_LINK_CLEANUP_MAX_BATCHES = 10;

/**
 * Deletes the rows no sign-in can use again: ones that lapsed more than a day
 * ago, so a completion in flight is never cut short.
 *
 * This runs from the `cleanup-device-auth` cron, not from a creation. A sweep
 * on the create path would repeat the same table-wide statement for every
 * different-account sign-in, and a slow or failing sweep would then refuse a
 * creation that only needed its own insert.
 */
export async function cleanupExpiredPendingAuthLinks(): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < PENDING_AUTH_LINK_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${pending_auth_links}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${pending_auth_links}
        WHERE expires_at < NOW() - INTERVAL '1 day'
        ORDER BY expires_at ASC
        LIMIT ${PENDING_AUTH_LINK_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < PENDING_AUTH_LINK_CLEANUP_BATCH_SIZE) break;
  }
  await settleExpiredUtsAuthHandoffs();
  // Expiring a receipt removes its staged data, not the last unresolved mailbox fence.
  // Keep only the newest expired fence per linked method until a newer proof supersedes it.
  // Only the settlement transaction can clear an accepted handoff's settlement.
  await db.execute(sql`
    UPDATE ${uts_auth_import_handoffs} SET observation = NULL
    WHERE id IN (
      SELECT id FROM ${uts_auth_import_handoffs}
      WHERE expires_at <= now() AND receipt_at IS NOT NULL
        AND observation IS NOT NULL AND settlement IS NULL
      ORDER BY expires_at LIMIT 128
    ) AND ${uts_auth_import_handoffs.settlement} IS NULL AND ${uts_auth_import_handoffs.expires_at} <= now()
  `);
  await db.execute(sql`
    DELETE FROM ${uts_auth_import_handoffs} WHERE id IN (
      SELECT h.id FROM ${uts_auth_import_handoffs} AS h
      WHERE h.expires_at <= now() AND h.settlement IS NULL AND h.receipt_at IS NULL
      ORDER BY h.expires_at LIMIT 128
    ) AND ${uts_auth_import_handoffs.settlement} IS NULL AND ${uts_auth_import_handoffs.receipt_at} IS NULL AND ${uts_auth_import_handoffs.expires_at} <= now()
  `);
  await db.execute(sql`
    DELETE FROM ${uts_auth_import_handoffs} WHERE id IN (
      SELECT candidate.id FROM (
        SELECT ranked.id, ranked.expires_at FROM (
          SELECT h.id, h.expires_at,
            row_number() OVER (
              PARTITION BY h.receipt_provider, h.receipt_method
              ORDER BY h.receipt_at DESC, h.id DESC
            ) AS rn
          FROM ${uts_auth_import_handoffs} AS h
          WHERE h.expires_at <= now() AND h.receipt_at IS NOT NULL
            AND h.receipt_provider IS NOT NULL AND h.receipt_method IS NOT NULL
        ) AS ranked
        WHERE ranked.rn > 1
      ) AS candidate
      JOIN ${uts_auth_import_handoffs} AS target_row ON target_row.id = candidate.id
      WHERE target_row.settlement IS NULL
      ORDER BY candidate.expires_at LIMIT 128
    ) AND ${uts_auth_import_handoffs.settlement} IS NULL AND ${uts_auth_import_handoffs.expires_at} <= now()
  `);

  return deleted;
}

export async function createPendingLink(params: {
  kiloUserId: string;
  kind: PendingAuthLink['kind'];
  identity: CreateOrUpdateUserArgs;
  utsImportHandoffId?: string;
  emailCodeAllowed: boolean;
  callbackPath?: string | null;
}): Promise<{ secret: string; pendingLink: PendingAuthLink }> {
  const secret = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + PENDING_LINK_TTL_MINUTES * 60 * 1000).toISOString();
  const [row] = await db
    .insert(pending_auth_links)
    .values({
      secret_hash: hashPendingLinkSecret(secret),
      kilo_user_id: params.kiloUserId,
      kind: params.kind,
      provider: params.identity.provider,
      provider_account_id: params.identity.provider_account_id,
      email: params.identity.google_user_email,
      avatar_url: params.identity.google_user_image_url,
      uts_import_handoff_id: params.utsImportHandoffId,
      display_name: params.identity.display_name ?? null,
      hosted_domain: params.identity.hosted_domain,
      email_code_allowed: params.emailCodeAllowed,
      callback_path: params.callbackPath ?? null,
      expires_at: expiresAt,
    })
    .returning()
    .catch(() => {
      throw new Error('Failed to create pending auth link');
    });
  if (!row) throw new Error('Failed to create pending auth link');
  return { secret, pendingLink: row };
}

/**
 * Creates a pending link for an eligible DIFFERENT-OAUTH settlement.
 * Returns null when the account already has that provider type, because the
 * link would fail with PROVIDER-ALREADY-LINKED.
 */
export async function createPendingLinkForDifferentOAuth(
  identity: CreateOrUpdateUserArgs,
  failure: DifferentOAuthFailure,
  callbackPath?: string | null,
  utsImportHandoffId?: string
): Promise<{ secret: string; pendingLink: PendingAuthLink } | null> {
  if (failure.providerAlreadyPresent) return null;
  return createPendingLink({
    kiloUserId: failure.targetUserId,
    kind: 'existing_account',
    identity,
    emailCodeAllowed: failure.accountHasVerifiedPrimaryAddress,
    utsImportHandoffId,
    callbackPath: callbackPath ?? null,
  });
}

function isLive(row: PendingAuthLink): boolean {
  return row.consumed_at === null && new Date(row.expires_at).getTime() > Date.now();
}

export async function getPendingLinkBySecret(secret: unknown): Promise<PendingAuthLink | null> {
  const parsed = parseSecret(secret);
  if (!parsed) return null;
  return getLivePendingLinkByHash(hashPendingLinkSecret(parsed));
}

export async function getLivePendingLinkByHash(
  secretHash: string,
  database: Pick<DrizzleTransaction, 'select'> = db
): Promise<PendingAuthLink | null> {
  const [row] = await database
    .select()
    .from(pending_auth_links)
    .where(eq(pending_auth_links.secret_hash, secretHash))
    .limit(1);
  return row && isLive(row) ? row : null;
}

/** Whether the secret still names a live row, re-read at call time. */
export async function isPendingLinkLive(secret: unknown): Promise<boolean> {
  return (await getPendingLinkBySecret(secret)) !== null;
}

export async function getPendingLinkMethods(
  kiloUserId: string,
  pendingProvider: AuthProviderId
): Promise<AuthProviderId[]> {
  const passkeyQuery =
    pendingProvider === 'passkey'
      ? Promise.resolve(null)
      : db
          .select({ id: passkey_credentials.id })
          .from(passkey_credentials)
          .where(eq(passkey_credentials.kilo_user_id, kiloUserId))
          .limit(1)
          .then(([passkey]) => passkey ?? null);
  const [providers, passkey] = await Promise.all([getUserAuthProviders(kiloUserId), passkeyQuery]);
  const methods = new Set<AuthProviderId>();
  for (const row of providers) {
    if (row.provider === 'workos') continue;
    if (row.provider === 'fake-login' && !allow_fake_login) continue;
    if (row.provider === pendingProvider) continue;
    methods.add(row.provider);
  }
  if (passkey && pendingProvider !== 'passkey') methods.add('passkey');
  return [...methods];
}

export function pendingLinkIdentity(row: PendingAuthLink): CreateOrUpdateUserArgs {
  return {
    google_user_email: row.email,
    google_user_name: row.display_name || row.email.split('@')[0],
    google_user_image_url: row.avatar_url,
    hosted_domain: row.hosted_domain,
    provider: row.provider,
    provider_account_id: row.provider_account_id,
    display_name: row.display_name,
  };
}

export async function summarizePendingLink(
  row: PendingAuthLink,
  proven: boolean,
  sessionUser?: { google_user_email?: string | null } | null
): Promise<PendingLinkSummary> {
  const base: PendingLinkSummaryBase = {
    provider: row.provider,
    email: row.email,
    displayName: row.display_name,
    emailCode: row.email_code_allowed,
    expiresAt: new Date(row.expires_at).toISOString(),
    kind: row.kind,
    callbackPath: row.callback_path,
    kiloUserId: row.kilo_user_id,
  };
  if (!proven) {
    return { ...base, proven: false };
  }
  const suppliedEmail = sessionUser?.google_user_email;
  if (suppliedEmail) {
    return {
      ...base,
      proven: true,
      accountEmail: suppliedEmail,
      methods: await getPendingLinkMethods(row.kilo_user_id, row.provider),
    };
  }
  const [account, methods] = await Promise.all([
    findUserById(row.kilo_user_id),
    getPendingLinkMethods(row.kilo_user_id, row.provider),
  ]);
  return {
    ...base,
    proven: true,
    accountEmail: account?.google_user_email ?? row.email,
    methods,
  };
}

export type IssuePendingLinkEmailCodeResult =
  | { status: 'issued'; code: string; challengeId: string }
  | { status: 'expired' }
  | { status: 'too_many_codes' };

/**
 * Atomically claims one email-code send, records its challenge, and issues the
 * account_link code in one transaction. Locking the pending row before touching
 * magic_link_tokens matches account recovery's lock order, so concurrent
 * issuance serializes and a failed code creation rolls the send count back.
 */
export async function issuePendingLinkEmailCode(
  secret: string,
  email: string
): Promise<IssuePendingLinkEmailCodeResult> {
  const secretHash = hashPendingLinkSecret(secret);
  const challengeId = randomUUID();
  return db.transaction(async tx => {
    const [claimed] = await tx
      .update(pending_auth_links)
      .set({
        email_code_send_count: sql`${pending_auth_links.email_code_send_count} + 1`,
        email_code_challenge_id: challengeId,
      })
      .where(
        and(
          eq(pending_auth_links.secret_hash, secretHash),
          isNull(pending_auth_links.consumed_at),
          sql`${pending_auth_links.expires_at} > NOW()`,
          sql`${pending_auth_links.email_code_send_count} < ${MAX_EMAIL_CODE_SENDS_PER_PENDING_LINK}`
        )
      )
      .returning({ id: pending_auth_links.id });

    if (!claimed) {
      const live = await getLivePendingLinkByHash(secretHash, tx);
      return live ? { status: 'too_many_codes' } : { status: 'expired' };
    }

    const { code } = await createSignInCode(email, {
      purpose: MAGIC_LINK_TOKEN_PURPOSE.accountLink,
      tx,
      challengeId,
    });
    return { status: 'issued', code, challengeId };
  });
}

/** Returns a claimed send whose email never went out. */
export async function releaseEmailCodeSend(secret: string): Promise<void> {
  await db
    .update(pending_auth_links)
    .set({
      email_code_send_count: sql`GREATEST(${pending_auth_links.email_code_send_count} - 1, 0)`,
    })
    .where(eq(pending_auth_links.secret_hash, hashPendingLinkSecret(secret)));
}

export async function completePendingLink(
  secret: unknown,
  resolvedUserId: string,
  ssoAuthority?: SsoDomainAuthority | null
): Promise<PendingLinkResult> {
  const parsed = parseSecret(secret);
  if (!parsed) return { status: 'failed', reason: PENDING_LINK_FAILURES.expired };
  return completePendingLinkByHash(hashPendingLinkSecret(parsed), resolvedUserId, ssoAuthority);
}

async function completePendingLinkByHash(
  secretHash: string,
  resolvedUserId: string,
  ssoAuthority?: SsoDomainAuthority | null
): Promise<PendingLinkResult> {
  const [row] = await db
    .update(pending_auth_links)
    .set({ consumed_at: sql`NOW()` })
    .from(kilocode_users)
    .where(
      and(
        eq(pending_auth_links.secret_hash, secretHash),
        eq(pending_auth_links.kilo_user_id, resolvedUserId),
        eq(kilocode_users.id, pending_auth_links.kilo_user_id),
        isNull(pending_auth_links.consumed_at),
        sql`${pending_auth_links.expires_at} > NOW()`
      )
    )
    .returning({
      ...getTableColumns(pending_auth_links),
      webSessionPepper: kilocode_users.web_session_pepper,
      apiTokenPepper: kilocode_users.api_token_pepper,
    });
  if (!row) {
    const live = await getLivePendingLinkByHash(secretHash);
    if (!live) return { status: 'failed', reason: PENDING_LINK_FAILURES.expired };
    if (live.kilo_user_id !== resolvedUserId) {
      return { status: 'failed', reason: PENDING_LINK_FAILURES.wrongAccount };
    }
    return { status: 'failed', reason: PENDING_LINK_FAILURES.linkingFailed };
  }

  const restoreClaim = async () => {
    await db
      .update(pending_auth_links)
      .set({ consumed_at: null })
      .where(and(eq(pending_auth_links.id, row.id), sql`${pending_auth_links.expires_at} > NOW()`));
  };

  // The claim above is an autocommit UPDATE, so account recovery (which
  // deletes only unclaimed pending links) can commit between the claim and
  // the link insert and the provider would be re-attached to the recovered
  // account. Capture the account's peppers at claim time and revalidate
  // inside the linking transaction, under its user-row lock: recovery rotates
  // both peppers under that same lock, so it either committed first and the
  // comparison refuses, or it waits for the link and then deletes the
  // provider with every other method.
  let linkResult: Awaited<ReturnType<typeof linkAccountToExistingUser>>;
  try {
    linkResult = await linkAccountToExistingUser(
      row.kilo_user_id,
      pendingLinkIdentity(row),
      {
        assertAuthorized: async tx => {
          const [owner] = await tx
            .select({
              id: kilocode_users.id,
              google_user_email: kilocode_users.google_user_email,
              webSessionPepper: kilocode_users.web_session_pepper,
              apiTokenPepper: kilocode_users.api_token_pepper,
            })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, row.kilo_user_id))
            .limit(1);
          if (
            !owner ||
            owner.webSessionPepper !== row.webSessionPepper ||
            owner.apiTokenPepper !== row.apiTokenPepper
          ) {
            return false;
          }
          // Re-evaluate mailbox-proof standing under the account-row lock: a quarantine or a
          // withdrawn proof committed after the caller's pre-check must refuse the attach.
          const standing = await accountMailboxProofStanding(tx, owner);
          if (standing.quarantined) return false;
          if (row.email_code_allowed && !standing.verified) return false;
          const [pending] = await tx
            .select({ id: pending_auth_links.id })
            .from(pending_auth_links)
            .where(
              and(
                eq(pending_auth_links.id, row.id),
                eq(pending_auth_links.kilo_user_id, row.kilo_user_id),
                sql`${pending_auth_links.consumed_at} IS NOT NULL`,
                sql`${pending_auth_links.expires_at} > NOW()`
              )
            )
            .limit(1);
          return pending !== undefined;
        },
      },
      ssoAuthority === undefined ? undefined : { ssoAuthority }
    );
  } catch (error) {
    await restoreClaim();
    throw error;
  }
  if (!linkResult.success) {
    await restoreClaim();
    const reason: PendingLinkFailureReason =
      linkResult.error === PENDING_LINK_FAILURES.accountAlreadyLinked ||
      linkResult.error === PENDING_LINK_FAILURES.providerAlreadyLinked
        ? linkResult.error
        : PENDING_LINK_FAILURES.linkingFailed;
    return { status: 'failed', reason };
  }
  await recordAcceptedUtsAccountImport(
    row.kilo_user_id,
    row,
    row.uts_import_handoff_id ?? undefined
  );
  return { status: 'linked', provider: row.provider };
}

/**
 * A completion failure never reaches the sign-in response: it is reported as a
 * failed link, so the sign-in still succeeds without the attach.
 */
async function completeFailClosed(
  complete: () => Promise<PendingLinkResult>
): Promise<PendingLinkResult> {
  try {
    return await complete();
  } catch {
    return { status: 'failed', reason: PENDING_LINK_FAILURES.linkingFailed };
  }
}

/** The mobile 200-body field for a sign-in that carried a pending link token. */
export async function resolvePendingLinkForUser(
  secret: string | undefined,
  resolvedUserId: string
): Promise<PendingLinkResult | undefined> {
  if (!secret) return undefined;
  return completeFailClosed(() => completePendingLink(secret, resolvedUserId));
}

/** The same mapping for a caller that stored only the pending link's secret hash. */
export async function resolveStoredPendingLinkForUser(
  secretHash: string | null,
  resolvedUserId: string
): Promise<PendingLinkResult | undefined> {
  if (!secretHash) return undefined;
  return completeFailClosed(() => completePendingLinkByHash(secretHash, resolvedUserId));
}

export async function setPendingLinkCookie(secret: string): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(PENDING_LINK_COOKIE, secret, {
    httpOnly: true,
    secure: useSecureCookies,
    sameSite: 'lax',
    maxAge: PENDING_LINK_TTL_MINUTES * 60,
    path: '/',
  });
}

export async function readPendingLinkSecret(): Promise<string | null> {
  const cookieStore = await cookies();
  // Only the configured name counts: under HTTPS it is `__Host-` prefixed, so
  // a sibling subdomain cannot plant a secret this route will read.
  return parseSecret(cookieStore.get(PENDING_LINK_COOKIE)?.value);
}

export async function clearPendingLinkCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(PENDING_LINK_COOKIE);
}

export const pendingLinkPageUrl = '/users/pending-link';
export const pendingLinkCompleteUrl = '/api/auth/pending-link/complete';
