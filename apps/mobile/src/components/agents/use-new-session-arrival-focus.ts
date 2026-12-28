import { useEffect, useState } from 'react';

import { type NewSessionPrefill } from '@/components/agents/new-session-prefill';
import {
  latchNewSessionArrivalFocus,
  shouldAutoFocusNewSessionPrompt,
} from '@/components/agents/new-session-prompt-focus';

export type NewSessionArrivalFocusInput = {
  /** The entry arrived from a share, which prefills the composer itself. */
  sharePrefilled: boolean;
  /** The repository key the form currently holds. */
  selectedRepo: string;
  /** Whether that selection came from the stored draft or the route prefill. */
  isSeededRepoSelection: boolean;
  /** Every provider list has settled without error (the prefill's own gate). */
  reposSettled: boolean;
  /** The repositories the picker offers, as loaded. */
  repositories: readonly { platform: string; fullName: string }[];
  /** The repository prefill the entry carries, if any. */
  prefill: NewSessionPrefill;
  /** Whether the durable repository draft finished loading. */
  storedDraftSettled: boolean;
  /** The repository region's bounded settle signal. */
  providerQueriesResolved: boolean;
  /** Whether the stored draft's repository is being seeded in this render. */
  storedRepoSeedPending: boolean;
  /** Whether the route prefill can still replace the selection. */
  routeRepoSeedPending: boolean;
  /** Whether the selection belongs to a repository the settled lists do not contain. */
  storedSelectionGone: boolean;
};

/**
 * The host's arrival-focus decision for the new-session prompt.
 *
 * The decision follows `shouldAutoFocusNewSessionPrompt`, counting only a
 * seeded selection so a repository picked in the picker is not arrival state.
 * It latches once the mount inputs settle, so a delayed arrival grant from the
 * stored draft or repository lists still takes focus once, while a later
 * picker choice cannot turn a declined decision into a focus request. While
 * the mount inputs are still settling it reports false, so an unconcluded
 * arrival state never grants focus early.
 *
 * The latch is committed in an effect, never during render, so a discarded
 * render pass cannot pin a decision the committed render would change.
 */
export function useNewSessionArrivalFocus(input: NewSessionArrivalFocusInput): boolean {
  // A repository the user picked is not arrival state, and it also stops a
  // route prefill from seeding the form, so it must not fall through to the
  // prefill grant either.
  const userPickedRepository = input.selectedRepo !== '' && !input.isSeededRepoSelection;
  const recommendedFocus =
    !userPickedRepository &&
    shouldAutoFocusNewSessionPrompt({
      sharePrefilled: input.sharePrefilled,
      hasSelectedRepository:
        !input.storedSelectionGone && input.selectedRepo !== '' && input.isSeededRepoSelection,
      reposSettled: input.reposSettled,
      repositories: input.repositories,
      prefill: input.prefill,
    });
  const mountInputsSettled =
    input.storedDraftSettled &&
    input.providerQueriesResolved &&
    !input.storedRepoSeedPending &&
    !input.routeRepoSeedPending &&
    !input.storedSelectionGone;
  const [latchedFocus, setLatchedFocus] = useState<boolean | null>(null);
  const decision = latchNewSessionArrivalFocus({
    latched: latchedFocus,
    settled: mountInputsSettled,
    shouldFocus: recommendedFocus,
  });
  useEffect(() => {
    if (latchedFocus === null && decision !== null) {
      setLatchedFocus(decision);
    }
  }, [latchedFocus, decision]);
  return decision ?? false;
}
