/**
 * Single source of truth for REST / Cloudflare Worker to tRPC + Kilo MCP parity.
 *
 * Every non-auto-excluded Next.js API route under `apps/web/src/app/api` and every
 * route-exposing Cloudflare Worker under `services/` must be classified here:
 * - `covered`: agent-accessible capability already exposed through live `rootRouter`
 *   procedures that are NOT denylisted in `mcp-catalog-policy.ts`.
 * - `excluded`: intentionally outside tRPC / Kilo MCP with a typed reason and rationale.
 * - `pending`: grandfathered backlog of agent-safe capabilities queued for tRPC parity
 *   (grouped by `resourceGroup`). New routes must NOT be added as `pending`; expose them
 *   through tRPC (`covered`) or document an explicit `excluded` reason.
 *
 * Enforced in CI by `apps/web/src/routers/trpc-parity-manifest.test.ts`.
 */

export const AUTO_EXCLUDED_WEB_API_PREFIXES = [
  'cron/',
  'internal/',
  'auth/',
  'trpc/',
  'dev/',
] as const;

export type TrpcParityExclusionReason =
  | 'webhook'
  | 'oauth_redirect'
  | 'binary_or_stream'
  | 'sensitive_native_only'
  | 'metered_proxy'
  | 'deprecated_eol'
  | 'public_static'
  | 'internal_or_infra';

export type WorkerBridgeStrategy = 'shared_package' | 'thin_trpc_proxy';

export type WebApiParityEntry =
  | {
      readonly status: 'covered';
      readonly procedures: readonly [string, ...string[]];
      readonly note?: string;
    }
  | {
      readonly status: 'excluded';
      readonly reason: TrpcParityExclusionReason;
      readonly rationale: string;
    }
  | {
      readonly status: 'pending';
      readonly resourceGroup: string;
      readonly note: string;
    };

export type WorkerApiParityEntry =
  | {
      readonly service: string;
      readonly routes: readonly [string, ...string[]];
      readonly status: 'covered';
      readonly procedures: readonly [string, ...string[]];
      readonly note?: string;
    }
  | {
      readonly service: string;
      readonly routes: readonly [string, ...string[]];
      readonly status: 'excluded';
      readonly reason: TrpcParityExclusionReason;
      readonly rationale: string;
    }
  | {
      readonly service: string;
      readonly routes: readonly [string, ...string[]];
      readonly status: 'pending';
      readonly resourceGroup: string;
      readonly bridgeStrategy: WorkerBridgeStrategy;
      readonly note: string;
    };

export const WEB_API_TRPC_PARITY: Readonly<Record<string, WebApiParityEntry>> = {
  '/api/account/devices': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Browser-session UTS credential grant management; sensitive credential lifecycle.',
  },
  '/api/account/devices/[grantId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Browser-session UTS credential grant revocation; sensitive credential lifecycle.',
  },
  '/api/account/pats': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints and lists personal access tokens; credential issuance stays out of MCP.',
  },
  '/api/account/pats/[keyId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Revokes personal access tokens via browser-session credential management.',
  },
  '/api/app/min-version': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Native client minimum-version bootstrap metadata check.',
  },
  '/api/auto-routing/custom-routers': {
    status: 'covered',
    procedures: ['autoRouting.listCustomRouters', 'autoRouting.createCustomRouter'],
    note: 'Shared core under @/lib/auto-routing-custom-routers backs both REST and tRPC.',
  },
  '/api/auto-routing/custom-routers/[scope]/[slug]': {
    status: 'covered',
    procedures: [
      'autoRouting.getCustomRouter',
      'autoRouting.updateCustomRouter',
      'autoRouting.deleteCustomRouter',
    ],
    note: 'Shared core under @/lib/auto-routing-custom-routers backs both REST and tRPC.',
  },
  '/api/auto-routing/custom-routers/[scope]/[slug]/client-entries': {
    status: 'covered',
    procedures: ['autoRouting.registerClientEntry', 'autoRouting.removeClientEntry'],
    note: 'Shared core under @/lib/auto-routing-custom-routers backs both REST and tRPC.',
  },
  '/api/auto-routing/mode': {
    status: 'covered',
    procedures: ['autoRouting.getMode', 'autoRouting.setMode'],
    note: 'Thin tRPC proxy shares the auto-routing-admin-client and contracts with REST.',
  },
  '/api/auto-routing/platform-measurements': {
    status: 'covered',
    procedures: ['autoRouting.getPlatformMeasurements'],
    note: 'Shared platform measurements read over @/lib/auto-routing-custom-routers.',
  },
  '/api/avatars/[id]': {
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale: 'Streams binary user avatar images directly to clients.',
  },
  '/api/billing/update-email': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Rejects Authorization headers; browser-session-only Stripe billing email update.',
  },
  '/api/chaos-auth/exchange': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Cross-origin identity code exchange for the Kilo Chaos platform; requires an STS workload credential.',
  },
  '/api/chat/link-account': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'Interactive browser consent and redirect flow for linking chat bot accounts.',
  },
  '/api/chat/webhooks/[platform]': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound third-party chat platform webhook receiver.',
  },
  '/api/chrome-devtools': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Static Chrome DevTools well-known JSON descriptor.',
  },
  '/api/claw/openclaw-export': {
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale: 'Streams large binary workspace archive downloads.',
  },
  '/api/cloud-agent-next/balance': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Internal service-token balance validation and deduction endpoint for Cloud Agent.',
  },
  '/api/cloud-agent-next/sessions/stream-ticket': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints short-lived WebSocket/SSE stream tickets for live client connections.',
  },
  '/api/cloud-agent-next/token': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints short-lived Cloud Agent worker bearer credentials.',
  },
  '/api/cloud-agent-next/write-admission': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Internal write-admission check called by Cloud Agent runtime.',
  },
  '/api/cloud-agent/dispatch-health': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Bearer-secret health probe for Cloud Agent dispatch.',
  },
  '/api/code-indexing/delete': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Code indexing is disabled and codeIndexing.* is denylisted in mcp-catalog-policy.',
  },
  '/api/code-indexing/enabled': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Code indexing is disabled and codeIndexing.* is denylisted in mcp-catalog-policy.',
  },
  '/api/code-indexing/manifest': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Code indexing is disabled and codeIndexing.* is denylisted in mcp-catalog-policy.',
  },
  '/api/code-indexing/search': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Code indexing is disabled and codeIndexing.* is denylisted in mcp-catalog-policy.',
  },
  '/api/code-indexing/upsert-by-file': {
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale: 'Disabled code-indexing binary file upload endpoint.',
  },
  '/api/code-reviews/up': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Bearer-secret uptime probe for code reviews.',
  },
  '/api/defaults': {
    status: 'pending',
    resourceGroup: 'models-stats-and-defaults',
    note: 'Expose global default model IDs via models tRPC router sharing auto-model constants.',
  },
  '/api/device-auth/codes': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Device OAuth login code issuance flow.',
  },
  '/api/device-auth/codes/[code]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Device OAuth login code polling and cancellation flow.',
  },
  '/api/device-auth/token': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Device OAuth token exchange credential issuer.',
  },
  '/api/device-auth/tokens': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Device OAuth credential issuance endpoint.',
  },
  '/api/discord/bot-consent': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'Interactive browser consent and redirect flow for Discord bot authorization.',
  },
  '/api/discord/gateway': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Internal provider gateway endpoint for Discord bot integration.',
  },
  '/api/docs': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Serves Swagger UI HTML documentation page.',
  },
  '/api/exa/[...path]': {
    status: 'excluded',
    reason: 'metered_proxy',
    rationale: 'Metered, billable first-party user/org HTTP proxy to upstream Exa search API.',
  },
  '/api/foreign-rsc': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale:
      'Next.js beforeFiles rewrite target returning 204 for cross-origin foreign RSC requests.',
  },
  '/api/kfactory-auth/access': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale:
      'Loopback-only KFactory server call that rechecks a local login and organization access.',
  },
  '/api/kfactory-auth/exchange': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Loopback-only exchange of a one-time browser handoff for a local KFactory login.',
  },
  '/api/kfactory-auth/ready': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Authenticated loopback-only readiness probe for local KFactory sign-in.',
  },
  '/api/kfactory/content/[versionId]': {
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale:
      'Owner-scoped private content download in the personal KFactory API; not a tRPC/MCP capability.',
  },
  '/api/kfactory/configurations': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory configuration API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/configurations/[configurationId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory configuration read and edit API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/configurations/[configurationId]/journal': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory configuration journal API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/configurations/[configurationId]/profile': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory profile binding API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/configurations/[configurationId]/publish': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory profile publication API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/configurations/[configurationId]/revisions/[revisionId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped immutable KFactory configuration revision read authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task create and list API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task read and edit API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/journal': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task journal API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/preview': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task preview API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/revisions/[revisionId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped immutable KFactory task revision read authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/documents': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory document create and list API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/documents/[documentId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory document read and edit API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/documents/[documentId]/retire': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory document retirement API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped immutable KFactory document revision read authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download': {
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale:
      'Owner-scoped personal KFactory document revision download authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/instructions/[versionId]': {
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale: 'Binary download endpoint for KFactory instruction artifacts.',
  },
  '/api/impact-advocate/token': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints signed Impact Advocate referral widget token for browser UI.',
  },
  '/api/kfactory/tasks/[taskId]/messages': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task message create and list API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/messages/[messageId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task message read API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/assertions': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task and unit assertion API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/transitions': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory task and unit transition and readiness API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/integrations/[platform]/callback': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'OAuth callback redirect handler for platform integrations.',
  },
  '/api/integrations/[platform]/connect': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'OAuth initiation redirect handler for platform integrations.',
  },
  '/api/integrations/github/callback': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'GitHub App installation OAuth callback redirect handler.',
  },
  '/api/integrations/github/connection/callback': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'GitHub connection OAuth callback redirect handler.',
  },
  '/api/integrations/github/user-connect/callback': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'GitHub user-connect OAuth callback redirect handler.',
  },
  '/api/integrations/google/callback': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'Google OAuth callback redirect handler.',
  },
  '/api/integrations/google/connect': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'Google OAuth initiation redirect handler.',
  },
  '/api/integrations/google/disconnect': {
    status: 'excluded',
    reason: 'oauth_redirect',
    rationale: 'Browser redirect flow disconnecting Google OAuth integration.',
  },
  '/api/kfactory/tasks/[taskId]/artifacts': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact publication and list API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/artifacts/[publicationId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact publication read API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/accept': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact acceptance API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/withdraw': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact acceptance withdrawal API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/consumers': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact consumer drift and consumption receipt API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/consumptions': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact consumption receipt list API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact consumption receipt read API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]/acknowledge': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory artifact drift acknowledgment API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/context-links': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory non-scheduling context link create and list API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/context-links/[linkId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory non-scheduling context link read API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/handoffs': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory unit handoff publish, supersede and list API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/handoffs/[handoffId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory unit handoff revision read API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/revisions/[revisionId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory unit handoff exact revision read API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kfactory/tasks/[taskId]/units/[unitId]/discovery': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Owner-scoped personal KFactory unit result, dependency and revision discovery API authenticated by personal credentials; not a tRPC/MCP capability.',
  },
  '/api/kilo-chat/event-token': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints browser-session subscription credential for realtime chat events.',
  },
  '/api/kilo-chat/token': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Mints UTS kilo-chat:chat.use bearer token from live browser session; credential issuer stays out of MCP.',
  },
  '/api/kilo-pass/apple/notifications': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound Apple App Store Server Notifications webhook.',
  },
  '/api/kilo-pass/play/notifications': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound Google Play Real-time Developer Notifications webhook.',
  },
  '/api/kiloclaw/access-code': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints short-lived interactive pairing access codes.',
  },
  '/api/kiloclaw/google-credentials': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Dedicated KiloClaw setup CLI endpoint for uploading and sealing Google credentials.',
  },
  '/api/kiloclaw/status': {
    status: 'covered',
    procedures: ['kiloclaw.getStatus', 'organizations.kiloclaw.getStatus'],
  },
  '/api/legal/[document]': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Static privacy policy and terms of service document renderer.',
  },
  '/api/marketing-tags/gtm': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Serves Google Tag Manager browser JavaScript snippet.',
  },
  '/api/marketing-tags/impact': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Serves Impact browser tracking JavaScript snippet.',
  },
  '/api/marketplace/agents': {
    status: 'covered',
    procedures: ['marketplace.listAgents'],
  },
  '/api/marketplace/mcps': {
    status: 'covered',
    procedures: ['marketplace.listMcps'],
  },
  '/api/marketplace/modes': {
    status: 'covered',
    procedures: ['marketplace.listModes'],
  },
  '/api/marketplace/plugins': {
    status: 'covered',
    procedures: ['marketplace.listPlugins'],
  },
  '/api/marketplace/skills': {
    status: 'covered',
    procedures: ['marketplace.listSkills'],
  },
  '/api/mobile/widgets': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Uses read-only native Home widget credential audience explicitly barred from tRPC.',
  },
  '/api/mobile/widgets/push-token': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Native Home widget push-token registration tied to widget installation credential.',
  },
  '/api/models/live': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Simple liveness probe returning { live: true }.',
  },
  '/api/models/stats': {
    status: 'pending',
    resourceGroup: 'models-stats-and-defaults',
    note: 'Expose model statistics list via models tRPC router sharing model-stats-cache.',
  },
  '/api/models/stats/[slug]': {
    status: 'pending',
    resourceGroup: 'models-stats-and-defaults',
    note: 'Expose per-model statistics read via models tRPC router sharing model-stats-cache.',
  },
  '/api/models/up': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Bearer-secret uptime health probe for model analytics.',
  },
  '/api/native-remote/token': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints native remote session token from browser session.',
  },
  '/api/openapi.json': {
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Serves generated OpenAPI JSON specification document.',
  },
  '/api/organizations': {
    status: 'pending',
    resourceGroup: 'profile-and-promocodes',
    note: 'Expose MCP-callable organization list (organizations.list is guarded and rejects delegated MCP callers).',
  },
  '/api/organizations/[id]': {
    status: 'covered',
    procedures: ['organizations.withMembers'],
  },
  '/api/organizations/[id]/bot-keys': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints and manages organization service account keys via browser-session auth.',
  },
  '/api/organizations/[id]/bot-keys/[keyId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Rotates and revokes organization service account keys via browser-session auth.',
  },
  '/api/organizations/[id]/browser-policy': {
    status: 'covered',
    procedures: ['organizations.effectivePolicies.getBrowserPolicy'],
  },
  '/api/organizations/[id]/defaults': {
    status: 'covered',
    procedures: ['organizations.effectivePolicies.getDefaults'],
  },
  '/api/organizations/[id]/guardrails': {
    status: 'covered',
    procedures: ['organizations.effectivePolicies.getGuardrails'],
  },
  '/api/organizations/[id]/guardrails/mcp-connections': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Client guardrail telemetry ingestion paired with NATIVE_ONLY mcpGuardrails policy.',
  },
  '/api/organizations/[id]/modes': {
    status: 'covered',
    procedures: ['organizations.modes.list'],
  },
  '/api/organizations/[id]/oidc-policies': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Manages organization workload OIDC trust policies; authz/credential surface.',
  },
  '/api/organizations/[id]/oidc-policies/[policyId]': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Deletes organization workload OIDC trust policies; authz/credential surface.',
  },
  '/api/organizations/[id]/policy/permission': {
    status: 'covered',
    procedures: ['organizations.effectivePolicies.getPermissionPolicy'],
  },
  '/api/organizations/[id]/user-tokens': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Mints delegated organization user tokens; credential issuance stays out of MCP.',
  },
  '/api/pages-auth/exchange': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Cross-origin auth token exchange for Pages service.',
  },
  '/api/pages-auth/organization-members': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Internal Pages auth membership verification callback.',
  },
  '/api/private/users': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Admin-browser-session-only staff user lookup.',
  },
  '/api/profile': {
    status: 'pending',
    resourceGroup: 'profile-and-promocodes',
    note: 'Expose authenticated profile and organization clientContext read via user tRPC router.',
  },
  '/api/profile/balance': {
    status: 'covered',
    procedures: ['user.getBalance', 'user.getContextBalance'],
  },
  '/api/profile/redeem-promocode': {
    status: 'pending',
    resourceGroup: 'profile-and-promocodes',
    note: 'Expose self-service promotional code redemption via user tRPC router.',
  },
  '/api/profile/usage': {
    status: 'pending',
    resourceGroup: 'profile-and-promocodes',
    note: 'Expose profile usage query via user/usageAnalytics tRPC router sharing readProfileUsage.',
  },
  '/api/public/leaderboard-model-provider-usage': {
    status: 'covered',
    procedures: ['publicReports.getLeaderboardModelProviderUsage'],
  },
  '/api/public/leaderboard-model-usage': {
    status: 'covered',
    procedures: ['publicReports.getLeaderboardModelUsage'],
  },
  '/api/public/leaderboard-provider-race': {
    status: 'covered',
    procedures: ['publicReports.getLeaderboardProviderRace'],
  },
  '/api/public/oss-sponsors': {
    status: 'covered',
    procedures: ['publicReports.listOssSponsors'],
  },
  '/api/pylon/identity': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Browser-session-only HMAC identity token issuer for Pylon support widget.',
  },
  '/api/security-advisor/analyze': {
    status: 'excluded',
    reason: 'deprecated_eol',
    rationale:
      'End-of-life legacy plugin alias re-exporting /api/shell-security/analyze; authenticates, rate-limits, records scans, emits PostHog telemetry, and returns a static discontinuation notice.',
  },
  '/api/shell-security/analyze': {
    status: 'excluded',
    reason: 'deprecated_eol',
    rationale:
      'End-of-life first-party plugin shim; authenticates, rate-limits, records scan rows, emits PostHog telemetry, and returns a static discontinuation notice.',
  },
  '/api/sso/organizations': {
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale: 'Unauthenticated Turnstile-gated pre-login SSO discovery for sign-in UI.',
  },
  '/api/stripe/webhook': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound Stripe billing webhook receiver.',
  },
  '/api/up': {
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'Bearer-secret application uptime probe.',
  },
  '/api/upload-cli-session-blob-v2': {
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale: 'Binary CLI session blob upload endpoint.',
  },
  '/api/user': {
    status: 'pending',
    resourceGroup: 'profile-and-promocodes',
    note: 'Expose full ClientUser projection via user tRPC router (user.getMe returns only id, email, isAdmin).',
  },
  '/api/users/notifications': {
    status: 'pending',
    resourceGroup: 'user-notifications-feed',
    note: 'Expose active user notifications feed via user tRPC router sharing generateUserNotifications.',
  },
  '/api/webhooks/bitbucket/[integrationId]': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound Bitbucket integration webhook receiver.',
  },
  '/api/webhooks/github': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound GitHub App webhook receiver.',
  },
  '/api/webhooks/github-lite': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound GitHub Lite webhook receiver.',
  },
  '/api/webhooks/gitlab': {
    status: 'excluded',
    reason: 'webhook',
    rationale: 'Inbound GitLab integration webhook receiver.',
  },
};

export const WORKER_API_TRPC_PARITY: Readonly<Record<string, WorkerApiParityEntry>> = {
  'ai-attribution/tracking': {
    service: 'ai-attribution',
    routes: ['GET /attributions/whoami', 'POST /attributions/track'],
    status: 'covered',
    procedures: ['organizations.aiAttribution.whoami', 'organizations.aiAttribution.track'],
    note: 'Exposes organization-scoped AI attribution identity and tracking via the Worker admin proxy.',
  },
  'auto-routing/cli-eval': {
    service: 'auto-routing',
    routes: ['POST /v1/eval/plan', 'POST /v1/eval/case'],
    status: 'covered',
    procedures: ['autoRouting.customRouterEvalPlan', 'autoRouting.customRouterEvalCase'],
    note: 'Thin apps/web tRPC proxy mints a short-lived user token and forwards the canonical organization header to the Worker custom-router CLI eval routes.',
  },
  'auto-routing/cli-eval-paid': {
    service: 'auto-routing',
    routes: ['POST /v1/decide', 'POST /v1/eval/result'],
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Decide and eval-result charge the caller through classifier or judge usage, so autoRouting.customRouterDecide and autoRouting.customRouterEvalResult are withheld from the MCP catalog pending an in-app cost confirmation path.',
  },
  'cloud-agent-next/hosted-workspaces': {
    service: 'cloud-agent-next',
    routes: [
      'trpc:listHostedWorkspaces',
      'trpc:listHostedWorkspaceRepositories',
      'trpc:getHostedWorkspace',
      'trpc:getHostedWorkspaceStatus',
      'trpc:getHostedWorkspaceChanges',
      'trpc:refreshHostedWorkspaceChanges',
      'trpc:getHostedWorkspaceChangeFile',
      'trpc:getHostedWorkspacePullRequest',
      'trpc:refreshHostedWorkspacePullRequest',
      'trpc:getHostedWorkspacePullRequestFile',
      'trpc:listHostedSessions',
      'trpc:getHostedTurnResult',
    ],
    status: 'covered',
    procedures: [
      'cloudAgentNext.listHostedWorkspaces',
      'cloudAgentNext.getHostedWorkspace',
      'cloudAgentNext.getHostedWorkspaceStatus',
      'cloudAgentNext.getHostedWorkspaceChanges',
      'cloudAgentNext.refreshHostedWorkspaceChanges',
      'cloudAgentNext.getHostedWorkspaceChangeFile',
      'cloudAgentNext.getHostedWorkspacePullRequest',
      'cloudAgentNext.refreshHostedWorkspacePullRequest',
      'cloudAgentNext.getHostedWorkspacePullRequestFile',
      'cloudAgentNext.listHostedSessions',
      'cloudAgentNext.getHostedTurnResult',
      'organizations.cloudAgentNext.listHostedWorkspaces',
      'organizations.cloudAgentNext.listHostedWorkspaceRepositories',
      'organizations.cloudAgentNext.getHostedWorkspace',
      'organizations.cloudAgentNext.getHostedWorkspaceStatus',
      'organizations.cloudAgentNext.getHostedWorkspaceChanges',
      'organizations.cloudAgentNext.refreshHostedWorkspaceChanges',
      'organizations.cloudAgentNext.getHostedWorkspaceChangeFile',
      'organizations.cloudAgentNext.getHostedWorkspacePullRequest',
      'organizations.cloudAgentNext.refreshHostedWorkspacePullRequest',
      'organizations.cloudAgentNext.getHostedWorkspacePullRequestFile',
      'organizations.cloudAgentNext.listHostedSessions',
    ],
    note: 'Thin schema-validated tRPC proxies over cloud-agent-next hosted workspace and turn procedures; organizations.cloudAgentNext requires organizationId and listHostedWorkspaceRepositories is organization-only while getHostedTurnResult is personal-only.',
  },
  'cloud-agent-next/sessions-and-environments': {
    service: 'cloud-agent-next',
    routes: [
      'trpc:getSession',
      'trpc:prepareSession',
      'trpc:initiateFromKilocodeSessionV2',
      'trpc:buildEnvironment',
      'trpc:getEnvironmentBuildStatus',
      'trpc:getEnvironmentBuildLogs',
      'trpc:cancelEnvironmentBuild',
    ],
    status: 'covered',
    procedures: [
      'cloudAgentNext.getSession',
      'cloudAgentNext.prepareSession',
      'cloudAgentNext.initiateFromPreparedSession',
      'cloudEnvironments.build',
      'cloudEnvironments.buildStatus',
      'cloudEnvironments.buildLogs',
      'cloudEnvironments.cancelBuild',
    ],
  },
  'event-service/realtime': {
    service: 'event-service',
    routes: ['POST /connect-ticket', 'GET /connect'],
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale: 'Realtime WebSocket event stream and short-lived connection ticket endpoint.',
  },
  'kilo-chat/conversations-and-messages': {
    service: 'kilo-chat',
    routes: [
      'GET /v1/conversations',
      'POST /v1/conversations',
      'GET /v1/conversations/:id',
      'PATCH /v1/conversations/:id',
      'POST /v1/conversations/:id/leave',
      'POST /v1/conversations/:id/mark-read',
      'GET /v1/conversations/:conversationId/messages',
      'POST /v1/messages',
      'PATCH /v1/messages/:messageId',
      'DELETE /v1/messages/:messageId',
      'POST /v1/messages/:messageId/reactions',
      'DELETE /v1/messages/:messageId/reactions',
      'GET /v1/sandboxes/:sandboxId/bot-status',
      'GET /v1/conversations/:conversationId/conversation-status',
    ],
    status: 'pending',
    resourceGroup: 'kilo-chat-conversations-and-messages',
    bridgeStrategy: 'thin_trpc_proxy',
    note: 'Expose Kilo Chat conversations, messages, reactions, and status via apps/web kiloChat router proxying to services/kilo-chat with shared contracts.',
  },
  'kilo-mcp/server': {
    service: 'kilo-mcp',
    routes: ['POST /mcp', 'GET /.well-known/oauth-protected-resource/mcp'],
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale: 'The Kilo MCP server gateway itself.',
  },
  'kiloclaw/control-api': {
    service: 'kiloclaw',
    routes: ['GET /api/kiloclaw/status', 'GET /api/kiloclaw/config'],
    status: 'covered',
    procedures: [
      'kiloclaw.getStatus',
      'organizations.kiloclaw.getStatus',
      'kiloclaw.getConfig',
      'kiloclaw.gatewayStatus',
      'kiloclaw.fileTree',
    ],
  },
  'kiloclaw/instance-proxy': {
    service: 'kiloclaw',
    routes: ['ALL /i/:instanceId/*', 'ALL *'],
    status: 'excluded',
    reason: 'binary_or_stream',
    rationale:
      'Authenticated catch-all instance (/i/:instanceId/*) and root (*) HTTP/WebSocket reverse proxy to the user OpenClaw container runtime.',
  },
  'notifications/badges': {
    service: 'notifications',
    routes: ['GET /v1/badges', 'POST /v1/badges/mark-read'],
    status: 'pending',
    resourceGroup: 'notifications-badges',
    bridgeStrategy: 'thin_trpc_proxy',
    note: 'Expose unread badge counts and mark-read via user tRPC router proxying to services/notifications.',
  },
  'pages-output/hosted-output': {
    service: 'pages-output',
    routes: ['GET /*'],
    status: 'excluded',
    reason: 'public_static',
    rationale: 'Public static hosted Pages output domain.',
  },
  'pages/app-and-mcp': {
    service: 'pages',
    routes: ['POST /mcp', 'POST /api/tools', 'GET /*'],
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale:
      'Standalone stateful Pages application exposing its own dedicated MCP server (POST /mcp), tool endpoint, and browser sign-in.',
  },
  'pages-prod/app-and-mcp': {
    service: 'pages-prod',
    routes: ['POST /mcp', 'POST /api/tools', 'GET /*'],
    status: 'excluded',
    reason: 'internal_or_infra',
    rationale:
      'Production deployment of the standalone stateful Pages application exposing its own dedicated MCP server (POST /mcp), tool endpoint, and browser sign-in.',
  },
  'session-ingest/sessions': {
    service: 'session-ingest',
    routes: [
      'DELETE /api/session/:sessionId',
      'GET /api/session/:sessionId/export',
      'GET /api/session/:sessionId/messages',
      'GET /api/session/:sessionId/diff',
      'POST /api/session/:sessionId/title',
      'POST /api/session/:sessionId/unshare',
      'GET /api/sessions/active',
      'GET /api/instances/active',
    ],
    status: 'covered',
    procedures: [
      'cliSessionsV2.list',
      'cliSessionsV2.get',
      'cliSessionsV2.delete',
      'cliSessionsV2.rename',
      'cliSessionsV2.getSessionMessages',
      'cliSessionsV2.getSessionMessagesPage',
      'cliSessionsV2.getSessionDiff',
      'cliSessionsV2.unshare',
      'activeSessions.list',
      'activeSessions.listInstances',
    ],
  },
  'session-ingest/scoped-roster-browser-only': {
    service: 'session-ingest',
    routes: ['GET /api/sessions/active/scoped'],
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Requires an interactive scoped UTS browser session (activeSessions.scopedRoster rejects non-interactive and delegated MCP callers).',
  },
  'session-ingest/share-guarded': {
    service: 'session-ingest',
    routes: ['POST /api/session/:sessionId/share'],
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Public session sharing maps to cliSessionsV2.share, which is intentionally guarded in GUARDED_MCP_TARGETS.',
  },
  'session-sync/sessions': {
    service: 'session-sync',
    routes: [
      'GET /v1/sessions/:id',
      'PUT /v1/sessions/:id',
      'DELETE /v1/sessions/:id',
      'POST /v1/sessions/:id/batches',
      'PUT /v1/sessions/:id/status',
      'GET /v1/sessions/:id/entities',
    ],
    status: 'covered',
    procedures: [
      'sessionSync.getState',
      'sessionSync.register',
      'sessionSync.delete',
      'sessionSync.applyBatch',
      'sessionSync.setStatus',
      'sessionSync.getEntities',
    ],
    note: 'Thin tRPC proxy over JSON session-sync routes; binary /blobs/:hash remains excluded.',
  },
  'webhook-agent-ingest/triggers-read-invoke-delete': {
    service: 'webhook-agent-ingest',
    routes: [
      'GET /api/triggers/user/:userId/:triggerId',
      'DELETE /api/triggers/user/:userId/:triggerId',
      'POST /api/triggers/user/:userId/:triggerId/invoke',
      'GET /api/triggers/user/:userId/:triggerId/requests',
      'GET /api/triggers/user/:userId/:triggerId/requests/:requestId',
      'GET /api/triggers/org/:orgId/:triggerId',
      'DELETE /api/triggers/org/:orgId/:triggerId',
      'POST /api/triggers/org/:orgId/:triggerId/invoke',
      'GET /api/triggers/org/:orgId/:triggerId/requests',
      'GET /api/triggers/org/:orgId/:triggerId/requests/:requestId',
    ],
    status: 'covered',
    procedures: [
      'webhookTriggers.list',
      'webhookTriggers.get',
      'webhookTriggers.delete',
      'webhookTriggers.invoke',
      'webhookTriggers.listRequests',
      'webhookTriggers.getRequestLogs',
    ],
  },
  'webhook-agent-ingest/inbound-and-callbacks': {
    service: 'webhook-agent-ingest',
    routes: [
      'ALL /inbound/user/:userId/:triggerId',
      'ALL /inbound/org/:orgId/:triggerId',
      'POST /api/callbacks/execution',
    ],
    status: 'excluded',
    reason: 'webhook',
    rationale:
      'Inbound third-party webhook trigger receivers and internal execution callback endpoint.',
  },
  'webhook-agent-ingest/triggers-write': {
    service: 'webhook-agent-ingest',
    routes: [
      'POST /api/triggers/user/:userId/:triggerId',
      'PUT /api/triggers/user/:userId/:triggerId',
      'POST /api/triggers/org/:orgId/:triggerId',
      'PUT /api/triggers/org/:orgId/:triggerId',
    ],
    status: 'excluded',
    reason: 'sensitive_native_only',
    rationale:
      'Webhook trigger create/update procedures (webhookTriggers.create, webhookTriggers.update) are intentionally guarded in GUARDED_MCP_TARGETS.',
  },
};

/**
 * Route-bearing Cloudflare Workers that are strictly internal S2S, telemetry ingest,
 * auth/token infrastructure, or inbound webhook relays (not user/org product APIs).
 */
export const INTERNAL_ONLY_WORKERS: Readonly<Record<string, string>> = {
  'audit-relay': 'Internal audit log ingestion relay.',
  'auto-routing-benchmark': 'Internal offline benchmark worker for auto-routing evaluation.',
  'code-review-infra': 'Internal code review infrastructure runner.',
  'git-token-service':
    'Internal POST-only /internal/* git provider credential proxy (GIT_TOKEN_LEGACY_AUDIENCES).',
  'gmail-push': 'Inbound Google Pub/Sub Gmail push webhook receiver.',
  'internal-read-proxy':
    'Internal STS-authenticated read proxy for Axiom, Sentry, PostHog, and DB.',
  'latency-ingest': 'Internal latency telemetry ingestion worker.',
  'model-eval-ingest': 'Internal model evaluation ingestion worker.',
  o11y: 'Internal observability ingestion worker.',
  'security-auto-analysis': 'Internal security auto-analysis pipeline worker invoked via tRPC.',
  'security-sync': 'Internal security finding sync worker invoked via tRPC.',
  sts: 'Internal Security Token Service (STS) credential broker.',
  'usage-ingest': 'Internal usage metering ingestion worker.',
  'user-data-export':
    'Internal STS-only export dispatch/download worker (userExports.* tRPC procedures intentionally refuse delegated MCP callers).',
  uts: 'Unified Token Service (UTS) OAuth/OIDC authorization server.',
  'uts-feed': 'Internal UTS revocation and session feed worker.',
};
