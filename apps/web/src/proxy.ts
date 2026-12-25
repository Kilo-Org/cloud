import { type NextRequest, NextResponse } from 'next/server';
import {
  getAdminEdgePathClassification,
  withAdminEdgePathGuard,
} from './middleware/withAdminEdgePathGuard';
import { withAuthenticatedAdminApiRoutes } from './middleware/withAuthenticatedAdminApiRoutes';
import { withKiloEditorCookie } from './middleware/withKiloEditorCookie';
import { withPaymentReturnUrlCookie } from './middleware/withPaymentReturnUrlCookie';
import { getConfiguredContentSecurityPolicyHeader } from '@/lib/security-headers';
import {
  canonicalAdminPath,
  classifyAdminEdgePath,
} from '@kilocode/web-shared/lib/admin/admin-network-policy';

/**
 * The self-contained UTS HTML documents (`browserSessionResponse`/`renderUtsHtmlPage` in
 * `@kilocode/web-shared/lib/uts-bff/browser-session`): each route owns its exact strict CSP on
 * the wire, so the proxy's generic CSP must not be layered over it (not even in enforce mode).
 */
const UTS_SELF_CONTAINED_HTML_PATHS: Record<string, true> = {
  '/api/auth/uts/start': true,
  '/api/auth/uts/callback': true,
  '/api/auth/uts/reset-browser': true,
  '/api/auth/uts/sso/initiate': true,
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

export function baseProxy(request: NextRequest) {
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

  let decodedPath = pathname;
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // Keep the raw pathname when percent-encoding is malformed.
  }
  const normalizedPath = decodedPath.replace(/\/+$/, '') || '/';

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
   * headers. Other paths skip the static asset locations. AI Gateway
   * `beforeFiles` rewrites and M2M API routes are excluded from both the
   * `/api` entry and the catch-all: they are non-browser routes that use
   * none of the proxy's stamps, cookies, guards, or HTML CSP headers, and
   * Next runs this proxy before rewrites, so matching them would only add
   * hot-path latency. Exclusions use strict path boundaries so adjacent
   * routes still run the proxy.
   *
   * The array and its entries stay literal: Next's static config extractor
   * evaluates `config` from the source without executing it, and rejects a
   * spread or an imported identifier here. `proxy-matcher.test.ts` pins this
   * array to the runtime `proxyMatcherMatches` definition.
   */
  matcher: [
    '/api/((?!avatars(?:/[^%]*)?$|gateway(?:/[^%]*)?$|openrouter(?:/[^%]*)?$|organizations/[^/%]+/(?:models(?:/validate)?|policy/permission)/?$|internal(?:/[^%]*)?$|cron(?:/[^%]*)?$|webhooks(?:/[^%]*)?$|stripe/webhook/?$|up/?$|chat/webhooks(?:/[^%]*)?$|discord/gateway/?$|kilo-pass/(?:apple|play)/notifications/?$|auth/apple-notifications/?$|code-reviews/up/?$|models/(?:up|live)/?$|cloud-agent/dispatch-health/?$|profile(?:/balance)?/?$|marketplace/(?:agents|mcps|modes|plugins|skills)/?$|defaults/?$|user/?$|kilo-chat/(?:event-)?token/?$|upload-cli-session-blob-v2/?$|models/stats/?$|users/notifications/?$|cloud-agent-next/balance/?$|trpc/kiloPass\\.getState/?$|trpc/activeSessions\\.list/?$|trpc/cliSessionsV2\\.getSessionMessagesPage/?$|trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)/?$|trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts)/?$).*)',
    '/admin/:path*',
    '/((?!_next/(?:static|image)(?:/[^%]*)?$|favicon\\.ico$|[^%]*\\.(?:svg|png|jpg|jpeg|gif|webp)$|api/avatars(?:/[^%]*)?$|api/gateway(?:/[^%]*)?$|api/openrouter(?:/[^%]*)?$|api/organizations/[^/%]+/(?:models(?:/validate)?|policy/permission)/?$|api/internal(?:/[^%]*)?$|api/cron(?:/[^%]*)?$|api/webhooks(?:/[^%]*)?$|api/stripe/webhook/?$|api/up/?$|api/chat/webhooks(?:/[^%]*)?$|api/discord/gateway/?$|api/kilo-pass/(?:apple|play)/notifications/?$|api/auth/apple-notifications/?$|api/code-reviews/up/?$|api/models/(?:up|live)/?$|api/cloud-agent/dispatch-health/?$|discord/webhook/?$|api/profile(?:/balance)?/?$|api/marketplace/(?:agents|mcps|modes|plugins|skills)/?$|api/defaults/?$|api/user/?$|api/kilo-chat/(?:event-)?token/?$|api/upload-cli-session-blob-v2/?$|api/models/stats/?$|api/users/notifications/?$|api/cloud-agent-next/balance/?$|api/trpc/kiloPass\\.getState/?$|api/trpc/activeSessions\\.list/?$|api/trpc/cliSessionsV2\\.getSessionMessagesPage/?$|api/trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)/?$|api/trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts)/?$|site\\.webmanifest$).*)',
    {
      source:
        '/((?:api/(?:profile(?:/balance)?|marketplace/(?:agents|mcps|modes|plugins|skills)|defaults|user|kilo-chat/(?:event-)?token|upload-cli-session-blob-v2|models/stats|users/notifications|cloud-agent-next/balance|trpc/kiloPass\\.getState|trpc/activeSessions\\.list|trpc/cliSessionsV2\\.getSessionMessagesPage|trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)|trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts))/?|site\\.webmanifest)$)',
      has: [{ type: 'query', key: 'source' }],
    },
  ],
};
