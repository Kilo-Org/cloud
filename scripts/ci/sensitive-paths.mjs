// Zero-import leaf module: keep this file free of imports so the KWF receipt
// verifiers can share it without importing any repository code outside
// scripts/ci/.

// Filters in ci-path-filters.json that gate dedicated non-workspace CI jobs.
// Any changed path matching one fails closed to full PR CI.
export const FAIL_CLOSED_FILTERS = [
  'wiring',
  'mobile_ssh_rust',
  'mobile_diagram_host',
  'sts_db_lease',
  'test_scripts',
  'test_scripts_db',
  'session_sync',
  'auto_routing_postgres',
  'harness_sdk',
  'ai_gateway_secure_proxy',
  'ai_gateway',
  'cloud_agent_next',
];

// Paths that must always run full PR CI, never reuse a KWF receipt: auth/SSO/
// session/token/credential/OIDC/policy code, billing/payments/credits/Stripe/
// subscriptions, DB schema/migrations/drizzle, and CI/env/infra/security
// configuration or manifests. Checked before any receipt is accepted; the
// merge queue still runs full CI regardless of receipt state.
const SENSITIVE_PATH_PATTERNS = [
  /^\.github\//,
  /^config\/env\//,
  /^scripts\//,
  /^infra\//,
  /^patches\//,
  /^\.npmrc$/,
  /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json)$/,
  /(?:^|\/)package\.json$/,
  /^services\/(?:sts|uts|git-token-service|scim-sync)\//,
  /^packages\/(?:uts-contracts|sts-contracts|scim-contracts|encryption)\//,
  /^packages\/db\/src\/schema[^/]*(?:\/|$)/,
  /^apps\/ai-gateway\//,
  /^apps\/web\/jest\.config\.ts$/,
  /^packages\/worker-utils\//,
  /(?:^|\/)\.env(?:\.|$)/,
  /(?:^|\/)\.dev\.vars(?:\.|$)/,
  /(?:^|\/)wrangler\.(?:jsonc?|toml)$/,
  /(?:^|\/)vercel\.json$/,
  /(?:^|\/)(?:sqlite-)?schema[^/]*\.ts$/,
  /(?:^|\/)db\/[^/]*schema[^/]*\.ts$/,
  /(?:^|\/)(?:sqlite-|db-)schema[^/]*\.ts$/,
  /(?:^|\/)drizzle(?:\/|$)/,
  /(?:^|\/)migrations\//,
];
const SENSITIVE_PATH_TOKENS = new Set([
  'auth',
  'authenticate',
  'authentication',
  'authorize',
  'authorization',
  'sso',
  'oauth',
  'oauth2',
  'auth2',
  'oidc',
  'session',
  'sessions',
  'token',
  'tokens',
  'secret',
  'secrets',
  'credential',
  'credentials',
  'policy',
  'policies',
  'privileged',
  'authz',
  'rbac',
  'csrf',
  'permission',
  'permissions',
  'signin',
  'signup',
  'signing',
  'crypto',
  'jwt',
  'password',
  'passwords',
  'passphrase',
  'totp',
  'otp',
  'byok',
  'workos',
  'scim',
  'passkey',
  'passkeys',
  'webauthn',
  'login',
  'authenticated',
  'authority',
  'refund',
  'refunds',
  'invoice',
  'invoices',
  'checkout',
  'migrate',
  'kms',
  'encryption',
  'stepup',
  'utsbff',
  'uts',
  'bearer',
  'encrypt',
  'encrypted',
  'decrypt',
  'admin',
  'middleware',
  'env',
  'billing',
  'payment',
  'payments',
  'credit',
  'credits',
  'stripe',
  'subscription',
  'subscriptions',
  'migration',
  'migrations',
  'drizzle',
  'topup',
]);
const SENSITIVE_PATH_PHRASES = new Set([
  'kilo-pass',
  'top-up',
  'step-up',
  'sign-in',
  'uts-bff',
  'work-os',
  'web-authn',
  'signing-key',
  'api-key',
  'private-key',
]);

function pathTokens(file) {
  return file
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isSensitivePath(file) {
  const normalized = file.toLowerCase();
  if (SENSITIVE_PATH_PATTERNS.some(pattern => pattern.test(normalized))) return true;
  const tokens = pathTokens(file.replace(/\bdesign[-_]?tokens?\b/gi, ' '));
  for (let index = 0; index < tokens.length; index += 1) {
    if (SENSITIVE_PATH_TOKENS.has(tokens[index])) return true;
    const phrase = `${tokens[index]}-${tokens[index + 1] ?? ''}`;
    if (SENSITIVE_PATH_PHRASES.has(phrase)) return true;
  }
  return false;
}
