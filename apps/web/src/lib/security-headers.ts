export type ContentSecurityPolicyOptions = {
  isDevelopment?: boolean;
  connectSrcUrls?: Array<string | undefined>;
};

export type ContentSecurityPolicyMode = 'enforce' | 'report-only' | 'off';

const KILO_CHAT_R2_ATTACHMENT_ORIGIN =
  'https://e115e769bcdd4c3d66af59d3332cb394.r2.cloudflarestorage.com';

function compactUnique(values: Array<string | null | undefined>): string[] {
  const compacted = values.filter((value): value is string => Boolean(value && value.length > 0));
  return Array.from(new Set(compacted));
}

function originFromUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function webSocketOriginFromUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return `wss://${url.host}`;
    if (url.protocol === 'http:') return `ws://${url.host}`;
    if (url.protocol === 'wss:' || url.protocol === 'ws:') return url.origin;
    return null;
  } catch {
    return null;
  }
}

export function getConfiguredConnectSrcOrigins(
  env: Record<string, string | undefined> = process.env
): string[] {
  const sessionSyncUrl =
    env.NODE_ENV === 'development'
      ? env.NEXT_PUBLIC_SESSION_SYNC_URL || 'http://localhost:8817'
      : undefined;
  return compactUnique([
    originFromUrl(env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL),
    originFromUrl(env.NEXT_PUBLIC_SESSION_INGEST_WS_URL),
    originFromUrl(sessionSyncUrl),
    webSocketOriginFromUrl(sessionSyncUrl),
  ]);
}

export function getContentSecurityPolicyMode(
  env: Record<string, string | undefined> = process.env
): ContentSecurityPolicyMode {
  const configuredMode = env.CSP_MODE?.trim().toLowerCase();
  if (
    configuredMode === 'enforce' ||
    configuredMode === 'off' ||
    configuredMode === 'report-only'
  ) {
    return configuredMode;
  }
  return 'report-only';
}

export function getContentSecurityPolicyHeaderName(mode: ContentSecurityPolicyMode): string | null {
  if (mode === 'off') return null;
  if (mode === 'report-only') return 'Content-Security-Policy-Report-Only';
  return 'Content-Security-Policy';
}

export function buildContentSecurityPolicy({
  isDevelopment = false,
  connectSrcUrls,
}: ContentSecurityPolicyOptions = {}): string {
  const configuredConnectSrcUrls = connectSrcUrls ?? getConfiguredConnectSrcOrigins();
  const scriptSrc = compactUnique([
    "'self'",
    "'unsafe-inline'",
    "'wasm-unsafe-eval'",
    isDevelopment ? "'unsafe-eval'" : null,
    'https://www.googletagmanager.com',
    'https://utt.impactcdn.com',
    'https://login.kilo.ai',
    'https://login-test.kilo.ai',
    'https://js.stripe.com',
    'https://*.js.stripe.com',
    'https://checkout.stripe.com',
    'https://challenges.cloudflare.com',
    'https://widget.usepylon.com',
    'https://assets.churnkey.co',
  ]);

  const connectSrc = compactUnique([
    "'self'",
    'https://auth.kilo.ai',
    'https://us.i.posthog.com',
    'https://us-assets.i.posthog.com',
    'https://api.stripe.com',
    'https://r.stripe.com',
    'https://m.stripe.com',
    'https://checkout.stripe.com',
    'https://utt.impactcdn.com',
    'https://cdn.jsdelivr.net',
    'https://unpkg.com',
    'https://widget.usepylon.com',
    'https://assets.churnkey.co',
    'https://api.churnkey.co',
    'https://*.churnkey.co',
    KILO_CHAT_R2_ATTACHMENT_ORIGIN,
    isDevelopment ? 'http://localhost:*' : null,
    isDevelopment ? 'ws://localhost:*' : null,
    ...configuredConnectSrcUrls.map(originFromUrl),
  ]);

  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'base-uri': ["'self'"],
    'object-src': ["'none'"],
    'frame-ancestors': ["'self'"],
    'form-action': ["'self'"],
    'script-src': scriptSrc,
    'connect-src': connectSrc,
    'img-src': [
      "'self'",
      'data:',
      'blob:',
      'https://lh3.googleusercontent.com',
      'https://avatars.githubusercontent.com',
      'https://secure.gravatar.com',
      'https://gravatar.com',
      'https://media.licdn.com',
      'https://cdn.discordapp.com',
      'https://gitlab.com',
      'https://*.stripe.com',
      'https://www.googletagmanager.com',
      'https://utt.impactcdn.com',
      'https://widget.usepylon.com',
      'https://assets.churnkey.co',
      'https://*.churnkey.co',
      'https://www.gravatar.com',
      'https://openrouter.ai',
      KILO_CHAT_R2_ATTACHMENT_ORIGIN,
    ],
    'style-src': ["'self'", "'unsafe-inline'"],
    'font-src': ["'self'", 'data:'],
    'frame-src': [
      "'self'",
      'https://js.stripe.com',
      'https://*.js.stripe.com',
      'https://hooks.stripe.com',
      'https://checkout.stripe.com',
      'https://challenges.cloudflare.com',
      'https://www.youtube.com',
      'https://widget.usepylon.com',
      'https://assets.churnkey.co',
      'https://*.churnkey.co',
    ],
    'worker-src': ["'self'", 'blob:'],
    'media-src': ["'self'", 'blob:'],
    'manifest-src': ["'self'"],
  };

  return Object.entries(directives)
    .map(([directive, sources]) => `${directive} ${sources.join(' ')}`)
    .join('; ');
}

type CspHeader = Readonly<{ headerName: string; headerValue: string }>;
let configuredHeader:
  | {
      nodeEnv: string | undefined;
      cspMode: string | undefined;
      agentUrl: string | undefined;
      ingestUrl: string | undefined;
      syncUrl: string | undefined;
      header: CspHeader | null;
    }
  | undefined;

export function getConfiguredContentSecurityPolicyHeader(): CspHeader | null {
  const env = process.env;
  const nodeEnv = process.env.NODE_ENV;
  const {
    CSP_MODE: cspMode,
    NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL: agentUrl,
    NEXT_PUBLIC_SESSION_INGEST_WS_URL: ingestUrl,
    NEXT_PUBLIC_SESSION_SYNC_URL: syncUrl,
  } = env;
  const cached = configuredHeader;
  if (
    cached &&
    cached.nodeEnv === nodeEnv &&
    cached.cspMode === cspMode &&
    cached.agentUrl === agentUrl &&
    cached.ingestUrl === ingestUrl &&
    cached.syncUrl === syncUrl
  ) {
    return cached.header;
  }

  const headerName = getContentSecurityPolicyHeaderName(getContentSecurityPolicyMode(env));
  const header = headerName
    ? {
        headerName,
        headerValue: buildContentSecurityPolicy({
          isDevelopment: nodeEnv === 'development',
          connectSrcUrls: getConfiguredConnectSrcOrigins({
            NODE_ENV: nodeEnv,
            NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL: agentUrl,
            NEXT_PUBLIC_SESSION_INGEST_WS_URL: ingestUrl,
            NEXT_PUBLIC_SESSION_SYNC_URL: syncUrl,
          }),
        }),
      }
    : null;
  configuredHeader = { nodeEnv, cspMode, agentUrl, ingestUrl, syncUrl, header };
  return header;
}
