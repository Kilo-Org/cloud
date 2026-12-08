import type { RegistryDO } from './dos/RegistryDO';
import type { SignerDO } from './dos/SignerDO';
import type { StreamDO } from './dos/StreamDO';
import type { VerifierDO } from './dos/VerifierDO';
import type { SecretsEnv } from './secrets';

/** `AUDIT_ENVIRONMENT` of the deployment; STS serves the bundle for the matching environment. */
export const AUDIT_ENVIRONMENTS = ['production', 'staging', 'local'] as const;
export type AuditEnvironment = (typeof AUDIT_ENVIRONMENTS)[number];

export type Env = SecretsEnv & {
  AUDIT_ARCHIVE: R2Bucket;
  AUDIT_STREAM: DurableObjectNamespace<StreamDO>;
  AUDIT_REGISTRY: DurableObjectNamespace<RegistryDO>;
  AUDIT_SIGNER: DurableObjectNamespace<SignerDO>;
  AUDIT_VERIFIER: DurableObjectNamespace<VerifierDO>;
  AXIOM_DATASET: string;
  AXIOM_URL: string;
  AUDIT_ENVIRONMENT: AuditEnvironment;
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
