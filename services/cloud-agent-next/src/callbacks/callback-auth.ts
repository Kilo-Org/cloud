import type {
  MintBinding,
  ServiceTokenError,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import {
  readStsToken,
  senderAuth,
  type StsTokenUnavailableReason,
} from '@kilocode/worker-utils/sts-sender';
import type { CallbackTarget } from './types.js';

/**
 * The switch of each callback receiver (`@kilocode/worker-utils/sts-sender`), so each receiver
 * moves to STS on its own (decision D59). Each is one Worker var.
 */
export type CallbackSenderAuthEnv = {
  STS?: MintBinding;
  CALLBACK_SENDER_AUTH_WEB?: string;
  CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST?: string;
  CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS?: string;
  WEBHOOK_AGENT_INGEST?: Pick<Fetcher, 'fetch'>;
  SECURITY_AUTO_ANALYSIS?: Pick<Fetcher, 'fetch'>;
};

type CallbackSwitch = Extract<keyof CallbackSenderAuthEnv, `CALLBACK_SENDER_AUTH_${string}`>;
type CallbackBinding = 'WEBHOOK_AGENT_INGEST';

/**
 * A Kilo service route that receives this Worker's execution callbacks. `legacyHeaders` name the
 * receiver-issued callback token the target carries: the receiver derives it from
 * `CALLBACK_TOKEN_SECRET` and this Worker passes it through unread. Under `sts` the request
 * carries only the STS token, so those headers are left out (a receiver refuses a request that
 * names two credential families).
 */
type CallbackRoute = {
  audience: string;
  scope: string;
  origin: string;
  path: RegExp;
  legacyHeaders: readonly string[];
  switch: CallbackSwitch;
  binding?: CallbackBinding;
};

/**
 * The production callback routes. STS grants each scope only to the `cloud-agent-next` workload;
 * until a scope is in `STS_SCOPE_REGISTRY` and the grant is in
 * `services/sts/policy/cloud-agent-next.yaml`, STS refuses it and nothing is sent under `sts`.
 * Origins are the production targets the callers build: the web app's `APP_URL` (bot, Security
 * Agent analysis and code review callbacks), Webhook Agent Ingest's `WEBHOOK_AGENT_URL` and
 * Security Auto Analysis's `SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL` (its analysis and
 * remediation callbacks; `services/security-auto-analysis/src/launch.ts`, `remediation.ts`). The
 * web app has no remediation callback route, so a remediation callback in `web` routing mode
 * matches no entry and keeps its stored headers.
 */
export const CALLBACK_ROUTES: readonly CallbackRoute[] = [
  {
    audience: 'web',
    scope: 'web:bot-session.callback',
    origin: 'https://app.kilo.ai',
    path: /^\/api\/internal\/bot-session-callback\/[^/]+$/,
    legacyHeaders: ['x-bot-callback-token'],
    switch: 'CALLBACK_SENDER_AUTH_WEB',
  },
  {
    audience: 'web',
    scope: 'web:security-analysis.callback',
    origin: 'https://app.kilo.ai',
    path: /^\/api\/internal\/security-analysis-callback\/[^/]+$/,
    legacyHeaders: ['x-callback-token'],
    switch: 'CALLBACK_SENDER_AUTH_WEB',
  },
  {
    audience: 'web',
    scope: 'web:code-review.agent-callback',
    origin: 'https://app.kilo.ai',
    path: /^\/api\/internal\/code-review-status\/[A-Za-z0-9_-]{1,128}$/,
    legacyHeaders: ['x-callback-token'],
    switch: 'CALLBACK_SENDER_AUTH_WEB',
  },
  {
    audience: 'webhook-agent-ingest',
    scope: 'webhook-agent-ingest:execution.callback',
    origin: 'https://hooks.kilosessions.ai',
    path: /^\/api\/callbacks\/execution$/,
    legacyHeaders: ['x-callback-token'],
    switch: 'CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST',
    binding: 'WEBHOOK_AGENT_INGEST',
  },
  {
    audience: 'security-auto-analysis',
    scope: 'security-auto-analysis:analysis.callback',
    origin: 'https://security-auto-analysis.kilosessions.ai',
    path: /^\/internal\/security-analysis-callback\/[^/]+$/,
    legacyHeaders: ['x-callback-token'],
    switch: 'CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS',
  },
  {
    audience: 'security-auto-analysis',
    scope: 'security-auto-analysis:remediation.callback',
    origin: 'https://security-auto-analysis.kilosessions.ai',
    path: /^\/internal\/security-remediation-callback\/[^/]+$/,
    legacyHeaders: ['x-callback-token'],
    switch: 'CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS',
  },
];

/** The route `url` names exactly: https, no userinfo, a listed origin and path. */
export function callbackRouteOf(url: string): CallbackRoute | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') return null;
  return (
    CALLBACK_ROUTES.find(
      route => route.origin === parsed.origin && route.path.test(parsed.pathname)
    ) ?? null
  );
}

export type CallbackAuthUnavailableReason =
  | 'invalid_auth'
  | 'callback_binding_missing'
  | StsTokenUnavailableReason;

/** The headers of one callback request, or why it is not sent. */
export type CallbackAuth =
  | { kind: 'headers'; headers: Record<string, string> }
  | { kind: 'binding'; headers: Record<string, string>; fetcher: Pick<Fetcher, 'fetch'> }
  | {
      kind: 'unavailable';
      reason: CallbackAuthUnavailableReason;
      deniedReason?: ServiceTokenError['deniedReason'];
    };

/**
 * The headers of one delivery to `target`. A target that is no listed route, or whose receiver's
 * switch is unset or `legacy`, keeps exactly the headers it was registered with. A listed route
 * under `sts` gets its STS token in `Authorization`, without the receiver-issued token or any
 * stored `Authorization`.
 */
export async function callbackAuth(
  env: CallbackSenderAuthEnv,
  target: CallbackTarget,
  ctx?: ServiceTokensExecutionContext
): Promise<CallbackAuth> {
  const stored: Record<string, string> = { 'Content-Type': 'application/json', ...target.headers };
  const route = callbackRouteOf(target.url);
  if (route === null) return { kind: 'headers', headers: stored };
  let configured = env[route.switch];
  if (
    route.switch === 'CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST' &&
    configured === 'sts-preserve-legacy'
  ) {
    // A persisted capability header does not prove that the receiver still accepts it.
    let carriesLegacyToken = false;
    for (const name of Object.keys(stored)) {
      const lower = name.toLowerCase();
      if (lower === 'authorization') delete stored[name];
      else if (route.legacyHeaders.includes(lower)) carriesLegacyToken = true;
    }
    if (carriesLegacyToken) return { kind: 'headers', headers: stored };
    configured = 'sts';
  }
  if (configured === 'binding' && route.binding !== undefined) {
    const fetcher = env[route.binding];
    if (fetcher === undefined) return { kind: 'unavailable', reason: 'callback_binding_missing' };
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(stored)) {
      if (!route.legacyHeaders.includes(name.toLowerCase())) headers[name] = value;
    }
    return { kind: 'binding', headers, fetcher };
  }
  const mode = senderAuth(
    configured === 'binding' && route.switch === 'CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS'
      ? 'legacy'
      : configured
  );
  if (mode === null) return { kind: 'unavailable', reason: 'invalid_auth' };
  if (mode === 'legacy') return { kind: 'headers', headers: stored };

  const read = await readStsToken(env.STS, { audience: route.audience, scope: route.scope }, ctx);
  if (read.kind === 'unavailable') return read;
  const dropped = new Set([...route.legacyHeaders, 'authorization']);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(stored)) {
    if (!dropped.has(name.toLowerCase())) headers[name] = value;
  }
  headers.Authorization = `Bearer ${read.token}`;
  return { kind: 'headers', headers };
}
