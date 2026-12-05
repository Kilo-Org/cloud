import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { isRegistrationDocument } from '../../src/policy/schema';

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
  'AI_ATTRIBUTION_ADMIN_SECRET',
  'CALLBACK_TOKEN_SECRET',
  'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
  'CODE_REVIEW_WORKER_AUTH_TOKEN',
  // Held by several Workloads (auto-routing and o11y, auto-routing and its benchmark Worker).
  'O11Y_CF_AE_API_TOKEN',
  'OPENROUTER_API_KEY',
  'AUTO_ROUTING_DECISION_SECRET',
  // Held by git-token-service and apps/web; the D115 shared value is the only copy.
  'GITHUB_APP_CLIENT_SECRET',
  'GITLAB_CLIENT_SECRET',
  // One value for the Vercel community dashboard and its own GitHub cron job
  // (community-contributions-dashboard and ci-community-dashboard-cron).
  'COMMUNITY_CONTRIBUTIONS_CRON_SECRET',
  // The EU read replica of the Kilo database: Web and AI Gateway read it, and bouncer-watch's
  // `BOUNCER_WATCH_REPLICA_URL` alias approves the same `/shared` row (services/sts/policy/
  // bouncer-watch.yaml).
  'POSTGRES_REPLICA_EU_URL',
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

function shippedDocuments(): Array<{ file: string; document: unknown }> {
  return Object.entries(shippedPolicySources()).map(([file, source]) => {
    const document: unknown = parseYaml(source);
    return { file, document };
  });
}

/** Every policy file as parsed YAML, before schema validation; registrations are left out. */
export function shippedPolicyDocuments(): Array<{ file: string; document: unknown }> {
  return shippedDocuments().filter(({ document }) => !isRegistrationDocument(document));
}

/** Every registration file as parsed YAML, before schema validation. */
export function shippedRegistrationDocuments(): Array<{ file: string; document: unknown }> {
  return shippedDocuments().filter(({ document }) => isRegistrationDocument(document));
}
