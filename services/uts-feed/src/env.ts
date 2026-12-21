import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  UTS_ENDPOINTS,
  UTS_FEED_HTTPS_WORKLOADS,
  UtsEnvironmentSchema,
  importFeedRpcKey,
  readFeedRpcSecretKeys,
  type FeedReadsBinding,
  type WidgetGrantReadsBinding,
  type SignerKeysBinding,
  type UtsEndpoints,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { z } from 'zod';

export type Env = {
  UTS_ENVIRONMENT: string;
  /** Dedicated direct Worker secret shared with the mint Worker. */
  UTS_FEED_RPC_HMAC_KEY?: string;
  /**
   * The mint Worker's `SignerKeys` entrypoint, bound with this Worker's deployed name as
   * `props.caller`. Placement does not apply to a named entrypoint, so the read runs where this
   * Worker runs.
   */
  UTS_MINT: SignerKeysBinding;
  /**
   * The mint Worker's `FeedReads` entrypoint, bound the same way: the heads and lists of the two
   * feed objects, which only the mint Worker binds.
   */
  UTS_FEED_READS: FeedReadsBinding;
  /** The mint Worker's widget-grant status entrypoint, for long-lived widget registrations. */
  UTS_WIDGET_GRANTS?: WidgetGrantReadsBinding;
  /**
   * This deployment's version; its id is the deployment-version namespace (`cacheSegment`) for
   * isolate-local held head/list state and fill state (plus the non-list cache path). It is not a
   * zone-cache privacy secret: list zone-cache entries are content-addressed by their verified
   * hash and re-hashed on read, and heads are not zone-cached (src/revocation.ts).
   */
  CF_VERSION_METADATA: WorkerVersionMetadata;
  /**
   * The STS issuer whose service tokens the HTTPS feed accepts: the `iss` it requires and the base
   * of the key-set URL. It must equal `STS_ISSUERS[environment]`; bare loopback `http:` origins are
   * accepted only outside production (production rejects them), for the local end-to-end runs.
   * An unconfigured issuer answers HTTPS routes with 503 `Retry-After: 60`, and a presented
   * `FeedReader` auth token with retryable `unavailable` carrying `retryAfterSeconds` (in
   * production every `FeedReader` call requires a token; outside production tokenless local RPC
   * calls stay admitted on `ctx.props.caller`).
   */
  STS_URL?: string;
  HTTPS_FEED_LIMITER?: RateLimit;
  HTTPS_FEED_UPSTREAM_LIMITER?: RateLimit;
};

/**
 * The HTTPS feed's state in this deployment, one union: `unconfigured` while no STS issuer of this
 * environment is set (the verifier cannot run); `on` with the issuer and the workloads it admits.
 */
export type FeedHttps =
  | { status: 'unconfigured' }
  | {
      status: 'on';
      stsIssuer: string;
      workloads: readonly string[];
    };

export type FeedRpcSigningKey =
  | { status: 'absent' }
  | { status: 'misconfigured' }
  | { status: 'configured'; key: Promise<CryptoKey> };

export type FeedConfig = {
  environment: UtsEnvironment;
  endpoints: UtsEndpoints;
  /**
   * Isolate-state namespace for held head/list state and fill state (plus the non-list cache path),
   * taken from the deployment version id. Not a zone-cache secret.
   */
  cacheSegment: string;
  https: FeedHttps;
  feedRpcKey: FeedRpcSigningKey;
};

const EnvVarsSchema = z.object({
  UTS_ENVIRONMENT: UtsEnvironmentSchema,
  CF_VERSION_METADATA: z.object({ id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/) }),
  STS_URL: z.string().optional(),
});

const LoopbackUrlSchema = z.url({ protocol: /^http$/, hostname: /^(localhost|127\.0\.0\.1)$/ });

/**
 * The STS issuer `stsUrl` names for `environment`, or null: exactly its
 * `STS_ISSUERS` entry, or, outside production, a bare loopback `http:` origin (no path or trailing
 * slash) for the local end-to-end runs, whose `sts-local` signs with its own keys.
 */
function stsIssuerOf(environment: UtsEnvironment, stsUrl: string | undefined): string | null {
  if (stsUrl === undefined) return null;
  if (stsUrl === STS_ISSUERS[environment]) return stsUrl;
  if (environment === 'production') return null;
  const loopback = LoopbackUrlSchema.safeParse(stsUrl);
  return loopback.success && new URL(loopback.data).origin === stsUrl ? stsUrl : null;
}

function httpsOf(environment: UtsEnvironment, vars: z.infer<typeof EnvVarsSchema>): FeedHttps {
  const stsIssuer = stsIssuerOf(environment, vars.STS_URL);
  if (stsIssuer === null) return { status: 'unconfigured' };
  return {
    status: 'on',
    stsIssuer,
    workloads: UTS_FEED_HTTPS_WORKLOADS[environment],
  };
}

/** One parsed config per env object; a Worker deployment's env is fixed for the isolate. */
const configByEnv = new WeakMap<object, FeedConfig>();

/** Validates every plain configuration var once per env object. Called at the start of each entry. */
export function readConfig(env: Env): FeedConfig {
  const held = configByEnv.get(env);
  if (held !== undefined) return held;
  const vars = EnvVarsSchema.parse(env);
  const parsedKeys = readFeedRpcSecretKeys({ UTS_FEED_RPC_HMAC_KEY: env.UTS_FEED_RPC_HMAC_KEY });
  let feedRpcKey: FeedRpcSigningKey;
  if (parsedKeys.status === 'misconfigured') {
    console.error(
      JSON.stringify({
        event: 'uts_feed.feed_rpc.misconfigured_key',
        name: parsedKeys.name,
        length: parsedKeys.length,
      })
    );
    feedRpcKey = { status: 'misconfigured' };
  } else if (parsedKeys.status === 'absent') {
    feedRpcKey = { status: 'absent' };
  } else {
    const key = importFeedRpcKey(parsedKeys.keys[0]);
    void key.catch(() => {});
    feedRpcKey = { status: 'configured', key };
  }
  const config: FeedConfig = {
    environment: vars.UTS_ENVIRONMENT,
    endpoints: UTS_ENDPOINTS[vars.UTS_ENVIRONMENT],
    cacheSegment: vars.CF_VERSION_METADATA.id,
    https: httpsOf(vars.UTS_ENVIRONMENT, vars),
    feedRpcKey,
  };
  configByEnv.set(env, config);
  return config;
}
