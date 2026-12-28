import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import policyPresets from '../../src/policy/presets.json';
import { resolvePolicyPreset } from '../../src/policy/resolve-cloudflare-catalog.mjs';

export const serviceRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const repoRoot = join(serviceRoot, '..', '..');
export const policyDir = join(serviceRoot, 'policy');

/**
 * The names whose value is one value across Workloads, so the copier keeps a single copy in
 * `/shared`. Every other Worker policy name is a credential of one Workload and lives in its own
 * `/workloads/<workload>` folder; STS resolves that folder before `/shared`, so same-named
 * per-Workload credentials (the R2 pairs of `user-data-export` and `kilo-chat`) must stay out of
 * `/shared`. CI (`github-oidc`) policies resolve from `/ci/<workload>` and are not part of either
 * copier table. Both copier tables import this one list, because a folder decided differently in two
 * tables would let a co-located `/shared` value serve the wrong Workload.
 */
export const SHARED_SECRET_NAMES: readonly string[] = [
  'INTERNAL_API_SECRET',
  'NEXTAUTH_SECRET',
  'CALLBACK_TOKEN_SECRET',
  'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
  // Held by several Workloads (auto-routing and o11y, auto-routing and its benchmark Worker).
  'O11Y_CF_AE_API_TOKEN',
  'OPENROUTER_API_KEY',
  // Kilo's Vercel AI Gateway key: Web, AI Gateway and auto-routing.
  'AI_GATEWAY_PROVIDER_API_KEY',
  'AUTO_ROUTING_DECISION_SECRET',
  // Held by git-token-service and apps/web; the D115 shared value is the only copy.
  'GITHUB_APP_CLIENT_SECRET',
  'GITLAB_CLIENT_SECRET',
  // One value for the Vercel community dashboard and its own GitHub cron job
  // (community-contributions-dashboard and ci-community-dashboard-cron).
  'COMMUNITY_CONTRIBUTIONS_CRON_SECRET',
  // The EU read replica of the Kilo database, which Web and AI Gateway read. bouncer-watch reads
  // its own column-scoped login's URL instead (services/sts/policy/bouncer-watch.yaml).
  'POSTGRES_REPLICA_EU_URL',
  // Dedicated HMAC secrets shared by Web (signer) and one Worker (verifier).
  'USER_DATA_EXPORT_DISPATCH_SECRET',
  'CLOUD_AGENT_STREAM_TICKET_SECRET',
  // The KWF o11y intake bearer token: o11y sends it, kwf-webhook /intake/o11y checks it.
  'KWF_O11Y_INTAKE_TOKEN',
];

export function policyFileNames(): string[] {
  return readdirSync(policyDir)
    .filter(file => file.endsWith('.yaml'))
    .sort();
}

/** Every file in the policy directory as text, keyed by file name, as `loadPolicies` takes it. */
export function shippedPolicySources(): Record<string, string> {
  return Object.fromEntries(
    policyFileNames().map(file => [file, readFileSync(join(policyDir, file), 'utf8')])
  );
}

/** Every policy file as parsed YAML, before schema validation. */
export function shippedPolicyDocuments(): Array<{ file: string; document: unknown }> {
  return Object.entries(shippedPolicySources()).map(([file, source]) => {
    const document = parseYaml(source) as unknown;
    resolvePolicyPreset(document, policyPresets);
    return { file, document };
  });
}
