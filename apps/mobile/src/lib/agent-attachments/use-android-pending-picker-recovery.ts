import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import { normalizeImageAsset } from '@/components/agents/attachment-picker';
import {
  type AttachmentSurface,
  clearPickerLaunchContext,
  PICKER_LAUNCH_CONTEXT_TTL_MS,
  type PickerLaunchContext,
  readPickerLaunchContext,
} from '@/lib/agent-attachments/picker-launch-context';
import {
  consumeAndroidPendingPickerResult,
  discardAndroidPendingPickerResult,
} from '@/lib/agent-attachments/pending-picker-result';
import { type AgentAttachmentCandidate } from '@/lib/agent-attachments/use-agent-attachment-upload';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

type UseAndroidPendingPickerRecoveryOptions = {
  surface: AttachmentSurface;
  sessionId: string | null;
  organizationId: string | null;
  addCandidates: (candidates: AgentAttachmentCandidate[]) => Promise<void>;
};

type RecoveryScope = {
  userId: string | undefined;
  surface: AttachmentSurface;
  sessionId: string | null;
  organizationId: string | null | undefined;
};

type RecoverySubscriber = {
  scope: RecoveryScope;
  addCandidates: (candidates: AgentAttachmentCandidate[]) => Promise<void>;
  active: boolean;
};

const recoverySubscribers = new Set<RecoverySubscriber>();
let appStateSubscription: { remove: () => void } | undefined = undefined;
let activeRecovery: Promise<void> | undefined = undefined;
let recoveryQueued = false;

// Read through a helper so TypeScript does not narrow the module flag to the
// literal `false` it was reset to before the awaited sweep could queue another.
function isRecoveryQueued(): boolean {
  return recoveryQueued;
}

function matchesScope(scope: RecoveryScope, context: PickerLaunchContext, now: number): boolean {
  return (
    scope.userId !== undefined &&
    now - context.launchedAt <= PICKER_LAUNCH_CONTEXT_TTL_MS &&
    context.userId === scope.userId &&
    context.surface === scope.surface &&
    context.sessionId === scope.sessionId &&
    (context.organizationId ?? null) === scope.organizationId
  );
}

async function recoverPendingPickerResult(): Promise<boolean> {
  const context = await readPickerLaunchContext();
  if (!context) {
    // Absent or an unreadable SecureStore record; do not treat this as a
    // serviced sweep or a queued request that arrived during the read is lost.
    // With no new request, the loop exits on the next check.
    return false;
  }
  const subscribers = [...recoverySubscribers].filter(subscriber => subscriber.active);
  if (subscribers.length === 0) {
    return false;
  }
  // The user id can still be empty right after an Activity recreation. Do NOT
  // consume or clear: wait for it to arrive. The hook's effect re-runs when
  // `userId` becomes available.
  if (!subscribers.some(subscriber => subscriber.scope.userId !== undefined)) {
    return false;
  }
  const now = Date.now();
  const expired = now - context.launchedAt > PICKER_LAUNCH_CONTEXT_TTL_MS;
  if (expired) {
    // A truly stale result no composer should attach: discard the pending
    // result and clear the context so a later launch cannot receive it.
    await discardAndroidPendingPickerResult();
    await clearPickerLaunchContext(context);
    return true;
  }
  const matching = subscribers.find(subscriber => matchesScope(subscriber.scope, context, now));
  if (!matching) {
    // Non-expired mismatch (wrong account/surface/session/organization):
    // another mounted composer may still match this context. Leave both the
    // context and the native result for that composer.
    return false;
  }
  const assets = await consumeAndroidPendingPickerResult();
  // The scope, age, or subscription can change while the native result is
  // being read. Re-resolve the active matching subscriber after the await so a
  // composer that mounted during the consume still receives the result, and
  // fence the clear to the context that was actually recovered.
  const deliverNow = Date.now();
  const matchingAfter = [...recoverySubscribers].find(
    subscriber => subscriber.active && matchesScope(subscriber.scope, context, deliverNow)
  );
  // Attach before clearing: the result is already consumed and cannot be read
  // again, so a failed clear must not skip the assets the person picked. A
  // clear that still fails leaves the context for the next app-active edge,
  // which consumes nothing and retries the clear.
  if (assets.length > 0 && matchingAfter) {
    await matchingAfter.addCandidates(assets.map(asset => normalizeImageAsset(asset)));
  }
  await clearPickerLaunchContext(context);
  return true;
}

async function runRecovery(): Promise<void> {
  try {
    do {
      recoveryQueued = false;
      try {
        // A sweep that serviced the pending context clears any requests that
        // arrived while it was in flight; a sweep that left the context for a
        // newly mounted matching composer leaves them queued.
        // eslint-disable-next-line no-await-in-loop -- follow-up sweeps must run sequentially after the previous one settles
        if (await recoverPendingPickerResult()) {
          recoveryQueued = false;
        }
      } catch (error) {
        // Best effort and self-contained: the call sites fire this off with
        // `void`, so a rejection must not escape as an unhandled one. A failed
        // clear leaves the stored context in place, so the next app-active edge
        // retries it.
        captureTelemetry({
          error,
          level: 'warning',
          tags: { 'error.subsystem': 'agent_attachments', 'error.operation': 'picker_recovery' },
          fingerprint: ['android-picker-recovery-failure'],
        });
      }
    } while (isRecoveryQueued());
  } finally {
    activeRecovery = undefined;
  }
}

function requestPickerRecovery(): Promise<void> {
  if (activeRecovery) {
    // A composer mounted or its scope changed while a sweep was in flight;
    // run one more sweep after the current one settles instead of coalescing.
    recoveryQueued = true;
    return activeRecovery;
  }
  // runRecovery starts synchronously and only assigns `activeRecovery` after
  // its first await, so establish the shared promise before yielding.
  const recovery = runRecovery();
  activeRecovery = recovery;
  return recovery;
}

function subscribeRecovery(subscriber: RecoverySubscriber): void {
  subscriber.active = true;
  recoverySubscribers.add(subscriber);
  appStateSubscription ??= AppState.addEventListener('change', nextState => {
    if (nextState === 'active') {
      void requestPickerRecovery();
    }
  });
}

function unsubscribeRecovery(subscriber: RecoverySubscriber): void {
  subscriber.active = false;
  recoverySubscribers.delete(subscriber);
  if (recoverySubscribers.size === 0 && appStateSubscription) {
    appStateSubscription.remove();
    appStateSubscription = undefined;
  }
}

/** Test-only: drop any leaked subscribers and the shared AppState listener. */
export function _resetAndroidPendingPickerRecoveryForTests(): void {
  for (const subscriber of recoverySubscribers) {
    subscriber.active = false;
  }
  recoverySubscribers.clear();
  appStateSubscription?.remove();
  appStateSubscription = undefined;
  activeRecovery = undefined;
  recoveryQueued = false;
}

/**
 * Recover a pending Android image-picker result after an Activity recreation.
 * Runs on mount, on relevant scope changes, and on `AppState` `'active'`.
 * Accepts the result only when the stored launch context matches the current
 * account, surface, session, and organization, and is younger than 10 minutes.
 * A matching context is consumed and cleared once. An expired context is
 * discarded and cleared (no composer should attach it). A non-expired mismatch
 * (wrong account/surface/session/organization) is left untouched so the
 * matching composer — multiple composers stay mounted — can still read it.
 *
 * All mounted hooks share one AppState listener and one in-flight recovery
 * sweep, so concurrent composers cannot consume the same pending result twice.
 *
 * Best effort: a failed consume, candidate add, or clear is reported once and
 * swallowed, and a failed clear leaves the stored context for the next
 * app-active edge to retry. Both call sites fire this off without awaiting it.
 */
export function useAndroidPendingPickerRecovery(
  options: UseAndroidPendingPickerRecoveryOptions
): void {
  const { surface, sessionId, organizationId, addCandidates } = options;
  const { userId } = useCurrentUserId();

  const subscriberRef = useRef<RecoverySubscriber | null>(null);
  subscriberRef.current ??= {
    scope: { userId, surface, sessionId, organizationId },
    addCandidates,
    active: false,
  };
  const subscriber = subscriberRef.current;
  subscriber.scope = { userId, surface, sessionId, organizationId };
  subscriber.addCandidates = addCandidates;

  useEffect(() => {
    subscribeRecovery(subscriber);
    return () => {
      unsubscribeRecovery(subscriber);
    };
  }, [subscriber]);

  useEffect(() => {
    void requestPickerRecovery();
  }, [subscriber, userId, organizationId, surface, sessionId]);
}
