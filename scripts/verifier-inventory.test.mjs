// Phase 4 surface inventory. SURFACES below is design section 9.6 (decision Q1,
// updated 2026-11-28), in its order: 26 entries, without the retired
// `services/images-mcp` and `services/db-proxy`, plus `services/github-egress`,
// whose verifier this change adds to the surface list. The scan (verifier-inventory.mjs)
// reads the tracked production source of every workspace; a credential check outside the
// listed surfaces fails the test until a decision lists it or an exact file
// exception below records why it is not a Kilo verifier.
//
// Limits of the scan: it matches source patterns, not a syntax tree.
// - Paths and languages: only tracked JavaScript and TypeScript sources under
//   the pnpm workspace roots; shell, container, Python and Go code, generated or
//   untracked files, and code in other repositories (Pages) are not read. Test
//   code is skipped by path: `.d.ts`, `*.test.*`, `*.spec.*` and `*.stories.*`
//   files, any directory named `test`, `tests`, `__tests__`, `__mocks__`,
//   `fixtures`, `e2e` or `scripts`, and `*test-setup*`, `vitest.config*`,
//   `vitest.setup*` and `playwright.config*` files.
// - Comments: a line that starts with `//`, `/*` or `*` is skipped; a block
//   comment that starts mid-line, or a block line without a leading `*`, is read
//   as code, and code after `*/` on a skipped line is not read.
// - Plain comparisons: only `===` or `!==` against an `env.*_SECRET|TOKEN|KEY`
//   binding, beside an inbound header or bearer read; any other hand-rolled
//   comparison is missed.
// - Re-exports and indirection: a verifier reached through `export *` from a
//   helper module, `require()`, a dynamic `import()`, or `crypto.subtle` under
//   another name is missed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  fileSignals,
  inventoryViolations,
  isProductionFile,
  scanLiveRepository,
  scanRepository,
  workspaceDirs,
  workspacePatterns,
} from './verifier-inventory.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const readRepoFile = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// `dir` rows are live workspaces with hits the scan must still find. The other
// rows record what the source shows for a surface that has no workspace here.
const SURFACES = [
  {
    entry: 'apps/web',
    dir: 'apps/web',
    evidence: [
      ['apps/web/src/lib/internal-api-auth.ts', 'primitive'],
      // The shared OAuth connect handler invoked by the provider connect routes, including
      // the Slack reinstall route.
      ['apps/web/src/lib/integrations/oauth/common.ts', 'helper-call'],
    ],
  },
  {
    entry: 'apps/ai-gateway',
    dir: 'apps/ai-gateway',
    evidence: [
      ['apps/ai-gateway/src/app/api/v1/models/route.ts', 'web-shared-import'],
      [
        'apps/ai-gateway/src/app/api/v1/internal/auto-routing/denied-models/route.ts',
        'web-shared-import',
      ],
    ],
  },
  {
    entry: 'apps/ai-gateway-secure-proxy',
    dir: 'apps/ai-gateway-secure-proxy',
    evidence: [['apps/ai-gateway-secure-proxy/src/lib/credential-admission.ts', 'verify-library']],
  },
  {
    entry: 'services/ai-attribution',
    dir: 'services/ai-attribution',
    evidence: [['services/ai-attribution/src/util/auth.ts', 'helper-call']],
  },
  {
    entry: 'services/auto-routing',
    dir: 'services/auto-routing',
    evidence: [
      ['services/auto-routing/src/caller-auth.ts', 'helper-call'],
      // The STS verifier of every guarded route; the shared-secret helper is gone.
      ['services/auto-routing/src/auth.ts', 'primitive'],
    ],
  },
  {
    entry: 'services/auto-routing-benchmark',
    dir: 'services/auto-routing-benchmark',
    evidence: [
      // The STS verifier of every guarded route; the shared-secret helper is gone.
      ['services/auto-routing-benchmark/src/auth.ts', 'primitive'],
      ['services/auto-routing-benchmark/src/case-inference-capability.ts', 'helper-call'],
    ],
  },
  {
    entry: 'services/cloud-agent-next',
    dir: 'services/cloud-agent-next',
    evidence: [
      ['services/cloud-agent-next/src/validate-kilo-token.ts', 'helper-call'],
      // The internal shared-secret comparison and the shared receiver's STS admission for every
      // `/internal/*` route, the internal tRPC procedures and the balance bypass.
      ['services/cloud-agent-next/src/internal-service-auth.ts', 'primitive'],
      ['services/cloud-agent-next/src/internal-route-auth.ts', 'primitive'],
    ],
  },
  {
    entry: 'services/git-token-service',
    dir: 'services/git-token-service',
    evidence: [['services/git-token-service/src/index.ts', 'helper-call']],
  },
  {
    entry: 'services/github-app-relay',
    dir: 'services/github-app-relay',
    // Verifies production STS's service token for the github-app-relay audience
    // (its only caller); it holds no GitHub credential of its own.
    evidence: [
      ['services/github-app-relay/src/main.ts', 'verify-library'],
      ['services/github-app-relay/src/relay.ts', 'verify-library'],
    ],
  },
  {
    entry: 'services/github-egress',
    dir: 'services/github-egress',
    // Verifies the caller's STS service token for the github-egress audiences; it
    // holds no GitHub credential of its own.
    evidence: [
      ['services/github-egress/src/main.ts', 'verify-library'],
      ['services/github-egress/src/egress.ts', 'verify-library'],
    ],
  },
  {
    entry: 'services/kilo-chat',
    dir: 'services/kilo-chat',
    evidence: [
      ['services/kilo-chat/src/auth.ts', 'helper-call'],
      ['services/kilo-chat/src/auth-bot.ts', 'primitive'],
    ],
  },
  {
    entry: 'services/event-service',
    dir: 'services/event-service',
    evidence: [
      ['services/event-service/src/auth.ts', 'helper-call'],
      ['services/event-service/src/index.ts', 'primitive'],
    ],
  },
  {
    entry: 'services/notifications',
    dir: 'services/notifications',
    evidence: [
      ['services/notifications/src/auth.ts', 'helper-call'],
      ['services/notifications/src/index.ts', 'primitive'],
    ],
  },
  {
    entry: 'services/session-sync',
    dir: 'services/session-sync',
    evidence: [
      ['services/session-sync/src/auth.ts', 'helper-call'],
      // The erase route admits only scoped STS tokens.
      ['services/session-sync/src/internal.ts', 'primitive'],
    ],
  },
  {
    entry: 'services/session-ingest',
    dir: 'services/session-ingest',
    evidence: [
      ['services/session-ingest/src/middleware/kilo-jwt-auth.ts', 'helper-call'],
      ['services/session-ingest/src/app.ts', 'primitive'],
    ],
  },
  {
    entry: 'services/user-data-export',
    dir: 'services/user-data-export',
    evidence: [['services/user-data-export/src/index.ts', 'helper-call']],
  },
  {
    entry: 'services/internal-read-proxy',
    dir: 'services/internal-read-proxy',
    evidence: [['services/internal-read-proxy/src/auth.ts', 'verify-library']],
  },
  {
    entry: 'services/usage-ingest',
    dir: 'services/usage-ingest',
    evidence: [['services/usage-ingest/src/publish-auth.ts', 'primitive']],
  },
  {
    entry: 'services/o11y',
    dir: 'services/o11y',
    evidence: [['services/o11y/src/admin-middleware.ts', 'primitive']],
  },
  {
    entry: 'services/pages',
    // The verifier runs in nteract/nteract; this repository holds the pin and
    // the web app's side of the exchange (section 9.1).
    external: {
      dir: 'services/pages',
      pin: 'services/pages/source.json',
      repository: 'nteract/nteract',
      webSide: ['apps/web/src/lib/pages-auth/pages-auth-caller.ts', 'helper-call'],
    },
  },
  {
    entry: 'services/kilo-mcp',
    dir: 'services/kilo-mcp',
    evidence: [['services/kilo-mcp/src/index.ts', 'oauth-provider']],
  },
  {
    entry: 'services/security-auto-analysis',
    dir: 'services/security-auto-analysis',
    evidence: [['services/security-auto-analysis/src/index.ts', 'primitive']],
  },
  {
    entry: 'services/webhook-agent-ingest',
    dir: 'services/webhook-agent-ingest',
    evidence: [
      ['services/webhook-agent-ingest/src/util/auth.ts', 'primitive'],
      ['services/webhook-agent-ingest/src/routes/callbacks.ts', 'helper-call'],
    ],
  },
  {
    entry: 'services/model-eval-ingest',
    dir: 'services/model-eval-ingest',
    // The sync route calls the strict STS receiver.
    evidence: [['services/model-eval-ingest/src/index.ts', 'primitive']],
  },
  {
    entry: 'services/security-sync',
    dir: 'services/security-sync',
    // Both Web control routes use the strict STS receiver.
    evidence: [['services/security-sync/src/index.ts', 'primitive']],
  },
  {
    entry: 'services/deploy-infra and app-builder',
    removedInSource: {
      paths: ['services/deploy-infra', 'services/app-builder'],
      removedBy: '726db206d4bf (#8317, 2026-10-22)',
    },
  },
  {
    entry: 'services/kilo-ops',
    removedInSource: {
      paths: ['services/kilo-ops'],
      removedBy: 'chore/remove-kilo-ops (2026-12-22)',
    },
  },
  {
    entry: 'packages/mcp-gateway',
    removedInSource: {
      paths: ['packages/mcp-gateway', 'services/mcp-gateway'],
      removedBy: '0763ba3c3df2 (#8156, 2026-10-19)',
    },
  },
];

// KiloClaw keeps its current credentials until it retires (decision Q12), so
// its workspaces, the nested controller and plugins included, are excluded.
const EXCLUDED_DIRS = ['services/kiloclaw'];

// Every file outside the listed surfaces and KiloClaw that has hits: the exact
// count of each kind, and for a third-party check the issuer or header it pins.
// The third-party workspaces of section 9.6 (scim-sync, gmail-push,
// kiloclaw-inbound-email) have no other allowance.
const sharedWeb = 'Shared web code that runs only in apps/web and apps/ai-gateway (rows 1 and 2)';
const sharedWorker = 'Definition of a shared legacy verifier; its callers are classified';
const EXCEPTIONS = {
  'apps/storybook/src/components/TrialStateSlider.tsx': {
    reason: 'Storybook (no requests): organization trial helpers from web-shared',
    signals: { 'web-shared-import': 1 },
    pins: ["'@kilocode/web-shared/lib/organizations/trial-utils'"],
  },
  'apps/storybook/src/mockData/organizations.ts': {
    reason: 'Storybook (no requests): organization schema from web-shared',
    signals: { 'web-shared-import': 1 },
    pins: ["'@kilocode/web-shared/lib/organizations/organization-types'"],
  },
  'apps/storybook/src/mockData/providers.ts': {
    reason: 'Storybook (no requests): OpenRouter model schema from web-shared',
    signals: { 'web-shared-import': 1 },
    pins: ["'@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types'"],
  },
  'apps/extension/src/shared/local-agents/encoding.ts': {
    reason: 'Browser extension: MAC of the local agent pairing, checked on the client',
    signals: { primitive: 1 },
    pins: ['verifyHubMac'],
  },
  'packages/auto-routing-contracts/src/custom-router.ts': {
    reason: 'Definition of verifyAutoDecision (decision token); called from web-shared',
    signals: { 'helper-call': 1, primitive: 1 },
    pins: ['export async function verifyAutoDecision('],
  },
  'packages/sts-contracts/src/broker-auth.ts': {
    reason:
      'Definition of the SecretsBroker per-workload caller HMAC proof (T6-C2): STS verifies a proof its own caller workloads mint under per-workload keys STS holds; it admits no inbound Kilo API credential, so it is not a phase 4 verifier',
    signals: { primitive: 1 },
    pins: [
      'export async function verifyBrokerCallerProof(',
      'constantTimeEqual(expected, presentedBytes)',
      'subtle.timingSafeEqual(a, b)',
    ],
  },

  'packages/encryption/src/timing-safe-equal.ts': {
    reason: 'Definition of timingSafeEqual',
    signals: { primitive: 1 },
    pins: ['export function timingSafeEqual('],
  },
  'packages/encryption/src/ssh-signing.ts': {
    reason:
      'Git commit SSH signature self-verification against the stored signing public key (key_mismatch guard); it checks an OpenSSH signature, not a Kilo API credential',
    signals: { primitive: 1 },
    pins: [
      'export async function verifyGitCommitSshSigRawSignature(',
      'export async function signGitCommitSshSigWithRawSigner(',
    ],
  },
  'packages/verify/src/dpop.ts': {
    reason:
      'The shared verification library of design section 7 (RFC 9449 DPoP proof verification)',
    signals: { primitive: 2 },
  },
  'packages/verify/src/jws.ts': {
    reason: 'The shared verification library of design section 7',
    signals: { primitive: 1 },
  },
  'packages/verify/src/pat.ts': {
    reason: 'The shared verification library of design section 7',
    signals: { primitive: 1 },
  },
  'packages/web-shared/src/lib/ai-gateway/auto-model/auto-decision.ts': {
    reason: sharedWeb,
    signals: { 'helper-call': 1, 'helper-import': 1 },
  },
  'packages/web-shared/src/lib/ai-gateway/benchmark-case-admission.ts': {
    reason: sharedWeb,
    signals: { 'helper-call': 1, 'helper-import': 1 },
  },
  'packages/web-shared/src/lib/ai-gateway/gateway-account-rate-limit.ts': {
    reason: sharedWeb,
    signals: { 'helper-call': 1, 'helper-import': 1 },
  },
  'packages/web-shared/src/lib/ai-gateway/handlers/auto-routing-denied-models.ts': {
    reason: `${sharedWeb}: checks the legacy bearer or constructs the scoped Auto Routing STS verifier`,
    signals: { primitive: 1, 'verify-library': 1 },
    pins: ["'@kilocode/verify'"],
  },
  'packages/web-shared/src/lib/ai-gateway/handlers/production-sts-route.ts': {
    reason: `${sharedWeb}: the extracted production-only STS route verifier shared by the Auto Routing and Benchmark gateway routes`,
    signals: { 'verify-library': 1 },
    pins: ['export function productionStsRoute(', "'@kilocode/verify'"],
  },
  'packages/web-shared/src/lib/ai-gateway/handlers/bot-catalog-auth.ts': {
    reason: `${sharedWeb}: admits the exact bots at their respective catalog scopes`,
    signals: { 'verify-library': 1 },
    pins: [
      'KILO_API_BENCHMARK_CATALOG_SCOPE',
      'KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE',
      'KILO_API_WATCH_CATALOG_SCOPE',
    ],
  },
  'packages/web-shared/src/lib/ai-gateway/handlers/gateway-bearer.ts': {
    reason: `${sharedWeb}: selects the Gateway bearer family, verifies the runtime proxy attestation, and calls the legacy verifier for ordinary and isolated inference`,
    signals: { 'helper-call': 5, 'helper-import': 2 },
    pins: ["'@kilocode/web-shared/lib/user/server'"],
  },
  'packages/web-shared/src/lib/ai-gateway/handlers/gateway-uts-access.ts': {
    reason: `${sharedWeb}: inspects a bearer's scope hint and calls the injected Gateway UTS verifier`,
    signals: { 'verify-library': 1 },
    pins: ["'@kilocode/verify'"],
  },
  'packages/web-shared/src/lib/ai-gateway/handlers/gateway-uts-verifier.ts': {
    reason: `${sharedWeb}: constructs the scoped kilo-gateway UTS verifier and checks the internal proxy proof for automation inference`,
    signals: { 'verify-library': 1, 'helper-call': 1, 'helper-import': 1 },
    pins: ["'@kilocode/verify'", "'@kilocode/worker-utils/runtime-proxy-attestation'"],
  },
  'packages/web-shared/src/lib/ai-gateway/handlers/catalog-bearer-attempt.ts': {
    reason: `${sharedWeb}: bounds the authorization input for dispatch in Gateway and selects the catalog verifier from unverified claims`,
    signals: { 'verify-library': 1 },
    pins: ["'@kilocode/verify/limits'"],
  },
  'services/latency-ingest/src/ingest.ts': {
    reason:
      'verifies the legacy Kilo JWT for the latency-ingest resource before any sample is read',
    signals: { 'helper-call': 1, 'helper-import': 1 },
    pins: ["'@kilocode/worker-utils/kilo-token-policy'", 'verifyKiloTokenForResource'],
  },
  'packages/web-shared/src/lib/tokens.ts': {
    reason: sharedWeb,
    signals: { 'helper-call': 1, primitive: 1, 'auth-library-import': 1 },
  },
  'packages/web-shared/src/lib/trpc/init.ts': {
    reason: sharedWeb,
    signals: { 'helper-call': 1, 'helper-import': 1 },
  },
  'packages/web-shared/src/lib/user/kilo-api-bearer-family.ts': {
    reason: `${sharedWeb}: reads a bearer's family from its header and the PAT prefix only`,
    signals: { 'verify-library': 3 },
    pins: [
      "'@kilocode/verify/bearer-family'",
      "'@kilocode/verify/limits'",
      "'@kilocode/verify/pat-format'",
    ],
  },
  'packages/web-shared/src/lib/user/kilo-api-uts-transport.ts': {
    reason: `${sharedWeb}: constructs the scoped kilo-api UTS bearer verifier`,
    signals: { 'verify-library': 1 },
    pins: ["'@kilocode/verify'"],
  },
  'packages/web-shared/src/lib/user/server.ts': {
    reason: sharedWeb,
    signals: { 'helper-call': 8, 'helper-import': 3, 'auth-library-import': 1 },
  },
  'packages/web-shared/src/lib/user/uts-environment-transport.ts': {
    reason: `${sharedWeb}: supplies environment-pinned UTS key-set and authenticated feed ports`,
    signals: { 'verify-library': 1 },
    pins: ["'@kilocode/verify'"],
  },
  'packages/web-shared/src/lib/uts-bff/browser-session-config.ts': {
    reason: `${sharedWeb}: the kilo-web BFF compares its own session cookie's pepper binding with the account's current pepper in constant time; no inbound token`,
    signals: { primitive: 1 },
    pins: [
      'export function isBrowserSessionBindingCurrent(',
      'const right = Buffer.from(browserSessionPepperBinding(pepper));',
    ],
  },
  'packages/web-shared/src/lib/uts-bff/browser-session.ts': {
    reason: `${sharedWeb}: the kilo-web BFF compares the callback's OAuth state with its own transaction cookie, and a prior session handle with the new one, in constant time; UTS checks the code`,
    signals: { primitive: 1 },
    pins: [
      'function sameValue(received: string, expected: string): boolean {',
      "if (!sameValue(state, transaction.state)) return restart('state_mismatch');",
    ],
  },
  'packages/web-shared/src/lib/uts-bff/credential-management.ts': {
    reason: `${sharedWeb}: the BFF checks the format and checksum of a newly issued outbound PAT before disclosing it; it does not admit an inbound bearer`,
    signals: { 'verify-library': 1 },
    pins: [
      "import { parseBotKey, parsePat } from '@kilocode/verify';",
      'parsePat(parsed.data.token).ok',
      'parseBotKey(parsed.data.token).ok',
    ],
  },
  'packages/web-shared/src/lib/uts-bff/dbsc.ts': {
    reason: `${sharedWeb}: the kilo-web BFF compares its own HMAC challenge MAC in constant time for opt-in Device Bound Session Credentials (DBSC); UTS browser session verification remains authoritative`,
    signals: { primitive: 1 },
    pins: [
      'function sameMac(received: string, expected: string): boolean {',
      'return a.length === b.length && timingSafeEqual(a, b);',
    ],
  },
  'packages/web-shared/src/lib/uts-bff/kilo-web-key.ts': {
    reason: `${sharedWeb}: the kilo-web BFF proves its own configured signing key by verifying a fixed probe with that key's public half; no inbound token`,
    signals: { primitive: 1 },
    pins: [
      "const PROBE = new TextEncoder().encode('kilo-web signing key check');",
      'await crypto.subtle.verify(operationAlgorithm, publicKey, signature, PROBE)',
    ],
  },
  'packages/worker-utils/src/callback-token.ts': {
    reason: sharedWorker,
    signals: { 'helper-call': 1 },
  },
  'packages/worker-utils/src/connection-ticket.ts': {
    reason:
      'Definition of the connection ticket MAC verifier shared by the listed event-service and session-ingest surfaces',
    signals: { primitive: 2 },
    pins: [
      'export function createConnectionTicketCodec(',
      'const verifyConnectionTicket = async (',
    ],
  },
  'packages/worker-utils/src/git-token-assertion.ts': {
    reason: 'The shared proof format signs in Web and verifies only at the Git Token receiver.',
    signals: { 'helper-call': 1, primitive: 1, 'auth-library-import': 1 },
    pins: [
      'export async function verifyGitUserAssertion(',
      'key?.alg !== alg',
      'algorithms: [key.alg]',
    ],
  },
  'packages/worker-utils/src/export-dispatch-target.ts': {
    reason:
      'Definition of the export dispatch target binding: the listed apps/web producer mints it and the listed user-data-export surface verifies it against the same secret; the receiver also matches the bearer jti, export and generation.',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['export async function verifyExportDispatchTarget('],
  },
  'packages/worker-utils/src/internal-service-receiver.ts': {
    reason:
      'The shared internal-route STS receiver and bearer-scope hint use @kilocode/verify; the hint only selects a receiver, and that receiver verifies the token. Adopting Workers are the verification surfaces.',
    signals: { 'verify-library': 2 },
    pins: [
      'export function createInternalServiceReceiver(',
      "export { inspectBearerScope, type BearerInspection } from '@kilocode/verify'",
    ],
  },
  'packages/worker-utils/src/kilo-token-auth.ts': {
    reason: sharedWorker,
    signals: { 'helper-call': 4 },
  },
  'packages/worker-utils/src/kilo-token-policy.ts': {
    reason: sharedWorker,
    signals: { 'helper-call': 5 },
  },
  'packages/worker-utils/src/kilo-token-verification.ts': {
    reason: sharedWorker,
    signals: { 'helper-call': 1, primitive: 1, 'auth-library-import': 1 },
  },
  'packages/worker-utils/src/kilo-token.ts': {
    reason: sharedWorker,
    signals: { 'helper-call': 2 },
  },
  'packages/worker-utils/src/runtime-authorization.ts': {
    reason: sharedWorker,
    signals: { 'helper-call': 2, primitive: 1, 'auth-library-import': 1 },
  },
  'packages/worker-utils/src/runtime-proxy-attestation.ts': {
    reason: sharedWorker,
    signals: { 'helper-call': 2 },
  },
  'packages/worker-uts-auth/src/shared.ts': {
    reason:
      'Shared definition of userBearerFamily, which classifies credentials through @kilocode/verify/bearer-family without verifying a token, and of createUtsVerifierCache, which constructs UTS user-token verifiers with the UTS issuer',
    signals: { 'verify-library': 2 },
    pins: [
      "'@kilocode/verify/bearer-family'",
      'export function userBearerFamily(',
      'issuer: UTS_ENDPOINTS[target.environment].issuer',
    ],
  },
  'packages/worker-uts-auth/src/index.ts': {
    reason:
      'Shared Worker user-route gate for UTS user tokens only (UTS issuer, no STS issuer, no PAT port), using the shared UTS verifier cache; each Worker that adopts it is a listed surface',
    signals: { 'verify-library': 1 },
    pins: [
      "'@kilocode/verify'",
      {
        file: 'packages/worker-uts-auth/src/shared.ts',
        contains: 'issuer: UTS_ENDPOINTS[target.environment].issuer',
      },
    ],
  },
  'packages/worker-uts-auth/src/auth-gate.ts': {
    reason:
      'Shared Worker unified auth gate for UTS user access tokens and UTS PATs with compile-time-enforced organization + SSO authorization, using the shared UTS verifier cache; each adopting Worker is a listed surface',
    signals: { 'verify-library': 1 },
    pins: [
      "'@kilocode/verify'",
      {
        file: 'packages/worker-uts-auth/src/shared.ts',
        contains: 'issuer: UTS_ENDPOINTS[target.environment].issuer',
      },
    ],
  },
  'services/code-review-infra/src/backend-auth.ts': {
    reason:
      'The review routes take a scoped STS service token for the code-review audience through the shared receiver (`.admitSts`); `/health` and unmatched paths are public and carry no credential, so no shared secret is compared',
    signals: { primitive: 1 },
    pins: ['audience: CODE_REVIEW_STS_AUDIENCE,'],
  },
  'services/gmail-push/src/auth/oidc.ts': {
    reason: 'Third party (section 9.6): Google OIDC push token',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['https://accounts.google.com', 'https://www.googleapis.com/oauth2/v3/certs'],
  },
  'services/sts/src/dos/capability-auth.ts': {
    reason:
      'STS internal Durable Object RPC capability: STS verifies an HMAC token it mints itself for its own same-Worker object calls, keyed by its own Worker secret; not an inbound Kilo API credential accepted by a phase 4 verifier',
    signals: { primitive: 1 },
    pins: ['crypto.subtle.timingSafeEqual(expected, presentedBytes)'],
  },
  'services/sts/src/dos/TokenKeySetDO.ts': {
    reason:
      'STS snapshot bootstrap verifies a locally signed challenge against its pinned public key(s), not an inbound credential',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: [
      'const proof = await new CompactSign(new TextEncoder().encode(version))',
      'await compactVerify(proof, publicKey, { algorithms: [alg] });',
    ],
  },
  'services/sts/src/jwks-snapshot.ts': {
    reason:
      'STS signed JWKS snapshot helper verifies a locally pinned EdDSA or ML-DSA-87 snapshot JWS, not an inbound API credential',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: [
      'header.typ !== JWKS_SNAPSHOT_TYPE',
      'const { payload } = await compactVerify(jws, key, { algorithms: [alg] });',
    ],
  },
  'services/sts/src/identity/verify.ts': {
    reason: 'STS workload identity: Fly, GitHub Actions, GCP and Vercel OIDC tokens',
    signals: { primitive: 2, 'auth-library-import': 1 },
    pins: [
      {
        file: 'services/sts/src/constants.ts',
        contains: "export const FLY_OIDC_ISSUER_PREFIX = 'https://oidc.fly.io/';",
      },
      {
        file: 'services/sts/src/constants.ts',
        contains:
          "export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';",
      },
      {
        file: 'services/sts/src/constants.ts',
        contains: "export const GCP_OIDC_ISSUER = 'https://accounts.google.com';",
      },
      {
        file: 'packages/sts-contracts/src/token.ts',
        contains: "export const VERCEL_ISSUER_PREFIX = 'https://oidc.vercel.com/';",
      },
      "if (issuer === GITHUB_OIDC_ISSUER) return 'github';",
      "if (issuer === GCP_OIDC_ISSUER) return 'gcp';",
      "if (issuer.startsWith(VERCEL_ISSUER_PREFIX)) return 'vercel';",
      "if (issuer.startsWith(FLY_OIDC_ISSUER_PREFIX)) return 'fly';",
      'const issuer = issuerForPolicyIdentity(policy.identity);',
    ],
  },
  'services/audit-relay/src/dos/capability-auth.ts': {
    reason:
      'Audit relay internal Durable Object RPC HMAC capability check (same-worker callers only, keyed by AUDIT_RELAY_DO_CAPABILITY_SECRET); not a phase 4 external resource verifier',
    signals: { primitive: 1 },
    pins: ['audit-relay-do-v1', 'AUDIT_RELAY_DO_CAPABILITY_SECRET'],
  },
  'services/sts/src/infisical/webhook.ts': {
    reason: 'STS: Infisical webhook signature',
    signals: { primitive: 1 },
    pins: ['x-infisical-signature'],
  },
  'services/sts/src/local.ts': {
    reason: 'Local STS entrypoint checks a generated development workload identity',
    signals: { primitive: 1 },
    pins: ['url.origin !== LOCAL_STS_ISSUER', 'env.STS_ISSUER !== LOCAL_STS_ISSUER'],
  },
  'services/sts/src/secret-crud/http.ts': {
    reason:
      'STS secret CRUD (Step 14): STS verifies its own scoped service token (audience sts, scope sts:secret-crud, subject service:web) against its own token key set; the issuer checking its own tokens, not a phase 4 verifier',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['STS_SECRET_CRUD.scope', "serviceSubject('web')"],
  },
  'services/sts/src/http.ts': {
    reason:
      'STS, the issuer: verifies an optional RFC 9449 DPoP proof header on POST /v1/token via @kilocode/verify to bind cnf.jkt on newly minted STS service tokens; not a phase 4 resource verifier',
    signals: { 'verify-library': 1 },
    pins: [
      "import { DPOP_REPLAY_LIFETIME_SECONDS, verifyDpopProof } from '@kilocode/verify';",
      'STS_TOKEN_HTTP_PATH',
    ],
  },
  'services/sts/src/secret-crud/serve.ts': {
    reason:
      'STS secret CRUD (Step 14): compares the SHA-256 digest of a submitted blind-write secret value against the already-verified staff token decision_binding.value_sha256 in constant time; it checks a payload digest binding, not an inbound credential',
    signals: { primitive: 1 },
    pins: [
      'SECRET_CRUD_EXECUTE_WRITE_ACTION',
      '!timingSafeEqual(submittedDigest, expectedDigest)',
      "return refused('decision_binding_mismatch');",
    ],
  },
  'services/sts/src/secret-crud/staff-token.ts': {
    reason:
      'STS secret CRUD (Step 14): verifies the staff member UTS access token (audience sts, scope sts:secret-crud, kilo-web session) with @kilocode/verify against the UTS key set and the signed revocation feed, so approvals rest on UTS, not on the web BFF; a third-party issuer check inside STS, not a phase 4 verifier',
    signals: { 'verify-library': 1 },
    pins: [
      "feed: 'refresh'",
      'client_id: z.literal(KILO_WEB_CLIENT_ID)',
      {
        file: 'packages/uts-contracts/src/client-ids.ts',
        contains: "export const KILO_WEB_CLIENT_ID = 'kilo-web';",
      },
    ],
  },
  'services/uts/src/dos/rpc-auth.ts': {
    reason:
      "UTS, the issuer (design section 5): the internal HMAC-SHA-384 caller proof on UTS's own privileged Durable Objects (UtsSignerDO, UtsFeedDO, UtsManagerAuthDO), keyed from the STS bundle and bound to environment, jurisdiction, class, method and object; it admits no inbound Kilo API credential, so it is not a phase 4 verifier",
    signals: { primitive: 1 },
    pins: ['export async function verifyDoRpcAuth(', 'timingSafeEqual(presentedBytes, expected)'],
  },
  'services/uts/src/dev.ts': {
    reason: 'Local UTS entrypoint checks a fixture handoff against a synthetic account',
    signals: { primitive: 1 },
    pins: [
      "config.environment !== 'development'",
      "env.UTS_DEV_REAL_STS === 'true'",
      'url.origin !== config.endpoints.issuer',
      'kilo_dev_fixture.active_account_matches',
    ],
  },
  'services/uts/src/oauth/dpop.ts': {
    reason:
      'UTS, the issuer (design section 5): delegates client DPoP proof (RFC 9449) verification to @kilocode/verify and adds its stateless server-nonce check; it mints the tokens phase 4 verifiers accept',
    signals: { 'verify-library': 2 },
    pins: [
      "import { type DpopFailureReason, verifyDpopProof as verifySharedDpopProof } from '@kilocode/verify';",
      "export { DPOP_REPLAY_LIFETIME_SECONDS } from '@kilocode/verify';",
    ],
  },
  'services/uts/src/attest/client-attestation.ts': {
    reason:
      'UTS, the issuer: checks an OAuth client attestation and its PoP (draft-ietf-oauth-attestation-based-client-auth) presented at UTS endpoints; it accepts no Kilo API credential, so it is not a phase 4 verifier',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['maxTokenAge: CLIENT_ATTESTATION_POP_MAX_AGE_SECONDS', 'audience: input.issuer'],
  },
  'services/uts/src/attest/challenge.ts': {
    reason:
      'UTS, the issuer: verifies its own stateless HMAC-SHA256 client-attestation challenge (draft-ietf-oauth-attestation-based-client-auth-11 section 7) and admits no inbound Kilo API credential',
    signals: { primitive: 1 },
    pins: [
      "const DOMAIN = 'uts-client-attestation-challenge-v1';",
      'if (bucket !== current && bucket !== current - 1) return false;',
    ],
  },
  'services/uts/src/oauth/dpop-nonce.ts': {
    reason:
      'UTS, the issuer (design section 5): verifies its own stateless HMAC-SHA256 DPoP server nonce (RFC 9449 section 8) and admits no inbound Kilo API credential',
    signals: { primitive: 1 },
    pins: [
      "const DOMAIN = 'uts-dpop-nonce-v1';",
      'if (bucket > current || current - bucket > DPOP_NONCE_ACCEPTED_PAST_BUCKETS) return false;',
    ],
  },
  'services/uts/src/account/bearer.ts': {
    reason:
      'UTS checks its own access tokens, imports the shared PAT prefix, and verifies RFC 9449 DPoP proofs via @kilocode/verify for cnf.jkt-bound account tokens. It is not a phase 4 verifier.',
    signals: { primitive: 1, 'auth-library-import': 1, 'verify-library': 2 },
    pins: [
      "import { PAT_PREFIX } from '@kilocode/verify/pat-format';",
      'isAccessTokenType(header.typ)',
      'issuer: config.endpoints.issuer',
      'claims.data.aud !== audience',
      'UTS_ACCOUNT_AUDIENCE',
    ],
  },
  'services/uts/src/oauth/id-token-hint.ts': {
    reason:
      'UTS, the issuer (OIDC RP-Initiated Logout 1.0): checks that the id_token_hint of its own /logout endpoint is an ID Token UTS signed (EdDSA, typ JWT, a uts-token- kid of its own signer key set, its own issuer) to pick the client whose registered redirect URIs bound post_logout_redirect_uri; it admits no Kilo API credential, so it is not a phase 4 verifier',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: [
      'compactVerify(hint, await importKeyCached(kid.data, found.key)',
      'header.typ !== UTS_ID_TOKEN_JWT_TYPE',
      'claims.data.iss !== config.endpoints.issuer',
    ],
  },
  'services/uts/src/pat/format.ts': {
    reason:
      'UTS, the issuer (design section 5.3): creates and parses the PATs and organization bot keys UTS itself mints, through the shared @kilocode/verify format helpers; it accepts no inbound Kilo API credential here, so it is not a phase 4 verifier',
    signals: { 'verify-library': 1 },
    pins: ["import { createBotKeyString, createPatString, hashSecret } from '@kilocode/verify';"],
  },
  'services/uts/src/pat/http.ts': {
    reason:
      'UTS, the issuer: imports only the shared PAT lookup timeout constant from @kilocode/verify to bound its lookup route; it accepts no inbound Kilo API credential here, so it is not a phase 4 verifier',
    signals: { 'verify-library': 1 },
    pins: ["import { PAT_LOOKUP_TIMEOUT_MS } from '@kilocode/verify';"],
  },
  'services/uts/src/pat/lookup.ts': {
    reason:
      'UTS, the issuer: imports only the shared PAT lookup timeout constant from @kilocode/verify to bound its lookup store deadlines; it accepts no inbound Kilo API credential here, so it is not a phase 4 verifier',
    signals: { 'verify-library': 1 },
    pins: ["import { PAT_LOOKUP_TIMEOUT_MS } from '@kilocode/verify';"],
  },
  'services/uts/src/secret-scanning/github-keys.ts': {
    reason:
      'Third party: UTS GitHub secret-scanning partner webhook verifies GitHub ECDSA P-256 webhook signatures under GitHub public keys fetched from https://api.github.com/meta/public_keys/secret_scanning; it admits no Kilo API credential',
    signals: { primitive: 1 },
    pins: [
      "crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, body)",
      'https://api.github.com/meta/public_keys/secret_scanning',
    ],
  },
  'services/uts/src/secret-scanning/route.ts': {
    reason:
      'UTS, the issuer: offline-parses leaked kilo_pat_ / kilo_bot_ strings reported by GitHub secret scanning through @kilocode/verify format helpers and SHA-256-hashes them from one digest so UTS can revoke them; it admits no inbound Kilo API credential',
    signals: { 'verify-library': 1 },
    pins: ["import { parseBotKey, parsePat } from '@kilocode/verify';"],
  },
  'services/uts/src/signin/providers/exchange.ts': {
    reason:
      'Third party: UTS provider sign-in checks the ID token of an upstream OIDC provider under that provider key set and issuers (src/signin/providers/specs.ts)',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['keySetFor(jwksUri, spec.idTokenAlgorithms)', 'issuer: [...spec.endpoints.issuers]'],
  },
  'services/uts/src/oidc-exchange/verify-jwt.ts': {
    reason:
      'Third party: UTS workload OIDC token exchange and ID-JAG JWT bearer grant verify an external IdP JWT under that issuer JWKS before minting a Kilo bot token',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['createLocalJWKSet(jwks as unknown as JSONWebKeySet)', 'algorithms: SUPPORTED_ALGS'],
  },
  'services/uts/src/ssf/set.ts': {
    reason:
      'Third party: the UTS OpenID Shared Signals receiver verifies a transmitter Security Event Token (RFC 8417) under the key set of an issuer SSF_TRANSMITTERS lists, before a CAEP event ends that subject sessions; it admits no Kilo API credential',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['jwtVerify(token, createLocalJWKSet(jwks), {', 'typ: SET_TYP'],
  },
  'services/uts/src/signin/providers/backchannel-logout.ts': {
    reason:
      'Third party: the UTS OpenAI OIDC Back-Channel Logout receiver verifies an upstream Logout Token (typ logout+jwt, RS256) against the fixed OpenAI JWKS, issuer, and SIGNIN_OPENAI_CLIENT_ID before revoking matching browser and device sessions; it admits no Kilo API credential',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['jwtVerify(rawToken, publicKey, {', 'typ: UTS_LOGOUT_TOKEN_JWT_TYPE'],
  },
  'services/uts/src/signin/cli-org-continuation.ts': {
    reason:
      'UTS, the issuer: checks a session-bound MAC for its own CLI organization SSO continuation, not a Kilo API credential accepted by a phase 4 verifier',
    signals: { primitive: 1 },
    pins: [
      "createHmac('sha256', sessionToken)",
      "['kilo-uts-cli-org-sso', path, expires, outcome]",
    ],
  },
  'services/uts/src/bff/client-auth.ts': {
    reason:
      'UTS, the issuer (design section 5.1): kilo-web client authentication at UTS endpoints, an RFC 7523 private_key_jwt assertion under the KILO_WEB_CLIENT_JWKS keys; not a phase 4 verifier',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: ['issuer: KILO_WEB_CLIENT_ID', 'KILO_WEB_CLIENT_JWKS'],
  },
  'services/uts/src/dev-clients.ts': {
    reason:
      'UTS development entry only (src/dev.ts): stand-in check of STS caller tokens from the local fake STS signer for the local end-to-end run',
    signals: { primitive: 1, 'auth-library-import': 1 },
    pins: [
      'DEV_STS_JWKS_URL: z.url().optional(),',
      'const jwksUrl = DevVarsSchema.parse(env).DEV_STS_JWKS_URL;',
      'keySet = createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 2_000 });',
      'issuer: LOCAL_STS_ISSUER,',
      'ServiceTokenClaimsSchema.safeParse(payload)',
      {
        file: 'packages/sts-contracts/src/issuers.ts',
        contains: "const LOCAL_STS_HOST = 'localhost';",
      },
      {
        file: 'packages/sts-contracts/src/issuers.ts',
        contains: 'export const LOCAL_STS_BASE_PORT = 8825;',
      },
      {
        file: 'packages/sts-contracts/src/issuers.ts',
        contains: 'export const LOCAL_STS_PORT = LOCAL_STS_BASE_PORT + LOCAL_PORT_OFFSET;',
      },
      {
        file: 'packages/sts-contracts/src/issuers.ts',
        contains:
          'export const LOCAL_STS_ISSUER = `http://${LOCAL_SERVICE_HOST}:${LOCAL_STS_PORT}`;',
      },
      {
        file: 'packages/sts-contracts/src/issuers.ts',
        contains: 'export const LOCAL_SERVICE_HOST = LOCAL_STS_HOST;',
      },
    ],
  },
  'services/uts/src/sts-callers.ts': {
    reason:
      'UTS, the issuer (design section 5): its deployed entry admits STS service tokens for the uts audience on the broker exchange and the /internal/ routes, through the phase 2 library under per-environment workload allow-lists; not a phase 4 surface',
    signals: { 'verify-library': 1 },
    pins: ['audience: UTS_ACCOUNT_AUDIENCE', 'export const STS_CALLER_WORKLOADS'],
  },
  'services/uts/src/attest/app-attest.ts': {
    reason:
      'Third party: UTS mobile attestation (design section 5.5) checks an Apple App Attest certificate chain to the Apple root and the device key assertion of the kilo-mobile code exchange; not a Kilo credential',
    signals: { primitive: 2 },
    pins: [
      "{ name: 'ECDSA', hash }, key, signature, subject.signed",
      "{ name: 'ECDSA', hash: 'SHA-256' }, key, raw, nonce",
    ],
  },
  'services/uts/src/attest/gate.ts': {
    reason:
      'UTS mobile E2E attestation (design section 5.5): verifies an Ed25519 signature pinned to ATTEST_E2E_ED25519_PUBLIC_KEY over the single-use kilo-mobile code challenge for allowlisted synthetic E2E accounts only; not a Kilo API credential',
    signals: { primitive: 1 },
    pins: [
      "crypto.subtle.verify(\n      'Ed25519',\n      key,\n      signature,\n      new TextEncoder().encode(challenge)\n    )",
    ],
  },
  'services/uts/src/signin/device/continuation.ts': {
    reason:
      'UTS, the issuer: verifies the HMAC-SHA-256 tag on its own HttpOnly typed device continuation cookie so a typed code stays bound to one account and pending row across SSO; not a Kilo API credential accepted by a phase 4 verifier',
    signals: { primitive: 1 },
    pins: ['timingSafeEqual(actual, Buffer.from(expected))'],
  },
  'services/uts/src/signin/device/verification.ts': {
    reason:
      'UTS, the issuer: the device approval page compares a session-bound page binding MAC it minted itself to hold the user code to one device code; not a Kilo API credential accepted by a phase 4 verifier',
    signals: { primitive: 1 },
    pins: ['timingSafeEqual(actualBytes, expectedBytes)'],
  },
  'services/uts-feed/src/https-auth.ts': {
    reason:
      'UTS feed Worker (design section 5.6): the HTTPS revocation feed admits STS service tokens for the uts-feed audience through the phase 2 library under UTS_FEED_HTTPS_WORKLOADS; not a phase 4 surface',
    signals: { 'verify-library': 1 },
    pins: ['audience: UTS_FEED_AUDIENCE', 'UTS_FEED_HTTPS_WORKLOADS'],
  },
  'packages/trpc/src/agent-profiles-mobile.ts': {
    reason: 'Mobile tRPC router composition: createTRPCRouter only; requests run in apps/web',
    signals: { 'web-shared-import': 1 },
    pins: ["import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';"],
  },
  'packages/trpc/src/mobile.ts': {
    reason: 'Mobile tRPC router composition: createTRPCRouter only; requests run in apps/web',
    signals: { 'web-shared-import': 1 },
    pins: ["import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';"],
  },
};

const live = scanLiveRepository(root);
const surfaceDirs = SURFACES.filter(surface => surface.dir).map(surface => surface.dir);
const hasHit = ([file, kind]) =>
  live.signals.some(signal => signal.file === file && signal.kind === kind);

test('every live surface of section 9.6 still has its evidence', () => {
  for (const { dir, evidence } of SURFACES.filter(surface => surface.dir)) {
    assert.ok(live.workspaces.includes(dir), `${dir} is a workspace`);
    for (const item of evidence) {
      assert.ok(hasHit(item), `${item[0]}: no ${item[1]} hit; update the evidence`);
    }
  }
});

test('the rows removed in source stay removed', () => {
  for (const { entry, removedInSource } of SURFACES.filter(surface => surface.removedInSource)) {
    for (const path of removedInSource.paths) {
      assert.deepEqual(
        live.files.filter(file => file.startsWith(`${path}/`)),
        [],
        `${entry}: ${path} is back (removed by ${removedInSource.removedBy}); review its checks against the inventory`
      );
    }
  }
});

test('services/pages is verified in the pinned nteract/nteract source', () => {
  const { external } = SURFACES.find(surface => surface.external);
  const pin = JSON.parse(readRepoFile(external.pin));
  assert.equal(pin.repository, external.repository);
  assert.match(pin.tag, /^pages-[0-9a-f]{12}$/);
  assert.match(pin.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    live.files.filter(file => file.startsWith(`${external.dir}/`) && isProductionFile(file)),
    [],
    'the Pages service source lives in the pinned repository'
  );
  assert.ok(hasHit(external.webSide), 'the web app still verifies the Pages scoped token');
});

test('every credential check outside the listed surfaces is classified', () => {
  assert.deepEqual(
    inventoryViolations({
      signals: live.signals,
      surfaceDirs,
      excludedDirs: EXCLUDED_DIRS,
      exceptions: EXCEPTIONS,
      readFile: readRepoFile,
    }),
    []
  );
});

// Pattern regressions: the smallest source for each rule.
const kinds = text => fileSignals(text).map(signal => signal.kind);

test('a credential that is only sent, or a bearer only tested for presence, is no hit', () => {
  assert.deepEqual(
    kinds(`await fetch(url, { headers: { 'x-internal-api-key': env.INTERNAL_API_SECRET } });
const bearer = extractBearerToken(request.headers.get('authorization'));
if (!bearer) return deny();`),
    []
  );
});

test('a comment line is no hit', () => {
  assert.deepEqual(
    kinds('// getUserFromAuth(opts)\n/* jwtVerify(t) */\n * timingSafeEqual(a, b)'),
    []
  );
});

test('a copied WebCrypto check is a hit', () => {
  assert.deepEqual(kinds("const ok = await crypto.subtle.verify('HMAC', key, mac, data);"), [
    'primitive',
  ]);
});

test('a check against any key set is a hit, a UTS or STS set included', () => {
  assert.deepEqual(
    kinds(`const jwks = createRemoteJWKSet(new URL('https://uts.kiloapps.io/.well-known/jwks.json'));
const { payload } = await jwtVerify(token, jwks, { issuer: 'https://uts.kiloapps.io' });
const jws = await compactVerify(token, key);`),
    ['primitive', 'primitive']
  );
});

test('an HS256 check under an unknown secret is a hit', () => {
  assert.deepEqual(kinds('const claims = jwt.verify(token, env.REPORTS_SECRET);'), ['primitive']);
});

test('a shared helper is a hit when called', () => {
  assert.deepEqual(kinds('const claims = await unsealRuntimeAuthorization(sealed, secret);'), [
    'helper-call',
  ]);
  assert.deepEqual(kinds('export const auth = backendAuthMiddleware<HonoEnv>(c => c.env.X);'), [
    'helper-call',
  ]);
});

test('a helper imported from its package root under an alias is a hit', () => {
  assert.deepEqual(
    fileSignals(
      "import {\n  resError,\n  verifyCallbackToken as check,\n} from '@kilocode/worker-utils';\nawait check(params);"
    ),
    [{ kind: 'helper-import', line: 1, detail: 'verifyCallbackToken from @kilocode/worker-utils' }]
  );
});

test('a value import of the verify library is a hit, a type import is not', () => {
  assert.deepEqual(kinds("import { createVerifier } from '@kilocode/verify';"), ['verify-library']);
  assert.deepEqual(kinds("import type { Verifier } from '@kilocode/verify';"), []);
});

test('every value import of web-shared is a hit outside web-shared itself', () => {
  assert.deepEqual(
    kinds(`import { schema } from '@kilocode/web-shared';
export { handleX as POST } from '@kilocode/web-shared/lib/ai-gateway/handlers/x';
import { handleY } from '@kilocode/web-shared/lib/ai-gateway/handlers/media/y';
import type { User } from '@kilocode/web-shared/lib/user/server';`),
    ['web-shared-import', 'web-shared-import', 'web-shared-import']
  );
  const source = "import { x } from '@kilocode/web-shared/lib/y';\n";
  assert.deepEqual(
    scanRepository({
      files: ['packages/web-shared/src/a.ts', 'apps/other/src/b.ts'],
      readFile: () => source,
      workspaces: ['packages/web-shared', 'apps/other'],
    }).map(signal => signal.file),
    ['apps/other/src/b.ts']
  );
});

test('an import that can verify a token is a hit, a sign-only import is not', () => {
  assert.deepEqual(
    kinds(`import { jwt } from 'hono/jwt';
import { bearerAuth } from 'hono/bearer-auth';
import { basicAuth } from 'hono/basic-auth';
import { jwk } from 'hono/jwk';
import { verify } from 'hono/utils/jwt';
import { verify as verifyJws } from 'hono/utils/jwt/jwt';
import token from 'jsonwebtoken';
import * as jsonwebtoken from 'jsonwebtoken';
import { verify as check } from 'jsonwebtoken';
import * as jose from 'jose';
import { jwtVerify as checkJwt, SignJWT } from 'jose';
import { compactDecrypt } from 'jose';`),
    Array(12).fill('auth-library-import')
  );
  assert.deepEqual(
    kinds(`import { sign } from 'jsonwebtoken';
import { SignJWT, decodeJwt, base64url } from 'jose';
import type { JWTPayload } from 'jose';
import { cors } from 'hono/cors';`),
    []
  );
});

test('an own OAuth server is a hit', () => {
  assert.deepEqual(kinds('const provider = new OAuthProvider<Env>({ apiRoute: "/mcp" });'), [
    'oauth-provider',
  ]);
});

test('a plain comparison with an env secret counts only beside an inbound credential', () => {
  const compare = 'if (presented !== c.env.REPORTS_SHARED_SECRET) return deny();';
  assert.deepEqual(kinds(`const presented = c.req.header('authorization');\n${compare}`), [
    'plain-secret-compare',
  ]);
  assert.deepEqual(kinds(compare), []);
  assert.deepEqual(
    kinds(
      "const p = c.req.header('authorization');\nif (c.env.REPORTS_TOKEN === undefined || typeof env.X_KEY === 'string') return;"
    ),
    []
  );
});

test('only production sources are scanned', () => {
  assert.deepEqual(
    [
      'services/x/src/auth.ts',
      'apps/web/src/app/api/route.tsx',
      'services/x/src/auth.test.ts',
      'services/x/test/fixtures/auth.ts',
      'services/x/scripts/deploy.mjs',
      'services/x/worker-configuration.d.ts',
      'services/x/src/test-setup.ts',
      'services/x/README.md',
    ].filter(isProductionFile),
    ['services/x/src/auth.ts', 'apps/web/src/app/api/route.tsx']
  );
});

test('workspace patterns cover nested globs and reject unsupported forms', () => {
  const patterns = workspacePatterns(
    "packages:\n  - apps/*\n  - 'services/kiloclaw/plugins/*'\n  - services/cloud-agent-next/wrapper\n\ncatalog:\n  x: 1\n"
  );
  assert.deepEqual(
    workspaceDirs(patterns, [
      'apps/one/package.json',
      'apps/one/deep/package.json',
      'services/kiloclaw/plugins/briefing/package.json',
      'services/cloud-agent-next/wrapper/package.json',
      'tools/package.json',
    ]),
    ['apps/one', 'services/cloud-agent-next/wrapper', 'services/kiloclaw/plugins/briefing']
  );
  assert.throws(() => workspacePatterns('packages:\n  - services/**\n'), /unsupported/);
  assert.throws(() => workspacePatterns("packages:\n  - '!apps/legacy'\n"), /unsupported/);
});

// Mutation cases: each change below must fail the live classification.
const fixtureSources = {
  'services/new-worker/src/auth.ts': 'export const ok = (t, s) => verifyKiloToken(t, s);\n',
  'services/gmail-push/src/auth/oidc.ts': `${readRepoFile('services/gmail-push/src/auth/oidc.ts')}\nconst again = await jwtVerify(t, k);\n`,
  'services/gmail-push/src/auth/oidc.ts#drop-issuer': readRepoFile(
    'services/gmail-push/src/auth/oidc.ts'
  ).replaceAll('https://accounts.google.com', 'https://example.com'),
  'apps/loose/auth.ts': 'if (!timingSafeEqual(a, b)) deny();\n',
};

function mutatedViolations(changed) {
  const files = Object.keys(changed);
  const signals = live.signals.filter(signal => !files.includes(signal.file));
  signals.push(
    ...scanRepository({
      files,
      readFile: file => changed[file],
      workspaces: [...live.workspaces, 'services/new-worker'],
    })
  );
  return inventoryViolations({
    signals,
    surfaceDirs,
    excludedDirs: EXCLUDED_DIRS,
    exceptions: EXCEPTIONS,
    readFile: file => changed[file] ?? readRepoFile(file),
  });
}

test('a new verifier workspace fails', () => {
  const [violation] = mutatedViolations({
    'services/new-worker/src/auth.ts': fixtureSources['services/new-worker/src/auth.ts'],
  });
  assert.match(
    violation,
    /^services\/new-worker checks a credential \(services\/new-worker\/src\/auth\.ts:1 helper-call verifyKiloToken\)/
  );
});

test('a second check in an excepted third-party file fails', () => {
  assert.match(
    mutatedViolations({
      'services/gmail-push/src/auth/oidc.ts':
        fixtureSources['services/gmail-push/src/auth/oidc.ts'],
    }).join('\n'),
    /^services\/gmail-push\/src\/auth\/oidc\.ts: hits \{"primitive":2,"auth-library-import":1\} differ/
  );
});

test('an excepted file that drops its pinned issuer fails', () => {
  assert.deepEqual(
    mutatedViolations({
      'services/gmail-push/src/auth/oidc.ts':
        fixtureSources['services/gmail-push/src/auth/oidc.ts#drop-issuer'],
    }),
    ['services/gmail-push/src/auth/oidc.ts: no longer contains https://accounts.google.com']
  );
});

test('an excepted file that drops a pinned shared issuer definition fails', () => {
  assert.deepEqual(
    mutatedViolations({
      'services/sts/src/constants.ts': readRepoFile('services/sts/src/constants.ts').replace(
        "export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';",
        "export const GITHUB_OIDC_ISSUER = 'https://issuer.example.test';"
      ),
    }),
    [
      "services/sts/src/constants.ts: no longer contains export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';",
    ]
  );
});

test('a check outside every workspace fails, and an exception without hits is stale', () => {
  assert.deepEqual(
    mutatedViolations({
      'apps/loose/auth.ts': fixtureSources['apps/loose/auth.ts'],
      'services/sts/src/infisical/webhook.ts': 'export const none = 1;\n',
    }),
    [
      'apps/loose/auth.ts checks a credential outside every workspace (apps/loose/auth.ts:1 primitive timingSafeEqual)',
      'services/sts/src/infisical/webhook.ts: the exception matches no hit; remove it',
    ]
  );
});
