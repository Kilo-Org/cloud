import { SECRET_NAME } from './infisical-writer.mjs';
import { PIN_NAMES, STORE_EXPORTER, TOKEN_BINDING } from './worker-exporter.mjs';

// Which Cloudflare secrets the export copies, decided from the provider's names-only lists at
// dispatch. Pure functions; export-activation.mjs fetches the lists.

/**
 * Production Workers the export may redeploy: their committed scheduled handler calls
 * runWorkerExporter and the normal production deploy ships them with the plain `wrangler deploy`
 * of their committed `wrangler.jsonc`, so the overlay changes nothing else.
 * @type {ReadonlyArray<{ service: string, folder: string }>}
 */
export const EXPORT_WORKERS = Object.freeze(
  [
    ['auto-routing', 'services/auto-routing'],
    ['cloudflare-scim-sync', 'services/scim-sync'],
    ['cloudflare-security-sync', 'services/security-sync'],
    ['container-usage-meter', 'services/container-usage-meter'],
    ['git-token-service', 'services/git-token-service'],
    ['kilo-ai-attribution', 'services/ai-attribution'],
    ['kilo-chat', 'services/kilo-chat'],
    ['kilo-code-review-worker', 'services/code-review-infra'],
    ['kilo-mcp', 'services/kilo-mcp'],
    ['kilo-ops', 'services/kilo-ops'],
    ['kiloclaw-billing', 'services/kiloclaw-billing'],
    ['security-auto-analysis', 'services/security-auto-analysis'],
    ['session-ingest', 'services/session-ingest'],
    ['session-sync', 'services/session-sync'],
  ].map(([service, folder]) => Object.freeze({ service, folder }))
);

/**
 * Production Workers of this repository the export never redeploys, with the reason: their normal
 * deploy runs extra steps (`custom_deploy`) or is not automatic (`manual_deploy`). Their
 * `secret_text` names are reported as gaps; their Store bindings go through the Store exporter.
 */
export const DEPLOY_GAPS = Object.freeze({
  'auto-routing-benchmark': 'custom_deploy',
  'cloud-agent-next': 'custom_deploy',
  'usage-ingest': 'custom_deploy',
  kiloclaw: 'manual_deploy',
  'migration-proxy': 'manual_deploy',
  'user-data-export': 'manual_deploy',
});

// Never copied (secrets design §4.1, decisions M3 and M10). Each match is reported as `excluded`
// with its reason; data-encryption keys and every other secret are copied.
// 1. Every secret of the token-service scripts themselves: names starting `sts` or `uts`.
export const EXCLUDED_SCRIPT = /^(?:sts|uts)/;
// 2. On every other script and in the Secrets Store, any name with a token-service prefix.
export const EXCLUDED_PREFIX = /^(?:STS|UTS)_/;
// 3. The writer token and the copy machinery's own bindings.
export const EXCLUDED_NAMES = Object.freeze([TOKEN_BINDING, ...PIN_NAMES]);
// 4. Platform-injected values are never `secret_text` or Secrets Store bindings, so the provider
//    lists below never contain them. Customer-provided secrets are not expected in either list.

/** @param {unknown} service */
export function exportWorker(service) {
  return EXPORT_WORKERS.find(worker => worker.service === service);
}

function exclusion(name) {
  if (EXCLUDED_NAMES.includes(name)) return 'copy_machinery';
  if (EXCLUDED_PREFIX.test(name)) return 'token_service_prefix';
}

/**
 * Split one script's names-only secret list ({ name, type }) into the names to copy, the names
 * left out by policy (`excluded`) and the `secret_text` names no Worker binding can carry (`gaps`).
 */
export function workerSources(script, secrets) {
  const names = [];
  const excluded = [];
  const gaps = [];
  for (const { name, type } of secrets) {
    const reason = EXCLUDED_SCRIPT.test(script) ? 'token_service_script' : exclusion(name);
    if (reason) excluded.push({ name, reason });
    else if (type !== 'secret_text') excluded.push({ name, reason: 'not_secret_text' });
    else if (!SECRET_NAME.test(name)) gaps.push({ name, reason: 'unsupported_name' });
    else names.push(name);
  }
  return { names: names.sort(), excluded, gaps };
}

/**
 * Store entries ({ name, scopes }) to bind on the Store exporter. `boundBy` maps an entry name to
 * the scripts that bind it; the Store exporter's own bindings never count. An entry bound only by
 * token-service scripts is theirs and stays out; an entry a Worker cannot bind (no `workers`
 * scope) or cannot name is a gap.
 */
export function storeSources(secrets, boundBy) {
  const names = [];
  const excluded = [];
  const gaps = [];
  for (const { name, scopes } of secrets) {
    const scripts = (boundBy.get(name) ?? []).filter(script => script !== STORE_EXPORTER);
    const scopeList = Array.isArray(scopes) ? scopes : String(scopes ?? '').split(',');
    const reason =
      scripts.length > 0 && scripts.every(script => EXCLUDED_SCRIPT.test(script))
        ? 'token_service_script'
        : exclusion(name);
    if (reason) excluded.push({ name, reason });
    else if (!scopeList.map(scope => scope.trim()).includes('workers')) {
      gaps.push({ name, reason: 'not_workers_scoped' });
    } else if (!SECRET_NAME.test(name)) gaps.push({ name, reason: 'unsupported_name' });
    else names.push(name);
  }
  return { names: names.sort(), excluded, gaps };
}

/** True when a script still carries an export pin or the writer token. */
export function carriesControls(secrets, bindings) {
  return (
    secrets.some(({ name }) => name === TOKEN_BINDING) ||
    bindings.some(({ name }) => EXCLUDED_NAMES.includes(name))
  );
}

/**
 * Classify every account script. `exported`: export Workers with names to copy. `gaps`: every
 * `secret_text` name the export cannot copy, by script and name, with the reason. `excluded`:
 * names left out by policy. `scripts` holds { name, secrets, bindings } per account script;
 * `repo` holds the top-level (`production`) and `env.*` (`other`) Worker names of this
 * repository's Wrangler configs.
 */
export function classifyScripts(scripts, repo) {
  const result = { exported: [], gaps: [], excluded: [], nonProduction: 0 };
  for (const { name: script, secrets } of scripts) {
    if (script === STORE_EXPORTER) continue;
    if (repo.other.has(script) && !repo.production.has(script)) {
      result.nonProduction += 1;
      continue;
    }
    const sources = workerSources(script, secrets);
    for (const entry of sources.excluded) result.excluded.push({ script, ...entry });
    for (const entry of sources.gaps) result.gaps.push({ script, ...entry });
    if (sources.names.length === 0) continue;
    if (exportWorker(script)) {
      result.exported.push({ script, names: sources.names });
      continue;
    }
    const reason = repo.production.has(script)
      ? (DEPLOY_GAPS[script] ?? 'no_hook')
      : 'outside_repository';
    for (const name of sources.names) result.gaps.push({ script, name, reason });
  }
  return result;
}
