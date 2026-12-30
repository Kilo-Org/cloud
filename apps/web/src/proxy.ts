import { type NextRequest, NextResponse } from 'next/server';
import {
  FOREIGN_RSC_RESPONSE_HEADERS,
  FOREIGN_RSC_SEC_FETCH_SITES,
} from '../foreign-rsc-rewrite.mjs';
import {
  getAdminEdgePathClassification,
  withAdminEdgePathGuard,
} from './middleware/withAdminEdgePathGuard';
import { withAuthenticatedAdminApiRoutes } from './middleware/withAuthenticatedAdminApiRoutes';
import { normalizeRequestPathname, withKiloEditorCookie } from './middleware/withKiloEditorCookie';
import { withPaymentReturnUrlCookie } from './middleware/withPaymentReturnUrlCookie';
import { addressedOrigin } from '@/lib/auth/same-origin';
import { getConfiguredContentSecurityPolicyHeader } from '@/lib/security-headers';
import {
  canonicalAdminPath,
  classifyAdminEdgePath,
} from '@kilocode/web-shared/lib/admin/admin-network-policy';
import {
  KILO_WEB_CALLBACK_PATH,
  KILO_WEB_RESET_BROWSER_PATH,
  KILO_WEB_SSO_INITIATE_PATH,
  KILO_WEB_START_PATH,
} from '@kilocode/uts-contracts';

/**
 * The self-contained UTS HTML documents (`browserSessionResponse`/`renderUtsHtmlPage` in
 * `@kilocode/web-shared/lib/uts-bff/browser-session`): each route owns its exact strict CSP on
 * the wire, so the proxy's generic CSP must not be layered over it (not even in enforce mode).
 */
const UTS_SELF_CONTAINED_HTML_PATHS: Record<string, true> = {
  '/api/auth/pending-link/complete': true,
  [KILO_WEB_START_PATH]: true,
  [KILO_WEB_CALLBACK_PATH]: true,
  [KILO_WEB_RESET_BROWSER_PATH]: true,
  [KILO_WEB_SSO_INITIATE_PATH]: true,
  '/kfactory-auth': true,
  '/pages-auth': true,
};

/** A POST browser navigation (`form_post` callbacks such as Apple), not a fetch/XHR POST. */
function isBrowserDocumentPost(request: NextRequest): boolean {
  if (request.method !== 'POST') return false;
  const mode = request.headers.get('sec-fetch-mode')?.trim().toLowerCase();
  const dest = request.headers.get('sec-fetch-dest')?.trim().toLowerCase();
  if (mode === 'navigate' || dest === 'document') return true;
  const accept = request.headers.get('accept')?.toLowerCase() ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

const DYNAMIC_PARAM_TYPES: Record<string, true> = {
  c: true,
  'ci(..)(..)': true,
  'ci(.)': true,
  'ci(..)': true,
  'ci(...)': true,
  oc: true,
  d: true,
  'di(..)(..)': true,
  'di(.)': true,
  'di(..)': true,
  'di(...)': true,
};
const REFRESH_MARKERS: Record<string, true> = {
  refetch: true,
  'inside-shared-layout': true,
  'metadata-only': true,
};
const MAX_ROUTER_STATE_HEADER_LENGTH = 20 * 2000;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isValidFlightSegment(segment: unknown): boolean {
  if (typeof segment === 'string') return true;
  return (
    Array.isArray(segment) &&
    segment.length === 4 &&
    typeof segment[0] === 'string' &&
    typeof segment[1] === 'string' &&
    typeof segment[2] === 'string' &&
    DYNAMIC_PARAM_TYPES[segment[2]] === true &&
    (segment[3] === null || isStringArray(segment[3]))
  );
}

/**
 * Mirrors Next's `flightRouterStateSchema` (`next/dist/server/app-render/types.js`), which
 * Next validates whenever a request carries a `next-router-state-tree` header (not only
 * when `rsc` is `1`) and throws on mismatch, so a malformed header would otherwise
 * surface as an unhandled HTTP 500.
 * Array parallel routes are rejected too: a FlightRouterState parallelRoutes map is a
 * keyed object, never an array.
 */
function isValidFlightRouterState(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const state = pending.pop();
    if (!Array.isArray(state) || state.length < 2 || state.length > 6) return false;
    if (!isValidFlightSegment(state[0])) return false;

    const parallelRoutes = state[1];
    if (
      typeof parallelRoutes !== 'object' ||
      parallelRoutes === null ||
      Array.isArray(parallelRoutes)
    ) {
      return false;
    }
    for (const route of Object.values(parallelRoutes)) pending.push(route);

    const refreshState = state[2];
    if (
      refreshState !== undefined &&
      refreshState !== null &&
      (!Array.isArray(refreshState) ||
        refreshState.length !== 2 ||
        typeof refreshState[0] !== 'string' ||
        typeof refreshState[1] !== 'string')
    ) {
      return false;
    }

    const refresh = state[3];
    if (
      refresh !== undefined &&
      refresh !== null &&
      !(typeof refresh === 'string' && REFRESH_MARKERS[refresh] === true)
    ) {
      return false;
    }

    const prefetchHints = state[4];
    if (
      prefetchHints !== undefined &&
      prefetchHints !== null &&
      (typeof prefetchHints !== 'number' || Number.isNaN(prefetchHints))
    ) {
      return false;
    }

    const renderedSearch = state[5];
    if (renderedSearch !== undefined && typeof renderedSearch !== 'string') return false;
  }
  return true;
}

function isValidFlightRouterStateHeader(header: string): boolean {
  if (header.length > MAX_ROUTER_STATE_HEADER_LENGTH) return false;
  try {
    return isValidFlightRouterState(JSON.parse(decodeURIComponent(header)));
  } catch {
    return false;
  }
}

function hasForeignReferer(request: NextRequest, secFetchSite: string | null): boolean {
  if (secFetchSite === 'same-origin') return false;
  const referer = request.headers.get('referer');
  if (!referer) return false;
  let refererOrigin: string;
  try {
    const parsed = new URL(referer);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    refererOrigin = parsed.origin;
  } catch {
    return false;
  }
  if (refererOrigin === request.nextUrl.origin) return false;
  const requestOrigin = addressedOrigin(request);
  return requestOrigin === null || refererOrigin !== requestOrigin;
}

function isForeignOrMalformedRscRequest(request: NextRequest): boolean {
  const routerStateHeader = request.headers.get('next-router-state-tree');
  if (routerStateHeader !== null && !isValidFlightRouterStateHeader(routerStateHeader)) {
    return true;
  }
  if (request.headers.get('rsc') !== '1') return false;
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? null;
  if (secFetchSite !== null && FOREIGN_RSC_SEC_FETCH_SITES.includes(secFetchSite)) return true;
  return hasForeignReferer(request, secFetchSite);
}

export function baseProxy(request: NextRequest) {
  // Decoding backslashes, dots or trailing slashes can make the Next launcher
  // look up a missing page module (500). Reject these before routing, along
  // with any /%2f, %2f%2f or %2f/ pair that decodes to //.
  // Keep mid-segment %2F for model slugs (meta%2Fmuse-glimmer-1.5:tee) and
  // legacy admin user IDs (oauth%2Fgoogle%3A123). The admin guard runs first.
  if (/%(?:5c|2e)|(?:\/|%2f)%2f|%2f(?:\/|$)/i.test(request.nextUrl.pathname)) {
    return new NextResponse('Bad Request', {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  if (isForeignOrMalformedRscRequest(request)) {
    return new NextResponse(null, {
      status: 204,
      headers: FOREIGN_RSC_RESPONSE_HEADERS,
    });
  }
  const requestHeaders = new Headers(request.headers);
  // An admin path is stamped in its canonical spelling, so the route the
  // privileged inventory matches downstream is the route the edge guard
  // classified, never a raw spelling that misses the inventory and falls
  // back to a weaker step-up class. The guard already refused every
  // spelling whose canonical form differs; this keeps the stamp honest if
  // the runtime normalizes a path between the guard and here. Reuse the
  // guard's classification while the pathname is unchanged, falling back to
  // classifying here when the guard did not run for this request.
  const pathname = request.nextUrl.pathname;
  const reachability = getAdminEdgePathClassification(request) ?? classifyAdminEdgePath(pathname);
  const canonical =
    reachability.kind === 'plain-admin' || reachability.kind === 'encoded-admin'
      ? canonicalAdminPath(pathname)
      : null;
  requestHeaders.set('x-pathname', canonical?.kind === 'canonical' ? canonical.pathname : pathname);
  requestHeaders.set('x-http-method', request.method);
  // The query, kept separate from the pathname: `appendCallbackPath` re-attaches
  // it to the sign-in callback so a resume link does not lose its `?at=` anchor
  // (and the browser does not lose any other query) across the sign-in detour.
  requestHeaders.set('x-search', request.nextUrl.search);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  const normalizedPath = normalizeRequestPathname(pathname);

  // Every magic-link privacy header keys on the one normalized path, so a
  // trailing-slash or percent-encoded spelling of the verification page gets
  // the same treatment as the canonical one.
  if (normalizedPath === '/auth/verify-magic-link') {
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Robots-Tag', 'noindex, noarchive, nofollow');
  }
  const isUtsSelfContained = Boolean(UTS_SELF_CONTAINED_HTML_PATHS[normalizedPath]);
  const isCallbackPath = /^\/api\/auth\/callback(?:\/|$)/.test(normalizedPath);
  if (!isUtsSelfContained && !isCallbackPath) {
    const isDenyFrame = normalizedPath === '/app-shell/handoff/continue';
    const isNoReferrer =
      normalizedPath === '/auth/verify-magic-link' ||
      /^\/api\/kfactory-auth\/(?:access|exchange|ready)$/.test(normalizedPath) ||
      /^\/s(?:\/|$)/.test(normalizedPath);
    response.headers.set('X-Frame-Options', isDenyFrame ? 'DENY' : 'SAMEORIGIN');
    response.headers.set(
      'Referrer-Policy',
      normalizedPath === '/kfactory-workflow-approval'
        ? 'same-origin'
        : isNoReferrer
          ? 'no-referrer'
          : 'strict-origin-when-cross-origin'
    );
  }
  const skipGenericCsp =
    isUtsSelfContained ||
    (isCallbackPath && (request.method === 'GET' || isBrowserDocumentPost(request)));
  const csp = skipGenericCsp ? null : getConfiguredContentSecurityPolicyHeader();
  if (csp) response.headers.set(csp.headerName, csp.headerValue);

  return response;
}

export const proxy = withAdminEdgePathGuard(
  withAuthenticatedAdminApiRoutes(withKiloEditorCookie(withPaymentReturnUrlCookie(baseProxy)))
);

export const config = {
  /*
   * Every API and admin path runs the proxy, whatever its suffix, so an admin
   * tRPC batch or an admin page named with an image extension cannot reach a
   * handler without the request stamps, the admin edge guard and the security
   * headers. Other paths skip the static asset locations. The catch-all
   * excludes `api/` so every `/api/*` path delegates to the `/api` entry,
   * which excludes the AI Gateway `beforeFiles` rewrites and M2M API routes:
   * they are non-browser routes that use none of the proxy's stamps, cookies,
   * guards, or HTML CSP headers, and Next runs this proxy before rewrites, so
   * matching them would only add hot-path latency. Exclusions use strict path
   * boundaries so adjacent routes still run the proxy.
   *
   * The array and its entries stay literal: Next's static config extractor
   * evaluates `config` from the source without executing it, and rejects a
   * spread or an imported identifier here. `proxy-matcher.test.ts` pins this
   * array to the runtime `proxyMatcherMatches` definition.
   */
  matcher: [
    '/api/((?!avatars(?:/[^%]*)?$|gateway(?:/[^%]*)?$|openrouter(?:/[^%]*)?$|organizations/[^/%]+/(?:models(?:/validate)?|policy/permission)/?$|internal(?:/[^%]*)?$|cron(?:/[^%]*)?$|webhooks(?:/[^%]*)?$|stripe/webhook/?$|up/?$|chat/webhooks(?:/[^%]*)?$|discord/gateway/?$|kilo-pass/(?:apple|play)/notifications/?$|auth/apple-notifications/?$|code-reviews/up/?$|models/(?:up|live)/?$|cloud-agent/dispatch-health/?$|profile(?:/balance)?/?$|marketplace/(?:agents|mcps|modes|plugins|skills)/?$|defaults/?$|user/?$|kilo-chat/(?:event-)?token/?$|upload-cli-session-blob-v2/?$|models/stats/?$|users/notifications/?$|cloud-agent-next/balance/?$|trpc/kiloPass\\.getState/?$|trpc/activeSessions\\.list/?$|trpc/cliSessionsV2\\.getSessionMessagesPage/?$|trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)/?$|trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts)/?$).*)',
    '/admin/:path*',
    '/((?!_next/(?:static|image)(?:/[^%]*)?$|favicon\\.ico$|[^%]*\\.(?:svg|png|jpg|jpeg|gif|webp)$|api/|discord/webhook/?$|site\\.webmanifest$).*)',
    {
      source:
        '/((?:api/(?:profile(?:/balance)?|marketplace/(?:agents|mcps|modes|plugins|skills)|defaults|user|kilo-chat/(?:event-)?token|upload-cli-session-blob-v2|models/stats|users/notifications|cloud-agent-next/balance|trpc/kiloPass\\.getState|trpc/activeSessions\\.list|trpc/cliSessionsV2\\.getSessionMessagesPage|trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)|trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts))/?|site\\.webmanifest)$)',
      has: [{ type: 'query', key: 'source' }],
    },
  ],
};
