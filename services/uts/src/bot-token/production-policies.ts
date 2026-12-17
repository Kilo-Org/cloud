/**
 * Production bot-token mint policies (`BOT_TOKEN_POLICIES = "bundled:production"` in wrangler.jsonc).
 *
 * Kept as a reviewed source module instead of an inline Worker `vars` string because Cloudflare
 * Workers caps each plain-text binding at 5,120 bytes (`[code: 10054]`). Every entry is still
 * validated through `BotTokenPoliciesSchema` and `botTokenPolicyProblems` at load time.
 */
export const BUNDLED_PRODUCTION_POLICIES_SELECTOR = 'bundled:production';

export const PRODUCTION_BOT_TOKEN_POLICIES = [
  {
    workload: 'auto-routing-benchmark',
    account: 'bot-internal-benchmark',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: [
      'kilo-gateway:inference',
      'kilo-gateway:benchmark-catalog.read',
      'kilo-api:benchmark-catalog.read',
      'kilo-api:auto-routing.read',
    ],
    lifetimeSeconds: 600,
  },
  {
    workload: 'bouncer-watch',
    account: 'bot-internal-bouncer-watch',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference', 'kilo-api:bouncer-watch-catalog.read'],
    lifetimeSeconds: 600,
  },
  {
    workload: 'ci-kilocode-docs-sync',
    account: 'bot-internal-ci-kilocode-docs-sync',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 600,
  },
  {
    workload: 'ci-kilocode-v2-port-tracker',
    account: 'bot-internal-ci-kilocode-v2-port-tracker',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 600,
  },
  {
    workload: 'ci-kilocode-landing-review-bot',
    account: 'bot-internal-ci-kilocode-landing-review',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 600,
  },
  {
    workload: 'ci-kilocode-publish-version',
    account: 'bot-internal-ci-kilocode-publish-version',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 600,
  },
  {
    workload: 'ci-kilo-bench-eval',
    account: 'bot-internal-ci-kilo-bench-eval',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 3600,
  },
  {
    workload: 'ci-kilo-bench-deepswe',
    account: 'bot-internal-ci-kilo-bench-deepswe',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 3600,
  },
  {
    workload: 'ci-kilo-bench-frontier',
    account: 'bot-internal-ci-kilo-bench-frontier',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 3600,
  },
  {
    workload: 'ci-kilo-bench-smoke',
    account: 'bot-internal-ci-kilo-bench-smoke',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 3600,
  },
  {
    workload: 'ci-handbook-weekly-digest',
    account: 'bot-internal-ci-handbook-weekly-digest',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 600,
  },
  {
    workload: 'ci-handbook-kilo-review',
    account: 'bot-internal-ci-handbook-kilo-review',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 600,
  },
  {
    workload: 'kwf-e2e-runner',
    account: 'bot-internal-kwf-scanner',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 900,
  },
  {
    workload: 'kwf-scanner',
    account: 'bot-internal-kwf-scanner',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 900,
  },
  {
    workload: 'kwf-fixer',
    account: 'bot-internal-kwf-fixer',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 900,
  },
  {
    workload: 'kwf-publisher',
    account: 'bot-internal-kwf-publisher',
    org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    scopes: ['kilo-gateway:inference'],
    lifetimeSeconds: 900,
  },
] as const satisfies readonly unknown[];
