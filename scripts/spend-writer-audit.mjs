// Shared scanner for the credit-spend writer audit. Zero dependencies so it runs
// both in the no-install `repo-guards` CI job (scripts/spend-writer-audit.test.mjs)
// and in the web Jest suite (apps/web/src/lib/spend-writer-audit.test.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SOURCE_ROOTS = ['apps', 'dev', 'packages', 'services'];

export const CLASSIFIED_INCREMENT_WRITERS = {
  'packages/web-shared/src/lib/ai-gateway/processUsage.ts': 'included_ai_gateway_personal',
  'apps/web/src/lib/coding-plans/billing-lifecycle-cron.ts': 'included_coding_plan_renewal',
  'apps/web/src/lib/coding-plans/index.ts': 'included_coding_plan_activation',
  'apps/web/src/lib/exa-usage.ts': 'included_exa_personal',
  'apps/web/src/lib/kiloclaw/credit-billing.ts': 'included_kiloclaw_enrollment',
  'packages/worker-utils/src/organization-usage.ts':
    'included_ai_gateway_exa_enkrypt_and_native_compute_organization',
  'services/container-usage-meter/src/postgres.ts': 'included_container_usage_settlement',
  'services/kiloclaw-billing/src/lifecycle.ts': 'included_kiloclaw_renewal',
  'apps/web/src/lib/organizations/sales-demo-usage.ts': 'included_sales_demo_seed',
  'apps/web/src/app/admin/api/organizations/[id]/consume-credits/route.ts':
    'excluded_development_consume_route',
  'apps/web/src/app/api/dev/consume-credits/route.ts': 'excluded_development_fixture',
  'apps/web/src/routers/admin-router.ts': 'excluded_development_balance_jitter',
  'dev/seed/kiloclaw/fake-instance.ts': 'excluded_development_seed',
};

const RAW_SQL_INCREMENT =
  /\bSET\s+microdollars_used\s*=\s*(?:microdollars_used|\$\{[\w$]+\.microdollars_used\})\s*\+/;
const DRIZZLE_INCREMENT = /\bmicrodollars_used\s*:\s*sql`[^`]*\bmicrodollars_used\b[^`]*\+/;

export function listTypeScriptFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'dist') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTypeScriptFiles(path));
    } else if (
      entry.isFile() &&
      path.endsWith('.ts') &&
      !path.endsWith('.test.ts') &&
      !path.endsWith('.spec.ts')
    ) {
      files.push(path);
    }
  }
  return files;
}

export function detectIncrementWriters(repositoryRoot) {
  return SOURCE_ROOTS.flatMap(sourceRoot =>
    listTypeScriptFiles(join(repositoryRoot, sourceRoot))
  )
    .filter(path => {
      const source = readFileSync(path, 'utf8');
      return RAW_SQL_INCREMENT.test(source) || DRIZZLE_INCREMENT.test(source);
    })
    .map(path => relative(repositoryRoot, path))
    .sort();
}
