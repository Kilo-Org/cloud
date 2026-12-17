import {
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  StsEnvironmentSchema,
  stsIssuerOf,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  createVerifier,
  failureResponse,
  httpJwksSource,
  type BearerInspection,
  type Caller,
  type FailureReason,
  type Verifier,
} from '@kilocode/verify';
import { z } from 'zod';
import { observeInternalAuth, type InternalAuthSink } from './internal-auth-observation';

export { inspectBearerScope, type BearerInspection } from '@kilocode/verify';

/**
 * The receiving side of a web -> Worker internal route (design 6.5, decision D59): the shared
 * internal API secret moves to an STS service token, one route at a time, behind the receiver's
 * own switch `INTERNAL_CREDENTIAL_ACCEPT`. The values and their meaning are o11y's
 * (`services/o11y/src/admin-middleware.ts`):
 * - absent, empty or `legacy-only`: the Worker's own legacy check, exactly as before. No verifier
 *   is built, no key set is fetched and no new header is read;
 * - `legacy-and-sts`: a request with the STS bearer header (default `Authorization`) needs a
 *   valid STS token; one without it runs the legacy check;
 * - `sts-only`: only an STS token; the legacy secret is never read;
 * - `disabled`: every request is refused.
 * Any other value refuses every request with 500, never a default. A request that carries both the
 * legacy and STS bearer headers is refused in the STS modes, and a refused STS token is never
 * retried as legacy. Rollback is a redeploy with the value set back to `legacy-only`.
 */
export const INTERNAL_CREDENTIAL_ACCEPT_MODES = [
  'disabled',
  'legacy-only',
  'legacy-and-sts',
  'sts-only',
] as const;
export type InternalCredentialAcceptMode = (typeof INTERNAL_CREDENTIAL_ACCEPT_MODES)[number];

/** The credentials one accept mode admits: its legacy check and its STS verifier. */
export type InternalCredentialAcceptance = { legacy: boolean; sts: boolean };

const ACCEPTANCE: Readonly<Record<InternalCredentialAcceptMode, InternalCredentialAcceptance>> = {
  disabled: { legacy: false, sts: false },
  'legacy-only': { legacy: true, sts: false },
  'legacy-and-sts': { legacy: true, sts: true },
  'sts-only': { legacy: false, sts: true },
};

const InternalCredentialAcceptModeSchema = z.enum(INTERNAL_CREDENTIAL_ACCEPT_MODES);

export type InternalCredentialAcceptanceOptions = {
  /**
   * This deployment is the production one. Production requires STS without a selector: every
   * value but `disabled` reads `sts-only`, so a stale selector can never re-admit a shared secret.
   */
  production?: boolean;
};

/** The credentials `mode` admits, or null when the value is outside the closed set. */
export function internalCredentialAcceptance(
  mode: string | undefined,
  options: InternalCredentialAcceptanceOptions = {}
): InternalCredentialAcceptance | null {
  const configured = mode === undefined || mode === '' ? 'legacy-only' : mode;
  const parsed = InternalCredentialAcceptModeSchema.safeParse(configured);
  if (!parsed.success) return null;
  // Production requires STS without a selector; only an explicit disable still refuses everything.
  if (options.production === true && parsed.data !== 'disabled') return ACCEPTANCE['sts-only'];
  return ACCEPTANCE[parsed.data];
}

/**
 * RFC 9728 protected-resource metadata path of a resource at the origin root; a receiver with a
 * `resourcePath` appends it. Every STS 401 challenge names the receiver's own metadata URL.
 */
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/**
 * The receiver's deployment settings, read only from the Worker's own configuration:
 * - `INTERNAL_CREDENTIAL_ACCEPT` (default `legacy-only`);
 * - `STS_ENVIRONMENT`, the one `env` claim and issuer STS tokens must carry;
 * - `STS_ISSUER`: a loopback issuer origin, used only by the loopback development receiver
 *   (`WORKER_ENV=development`, `STS_ENVIRONMENT=development`).
 * - `STS_RESOURCE_ORIGIN`, this Worker's canonical origin: with the receiver's `resourcePath`, the
 *   RFC 9728 `resource` and the base of the challenge's metadata URL. Exactly an `https:` origin,
 *   or an `http:` origin on a loopback host, whatever the environment. Never the request's Host.
 * The STS settings are read only in an STS mode; missing or invalid, an STS request gets 500.
 */
export type InternalReceiverEnv = {
  INTERNAL_CREDENTIAL_ACCEPT?: string;
  STS_ENVIRONMENT?: string;
  STS_ISSUER?: string;
  STS_RESOURCE_ORIGIN?: string;
  WORKER_ENV?: string;
};

/** One route family's contract: its STS scope, the workloads that may call it, its label. */
export type InternalRouteContract = {
  /** The observation label of the route family, as the legacy counter already writes it. */
  label: string;
  scope: string;
  /** STS policy grants the scope only to these workloads; the receiver repeats the check. */
  workloads: readonly string[];
  /**
   * Workloads the scope additionally admits when the receiver runs against the loopback STS of a
   * local development run (the issuer `sts-local` serves): the local driver's workload names
   * differ from the deployed senders', so a local run admits both. Production checks only
   * `workloads`.
   */
  localWorkloads?: readonly string[];
  /** The header the legacy check reads, so a request carrying both is refused. Required by `admit()`. */
  legacyHeader?: string;
};

/** A route `admit()` may receive: its mixed-credential guard needs the legacy header's name. */
export type LegacyInternalRouteContract = InternalRouteContract & { legacyHeader: string };

/** Metadata document overrides: advertise exactly `scopes` instead of the receiver's own. */
export type MetadataOptions = {
  /**
   * The `scopes_supported` list this response advertises, instead of every route's scope plus
   * `extraScopes`. A caller with a second, stricter resource on the same origin uses it rather
   * than building a duplicate receiver only for its metadata document.
   */
  scopes?: readonly string[];
};

export type InternalServiceReceiverConfig = {
  /** The counter's receiver label, such as `notifications`. */
  receiver: string;
  /** The STS audience of this Worker; every route's scope belongs to it. */
  audience: string;
  /** Every route family of this Worker, for the metadata document. */
  routes: readonly InternalRouteContract[];
  /** The STS bearer header when Authorization is reserved for an independent user proof. */
  authorizationHeader?: string;
  /**
   * The path of this resource under the Worker's origin, such as `/internal`, for a Worker whose
   * origin root already names another protected resource (UTS). The resource becomes
   * `STS_RESOURCE_ORIGIN` plus this path, and its metadata moves to the RFC 9728 section 3.1
   * path-specific URL. Absent: the origin itself, with the metadata at the root path.
   */
  resourcePath?: `/${string}`;
  /**
   * This Worker's fixed origin in each STS environment: the RFC 9728 `resource` and the base of
   * the challenge's metadata URL. A missing entry refuses every STS request with `resource_origin`.
   * With this set, the issuer is `stsIssuerOf(STS_ENVIRONMENT, STS_ISSUER)` and the origin of a
   * loopback issuer is `localOrigin`, or the deployment's loopback `STS_RESOURCE_ORIGIN`.
   * Absent: the receiver reads `STS_RESOURCE_ORIGIN` and the environment's issuer, as before.
   */
  resourceOrigins?: Readonly<Partial<Record<StsEnvironment, string>>>;
  /** The loopback origin of a local run; used with `resourceOrigins` and the loopback issuer. */
  localOrigin?: string;
  /**
   * True on the production deployment. It pins the receiver to STS: `disabled` still refuses every
   * request, and every other selector value reads `sts-only` for both admission and metadata.
   */
  production?: (env: InternalReceiverEnv) => boolean;
  /** Scopes to advertise beside the routes', such as a callback scope another guard checks. */
  extraScopes?: readonly string[];
};

/** Runs the Worker's legacy check, unchanged: null admits, a response refuses. */
export type LegacyCheck = () => Promise<Response | null>;

type ReceiverConfigurationFailure =
  | 'accept_mode'
  | 'sts_environment'
  | 'resource_origin'
  | 'sts_issuer';

export type InternalServiceRefusalReason =
  | FailureReason
  | ReceiverConfigurationFailure
  | 'receiver_disabled'
  | 'mixed_credentials'
  | 'workload_not_allowed';

export type AdmitOptions = {
  waitUntil: (promise: Promise<unknown>) => void;
  /** A Worker without Logpush passes its Analytics Engine sink, as its legacy counter does. */
  sink?: InternalAuthSink;
  bearerInspection?: BearerInspection;
  /** A caller with further authorization requirements records acceptance after those checks. */
  onStsVerified?: (workload: string) => void;
  /** Attach diagnostics to a receiver refusal. The caller still owns legacy checks. */
  onRefusal?: (response: Response, reason: InternalServiceRefusalReason) => Response;
};

export const InternalRpcAuthModeSchema = z.enum(['expand', 'enforce']);
export type InternalRpcAuthMode = z.infer<typeof InternalRpcAuthModeSchema>;

export type InternalRpcRouteContract = Pick<
  InternalRouteContract,
  'label' | 'scope' | 'workloads' | 'localWorkloads'
>;

export type InternalRpcReceiverEnv = Pick<InternalReceiverEnv, 'STS_ENVIRONMENT' | 'STS_ISSUER'>;

export type InternalRpcAdmitOptions = {
  waitUntil: (promise: Promise<unknown>) => void;
  mode?: string;
  expectedCaller?: string;
  sink?: InternalAuthSink;
};

export type InternalRpcRefusalReason =
  | FailureReason
  | 'missing_token'
  | 'malformed_token'
  | 'workload_not_allowed'
  | 'caller_mismatch';

export type InternalRpcUnavailableReason =
  | FailureReason
  | 'auth_mode'
  | 'sts_environment'
  | 'sts_issuer';

export type InternalRpcAdmission =
  | { status: 'admitted'; mode: 'sts'; workload: string }
  | { status: 'admitted'; mode: 'legacy_tokenless' }
  | { status: 'refused'; reason: InternalRpcRefusalReason }
  | { status: 'unavailable'; reason: InternalRpcUnavailableReason };

const InternalRpcTokenSchema = z.string().min(1).regex(/^\S+$/);

const NO_STORE = { 'cache-control': 'no-store' };

type StsRouteConfig = {
  environment: StsEnvironment;
  origin: string;
  issuer: string;
};

const LOOPBACK_HOSTS: Readonly<Record<string, true>> = {
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
};

type ResourceOrigin = { origin: string; hostname: string };

/** An `https:` origin, or an `http:` origin on a loopback host; `undefined` when it is neither. */
function resourceOrigin(configured: string | undefined): ResourceOrigin | undefined {
  if (configured === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return undefined;
  }
  const allowed =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && Object.hasOwn(LOOPBACK_HOSTS, url.hostname));
  if (!allowed || url.origin !== configured) return undefined;
  return { origin: configured, hostname: url.hostname };
}

function stsRouteConfig(
  config: InternalServiceReceiverConfig,
  env: InternalReceiverEnv
): StsRouteConfig | { error: ReceiverConfigurationFailure } {
  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  if (!environment.success) return { error: 'sts_environment' };
  const resolved = environment.data;

  if (config.resourceOrigins !== undefined) {
    const issuer = stsIssuerOf(resolved, env.STS_ISSUER);
    if (issuer === null) return { error: 'sts_issuer' };
    const configured =
      issuer === LOCAL_STS_ISSUER
        ? (env.STS_RESOURCE_ORIGIN ?? config.localOrigin)
        : config.resourceOrigins[resolved];
    const resource = resourceOrigin(configured);
    if (resource === undefined) return { error: 'resource_origin' };
    return {
      environment: resolved,
      origin: resource.origin,
      issuer,
    };
  }

  const resource = resourceOrigin(env.STS_RESOURCE_ORIGIN);
  if (resource === undefined) return { error: 'resource_origin' };
  let issuer: string = STS_ISSUERS[resolved];
  if (
    env.WORKER_ENV === 'development' &&
    resolved === 'development' &&
    Object.hasOwn(LOOPBACK_HOSTS, resource.hostname)
  ) {
    const configuredIssuer = env.STS_ISSUER;
    if (configuredIssuer === undefined) return { error: 'sts_issuer' };
    let localIssuer: URL;
    try {
      localIssuer = new URL(configuredIssuer);
    } catch {
      return { error: 'sts_issuer' };
    }
    if (
      localIssuer.protocol !== 'http:' ||
      !Object.hasOwn(LOOPBACK_HOSTS, localIssuer.hostname) ||
      localIssuer.origin !== configuredIssuer
    ) {
      return { error: 'sts_issuer' };
    }
    issuer = configuredIssuer;
  }
  return {
    environment: resolved,
    origin: resource.origin,
    issuer,
  };
}

function cacheStsVerifiers(audience: string) {
  const verifiers = new Map<string, Verifier<false>>();
  return (environment: StsEnvironment, issuer: string, resourceMetadataUrl?: string) => {
    const key = `${environment}|${issuer}|${resourceMetadataUrl ?? ''}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    const verifier = createVerifier({
      audience,
      environment,
      resourceMetadataUrl,
      sts: { issuer, jwks: httpJwksSource(issuer) },
    });
    verifiers.set(key, verifier);
    return verifier;
  };
}

function allowedStsWorkload(
  caller: Caller,
  route: InternalRpcRouteContract,
  issuer: string
): string | null {
  if (caller.kind !== 'service') return null;
  const workload = caller.workload;
  const allowed =
    route.workloads.includes(workload) ||
    (issuer === LOCAL_STS_ISSUER && route.localWorkloads?.includes(workload));
  return allowed ? workload : null;
}

/** Create at module scope to reuse the STS verifier across RPC calls. */
export function createInternalRpcReceiver(config: { receiver: string; audience: string }) {
  const verifierFor = cacheStsVerifiers(config.audience);
  const { receiver } = config;

  function misconfigured(
    route: string,
    reason: 'auth_mode' | 'sts_environment' | 'sts_issuer'
  ): InternalRpcAdmission {
    console.error(JSON.stringify({ event: 'internal_rpc_misconfigured', receiver, route, reason }));
    return { status: 'unavailable', reason };
  }

  function refused(route: string, reason: InternalRpcRefusalReason): InternalRpcAdmission {
    console.warn(JSON.stringify({ event: 'internal_rpc_sts_refused', receiver, route, reason }));
    return { status: 'refused', reason };
  }

  return {
    async admit(
      token: unknown,
      env: InternalRpcReceiverEnv,
      route: InternalRpcRouteContract,
      options: InternalRpcAdmitOptions
    ): Promise<InternalRpcAdmission> {
      const mode = InternalRpcAuthModeSchema.safeParse(
        options.mode === undefined ? 'expand' : options.mode
      );
      if (!mode.success) return misconfigured(route.label, 'auth_mode');

      if (token === undefined) {
        if (mode.data === 'enforce') return refused(route.label, 'missing_token');
        console.log(
          JSON.stringify({
            event: 'internal_rpc_legacy_tokenless',
            receiver,
            route: route.label,
            caller: options.expectedCaller,
          })
        );
        return { status: 'admitted', mode: 'legacy_tokenless' };
      }

      const parsedToken = InternalRpcTokenSchema.safeParse(token);
      if (!parsedToken.success) return refused(route.label, 'malformed_token');

      const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
      if (!environment.success) return misconfigured(route.label, 'sts_environment');
      const issuer = stsIssuerOf(environment.data, env.STS_ISSUER);
      if (issuer === null) return misconfigured(route.label, 'sts_issuer');

      const result = await verifierFor(environment.data, issuer).verify(
        `Bearer ${parsedToken.data}`,
        { issuer: 'sts', scope: route.scope },
        { waitUntil: options.waitUntil }
      );
      if (!result.ok) {
        const { reason } = result;
        if (result.status !== 503) return refused(route.label, reason);
        console.warn(
          JSON.stringify({
            event: 'internal_rpc_sts_unavailable',
            receiver,
            route: route.label,
            reason,
          })
        );
        return { status: 'unavailable', reason };
      }

      const workload = allowedStsWorkload(result.caller, route, issuer);
      if (workload === null) return refused(route.label, 'workload_not_allowed');
      if (options.expectedCaller !== undefined && workload !== options.expectedCaller) {
        return refused(route.label, 'caller_mismatch');
      }

      observeInternalAuth(receiver, route.label, 'sts', workload, options.sink);
      return { status: 'admitted', mode: 'sts', workload };
    },
  };
}

function observeRefusal(
  options: AdmitOptions,
  response: Response,
  reason: InternalServiceRefusalReason
): Response {
  return options.onRefusal?.(response, reason) ?? response;
}

export type InternalServiceReceiver = {
  /**
   * Admits one request to `route`: null admits it, a response refuses it. Reads only the
   * request's headers, never its body.
   */
  admit: (
    request: Request,
    env: InternalReceiverEnv,
    route: LegacyInternalRouteContract,
    legacy: LegacyCheck,
    options: AdmitOptions
  ) => Promise<Response | null>;
  /** Admits only scoped STS service tokens, without a legacy check or selector. */
  admitSts: (
    request: Request,
    env: InternalReceiverEnv,
    route: InternalRouteContract,
    options: AdmitOptions
  ) => Promise<Response | null>;
  /**
   * `GET` of `metadataPath`: the metadata the STS challenge names, only while the receiver admits
   * STS and its STS settings are valid; otherwise null (the Worker's 404).
   */
  protectedResourceMetadata: (
    env: InternalReceiverEnv,
    options?: MetadataOptions
  ) => Response | null;
  /** Metadata for a strict receiver; returns null only for invalid STS configuration. */
  stsProtectedResourceMetadata: (
    env: InternalReceiverEnv,
    options?: MetadataOptions
  ) => Response | null;
  /** The metadata route's path: `RESOURCE_METADATA_PATH`, plus `resourcePath` when set. */
  metadataPath: string;
};

/**
 * The receiver of one Worker. Create it at module scope: it holds one STS verifier per
 * environment, origin and issuer, built on the first STS request, so its key set serves later
 * requests of the isolate.
 */
export function createInternalServiceReceiver(
  config: InternalServiceReceiverConfig
): InternalServiceReceiver {
  const verifierFor = cacheStsVerifiers(config.audience);
  const resourcePath = config.resourcePath ?? '';
  const metadataPath = `${RESOURCE_METADATA_PATH}${resourcePath}`;
  const authorizationHeader = config.authorizationHeader ?? 'authorization';
  const bearerMethods =
    authorizationHeader.toLowerCase() === 'authorization'
      ? { bearer_methods_supported: ['header'] }
      : {};
  const scopesSupported = [
    ...new Set([...config.routes.map(route => route.scope), ...(config.extraScopes ?? [])]),
  ];

  function misconfigured(reason: ReceiverConfigurationFailure, options: AdmitOptions): Response {
    console.error(
      JSON.stringify({
        event: 'internal_receiver_misconfigured',
        receiver: config.receiver,
        reason,
      })
    );
    return observeRefusal(
      options,
      Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE }),
      reason
    );
  }

  function refused(
    route: InternalRouteContract,
    response: Response,
    reason: InternalServiceRefusalReason,
    options: AdmitOptions
  ): Response {
    // Never the credential: the route family, the status and the rule only.
    console.warn(
      JSON.stringify({
        event: 'internal_receiver_sts_refused',
        receiver: config.receiver,
        route: route.label,
        status: response.status,
        reason,
      })
    );
    return observeRefusal(options, response, reason);
  }

  async function stsCheck(
    request: Request,
    route: InternalRouteContract,
    sts: StsRouteConfig,
    options: AdmitOptions
  ): Promise<Response | null> {
    const metadataUrl = `${sts.origin}${metadataPath}`;
    const metadata = `resource_metadata="${metadataUrl}"`;
    if (
      route.legacyHeader !== undefined &&
      request.headers.has(authorizationHeader) &&
      request.headers.has(route.legacyHeader)
    ) {
      // Two credentials: answer neither, so no request is decided by the weaker one.
      return refused(
        route,
        Response.json(
          { error: 'invalid_request' },
          {
            status: 400,
            headers: {
              ...NO_STORE,
              'www-authenticate': `Bearer error="invalid_request", ${metadata}`,
            },
          }
        ),
        'mixed_credentials',
        options
      );
    }
    const result = await verifierFor(sts.environment, sts.issuer, metadataUrl).verify(
      request.headers.get(authorizationHeader),
      { issuer: 'sts', scope: route.scope },
      { waitUntil: options.waitUntil },
      options.bearerInspection
    );
    if (!result.ok) {
      return refused(route, failureResponse(result), result.reason, options);
    }
    const workload = allowedStsWorkload(result.caller, route, sts.issuer);
    if (workload === null) {
      return refused(
        route,
        Response.json(
          { error: 'insufficient_scope', scope: route.scope },
          {
            status: 403,
            headers: {
              ...NO_STORE,
              'www-authenticate': `Bearer error="insufficient_scope", scope="${route.scope}", ${metadata}`,
            },
          }
        ),
        'workload_not_allowed',
        options
      );
    }
    if (options.onStsVerified === undefined) {
      observeInternalAuth(config.receiver, route.label, 'sts', workload, options.sink);
    } else {
      options.onStsVerified(workload);
    }
    return null;
  }

  async function admitSts(
    request: Request,
    env: InternalReceiverEnv,
    route: InternalRouteContract,
    options: AdmitOptions
  ): Promise<Response | null> {
    const sts = stsRouteConfig(config, env);
    if ('error' in sts) return misconfigured(sts.error, options);
    return stsCheck(request, route, sts, options);
  }

  function stsProtectedResourceMetadata(
    env: InternalReceiverEnv,
    options?: MetadataOptions
  ): Response | null {
    const sts = stsRouteConfig(config, env);
    if ('error' in sts) return null;
    return Response.json(
      {
        resource: `${sts.origin}${resourcePath}`,
        authorization_servers: [sts.issuer],
        ...bearerMethods,
        scopes_supported: options?.scopes === undefined ? scopesSupported : [...options.scopes],
      },
      { headers: { 'cache-control': 'public, max-age=300' } }
    );
  }

  return {
    metadataPath,
    admitSts,
    stsProtectedResourceMetadata,

    async admit(request, env, route, legacy, options) {
      const acceptance = internalCredentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT, {
        production: config.production?.(env) ?? false,
      });
      if (acceptance === null) return misconfigured('accept_mode', options);
      // The default: exactly the legacy path. No verifier, key set or new header read.
      if (acceptance.legacy && !acceptance.sts) return legacy();
      if (!acceptance.legacy && !acceptance.sts) {
        return observeRefusal(
          options,
          Response.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE }),
          'receiver_disabled'
        );
      }
      // The STS bearer and the shared secret each have their own header.
      if (acceptance.legacy && !request.headers.has(authorizationHeader)) return legacy();
      return admitSts(request, env, route, options);
    },

    protectedResourceMetadata(env, options) {
      const acceptance = internalCredentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT, {
        production: config.production?.(env) ?? false,
      });
      return acceptance?.sts === true ? stsProtectedResourceMetadata(env, options) : null;
    },
  };
}
