#!/usr/bin/env node
// One canonical document of the logical obligations a change selects, before
// any packing. It projects the selections the `changes` job already computes
// (scripts/ci/resolve-base-sha.mjs, scripts/affected-workspaces.mjs,
// scripts/ci/match-path-filters.mjs, scripts/ci/cloud-agent-plan.mjs and
// scripts/changed-workspaces.sh) into expanded logical rows; it selects
// nothing itself.
//
// Inputs are strict: every field the workflow publishes is required and
// type-checked, and a mismatch throws instead of narrowing the document. A
// full run, an invalid base or an unknown event ignore caller-supplied
// narrow plans (filters, groups, Cloud Agent plan, db suites) and emit the
// full sets. When the mobile or extension selection is not supplied, all
// identities are emitted (a real superset); companion reuse is verified
// per workflow and shows in a supplied selection, never in this fallback.
// The affected-package lists alone never prove those workflows select
// nothing, because both companion workflows also select by path. The
// full-inventory authority in full-inventory.mjs is a separate document and
// stays untouched.
import { readFileSync } from 'node:fs';

import {
  PACKAGE_TYPECHECK_GROUPS,
  WEB_LINT_GROUPS,
  selectGroups,
} from '../affected-workspaces.mjs';
import { wiringLegNames } from '../ci-wiring-suites.mjs';
import { isMainModule } from '../validate.mjs';
import {
  CLOUD_AGENT_FULL_PARTS,
  CLOUD_AGENT_TARGETED_PARTS,
  isValidCloudAgentParts,
  planCloudAgentParts,
} from './cloud-agent-plan.mjs';
import {
  DB_SUITES,
  EXTENSION_IDENTITIES,
  MOBILE_IDENTITIES,
  MOBILE_RELATED_MAX_FILES,
  MOBILE_RELATED_MAX_GUARD_FILES,
  MOBILE_RELATED_SHARD_COUNT,
  SCRIPT_SHARDS,
} from './full-inventory.mjs';
import { isMobileRelatedGuardFile, isMobileRelatedSourceFile } from './mobile-related-input.mjs';
import {
  FULL_WEB_SHARDS,
  WEB_SOURCE_GUARD_TESTS,
  evaluateFilters,
  utsPostgresSuites,
  webTestFromTestOnly,
} from './match-path-filters.mjs';
import { SPECIAL_SUITES, isPackable } from './pack-selected-tests.mjs';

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

const AFFECTED_STRING_ARRAY_FIELDS = [
  'reasons',
  'full_checks',
  'dirs',
  'deploy_dirs',
  'packages',
  'test_only_dirs',
  'test_only_packages',
  'test_only_files',
  'own_test_only_dirs',
  'config_test_dirs',
];

// Filter outputs the document reads. A caller-supplied filters object must
// carry every one of them; anything less is a missing input, not an empty
// selection.
const REQUIRED_FILTER_KEYS = [
  'kilocode_backend',
  'web_test_mode',
  'web_test_files',
  'web_test_shards',
  'cloud_agent_own',
  'cloud_agent_next',
  'cloud_agent_next_targeted_parts',
  'cloud_agent_next_targeted_files',
  'test_scripts',
  'test_scripts_db',
  'uts_postgres_suites',
  'uts',
  'uts_migration_gate',
  'browser_acl',
  'vercel_firewall_rules',
  'wiring',
  'harness_sdk',
  'mobile_diagram_host',
  'session_sync',
  'auto_routing_postgres',
  'mobile_ssh_rust',
  'sts_db_lease',
  'ai_gateway_secure_proxy',
];

function fail(message) {
  throw new TypeError(`selected obligations: ${message}`);
}

const truthy = value => value === 'true' || value === true;

function requireObject(value, name) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${name} must be an object`);
  }
  return value;
}

function requireBoolean(value, name) {
  if (typeof value !== 'boolean') fail(`${name} must be a boolean`);
  return value;
}

function requireStringArray(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    fail(`${name} must be an array of strings`);
  }
  return value;
}

function optionalStringArray(value, name, fallback) {
  return value === undefined ? fallback : requireStringArray(value, name);
}

function optionalBoolean(value, name, fallback) {
  return value === undefined ? fallback : requireBoolean(value, name);
}

function parseJsonListStrict(value, name) {
  let parsed;
  try {
    parsed = JSON.parse(value ?? '[]');
  } catch {
    fail(`${name} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) fail(`${name} must be a JSON array`);
  return parsed;
}

function validateAffected(value) {
  const affected = requireObject(value, 'affected');
  if (typeof affected.base !== 'string') fail('affected.base must be a string');
  requireBoolean(affected.base_valid, 'affected.base_valid');
  requireBoolean(affected.full, 'affected.full');
  for (const field of AFFECTED_STRING_ARRAY_FIELDS) {
    requireStringArray(affected[field], `affected.${field}`);
  }
  return { ...affected };
}

const FILTER_LIST_KEYS = new Set([
  'web_test_files',
  'web_test_shards',
  'cloud_agent_next_targeted_parts',
  'cloud_agent_next_targeted_files',
  'uts_postgres_suites',
]);

function validateFilters(value) {
  const filters = requireObject(value, 'filters');
  for (const [key, entry] of Object.entries(filters)) {
    if (typeof entry !== 'string' && typeof entry !== 'boolean') {
      fail(`filters.${key} must be a string or boolean`);
    }
    if (
      !FILTER_LIST_KEYS.has(key) &&
      key !== 'web_test_mode' &&
      key !== 'web_test_shard_count' &&
      entry !== 'true' &&
      entry !== 'false' &&
      entry !== true &&
      entry !== false
    ) {
      fail(`filters.${key} must be 'true' or 'false'`);
    }
  }
  if (
    filters.web_test_shard_count !== undefined &&
    !/^\d+$/.test(String(filters.web_test_shard_count))
  ) {
    fail('filters.web_test_shard_count must be a number string');
  }
  for (const key of REQUIRED_FILTER_KEYS) {
    if (!(key in filters)) fail(`filters.${key} is required`);
  }
  if (!['related', 'related-sharded', 'full'].includes(filters.web_test_mode)) {
    fail("filters.web_test_mode must be 'related', 'related-sharded' or 'full'");
  }
  for (const key of [
    'web_test_files',
    'web_test_shards',
    'cloud_agent_next_targeted_parts',
    'cloud_agent_next_targeted_files',
    'uts_postgres_suites',
  ]) {
    const list = parseJsonListStrict(filters[key], `filters.${key}`);
    if (key === 'web_test_shards') {
      if (list.some(entry => typeof entry !== 'number')) {
        fail('filters.web_test_shards must contain numbers');
      }
    } else if (list.some(entry => typeof entry !== 'string')) {
      fail(`filters.${key} must contain strings`);
    }
  }
  if (
    filters.web_test_from_test_only !== undefined &&
    filters.web_test_from_test_only !== 'true' &&
    filters.web_test_from_test_only !== 'false'
  ) {
    fail("filters.web_test_from_test_only must be 'true' or 'false'");
  }
  return filters;
}

const KNOWN_TYPECHECK_GROUPS = new Set(['web', 'storybook', 'trpc', ...PACKAGE_TYPECHECK_GROUPS]);
const KNOWN_LINT_GROUPS = new Set([
  'trpc',
  'packages',
  'services-1',
  'services-2',
  ...WEB_LINT_GROUPS,
]);

function validateGroups(value) {
  const groups = requireObject(value, 'groups');
  const typecheck_groups = requireStringArray(groups.typecheck_groups, 'groups.typecheck_groups');
  const lint_groups = requireStringArray(groups.lint_groups, 'groups.lint_groups');
  for (const group of typecheck_groups) {
    if (!KNOWN_TYPECHECK_GROUPS.has(group))
      fail(`groups.typecheck_groups has unknown group ${group}`);
  }
  for (const group of lint_groups) {
    if (!KNOWN_LINT_GROUPS.has(group)) fail(`groups.lint_groups has unknown group ${group}`);
  }
  return { typecheck_groups, lint_groups };
}

function validateCloudAgentPlan(value) {
  const plan = requireObject(value, 'cloudAgentPlan');
  requireStringArray(plan.parts, 'cloudAgentPlan.parts');
  if (!isValidCloudAgentParts(plan.parts)) {
    fail('cloudAgentPlan.parts are not valid Cloud Agent parts');
  }
  const targetedFiles =
    plan.targetedFiles === undefined
      ? []
      : requireStringArray(plan.targetedFiles, 'cloudAgentPlan.targetedFiles');
  const targetedFromTestOnly =
    plan.targetedFromTestOnly === undefined
      ? false
      : requireBoolean(plan.targetedFromTestOnly, 'cloudAgentPlan.targetedFromTestOnly');
  return { ...plan, parts: [...plan.parts], targetedFiles, targetedFromTestOnly };
}

function validateWorkspaceRows(value, name = 'workspaceRows') {
  if (!Array.isArray(value)) fail(`${name} must be an array`);
  for (const [index, row] of value.entries()) {
    requireObject(row, `${name}[${index}]`);
    if (typeof row.name !== 'string' || row.name === '') {
      fail(`${name}[${index}].name must be a non-empty string`);
    }
    if (typeof row.dir !== 'string' || row.dir === '') {
      fail(`${name}[${index}].dir must be a non-empty string`);
    }
    if (row.suite !== undefined && typeof row.suite !== 'string') {
      fail(`${name}[${index}].suite must be a string`);
    }
    if (row.fast !== undefined && typeof row.fast !== 'boolean') {
      fail(`${name}[${index}].fast must be a boolean`);
    }
  }
  return value;
}

function validateMobile(value) {
  if (value === undefined) return null;
  const mobile = requireObject(value, 'mobile');
  for (const field of ['mobile', 'lintOnly', 'trpcOnly', 'catalogs', 'forceFull']) {
    requireBoolean(mobile[field], `mobile.${field}`);
  }
  if (mobile.typesChanged !== undefined) {
    requireBoolean(mobile.typesChanged, 'mobile.typesChanged');
  }
  if (mobile.testMode !== undefined) {
    if (mobile.testMode !== 'related') {
      fail('mobile.testMode must be "related" when supplied');
    }
    if (
      !Array.isArray(mobile.testFiles) ||
      mobile.testFiles.length === 0 ||
      mobile.testFiles.length > MOBILE_RELATED_MAX_FILES
    ) {
      fail(`mobile.testFiles must hold 1..${MOBILE_RELATED_MAX_FILES} files`);
    }
    for (const [index, file] of mobile.testFiles.entries()) {
      if (!isMobileRelatedSourceFile(file)) {
        fail(`mobile.testFiles[${index}] must be a safe source file under apps/mobile/src`);
      }
    }
    if (mobile.testGuardFiles === undefined) {
      fail('mobile.testGuardFiles is required when mobile.testMode="related"');
    }
    if (
      !Array.isArray(mobile.testGuardFiles) ||
      mobile.testGuardFiles.length > MOBILE_RELATED_MAX_GUARD_FILES
    ) {
      fail(`mobile.testGuardFiles must hold 0..${MOBILE_RELATED_MAX_GUARD_FILES} test files`);
    }
    for (const [index, file] of mobile.testGuardFiles.entries()) {
      if (!isMobileRelatedGuardFile(file)) {
        fail(`mobile.testGuardFiles[${index}] must be a safe test file under apps/mobile`);
      }
    }
  } else if (mobile.testFiles !== undefined) {
    fail('mobile.testFiles requires mobile.testMode="related"');
  } else if (mobile.testGuardFiles !== undefined) {
    fail('mobile.testGuardFiles requires mobile.testMode="related"');
  }
  return mobile;
}

function validateExtension(value) {
  if (value === undefined) return null;
  const extension = requireObject(value, 'extension');
  for (const field of ['extension', 'extensionE2e', 'forceFull']) {
    requireBoolean(extension[field], `extension.${field}`);
  }
  return extension;
}

function validatePriorObligations(value) {
  if (value === undefined) return { obligations: [], changedFiles: [] };
  const doc = requireObject(value, 'priorObligations');
  const rows = doc.obligations;
  if (!Array.isArray(rows)) fail('priorObligations.obligations must be an array');
  const changedFiles = requireStringArray(doc.changedFiles, 'priorObligations.changedFiles');
  const seenIds = new Set();
  for (const [index, row] of rows.entries()) {
    requireObject(row, `priorObligations.obligations[${index}]`);
    if (typeof row.id !== 'string' || row.id === '') {
      fail(`priorObligations.obligations[${index}].id must be a non-empty string`);
    }
    if (seenIds.has(row.id)) fail(`priorObligations.obligations[${index}] duplicates id ${row.id}`);
    seenIds.add(row.id);
    if (!OBLIGATION_FAMILIES.includes(row.family)) {
      fail(
        `priorObligations.obligations[${index}].family must be one of ${OBLIGATION_FAMILIES.join(', ')}`
      );
    }
    if (!REASONS.has(row.reason)) {
      fail(`priorObligations.obligations[${index}].reason is not a known reason`);
    }
    const profile = requireObject(row.profile, `priorObligations.obligations[${index}].profile`);
    if (!LANES.has(profile.lane)) {
      fail(`priorObligations.obligations[${index}].profile.lane is not a known lane`);
    }
    requireStringArray(profile.needs, `priorObligations.obligations[${index}].profile.needs`);
    if (profile.executesTests !== undefined && typeof profile.executesTests !== 'boolean') {
      fail(`priorObligations.obligations[${index}].profile.executesTests must be a boolean`);
    }
    if (row.files !== undefined) {
      requireStringArray(row.files, `priorObligations.obligations[${index}].files`);
    }
  }
  return { obligations: rows, changedFiles };
}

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
    if (family === 'workspace-tests') {
      // The workspace expansion marks the latency-ingest row fast in code;
      // every row the packer cannot pack (fast rows, the python suite, the
      // always-isolated workspaces) keeps its own legacy job. isPackable is
      // the packer's own predicate, so the lane cannot drift from packing.
      if (row.fast === true) return 'fast';
      if (
        !isPackable(
          { name: row.name, dir: row.dir, suite: row.suite },
          { heartbeatResponsible: row.heartbeatResponsible === true }
        )
      ) {
        return 'isolated';
      }
      return 'normal';
    }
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
// repository-only selections to their node/repo-script shards. Mirror that
// expansion here, before packing, and keep this as the only copy of the
// narrowing: pack-selected-tests.mjs still owns physical packing.
function expandWorkspaceRows(rows, affected, { full }) {
  const dirs = new Set(affected.dirs);
  const testOnlyDirs = new Set(affected.test_only_dirs);
  const testOnlyFiles = affected.test_only_files;
  const narrowed = (name, dir, prefix) =>
    !full &&
    !dirs.has(dir) &&
    testOnlyDirs.has(dir) &&
    testOnlyFiles.some(file => file.startsWith(prefix));
  const expanded = [];
  for (const row of rows) {
    // The workspace step emits no fast metadata; scripts/changed-workspaces.sh
    // prints no such field either, so the planner marks latency-ingest fast by
    // name to keep Native lane packing unchanged.
    const fast = row.fast === true || row.name === 'cloudflare-latency-ingest';
    if (row.suite) {
      expanded.push({ name: row.name, suite: row.suite, dir: row.dir, fast });
      continue;
    }
    const suites = SPECIAL_SUITES[row.name];
    if (suites) {
      for (const suite of suites) expanded.push({ name: row.name, suite, dir: row.dir, fast });
    } else {
      expanded.push({ name: row.name, dir: row.dir, fast });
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
      return row.suite?.startsWith('repo-script-');
    }
    return true;
  });
}

function workspaceReason(row, affected, broad, changedFiles) {
  if (broad) return 'broad-fallback';
  const dir = typeof row.dir === 'string' ? row.dir : '';
  const prefix = `${dir}/`;
  const ownChanged = changedFiles.filter(file => file.startsWith(prefix));
  if (ownChanged.some(file => !CHANGED_TEST_RE.test(file))) return 'changed-file';
  const testFiles = affected.test_only_files.filter(file => file.startsWith(prefix));
  if (testFiles.length > 0) {
    return testFiles.some(file => changedFiles.includes(file)) ? 'changed-test' : 'reader-guard';
  }
  if (affected.test_only_dirs.includes(dir)) return 'reader-guard';
  return 'dependent';
}

function workspaceFiles(row, changedFiles, affected) {
  const dir = typeof row.dir === 'string' ? row.dir : '';
  const prefix = `${dir}/`;
  return [
    ...new Set([
      ...changedFiles.filter(file => file.startsWith(prefix)),
      ...affected.test_only_files.filter(file => file.startsWith(prefix)),
    ]),
  ].sort();
}

// Mirrors the `changes` job's group computation in ci.yml: a merge_group
// batch that reaches apps/extension re-adds the trpc rows; a KWF-verified
// pull request clears the non-trpc outputs per verified scope, and clears
// everything (including trpc) only when both scopes are verified. Those
// scope clearings apply on pull requests only.
function normalizeGroups(rawTypecheck, rawLint, affected, eventName, kwfVerifiedScopes) {
  const typecheck = [...rawTypecheck];
  const lint = [...rawLint];
  if (eventName === 'merge_group' && affected.dirs.includes('apps/extension')) {
    if (!typecheck.includes('trpc')) typecheck.push('trpc');
    if (!lint.includes('trpc')) lint.push('trpc');
  }
  const isPr = eventName === 'pull_request';
  const tcScope = kwfVerifiedScopes.includes('package.json#typecheck');
  const lintScope = kwfVerifiedScopes.includes('package.json#lint');
  if (isPr && tcScope && lintScope) {
    typecheck.length = 0;
    lint.length = 0;
  }
  const nonTrpc = list => list.filter(group => group !== 'trpc');
  const tcRows = isPr && tcScope ? [] : nonTrpc(typecheck);
  const lintRows = isPr && lintScope ? [] : nonTrpc(lint);
  if (typecheck.includes('trpc')) tcRows.push('trpc');
  if (lint.includes('trpc')) lintRows.push('trpc');
  return { typecheck_groups: tcRows, lint_groups: lintRows };
}

function staticGroups(affected, eventName, kwfVerifiedScopes) {
  const groups = selectGroups(affected);
  return normalizeGroups(
    groups.typecheck_groups,
    groups.lint_groups,
    affected,
    eventName,
    kwfVerifiedScopes
  );
}

function dbSuitesFor(affected, filters, testScriptsDb) {
  if (truthy(testScriptsDb) || truthy(filters.test_scripts_db)) return [...DB_SUITES];
  if (affected.full === true) return [];
  const packages = affected.packages;
  const meter = packages.includes('container-usage-meter');
  const session = packages.includes('cloudflare-session-ingest');
  return [
    ...(meter ? ['container-usage'] : []),
    ...(session ? ['session-ingest-do-1', 'session-ingest-do-2', 'session-ingest-pg'] : []),
    ...(meter || session ? ['worker-utils'] : []),
  ];
}

function dedicatedRows({
  affected,
  filters,
  eventName,
  mainReused,
  fork,
  firewallPolicyConfigured,
  kwfVerifiedScopes,
  harnessSdk,
}) {
  const on = name => truthy(filters[name]);
  const packages = affected.packages;
  const scopes = kwfVerifiedScopes;
  const rows = [];
  const add = (id, reason = 'dedicated-filter') =>
    rows.push(makeRow('dedicated', `dedicated/${id}`, reason));
  // format-check and repo-guards wait for `changes` and gate on the emergency
  // legacy-shard switch or full mode; they belong to every selection when enabled.
  add('format-check', 'broad-fallback');
  add('repo-guards', 'broad-fallback');
  if (on('browser_acl') && !mainReused) add('browser-acl');
  // ci.yml gates the firewall check on the vercel_firewall_rules path filter
  // for pull_request and merge_group; main pushes always run it (unless main
  // tree reuse skips it).
  const firewallApplies =
    !mainReused &&
    !fork &&
    firewallPolicyConfigured &&
    (eventName !== 'pull_request' || !fork) &&
    (eventName === 'push' || on('vercel_firewall_rules'));
  if (firewallApplies) add('vercel-firewall-rules');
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
    affected.test_only_packages.includes('cloudflare-webhook-agent-ingest')
  ) {
    add('webhook-execution-callbacks');
  }
  if (on('ai_gateway_secure_proxy')) add('build-ai-gateway-secure-proxy');
  // build and dependency-cycle-check read the kilocode_backend filter and
  // the affected packages only; a test-only web reader does not select
  // either job.
  const webBuildSelected = on('kilocode_backend') || packages.includes('web');
  if (eventName !== 'pull_request' && webBuildSelected) add('build');
  if (
    webBuildSelected &&
    !(eventName === 'pull_request' && scopes.includes('package.json#web:dependency-cycle-check'))
  ) {
    add('dependency-cycle-check');
  }
  if (affected.full === true || packages.includes('ai-gateway')) add('build-ai-gateway');
  if (affected.full === true || packages.includes('@kilocode/db')) add('drizzle-check');
  return rows;
}

function mobileRows({ mobile, broad }) {
  if (mobile == null) return [];
  const selected = mobile.mobile === true;
  const forceFull = mobile.forceFull === true;
  const rows = [];
  const add = id =>
    rows.push(makeRow('mobile', `mobile/${id}`, broad ? 'broad-fallback' : 'dependent'));
  if (!selected && !forceFull && !mobile.catalogs) return rows;
  if (selected) {
    if (!mobile.lintOnly) add('mobile-typecheck');
    add('mobile-lint');
    if (!mobile.trpcOnly) add('i18n-leftover');
    add('check-unused');
    if (!mobile.lintOnly && !mobile.trpcOnly) {
      if (!broad && !forceFull && mobile.testMode === 'related') {
        for (let shard = 1; shard <= MOBILE_RELATED_SHARD_COUNT; shard += 1) {
          add(`mobile-test-related-${shard}/${MOBILE_RELATED_SHARD_COUNT}`);
        }
      } else {
        for (const identity of MOBILE_IDENTITIES) {
          if (identity.startsWith('mobile-test-')) add(identity);
        }
      }
    }
  }
  if (forceFull || (mobile.catalogs && (!selected || mobile.trpcOnly))) add('i18n-catalogs');
  return rows;
}

function extensionRows({ extension, full }) {
  if (extension == null) return [];
  const rows = [];
  const add = id =>
    rows.push(makeRow('extension', `extension/${id}`, full ? 'broad-fallback' : 'dependent'));
  // verify (with its build-firefox step) gates on `extension`; the Chrome
  // shards gate on `extension_e2e` independently. `extension_e2e` names only
  // real Chrome bundle inputs (never web or tRPC-only sources), so the same
  // gate applies on merge_group.
  if (extension.extension === true || extension.forceFull) {
    add('build-firefox');
    add('verify');
  }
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
 * scripts/changed-workspaces.sh. Required inputs: eventName, baseSha,
 * baseValid, full, changedFiles, affected, fork, firewallPolicyConfigured,
 * labels and ttscPluginMissing. filters, groups and cloudAgentPlan may be
 * omitted and are then derived with the same exported planners the workflow
 * calls; on a full run, an invalid base, an unknown event or a reused tree
 * the caller-supplied narrow plans are ignored. In full mode the mobile
 * selections and the KWF scopes are ignored too and every identity is
 * emitted; an invalid base alone does not do that, because
 * each companion workflow resolves its own base. `extensionFull: false`
 * keeps the extension selection narrow on a full CI/mobile run; the native
 * planner uses it for policy changes that do not touch extension inputs, so
 * hosted Chrome e2e shards are not selected on unrelated pull requests.
 * workspaceRows is required
 * unless the tree was reused (ci.yml publishes an empty matrix then) and
 * must not be empty in full mode. mobile and extension selections may be
 * omitted; all of their identities
 * are then emitted. mainReused (main tree reuse) and kwfReceiptReused (a
 * verified KWF receipt for the pull request) are separate states: both skip
 * heavy path filters (including the firewall check on PR; merge_group still
 * runs it when firewall inputs change). priorObligations, when
 * supplied, must be a full earlier document: its changedFiles decide
 * whether file-less rows survive.
 */
export function buildSelectedObligations(input = {}) {
  requireObject(input, 'input');
  const eventName = input.eventName;
  if (typeof eventName !== 'string' || eventName === '') {
    fail('eventName must be a non-empty string');
  }
  if (typeof input.baseSha !== 'string') fail('baseSha must be a string');
  requireBoolean(input.baseValid, 'baseValid');
  requireBoolean(input.full, 'full');
  requireBoolean(input.fork, 'fork');
  requireBoolean(input.firewallPolicyConfigured, 'firewallPolicyConfigured');
  const changedFiles = requireStringArray(input.changedFiles, 'changedFiles');
  const suppliedAffected = validateAffected(input.affected);
  const kwfVerifiedScopes = optionalStringArray(input.kwfVerifiedScopes, 'kwfVerifiedScopes', []);
  const labels = requireStringArray(input.labels, 'labels');
  const ttscPluginMissing = requireBoolean(input.ttscPluginMissing, 'ttscPluginMissing');
  if (
    input.testScriptsDb !== undefined &&
    typeof input.testScriptsDb !== 'boolean' &&
    input.testScriptsDb !== 'true' &&
    input.testScriptsDb !== 'false'
  ) {
    fail("testScriptsDb must be a boolean or 'true'/'false'");
  }
  const suppliedFilters = input.filters === undefined ? null : validateFilters(input.filters);
  const suppliedGroups = input.groups === undefined ? null : validateGroups(input.groups);
  const suppliedAgentPlan =
    input.cloudAgentPlan === undefined ? null : validateCloudAgentPlan(input.cloudAgentPlan);
  const suppliedDbSuites =
    input.dbSuites === undefined ? null : requireStringArray(input.dbSuites, 'dbSuites');
  if (suppliedDbSuites) {
    for (const suite of suppliedDbSuites) {
      if (!DB_SUITES.includes(suite)) fail(`dbSuites has unknown suite ${suite}`);
    }
  }
  const mainReusedInput = optionalBoolean(input.mainReused, 'mainReused', false);
  const kwfReceiptReused = optionalBoolean(input.kwfReceiptReused, 'kwfReceiptReused', false);
  const extensionFullInput =
    input.extensionFull === undefined ? null : requireBoolean(input.extensionFull, 'extensionFull');
  const mobileInput = validateMobile(input.mobile);
  const extensionInput = validateExtension(input.extension);
  const { obligations: priorRows, changedFiles: priorChangedFiles } = validatePriorObligations(
    input.priorObligations
  );

  const unknownEvent = !SUPPORTED_EVENTS.has(eventName);
  const full = input.full === true || unknownEvent;
  const extensionFull = unknownEvent || (extensionFullInput ?? full);
  const mainReused = mainReusedInput && !full;
  const kwfReceiptEffective = kwfReceiptReused && !full;
  const reuse = mainReused || kwfReceiptEffective;
  // The detector document carries its own base verdict; either source of
  // "invalid base" widens the answer.
  const baseValid = input.baseValid && suppliedAffected.base_valid;
  const broad = full || !baseValid;
  if (baseValid && !reuse) {
    if (!/^[0-9a-f]{40}$/.test(input.baseSha)) {
      fail('baseSha must be a 40-character hex sha when the base is valid');
    }
    if (input.baseSha !== suppliedAffected.base) {
      fail('baseSha must equal affected.base when the base is valid');
    }
  }
  // A full run emits the full sets: KWF scopes never narrow it.
  const effectiveScopes = full ? [] : kwfVerifiedScopes;

  if (!reuse && input.workspaceRows === undefined) {
    fail('workspaceRows is required unless the tree was reused');
  }
  const suppliedWorkspaceRows =
    input.workspaceRows === undefined ? [] : validateWorkspaceRows(input.workspaceRows);
  if (!reuse && (broad || suppliedAffected.full === true) && suppliedWorkspaceRows.length === 0) {
    fail('workspaceRows must not be empty for a broad or full selection');
  }

  let affected = suppliedAffected;
  if (reuse) {
    // ci.yml publishes the empty affected document for both reuse states.
    affected = emptyAffected();
  } else if (broad) {
    affected = {
      ...suppliedAffected,
      full: true,
      full_checks: ['lint', 'typecheck'],
    };
  }

  const filters =
    suppliedFilters && !broad && !reuse
      ? suppliedFilters
      : evaluateFilters({
          changedFiles,
          baseValid: broad ? false : baseValid,
          mainReused: reuse,
          full,
          eventName,
        });

  const groups =
    suppliedGroups && !broad && !reuse
      ? normalizeGroups(
          suppliedGroups.typecheck_groups,
          suppliedGroups.lint_groups,
          affected,
          eventName,
          effectiveScopes
        )
      : reuse
        ? { typecheck_groups: [], lint_groups: [] }
        : staticGroups(affected, eventName, effectiveScopes);

  const obligations = [];
  const add = row => obligations.push(row);

  // Workspace tests, expanded before packing. The caller passes the rows
  // scripts/changed-workspaces.sh selected (including its --include list);
  // the excludes ci.yml passes are applied here so a broader caller-supplied
  // matrix cannot leak a family another job owns.
  const excludedDirs = new Set(['services/cloud-agent-next', 'apps/web', 'apps/mobile']);
  if (full || eventName !== 'merge_group') excludedDirs.add('apps/extension');
  if (truthy(filters.harness_sdk) || ttscPluginMissing) {
    excludedDirs.add('packages/harness-sdk');
  }
  const isExcludedDir = dir =>
    [...excludedDirs].some(excluded => dir === excluded || dir.startsWith(`${excluded}/`));
  const workspaceRows = reuse
    ? []
    : suppliedWorkspaceRows.filter(row => !(typeof row.dir === 'string' && isExcludedDir(row.dir)));
  for (const row of expandWorkspaceRows(workspaceRows, affected, { full })) {
    const id = `workspace-tests/${row.name}${row.suite ? `#${row.suite}` : ''}`;
    const files = workspaceFiles(row, changedFiles, affected);
    add(
      makeRow(
        'workspace-tests',
        id,
        workspaceReason(row, affected, broad, changedFiles),
        {
          ...row,
          eventName,
          heartbeatResponsible:
            !truthy(filters.test_scripts_db) &&
            !(affected.full !== true && affected.packages.includes('cloudflare-session-ingest')),
        },
        files.length > 0 ? { files } : {}
      )
    );
  }

  // Web tests. Full mode fans out to the 96 shards; related modes name the
  // related files (plus the source guards Jest cannot discover) before the
  // shard packing Jest --shard performs.
  const webFromTestOnly =
    filters.web_test_from_test_only !== undefined
      ? filters.web_test_from_test_only === 'true'
      : truthy(webTestFromTestOnly(affected));
  const webSelected =
    (truthy(filters.kilocode_backend) || affected.packages.includes('web') || webFromTestOnly) &&
    !(eventName === 'pull_request' && effectiveScopes.includes('apps/web/package.json#test'));
  if (webSelected) {
    const mode = filters.web_test_mode;
    if (mode === 'related' || mode === 'related-sharded') {
      const guards = new Set(WEB_SOURCE_GUARD_TESTS);
      const files = parseJsonListStrict(filters.web_test_files, 'filters.web_test_files');
      if (files.length === 0) fail('filters.web_test_files must not be empty when web is selected');
      for (const file of files) {
        if (typeof file !== 'string') fail('filters.web_test_files must contain strings');
        const reason = guards.has(file)
          ? 'reader-guard'
          : changedFiles.includes(file)
            ? 'changed-file'
            : 'dependent';
        add(makeRow('web-test', `web-test/file:${file}`, reason, {}, { files: [file] }));
      }
    } else {
      const shards = parseJsonListStrict(filters.web_test_shards, 'filters.web_test_shards');
      if (shards.length === 0)
        fail('filters.web_test_shards must not be empty when web is selected');
      if (
        mode === 'full' &&
        (shards.length !== FULL_WEB_SHARDS.length ||
          shards.some((shard, index) => shard !== FULL_WEB_SHARDS[index]))
      ) {
        fail(
          `filters.web_test_shards must be the ${FULL_WEB_SHARDS.length} known shards in full web mode`
        );
      }
      for (const shard of shards) {
        add(makeRow('web-test', `web-test/shard-${shard}`, 'broad-fallback'));
      }
    }
  }

  // Cloud Agent logical parts (never the packed rows). Targeted parts
  // carry the files they must run.
  const agentPlan =
    suppliedAgentPlan && !broad && !reuse
      ? suppliedAgentPlan
      : planCloudAgentParts({
          eventName,
          baseValid: reuse ? true : broad ? false : baseValid && !unknownEvent,
          own: truthy(filters.cloud_agent_own),
          changed: truthy(filters.cloud_agent_next),
          targetedParts: parseJsonListStrict(
            filters.cloud_agent_next_targeted_parts,
            'filters.cloud_agent_next_targeted_parts'
          ),
          targetedFiles: parseJsonListStrict(
            filters.cloud_agent_next_targeted_files,
            'filters.cloud_agent_next_targeted_files'
          ),
          affected,
          labels,
          full,
        });
  const agentParts = agentPlan.parts;
  const agentIsFull = agentParts.length === CLOUD_AGENT_FULL_PARTS.length;
  const targetedSet = new Set(CLOUD_AGENT_TARGETED_PARTS);
  for (const part of agentParts) {
    const reason = agentIsFull
      ? broad
        ? 'broad-fallback'
        : 'dependent'
      : agentPlan.targetedFromTestOnly
        ? 'changed-test'
        : 'changed-file';
    const extra =
      targetedSet.has(part) && agentPlan.targetedFiles?.length > 0
        ? { files: [...agentPlan.targetedFiles] }
        : {};
    add(makeRow('cloud-agent-next', `cloud-agent-next/${part}`, reason, {}, extra));
  }

  for (const group of groups.typecheck_groups) {
    add(makeRow('typecheck', `typecheck/${group}`, broad ? 'broad-fallback' : 'dependent'));
  }
  for (const group of groups.lint_groups) {
    add(makeRow('lint', `lint/${group}`, broad ? 'broad-fallback' : 'dependent'));
  }

  if (truthy(filters.test_scripts) || affected.full === true) {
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
    suppliedDbSuites && !broad && !reuse
      ? suppliedDbSuites
      : reuse
        ? []
        : dbSuitesFor(affected, filters, input.testScriptsDb);
  for (const suite of dbSuites) {
    add(makeRow('test-scripts-db', `test-scripts-db/${suite}`, 'dedicated-filter'));
  }
  const utsSuites = parseJsonListStrict(filters.uts_postgres_suites, 'filters.uts_postgres_suites');
  const expectedUtsSuites = JSON.parse(
    utsPostgresSuites({
      uts: truthy(filters.uts),
      gate: truthy(filters.uts_migration_gate),
      eventName,
    })
  );
  if (JSON.stringify(utsSuites) !== JSON.stringify(expectedUtsSuites)) {
    fail('filters.uts_postgres_suites does not agree with the uts and uts_migration_gate filters');
  }
  for (const suite of utsSuites) {
    if (typeof suite !== 'string') fail('filters.uts_postgres_suites must contain strings');
    add(makeRow('uts-postgres', `uts-postgres/${suite}`, 'dedicated-filter'));
  }

  for (const row of dedicatedRows({
    affected,
    filters,
    eventName,
    mainReused,
    fork: input.fork,
    firewallPolicyConfigured: input.firewallPolicyConfigured,
    kwfVerifiedScopes: effectiveScopes,
    harnessSdk: ttscPluginMissing,
  })) {
    add(row);
  }

  // Mobile and extension: a supplied selection is projected exactly. Mobile
  // emits every identity in full mode (ignoring narrow companion selections).
  // Extension emits every identity on an unknown event, or when extensionFull
  // is supplied explicitly (otherwise it defaults to full mode); an explicit
  // `extensionFull: false` keeps it narrow on a full run. When no selection is
  // supplied, emit every identity (a superset). Companion reuse
  // is verified per workflow, so ci.yml's reuse state alone never proves a
  // companion published nothing; a reused companion is reflected in its
  // supplied selection.
  if (mobileInput == null || full) {
    for (const id of MOBILE_IDENTITIES) {
      add(
        makeRow(
          'mobile',
          `mobile/${id}`,
          'broad-fallback',
          {},
          {
            projected: 'conservative-superset',
          }
        )
      );
    }
  } else {
    for (const row of mobileRows({ mobile: mobileInput, broad })) add(row);
  }
  if (extensionInput == null || extensionFull) {
    for (const id of EXTENSION_IDENTITIES) {
      add(
        makeRow(
          'extension',
          `extension/${id}`,
          'broad-fallback',
          {},
          {
            projected: 'conservative-superset',
          }
        )
      );
    }
  } else {
    for (const row of extensionRows({ extension: extensionInput, full: broad })) add(row);
  }

  // Surviving obligations of earlier entries in a cumulative merge group.
  // A row with a file list survives only when one of its files still
  // differs from the base. A row without one survives only when one of
  // the prior document's changed files still differs. A broad document
  // replaces earlier rows outright, and a full 96-shard web selection
  // replaces earlier web file rows. File lists merged from earlier rows
  // keep only files that still differ from the base.
  const changedSet = new Set(changedFiles);
  const priorStillDiffers = priorChangedFiles.some(file => changedSet.has(file));
  const fullWeb =
    obligations.filter(row => row.id.startsWith('web-test/shard-')).length >=
      FULL_WEB_SHARDS.length &&
    obligations.some(
      row => row.id === `web-test/shard-${FULL_WEB_SHARDS[FULL_WEB_SHARDS.length - 1]}`
    );
  const byId = new Map(obligations.map(row => [row.id, row]));
  for (const prior of priorRows) {
    const existing = byId.get(prior.id);
    if (existing) {
      if (Array.isArray(prior.files) && prior.files.length > 0) {
        existing.files = [
          ...new Set([
            ...(existing.files ?? []),
            ...prior.files.filter(file => changedSet.has(file)),
          ]),
        ].sort();
      }
      continue;
    }
    if (broad) continue;
    if (fullWeb && prior.family === 'web-test' && prior.id.startsWith('web-test/file:')) continue;
    // Workspace and targeted Agent rows list the reader test to run, which
    // is usually not itself a changed file; the file that selected them is
    // in the prior document's changed files. Only web file rows are
    // chosen by their own file list alone.
    const isWebFileRow = prior.family === 'web-test' && prior.id.startsWith('web-test/file:');
    const fileSurvives =
      Array.isArray(prior.files) && prior.files.some(file => changedSet.has(file));
    const survives = isWebFileRow ? fileSurvives : fileSurvives || priorStillDiffers;
    if (!survives) continue;
    byId.set(prior.id, {
      ...prior,
      reason: 'earlier-queue-entry',
      survivedFromEarlierEntry: true,
    });
  }
  // Redundant rows after a union: full web shards subsume related file
  // rows, and the full Agent part set subsumes targeted rows.
  const present = new Set(byId.keys());
  if (FULL_WEB_SHARDS.every(shard => present.has(`web-test/shard-${shard}`))) {
    for (const id of [...present]) {
      if (id.startsWith('web-test/file:')) byId.delete(id);
    }
  }
  if (CLOUD_AGENT_FULL_PARTS.every(part => present.has(`cloud-agent-next/${part}`))) {
    for (const part of CLOUD_AGENT_TARGETED_PARTS) byId.delete(`cloud-agent-next/${part}`);
  }
  const fullMobileIdentities = MOBILE_IDENTITIES.filter(id => id.startsWith('mobile-test-'));
  if (fullMobileIdentities.every(id => present.has(`mobile/${id}`))) {
    for (const id of [...present]) {
      if (id.startsWith('mobile/mobile-test-related-')) byId.delete(id);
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
      baseSha: input.baseSha,
      headSha: typeof input.headSha === 'string' ? input.headSha : '',
      baseValid,
      full,
      mainReused,
      kwfReceiptReused: kwfReceiptEffective,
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
    if (row?.profile?.executesTests !== undefined && typeof row.profile.executesTests !== 'boolean')
      problems.push(`profile executesTests must be a boolean for ${row?.id}`);
    if (
      row?.files !== undefined &&
      (!Array.isArray(row.files) || row.files.some(file => typeof file !== 'string'))
    ) {
      problems.push(`files must be strings for ${row?.id}`);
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
  return (Array.isArray(doc?.obligations) ? doc.obligations : [])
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
