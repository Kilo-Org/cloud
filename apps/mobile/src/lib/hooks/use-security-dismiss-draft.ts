import * as Sentry from '@sentry/react-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { i18n } from '@/i18n';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import {
  clearDraft,
  draftScope,
  loadDraft,
  saveDraft,
  securityDismissDraftKey,
} from '@/lib/persist/drafts';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';
import { isSecurityTrialRefusalCopyKey } from '@/lib/security-agent-ledger';
import { reportableError } from '@/lib/telemetry/reportable-error';
import { trialRefusalCopyKey } from '@/lib/trial-refusal-copy';

/**
 * Durable dismiss-intent draft for one finding (P1-B-19b). The draft records
 * the user's chosen reason and comment, plus the last pre-accept failure
 * (`lastError`) and its retry class (`retryable`). A null `lastError` means the
 * intent is still in flight or just submitted; a non-null value means the
 * mutation failed before the server accepted a command id, so no command
 * observer will ever reconcile it — the retry card must.
 *
 * `lastErrorKey` names the catalog key the failure sentence was translated
 * from (null for a message the mapper does not recognise). It is the failure's
 * identity, not its copy: the retry card re-translates the key at render, so a
 * failure that survives an app-language change reads the reader's language
 * instead of the language that recorded it. The one role-dependent sentence,
 * the organization trial refusal, is also re-read for the role of the reader
 * rendering the draft — see `securityDismissFailureCopy`.
 */
const SecurityDismissDraftSchema = z.object({
  reason: z.string(),
  comment: z.string(),
  lastError: z.string().nullable(),
  retryable: z.boolean().nullable(),
  lastErrorKey: z.string().nullable().default(null),
});

export type SecurityDismissDraft = z.infer<typeof SecurityDismissDraftSchema>;

/**
 * Runtime shape guard for a persisted dismiss draft, passed to `loadDraft`.
 * Pure: a draft recorded before `lastErrorKey` existed has no field to narrow,
 * so consumers default a missing key to null where they read it.
 */
export function isSecurityDismissDraft(value: unknown): value is SecurityDismissDraft {
  return SecurityDismissDraftSchema.safeParse(value).success;
}

type SecurityDismissDraftController = {
  /** The loaded draft, or null when absent or not yet hydrated. */
  draft: SecurityDismissDraft | null;
  /** True once the stored draft has been read (or skipped without a user). */
  hydrated: boolean;
  /** Writes the draft (debounced) and updates the in-memory copy. */
  persist: (draft: SecurityDismissDraft) => void;
  /** Writes the draft (debounced) without re-rendering once hydrated. */
  save: (draft: SecurityDismissDraft) => void;
  /** Removes the stored draft and clears the in-memory copy. */
  clear: () => void;
  /** Re-reads the stored draft, so a parent that stays mounted refreshes. */
  refresh: () => void;
};

/**
 * Loads, writes, and clears the dismiss draft for one finding. Hydration reads
 * the stored draft once on mount; a later account or finding change remounts
 * the load, and `refresh` re-reads in place for a parent that stays mounted
 * while the dismiss sheet is open. Persistence is skipped until the user id is
 * known, and the debounced write is flushed on unmount and app background.
 */
export function useSecurityDismissDraft(
  scope: string,
  findingId: string
): SecurityDismissDraftController {
  const { userId, isLoading } = useCurrentUserId();
  const entityKey = securityDismissDraftKey(scope, findingId);
  const targetKey = `${userId ?? ''}\u0000${entityKey}`;
  const [state, setState] = useState<{
    targetKey: string;
    draft: SecurityDismissDraft | null;
    hydrated: boolean;
  }>({ targetKey, draft: null, hydrated: false });
  const generationRef = useRef(0);

  // Flush the debounced write on unmount and app background, so a kill inside
  // the 500 ms window does not drop the last edit.
  useDraftFlushOnBackground(userId, entityKey, true);

  const refresh = useCallback(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (!userId) {
      // No account: nothing to read, so the form is usable empty once the
      // identity read has settled.
      setState({ targetKey, draft: null, hydrated: !isLoading });
      return;
    }
    void (async () => {
      const restored = await loadDraft(userId, entityKey, isSecurityDismissDraft);
      if (generationRef.current !== generation) {
        return;
      }
      setState({ targetKey, draft: restored, hydrated: true });
    })();
  }, [userId, entityKey, isLoading, targetKey]);

  useEffect(() => {
    refresh();
    return () => {
      generationRef.current += 1;
    };
  }, [refresh]);

  const persist = (next: SecurityDismissDraft) => {
    // A local edit supersedes any read still in flight for this target.
    generationRef.current += 1;
    setState({ targetKey, draft: next, hydrated: true });
    if (userId) {
      saveDraft(userId, entityKey, next);
    }
  };

  const save = (next: SecurityDismissDraft) => {
    // A local edit supersedes any read still in flight for this target.
    generationRef.current += 1;
    // No rendered value depends on the in-memory copy once this target has
    // hydrated, so skip setState to avoid re-rendering the sheet per keystroke.
    // Before hydration settles, mark the target hydrated so the form cannot stall.
    if (state.targetKey !== targetKey || !state.hydrated) {
      setState({ targetKey, draft: next, hydrated: true });
    }
    if (userId) {
      saveDraft(userId, entityKey, next);
    }
  };

  const clear = () => {
    // A local clear supersedes any read still in flight for this target.
    generationRef.current += 1;
    setState({ targetKey, draft: null, hydrated: true });
    if (userId) {
      void clearDraft(userId, entityKey);
    }
  };

  // A target change hides the previous target's state synchronously on render
  // without mutating refs during render; the effect then reads the new target.
  const isCurrentTarget = state.targetKey === targetKey;
  return {
    draft: isCurrentTarget ? state.draft : null,
    hydrated: isCurrentTarget ? state.hydrated : false,
    persist,
    save,
    clear,
    refresh,
  };
}

const SECURITY_DISMISS_KEY_PREFIX = 'security-dismiss:';

/** One failed dismissal in a scope, narrowed to the card's needs. */
export type SecurityDismissFailure = {
  findingId: string;
  lastError: string;
  /** The catalog key the stored sentence was translated from, if known. */
  lastErrorKey: string | null;
  retryable: boolean | null;
};

/**
 * The failure copy a stored draft renders. The draft keeps the catalog key its
 * sentence was translated from; that key names *which* refusal the failure was,
 * never which reader it was recorded for — the trial refusal stores one key
 * whichever phrasing the reader of the day saw. So the trial sentence is
 * re-translated here for the reader rendering the draft, and `canManageBilling`
 * is the caller's own role answer, the same value that decides whether the
 * step is offered under this sentence. Both therefore always describe one
 * reader, even when the role changed since the draft was written.
 *
 * Every other key re-translates through itself, so a failure that survives an
 * app-language change reads the reader's language. A draft recorded before the
 * key existed keeps its stored sentence verbatim.
 */
export function securityDismissFailureCopy(
  draft: {
    lastError: string | null;
    lastErrorKey: string | null | undefined;
  },
  canManageBilling: boolean
): string {
  // A draft recorded before the key existed reads back without the field.
  const key = draft.lastErrorKey ?? null;
  if (key === null) {
    return draft.lastError ?? '';
  }
  if (isSecurityTrialRefusalCopyKey(key)) {
    return i18n.t(trialRefusalCopyKey(canManageBilling));
  }
  return i18n.t(key);
}

/**
 * Lists every dismiss draft in one scope whose `lastError` is non-null (a
 * pre-accept failure that no command observer will reconcile). Used by the
 * dashboard to render one retry card per failed dismissal.
 */
export async function listSecurityDismissFailures(
  userId: string,
  scope: string
): Promise<SecurityDismissFailure[]> {
  const prefix = `${SECURITY_DISMISS_KEY_PREFIX}${scope}:`;
  const entries = await encryptedKv.listEntries(draftScope(userId));
  const inScope = entries.filter(entry => entry.k.startsWith(prefix));
  const loaded = await Promise.all(
    inScope.map(async entry => {
      const findingId = entry.k.slice(prefix.length);
      const draft = await loadDraft(userId, entry.k, isSecurityDismissDraft);
      return { findingId, draft };
    })
  );
  const failures: SecurityDismissFailure[] = [];
  for (const { findingId, draft } of loaded) {
    if (draft !== null && draft.lastError !== null) {
      failures.push({
        findingId,
        lastError: draft.lastError,
        // A draft recorded before the key existed reads back without it.
        lastErrorKey: draft.lastErrorKey ?? null,
        retryable: draft.retryable,
      });
    }
  }
  return failures;
}

/**
 * Reads the scope's failed dismiss drafts once on mount and exposes a `clear`
 * that removes one finding's draft and a `refresh` that re-reads in place for
 * a parent that stays mounted while the dismiss sheet is open. Returns an
 * empty list until the read settles, so the dashboard never flashes a card
 * before the store answers.
 */
export function useSecurityDismissFailures(scope: string) {
  const { userId } = useCurrentUserId();
  const targetKey = `${userId ?? ''}\u0000${scope}`;
  const [state, setState] = useState<{
    targetKey: string;
    failures: SecurityDismissFailure[];
  }>({ targetKey, failures: [] });
  const generationRef = useRef(0);

  const refresh = useCallback(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (!userId) {
      setState({ targetKey, failures: [] });
      return;
    }
    void (async () => {
      try {
        const found = await listSecurityDismissFailures(userId, scope);
        if (generationRef.current !== generation) {
          return;
        }
        setState({ targetKey, failures: found });
      } catch (error) {
        Sentry.captureException(reportableError(error), {
          level: 'warning',
          tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
        });
      }
    })();
  }, [userId, scope, targetKey]);

  useEffect(() => {
    refresh();
    return () => {
      generationRef.current += 1;
    };
  }, [refresh]);

  const clear = (findingId: string) => {
    generationRef.current += 1;
    setState(previous => ({
      targetKey,
      failures: (previous.targetKey === targetKey ? previous.failures : []).filter(
        failure => failure.findingId !== findingId
      ),
    }));
    if (userId) {
      void clearDraft(userId, securityDismissDraftKey(scope, findingId));
    }
  };

  // Never flash the previous account's or scope's failure cards while the new
  // list read is in flight; derived on render so no ref is mutated in render.
  const isCurrentTarget = state.targetKey === targetKey;
  return { failures: isCurrentTarget ? state.failures : [], clear, refresh };
}
