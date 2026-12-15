import { stsAdditionalIssuers, type InternalReadProxyKnownService } from '@kilocode/sts-contracts';
import type { FeedReaderBinding } from '@kilocode/uts-contracts';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';
import type { AuditDO } from './audit-do';
import type { TokenLedgerDO } from './token-ledger';

export interface Env {
  ENVIRONMENT: string;
  DO_JURISDICTION?: string;
  STS_ISSUER: string;
  /** A second STS issuer origin accepted beside `STS_ISSUER` during the dedicated-zone cutover. */
  STS_ISSUER_SECONDARY?: string;
  WEB_ORIGIN: string;
  /**
   * Direct Cloudflare Worker secrets for the DO RPC HMAC key (production source synced via
   * Infisical Secret Sync, and local/test override). When `IRP_DO_RPC_HMAC_KEY` is valid,
   * `readDoRpcHmacSecrets` short-circuits the STS bundle completely, so key rotation must
   * provision `IRP_DO_RPC_HMAC_KEY_PREVIOUS` via the same direct/Infisical sync path.
   */
  IRP_DO_RPC_HMAC_KEY?: string;
  IRP_DO_RPC_HMAC_KEY_PREVIOUS?: string;
  /** `dual-accept` (default, zero-downtime rollout) or `enforce` (absent token refused once keyed). */
  IRP_DO_RPC_AUTH_MODE?: string;
  DB_REPLICA?: Hyperdrive;
  /** One `SecretsBroker` binding: STS token minting and the workload's secret bundle. */
  STS?: StsBinding;
  UTS_FEED?: FeedReaderBinding;
  AUDIT_QUEUE: Queue;
  REQUEST_RATE_LIMITER?: RateLimit;
  TOKEN_LEDGER_DO: DurableObjectNamespace<TokenLedgerDO>;
  AUDIT_DO: DurableObjectNamespace<AuditDO>;
}

const EnvironmentSchema = z.enum(['production', 'development']);
const JurisdictionSchema = z.enum(['eu', 'none']).default('eu');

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
  stsAdditionalIssuers: readonly string[];
  webOrigin: string;
};

type CachedConfig = {
  environment: string;
  doJurisdiction: string | undefined;
  stsIssuer: string;
  stsIssuerSecondary: string | undefined;
  webOrigin: string;
  config: ProxyConfig;
};
let cachedConfig: CachedConfig | null = null;

export function readConfig(env: Env): ProxyConfig {
  if (
    cachedConfig !== null &&
    cachedConfig.environment === env.ENVIRONMENT &&
    cachedConfig.doJurisdiction === env.DO_JURISDICTION &&
    cachedConfig.stsIssuer === env.STS_ISSUER &&
    cachedConfig.stsIssuerSecondary === env.STS_ISSUER_SECONDARY &&
    cachedConfig.webOrigin === env.WEB_ORIGIN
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
  if (
    environment === 'production' &&
    (!stsIssuer.startsWith('https://') || !webOrigin.startsWith('https://'))
  ) {
    throw new Error('production origins must use https');
  }
  const additional = stsAdditionalIssuers(environment, stsIssuer, env.STS_ISSUER_SECONDARY);
  if (additional === null) {
    throw new Error('STS_ISSUER_SECONDARY must be a clean origin beside STS_ISSUER');
  }
  const config: ProxyConfig = {
    environment,
    doJurisdiction,
    stsIssuer,
    stsAdditionalIssuers: additional,
    webOrigin,
  };
  cachedConfig = {
    environment: env.ENVIRONMENT,
    doJurisdiction: env.DO_JURISDICTION,
    stsIssuer: env.STS_ISSUER,
    stsIssuerSecondary: env.STS_ISSUER_SECONDARY,
    webOrigin: env.WEB_ORIGIN,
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
