import { type Href } from 'expo-router';

import { type AgentSessionRouterLike } from '@/components/agents/session-router-like';
import { encodeRouteSegment } from '@/lib/route-params';
import { SESSION_HREF_PREFIX } from '@/lib/system-search-families';

/**
 * Build the canonical agent-chat detail `Href` for a session, preserving the
 * organization context when the source route was org-scoped. The route is
 * keyed by `session-id` in `apps/mobile/src/app/(app)/agent-chat/[session-id].tsx`,
 * and the provider at that route re-keys on the `organizationId` so the new
 * session's manager picks up the right org context.
 */
export function getAgentSessionPath(
  kiloSessionId: string,
  organizationId?: string,
  /**
   * Title the caller already has on screen. The detail route paints its
   * header with it on the first frame instead of the generic "Session"
   * label its own query would swap out a beat later. Deep links and push
   * opens carry no title and keep the fallback.
   */
  title?: string
): Href {
  const params = [
    organizationId ? `organizationId=${encodeURIComponent(organizationId)}` : null,
    title?.trim() ? `title=${encodeURIComponent(title.trim())}` : null,
  ].filter(Boolean);
  return (
    params.length > 0
      ? `${SESSION_HREF_PREFIX}${encodeRouteSegment(kiloSessionId)}?${params.join('&')}`
      : `${SESSION_HREF_PREFIX}${encodeRouteSegment(kiloSessionId)}`
  ) as Href;
}

/**
 * Replace the current route with the canonical agent-chat detail for the new
 * session. Replacing (not pushing) means the previous route is not left on the
 * stack, so the system back gesture does not return to it. The route-keyed
 * `AgentSessionProvider` recreates the manager for the new id, so the caller
 * does not switch the current manager before navigation.
 *
 * Pass `useStackSafeReplace()` as the router: a literal `router.replace` swaps
 * both screens in one native-stack commit, which crashes Android Fabric with
 * `addViewAt: failed to insert view` (Sentry KILO-APP-25).
 */
export function replaceWithAgentSession(
  router: AgentSessionRouterLike,
  kiloSessionId: string,
  organizationId?: string
): void {
  router.replace(getAgentSessionPath(kiloSessionId, organizationId));
}

/**
 * `Href` for the agent-chat detail when the parent route just spawned a
 * remote `kilo remote` session. Appends `?spawned=1` to whatever
 * `getAgentSessionPath` returns so the destination route can poll for
 * the freshly-ingested session row with a short retry window — the
 * parent's `Session.Event.Created` -> `IngestQueue` write is not
 * synchronous with the mobile query's read, so the route needs to
 * tolerate the transient NOT_FOUND that may show up before the row
 * is queryable.
 *
 * The `spawned=1` suffix is intentionally append-only: it never
 * replaces an existing query string. The optional `?organizationId=`
 * already produced by `getAgentSessionPath` is preserved and `spawned=1`
 * is joined with `&` in that case.
 *
 * `cloned` adds `cloned=1` for a spawn that cloned a session: the route then
 * re-reads an empty first page until the CLI's sync of the clone lands.
 */
export function getSpawnedAgentSessionPath(
  kiloSessionId: string,
  organizationId?: string,
  options: { cloned?: boolean } = {}
): Href {
  // `getAgentSessionPath` returns an `Href` (= `string | HrefObject`)
  // but in this codebase every construction site uses the string
  // branch. Narrow with `as string` so the `.includes('?')` check
  // type-checks without forcing the helper to special-case
  // HrefObject (which the rest of the app does not use).
  const base = getAgentSessionPath(kiloSessionId, organizationId) as string;
  const separator = base.includes('?') ? '&' : '?';
  const cloned = options.cloned ? '&cloned=1' : '';
  return [base, separator, 'spawned=1', cloned].join('') as Href;
}

/**
 * Replace the current route with the spawned-session detail path. Same
 * stack-safe contract as `replaceWithAgentSession`: callers pass the
 * stack-safe router, so the literal `replace` stays confined to this
 * allowlisted navigation helper.
 */
export function replaceWithSpawnedAgentSession(
  router: AgentSessionRouterLike,
  kiloSessionId: string,
  organizationId?: string
): void {
  router.replace(getSpawnedAgentSessionPath(kiloSessionId, organizationId));
}
