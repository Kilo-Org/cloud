#!/usr/bin/env node
// One canonical document of the logical obligations a change selects, before
// any packing. It projects the selections the `changes` job already computes
// (scripts/ci/resolve-base-sha.mjs, scripts/affected-workspaces.mjs,
// scripts/ci/match-path-filters.mjs, scripts/ci/cloud-agent-plan.mjs and
// scripts/changed-workspaces.sh) into expanded logical rows; it selects
// nothing itself. Unknown or missing inputs widen to the broad answer and
// never narrow it. The full-inventory authority in full-inventory.mjs is a
// separate document and stays untouched.
import { readFileSync } from 'node:fs';

import { selectGroups } from '../affected-workspaces.mjs';
import { wiringLegNames } from '../ci-wiring-suites.mjs';
import { isMainModule } from '../validate.mjs';
import {
  CLOUD_AGENT_FULL_PARTS,
  isValidCloudAgentParts,
  planCloudAgentParts,
} from './cloud-agent-plan.mjs';
import {
  DB_SUITES,
  EXTENSION_IDENTITIES,
  MOBILE_IDENTITIES,
  SCRIPT_SHARDS,
} from './full-inventory.mjs';
import {
  WEB_SOURCE_GUARD_TESTS,
  evaluateFilters,
  webTestFromTestOnly,
} from './match-path-filters.mjs';
import { SPECIAL_SUITES } from './pack-selected-tests.mjs';

export const SELECTED_OBLIGATIONS_VERSION = 1;

export const OBLIGATION_FAMILIES = Object.freeze([
  'workspace-tests',
  'web-test',
  'cloud-agent-next',
  'typecheck',
  'lint',
  'test-scripts',
  'test-scripts-db',
  'uts-postgres',
  'dedicated',
  'mobile',
  'extension',
]);

const REASONS = new Set([
  'changed-file',
  'dependent',
  'reader-guard',
  'broad-fallback',
  'changed-test',
  'earlier-queue-entry',
  'dedicated-filter',
]);

const LANES = new Set(['fast', 'normal', 'hosted', 'postgres', 'isolated']);
const SUPPORTED_EVENTS = new Set(['pull_request', 'merge_group', 'push']);
const CHANGED_TEST_RE = /(?:^|\/)(?:[^/]+\.test\.[^/]+|tests?\/.+)$/;

const emptyAffected = () => ({
  base: '',
  base_valid: true,
  full: false,
  reasons: [],
  full_checks: [],
  dirs: [],
  deploy_dirs: [],
  packages: [],
  test_only_dirs: [],
  test_only_packages: [],
  test_only_files: [],
  own_test_only_dirs: [],
  config_test_dirs: [],
});

const asArray = value => (Array.isArray(value) ? value : []);
const parseJsonList = (value, fallback = []) => {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
};
const truthy = value => value === 'true' || value === true;

function profile(family, id, row = {}) {
  const lane = (() => {
    if (family === 'test-scripts-db' || family === 'uts-postgres') return 'postgres';
    if (family === 'web-test') return 'postgres';
    if (family === 'cloud-agent-next' && /other-pg-|postgres/.test(id)) return 'postgres';
    if (family === 'extension' && id.startsWith('extension/e2e-chrome')) return 'hosted';
    if (
      family === 'dedicated' &&
      /mobile-ssh-rust|mobile-diagram-host|browser-acl|vercel-firewall-rules/.test(id)
    ) {
      return 'hosted';
    }
    if (family === 'dedicated' && /session-sync-postgres|sts-db-lease/.test(id)) return 'postgres';
    if (row.fast === true) return 'fast';
    return 'normal';
  })();
  return { lane, needs: LANES.has(lane) && lane === 'postgres' ? ['postgres'] : ['node'] };
}

function makeRow(family, id, reason, row = {}, extra = {}) {
  return {
    id,
    family,
    reason: REASONS.has(reason) ? reason : 'broad-fallback',
    profile: profile(family, id, row),
    ...extra,
  };
}

// The workspace matrix rows `scripts/changed-workspaces.sh` prints name one
// workspace; ci.yml expands the special suites named in SPECIAL_SUITES
// (scripts/ci/pack-selected-tests.mjs) and then narrows the STS/UTS
// repository-only selections to their node/repo-script suites. Mirror that
// expansion here, before packing, and keep this as the only copy of the
// narrowing: pack-selected-tests.mjs still owns physical packing.
function expandWorkspaceRows(rows, affected, { full }) {
  const dirs = new Set(asArray(affected.dirs));
  const testOnlyDirs = new Set(asArray(affected.test_only_dirs));
  const testOnlyFiles = asArray(affected.test_only_files);
  const narrowed = (name, dir, prefix) =>
    !full &&
    !dirs.has(dir) &&
    testOnlyDirs.has(dir) &&
    testOnlyFiles.some(file => file.startsWith(prefix));
  const expanded = [];
  for (const row of rows) {
    if (typeof row?.name !== 'string' || row.name === '') continue;
    if (row.suite) {
      expanded.push({ name: row.name, suite: row.suite, dir: row.dir, fast: row.fast });
      continue;
    }
    const suites = SPECIAL_SUITES[row.name];
    if (suites) {
      for (const suite of suites)
        expanded.push({ name: row.name, suite, dir: row.dir, fast: row.fast });
    } else {
      expanded.push({ name: row.name, dir: row.dir, fast: row.fast });
    }
  }
  return expanded.filter(row => {
    if (
      row.name === 'cloudflare-sts' &&
      narrowed(row.name, 'services/sts', 'services/sts/test/repo/')
    ) {
      return row.suite?.startsWith('node-');
    }
    if (
      row.name === 'cloudflare-uts' &&
      narrowed(row.name, 'services/uts', 'services/uts/test/repo/')
    ) {
      return row.suite === 'repo-script';
    }
    return true;
  });
}

function workspaceReason(row, affected, broad) {
  if (broad) return 'broad-fallback';
  const dir = typeof row.dir === 'string' ? row.dir : '';
  const testFiles = asArray(affected.test_only_files).filter(file => file.startsWith(dir + '/'));
  if (testFiles.length > 0)
    return CHANGED_TEST_RE.test(testFiles[0]) ? 'changed-test' : 'reader-guard';
  if (asArray(affected.test_only_dirs).includes(dir)) return 'reader-guard';
  return 'dependent';
}

function staticGroups(affected, eventName, kwfVerifiedScopes) {
  const groups = selectGroups(affected);
  const typecheck = [...groups.typecheck_groups];
  const lint = [...groups.lint_groups];
  // ci.yml adds the trpc rows back for a merge_group batch that reaches the
  // extension, because extension-ci.yml has no merge_group trigger.
  if (eventName === 'merge_group' && asArray(affected.dirs).includes('apps/extension')) {
    if (!typecheck.includes('trpc')) typecheck.push('trpc');
    if (!lint.includes('trpc')) lint.push('trpc');
  }
  const scopes = asArray(kwfVerifiedScopes);
  return {
    typecheck_groups: scopes.includes('package.json#typecheck') ? [] : typecheck,
    lint_groups: scopes.includes('package.json#lint') ? [] : lint,
  };
}

function dbSuitesFor(affected, filters, testScriptsDb) {
  if (truthy(testScriptsDb) || truthy(filters.test_scripts_db)) return [...DB_SUITES];
  if (affected.full === true) return [];
  const packages = asArray(affected.packages);
  const meter = packages.includes('container-usage-meter');
  const session = packages.includes('cloudflare-session-ingest');
  return [
    ...(meter ? ['container-usage'] : []),
    ...(session ? ['session-ingest-do', 'session-ingest-pg'] : []),
    ...(meter || session ? ['worker-utils'] : []),
  ];
}

function dedicatedRows({
  affected,
  filters,
  groups,
  eventName,
  mainReused,
  kwfVerifiedScopes,
  harnessSdk,
}) {
  const on = name => truthy(filters[name]);
  const packages = asArray(affected.packages);
  const scopes = asArray(kwfVerifiedScopes);
  const rows = [];
  const add = (id, reason = 'dedicated-filter') =>
    rows.push(makeRow('dedicated', `dedicated/${id}`, reason));
  // format-check and repo-guards have no `if` in ci.yml: they run on every run.
  if (!mainReused) {
    add('format-check', 'broad-fallback');
    add('repo-guards', 'broad-fallback');
  }
  if (on('browser_acl') && !mainReused) add('browser-acl');
  if (on('vercel_firewall_rules') && !mainReused) add('vercel-firewall-rules');
  if (on('wiring')) for (const leg of wiringLegNames()) add(`ci-wiring:${leg}`);
  if (on('harness_sdk') || harnessSdk) add('harness-sdk');
  if (on('mobile_diagram_host')) add('mobile-diagram-host');
  if (on('session_sync') || on('auto_routing_postgres')) add('session-sync-postgres');
  if (on('mobile_ssh_rust')) {
    add('mobile-ssh-rust');
    add('mobile-ssh-rust-integration');
  }
  if (on('sts_db_lease')) add('sts-db-lease-postgres');
  if (
    on('cloud_agent_next') ||
    packages.includes('cloud-agent-next') ||
    packages.includes('cloudflare-webhook-agent-ingest') ||
    asArray(affected.test_only_packages).includes('cloudflare-webhook-agent-ingest')
  ) {
    add('webhook-execution-callbacks');
  }
  if (on('ai_gateway_secure_proxy')) add('build-ai-gateway-secure-proxy');
  const webSelected =
    on('kilocode_backend') || packages.includes('web') || truthy(webTestFromTestOnly(affected));
  if (eventName !== 'pull_request' && webSelected) add('build');
  if (
    webSelected &&
    !(eventName === 'pull_request' && scopes.includes('package.json#web:dependency-cycle-check'))
  ) {
    add('dependency-cycle-check');
  }
  if (affected.full === true || packages.includes('ai-gateway')) add('build-ai-gateway');
  if (affected.full === true || packages.includes('@kilocode/db')) add('drizzle-check');
  void groups;
  return rows;
}

function mobileRows({ mobile, eventName, full }) {
  if (mobile == null) {
    // No mobile selection supplied: fail closed only when the change can
    // reach the app. A merge_group/push/PR with no such reach selects none,
    // which is what kilo-app-ci.yml reports for the same affected document.
    return [];
  }
  const selected = mobile.mobile === true;
  const rows = [];
  const add = id =>
    rows.push(makeRow('mobile', `mobile/${id}`, full ? 'broad-fallback' : 'dependent'));
  if (!selected && !mobile.forceFull && !mobile.catalogs) return rows;
  const typesChanged = mobile.typesChanged !== false;
  if (selected) {
    add('prepare-harness-sdk');
    add('prepare-trpc');
    if (!mobile.lintOnly && (!mobile.trpcOnly || typesChanged)) add('mobile-typecheck');
    if (!mobile.trpcOnly || typesChanged) add('mobile-lint');
    if (!mobile.trpcOnly) add('i18n-leftover');
    add('check-unused');
    if (!mobile.lintOnly && !mobile.trpcOnly) {
      for (const shard of [1, 2, 3, 4, 5, 6]) add(`mobile-test-${shard}/6`);
    }
  }
  if (mobile.forceFull || (mobile.catalogs && (!selected || mobile.trpcOnly))) add('i18n-catalogs');
  void eventName;
  return rows;
}

function extensionRows({ extension, eventName, full }) {
  if (extension == null) return [];
  // extension-ci.yml has no merge_group trigger; on a queue entry its unit
  // shards run as workspace rows instead (see expandWorkspaceRows).
  if (eventName === 'merge_group' && !extension.forceFull) return [];
  if (extension.extension !== true && !extension.forceFull) return [];
  const rows = [];
  const add = id =>
    rows.push(makeRow('extension', `extension/${id}`, full ? 'broad-fallback' : 'dependent'));
  add('build-firefox');
  add('verify');
  if (extension.extensionE2e === true || extension.forceFull) {
    for (const shard of [1, 2, 3, 4]) add(`e2e-chrome-${shard}/4`);
  }
  return rows;
}

/**
 * Project one change's selected obligations.
 *
 * Inputs mirror the ci.yml `changes` job: the cumulative base resolved by
 * scripts/ci/resolve-base-sha.mjs (never the previous speculative queue
 * base), the changed files (`git diff --no-renames <base> HEAD`), the
 * affected-workspaces document, the evaluated path filters, the Cloud Agent
 * plan, the static-check groups and the pre-packing workspace rows from
 * scripts/changed-workspaces.sh. Any input left undefined is derived from
 * the others with the same exported planners the workflow calls; a missing
 * or invalid base widens every derivable family.
 */
export function buildSelectedObligations(input = {}) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError('selected obligations input must be an object');
  }
  const eventName = typeof input.eventName === 'string' ? input.eventName : '';
  const unknownEvent = eventName !== '' && !SUPPORTED_EVENTS.has(eventName);
  const full = input.full === true || unknownEvent;
  const mainReused = input.mainReused === true && !full;
  const baseValid =
    !unknownEvent && input.baseValid !== false && input.baseSha !== undefined
      ? input.baseValid === true
      : input.baseValid !== false;
  const broad = full || !baseValid;
  const changedFiles = asArray(input.changedFiles).filter(file => typeof file === 'string');
  const affected =
    input.affected && typeof input.affected === 'object'
      ? { ...emptyAffected(), ...input.affected }
      : full || !baseValid
        ? { ...emptyAffected(), full: true, full_checks: ['lint', 'typecheck'] }
        : emptyAffected();
  if (broad && input.affected == null) affected.full = true;

  const filters =
    input.filters && typeof input.filters === 'object'
      ? input.filters
      : evaluateFilters({
          changedFiles,
          baseValid: baseValid && !broad ? true : false,
          mainReused,
          full,
          eventName,
        });
  const groups = input.groups
    ? {
        typecheck_groups: asArray(input.groups.typecheck_groups),
        lint_groups: asArray(input.groups.lint_groups),
      }
    : staticGroups(affected, eventName, input.kwfVerifiedScopes);

  const obligations = [];
  const add = row => obligations.push(row);

  // Workspace tests, expanded before packing. The caller passes the rows
  // scripts/changed-workspaces.sh selected (including its --include list);
  // the excludes ci.yml passes are applied here so a broader caller-supplied
  // matrix cannot leak a family another job owns.
  const excludedDirs = new Set(['services/cloud-agent-next', 'apps/web', 'apps/mobile']);
  if (full) excludedDirs.add('apps/extension');
  if (truthy(filters.harness_sdk) || input.ttscPluginMissing === true) {
    excludedDirs.add('packages/harness-sdk');
  }
  const workspaceRows = asArray(input.workspaceRows)
    .filter(row => !(typeof row?.dir === 'string' && excludedDirs.has(row.dir)))
    .filter(row => !(full && row?.name === 'kilo-extension' && row.dir === 'apps/extension'));
  if (mainReused) {
    // ci.yml publishes an empty matrix when the tree was reused.
  } else {
    for (const row of expandWorkspaceRows(workspaceRows, affected, { full })) {
      const id = `workspace-tests/${row.name}${row.suite ? `#${row.suite}` : ''}`;
      add(makeRow('workspace-tests', id, workspaceReason(row, affected, broad && full), row));
    }
  }

  // Web tests. Full mode fans out to the 36 shards; related modes name the
  // related files (plus the source guards Jest cannot discover) before the
  // shard packing Jest --shard performs.
  const webSelected =
    !mainReused &&
    (truthy(filters.kilocode_backend) ||
      asArray(affected.packages).includes('web') ||
      truthy(webTestFromTestOnly(affected))) &&
    !(
      eventName === 'pull_request' &&
      asArray(input.kwfVerifiedScopes).includes('apps/web/package.json#test')
    );
  if (webSelected) {
    const mode = typeof filters.web_test_mode === 'string' ? filters.web_test_mode : 'full';
    if (mode === 'related' || mode === 'related-sharded') {
      const guards = new Set(WEB_SOURCE_GUARD_TESTS);
      for (const file of parseJsonList(filters.web_test_files)) {
        const reason = guards.has(file)
          ? 'reader-guard'
          : changedFiles.includes(file)
            ? 'changed-file'
            : 'dependent';
        add(makeRow('web-test', `web-test/file:${file}`, reason, {}, { files: [file] }));
      }
    } else {
      for (const shard of parseJsonList(filters.web_test_shards, [])) {
        add(makeRow('web-test', `web-test/shard-${shard}`, 'broad-fallback'));
      }
    }
  }

  // Cloud Agent logical parts (never the packed rows).
  const agentPlan =
    input.cloudAgentPlan && typeof input.cloudAgentPlan === 'object'
      ? input.cloudAgentPlan
      : planCloudAgentParts({
          eventName,
          baseValid: baseValid && !unknownEvent,
          own: truthy(filters.cloud_agent_own),
          changed: truthy(filters.cloud_agent_next),
          targetedParts: parseJsonList(filters.cloud_agent_next_targeted_parts),
          targetedFiles: parseJsonList(filters.cloud_agent_next_targeted_files),
          affected,
          labels: asArray(input.labels),
          full,
        });
  const agentParts = asArray(agentPlan.parts);
  if (!isValidCloudAgentParts(agentParts)) {
    throw new TypeError('cloud agent plan parts are invalid; refusing to narrow');
  }
  const agentIsFull = agentParts.length === CLOUD_AGENT_FULL_PARTS.length;
  for (const part of agentParts) {
    const reason = agentIsFull
      ? broad
        ? 'broad-fallback'
        : 'dependent'
      : agentPlan.targetedFromTestOnly
        ? 'changed-test'
        : 'changed-file';
    add(makeRow('cloud-agent-next', `cloud-agent-next/${part}`, reason));
  }

  for (const group of groups.typecheck_groups) {
    add(makeRow('typecheck', `typecheck/${group}`, broad ? 'broad-fallback' : 'dependent'));
  }
  for (const group of groups.lint_groups) {
    add(makeRow('lint', `lint/${group}`, broad ? 'broad-fallback' : 'dependent'));
  }

  if (!mainReused && (truthy(filters.test_scripts) || affected.full === true)) {
    for (const shard of SCRIPT_SHARDS) {
      add(
        makeRow(
          'test-scripts',
          `test-scripts/${shard}`,
          broad ? 'broad-fallback' : 'dedicated-filter'
        )
      );
    }
  }
  const dbSuites =
    asArray(input.dbSuites).length > 0 || input.dbSuites != null
      ? asArray(input.dbSuites)
      : dbSuitesFor(affected, filters, input.testScriptsDb);
  if (!mainReused) {
    for (const suite of dbSuites) {
      add(makeRow('test-scripts-db', `test-scripts-db/${suite}`, 'dedicated-filter'));
    }
    for (const suite of parseJsonList(filters.uts_postgres_suites)) {
      add(makeRow('uts-postgres', `uts-postgres/${suite}`, 'dedicated-filter'));
    }
  }

  for (const row of dedicatedRows({
    affected,
    filters,
    groups,
    eventName,
    mainReused,
    kwfVerifiedScopes: input.kwfVerifiedScopes,
    harnessSdk: input.ttscPluginMissing === true,
  })) {
    add(row);
  }

  for (const row of mobileRows({ mobile: input.mobile, eventName, full: broad })) add(row);
  // Fail closed for mobile/extension when the affected document reaches them
  // but no selection was supplied: project the full identity sets (see the
  // module header). The caller that owns those changes jobs passes their
  // real outputs to get the exact sets.
  if (input.mobile == null && !mainReused) {
    const reachesMobile =
      asArray(affected.packages).includes('kilo-app') ||
      asArray(affected.test_only_packages).includes('kilo-app') ||
      affected.full === true;
    if (reachesMobile) {
      for (const id of MOBILE_IDENTITIES) {
        add(
          makeRow(
            'mobile',
            `mobile/${id}`,
            'broad-fallback',
            {},
            { projected: 'conservative-superset' }
          )
        );
      }
    }
  }
  for (const row of extensionRows({ extension: input.extension, eventName, full: broad })) add(row);
  if (input.extension == null && !mainReused && eventName !== 'merge_group') {
    const reachesExtension =
      asArray(affected.packages).includes('kilo-extension') ||
      asArray(affected.test_only_packages).includes('kilo-extension') ||
      (affected.full === true && eventName !== 'merge_group');
    if (reachesExtension) {
      for (const id of EXTENSION_IDENTITIES) {
        add(
          makeRow(
            'extension',
            `extension/${id}`,
            'broad-fallback',
            {},
            { projected: 'conservative-superset' }
          )
        );
      }
    }
  }

  // Surviving obligations of earlier entries in a cumulative merge group.
  // The cumulative base already widens today's diff; this union keeps any
  // row an earlier entry selected whose file was later narrowed away.
  const priorRows = asArray(input.priorObligations?.obligations ?? input.priorObligations);
  const byId = new Map(obligations.map(row => [row.id, row]));
  for (const prior of priorRows) {
    if (typeof prior?.id !== 'string' || typeof prior?.family !== 'string') continue;
    if (!byId.has(prior.id)) {
      byId.set(prior.id, {
        ...prior,
        reason: 'earlier-queue-entry',
        survivedFromEarlierEntry: true,
      });
    }
  }
  const merged = [...byId.values()].sort((a, b) =>
    a.family === b.family
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : OBLIGATION_FAMILIES.indexOf(a.family) - OBLIGATION_FAMILIES.indexOf(b.family)
  );

  const counts = Object.fromEntries(OBLIGATION_FAMILIES.map(family => [family, 0]));
  for (const row of merged) if (row.family in counts) counts[row.family] += 1;
  return {
    version: SELECTED_OBLIGATIONS_VERSION,
    event: {
      name: eventName,
      baseSha: typeof input.baseSha === 'string' ? input.baseSha : '',
      headSha: typeof input.headSha === 'string' ? input.headSha : '',
      baseValid,
      full,
      mainReused,
    },
    // The previous speculative queue base is deliberately not a field: the
    // cumulative merge base in `event.baseSha` is the only diff base.
    changedFiles,
    changedTestFiles: changedFiles.filter(file => CHANGED_TEST_RE.test(file)),
    obligations: merged,
    summary: { total: merged.length, counts },
  };
}

export function validateSelectedObligations(doc) {
  const problems = [];
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return { ok: false, problems: ['document must be an object'] };
  }
  if (doc.version !== SELECTED_OBLIGATIONS_VERSION) {
    problems.push(`version must be ${SELECTED_OBLIGATIONS_VERSION}`);
  }
  if (!Array.isArray(doc.obligations)) {
    problems.push('obligations must be an array');
    return { ok: false, problems };
  }
  const seen = new Set();
  const counts = Object.fromEntries(OBLIGATION_FAMILIES.map(family => [family, 0]));
  for (const row of doc.obligations) {
    if (typeof row?.id !== 'string' || row.id === '')
      problems.push('obligation id must be a non-empty string');
    else if (seen.has(row.id)) problems.push(`duplicate obligation id ${row.id}`);
    else seen.add(row.id);
    if (!OBLIGATION_FAMILIES.includes(row?.family))
      problems.push(`unknown family ${JSON.stringify(row?.family)}`);
    else counts[row.family] += 1;
    if (!REASONS.has(row?.reason))
      problems.push(`unknown reason for ${row?.id}: ${JSON.stringify(row?.reason)}`);
    if (!LANES.has(row?.profile?.lane))
      problems.push(`unknown lane for ${row?.id}: ${JSON.stringify(row?.profile?.lane)}`);
    if (
      !Array.isArray(row?.profile?.needs) ||
      row.profile.needs.some(need => typeof need !== 'string')
    ) {
      problems.push(`profile needs must be strings for ${row?.id}`);
    }
  }
  if (doc.summary?.total !== doc.obligations.length)
    problems.push('summary.total must equal obligations length');
  for (const family of OBLIGATION_FAMILIES) {
    if (doc.summary?.counts?.[family] !== counts[family]) {
      problems.push(`summary.counts.${family} must equal ${counts[family]}`);
    }
  }
  if (!Array.isArray(doc.changedFiles)) problems.push('changedFiles must be an array');
  if (!Array.isArray(doc.changedTestFiles)) problems.push('changedTestFiles must be an array');
  return { ok: problems.length === 0, problems };
}

export function rowsByFamily(doc, family) {
  return asArray(doc?.obligations)
    .filter(row => row.family === family)
    .map(row => row.id);
}

function readStdinJson() {
  const raw = readFileSync(0, 'utf8').trim();
  if (!raw) throw new Error('stdin JSON must not be empty');
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('stdin JSON must be an object');
  }
  return parsed;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    if (process.argv.includes('--check')) {
      const file = process.argv[process.argv.indexOf('--check') + 1];
      const doc =
        file && !file.startsWith('-') ? JSON.parse(readFileSync(file, 'utf8')) : readStdinJson();
      const result = validateSelectedObligations(doc);
      if (!result.ok) {
        for (const problem of result.problems) process.stderr.write(`invalid: ${problem}\n`);
        process.exit(1);
      }
      process.stdout.write('ok\n');
    } else {
      const doc = buildSelectedObligations(readStdinJson());
      const result = validateSelectedObligations(doc);
      if (!result.ok) {
        for (const problem of result.problems) process.stderr.write(`invalid: ${problem}\n`);
        process.exit(1);
      }
      process.stdout.write(`${JSON.stringify(doc)}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
