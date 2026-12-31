import {
  GLANCEABLE_SNAPSHOT_EXPIRY_MS,
  GLANCEABLE_SNAPSHOT_SCHEMA_VERSION,
  type GlanceableAgentsSnapshot,
  isTerminalGlanceableStatus,
  NO_GLANCEABLE_WORK,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { emptyHomeWidgetDetails } from '@kilocode/app-shared/home-widget';

import { type OrganizationSelection } from '@/lib/organization-context';

import {
  clearHomeWidgetData,
  rememberHomeWidgetData,
  setHomeWidgetDetails,
} from './home-widget-data';
import { getGlanceableSnapshotForSignedInScope, getLastGlanceableSnapshot } from './persist';
import { withStatus } from './publisher';
import { forEachSink, getGlanceableDelivery, guardSink } from './sink-registry';
import { resetSurfaceExtras } from './surface-extras';
import { recordWaitingAsk } from './waiting-ask';

// Monotonic epoch bumped on every terminal blank (signed-out or privacy). The
// publisher captures it at construction and refuses to emit once it advances,
// so a live cache success after a blank can never republish or restart.
let terminalBlankEpoch = 0;

/** Current terminal-blank epoch; the publisher compares it to its start value. */
export function getTerminalBlankEpoch(): number {
  return terminalBlankEpoch;
}

// The epoch alone only gates publishers that already existed at the blank. A
// confirmed lost org outlives them: a token refresh or a remount builds a new
// publisher that would republish the revoked org's cached counts. This latch
// blocks every publisher until a successful org list confirms membership.
let orgMembershipLost = false;

// Bumped only when a lost org is confirmed again. A decision latched on the
// lost membership — the Home widget credential — compares it to the value it
// captured, so a refusal caused by the missing membership is retried once the
// org returns, while an unrelated refusal keeps its latch.
let orgConfirmationEpoch = 0;

/** True while a confirmed lost org blocks publication. */
export function isGlanceableOrgLost(): boolean {
  return orgMembershipLost;
}

/** How many times a lost org has been confirmed again in this process. */
export function getGlanceableOrgConfirmationEpoch(): number {
  return orgConfirmationEpoch;
}

export type GlanceableOrgFenceState = {
  organizationId: string | null;
  orgs: readonly { organizationId: string }[] | undefined;
  isLoading: boolean;
  isError: boolean;
  /** Canonical selection phase from organization-context; omitted callers keep prior behavior. */
  selectionStatus?: OrganizationSelection['status'];
};

export type GlanceableOrgFenceAction = 'privacy' | 'stale' | 'confirmed' | 'none';

/** Every phase, so a new one fails the exhaustive checks below instead of silently reading as settled. */
export function assertSelectionHandled(selection: never): never {
  throw new Error(`unhandled organization selection: ${JSON.stringify(selection)}`);
}

/**
 * Pure org-fence decision: lost org only after a successful list misses the
 * selection, `confirmed` only after a successful list holds it. A loading,
 * errored, or absent list is `none` or `stale`, never a confirmation.
 */
export function planOrgFenceAction(state: GlanceableOrgFenceState): GlanceableOrgFenceAction {
  if (state.isError) {
    return 'stale';
  }
  switch (state.selectionStatus) {
    case undefined:
    case 'organization':
    case 'personal-defaulted':
    case 'personal-chosen': {
      break;
    }
    case 'restored-unverified': {
      return 'stale';
    }
    case 'signed-out':
    case 'reading':
    case 'awaiting-default':
    case 'restored': {
      // Cached list data can be stale or pending confirmation: never judge
      // membership, blank, or confirm until the selection itself is settled.
      return 'none';
    }
    default: {
      return assertSelectionHandled(state.selectionStatus);
    }
  }
  if (state.isLoading) {
    return 'none';
  }
  if (state.orgs === undefined) {
    return 'none';
  }
  if (
    state.organizationId !== null &&
    !state.orgs.some(entry => entry.organizationId === state.organizationId)
  ) {
    return 'privacy';
  }
  return 'confirmed';
}

function buildTerminalSnapshot(status: 'signed_out' | 'privacy'): GlanceableAgentsSnapshot {
  const previous = getLastGlanceableSnapshot();
  const now = Date.now();
  const updatedAt = new Date(now).toISOString();
  return {
    schemaVersion: GLANCEABLE_SNAPSHOT_SCHEMA_VERSION,
    revision: (previous?.revision ?? 0) + 1,
    updatedAt,
    expiresAt: new Date(now + GLANCEABLE_SNAPSHOT_EXPIRY_MS).toISOString(),
    // A terminal scope never matches a real push scope, so a late push for the
    // old account cannot resurrect the old surface.
    scopeKey: `terminal:${status}`,
    organizationBound: false,
    status,
    ...NO_GLANCEABLE_WORK,
    // A terminal scope asserts nothing about work, so the newest-result fact is
    // blank with the counts.
    newestResultKind: null,
    newestResultAt: null,
  };
}

/**
 * Surfaces that are not snapshot sinks but end with every terminal blank: the
 * followed session cards. A sink's `endImmediate` also runs when the counted
 * work goes empty, which must not end a followed card, so these ends hang off
 * the terminal blank alone.
 */
const terminalEnds = new Set<() => void>();

export function subscribeGlanceableTerminalEnd(end: () => void): () => void {
  terminalEnds.add(end);
  return () => {
    terminalEnds.delete(end);
  };
}

function writeTerminalAndEnd(
  status: 'signed_out' | 'privacy',
  options: { preserveNativeWidgetFence?: boolean; skipTokenCleanup?: boolean } = {}
): GlanceableAgentsSnapshot {
  // Arm the publisher gate before any sink writes.
  terminalBlankEpoch += 1;
  // The ask names a session and an organization of the scope that is ending.
  // End it with that scope, in memory and in the mirror: the surfaces read the
  // record at draw time, so a record left behind would keep naming the previous
  // scope's session to whoever picks up the device next.
  recordWaitingAsk(null);
  const snapshot = buildTerminalSnapshot(status);
  if (options.preserveNativeWidgetFence === true) {
    // A native terminal response keeps a non-null terminal record so
    // subscribeHomeWidgetData does not clear the native terminal fence before
    // the remaining widget redraw finishes.
    setHomeWidgetDetails(emptyHomeWidgetDetails(), null);
    rememberHomeWidgetData({ snapshot, details: emptyHomeWidgetDetails() });
  } else {
    clearHomeWidgetData();
  }
  // The newest session's title belongs to the ending scope too.
  resetSurfaceExtras();
  // The scope cleanup also deletes the followed session card tokens. Callers
  // that already retired the scope before auth teardown skip this duplicate
  // pass, which would otherwise re-add live native tokens to a later tombstone.
  if (options.skipTokenCleanup !== true) {
    getGlanceableDelivery().cleanupTokens('scope');
  }
  // Write the snapshot first, then end: the surface shows the terminal copy
  // before the native activity ends. The 8 s terminal window is skipped —
  // logout, account switch, org switch, and confirmed lost org must blank at
  // once.
  forEachSink('terminal_publish', sink => {
    sink.publish(snapshot);
  });
  forEachSink('terminal_end', sink => {
    sink.endImmediate();
  });
  for (const end of terminalEnds) {
    guardSink('terminal_end', end);
  }
  return snapshot;
}

/** Blank on logout or direct account switch. */
export function writeSignedOutSnapshotAndEnd(options: { skipTokenCleanup?: boolean } = {}): void {
  writeTerminalAndEnd('signed_out', options);
}

/** Blank on an intentional org switch. The next org may publish at once. */
export function writePrivacySnapshotAndEnd(): void {
  writeTerminalAndEnd('privacy');
}

/**
 * Handle a native Home-widget privacy terminal response. Runs the full terminal
 * teardown while preserving the native terminal fence for the remaining placed
 * widget redraws, and returns the terminal snapshot for the persist fallback.
 */
export function writeNativePrivacySnapshotAndEnd(): GlanceableAgentsSnapshot {
  return writeTerminalAndEnd('privacy', { preserveNativeWidgetFence: true });
}

/** Blank on a confirmed lost org, and latch publication off until it returns. */
export function writeLostOrgSnapshotAndEnd(): void {
  orgMembershipLost = true;
  writeTerminalAndEnd('privacy');
}

/** A successful org list holds the selection: release the lost-org latch. */
export function confirmGlanceableOrgMembership(): void {
  if (!orgMembershipLost) {
    return;
  }
  orgMembershipLost = false;
  orgConfirmationEpoch += 1;
}

/**
 * Republish the last snapshot as stale until its deadline, then expired. Used
 * by the org fence when the org list errors: stale, not lost-org.
 */
export function republishLastSnapshotStale(): void {
  // A restored record is drawn only for the scope signed in now: the surfaces
  // never take another context's frame.
  const previous = getGlanceableSnapshotForSignedInScope();
  if (previous === null) {
    return;
  }
  // A terminal blank keeps its status instead of becoming stale "Can't update now".
  if (isTerminalGlanceableStatus(previous.status)) {
    return;
  }
  const snapshot = withStatus(previous, 'stale', Date.now());
  forEachSink('stale_publish', sink => {
    sink.publish(snapshot);
  });
}
