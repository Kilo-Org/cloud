import { createWorkerBrokerProof } from '@kilocode/secrets-client';
import type {
  InternalReadProxyKnownService,
  InternalReadProxyQueryAuditShard,
} from '@kilocode/sts-contracts';
import type { FeedReaderBinding } from '@kilocode/uts-contracts';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';
import type { AuditDO } from './audit-do';
import type { TokenLedgerDO } from './token-ledger';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; ENVIRONMENT?: string };

/** Cloudflare account that hosts this Worker and all account-scoped upstream APIs. */
export const CF_ACCOUNT_ID = 'e115e769bcdd4c3d66af59d3332cb394';

/** Durable Object bindings declared in wrangler.jsonc and wrangler.test.jsonc. */
export const DO_BINDINGS = {
  tokenLedger: { name: 'TOKEN_LEDGER_DO', className: 'TokenLedgerDO' },
  audit: { name: 'AUDIT_DO', className: 'AuditDO' },
} as const;

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'internal-read-proxy',
  env => env.ENVIRONMENT
);

export interface Env {
  ENVIRONMENT: string;
  DO_JURISDICTION?: string;
  STS_ISSUER: string;
  WEB_ORIGIN: string;
  /**
   * Rollout gate for prefix-scoped R2 v2 grants. Absent or `'false'` keeps v2 mint writes
   * and `list` summary fields off until older readers and audit validators have drained.
   */
  R2_GRANTS_V2_ENABLED?: string;
  /**
   * Direct Cloudflare Worker secrets for the DO RPC HMAC key (production source synced via
   * Infisical Secret Sync, and local/test override). When `IRP_DO_RPC_HMAC_KEY` is valid,
   * `readDoRpcHmacSecrets` short-circuits the STS bundle completely, so key rotation must
   * provision `IRP_DO_RPC_HMAC_KEY_PREVIOUS` via the same direct/Infisical sync path.
   */
  IRP_DO_RPC_HMAC_KEY?: string;
  IRP_DO_RPC_HMAC_KEY_PREVIOUS?: string;
  DB_REPLICA?: Hyperdrive;
  /** One `SecretsBroker` binding: STS token minting and the workload's secret bundle. */
  STS_BROKER_CALLER_HMAC_KEY?: string;
  STS?: StsBinding;
  UTS_FEED?: FeedReaderBinding;
  AUDIT_QUEUE: Queue;
  REQUEST_RATE_LIMITER?: RateLimit;
  TOKEN_LEDGER_DO: DurableObjectNamespace<TokenLedgerDO>;
  AUDIT_DO: DurableObjectNamespace<AuditDO>;
}

const EnvironmentSchema = z.enum(['production', 'development']);
const JurisdictionSchema = z.enum(['eu', 'none']).default('eu');
const R2GrantsV2EnabledSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform(value => value === 'true');

const OriginSchema = z
  .url()
  .refine(value => {
    const u = new URL(value);
    return (
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) &&
      u.pathname === '/' &&
      u.search === '' &&
      u.hash === ''
    );
  }, 'origin must be https or loopback http without path/query/hash')
  .transform(value => value.replace(/\/$/, ''));

export type ProxyConfig = {
  environment: 'production' | 'development';
  doJurisdiction: 'eu' | 'none';
  stsIssuer: string;
  webOrigin: string;
  r2GrantsV2Enabled: boolean;
};

type CachedConfig = {
  environment: string;
  doJurisdiction: string | undefined;
  stsIssuer: string;
  webOrigin: string;
  r2GrantsV2Enabled: string | undefined;
  config: ProxyConfig;
};
let cachedConfig: CachedConfig | null = null;

export function readConfig(env: Env): ProxyConfig {
  if (
    cachedConfig !== null &&
    cachedConfig.environment === env.ENVIRONMENT &&
    cachedConfig.doJurisdiction === env.DO_JURISDICTION &&
    cachedConfig.stsIssuer === env.STS_ISSUER &&
    cachedConfig.webOrigin === env.WEB_ORIGIN &&
    cachedConfig.r2GrantsV2Enabled === env.R2_GRANTS_V2_ENABLED
  ) {
    return cachedConfig.config;
  }
  const environment = EnvironmentSchema.parse(env.ENVIRONMENT);
  const doJurisdiction = JurisdictionSchema.parse(env.DO_JURISDICTION ?? 'eu');
  if (environment === 'production' && doJurisdiction !== 'eu') {
    throw new Error('DO_JURISDICTION must be eu in production');
  }
  const stsIssuer = OriginSchema.parse(env.STS_ISSUER);
  const webOrigin = OriginSchema.parse(env.WEB_ORIGIN);
  const r2GrantsV2Enabled = R2GrantsV2EnabledSchema.parse(env.R2_GRANTS_V2_ENABLED);
  if (
    environment === 'production' &&
    (!stsIssuer.startsWith('https://') || !webOrigin.startsWith('https://'))
  ) {
    throw new Error('production origins must use https');
  }
  const config: ProxyConfig = {
    environment,
    doJurisdiction,
    stsIssuer,
    webOrigin,
    r2GrantsV2Enabled,
  };
  cachedConfig = {
    environment: env.ENVIRONMENT,
    doJurisdiction: env.DO_JURISDICTION,
    stsIssuer: env.STS_ISSUER,
    webOrigin: env.WEB_ORIGIN,
    r2GrantsV2Enabled: env.R2_GRANTS_V2_ENABLED,
    config,
  };
  return config;
}

export function tokenLedgerStub(
  env: Env,
  config: ProxyConfig,
  service: InternalReadProxyKnownService
): DurableObjectStub<TokenLedgerDO> {
  const binding = env[DO_BINDINGS.tokenLedger.name];
  const ns = config.doJurisdiction === 'eu' ? binding.jurisdiction('eu') : binding;
  return ns.get(ns.idFromName(`${config.environment}:ledger:${service}`));
}

export function auditShardStub(
  env: Env,
  config: ProxyConfig,
  shard: InternalReadProxyQueryAuditShard
): DurableObjectStub<AuditDO> {
  const binding = env[DO_BINDINGS.audit.name];
  const ns = config.doJurisdiction === 'eu' ? binding.jurisdiction('eu') : binding;
  return ns.get(ns.idFromName(`${config.environment}:query:${shard}`));
}
