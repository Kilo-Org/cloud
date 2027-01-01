/**
 * Whether the new-session form's repository region has reached its final height.
 *
 * The provider cards under the repository picker are the reason this signal
 * exists. A card's height is data-dependent: nothing while a provider loads, an
 * expanded connect prompt for a provider that is not connected, a compact row
 * once a repository is selected. The form paints the rows below the section
 * (`Changes`, `Environment`, the advanced configuration) on this one signal, so
 * the cards and those rows enter in a single render: a card that arrived after
 * them pushed every one of them down once, which the explorer recorded as a late
 * layout jump after the screen had settled.
 *
 * Kept in its own module rather than beside the section's other rules because it
 * is read by the screen body (which owns the queries and the draft) and by the
 * form, not only by the section.
 */
export function isRepositoryRegionSettled(input: {
  /**
   * Every provider query finished its first load, or outlived the settle bound
   * (`PROVIDER_QUERY_SETTLE_BOUND_MS`) while still loading, so a list that may
   * never land no longer withholds the form's rows. `isLoading` is false for a
   * paused or disabled query, so an offline screen still settles.
   */
  providerQueriesResolved: boolean;
  /** The persisted connect-card collapse list has been read, so no card resizes on load. */
  connectCtasLoaded: boolean;
  /** The durable repository draft for this account and scope has loaded. */
  draftSettled: boolean;
  /**
   * The route prefill can still replace the selection with a repository, which
   * would turn an expanded connect card into the compact row. A seed only
   * arrives while a provider query is still in flight, so this is false once
   * the queries resolve even when the lists came back empty or failed. A
   * prefill that names no repository never seeds one, so a form with no request
   * is already final.
   */
  seedPending: boolean;
  /** A stored selection its provider's list no longer contains, still to be dropped. */
  storedSelectionGone: boolean;
  /**
   * This render pass is applying a stored-draft or route-prefill selection. The
   * caller still sees the pre-seed selection (and its hint read as ready), so
   * the region must stay unsettled until the seeded selection is committed and
   * its own hint read resolves.
   */
  seedApplying: boolean;
  /**
   * The GitHub identity hint's own authorization read resolved (or can never
   * paint). The hint sits above the rows gated on this signal, so withholding
   * it until it settles keeps a cold-cache card from shifting them later.
   */
  githubIdentityHintReady: boolean;
}): boolean {
  return (
    input.providerQueriesResolved &&
    input.connectCtasLoaded &&
    input.draftSettled &&
    !input.seedPending &&
    !input.seedApplying &&
    !input.storedSelectionGone &&
    input.githubIdentityHintReady
  );
}
