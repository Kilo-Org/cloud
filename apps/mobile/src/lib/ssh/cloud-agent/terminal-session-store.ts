import { z } from 'zod';

import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { awaitSaveChain, chainSave } from '@/lib/hooks/save-chain';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { readCacheScope } from '@/lib/persist/cache-scope';

/**
 * Durable memory of the active Cloud Agent sandbox terminal PTY, scoped by
 * authenticated user, organization and Cloud Agent session. It holds only the
 * PTY identity, never a one-time UTS ticket or terminal output: the blob lives
 * in `readCacheScope(userId)`, so sign-out's `cache:<userId>:` prefix clear and
 * a `SCHEMA_VERSION` bump retire it without extra cleanup.
 *
 * Every failure is swallowed: reopening with a fresh PTY is always safe, so an
 * unreadable or unwritable entry must never break the terminal.
 */

type TerminalSessionOwner = Readonly<{
  userId: string;
  /** Captured when the terminal opens; a later auth transition refuses the write. */
  authEpoch: number;
}>;

type TerminalSessionScope = Readonly<{
  cloudAgentSessionId: string;
  /** The session's organization; absent for a personal session. */
  organizationId?: string;
}>;

const ptyRecordSchema = z.object({ ptyId: z.string().min(1) });
const KEY_PREFIX = 'terminal-pty:';

function itemKey({ organizationId, cloudAgentSessionId }: TerminalSessionScope): string {
  return `${KEY_PREFIX}${organizationId ?? 'personal'}:${cloudAgentSessionId}`;
}

function chainKey(owner: TerminalSessionOwner, scope: TerminalSessionScope): string {
  return `${KEY_PREFIX}${owner.userId}:${organizationIdPart(scope)}:${scope.cloudAgentSessionId}`;
}

function organizationIdPart(scope: TerminalSessionScope): string {
  return scope.organizationId ?? 'personal';
}

function isValidScope(owner: TerminalSessionOwner, scope: TerminalSessionScope): boolean {
  return owner.userId !== '' && scope.cloudAgentSessionId !== '';
}

function isFenced(owner: TerminalSessionOwner): boolean {
  return isSignOutActive() || !isCurrentAuthEpoch(owner.authEpoch);
}

/** Reads the saved PTY identity; `null` on any miss, refusal or stale epoch. */
export async function readTerminalSessionPtyId(
  owner: TerminalSessionOwner,
  scope: TerminalSessionScope
): Promise<string | null> {
  if (!isValidScope(owner, scope)) {
    return null;
  }
  try {
    await awaitSaveChain(chainKey(owner, scope));
    if (isFenced(owner)) {
      return null;
    }
    const raw = await encryptedKv.getItem(readCacheScope(owner.userId), itemKey(scope));
    if (raw === null || isFenced(owner)) {
      return null;
    }
    const parsed = ptyRecordSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data.ptyId : null;
  } catch {
    return null;
  }
}

/** Records the active PTY identity. Refused while sign-out is active or the epoch moved. */
export async function persistTerminalSessionPtyId(
  owner: TerminalSessionOwner,
  scope: TerminalSessionScope,
  ptyId: string
): Promise<void> {
  if (!isValidScope(owner, scope) || ptyId === '') {
    return;
  }
  try {
    await chainSave(chainKey(owner, scope), async () => {
      if (isFenced(owner)) {
        return;
      }
      await encryptedKv.setItem(
        readCacheScope(owner.userId),
        itemKey(scope),
        JSON.stringify({ ptyId })
      );
    });
  } catch {
    // A failed write costs one fresh shell, never a broken flow.
  }
}

/**
 * Retires the saved PTY identity. When `expectedPtyId` is given the entry is
 * removed only while it still names that PTY, so a late cleanup cannot erase a
 * replacement a newer connection already persisted.
 */
export async function clearTerminalSessionPtyId(
  owner: TerminalSessionOwner,
  scope: TerminalSessionScope,
  expectedPtyId?: string
): Promise<void> {
  if (!isValidScope(owner, scope)) {
    return;
  }
  try {
    await chainSave(chainKey(owner, scope), async () => {
      if (isFenced(owner)) {
        return;
      }
      const cached = await encryptedKv.getItem(readCacheScope(owner.userId), itemKey(scope));
      if (cached === null) {
        return;
      }
      if (expectedPtyId !== undefined) {
        let savedPtyId: string | null = null;
        try {
          const parsed = ptyRecordSchema.safeParse(JSON.parse(cached) as unknown);
          savedPtyId = parsed.success ? parsed.data.ptyId : null;
        } catch {
          savedPtyId = null;
        }
        if (savedPtyId !== expectedPtyId) {
          return;
        }
      }
      if (isFenced(owner)) {
        return;
      }
      await encryptedKv.removeItem(readCacheScope(owner.userId), itemKey(scope));
    });
  } catch {
    // A failed cleanup only leaves a stale identity that the next attach retires.
  }
}
