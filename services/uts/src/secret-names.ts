/**
 * Every runtime secret the sign-in, device grant, mail and attestation readers use, by its STS
 * bundle name (manager folder `/workloads/uts`, policy `services/sts/policy/uts.yaml`).
 * Login rotation has its own binding and never uses this bundle.
 */
export const UTS_SECRET_NAMES = [
  'DEVICE_USER_CODE_KEY',
  'SIGNIN_EMAIL_HASH_KEY',
  'SIGNIN_GOOGLE_CLIENT_SECRET',
  'SIGNIN_OPENAI_CLIENT_SECRET',
  'SIGNIN_ANACONDA_CLIENT_SECRET',
  'SIGNIN_GITHUB_CLIENT_SECRET',
  'SIGNIN_GITLAB_CLIENT_SECRET',
  'SIGNIN_DISCORD_CLIENT_SECRET',
  'SIGNIN_LINKEDIN_CLIENT_SECRET',
  'SIGNIN_APPLE_PRIVATE_KEY',
  'SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY',
  'SIGNIN_WORKOS_API_KEY',
  'UTS_MAILGUN_SENDING_KEY',
  'UTS_TURNSTILE_SECRET_KEY',
  'ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
  'UTS_RUNTIME_DELEGATION_PEPPER',
  'CLIENT_GEO_HASH_KEY',
  // The privileged-DO RPC caller-auth keys (src/dos/rpc-auth.ts), granted by the `uts` STS policy.
  // Read as optional bundle values: until the manager holds values, both read absent and DO RPC
  // rides its legacy dual-accept path, so boot and every request keep working unprovisioned.
  'UTS_DO_RPC_HMAC_KEY',
  'UTS_DO_RPC_HMAC_KEY_PREVIOUS',
] as const;

export type UtsSecretName = (typeof UTS_SECRET_NAMES)[number];
