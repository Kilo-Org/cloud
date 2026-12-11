import type { BundleBinding } from '@kilocode/secrets-client';
import type {
  InternalReadProxyKnownService,
  MintRequest,
  MintResult,
} from '@kilocode/sts-contracts';
import type { FeedReaderBinding } from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { AuditDO } from './audit-do';
import type { TokenLedgerDO } from './token-ledger';

export type StsBrokerBinding = {
  mintTokens(request: MintRequest): Promise<MintResult>;
};

export interface Env {
  ENVIRONMENT: string;
  DO_JURISDICTION?: string;
  STS_ISSUER: string;
  WEB_ORIGIN: string;
  IRP_STAFF_ACCOUNT_IDS?: string;
  DB_REPLICA?: Hyperdrive;
  /** One `SecretsBroker` binding: STS token minting and the workload's secret bundle. */
  STS?: StsBrokerBinding & BundleBinding;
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
  webOrigin: string;
  staffAccountIds: ReadonlySet<string>;
};

function parseAccountIdList(raw: string | undefined): ReadonlySet<string> {
  if (raw === undefined) return new Set();
  return new Set(
    raw
      .split(',')
      .map(id => id.trim())
      .filter(id => id.length > 0)
  );
}

export function readConfig(env: Env): ProxyConfig {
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
  const staffAccountIds = parseAccountIdList(env.IRP_STAFF_ACCOUNT_IDS);
  return { environment, doJurisdiction, stsIssuer, webOrigin, staffAccountIds };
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
