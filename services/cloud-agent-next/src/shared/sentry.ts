import type {
  DebugImage,
  ErrorEvent,
  EventHint,
  HttpBodyCollectionTarget,
  StackFrame,
} from '@sentry/core';

export type CloudAgentSentryIdentity = {
  userId?: string;
  orgId?: string;
  sessionId?: string;
  sandboxId?: string;
};

type SentryConfigKey = 'CLOUD_AGENT_SENTRY_DSN' | 'CLOUD_AGENT_SENTRY_ENVIRONMENT';
const warnedConfigKeys = new Set<SentryConfigKey>();

function warnInvalidSentryConfig(key: SentryConfigKey): void {
  if (warnedConfigKeys.has(key)) return;
  warnedConfigKeys.add(key);
  console.warn(`Cloud Agent Sentry reporting disabled: invalid ${key}`);
}

type SentryConfig = { dsn: string; environment: string };

const SENTRY_CONFIG_CACHE_MAX_SIZE = 64;
const SENTRY_CONFIG_CACHE_TTL_MS = 60_000;
const sentryConfigCache = new Map<string, { value: SentryConfig | undefined; expiresAt: number }>();

export function invalidateSentryConfigCache(): void {
  sentryConfigCache.clear();
}

function resolveSentryConfig(env: {
  CLOUD_AGENT_SENTRY_DSN?: string;
  CLOUD_AGENT_SENTRY_ENVIRONMENT?: string;
}): SentryConfig | undefined {
  if (!env.CLOUD_AGENT_SENTRY_DSN) return undefined;
  try {
    const url = new URL(env.CLOUD_AGENT_SENTRY_DSN);
    if (
      url.protocol !== 'https:' ||
      !/^[a-zA-Z0-9]+$/.test(url.username) ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      !/^\/\d+$/.test(url.pathname) ||
      !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(url.hostname)
    ) {
      warnInvalidSentryConfig('CLOUD_AGENT_SENTRY_DSN');
      return undefined;
    }
    const environment = env.CLOUD_AGENT_SENTRY_ENVIRONMENT;
    if (environment && !/^[a-zA-Z0-9_-]{1,32}$/.test(environment)) {
      warnInvalidSentryConfig('CLOUD_AGENT_SENTRY_ENVIRONMENT');
      return undefined;
    }
    return {
      dsn: url.toString(),
      environment: environment || 'production',
    };
  } catch {
    warnInvalidSentryConfig('CLOUD_AGENT_SENTRY_DSN');
    return undefined;
  }
}

export function getSentryConfig(env: {
  CLOUD_AGENT_SENTRY_DSN?: string;
  CLOUD_AGENT_SENTRY_ENVIRONMENT?: string;
}): SentryConfig | undefined {
  if (!env.CLOUD_AGENT_SENTRY_DSN) return undefined;
  const key = `${env.CLOUD_AGENT_SENTRY_DSN}\0${env.CLOUD_AGENT_SENTRY_ENVIRONMENT ?? ''}`;
  const now = Date.now();
  const cached = sentryConfigCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt > now) return cached.value;
    sentryConfigCache.delete(key);
  }
  const value = resolveSentryConfig(env);
  for (const [cachedKey, entry] of sentryConfigCache) {
    if (entry.expiresAt <= now) sentryConfigCache.delete(cachedKey);
  }
  if (sentryConfigCache.size >= SENTRY_CONFIG_CACHE_MAX_SIZE) {
    const oldest = sentryConfigCache.keys().next().value;
    if (oldest !== undefined) sentryConfigCache.delete(oldest);
  }
  sentryConfigCache.set(key, { value, expiresAt: now + SENTRY_CONFIG_CACHE_TTL_MS });
  return value;
}

const ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'TRPCError',
]);

const CONTEXT_KEYS = [
  'component',
  'operation',
  'sessionId',
  'messageId',
  'sandboxId',
  'allocationId',
  'wrapperInstanceId',
  'wrapperRunId',
  'providerInstanceId',
] as const;

function safeFrameFilename(filename: string | undefined): string | undefined {
  if (!filename || filename.startsWith('//') || !/^[a-zA-Z0-9_./@:-]{1,256}$/.test(filename)) {
    return undefined;
  }
  // The runtime's stack parser prefixes an absolute path or a credential URL with
  // one slash, so the URL checks below run on the unprefixed form.
  const candidate = filename.startsWith('/') ? filename.slice(1) : filename;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) return filename;
  try {
    const url = new URL(candidate);
    if (url.username || url.password) return undefined;
    // Opaque schemes (for example `webpack:user:pass@host/app.js`) keep userinfo in pathname.
    if (!url.host && /^(?:\/+)?[^/]*@/.test(url.pathname)) return undefined;
    return filename;
  } catch {
    return undefined;
  }
}

const DEBUG_ID_PATTERN = /^[a-fA-F0-9-]{32,36}$/;

function sanitizeFrame(frame: StackFrame): StackFrame {
  const filename = safeFrameFilename(frame.filename);
  // `abs_path` is the only field the server-side source-map lookup matches against
  // an image `code_file`; dropping it leaves symbolication with no candidate.
  const absPath = safeFrameFilename(frame.abs_path);
  return {
    ...(filename ? { filename } : {}),
    ...(absPath ? { abs_path: absPath } : {}),
    ...(typeof frame.lineno === 'number' ? { lineno: frame.lineno } : {}),
    ...(typeof frame.colno === 'number' ? { colno: frame.colno } : {}),
    ...(typeof frame.in_app === 'boolean' ? { in_app: frame.in_app } : {}),
    ...(frame.function && /^[a-zA-Z0-9_.$<> /-]{1,128}$/.test(frame.function)
      ? { function: frame.function }
      : {}),
    ...(frame.debug_id && DEBUG_ID_PATTERN.test(frame.debug_id)
      ? { debug_id: frame.debug_id }
      : {}),
  };
}

function sanitizeDebugImages(images: DebugImage[] | undefined): DebugImage[] {
  const sanitized: DebugImage[] = [];
  for (const image of images ?? []) {
    if (image.type !== 'sourcemap') continue;
    const codeFile = safeFrameFilename(image.code_file);
    if (!codeFile || !DEBUG_ID_PATTERN.test(image.debug_id)) continue;
    sanitized.push({ type: 'sourcemap', code_file: codeFile, debug_id: image.debug_id });
  }
  return sanitized;
}

function safeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:/-]{1,256}$/.test(value);
}

/**
 * The original exception and the capture site, when the caller has them. A
 * Durable Object RPC capture adds `rpcMethod` and `rpcOp` to the capture hint.
 */
export type SentryErrorFacts = {
  exception?: unknown;
  rpcMethod?: unknown;
  rpcOp?: unknown;
};

const ERROR_CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const OPERATION = /^[A-Za-z0-9_-]{1,64}$/;
const CAUSE_DEPTH = 3;

// Mirrors tRPC's `TRPC_ERROR_CODES_BY_KEY`. A literal set keeps @trpc/server out
// of the Bun wrapper bundle, which shares this module.
const TRPC_ERROR_CODES: ReadonlySet<string> = new Set([
  'PARSE_ERROR',
  'BAD_REQUEST',
  'INTERNAL_SERVER_ERROR',
  'NOT_IMPLEMENTED',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'TIMEOUT',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'UNPROCESSABLE_CONTENT',
  'PRECONDITION_REQUIRED',
  'TOO_MANY_REQUESTS',
  'CLIENT_CLOSED_REQUEST',
]);

type CloudflareErrorKind =
  | 'cpu_limit_reset'
  | 'memory_limit_reset'
  | 'concurrency_timeout_reset'
  | 'storage_timeout_reset'
  | 'storage_internal_reset'
  | 'overloaded'
  | 'account_overload'
  | 'code_updated_reset'
  | 'network_lost'
  | 'rpc_method_missing'
  | 'internal_error';

const CLOUDFLARE_INTERNAL_ERROR_PREFIX = 'internal error; reference = ';
const CLOUDFLARE_CODE_UPDATED_PREFIX = 'Durable Object reset because its code was updated';
const CLOUDFLARE_STORAGE_REFERENCE_PREFIX = '; reference = ';
const CLOUDFLARE_STORAGE_STARTUP_RESET =
  'Internal error while starting up Durable Object storage caused object to be reset';
const CLOUDFLARE_STORAGE_INTERNAL_RESET =
  'Internal error in Durable Object storage caused object to be reset';
const CLOUDFLARE_STORAGE_WRITE_RESET =
  'Internal error in Durable Object storage write caused object to be reset; reference = ';
const CLOUDFLARE_STORAGE_DELETE_ALL_RESET =
  'Internal error in Durable Object storage deleteAll() caused object to be reset; reference = ';

// Platform text, never application text. The internal-error entry keeps the
// reference prefix so ordinary application text cannot select it.
const CLOUDFLARE_ERROR_PREFIXES: readonly (readonly [string, CloudflareErrorKind])[] = [
  ['Durable Object exceeded its CPU time limit and was reset.', 'cpu_limit_reset'],
  ["Durable Object's isolate exceeded its memory limit and was reset.", 'memory_limit_reset'],
  [
    "Durable Object's isolate exceeded its memory limit due to overflowing the storage cache. " +
      'This could be due to writing too many values to storage without stopping to wait for writes to complete, ' +
      'or due to reading too many values in a single operation (e.g. a large list()). ' +
      'All objects in the isolate were reset.',
    'memory_limit_reset',
  ],
  [
    'Durable Object storage operation exceeded timeout which caused object to be reset.',
    'storage_timeout_reset',
  ],
  ['Internal error while starting up Durable Object storage', 'storage_internal_reset'],
  [CLOUDFLARE_STORAGE_INTERNAL_RESET, 'storage_internal_reset'],
  [CLOUDFLARE_STORAGE_WRITE_RESET, 'storage_internal_reset'],
  [CLOUDFLARE_STORAGE_DELETE_ALL_RESET, 'storage_internal_reset'],
  ['Durable Object is overloaded', 'overloaded'],
  [
    'Your account is generating too much load on Durable Objects. Please back off and try again later.',
    'account_overload',
  ],
  [CLOUDFLARE_CODE_UPDATED_PREFIX, 'code_updated_reset'],
  ['The RPC receiver does not implement the method ', 'rpc_method_missing'],
  [CLOUDFLARE_INTERNAL_ERROR_PREFIX, 'internal_error'],
];

const CLOUDFLARE_ERROR_EXACT: readonly (readonly [string, CloudflareErrorKind])[] = [
  [
    'A call to blockConcurrencyWhile() in a Durable Object waited for too long. ' +
      'The call was canceled and the Durable Object was reset.',
    'concurrency_timeout_reset',
  ],
  ['Network connection lost.', 'network_lost'],
  ['internal error', 'internal_error'],
];

const CLOUDFLARE_FLAGS = ['retryable', 'overloaded', 'durableObjectReset', 'remote'] as const;

type CloudAgentErrorStrings = Partial<
  Record<'errorClass' | 'causeClasses' | 'trpcCode' | 'sqlState' | 'cfKind' | 'rpcMethod', string>
>;
type CloudAgentErrorFlags = Partial<Record<(typeof CLOUDFLARE_FLAGS)[number], boolean>>;

type DerivedErrorFacts = {
  strings: CloudAgentErrorStrings;
  flags: CloudAgentErrorFlags;
  fingerprint: string[];
};

// Every read below is guarded: an unreadable getter or proxy must not drop the
// sanitized event that already exists.
function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function hasOwnProperty(value: object, key: string): boolean {
  try {
    return Object.hasOwn(value, key);
  } catch {
    return false;
  }
}

function asObject(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null ? value : undefined;
}

function boundedName(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_CLASS_NAME.test(value) ? value : undefined;
}

function ownName(value: object): string | undefined {
  return hasOwnProperty(value, 'name') ? boundedName(readProperty(value, 'name')) : undefined;
}

function constructorName(value: object): string | undefined {
  const constructor = readProperty(value, 'constructor');
  if (typeof constructor !== 'function') return undefined;
  return boundedName(readProperty(constructor, 'name'));
}

/**
 * An own `name` survives minification as a literal; `constructor.name` covers
 * the standard and unminified classes.
 */
function errorClassName(value: object): string | undefined {
  const name = ownName(value);
  const constructor = constructorName(value);
  // `pg-protocol` sets `name` to the wire message type, so Pg's error carries the
  // lowercase label `error` and not a class name. Read the constructor only when
  // that Pg provenance is present; every other own name stays authoritative.
  if (name === 'error' && constructor === 'DatabaseError') return constructor;
  return name ?? constructor;
}

function isPgDatabaseError(value: object): boolean {
  return constructorName(value) === 'DatabaseError' || ownName(value) === 'DatabaseError';
}

function causeChain(exception: unknown): object[] {
  const chain: object[] = [];
  const seen = new Set<object>();
  let current: unknown = exception;
  while (chain.length <= CAUSE_DEPTH) {
    const value = asObject(current);
    if (!value || seen.has(value)) break;
    seen.add(value);
    chain.push(value);
    current = readProperty(value, 'cause');
  }
  return chain;
}

function cloudflareKind(message: string): CloudflareErrorKind | undefined {
  for (const [exact, kind] of CLOUDFLARE_ERROR_EXACT) {
    if (message === exact) return kind;
  }
  for (const [prefix, kind] of CLOUDFLARE_ERROR_PREFIXES) {
    if (message.startsWith(prefix)) return kind;
  }
  return undefined;
}

function hasReferenceToken(reference: string): boolean {
  return reference.length > 0 && !/\s/.test(reference);
}

function hasStorageResetReference(suffix: string): boolean {
  const marker = suffix.startsWith('.')
    ? `.${CLOUDFLARE_STORAGE_REFERENCE_PREFIX}`
    : CLOUDFLARE_STORAGE_REFERENCE_PREFIX;
  return suffix.startsWith(marker) && hasReferenceToken(suffix.slice(marker.length));
}

function confirmedStorageInternalReset(message: string): boolean {
  for (const reset of [CLOUDFLARE_STORAGE_STARTUP_RESET, CLOUDFLARE_STORAGE_INTERNAL_RESET]) {
    if (!message.startsWith(reset)) continue;
    const suffix = message.slice(reset.length);
    return suffix === '' || suffix === '.' || hasStorageResetReference(suffix);
  }
  for (const reset of [CLOUDFLARE_STORAGE_WRITE_RESET, CLOUDFLARE_STORAGE_DELETE_ALL_RESET]) {
    if (!message.startsWith(reset)) continue;
    return hasReferenceToken(message.slice(reset.length));
  }
  return false;
}

export function confirmedTransientCloudflareErrorKind(error: unknown) {
  if (
    !(error instanceof Error) ||
    readProperty(error, 'overloaded') === true ||
    readProperty(error, 'remote') === true
  ) {
    return undefined;
  }
  const message = readProperty(error, 'message');
  if (typeof message !== 'string') return undefined;
  const kind = cloudflareKind(message);
  if (kind === 'internal_error') {
    const reference = message.slice(CLOUDFLARE_INTERNAL_ERROR_PREFIX.length);
    return hasReferenceToken(reference) ? kind : undefined;
  }
  if (
    kind === 'code_updated_reset' &&
    (message === CLOUDFLARE_CODE_UPDATED_PREFIX || message === `${CLOUDFLARE_CODE_UPDATED_PREFIX}.`)
  ) {
    return kind;
  }
  if (kind === 'storage_internal_reset') {
    return confirmedStorageInternalReset(message) ? kind : undefined;
  }
  if (kind === 'network_lost') return kind;
  return undefined;
}

function deriveErrorFacts(
  { exception, rpcMethod, rpcOp }: SentryErrorFacts,
  contextOperation: string | undefined
): DerivedErrorFacts | undefined {
  const acceptedRpcMethod = rpcOp === 'rpc' ? boundedName(rpcMethod) : undefined;
  if (exception === undefined && acceptedRpcMethod === undefined) return undefined;
  const chain = causeChain(exception);
  const top = chain[0];
  const errorClass = (top ? errorClassName(top) : undefined) ?? 'Error';
  const causeClasses = chain
    .slice(1)
    .map(errorClassName)
    .filter((name): name is string => name !== undefined);

  let sqlState: string | undefined;
  let trpcCode: string | undefined;
  for (const entry of chain) {
    if (constructorName(entry) === 'TRPCError' || ownName(entry) === 'TRPCError') {
      const code = readProperty(entry, 'code');
      if (trpcCode === undefined && typeof code === 'string' && TRPC_ERROR_CODES.has(code)) {
        trpcCode = code;
      }
    }
    if (!isPgDatabaseError(entry) || !hasOwnProperty(entry, 'code')) continue;
    const code = readProperty(entry, 'code');
    if (sqlState === undefined && typeof code === 'string' && SQLSTATE.test(code)) {
      sqlState = code;
    }
  }

  // The deepest platform message answers the cause the caller actually saw.
  let cfKind: CloudflareErrorKind | undefined;
  let cfEntry: object | undefined;
  for (const entry of chain) {
    const message = readProperty(entry, 'message');
    if (typeof message !== 'string') continue;
    const kind = cloudflareKind(message);
    if (kind) {
      cfKind = kind;
      cfEntry = entry;
    }
  }
  const flags: CloudAgentErrorFlags = {};
  for (const key of CLOUDFLARE_FLAGS) {
    const value = cfEntry ? readProperty(cfEntry, key) : undefined;
    if (typeof value === 'boolean') flags[key] = value;
  }

  const strings: CloudAgentErrorStrings = { errorClass };
  if (causeClasses.length) strings.causeClasses = causeClasses.join(',');
  if (trpcCode) strings.trpcCode = trpcCode;
  if (sqlState) strings.sqlState = sqlState;
  if (cfKind) strings.cfKind = cfKind;
  if (acceptedRpcMethod) strings.rpcMethod = acceptedRpcMethod;

  const operation = contextOperation ?? acceptedRpcMethod ?? 'unknown';
  const fingerprint = sqlState
    ? ['pg', sqlState, operation]
    : cfKind
      ? ['cf', cfKind, operation]
      : [
          '{{ default }}',
          errorClass,
          ...causeClasses.map(name => `cause:${name}`),
          ...(trpcCode ? [`trpc:${trpcCode}`] : []),
          ...(acceptedRpcMethod ? [`rpc:${acceptedRpcMethod}`] : []),
          ...(contextOperation ? [`operation:${contextOperation}`] : []),
        ];

  return { strings, flags, fingerprint };
}

export function sanitizeSentryEvent(
  event: ErrorEvent,
  { userId, orgId }: Pick<CloudAgentSentryIdentity, 'userId' | 'orgId'> = {},
  facts: SentryErrorFacts = {}
): ErrorEvent | null {
  if (!event.exception?.values?.length) return null;
  const context: Partial<Record<(typeof CONTEXT_KEYS)[number], string>> & { exitCode?: number } =
    {};
  const cloudAgent = event.contexts?.cloud_agent;
  for (const key of CONTEXT_KEYS) {
    const value = cloudAgent?.[key];
    if (safeIdentifier(value)) context[key] = value;
  }
  if (typeof cloudAgent?.exitCode === 'number' && Number.isInteger(cloudAgent.exitCode)) {
    context.exitCode = cloudAgent.exitCode;
  }
  const operation =
    context.operation && OPERATION.test(context.operation) ? context.operation : undefined;
  const derived = deriveErrorFacts(facts, operation);
  const images = event.debug_meta ? sanitizeDebugImages(event.debug_meta.images) : [];
  // Exception messages can contain prompts, provider bodies, or user credentials.
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    level: event.level,
    release: event.release,
    environment: event.environment,
    sdk: event.sdk,
    ...(images.length ? { debug_meta: { images } } : {}),
    ...(safeIdentifier(userId) ? { user: { id: userId } } : {}),
    contexts: {
      cloud_agent: {
        ...context,
        ...derived?.strings,
        ...derived?.flags,
      },
    },
    tags: {
      ...(context.component ? { component: context.component } : {}),
      ...(context.operation ? { operation: context.operation } : {}),
      ...(orgId === '(personal)' || (safeIdentifier(orgId) && orgId.length <= 200)
        ? { orgId }
        : {}),
      ...(context.sessionId && context.sessionId.length <= 200
        ? { sessionId: context.sessionId }
        : {}),
      ...(context.sandboxId && context.sandboxId.length <= 200
        ? { sandboxId: context.sandboxId }
        : {}),
      ...derived?.strings,
    },
    ...(derived ? { fingerprint: derived.fingerprint } : {}),
    exception: {
      values: event.exception.values.map(exception => ({
        type: exception.type && ERROR_TYPES.has(exception.type) ? exception.type : 'Error',
        value: 'Cloud Agent internal error; inspect correlated logs for details',
        ...(exception.stacktrace
          ? { stacktrace: { frames: exception.stacktrace.frames?.map(sanitizeFrame) } }
          : {}),
        ...(exception.mechanism
          ? {
              mechanism: {
                type: exception.mechanism.type,
                handled: exception.mechanism.handled,
              },
            }
          : {}),
      })),
    },
  };
}

export const SENTRY_ERROR_OPTIONS = {
  defaultIntegrations: false,
  // v11 replaced `sendDefaultPii: false` with per-category switches whose
  // default is more permissive. Keep the restrictive v10 posture for every
  // category this Worker can collect.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [] as HttpBodyCollectionTarget[],
    // A stream ticket or a tRPC input can sit in a query value, and the SDK
    // filters every value only for the keys an allowlist names.
    urlQueryParams: { allow: [] as string[] },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    graphQL: { document: false, variables: false },
    queues: false,
  },
  sendClientReports: false,
  tracesSampleRate: 0,
  // An incoming `sentry-trace` header with a positive decision outranks the
  // rate; a sampler outranks the header.
  tracesSampler: () => 0,
  maxBreadcrumbs: 0,
  // Never throws: a throw makes core send an internal event that skips this hook.
  beforeSend: (event: ErrorEvent, hint?: EventHint) => {
    try {
      return sanitizeSentryEvent(event, {}, { exception: hint?.originalException });
    } catch {
      return null;
    }
  },
} as const;
