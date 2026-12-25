import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';

/**
 * Every runtime secret the sign-in, device grant, mail and attestation readers use, by its STS
 * bundle name (manager folder `/workloads/uts`, policy `services/sts/policy/uts.yaml`).
 * Login rotation has its own binding and never uses this bundle.
 */
export type UtsSecretName = keyof typeof WORKER_SECRET_CONTRACTS.uts.readerBindings;

export const UTS_SECRET_NAMES: readonly UtsSecretName[] = Object.keys(
  WORKER_SECRET_CONTRACTS.uts.readerBindings
) as UtsSecretName[];
