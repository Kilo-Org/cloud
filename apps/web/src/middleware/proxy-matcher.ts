/**
 * The paths the proxy runs on, as a runtime value for tests. Next's static
 * config extractor rejects both a spread and an imported identifier in
 * `proxy.ts`, so `config.matcher` repeats these entries as a literal array
 * there; `proxy-matcher.test.ts` pins the two together.
 *
 * Every API and admin path is included except the AI Gateway `beforeFiles`
 * rewrites (see `ai-gateway-rewrites.mjs`) and the machine-to-machine routes
 * below: Next runs `proxy.ts` before rewrites, and those non-browser
 * JSON/SSE routes use none of the proxy's request stamps, editor cookies,
 * admin edge guards, or HTML CSP headers, so invoking the Node.js proxy for
 * them only adds hot-path latency. Static security headers from
 * `next.config.mjs` still apply. This includes
 * `/api/organizations/:id/policy/permission`, a bearer-only `kilo-cli`
 * direct-member snapshot with no staff/support branch; it has no `?source=`
 * re-enable entry because it rejects every query parameter other than `os`.
 *
 * A tRPC batch can still end in an image extension
 * (`/api/trpc/foo,admin.users.list.png`), an admin page or route can be named
 * with one (`/admin/users/x.png`), and the asset exclusion must never let
 * either through without the proxy. Exclusions use strict path boundaries
 * (`(?:/|$)`, `/?$`) so prefix-adjacent routes (`/api/gateway-other`,
 * `/api/organizations/:id/user-tokens`, `/api/uploads`) still run the proxy.
 */
export const PROXY_MATCHER = [
  '/api/((?!avatars(?:/[^%]*)?$|gateway(?:/[^%]*)?$|openrouter(?:/[^%]*)?$|organizations/[^/%]+/(?:models(?:/validate)?|policy/permission)/?$|internal(?:/[^%]*)?$|cron(?:/[^%]*)?$|webhooks(?:/[^%]*)?$|stripe/webhook/?$|up/?$|chat/webhooks(?:/[^%]*)?$|discord/gateway/?$|kilo-pass/(?:apple|play)/notifications/?$|auth/apple-notifications/?$|code-reviews/up/?$|models/(?:up|live)/?$|cloud-agent/dispatch-health/?$|profile(?:/balance)?/?$|marketplace/(?:agents|mcps|modes|plugins|skills)/?$|defaults/?$|user/?$|kilo-chat/(?:event-)?token/?$|upload-cli-session-blob-v2/?$|models/stats/?$|users/notifications/?$|cloud-agent-next/balance/?$|trpc/kiloPass\\.getState/?$|trpc/activeSessions\\.list/?$|trpc/cliSessionsV2\\.getSessionMessagesPage/?$|trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)/?$|trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts)/?$).*)',
  '/admin/:path*',
  // A path carrying a `%` never takes the static-asset exclusion: an encoded
  // spelling of an admin path named with an image extension must still run
  // the proxy (and its admin edge guard) instead of skipping it as an asset.
  // The AI Gateway / M2M / S2S exclusions are repeated here so the catch-all
  // cannot re-include a path the `/api` entry above excludes.
  '/((?!_next/(?:static|image)(?:/[^%]*)?$|favicon\\.ico$|[^%]*\\.(?:svg|png|jpg|jpeg|gif|webp)$|api/avatars(?:/[^%]*)?$|api/gateway(?:/[^%]*)?$|api/openrouter(?:/[^%]*)?$|api/organizations/[^/%]+/(?:models(?:/validate)?|policy/permission)/?$|api/internal(?:/[^%]*)?$|api/cron(?:/[^%]*)?$|api/webhooks(?:/[^%]*)?$|api/stripe/webhook/?$|api/up/?$|api/chat/webhooks(?:/[^%]*)?$|api/discord/gateway/?$|api/kilo-pass/(?:apple|play)/notifications/?$|api/auth/apple-notifications/?$|api/code-reviews/up/?$|api/models/(?:up|live)/?$|api/cloud-agent/dispatch-health/?$|discord/webhook/?$|api/profile(?:/balance)?/?$|api/marketplace/(?:agents|mcps|modes|plugins|skills)/?$|api/defaults/?$|api/user/?$|api/kilo-chat/(?:event-)?token/?$|api/upload-cli-session-blob-v2/?$|api/models/stats/?$|api/users/notifications/?$|api/cloud-agent-next/balance/?$|api/trpc/kiloPass\\.getState/?$|api/trpc/activeSessions\\.list/?$|api/trpc/cliSessionsV2\\.getSessionMessagesPage/?$|api/trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)/?$|api/trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts)/?$|site\\.webmanifest$).*)',
  {
    source:
      '/((?:api/(?:profile(?:/balance)?|marketplace/(?:agents|mcps|modes|plugins|skills)|defaults|user|kilo-chat/(?:event-)?token|upload-cli-session-blob-v2|models/stats|users/notifications|cloud-agent-next/balance|trpc/kiloPass\\.getState|trpc/activeSessions\\.list|trpc/cliSessionsV2\\.getSessionMessagesPage|trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)|trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts))/?|site\\.webmanifest)$)',
    has: [{ type: 'query', key: 'source' }],
  },
] as const;

const ASSET_SUFFIX = /\.(?:svg|png|jpg|jpeg|gif|webp)$/;
const NEXT_ASSET_PATH = /^\/_next\/(?:static|image)(?:\/[^%]*)?$/;

const API_PREFIX_EXCLUSIONS = [
  '/api/avatars',
  '/api/gateway',
  '/api/openrouter',
  '/api/internal',
  '/api/cron',
  '/api/webhooks',
  '/api/chat/webhooks',
] as const;

const API_EXACT_EXCLUSIONS = new Set([
  '/api/stripe/webhook',
  '/api/up',
  '/api/discord/gateway',
  '/api/kilo-pass/apple/notifications',
  '/api/kilo-pass/play/notifications',
  '/api/auth/apple-notifications',
  '/api/code-reviews/up',
  '/api/models/up',
  '/api/models/live',
  '/api/cloud-agent/dispatch-health',
  '/discord/webhook',
]);

const ORGANIZATION_NON_BROWSER_ROUTES =
  /^\/api\/organizations\/[^/%]+\/(?:models(?:\/validate)?|policy\/permission)\/?$/;

// Hot non-browser JSON/YAML/manifest routes. Kept separate from
// `API_EXACT_EXCLUSIONS` so an editor `?source=` query only re-enables these
// routes (the `withKiloEditorCookie` entry in `PROXY_MATCHER`), never the
// gateway, webhook, or internal exclusions.
export const HOT_NON_BROWSER_API_EXCLUSIONS = new Set([
  '/api/profile',
  '/api/profile/balance',
  '/api/marketplace/agents',
  '/api/marketplace/mcps',
  '/api/marketplace/modes',
  '/api/marketplace/plugins',
  '/api/marketplace/skills',
  '/api/defaults',
  '/api/user',
  '/api/kilo-chat/token',
  '/api/kilo-chat/event-token',
  '/api/upload-cli-session-blob-v2',
  '/api/models/stats',
  '/api/users/notifications',
  '/api/cloud-agent-next/balance',
  '/api/trpc/kiloPass.getState',
  '/api/trpc/activeSessions.list',
  '/api/trpc/cliSessionsV2.getSessionMessagesPage',
  '/api/trpc/cloudAgentNext.getWorktreeChanges',
  '/api/trpc/cloudAgentNext.getBackgroundActivity',
  '/api/trpc/cloudAgentNext.getAgentBoard',
  '/api/trpc/organizations.cloudAgentNext.getWorktreeChanges',
  '/api/trpc/organizations.cloudAgentNext.getBackgroundActivity',
  '/api/trpc/organizations.cloudAgentNext.getAgentBoard',
  '/api/trpc/codingPlans.listSubscriptions',
  '/api/trpc/usageAnalytics.getSummary',
  '/api/trpc/usageAnalytics.getTable',
  '/api/trpc/activeSessions.createWebTicket',
  '/api/trpc/kiloclaw.getStatus',
  '/api/trpc/cliSessionsV2.getSessionDiff',
  '/api/trpc/cliSessionsV2.list',
  '/api/trpc/organizations.list',
  '/api/trpc/user.getMe',
  '/api/trpc/workspaceFolders.grantStatus',
  '/api/trpc/byok.list',
  '/api/trpc/cliSessionsV2.workspaceSummaries',
  '/api/trpc/cliSessionsV2.get',
  '/api/trpc/cliSessionsV2.getWithRuntimeState',
  '/api/trpc/modelPreferences.get',
  '/api/trpc/agentBriefing.preferences',
  '/api/trpc/agentBriefing.list',
  '/api/trpc/maintenance.active',
  '/api/trpc/agentProfiles.list',
  '/api/trpc/user.getMyPushTokens',
  '/api/trpc/cloudAgentNext.getSessionMessagesPage',
  '/api/trpc/cloudAgentNext.getSession',
  '/api/trpc/todos.items.forSession',
  '/api/trpc/userExports.uiAccess',
  '/api/trpc/activeSessions.widgetCredential',
  '/api/trpc/activeSessions.listInstances',
  '/api/trpc/computeBilling.sessionCharges',
  '/api/trpc/openAiChatGpt.status',
  '/api/trpc/credits.getMobileStoreProducts',
  '/api/trpc/usageAnalytics.getBenchmarkCharges',
  '/api/trpc/usageAnalytics.getTimeseries',
  '/api/trpc/usageAnalytics.getBreakdown',
  '/api/trpc/usageAnalytics.getCoverage',
  '/api/trpc/usageAnalytics.getDashboard',
]);

/** Whether `pathname` is a newly excluded non-browser route (`?source=` re-enables it). */
function isHotNonBrowserExclusion(pathname: string): boolean {
  if (pathname === '/site.webmanifest') return true;
  if (pathname.includes('%')) return false;
  const withoutTrailingSlash = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return HOT_NON_BROWSER_API_EXCLUSIONS.has(withoutTrailingSlash);
}

/** Whether `pathname` is an AI Gateway rewrite or M2M/S2S route the proxy skips. */
function isProxyExcludedApiPath(pathname: string): boolean {
  // A percent-encoded path must never take an exclusion: the encoded spelling
  // could otherwise reach a guarded admin route without running the proxy.
  if (pathname.includes('%')) return false;
  if (
    API_PREFIX_EXCLUSIONS.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))
  ) {
    return true;
  }
  if (API_EXACT_EXCLUSIONS.has(pathname) || API_EXACT_EXCLUSIONS.has(pathname.replace(/\/$/, ''))) {
    return true;
  }
  return ORGANIZATION_NON_BROWSER_ROUTES.test(pathname);
}

/** Whether the proxy matcher above runs for a request path. */
export function proxyMatcherMatches(pathname: string, search?: string): boolean {
  const queryIndex = pathname.indexOf('?');
  const cleanPath = queryIndex === -1 ? pathname : pathname.slice(0, queryIndex);
  const query = [
    queryIndex === -1 ? '' : pathname.slice(queryIndex + 1),
    (search ?? '').replace(/^\?/, ''),
  ]
    .filter(Boolean)
    .join('&');
  if (isHotNonBrowserExclusion(cleanPath)) {
    return new URLSearchParams(query).getAll('source').some(Boolean);
  }
  if (isProxyExcludedApiPath(cleanPath)) return false;
  if (cleanPath === '/api' || cleanPath.startsWith('/api/')) return true;
  if (cleanPath === '/admin' || cleanPath.startsWith('/admin/')) return true;
  if (NEXT_ASSET_PATH.test(cleanPath)) return false;
  return cleanPath !== '/favicon.ico' && (cleanPath.includes('%') || !ASSET_SUFFIX.test(cleanPath));
}
