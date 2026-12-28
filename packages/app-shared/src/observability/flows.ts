/**
 * Canonical manifest of Tier-1 & Tier-2 critical product flows (Phase 1.1).
 *
 * Detectors join raw (route, procedure, refusal event) evidence against this
 * manifest to decide how much a failure matters: a zero-success signal on a
 * Tier-1 flow pages, the same shape off-manifest files a ticket. Adding a
 * flow is a manifest change here, never a detector change.
 */
import { z } from 'zod';

import { SurfaceSchema } from './signal';

export const FLOW_IDS = [
  'sign_in',
  'device_auth',
  'bot_link',
  'byok_connect',
  'checkout_topup',
  'session_create',
  'gateway_completion',
  'mobile_login',
  'org_switch',
] as const;
export const FlowIdSchema = z.enum(FLOW_IDS);
export type FlowId = z.infer<typeof FlowIdSchema>;

export const FlowTierSchema = z.union([z.literal(1), z.literal(2)]);
export type FlowTier = z.infer<typeof FlowTierSchema>;

/** Tier weights: Tier-1 flows page at detector thresholds, Tier-2 file tickets first. */
export const TIER_WEIGHTS: Record<FlowTier, number> = { 1: 10, 2: 5 };

export const CriticalFlowSchema = z
  .object({
    id: FlowIdSchema,
    tier: FlowTierSchema,
    weight: z.number().positive(),
    surfaces: z.array(SurfaceSchema).min(1),
    /** Route prefixes, already normalized (no query string). Prefix match. */
    routes: z.array(z.string().startsWith('/')).min(1),
    /** tRPC procedure paths (batch-expanded individual procedures). */
    trpcProcedures: z.array(z.string().min(1)),
    /** Server-emitted refusal / terminal-settled event names for this flow. */
    refusalEvents: z.array(z.string().min(1)),
    description: z.string().min(1),
  })
  .strict();
export type CriticalFlow = z.infer<typeof CriticalFlowSchema>;

function flow(input: Omit<CriticalFlow, 'weight'>): CriticalFlow {
  return CriticalFlowSchema.parse({ ...input, weight: TIER_WEIGHTS[input.tier] });
}

export const CRITICAL_FLOWS: readonly CriticalFlow[] = [
  flow({
    id: 'sign_in',
    tier: 1,
    surfaces: ['web', 'cli', 'vscode_extension', 'jetbrains'],
    routes: ['/api/auth/', '/signin', '/sign-in'],
    trpcProcedures: ['auth.signIn', 'auth.exchangeCode'],
    refusalEvents: ['sign_in_settled'],
    description: 'Interactive sign-in to an existing account.',
  }),
  flow({
    id: 'device_auth',
    tier: 1,
    surfaces: ['cli', 'vscode_extension', 'jetbrains', 'web'],
    routes: ['/device/', '/api/auth/device'],
    trpcProcedures: ['auth.deviceAuthorize', 'auth.devicePoll'],
    refusalEvents: ['device_auth_settled'],
    description: 'Device-code authorization for CLI and editor clients.',
  }),
  flow({
    id: 'bot_link',
    tier: 2,
    surfaces: ['web', 'bot'],
    routes: ['/github/link', '/api/github/link', '/slack/link', '/discord/link'],
    trpcProcedures: ['integrations.linkGithub', 'integrations.linkBot'],
    refusalEvents: ['bot_link_settled'],
    description: 'Linking an external bot or forge account to an organization.',
  }),
  flow({
    id: 'byok_connect',
    tier: 1,
    surfaces: ['web', 'mobile_ios', 'mobile_android'],
    routes: ['/settings/byok', '/api/byok/'],
    trpcProcedures: ['byok.connect', 'byok.validate'],
    refusalEvents: ['byok_connect_settled'],
    description: 'Connecting and validating a bring-your-own-key provider credential.',
  }),
  flow({
    id: 'checkout_topup',
    tier: 1,
    surfaces: ['web', 'mobile_ios', 'mobile_android'],
    routes: ['/checkout', '/billing/topup', '/api/billing/'],
    trpcProcedures: ['billing.createCheckout', 'billing.topUp'],
    refusalEvents: ['checkout_settled', 'kilo_pass_purchase_failed'],
    description: 'Purchasing credit or a pass through checkout.',
  }),
  flow({
    id: 'session_create',
    tier: 1,
    surfaces: ['web', 'mobile_ios', 'mobile_android', 'cli'],
    routes: ['/api/sessions', '/sessions/new'],
    trpcProcedures: ['session.create'],
    refusalEvents: ['session_created', 'session_create_settled'],
    description: 'Creating a cloud agent session.',
  }),
  flow({
    id: 'gateway_completion',
    tier: 1,
    surfaces: ['gateway', 'api', 'cli', 'vscode_extension'],
    routes: ['/v1/chat/completions', '/v1/messages', '/gateway/'],
    trpcProcedures: [],
    refusalEvents: ['gateway_completion_settled'],
    description: 'A model completion through the gateway.',
  }),
  flow({
    id: 'mobile_login',
    tier: 1,
    surfaces: ['mobile_ios', 'mobile_android'],
    routes: ['/api/auth/native', '/mobile/login'],
    trpcProcedures: ['auth.nativeSignIn'],
    refusalEvents: ['mobile_login_settled', 'app_startup'],
    description: 'Native mobile login and cold-start session restore.',
  }),
  flow({
    id: 'org_switch',
    tier: 2,
    surfaces: ['web', 'mobile_ios', 'mobile_android'],
    routes: ['/organizations/switch', '/api/organizations/active'],
    trpcProcedures: ['organization.switchActive'],
    refusalEvents: ['org_switch_settled'],
    description: 'Switching the active organization.',
  }),
];

export const FLOW_BY_ID: ReadonlyMap<FlowId, CriticalFlow> = new Map(
  CRITICAL_FLOWS.map(criticalFlow => [criticalFlow.id, criticalFlow])
);

/**
 * Manifest flow whose route prefix covers `route`, else undefined. Route must
 * be normalized. The longest matching prefix wins, so a specific flow
 * (`/api/auth/device`) is never shadowed by a broader one (`/api/auth/`), and
 * a prefix matches only exactly or at a `/` segment boundary, so
 * `/checkoutXYZ` does not match `/checkout`.
 */
export function flowForRoute(route: string): CriticalFlow | undefined {
  let best: CriticalFlow | undefined;
  let bestPrefixLength = -1;
  for (const criticalFlow of CRITICAL_FLOWS) {
    for (const rawPrefix of criticalFlow.routes) {
      // A normalized route never ends with `/`, so strip a prefix's trailing
      // slash first: `/api/auth/` must also match the exact `/api/auth`.
      const prefix =
        rawPrefix.length > 1 && rawPrefix.endsWith('/') ? rawPrefix.slice(0, -1) : rawPrefix;
      const matches =
        route === prefix || (route.startsWith(prefix) && route[prefix.length] === '/');
      if (matches && prefix.length > bestPrefixLength) {
        best = criticalFlow;
        bestPrefixLength = prefix.length;
      }
    }
  }
  return best;
}

export function flowForProcedure(procedure: string): CriticalFlow | undefined {
  return CRITICAL_FLOWS.find(criticalFlow => criticalFlow.trpcProcedures.includes(procedure));
}

export function flowForRefusalEvent(event: string): CriticalFlow | undefined {
  return CRITICAL_FLOWS.find(criticalFlow => criticalFlow.refusalEvents.includes(event));
}
