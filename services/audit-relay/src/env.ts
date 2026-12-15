import type { RegistryDO } from './dos/RegistryDO';
import type { SignerDO } from './dos/SignerDO';
import type { StreamDO } from './dos/StreamDO';
import type { VerifierDO } from './dos/VerifierDO';
import type { SecretsEnv } from './secrets';

/** `AUDIT_ENVIRONMENT` of the deployment; STS serves the bundle for the matching environment. */
export const AUDIT_ENVIRONMENTS = ['production', 'development'] as const;
export type AuditEnvironment = (typeof AUDIT_ENVIRONMENTS)[number];

export type Env = SecretsEnv & {
  AUDIT_ARCHIVE: R2Bucket;
  AUDIT_STREAM: DurableObjectNamespace<StreamDO>;
  AUDIT_REGISTRY: DurableObjectNamespace<RegistryDO>;
  AUDIT_SIGNER: DurableObjectNamespace<SignerDO>;
  AUDIT_VERIFIER: DurableObjectNamespace<VerifierDO>;
  /**
   * Durable Object jurisdiction. Absent, `''`, and `'none'` all name the base namespace
   * (zero behavior change); `'eu'` routes every stub and identity check through the
   * `'eu'` sub-namespace. Any other value fails closed in `auditDoJurisdiction`.
   */
  AUDIT_DO_JURISDICTION?: string;
  AXIOM_DATASET: string;
  AXIOM_URL: string;
  AUDIT_ENVIRONMENT: AuditEnvironment;
  /** A second STS issuer origin accepted beside the primary during the dedicated-zone cutover. */
  STS_ISSUER_SECONDARY?: string;
  /** Base URL of the Infisical deployment whose organization audit log is exported. */
  INFISICAL_AUDIT_URL?: string;
  /** `false` pauses the scheduled Infisical audit export without removing its cron. */
  INFISICAL_AUDIT_EXPORT_ENABLED?: string;
  /**
   * JSON object of `{ "<stream>": <last pre-cutover sequence> }`. Only raises a stream's hole-scan
   * floor, and the raised floor persists in Durable Object storage.
   */
  AUDIT_LEGACY_FLOOR_OVERRIDES?: string;
  CREDENTIAL_ISSUANCE_RECEIPTS?: string;
  CREDENTIAL_ISSUANCE_WEB_QUEUE?: Pick<Queue<Uint8Array>, 'send'>;
};

/** The jurisdictions an audit Durable Object namespace can be opened in. */
export const AUDIT_DO_JURISDICTIONS = ['none', 'eu'] as const;
export type AuditDoJurisdiction = (typeof AUDIT_DO_JURISDICTIONS)[number];

/**
 * Fails closed on any `AUDIT_DO_JURISDICTION` other than absent, `''`, `'none'`, or `'eu'`,
 * so a typo can never silently open the base (non-EU) namespace when EU was intended.
 */
export function auditDoJurisdiction(env: Pick<Env, 'AUDIT_DO_JURISDICTION'>): AuditDoJurisdiction {
  switch (env.AUDIT_DO_JURISDICTION) {
    case undefined:
    case '':
    case 'none':
      return 'none';
    case 'eu':
      return 'eu';
    default:
      throw new Error('invalid AUDIT_DO_JURISDICTION');
  }
}

export function auditStreamNs(
  env: Pick<Env, 'AUDIT_STREAM' | 'AUDIT_DO_JURISDICTION'>
): DurableObjectNamespace<StreamDO> {
  return auditDoJurisdiction(env) === 'eu' ? env.AUDIT_STREAM.jurisdiction('eu') : env.AUDIT_STREAM;
}

export function auditRegistryNs(
  env: Pick<Env, 'AUDIT_REGISTRY' | 'AUDIT_DO_JURISDICTION'>
): DurableObjectNamespace<RegistryDO> {
  return auditDoJurisdiction(env) === 'eu'
    ? env.AUDIT_REGISTRY.jurisdiction('eu')
    : env.AUDIT_REGISTRY;
}

export function auditSignerNs(
  env: Pick<Env, 'AUDIT_SIGNER' | 'AUDIT_DO_JURISDICTION'>
): DurableObjectNamespace<SignerDO> {
  return auditDoJurisdiction(env) === 'eu' ? env.AUDIT_SIGNER.jurisdiction('eu') : env.AUDIT_SIGNER;
}

export function auditVerifierNs(
  env: Pick<Env, 'AUDIT_VERIFIER' | 'AUDIT_DO_JURISDICTION'>
): DurableObjectNamespace<VerifierDO> {
  return auditDoJurisdiction(env) === 'eu'
    ? env.AUDIT_VERIFIER.jurisdiction('eu')
    : env.AUDIT_VERIFIER;
}
