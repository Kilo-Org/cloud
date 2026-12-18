import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { useNavigationContainerRef, useRouter } from 'expo-router';

import { type AgentAttachmentCandidate } from '@/lib/agent-attachments/use-agent-attachment-upload';
import { useRootNavigationReady } from '@/lib/navigation-ready';
import { clearSharePayload, restoreSharePayload, takeSharePayload } from '@/lib/share-payload';
import { applyVoiceDraftToInput } from '@/lib/voice-input/voice-input-draft';

type SharePrefillTextInput = {
  setNativeProps(props: { text: string }): void;
};

type ApplySharePrefillOptions = {
  shareId: string | undefined;
  input: SharePrefillTextInput | null;
  maxLength: number;
  onChangeText: (text: string) => void;
  addCandidates: (candidates: AgentAttachmentCandidate[]) => Promise<void>;
  clearShareIdParam: () => void;
  /**
   * Called after a payload was fully delivered (text applied, files queued)
   * and before the route params are cleared. Optional for callers that only
   * need text and file prefill.
   */
  onDelivered?: () => void;
  /**
   * Apply the payload's text. A retry after a failed file delivery passes
   * `false`: the text already landed on the first attempt, and the person may
   * have typed over it since.
   */
  applyText?: boolean;
  /**
   * Whether this delivery still owns the composer. A composer that moved to a
   * newer share makes the older delivery stale: it stops before touching the
   * text, before attaching, and never clears the param, which now names the
   * newer share.
   */
  isCurrent?: () => boolean;
};

/**
 * Delivers a share payload into a composer once. Ordered: take → text → files →
 * signal delivery → clear route params. Text is applied before awaiting files so
 * a file failure cannot cost the user their text. On `addCandidates` throw the
 * payload goes back to the store under the same id and the route params stay, so
 * the composer can offer a retry that delivers the same files instead of an
 * empty composer. A payload whose staging account is no longer signed in is not
 * put back: it leaves with its account session. Returns whether the payload was
 * delivered.
 */
export async function applySharePrefill(options: ApplySharePrefillOptions): Promise<boolean> {
  const shareId = options.shareId;
  if (shareId === undefined || shareId === '') {
    return true;
  }

  const isCurrent = (): boolean => options.isCurrent?.() !== false;

  const taken = takeSharePayload(shareId);
  if (taken === null) {
    if (isCurrent()) {
      options.clearShareIdParam();
    }
    return true;
  }
  const payload = taken.payload;

  // A composer that already moved to a newer share delivers nothing for this
  // one; the payload goes back so it is not lost to the take.
  if (!isCurrent()) {
    restoreSharePayload(shareId, payload, taken.stagedUserId);
    return false;
  }

  // Text first and unconditionally (when non-empty) so file failures keep it.
  // A retry after a file failure skips it: the text landed on the first attempt
  // and the person may have edited it since.
  if (payload.text !== '' && options.applyText !== false) {
    applyVoiceDraftToInput({
      input: options.input,
      draft: payload.text,
      maxLength: options.maxLength,
      onChangeText: options.onChangeText,
    });
  }

  if (payload.files.length > 0) {
    if (!isCurrent()) {
      restoreSharePayload(shareId, payload, taken.stagedUserId);
      return false;
    }
    try {
      await options.addCandidates(payload.files);
    } catch {
      // Keep the text that already landed, but put the files back under the same
      // id and leave the param: the composer's own retry delivers this payload
      // again instead of leaving the person with an empty composer and no photo.
      // Neither the delivery signal nor the param clear runs, because nothing
      // was delivered. The stamp travels with the restore, so the payload goes
      // back only for the account that staged it.
      restoreSharePayload(shareId, payload, taken.stagedUserId);
      return false;
    }
  }

  // The files landed, but the composer moved on while they were being
  // attached: the delivery signal and the param belong to the newer share.
  if (!isCurrent()) {
    return true;
  }

  // Signal delivery before clearing the route param so the destination
  // composer arms its auto-send while autoSend is still on the URL.
  options.onDelivered?.();

  // Clear the route params once navigation is ready; a skipped clear is
  // deferred by the hook so a later share cannot inherit a stale autoSend.
  options.clearShareIdParam();
  return true;
}

type UseSharePrefillOptions = {
  shareId?: string;
  inputRef: RefObject<SharePrefillTextInput | null>;
  maxLength: number;
  onChangeText: (text: string) => void;
  addCandidates: (candidates: AgentAttachmentCandidate[]) => Promise<void>;
  onDelivered?: () => void;
  /**
   * Whether the route's rendered `autoSend` param is set. Used to hold a newer
   * share's delivery until a stale `autoSend` from an older share has left the
   * rendered params, so its `onDelivered` cannot arm auto-send.
   */
  autoSend?: boolean;
};

/**
 * What a composer does with a staged payload it could not attach: show the
 * failure with a retry that re-delivers the same files, and a discard that
 * clears the staged payload so no unreachable entry outlives the screen.
 */
export type SharePrefillControl = {
  failed: boolean;
  retry: () => void;
  dismiss: () => void;
};

/**
 * Effect keyed on `shareId`. On a new non-empty id, takes the payload and
 * prefills the composer. Call sites own the input ref, change handler, and
 * attachment upload path.
 *
 * A rejected file delivery leaves the payload staged under the same id and
 * reports `failed`, so the composer's own Retry re-delivers it instead of
 * leaving the files held with no control that re-attaches them. The retry
 * skips the text: it landed on the first attempt.
 */
export function useSharePrefill({
  shareId,
  inputRef,
  maxLength,
  onChangeText,
  addCandidates,
  onDelivered,
  autoSend,
}: UseSharePrefillOptions): SharePrefillControl {
  const router = useRouter();
  const navigationRef = useNavigationContainerRef();
  const navigationReady = useRootNavigationReady();
  // The root container may not be ready yet on mount or may have detached
  // during an async delivery, and `setParams` asserts readiness. A skipped
  // clear is deferred until readiness returns: leaving `autoSend` on the URL
  // would arm auto-send for a later share delivered to this same route.
  const pendingClearRef = useRef<{
    shareId: string | undefined;
    clearShareId: boolean;
  } | null>(null);
  const autoSendRef = useRef(autoSend === true);
  autoSendRef.current = autoSend === true;
  // Set when a newer share takes over while the older share's deferred clear
  // still has to strip the rendered route's stale autoSend. The newer share's
  // delivery waits until the composer renders with autoSend gone, so its
  // synchronous text-only onDelivered cannot arm auto-send for this share.
  const waitingForAutoSendClearRef = useRef(false);
  const deferredDeliveryRef = useRef<string | null>(null);
  const [deliveryEpoch, setDeliveryEpoch] = useState(0);
  const applyRouteClear = useCallback(
    (clearShareId: boolean): void => {
      router.setParams(
        clearShareId ? { shareId: undefined, autoSend: undefined } : { autoSend: undefined }
      );
    },
    [router]
  );
  const clearShareParams = useCallback((): void => {
    if (!navigationRef.isReady()) {
      pendingClearRef.current = { shareId, clearShareId: true };
      return;
    }
    pendingClearRef.current = null;
    applyRouteClear(true);
  }, [applyRouteClear, navigationRef, shareId]);
  useEffect(() => {
    const pending = pendingClearRef.current;
    if (pending === null) {
      return;
    }
    // A newer share owns shareId now, but the older share's autoSend can still
    // be on the route and would arm auto-send for the newer share. Carry only
    // that clear forward; an absent share id owns nothing, so the full clear
    // still runs.
    if (
      pending.clearShareId &&
      shareId !== undefined &&
      shareId !== '' &&
      pending.shareId !== shareId
    ) {
      pendingClearRef.current = { shareId: undefined, clearShareId: false };
      if (autoSendRef.current) {
        waitingForAutoSendClearRef.current = true;
      }
    }
    if (!navigationReady || !navigationRef.isReady()) {
      return;
    }
    const toApply = pendingClearRef.current;
    if (toApply === null) {
      return;
    }
    pendingClearRef.current = null;
    applyRouteClear(toApply.clearShareId);
  }, [applyRouteClear, navigationReady, navigationRef, shareId]);
  // The share whose delivery failed. Keyed on the id so a later share never
  // inherits the row, and a retry of this one still shows it after the state
  // that re-runs the effect moves.
  const [failedShareId, setFailedShareId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const onChangeTextRef = useRef(onChangeText);
  onChangeTextRef.current = onChangeText;
  const addCandidatesRef = useRef(addCandidates);
  addCandidatesRef.current = addCandidates;
  const maxLengthRef = useRef(maxLength);
  maxLengthRef.current = maxLength;
  const onDeliveredRef = useRef(onDelivered);
  onDeliveredRef.current = onDelivered;
  // The share whose text already landed. A later share has its own id, so it
  // still gets its text; a retry of the same share does not re-apply it.
  const textAppliedForRef = useRef<string | null>(null);
  // Token of the live delivery. A run invalidates the previous one, so a
  // superseded attempt can neither publish state nor count as the text's
  // landing, and one that settles after unmount publishes nothing.
  const runRef = useRef(0);

  useEffect(() => {
    if (shareId === undefined || shareId === '') {
      deferredDeliveryRef.current = null;
      return undefined;
    }
    if (waitingForAutoSendClearRef.current && autoSendRef.current) {
      deferredDeliveryRef.current = shareId;
      return undefined;
    }
    deferredDeliveryRef.current = null;

    runRef.current += 1;
    const run = runRef.current;
    const applyText = textAppliedForRef.current !== shareId;
    void (async () => {
      const delivered = await applySharePrefill({
        shareId,
        input: inputRef.current,
        maxLength: maxLengthRef.current,
        onChangeText: text => {
          onChangeTextRef.current(text);
        },
        addCandidates: async candidates => {
          await addCandidatesRef.current(candidates);
        },
        clearShareIdParam: clearShareParams,
        onDelivered: onDeliveredRef.current,
        applyText,
        isCurrent: () => run === runRef.current,
      });
      if (run !== runRef.current) {
        return;
      }
      if (applyText) {
        textAppliedForRef.current = shareId;
      }
      setFailedShareId(delivered ? null : shareId);
    })();
    return () => {
      if (runRef.current === run) {
        runRef.current += 1;
      }
    };
  }, [shareId, inputRef, clearShareParams, attempt, deliveryEpoch]);
  useEffect(() => {
    if (!waitingForAutoSendClearRef.current || autoSend === true) {
      return;
    }
    waitingForAutoSendClearRef.current = false;
    if (deferredDeliveryRef.current !== null) {
      deferredDeliveryRef.current = null;
      setDeliveryEpoch(previous => previous + 1);
    }
  }, [autoSend]);

  const failed = failedShareId !== null && failedShareId === shareId;

  const retry = useCallback((): void => {
    setFailedShareId(null);
    setAttempt(previous => previous + 1);
  }, []);

  const dismiss = useCallback((): void => {
    if (shareId !== undefined && shareId !== '') {
      clearSharePayload(shareId);
    }
    setFailedShareId(null);
    clearShareParams();
  }, [clearShareParams, shareId]);

  return { failed, retry, dismiss };
}
