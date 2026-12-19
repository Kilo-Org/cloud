import { RESERVED_ENV_VARS } from '../../shared/runtime-environment.js';
import { ISSUED_CREDENTIAL_ENV_KEYS } from '../../sandbox-control/session-credentials.js';
import { mergeEnvVarsWithStoredSecrets, type EnvelopeKeys } from '../../kms-envelope.js';
import { parseControlPlaneCredential } from '../../shared/control-plane-credential.js';

/**
 * Names the frame takes only from the pre-overlay spec: the runtime org comes
 * from `spec.kilo`, not profile secrets, and the control-runtime and
 * session-identity names come from the platform. SCM names are deliberately
 * excluded — a plaintext var of the same name survives today, so a secret may
 * set one the grant did not issue.
 */
const DELETE_WHEN_UNOWNED_ENV_KEYS: readonly string[] = [
  'KILOCODE_ORGANIZATION_ID',
  ...RESERVED_ENV_VARS,
];

/**
 * Values the grant projects that a profile secret must not displace, beside the
 * credential names. The GitLab grant decides whether the CLI sends telemetry,
 * because the project-scoped capability cannot redeem the instance-level
 * endpoint that the CLI would call.
 */
const RESTORED_GRANT_ENV_KEYS: readonly string[] = ['GLAB_SEND_TELEMETRY'];

export type FrameEnvInput = {
  /** The grant-projected route spec env, before the secret overlay. */
  specEnv: Record<string, string> | undefined;
  /** The DO-private encrypted-secrets snapshot, opaque to the shared schema. */
  encryptedSecrets: Record<string, unknown> | undefined;
  keys: EnvelopeKeys;
};

export type FrameEnvResult = {
  /** The merged env; the same object when there are no secrets. */
  env: Record<string, string> | undefined;
  /** Names the wrapper should redact: only keys whose value is the decrypted secret. */
  secretEnvKeys: string[];
};

/**
 * Copies `specEnv`, overlays the decrypted profile secrets, then restores the
 * credential keys the grant already projected. Decryption throws when a legacy
 * secret has no private key or a KMS secret cannot be opened. Presence is
 * `Object.hasOwn`, not truthiness, so a key projected with an empty string is
 * still restored. The merged env is returned, never written back to the route.
 */
export async function buildFrameEnv(input: FrameEnvInput): Promise<FrameEnvResult> {
  const encrypted = input.encryptedSecrets;
  if (encrypted === undefined || Object.keys(encrypted).length === 0) {
    return { env: input.specEnv, secretEnvKeys: [] };
  }
  const preOverlay = input.specEnv ?? {};
  const merged = await mergeEnvVarsWithStoredSecrets(preOverlay, encrypted, input.keys);
  const restored = new Set<string>();
  const networkKeys = Object.keys(preOverlay).filter(
    key => parseControlPlaneCredential(preOverlay[key])?.purpose === 'secret'
  );
  for (const key of [...RESTORED_GRANT_ENV_KEYS, ...ISSUED_CREDENTIAL_ENV_KEYS, ...networkKeys]) {
    if (Object.hasOwn(preOverlay, key)) {
      merged[key] = preOverlay[key];
      restored.add(key);
    }
  }
  for (const key of DELETE_WHEN_UNOWNED_ENV_KEYS) {
    if (!Object.hasOwn(preOverlay, key) && Object.hasOwn(encrypted, key)) delete merged[key];
  }
  const secretEnvKeys = Object.keys(encrypted).filter(
    key => Object.hasOwn(merged, key) && !restored.has(key)
  );
  return { env: merged, secretEnvKeys };
}
