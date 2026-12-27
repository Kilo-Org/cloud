import { parseTimestamp } from '@kilocode/app-shared/utils';
import { type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { readCacheScope } from '@/lib/persist/cache-scope';
import * as encryptedKv from '@/lib/persist/encrypted-kv';

export const BRIEFING_DISMISSALS_KEY = 'agent-briefing-dismissals';

export function briefingDismissalsQueryKey(userId: string | undefined) {
  return [BRIEFING_DISMISSALS_KEY, userId] as const;
}

const dismissalsSchema = z.array(
  z.object({
    reportId: z.string(),
    organizationId: z.string().nullable(),
    expiresAt: z.iso.datetime(),
    synced: z.boolean(),
  })
);
export type BriefingDismissal = z.infer<typeof dismissalsSchema>[number];
const storedDismissalsSchema = z
  .string()
  .transform((text, context) => {
    try {
      return JSON.parse(text);
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid JSON' });
      return z.NEVER;
    }
  })
  .pipe(dismissalsSchema);

export type BriefingDismissalUpdate =
  | BriefingDismissal[]
  | ((current: BriefingDismissal[]) => BriefingDismissal[]);

export type BriefingDismissalRevert = {
  readonly reportId: string;
  readonly previous: BriefingDismissal | undefined;
  readonly optimistic: BriefingDismissal | undefined;
};

export type BriefingDismissalSaveContext =
  | { readonly skipped: true }
  | {
      readonly skipped: false;
      readonly reverts: readonly BriefingDismissalRevert[];
      readonly generation: number;
      readonly release: () => void;
    };

const dismissalWriteTails = new WeakMap<QueryClient, Map<string, Promise<void>>>();

/**
 * Serialize journal writes for one account across hook instances. A caller
 * holds the returned release until its mutation settles, so a later optimistic
 * update cannot enter the cache before the current write snapshots it.
 */
export async function lockDismissalWrites(
  client: QueryClient,
  userId: string
): Promise<() => void> {
  const tails = dismissalWriteTails.get(client) ?? new Map<string, Promise<void>>();
  dismissalWriteTails.set(client, tails);
  const previous = tails.get(userId) ?? Promise.resolve();
  let releaseGate = (): void => undefined;
  const gate = new Promise<void>(resolve => {
    releaseGate = resolve;
  });
  const tail = (async () => {
    await previous;
    await gate;
  })();
  tails.set(userId, tail);
  await previous;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    releaseGate();
    if (tails.get(userId) === tail) {
      tails.delete(userId);
    }
  };
}

export function applyBriefingDismissalUpdate(
  update: BriefingDismissalUpdate,
  current: BriefingDismissal[]
): BriefingDismissal[] {
  return Array.isArray(update) ? update : update(current);
}

function sameBriefingDismissal(a: BriefingDismissal, b: BriefingDismissal): boolean {
  return (
    a.reportId === b.reportId &&
    a.organizationId === b.organizationId &&
    a.expiresAt === b.expiresAt &&
    a.synced === b.synced
  );
}

/**
 * Capture what one optimistic update changed, per report, so a failed write
 * can undo only its own entries. A later dismissal of the same report, or a
 * later entry with another id, must survive an older write's failure.
 */
export function briefingDismissalReverts(
  previous: readonly BriefingDismissal[],
  optimistic: readonly BriefingDismissal[]
): BriefingDismissalRevert[] {
  const previousById = new Map(previous.map(entry => [entry.reportId, entry]));
  const optimisticById = new Map(optimistic.map(entry => [entry.reportId, entry]));
  const reportIds = new Set([...previousById.keys(), ...optimisticById.keys()]);
  const reverts: BriefingDismissalRevert[] = [];
  for (const reportId of reportIds) {
    const before = previousById.get(reportId);
    const after = optimisticById.get(reportId);
    if ((before || after) && !(before && after && sameBriefingDismissal(before, after))) {
      reverts.push({ reportId, previous: before, optimistic: after });
    }
  }
  return reverts;
}

export function revertBriefingDismissalUpdate(
  current: readonly BriefingDismissal[],
  reverts: readonly BriefingDismissalRevert[]
): BriefingDismissal[] {
  if (reverts.length === 0) {
    return [...current];
  }
  const revertById = new Map(reverts.map(revert => [revert.reportId, revert]));
  const result: BriefingDismissal[] = [];
  for (const entry of current) {
    const revert = revertById.get(entry.reportId);
    if (!revert?.optimistic || !sameBriefingDismissal(entry, revert.optimistic)) {
      result.push(entry);
    } else if (revert.previous !== undefined) {
      result.push(revert.previous);
    }
  }
  // An update that removed an entry restores it only while it is still gone;
  // a later dismissal of that report keeps its newer value.
  const currentIds = new Set(current.map(entry => entry.reportId));
  for (const revert of reverts) {
    if (
      revert.optimistic === undefined &&
      revert.previous !== undefined &&
      !currentIds.has(revert.reportId)
    ) {
      result.push(revert.previous);
    }
  }
  return result;
}

export async function readBriefingDismissals(
  userId: string,
  authEpoch: number
): Promise<BriefingDismissal[]> {
  if (!isCurrentAuthEpoch(authEpoch) || isSignOutActive()) {
    return [];
  }
  const scope = readCacheScope(userId);
  const stored = await encryptedKv.getItem(scope, BRIEFING_DISMISSALS_KEY);
  if (!isCurrentAuthEpoch(authEpoch) || isSignOutActive()) {
    return [];
  }
  if (stored === null) {
    return [];
  }
  const parsed = storedDismissalsSchema.safeParse(stored);
  if (!parsed.success) {
    await encryptedKv.removeItem(scope, BRIEFING_DISMISSALS_KEY);
    return [];
  }
  return parsed.data.filter(item => parseTimestamp(item.expiresAt).getTime() > Date.now());
}
