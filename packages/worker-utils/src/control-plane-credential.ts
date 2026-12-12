import { Buffer } from 'node:buffer';

/**
 * Pure identity owner for control-plane credentials, used by the stack proxy and the Worker. The
 * managed credential module in cloud-agent-next mints values; readers use these validators to
 * classify a credential without pulling in minting.
 *
 * The isolated wrapper build cannot resolve worker-utils values, so cloud-agent-next keeps its
 * own copy in `src/shared/control-plane-credential.ts`; that module's parity test holds these
 * parsers equal.
 */
export type ControlCredentialPurpose = 'kilo' | 'github' | 'gitlab' | 'bitbucket' | 'secret';

export const CONTROL_CREDENTIAL_PREFIX = 'kcp1';
export const MAX_CONTROL_CREDENTIAL_LENGTH = 512;

export function isSafeSandboxId(sandboxId: string): boolean {
  return (
    sandboxId.length > 0 &&
    sandboxId.length <= 256 &&
    !/[^A-Za-z0-9._:-]/.test(sandboxId) &&
    sandboxId !== '.' &&
    sandboxId !== '..'
  );
}

export function isControlCredentialPurpose(purpose: string): purpose is ControlCredentialPurpose {
  return (
    purpose === 'kilo' ||
    purpose === 'github' ||
    purpose === 'gitlab' ||
    purpose === 'bitbucket' ||
    purpose === 'secret'
  );
}

export function parseControlPlaneCredential(
  credential: string
): { sandboxId: string; purpose: ControlCredentialPurpose } | null {
  if (credential.length > MAX_CONTROL_CREDENTIAL_LENGTH) return null;
  const parts = credential.split('.');
  if (parts.length !== 4) return null;
  const [prefix, encodedSandboxId, purpose, secret] = parts;
  if (
    prefix !== CONTROL_CREDENTIAL_PREFIX ||
    !encodedSandboxId ||
    !isControlCredentialPurpose(purpose) ||
    secret.length !== 64 ||
    /[^0-9a-f]/.test(secret)
  ) {
    return null;
  }
  const sandboxId = Buffer.from(encodedSandboxId, 'base64url').toString('utf8');
  if (
    !isSafeSandboxId(sandboxId) ||
    Buffer.from(sandboxId).toString('base64url') !== encodedSandboxId
  ) {
    return null;
  }
  return { sandboxId, purpose };
}

export function isControlPlaneCredential(credential: string): boolean {
  return credential.startsWith(CONTROL_CREDENTIAL_PREFIX);
}
