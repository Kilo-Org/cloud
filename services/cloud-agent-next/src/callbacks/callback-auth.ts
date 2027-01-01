import { stsBrokerProof, type StsBrokerEnv } from '../secrets.js';
import type {
  MintBinding,
  ServiceTokenError,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import {
  STS_WEB_BOT_SESSION_CALLBACK,
  STS_WEB_CODE_REVIEW_AGENT_CALLBACK,
  STS_WEB_SECURITY_ANALYSIS_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
} from '@kilocode/sts-contracts';
import { readStsToken, type StsTokenUnavailableReason } from '@kilocode/worker-utils/sts-sender';
import { isLocalWebOrigin } from '@kilocode/worker-utils/web-internal-credential';
import {
  CALLBACK_CAPABILITY_EXPIRY_HEADER,
  CALLBACK_CAPABILITY_HEADER,
  CALLBACK_CAPABILITY_PATTERN,
} from '@kilocode/worker-utils';
import {
  SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER_LOWER,
  SECURITY_ANALYSIS_CALLBACK_PATH_PATTERN,
  SECURITY_REMEDIATION_CALLBACK_PATH_PATTERN,
  SECURITY_ANALYSIS_WEB_CALLBACK_PATH_PATTERN,
  SECURITY_CALLBACK_TOKEN_HEADER_LOWER,
} from '@kilocode/worker-utils/security-callback-binding';
import { isLocalSandboxHostname } from '../kilo/kilo-targets.js';
import type { CallbackJob, CallbackTarget } from './types.js';

export type CallbackSenderAuthEnv = StsBrokerEnv & {
  ENVIRONMENT?: string;
  KILOCODE_BACKEND_BASE_URL?: string;
  WORKER_URL?: string;
  STS?: MintBinding;
  SECURITY_AUTO_ANALYSIS?: Pick<Fetcher, 'fetch'>;
};

const E2E_CALLBACK_PATH_PATTERN =
  /^\/__e2e\/callbacks\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function parseCallbackUrl(url: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed;
}

/**
 * A Kilo service route that receives this Worker's execution callbacks. `legacyHeaders` name the
 * receiver-issued callback token the target carries: the receiver derives it from
 * `CALLBACK_TOKEN_SECRET` and this Worker passes it through unread. When sending with STS, the
 * legacy token is left out and any resource proof is kept.
 */
type CallbackRoute = {
  audience: string;
  scope: string;
  origin: string;
  path: RegExp;
  legacyHeaders: readonly string[];
  webhook?: true;
  webProofHeader?: string;
};

/**
 * The production callback routes. STS grants each scope only to the `cloud-agent-next` workload;
 * until a scope is in `STS_SCOPE_REGISTRY` and the grant is in
 * `services/sts/policy/cloud-agent-next.yaml`, STS refuses it and nothing is sent under `sts`.
 * Origins are the production targets the callers build: the web app's `APP_URL` (bot, Security
 * Agent analysis and code review callbacks) and Webhook Agent Ingest's `WEBHOOK_AGENT_URL`. A
 * Security Auto Analysis callback goes over its service binding (`delivery.ts`). Only the two
 * explicitly listed legacy HTTP paths can drain jobs queued before that migration.
 */
export const CALLBACK_ROUTES: readonly CallbackRoute[] = [
  {
    ...STS_WEB_BOT_SESSION_CALLBACK,
    origin: 'https://app.kilo.ai',
    path: /^\/api\/internal\/bot-session-callback\/[^/]+$/,
    legacyHeaders: ['x-bot-callback-token'],
    webProofHeader: 'x-bot-callback-proof',
  },
  {
    ...STS_WEB_SECURITY_ANALYSIS_CALLBACK,
    origin: 'https://app.kilo.ai',
    path: SECURITY_ANALYSIS_WEB_CALLBACK_PATH_PATTERN,
    legacyHeaders: [SECURITY_CALLBACK_TOKEN_HEADER_LOWER],
    webProofHeader: SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER_LOWER,
  },
  {
    ...STS_WEB_CODE_REVIEW_AGENT_CALLBACK,
    origin: 'https://app.kilo.ai',
    path: /^\/api\/internal\/code-review-status\/[A-Za-z0-9_-]{1,128}$/,
    legacyHeaders: ['x-callback-token'],
  },
  {
    ...STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
    origin: 'https://hooks.kilosessions.ai',
    path: /^\/api\/callbacks\/execution$/,
    legacyHeaders: ['x-callback-token'],
    webhook: true,
  },
];

/**
 * The route `url` names exactly: https, no userinfo, a listed origin and path. Only development
 * can supply a local review origin for the code-review callback route.
 */
export function callbackRouteOf(url: string, developmentWebOrigin?: string): CallbackRoute | null {
  const parsed = parseCallbackUrl(url);
  if (parsed === null) return null;
  return (
    CALLBACK_ROUTES.find(
      route =>
        route.path.test(parsed.pathname) &&
        (route.origin === parsed.origin ||
          (route.scope === STS_WEB_CODE_REVIEW_AGENT_CALLBACK.scope &&
            developmentWebOrigin === parsed.origin))
    ) ?? null
  );
}

/**
 * The origin of `url` when it is the local web app, in development only: a loopback origin, or the
 * origin of `KILOCODE_BACKEND_BASE_URL`. Public tunnels rewrite that variable to the tunnel URL
 * while the Review Worker still builds its callback targets from the loopback one.
 */
function developmentWebOriginOf(env: CallbackSenderAuthEnv, url: string): string | undefined {
  if (env.ENVIRONMENT !== 'development') return undefined;
  const parsed = parseCallbackUrl(url);
  if (parsed === null) return undefined;
  if (isLocalWebOrigin(parsed.href)) return parsed.origin;
  const configured = env.KILOCODE_BACKEND_BASE_URL;
  if (configured === undefined) return undefined;
  const configuredUrl = parseCallbackUrl(configured);
  if (configuredUrl === null) return undefined;
  const allowedConfiguredOrigin =
    configuredUrl.protocol === 'https:' ||
    (configuredUrl.protocol === 'http:' && isLocalSandboxHostname(configuredUrl.hostname));
  return allowedConfiguredOrigin && configuredUrl.origin === parsed.origin
    ? parsed.origin
    : undefined;
}

function isLegacySecurityCallback(parsed: URL): boolean {
  return (
    parsed.origin === 'https://security-auto-analysis.kilosessions.ai' &&
    (SECURITY_ANALYSIS_CALLBACK_PATH_PATTERN.test(parsed.pathname) ||
      SECURITY_REMEDIATION_CALLBACK_PATH_PATTERN.test(parsed.pathname))
  );
}

function isE2eCallbackTarget(env: CallbackSenderAuthEnv, parsed: URL): boolean {
  const environment = env.ENVIRONMENT;
  if ((environment !== 'e2e' && environment !== 'development') || env.WORKER_URL === undefined) {
    return false;
  }
  const worker = parseCallbackUrl(env.WORKER_URL);
  if (worker === null || worker.protocol !== 'https:') return false;
  return (
    parsed.protocol === 'https:' &&
    parsed.origin === worker.origin &&
    parsed.search === '' &&
    parsed.hash === '' &&
    E2E_CALLBACK_PATH_PATTERN.test(parsed.pathname)
  );
}

/**
 * The normalized URL a delivery may send to, or null when the target is not allowed for this
 * environment. Every outbound HTTP callback is checked here immediately before fetch.
 */
export function resolveCallbackDeliveryUrl(env: CallbackSenderAuthEnv, url: string): URL | null {
  const parsed = parseCallbackUrl(url);
  if (parsed === null) return null;
  const development = env.ENVIRONMENT === 'development';
  const developmentWebOrigin = developmentWebOriginOf(env, url);
  if (callbackRouteOf(url, developmentWebOrigin) !== null) return parsed;
  if (isLegacySecurityCallback(parsed)) return parsed;
  if (isE2eCallbackTarget(env, parsed)) return parsed;
  if (development && developmentWebOrigin !== undefined) return parsed;
  return null;
}

export type CallbackAuthUnavailableReason =
  | 'unlisted_callback_route'
  | 'webhook_callback_capability_unavailable'
  | 'web_proof_unavailable'
  | StsTokenUnavailableReason;

/** The headers of one callback request, or why it is not sent. */
export type CallbackAuth =
  | { kind: 'headers'; headers: Record<string, string>; legacyWebhook?: true }
  | {
      kind: 'unavailable';
      reason: CallbackAuthUnavailableReason;
      deniedReason?: ServiceTokenError['deniedReason'];
      /** Redelivery cannot repair a proof the stored job never carried. */
      terminal?: true;
    };

export function webhookCallbackSenderAuth(env: CallbackSenderAuthEnv): 'sts' | undefined {
  return env.ENVIRONMENT === 'development' ? undefined : 'sts';
}

export function selectWebhookCallbackAuth(
  configured: string | undefined,
  target: CallbackTarget
): CallbackJob['webhookAuth'] {
  if (configured !== 'sts' || !callbackRouteOf(target.url)?.webhook) {
    return undefined;
  }
  let capability: string | undefined;
  let expiresAt = 0;
  for (const [name, value] of Object.entries(target.headers ?? {})) {
    switch (name.toLowerCase()) {
      case CALLBACK_CAPABILITY_HEADER:
        capability = value;
        break;
      case CALLBACK_CAPABILITY_EXPIRY_HEADER:
        expiresAt = Number(value);
        break;
    }
  }
  return capability !== undefined &&
    CALLBACK_CAPABILITY_PATTERN.test(capability) &&
    Number.isSafeInteger(expiresAt) &&
    expiresAt > Date.now()
    ? 'sts'
    : undefined;
}

function hasWebProof(headers: Record<string, string>, proofHeader: string): boolean {
  for (const name in headers) {
    if (name.toLowerCase() === proofHeader && headers[name]?.trim()) return true;
  }
  return false;
}

export async function callbackAuth(
  env: CallbackSenderAuthEnv,
  target: CallbackTarget,
  ctx?: ServiceTokensExecutionContext,
  pinnedWebhookAuth?: CallbackJob['webhookAuth']
): Promise<CallbackAuth> {
  const stored: Record<string, string> = { 'Content-Type': 'application/json', ...target.headers };
  const parsed = parseCallbackUrl(target.url);
  if (parsed === null) {
    return { kind: 'unavailable', reason: 'unlisted_callback_route', terminal: true };
  }
  const development = env.ENVIRONMENT === 'development';
  const developmentWebOrigin = developmentWebOriginOf(env, target.url);
  const route = callbackRouteOf(target.url, developmentWebOrigin);
  if (route === null) {
    if (
      isLegacySecurityCallback(parsed) ||
      isE2eCallbackTarget(env, parsed) ||
      (development && developmentWebOrigin !== undefined)
    ) {
      return { kind: 'headers', headers: stored };
    }
    return { kind: 'unavailable', reason: 'unlisted_callback_route', terminal: true };
  }
  const isDevelopmentReviewCallback =
    developmentWebOrigin !== undefined && route.scope === STS_WEB_CODE_REVIEW_AGENT_CALLBACK.scope;
  const isWebhook = route.webhook;
  // Non-development environments cannot deliver a webhook job without an STS pin. Local jobs can
  // still drain a stored legacy pin using their original HMAC.
  const webhookAuth = isWebhook ? pinnedWebhookAuth : undefined;
  if (isWebhook) {
    for (const name in stored) {
      if (name.toLowerCase() === CALLBACK_CAPABILITY_EXPIRY_HEADER) delete stored[name];
    }
  }
  if (isWebhook && !development && webhookAuth !== 'sts') {
    return {
      kind: 'unavailable',
      reason: 'webhook_callback_capability_unavailable',
      terminal: true,
    };
  }
  if (webhookAuth === 'legacy') {
    let hasLegacyToken = false;
    for (const name in stored) {
      const lower = name.toLowerCase();
      if (lower === 'authorization' || lower === CALLBACK_CAPABILITY_HEADER) delete stored[name];
      else if (route.legacyHeaders.includes(lower) && stored[name]) hasLegacyToken = true;
    }
    return hasLegacyToken
      ? { kind: 'headers', headers: stored, legacyWebhook: true }
      : {
          kind: 'unavailable',
          reason: 'webhook_callback_capability_unavailable',
          terminal: true,
        };
  }
  if (development && webhookAuth === undefined && !isDevelopmentReviewCallback) {
    return { kind: 'headers', headers: stored };
  }
  if (route.webProofHeader !== undefined && !hasWebProof(stored, route.webProofHeader)) {
    return { kind: 'unavailable', reason: 'web_proof_unavailable', terminal: true };
  }

  const read = await readStsToken(env.STS, { audience: route.audience, scope: route.scope }, ctx, {
    brokerProof: stsBrokerProof(env),
  });
  if (read.kind === 'unavailable') return read;
  const dropped = new Set([...route.legacyHeaders, 'authorization']);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(stored)) {
    if (!dropped.has(name.toLowerCase())) headers[name] = value;
  }
  headers.Authorization = `Bearer ${read.token}`;
  return { kind: 'headers', headers };
}
