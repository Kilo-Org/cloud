import { createWorkerBrokerProof } from '@kilocode/secrets-client';
import type { InternalReadProxyKnownService } from '@kilocode/sts-contracts';
import type { FeedReaderBinding } from '@kilocode/uts-contracts';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';
import type { AuditDO } from './audit-do';
import type { TokenLedgerDO } from './token-ledger';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; ENVIRONMENT?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'internal-read-proxy',
  env => env.ENVIRONMENT
);

export interface Env {
  ENVIRONMENT: string;
  DO_JURISDICTION?: string;
  STS_ISSUER: string;
  WEB_ORIGIN: string;
  /** Cloudflare account hosting the billing, Analytics Engine, R2, and profiled Workers. */
  CLOUDFLARE_ACCOUNT_ID: string;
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
const CloudflareAccountIdSchema = z
  .string()
  .regex(/^[a-f0-9]{32}$/, 'CLOUDFLARE_ACCOUNT_ID must be a 32-character lowercase hex string');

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
  cloudflareAccountId: string;
};

type CachedConfig = {
  environment: string;
  doJurisdiction: string | undefined;
  stsIssuer: string;
  webOrigin: string;
  cloudflareAccountId: string;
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
    cachedConfig.cloudflareAccountId === env.CLOUDFLARE_ACCOUNT_ID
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
  const cloudflareAccountId = CloudflareAccountIdSchema.parse(env.CLOUDFLARE_ACCOUNT_ID);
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
    cloudflareAccountId,
  };
  cachedConfig = {
    environment: env.ENVIRONMENT,
    doJurisdiction: env.DO_JURISDICTION,
    stsIssuer: env.STS_ISSUER,
    webOrigin: env.WEB_ORIGIN,
    cloudflareAccountId: env.CLOUDFLARE_ACCOUNT_ID,
    config,
  };
  return config;
}

export function tokenLedgerStub(
  env: Env,
  config: ProxyConfig,
  service: InternalReadProxyKnownService
): DurableObjectStub<TokenLedgerDO> {
  const ns =
    config.doJurisdiction === 'eu' ? env.TOKEN_LEDGER_DO.jurisdiction('eu') : env.TOKEN_LEDGER_DO;
  return ns.get(ns.idFromName(`${config.environment}:ledger:${service}`));
}

export function auditShardStub(
  env: Env,
  config: ProxyConfig,
  shard: 0 | 1 | 2 | 3
): DurableObjectStub<AuditDO> {
  const ns = config.doJurisdiction === 'eu' ? env.AUDIT_DO.jurisdiction('eu') : env.AUDIT_DO;
  return ns.get(ns.idFromName(`${config.environment}:query:${shard}`));
}
