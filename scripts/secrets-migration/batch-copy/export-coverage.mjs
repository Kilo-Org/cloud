import { SECRET_NAME } from './infisical-writer.mjs';
import { PIN_NAMES, STORE_EXPORTER, TOKEN_BINDING } from './worker-exporter.mjs';

// Which Cloudflare secrets the export copies, decided from the provider's names-only lists at
// dispatch. Pure functions; export-activation.mjs fetches the lists.

export const RUNTIME_CONFIG = 'wrangler.runtime-generated.json';

/**
 * Production Workers whose committed scheduled handler calls runWorkerExporter. `folder` is the
 * deployable directory; `config` is the Wrangler config the overlay is rendered from (Cloud Agent
 * deploys a runtime-generated one).
 * @type {ReadonlyArray<{ service: string, folder: string, config: string }>}
 */
export const EXPORT_WORKERS = Object.freeze(
  [
    ['auto-routing', 'services/auto-routing'],
    ['auto-routing-benchmark', 'services/auto-routing-benchmark'],
    ['cloud-agent-next', 'services/cloud-agent-next', RUNTIME_CONFIG],
    ['cloudflare-scim-sync', 'services/scim-sync'],
    ['cloudflare-security-sync', 'services/security-sync'],
    ['container-usage-meter', 'services/container-usage-meter'],
    ['git-token-service', 'services/git-token-service'],
    ['kilo-ai-attribution', 'services/ai-attribution'],
    ['kilo-chat', 'services/kilo-chat'],
    ['kilo-code-review-worker', 'services/code-review-infra'],
    ['kilo-mcp', 'services/kilo-mcp'],
    ['kilo-ops', 'services/kilo-ops'],
    ['kiloclaw', 'services/kiloclaw'],
    ['kiloclaw-billing', 'services/kiloclaw-billing'],
    ['security-auto-analysis', 'services/security-auto-analysis'],
    ['session-ingest', 'services/session-ingest'],
    ['session-sync', 'services/session-sync'],
    ['usage-ingest', 'services/usage-ingest'],
    ['user-data-export', 'services/user-data-export'],
  ].map(([service, folder, config = 'wrangler.jsonc']) =>
    Object.freeze({ service, folder, config })
  )
);

// Never copied (secrets design §4.1, decisions M3 and M10). Each match is reported as `excluded`
// with its reason; data-encryption keys and every other secret are copied.
// 1. Every secret of the token-service scripts themselves (sts*, uts*, uts-feed*).
export const EXCLUDED_SCRIPT = /^(?:sts|uts)(?:-|$)/;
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
 * Split one script's names-only secret list ({ name, type }) into the names to copy and the
 * names left out, each with its reason.
 */
export function workerSources(script, secrets) {
  const names = [];
  const excluded = [];
  for (const { name, type } of secrets) {
    const reason = EXCLUDED_SCRIPT.test(script) ? 'token_service_script' : exclusion(name);
    if (reason) excluded.push({ name, reason });
    else if (type !== 'secret_text') excluded.push({ name, reason: 'not_secret_text' });
    else if (!SECRET_NAME.test(name)) excluded.push({ name, reason: 'unsupported_name' });
    else names.push(name);
  }
  return { names: names.sort(), excluded };
}

/**
 * Store entries ({ name, scopes }) to bind on the Store exporter. `boundBy` maps an entry name to
 * the scripts that bind it. An entry bound only by token-service scripts is theirs and stays out;
 * an entry a Worker cannot bind (no `workers` scope) or cannot name is a gap.
 */
export function storeSources(secrets, boundBy) {
  const names = [];
  const excluded = [];
  const gaps = [];
  for (const { name, scopes } of secrets) {
    const scripts = boundBy.get(name) ?? [];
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
 * Classify every account script: hooked Workers to export (or clean), production Workers of this
 * repository without the hook, scripts this repository does not deploy, and STS/UTS scripts.
 * `scripts` holds { name, secrets, bindings } per account script; `repo` holds the top-level
 * (`production`) and `env.*` (`other`) Worker names of this repository's Wrangler configs.
 */
export function classifyScripts(scripts, repo) {
  const result = { hooked: [], unhooked: [], outside: [], excluded: [], nonProduction: 0 };
  for (const { name, secrets, bindings } of scripts) {
    const sources = workerSources(name, secrets);
    const entry = { script: name, ...sources, controls: carriesControls(secrets, bindings) };
    if (name === STORE_EXPORTER) continue;
    if (EXCLUDED_SCRIPT.test(name)) result.excluded.push(entry);
    else if (exportWorker(name)) result.hooked.push(entry);
    else if (repo.production.has(name)) {
      if (sources.names.length > 0) result.unhooked.push(entry);
    } else if (repo.other.has(name)) result.nonProduction += 1;
    else if (sources.names.length > 0) result.outside.push(entry);
  }
  return result;
}
