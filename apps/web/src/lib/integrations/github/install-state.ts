import 'server-only';
import crypto from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql, eq, and, isNull, inArray } from 'drizzle-orm';
import { github_install_states, type GitHubInstallState } from '@kilocode/db/schema';
import { hashOpaqueSecret } from '@/lib/auth/secret-hash';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import { APP_SHELL_PREFIX } from '@/lib/app-shell/shell-paths';

const STATE_TTL_MINUTES = 10;
/** A state token is 32 random bytes as base64url: exactly 43 URL-safe characters. */
const STATE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The row keys to try for a presented state token: the digest the contract
 * phase writes, and the raw token this phase writes for rolling-release
 * compatibility. The raw arm accepts only the state-token format, so a stored
 * 64-character digest can never satisfy it.
 */
function stateTokenCandidates(token: string): string[] {
  const digest = hashOpaqueSecret(token);
  return STATE_TOKEN_PATTERN.test(token) ? [digest, token] : [digest];
}

export type CreateInstallStateParams = {
  kiloUserId: string;
  ownerType: 'org' | 'user';
  ownerId: string;
  githubAppType: string;
  returnTo?: string | null;
  flow?: 'shell';
};

/**
 * Creates a one-time GitHub install state token.
 * The token is 32 random bytes, base64url-encoded.
 * The row expires after 10 minutes.
 */
export async function createInstallState(params: CreateInstallStateParams): Promise<string> {
  const validatedReturnTo = params.returnTo ? validateReturnPath(params.returnTo) : null;
  const pathname = validatedReturnTo?.split(/[?#]/, 1)[0];
  const shellPath = pathname === APP_SHELL_PREFIX || pathname?.startsWith(`${APP_SHELL_PREFIX}/`);
  if (Boolean(shellPath) !== (params.flow === 'shell')) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid install return path' });
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + STATE_TTL_MINUTES * 60 * 1000).toISOString();

  await db.insert(github_install_states).values({
    // Phase 1 writes the raw token so an instance that predates the dual-read
    // lookup can still consume this state; the contract phase switches it to
    // `hashOpaqueSecret(token)`.
    token,
    kilo_user_id: params.kiloUserId,
    owner_type: params.ownerType,
    owner_id: params.ownerId,
    github_app_type: params.githubAppType,
    return_to: validatedReturnTo,
    expires_at: expiresAt,
  });

  return token;
}

type InstallStateUserMismatch = {
  status: 'user_mismatch';
  returnTo: string | null;
  organizationId: string | null;
};

type UnusableInstallState = { status: 'unusable' };

export type InstallStatePreflightResult =
  | { status: 'valid'; ownerType: 'org' | 'user'; ownerId: string }
  | InstallStateUserMismatch
  | UnusableInstallState;

export type InstallStateRejectionReason =
  | 'consumed'
  | 'expired'
  | 'not_found'
  | 'unavailable'
  | 'shell_required';

export type ConsumeInstallStateResult =
  | { status: 'success'; state: GitHubInstallState }
  | InstallStateUserMismatch
  | { status: 'unusable'; reason: InstallStateRejectionReason };

export async function checkInstallState(
  token: string,
  userId: string
): Promise<InstallStatePreflightResult> {
  // A malformed token (an array, a bot-link state, junk) is unusable; it must
  // never reach a hash or the database.
  if (!STATE_TOKEN_PATTERN.test(token)) return { status: 'unusable' };
  const [state] = await db
    .select({
      userId: github_install_states.kilo_user_id,
      ownerType: github_install_states.owner_type,
      ownerId: github_install_states.owner_id,
      returnTo: github_install_states.return_to,
    })
    .from(github_install_states)
    .where(
      and(
        inArray(github_install_states.token, stateTokenCandidates(token)),
        isNull(github_install_states.consumed_at),
        sql`${github_install_states.expires_at} > NOW()`
      )
    )
    .limit(1);

  if (!state) return { status: 'unusable' };
  if (state.userId !== userId) {
    return {
      status: 'user_mismatch',
      returnTo: state.returnTo,
      organizationId: state.ownerType === 'org' ? state.ownerId : null,
    };
  }
  return {
    status: 'valid',
    ownerType: state.ownerType === 'org' ? 'org' : 'user',
    ownerId: state.ownerId,
  };
}

export async function consumeInstallState(
  token: string,
  userId: string,
  mode: 'web' | 'shell' = 'web'
): Promise<ConsumeInstallStateResult> {
  // A malformed token names no stored state; answer as a miss instead of
  // hashing or querying with it.
  if (!STATE_TOKEN_PATTERN.test(token)) return { status: 'unusable', reason: 'not_found' };
  const pathname = sql`split_part(split_part(${github_install_states.return_to}, '?', 1), '#', 1)`;
  const shellPath = sql<boolean>`COALESCE(${pathname} = ${APP_SHELL_PREFIX} OR ${pathname} LIKE ${`${APP_SHELL_PREFIX}/%`}, false)`;
  const result = await db
    .update(github_install_states)
    .set({ consumed_at: sql`NOW()` })
    .where(
      and(
        inArray(github_install_states.token, stateTokenCandidates(token)),
        eq(github_install_states.kilo_user_id, userId),
        mode === 'shell' ? shellPath : sql`NOT ${shellPath}`,
        isNull(github_install_states.consumed_at),
        sql`${github_install_states.expires_at} > NOW()`
      )
    )
    .returning();

  const state = result[0];
  if (state) return { status: 'success', state };

  const [diagnostic] = await db
    .select({
      userId: github_install_states.kilo_user_id,
      ownerType: github_install_states.owner_type,
      ownerId: github_install_states.owner_id,
      returnTo: github_install_states.return_to,
      shellPath,
      consumed: sql<boolean>`${github_install_states.consumed_at} IS NOT NULL`,
      expired: sql<boolean>`${github_install_states.expires_at} <= NOW()`,
    })
    .from(github_install_states)
    .where(inArray(github_install_states.token, stateTokenCandidates(token)))
    .limit(1);

  if (!diagnostic) return { status: 'unusable', reason: 'not_found' };
  if (diagnostic.consumed) return { status: 'unusable', reason: 'consumed' };
  if (diagnostic.expired) return { status: 'unusable', reason: 'expired' };
  if (mode === 'web' && diagnostic.shellPath) {
    return { status: 'unusable', reason: 'shell_required' };
  }
  if (diagnostic.userId !== userId) {
    return {
      status: 'user_mismatch',
      returnTo: diagnostic.returnTo,
      organizationId: diagnostic.ownerType === 'org' ? diagnostic.ownerId : null,
    };
  }
  return { status: 'unusable', reason: 'unavailable' };
}

/** Rows one expired install-state delete statement removes at most. */
export const GITHUB_INSTALL_STATE_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one expired install-state cleanup run issues at most. */
export const GITHUB_INSTALL_STATE_CLEANUP_MAX_BATCHES = 10;

/**
 * Deletes install state rows whose expires_at has passed in bounded, indexed
 * batches. Returns the count of deleted rows.
 */
export async function cleanupExpiredInstallStates(): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < GITHUB_INSTALL_STATE_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${github_install_states}
      WHERE token = ANY (ARRAY(
        SELECT token FROM ${github_install_states}
        WHERE expires_at <= NOW()
        ORDER BY expires_at ASC
        LIMIT ${GITHUB_INSTALL_STATE_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < GITHUB_INSTALL_STATE_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}
