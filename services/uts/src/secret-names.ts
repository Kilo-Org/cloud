/**
 * Every runtime secret the sign-in, device grant, mail and attestation readers use, by its STS
 * bundle name (manager folder `/workloads/uts`, policy `services/sts/policy/uts.yaml`).
 * Login rotation has its own binding and never uses this bundle. The list lives in the shared
 * Worker secret contract so the STS policy parity check and this reader cannot drift apart.
 */
import { UTS_SECRET_NAMES, type UtsSecretName } from '@kilocode/sts-contracts';

export { UTS_SECRET_NAMES, type UtsSecretName };
