import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { resolveIncomingUrl } from '@kilocode/app-shared/universal-links';

import { setPendingDeepLink } from '@/lib/deep-link-launch';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { deriveLauncherTargets } from '@/lib/launcher-surfaces';
import {
  createLauncherSurfacesPublisher,
  type LauncherSurfacesPublisher,
} from '@/lib/launcher-surfaces-publish';
import {
  getLastOpenedSessionSnapshotForUser,
  subscribeLastOpenedSession,
} from '@/lib/last-opened-session';
import { useLiveSessionAttention } from '@/lib/live-session-attention-context';
import {
  clearLauncherSurfaces,
  consumePendingLaunchUrl,
  publishLauncherSurfaces,
} from '@/lib/native-launcher-surfaces';

/**
 * The launcher entry points, fed by the same `activeSessions.list` query the
 * Agents tab badge reads, so a shortcut and the badge never disagree — including
 * after an ack. Renders nothing: the surfaces live in the OS, so this mount
 * never changes app layout.
 */
export function LauncherSurfacesMount(): null {
  const { t } = useTranslation();
  // One publisher per mount, not one per JS run: `clearLauncherSurfaces` is the
  // documented sign-out path (`native-launcher-surfaces.ts`), and a memo that
  // outlived the mount would suppress the identical next derivation, leaving
  // the shortcuts gone until something else changed. A per-mount memo still
  // collapses the frequent refetches of one signed-in session into a single OS
  // write, and the mount after the next sign-in always writes the list back.
  const publisherRef = useRef<LauncherSurfacesPublisher | null>(null);
  publisherRef.current ??= createLauncherSurfacesPublisher(
    publishLauncherSurfaces,
    clearLauncherSurfaces
  );
  const publisher = publisherRef.current;
  const { userId } = useCurrentUserId();
  const { orgLoaded, waiting, isLoading, isError, hasAcceptedSuccess, attentionHydration } =
    useLiveSessionAttention();

  // The account-scoped snapshot is pure, so an unrelated render never starts a
  // SecureStore read; the subscription starts hydration and carries restores.
  const lastOpenedSessionId = useSyncExternalStore(subscribeLastOpenedSession, () =>
    getLastOpenedSessionSnapshotForUser(userId ?? null)
  );

  // Derived in render from the shared, memoized waiting rows: the filter reads
  // the module-level ack store, and the attention subscription is what re-runs
  // this render. The publisher is what keeps the OS write count down, so a
  // repeated derivation costs one string compare, and a boundary clear is
  // noticed on the next render even when nothing else changed.
  const targets = deriveLauncherTargets({ waiting, lastOpenedSessionId });

  // Publish on the happy path only. `hasAcceptedSuccess` keeps an unconfirmed
  // read — an empty list before the first success — from dropping the Needs
  // input shortcut the last run left; an error afterwards leaves the last
  // published payload in place, so the shortcut keeps opening what the badge
  // last showed instead of blanking. An unhydrated ack store holds the write
  // for the same reason: it answers "not acked" for every raise, so the derived
  // list would drop a shortcut the person already answered. Settling re-derives
  // and writes then. The publisher drops repeats.
  useEffect(() => {
    if (
      !orgLoaded ||
      isLoading ||
      isError ||
      !hasAcceptedSuccess ||
      attentionHydration === 'loading'
    ) {
      return;
    }
    publisher.apply(targets, t);
  }, [
    orgLoaded,
    isLoading,
    isError,
    hasAcceptedSuccess,
    attentionHydration,
    targets,
    t,
    publisher,
  ]);

  // The iOS cold-start Quick Action enters through the same slot a notification
  // tap uses. `consumePendingLaunchUrl` clears the native slot as it reads, so a
  // later unrelated mount cannot replay it.
  useEffect(() => {
    const url = consumePendingLaunchUrl();
    if (url === null) {
      return;
    }
    const href = resolveIncomingUrl(url);
    if (href !== null) {
      setPendingDeepLink(href, 'universal-link');
    }
  }, []);

  return null;
}
