import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { NextRequest, type NextFetchEvent } from 'next/server';
import { config, proxy } from '@/proxy';
import { EDITOR_SOURCE_COOKIE_NAME } from '@/lib/editorSource.client';
import { proxyMatcherMatches } from './proxy-matcher';
type EnvKey = 'VERCEL' | 'ADMIN_ALLOWED_NETWORKS';
const ENV_KEYS: EnvKey[] = ['VERCEL', 'ADMIN_ALLOWED_NETWORKS'];
const env = process.env as Record<string, string | undefined>;
const originalEnv = new Map(ENV_KEYS.map(key => [key, env[key]]));

beforeEach(() => {
  for (const key of ENV_KEYS) delete env[key];
});

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
});

const CLOUD_AGENT_READ_PATHS = [
  '/api/trpc/cloudAgentNext.getWorktreeChanges',
  '/api/trpc/cloudAgentNext.getBackgroundActivity',
  '/api/trpc/cloudAgentNext.getAgentBoard',
  '/api/trpc/organizations.cloudAgentNext.getWorktreeChanges',
  '/api/trpc/organizations.cloudAgentNext.getBackgroundActivity',
  '/api/trpc/organizations.cloudAgentNext.getAgentBoard',
] as const;

const HOT_TRPC_PATHS = [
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
] as const;

const HOT_NON_BROWSER_API_PATHS = [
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
  ...CLOUD_AGENT_READ_PATHS,
  ...HOT_TRPC_PATHS,
] as const;

const MATCHER_CASES: ReadonlyArray<readonly [string, boolean]> = [
  ['/api', true],
  ['/api/trpc/admin.users.list', true],
  ['/api/trpc/foo,admin.users.list.png', true],
  ['/api/users/avatar.webp', true],
  ['/api/uploads', true],
  ['/api/auth/session', true],
  ['/kfactory-workflow-approval', true],
  ['/admin/users', true],
  ['/admin/users/x.png', true],
  ['/admin/api/users/avatar.webp', true],
  ['/logo.png', false],
  ['/%61dmin/users/x.png', true],
  ['/%61dmin/users', true],
  ['/%61pi/trpc/admin.users.list', true],
  ['/api/%74rpc/admin.users.list', true],
  ['/foo%20bar.png', true],
  ['/favicon.ico', false],
  ['/favicon.ico.bak', true],
  ['/favicon.ico/%2e%2e/admin', true],
  ['/faviconXico', true],
  ['/_next/static/chunk.js', false],
  ['/_next/static/%2e%2e/%2e%2e/admin/users', true],
  ['/_next/image?url=%2Flogo.png', false],
  ['/_next/image/%2e%2e/%2e%2e/admin/users', true],
  // Public avatar asset route (owns its own CSP and avoids Set-Cookie / generic app CSP).
  ['/api/avatars', false],
  ['/api/avatars/', false],
  ['/api/avatars/12345678-1234-4234-8234-123456789abc', false],
  // AI Gateway `beforeFiles` rewrite sources (ai-gateway-rewrites.mjs).
  ['/api/gateway', false],
  ['/api/gateway/', false],
  ['/api/gateway/v1/chat/completions', false],
  ['/api/gateway/typesafe/v1/systemone', false],
  ['/api/gateway/v1/models', false],
  ['/api/openrouter', false],
  ['/api/openrouter/v1/chat/completions', false],
  ['/api/openrouter/chat/completions', false],
  ['/api/organizations/org-1/models', false],
  ['/api/organizations/org-1/models/', false],
  ['/api/organizations/org-1/models/validate', false],
  ['/api/organizations/org-1/models/validate/', false],
  ['/api/organizations/12345678-1234-4234-8234-123456789abc/policy/permission', false],
  ['/api/organizations/12345678-1234-4234-8234-123456789abc/policy/permission/', false],
  ['/api/organizations/org-1/policy/permission?os=macos', false],
  ['/api/organizations/org-1/policy/permission?source=vscode', false],
  ['/api/organizations/org-1/policy', true],
  ['/api/organizations/org-1/policy/permission/extra', true],
  ['/api/organizations/org-1/policy/permission-other', true],
  ['/api/organizations/org-1/policy/permissions', true],
  ['/api/organizations/org-1/policy/%70ermission', true],
  ['/api/organizations/org%2F..%2Fadmin/policy/permission', true],
  ['/api/organizations//policy/permission', true],
  ['/api/organizations/org-1/modes', true],
  // Machine-to-machine API routes.
  ['/api/internal', false],
  ['/api/internal/health', false],
  ['/api/cron', false],
  ['/api/cron/nightly', false],
  ['/api/webhooks', false],
  ['/api/webhooks/github', false],
  ['/api/stripe/webhook', false],
  ['/api/stripe/webhook/', false],
  ['/api/up', false],
  ['/api/up/', false],
  // Server-to-server webhooks, cron, and health/liveness probes.
  ['/api/chat/webhooks/slack', false],
  ['/api/chat/webhooks/slack/events', false],
  ['/api/chat/webhooks/', false],
  ['/api/discord/gateway', false],
  ['/api/discord/gateway/', false],
  ['/api/kilo-pass/apple/notifications', false],
  ['/api/kilo-pass/apple/notifications/', false],
  ['/api/kilo-pass/play/notifications', false],
  ['/api/kilo-pass/play/notifications/', false],
  ['/api/auth/apple-notifications', false],
  ['/api/auth/apple-notifications/', false],
  ['/api/code-reviews/up', false],
  ['/api/models/up', false],
  ['/api/models/live', false],
  ['/api/cloud-agent/dispatch-health', false],
  ['/discord/webhook', false],
  ['/discord/webhook/', false],
  // Query strings do not affect matching.
  ['/api/models/live?probe=1', false],
  ['/api/models/live?probe=%20', false],
  ['/api/gateway/v1/models?x=1', false],
  ['/discord/webhook?token=abc', false],
  // Existing exclusions stay excluded even with an editor `source` query.
  ['/api/webhooks/github?source=vscode', false],
  ['/api/gateway/v1/models?source=vscode', false],
  ['/api/models/up?source=vscode', false],
  // Hot non-browser API routes: excluded, but `?source=` re-enables the proxy
  // (for `withKiloEditorCookie`) on these paths only.
  ...HOT_NON_BROWSER_API_PATHS.flatMap(path => [
    [path, false] as const,
    [`${path}/`, false] as const,
    [`${path}?foo=1&bar=%20`, false] as const,
    [`${path}?foo=%20`, false] as const,
    [`${path}?source=vscode`, true] as const,
    [`${path}?foo=1&source=vscode`, true] as const,
    [`${path}?source=`, false] as const,
  ]),
  ['/site.webmanifest', false],
  ['/site.webmanifest?foo=1&bar=%20', false],
  ['/site.webmanifest?foo=%20', false],
  ['/site.webmanifest?source=vscode', true],
  ['/site.webmanifest?foo=1&source=vscode', true],
  ['/site.webmanifest?source=', false],
  ['/site.webmanifest/', true],
  ['/site.webmanifest.bak', true],
  ['/site%2ewebmanifest', true],
  // Percent-encoded paths never take a bypass, even under excluded prefixes.
  ['/api/gateway/%2e%2e/%2e%2e/admin/users', true],
  ['/api/internal/%2e%2e/trpc/admin.users.list', true],
  ['/api/chat/webhooks/%2e%2e/admin', true],
  ['/api/organizations/org%2F..%2Fadmin/models', true],
  ['/api/avatars/%2e%2e/admin', true],
  ['/api/%70rofile', true],
  ['/api/profile/%2e%2e/admin', true],
  ['/discord/%77ebhook', true],
  ['/discord/webhook%2F..%2Fadmin', true],
  // Strict boundaries: prefix-adjacent and non-rewrite routes still run.
  ['/api/chat/webhooks-other', true],
  ['/api/chat/link-account', true],
  ['/api/discord/bot-consent', true],
  ['/api/discord/gateway-other', true],
  ['/api/discord/gateway/extra', true],
  ['/api/kilo-pass/apple/notifications/extra', true],
  ['/api/kilo-pass/play/notifications-other', true],
  ['/api/auth/apple-notifications-extra', true],
  ['/api/auth/session', true],
  ['/api/auth/callback/apple', true],
  ['/api/code-reviews/up-other', true],
  ['/api/profile/usage', true],
  ['/api/profile/redeem-promocode', true],
  ['/api/marketplace/unknown', true],
  ['/api/marketplace/agents/extra', true],
  ['/api/kilo-chat/token/extra', true],
  ['/api/upload-cli-session-blob-v2-other', true],
  ['/api/models/stats/model-name', true],
  ['/api/models/stats-other', true],
  ['/api/cloud-agent/dispatch-health-other', true],
  ['/discord/webhook-other', true],
  ['/discord/webhook/extra', true],
  ['/api/avatars-other', true],
  ['/api/gateway-other', true],
  ['/api/gateway-other/v1/models', true],
  ['/api/openrouter-other', true],
  ['/api/internal-other', true],
  ['/api/cron-other', true],
  ['/api/webhooks-other', true],
  ['/api/up-other', true],
  ['/api/stripe/webhook-extra', true],
  ['/api/organizations/org-1/user-tokens', true],
  ['/api/organizations/org-1/models-other', true],
  ['/api/organizations/org-1/models/extra', true],
  // Exact kiloPass.getState tRPC exclusion: a comma batch, an encoded
  // spelling, or a suffix-adjacent route must never take the bypass, so an
  // admin procedure batched with it still runs the proxy edge guards.
  ['/api/trpc/kiloPass.getState,admin.users.list', true],
  ['/api/trpc/admin.users.list,kiloPass.getState', true],
  ['/api/trpc/kiloPass%2EgetState', true],
  ['/api/trpc/kiloPass.getStateX', true],
  ['/api/trpc/kiloPass.getState/extra', true],
  // Exact activeSessions.list tRPC exclusion: same invariants as above.
  ['/api/trpc/activeSessions.list,admin.users.list', true],
  ['/api/trpc/admin.users.list,activeSessions.list', true],
  ['/api/trpc/activeSessions%2Elist', true],
  ['/api/trpc/activeSessions.listOther', true],
  ['/api/trpc/activeSessions.listX', true],
  ['/api/trpc/activeSessions.list/extra', true],
  // Exact cliSessionsV2.getSessionMessagesPage tRPC exclusion: same
  // invariants as above.
  ['/api/trpc/cliSessionsV2.getSessionMessagesPage,admin.users.list', true],
  ['/api/trpc/admin.users.list,cliSessionsV2.getSessionMessagesPage', true],
  ['/api/trpc/cliSessionsV2%2EgetSessionMessagesPage', true],
  ['/api/trpc/cliSessionsV2.getSessionMessagesPageX', true],
  ['/api/trpc/cliSessionsV2.getSessionMessagesPage/extra', true],
  ['/api/trpc/cliSessionsV2.getOther', true],
  ['/api/trpc/cliSessionsV2.getSessionMessagesPage?source=vscode', true],
  // Exact Cloud Agent read tRPC exclusions: batch queries skip, `?source=`
  // re-enables, comma batches and encoded spellings run the proxy.
  ...CLOUD_AGENT_READ_PATHS.flatMap(path => [
    [`${path}?batch=1&input=%7B%7D`, false] as const,
    [`${path}?batch=1&input=%7B%7D&source=vscode`, true] as const,
    [`${path},admin.users.list`, true] as const,
    [`/api/trpc/admin.users.list,${path.slice('/api/trpc/'.length)}`, true] as const,
    [path.replace(/\./g, '%2E'), true] as const,
  ]),
  // Exact hot non-admin tRPC exclusions: batches, encoded spellings, and
  // prefix-adjacent routes still run the proxy.
  ...HOT_TRPC_PATHS.flatMap(path => [
    [`${path},admin.users.list`, true] as const,
    [`/api/trpc/admin.users.list,${path.slice('/api/trpc/'.length)}`, true] as const,
    [path.replace(/\./g, '%2E'), true] as const,
    [`${path}X`, true] as const,
    [`${path}/extra`, true] as const,
  ]),
  // Exact users/notifications exclusion: boundary and encoded routes still run.
  ['/api/users/notifications/extra', true],
  ['/api/users/notifications-other', true],
  ['/api/users/%6Eotifications', true],
  ['/api/users', true],
  ['/api/users/notifications?source=vscode', true],
  // Exact cloud-agent-next/balance exclusion: boundary and sibling routes still run.
  ['/api/cloud-agent-next/balance-other', true],
  ['/api/cloud-agent-next/balance/extra', true],
  ['/api/cloud-agent-next/write-admission', true],
  ['/api/cloud-agent-next/balance?source=vscode', true],
];

describe('proxy matcher', () => {
  test.each(MATCHER_CASES)('%s runs the proxy: %s', (pathname, expected) => {
    expect(proxyMatcherMatches(pathname)).toBe(expected);
  });

  test('accepts the query separately from the pathname', () => {
    expect(proxyMatcherMatches('/api/profile', '?source=vscode')).toBe(true);
    expect(proxyMatcherMatches('/api/profile', '?source=&source=vscode')).toBe(true);
    expect(proxyMatcherMatches('/api/profile', '?source=vscode&source=')).toBe(true);
    expect(proxyMatcherMatches('/api/profile', 'foo=1')).toBe(false);
    expect(proxyMatcherMatches('/api/webhooks/github', '?source=vscode')).toBe(false);
  });

  test('compiled config.matcher entries agree with proxyMatcherMatches', () => {
    for (const [pathname, expected] of MATCHER_CASES) {
      const compiledMatches = unstable_doesMiddlewareMatch({
        config,
        url: `http://localhost${pathname}`,
      });
      expect({ pathname, compiledMatches }).toEqual({ pathname, compiledMatches: expected });
      expect(proxyMatcherMatches(pathname)).toBe(compiledMatches);
    }
  });

  test('the proxy matcher keeps an API batch whatever its extension', () => {
    const apiBatch = new NextRequest('http://localhost/api/trpc/foo,admin.users.list.png');
    expect(apiBatch.nextUrl.pathname).toBe('/api/trpc/foo,admin.users.list.png');
    expect(proxyMatcherMatches(apiBatch.nextUrl.pathname)).toBe(true);
    expect(config.matcher[0]).not.toBe('/api/:path*');
  });

  test('the proxy config keeps the expected matcher entries', () => {
    expect(config.matcher).not.toContain('/api/:path*');
    expect(config.matcher).toContain('/admin/:path*');
  });

  test('AI Gateway, M2M, S2S, and hot non-browser exclusions appear in both matcher entries', () => {
    const [apiEntry, , catchAllEntry] = config.matcher;
    for (const fragment of [
      'avatars(?:/[^%]*)?$',
      'gateway(?:/[^%]*)?$',
      'openrouter(?:/[^%]*)?$',
      'organizations/[^/%]+/(?:models(?:/validate)?|policy/permission)/?$',
      'internal(?:/[^%]*)?$',
      'cron(?:/[^%]*)?$',
      'webhooks(?:/[^%]*)?$',
      'stripe/webhook/?$',
      'up/?$',
      'chat/webhooks(?:/[^%]*)?$',
      'discord/gateway/?$',
      'kilo-pass/(?:apple|play)/notifications/?$',
      'auth/apple-notifications/?$',
      'code-reviews/up/?$',
      'models/(?:up|live)/?$',
      'cloud-agent/dispatch-health/?$',
      'profile(?:/balance)?/?$',
      'marketplace/(?:agents|mcps|modes|plugins|skills)/?$',
      'defaults/?$',
      'user/?$',
      'kilo-chat/(?:event-)?token/?$',
      'upload-cli-session-blob-v2/?$',
      'models/stats/?$',
      'users/notifications/?$',
      'cloud-agent-next/balance/?$',
      'trpc/kiloPass\\.getState/?$',
      'trpc/activeSessions\\.list/?$',
      'trpc/cliSessionsV2\\.getSessionMessagesPage/?$',
      'trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)/?$',
      'trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts)/?$',
    ]) {
      expect(apiEntry).toContain(fragment);
      expect(catchAllEntry).not.toContain(`api/${fragment}`);
    }
    expect(catchAllEntry).toContain('|api/|');
    expect(apiEntry).not.toContain('discord/webhook');
    expect(catchAllEntry).toContain('discord/webhook/?$');
    expect(apiEntry).not.toContain('site\\.webmanifest');
    expect(catchAllEntry).toContain('site\\.webmanifest$');
    expect(config.matcher[3]).toEqual({
      source:
        '/((?:api/(?:profile(?:/balance)?|marketplace/(?:agents|mcps|modes|plugins|skills)|defaults|user|kilo-chat/(?:event-)?token|upload-cli-session-blob-v2|models/stats|users/notifications|cloud-agent-next/balance|trpc/kiloPass\\.getState|trpc/activeSessions\\.list|trpc/cliSessionsV2\\.getSessionMessagesPage|trpc/(?:organizations\\.)?cloudAgentNext\\.(?:getWorktreeChanges|getBackgroundActivity|getAgentBoard)|trpc/(?:codingPlans\\.listSubscriptions|usageAnalytics\\.get(?:Summary|Table|BenchmarkCharges|Timeseries|Breakdown|Coverage|Dashboard)|activeSessions\\.(?:createWebTicket|widgetCredential|listInstances)|kiloclaw\\.getStatus|cliSessionsV2\\.(?:getSessionDiff|list|workspaceSummaries|getWithRuntimeState|get)|organizations\\.list|user\\.getMe|workspaceFolders\\.grantStatus|byok\\.list|modelPreferences\\.get|agentBriefing\\.(?:preferences|list)|maintenance\\.active|agentProfiles\\.list|user\\.getMyPushTokens|cloudAgentNext\\.(?:getSessionMessagesPage|getSession)|todos\\.items\\.forSession|userExports\\.uiAccess|computeBilling\\.sessionCharges|openAiChatGpt\\.status|credits\\.getMobileStoreProducts))/?|site\\.webmanifest)$)',
      has: [{ type: 'query', key: 'source' }],
    });
  });
});

describe('proxy editor cookie on hot non-browser paths', () => {
  const event = {} as NextFetchEvent;
  const cookiePaths = [...HOT_NON_BROWSER_API_PATHS, '/site.webmanifest'];

  async function run(pathname: string) {
    const request = Object.assign(new NextRequest(`http://localhost:3000${pathname}`), {
      nextauth: { token: null },
    });
    return proxy(request, event);
  }

  test.each(cookiePaths)('sets the editor cookie on %s?source=vscode', async pathname => {
    const response = await run(`${pathname}?source=vscode`);
    const cookies = response?.headers.getSetCookie() ?? [];
    expect(cookies.some(cookie => cookie.startsWith(`${EDITOR_SOURCE_COOKIE_NAME}=vscode`))).toBe(
      true
    );
  });

  test.each(cookiePaths)('writes no editor cookie for empty source on %s', async pathname => {
    const response = await run(`${pathname}?source=`);
    expect(response?.headers.getSetCookie() ?? []).toEqual([]);
  });
});

describe('proxy CSP on self-contained UTS HTML routes', () => {
  const event = {} as NextFetchEvent;
  const priorCspMode = process.env.CSP_MODE;

  beforeEach(() => {
    process.env.CSP_MODE = 'enforce';
  });

  afterEach(() => {
    if (priorCspMode === undefined) delete process.env.CSP_MODE;
    else process.env.CSP_MODE = priorCspMode;
  });

  async function run(
    pathname: string,
    method: 'GET' | 'POST' = 'GET',
    headers: Record<string, string> = {}
  ) {
    const request = Object.assign(
      new NextRequest(`http://localhost:3000${pathname}`, { method, headers }),
      { nextauth: { token: null } }
    );
    return proxy(request, event);
  }

  test.each([
    '/api/auth/pending-link/complete',
    '/api/auth/pending-link/complete/',
    '/api/%61uth/pending-link/complete',
    '/api/auth/uts/start',
    '/api/auth/uts/start/',
    '/api/auth/uts/reset-browser',
    '/api/auth/uts/reset-browser/',
    '/api/auth/uts/callback',
    '/api/auth/uts/callback/',
    '/api/auth/uts/sso/initiate',
    '/api/auth/uts/sso/initiate/',
    '/api/auth/uts/reset-browser///',
    '/pages-auth',
    '/pages-auth/',
    '/kfactory-auth',
    '/kfactory-auth/?resume=fixture',
    '/api/auth/callback/google',
    '/api/auth/callback/google/',
    '/api/auth/callback',
    '/api/auth/%63allback/google',
    '/api/%61uth/callback/google',
    '/api/%61uth/uts/start',
    '/api/%61uth/uts/reset-browser',
    '/pages-%61uth',
  ])('skips generic CSP, X-Frame-Options and Referrer-Policy on %s', async pathname => {
    const response = await run(pathname);
    expect(response?.headers.get('content-security-policy')).toBeNull();
    expect(response?.headers.get('content-security-policy-report-only')).toBeNull();
    expect(response?.headers.get('x-frame-options')).toBeNull();
    expect(response?.headers.get('referrer-policy')).toBeNull();
  });

  test('skips generic CSP, X-Frame-Options and Referrer-Policy on a browser POST callback (Apple form_post)', async () => {
    const response = await run('/api/auth/callback/apple', 'POST', {
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      accept: 'text/html',
    });
    expect(response?.headers.get('content-security-policy')).toBeNull();
    expect(response?.headers.get('content-security-policy-report-only')).toBeNull();
    expect(response?.headers.get('x-frame-options')).toBeNull();
    expect(response?.headers.get('referrer-policy')).toBeNull();
  });

  test('keeps the generic CSP on a credential fetch POST callback', async () => {
    const response = await run('/api/auth/callback/credentials', 'POST', {
      'sec-fetch-mode': 'cors',
      accept: 'application/json',
    });
    expect(response?.headers.get('content-security-policy')).toBeTruthy();
  });

  test.each([
    '/api/auth/uts/session',
    '/api/auth/session',
    '/api/auth/csrf',
    '/api/auth/providers',
    '/api/trpc/foo',
    '/profile',
    '/users/sign_in',
    '/kfactory-workflow-approval-other',
    '/factory-auth',
    '/factory-workflow-approval',
    '/api/factory-auth/access',
    '/api/auth/factory/workflow-approval',
    '/api/internal/factory/workflow-approval',
  ])(
    'applies generic X-Frame-Options and Referrer-Policy on non-HTML-auth route %s',
    async pathname => {
      const response = await run(pathname);
      expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    }
  );

  test.each([
    '/s/abc',
    '/s',
    '/auth/verify-magic-link',
    '/api/kfactory-auth/access',
    '/api/kfactory-auth/exchange/',
    '/api/kfactory-auth/ready',
  ])('preserves no-referrer and SAMEORIGIN on %s', async pathname => {
    const response = await run(pathname);
    expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response?.headers.get('referrer-policy')).toBe('no-referrer');
  });

  test('preserves DENY framing on /app-shell/handoff/continue', async () => {
    const response = await run('/app-shell/handoff/continue');
    expect(response?.headers.get('x-frame-options')).toBe('DENY');
    expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  test.each(['/kfactory-workflow-approval', '/kfactory-workflow-%61pproval/?request=fixture'])(
    'uses same-origin referrers on %s',
    async pathname => {
      const response = await run(pathname);
      expect(response?.headers.get('referrer-policy')).toBe('same-origin');
      expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(response?.headers.get('content-security-policy')).toContain("default-src 'self'");
    }
  );

  test.each([
    '/api/auth/uts/session',
    '/api/auth/session',
    '/api/auth/csrf',
    '/api/auth/providers',
    '/api/trpc/foo',
    '/profile',
    '/users/sign_in',
  ])('keeps the generic CSP on %s', async pathname => {
    const response = await run(pathname);
    expect(response?.headers.get('content-security-policy')).toContain("default-src 'self'");
  });
});
