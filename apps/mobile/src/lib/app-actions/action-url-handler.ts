// The action URLs ride the deep-link pipeline the app already runs.
//
// `parseAppActionUrl` (the s1 contract) recognises `kiloapp:///actions/<slug>?…`
// and the scheme-less path expo-router hands `redirectSystemPath`. A session and
// a review resolve to an href and are stashed exactly as a universal link is
// (`src/lib/deep-link-handler.ts`); `StartAgent` and `OpenNeedsInput` cannot be
// answered from a URL alone, so they park for the tabs layout, which owns both
// the router and the live session list. A review link the provider resolvers
// cannot turn into a destination parks too: nothing opens, and the tabs layout
// reports the contract's refusal instead of the app arriving unexplained.

import { opensDestination } from '@/lib/deep-link-destination';
import { setPendingDeepLink, shouldStashPendingDeepLink } from '@/lib/deep-link-launch';

import { appActionHref, parseAppActionUrl } from './app-action-contract';
import { setPendingAppAction } from './pending-app-action';

/**
 * Take an action URL (or its scheme-less path) in and return whether it was one.
 *
 * `false` means the path is not an action URL and the caller keeps going — the
 * universal-link mapper resolves nothing for these paths and must own the rest.
 * `true` means it belongs to this contract, including a link the provider
 * resolvers cannot turn into a destination (parked for the tabs consumer, which
 * reports the refusal) and a session destination the route cannot open (nothing
 * opens, and the current screen keeps its state): the path still must not be
 * mapped as a web route.
 *
 * The stash mirrors the universal-link path in `deep-link-handler.ts`, with the
 * same cold-start guard: the synchronous launch capture may already have stashed
 * this launch URL, and a second stash would surface as a duplicate navigation.
 * It always passes `{ sessionBound: true }` because an action URL names a
 * destination inside the signed-in shell, whereas `deep-link-handler.ts` passes
 * that flag only for system-search family links. No `DeepLinkSource` is added,
 * so the persisted record schema is untouched.
 */
export function handleAppActionPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): boolean {
  const request = parseAppActionUrl(path);
  if (request === null) {
    return false;
  }
  if (request.action === 'StartAgent' || request.action === 'OpenNeedsInput') {
    // StartAgent has to run, and OpenNeedsInput answers from the live session
    // list: neither is a destination a URL can name. Park for the consumer.
    setPendingAppAction(request);
    return true;
  }
  const resolved = appActionHref(request);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- boundary: an `Href` union enters a store that holds strings
  if (typeof resolved !== 'string') {
    // In practice only a review link the provider resolvers do not recognize
    // reaches here: the contract's builders return string paths. It still
    // belongs to the contract, so park it for the tabs consumer — dropping it
    // silently would bring the app to the front with nothing opened and
    // nothing reported.
    setPendingAppAction(request);
    return true;
  }
  if (!opensDestination(resolved)) {
    // A session destination the route cannot address is not a destination: the
    // same rule `deep-link-handler.ts` applies, so a hand-built action URL
    // cannot replace the current screen with a screen that cannot exist. An
    // addressable id that does not resolve still opens; the route shows its
    // not-found state for it.
    return true;
  }
  if (shouldStashPendingDeepLink(resolved, initial)) {
    setPendingDeepLink(resolved, 'universal-link', { sessionBound: true });
  }
  return true;
}
