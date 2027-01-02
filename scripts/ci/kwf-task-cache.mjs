import { createHash } from 'node:crypto';

import { isValidCloudAgentRows } from './cloud-agent-plan.mjs';
import {
  MOBILE_RELATED_MAX_FILES,
  MOBILE_RELATED_MAX_GUARD_FILES,
  MOBILE_RELATED_SHARD_COUNT,
} from './full-inventory.mjs';
import { FULL_WEB_SHARDS } from './match-path-filters.mjs';
import {
  isMobileRelatedGuardFileList,
  isMobileRelatedSourceFileList,
} from './mobile-related-input.mjs';
import { EXTRA_CLOSURES, MAX_MEMBERS_PER_BIN, SPECIAL_SUITES } from './pack-selected-tests.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { readLocalCommitTreeSha } from './verify-main-tree-reuse.mjs';

export const TASK_CACHE_KEY_RE = /^t1:[0-9a-f]{64}$/;

const SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA = '0'.repeat(40);
const TASK_KEY_RE = /^[a-zA-Z0-9._:/-]{1,256}$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]+$/;
const ALLOWED_EVENTS = new Set(['merge_group', 'push']);
const ALLOWED_PROFILES = new Set(['fast', 'normal']);
const ALLOWED_ORIGINAL_LANES = new Set(['fast', 'normal']);
const ALLOWED_KINDS = new Set([
  'typecheck-group',
  'lint-group',
  'format-check',
  'repo-guards',
  'dependency-cycle-check',
  'mobile-typecheck',
  'mobile-lint',
  'mobile-i18n-catalogs',
  'mobile-test-shard',
  'workspace-packed-bin',
  'test-scripts-shard',
  'web-test-shard',
  'cloud-agent-row',
]);
const SUITE_BY_KIND = new Map([
  ['typecheck-group', 'ci'],
  ['lint-group', 'ci'],
  ['format-check', 'ci'],
  ['repo-guards', 'ci'],
  ['dependency-cycle-check', 'ci'],
  ['test-scripts-shard', 'ci'],
  ['workspace-packed-bin', 'ci'],
  ['web-test-shard', 'ci'],
  ['cloud-agent-row', 'ci'],
  ['mobile-typecheck', 'kilo-app-ci'],
  ['mobile-lint', 'kilo-app-ci'],
  ['mobile-i18n-catalogs', 'kilo-app-ci'],
  ['mobile-test-shard', 'kilo-app-ci'],
]);
// typecheck-all.sh branches its trpc extension leg on GITHUB_EVENT_NAME, so
// merge_group and main push can differ for the same tree; that group stays out.
const ALLOWED_TYPECHECK_GROUPS = new Set([
  'web',
  'storybook',
  'packages-1',
  'packages-2',
  'packages-3',
  'packages-4',
]);
const ALLOWED_LINT_GROUPS = new Set([
  'trpc',
  'web-1',
  'web-2',
  'packages',
  'services-1',
  'services-2',
]);
const MEMBER_KEYS = new Set(['name', 'dir', 'suite', 'heartbeatResponsible', 'lane']);
const FORBIDDEN_WORKSPACE_PACKAGE_FRAGMENTS = Object.freeze([
  'kilo-extension',
  'cloudflare-uts',
  'cloudflare-session-ingest',
]);
const FORBIDDEN_WORKSPACE_MEMBERS = new Set([
  'auto-routing-benchmark',
  '@kilocode/github-egress',
  '@kilocode/github-egress-client',
  'github-app-relay',
  'kilo-mcp',
  'kilo-extension',
  'cloudflare-session-ingest',
  'ai-gateway-secure-proxy',
  '@kilocode/ai-gateway-secure-proxy-contracts',
  '@kilocode/verify',
  '@kilocode/sandbox-egress',
  'cloudflare-audit-relay',
  '@kilocode/encryption',
  '@kilocode/scim-contracts',
  '@kilocode/secrets-client',
  '@kilocode/service-token-client',
  '@kilocode/uts-contracts',
  '@kilocode/worker-uts-auth',
  'cloudflare-git-token-service',
  'cloudflare-internal-read-proxy',
  'cloudflare-scim-sync',
  'cloudflare-security-auto-analysis',
  'cloudflare-security-sync',
  'cloudflare-sts',
  'cloudflare-uts',
  'cloudflare-uts-feed',
]);
const FORBIDDEN_WORKSPACE_DIRS = new Set([
  'apps/ai-gateway',
  'apps/ai-gateway-secure-proxy',
  'apps/extension',
  'packages/ai-gateway-secure-proxy-contracts',
  'packages/encryption',
  'packages/github-egress-client',
  'packages/verify',
  'packages/scim-contracts',
  'packages/secrets-client',
  'packages/service-token-client',
  'packages/uts-contracts',
  'packages/worker-uts-auth',
  'services/audit-relay',
  'services/git-token-service',
  'services/github-app-relay',
  'services/github-egress',
  'services/internal-read-proxy',
  'services/sandbox-egress',
  'services/scim-sync',
  'services/security-auto-analysis',
  'services/security-sync',
  'services/session-ingest',
  'services/sts',
  'services/uts',
  'services/uts-feed',
]);
// Member packages that need a database, container, network, or external
// service during their test run stay out of the exact-tree cache.
const FORBIDDEN_SCOPE_TOKENS = new Set([
  'security',
  'e2e',
  'integration',
  'integrations',
  'db',
  'database',
  'postgres',
  'postgresql',
  'drizzle',
  'migration',
  'migrations',
  'sql',
  'sqlite',
  'docker',
  'network',
  'networks',
  'networking',
  'redis',
]);
const FORBIDDEN_TREE_PREFIXES = Object.freeze([
  '.github',
  'scripts/ci',
  'config/env',
  'packages/db/src/migrations',
  'packages/encryption',
  'packages/scim-contracts',
  'packages/secrets-client',
  'packages/service-token-client',
  'packages/uts-contracts',
  'packages/worker-uts-auth',
  'packages/ai-gateway-secure-proxy-contracts',
  'packages/github-egress-client',
  'packages/verify',
  'apps/ai-gateway',
  'apps/ai-gateway-secure-proxy',
  'services/audit-relay',
  'services/git-token-service',
  'services/github-app-relay',
  'services/github-egress',
  'services/sandbox-egress',
  'services/internal-read-proxy',
  'services/scim-sync',
  'services/security-auto-analysis',
  'services/security-sync',
  'services/sts',
  'services/uts',
  'services/uts-feed',
]);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSha(value) {
  return typeof value === 'string' && SHA_RE.test(value) && value !== ZERO_SHA;
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value >= 1;
}

function onlyKeys(value, allowed) {
  return Object.keys(value).every(key => allowed.includes(key));
}

function pathTokens(value) {
  return value
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isWellFormedRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\')) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = value.split('/');
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function touchesPrefix(file, prefix) {
  return file === prefix || file.startsWith(`${prefix}/`);
}

function isForbiddenChangePath(file) {
  if (isSensitivePath(file)) return true;
  const lower = file.toLowerCase();
  return FORBIDDEN_TREE_PREFIXES.some(prefix => touchesPrefix(lower, prefix));
}

function isForbiddenWorkspaceMember(member) {
  if (member.suite !== undefined) return true;
  if (member.heartbeatResponsible !== undefined && member.heartbeatResponsible !== false) {
    return true;
  }
  if (FORBIDDEN_WORKSPACE_MEMBERS.has(member.name)) return true;
  if (FORBIDDEN_WORKSPACE_DIRS.has(member.dir)) return true;
  if (Object.hasOwn(EXTRA_CLOSURES, member.name)) return true;
  if (Object.hasOwn(SPECIAL_SUITES, member.name)) return true;
  const lowerName = member.name.toLowerCase();
  const lowerDir = member.dir.toLowerCase();
  if (
    FORBIDDEN_WORKSPACE_PACKAGE_FRAGMENTS.some(
      fragment => lowerName.includes(fragment) || lowerDir.includes(fragment)
    )
  ) {
    return true;
  }
  if (lowerName.includes('end-to-end') || lowerName.includes('end_to_end')) return true;
  const tokens = [...pathTokens(member.name), ...pathTokens(member.dir)];
  if (tokens.some(token => FORBIDDEN_SCOPE_TOKENS.has(token))) return true;
  const directory = member.dir.endsWith('/') ? member.dir : `${member.dir}/`;
  return isSensitivePath(member.name) || isSensitivePath(directory);
}

function isAllowedWorkspaceMember(member) {
  if (!isRecord(member)) return false;
  for (const key of Object.keys(member)) {
    if (!MEMBER_KEYS.has(key)) return false;
  }
  if (typeof member.name !== 'string' || !PACKAGE_NAME_RE.test(member.name)) return false;
  if (member.name.startsWith('-')) return false;
  const segments = member.name.startsWith('@') ? member.name.slice(1).split('/') : [member.name];
  if (segments.some(segment => segment === '.' || segment === '..' || segment.startsWith('-'))) {
    return false;
  }
  if (typeof member.dir !== 'string' || !isWellFormedRelativePath(member.dir)) return false;
  if (member.lane !== undefined && member.lane !== 0 && member.lane !== 1) return false;
  return !isForbiddenWorkspaceMember(member);
}

function isOptionalProbeBase(value) {
  return value === undefined || isSha(value);
}

function isAllowedWorkspacePackedInput(input) {
  if (!onlyKeys(input, ['kind', 'bin', 'members'])) return false;
  if (input.bin !== null && !isPositiveInt(input.bin)) return false;
  if (
    !Array.isArray(input.members) ||
    input.members.length === 0 ||
    input.members.length > MAX_MEMBERS_PER_BIN
  ) {
    return false;
  }
  if (input.bin === null && input.members.length !== 1) return false;
  return input.members.every(isAllowedWorkspaceMember);
}

function isAllowedMobileTestShardInput(input) {
  if (!onlyKeys(input, ['kind', 'shard', 'total', 'mode', 'files', 'guardFiles'])) return false;
  if (!isPositiveInt(input.shard) || !isPositiveInt(input.total) || input.shard > input.total) {
    return false;
  }
  const mode = input.mode ?? 'full';
  if (mode === 'full') {
    return input.files === undefined && input.guardFiles === undefined && input.total === 24;
  }
  if (mode !== 'related') return false;
  const guardFilesValid =
    input.guardFiles === undefined ||
    isMobileRelatedGuardFileList(input.guardFiles, MOBILE_RELATED_MAX_GUARD_FILES);
  return (
    input.total === MOBILE_RELATED_SHARD_COUNT &&
    isMobileRelatedSourceFileList(input.files, MOBILE_RELATED_MAX_FILES) &&
    guardFilesValid
  );
}

function isAllowedKindInput(kind, input) {
  switch (kind) {
    case 'format-check':
    case 'repo-guards':
    case 'dependency-cycle-check':
    case 'mobile-i18n-catalogs':
      return onlyKeys(input, ['kind']);
    case 'mobile-lint':
      return onlyKeys(input, ['kind', 'probeBase']) && isOptionalProbeBase(input.probeBase);
    case 'mobile-typecheck':
      return (
        onlyKeys(input, ['kind', 'trpcOnly', 'probeBase']) &&
        (input.trpcOnly === undefined || typeof input.trpcOnly === 'boolean') &&
        isOptionalProbeBase(input.probeBase)
      );
    case 'typecheck-group':
      return (
        onlyKeys(input, ['kind', 'group', 'affected']) &&
        typeof input.group === 'string' &&
        ALLOWED_TYPECHECK_GROUPS.has(input.group) &&
        isRecord(input.affected)
      );
    case 'lint-group':
      return (
        onlyKeys(input, ['kind', 'group', 'affected']) &&
        typeof input.group === 'string' &&
        ALLOWED_LINT_GROUPS.has(input.group) &&
        isRecord(input.affected)
      );
    case 'mobile-test-shard':
      return isAllowedMobileTestShardInput(input);
    case 'test-scripts-shard':
      return (
        onlyKeys(input, ['kind', 'shard', 'total']) &&
        isPositiveInt(input.shard) &&
        isPositiveInt(input.total) &&
        input.shard <= input.total
      );
    case 'workspace-packed-bin':
      return isAllowedWorkspacePackedInput(input);
    case 'web-test-shard':
      return isAllowedWebTestShardInput(input);
    case 'cloud-agent-row':
      return isAllowedCloudAgentRowInput(input);
    default:
      return false;
  }
}

// Only full-mode web shards are exact-tree cacheable: related-mode shards key
// off changed-file selection and stay out. The full shard count is the shared
// partition's single source of truth, so a changed total fails closed.
function isAllowedWebTestShardInput(input) {
  if (!onlyKeys(input, ['kind', 'mode', 'shard', 'shardTotal'])) return false;
  if (input.mode !== 'full') return false;
  if (!isPositiveInt(input.shard) || !isPositiveInt(input.shardTotal)) return false;
  if (input.shardTotal !== FULL_WEB_SHARDS.length) return false;
  return input.shard <= input.shardTotal;
}

// Cloud Agent rows run local Miniflare/workerd, unit, and wrapper tests without
// event branching. Rows carrying PostgreSQL parts (already postgres profile),
// the network-installing `other` part (bun install --production), or PR-only
// targeted parts stay out of the exact-tree cache.
function hasUncacheableCloudAgentPart(row) {
  return row
    .split(/[+|]/)
    .some(part => part === 'other' || part.startsWith('other-pg-') || part.endsWith('-targeted'));
}

function isAllowedCloudAgentRowInput(input) {
  if (!onlyKeys(input, ['kind', 'row', 'targetedFiles', 'targetedFromTestOnly'])) return false;
  if (typeof input.row !== 'string' || !isValidCloudAgentRows([input.row])) return false;
  if (hasUncacheableCloudAgentPart(input.row)) return false;
  if (input.targetedFiles !== undefined) {
    if (!Array.isArray(input.targetedFiles) || input.targetedFiles.length > 0) return false;
  }
  if (input.targetedFromTestOnly !== undefined && input.targetedFromTestOnly !== false)
    return false;
  return true;
}

function originalLaneFor(originalLanes, obligation, index) {
  if (originalLanes instanceof Map) {
    return originalLanes.has(obligation) ? originalLanes.get(obligation) : undefined;
  }
  if (Array.isArray(originalLanes)) return originalLanes[index];
  if (isRecord(originalLanes) && Object.hasOwn(originalLanes, obligation)) {
    return originalLanes[obligation];
  }
  return undefined;
}

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new TypeError('sparse array');
      parts.push(canonicalJson(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('non-plain object');
    }
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`unsupported value type ${typeof value}`);
}

function taskTreeHintKey({ treeSha, policySha, task }) {
  const payload = canonicalJson([
    'kwf-tree-hint-v1',
    treeSha,
    policySha,
    process.platform,
    process.arch,
    process.versions.node,
    task.key,
    task.suite,
    task.profile,
    task.input,
  ]);
  return `t1:${createHash('sha256').update(payload).digest('hex')}`;
}

function isAllowedTaskProfile(kind, profile) {
  if (kind === 'cloud-agent-row') return profile === 'normal';
  if (ALLOWED_PROFILES.has(profile)) return true;
  return kind === 'web-test-shard' && profile === 'postgres';
}

function isAllowedOriginalLane(kind, lane) {
  if (ALLOWED_ORIGINAL_LANES.has(lane)) return true;
  return kind === 'web-test-shard' && lane === 'postgres';
}

function isEligibleTask({ task, requiredKeys, originalLanes }) {
  if (!isRecord(task)) return false;
  if (typeof task.key !== 'string' || !TASK_KEY_RE.test(task.key)) return false;
  if (typeof task.suite !== 'string' || task.suite === '') return false;
  if (!Array.isArray(task.requires) || task.requires.length > 0) return false;
  if (requiredKeys.has(task.key)) return false;
  if (!Array.isArray(task.obligations) || task.obligations.length === 0) return false;
  if (task.obligations.some(obligation => typeof obligation !== 'string' || obligation === '')) {
    return false;
  }
  if (new Set(task.obligations).size !== task.obligations.length) return false;
  if (!isRecord(task.input) || typeof task.input.kind !== 'string') return false;
  const kind = task.input.kind;
  if (!ALLOWED_KINDS.has(kind)) return false;
  if (!isAllowedTaskProfile(kind, task.profile)) return false;
  for (const [index, obligation] of task.obligations.entries()) {
    const lane = originalLaneFor(originalLanes, obligation, index);
    if (!isAllowedOriginalLane(kind, lane)) return false;
  }
  if (SUITE_BY_KIND.get(kind) !== task.suite) return false;
  return isAllowedKindInput(kind, task.input);
}

/**
 * Attach exact-tree cache eligibility hints (`cacheKey: "t1:<64 hex>"`) to
 * eligible, independent Native CI tasks. Runs that are not merge_group/push,
 * lack a local tree for testedSha, have a missing/invalid baseSha, changed a
 * sensitive/policy path, or ran full CI stay untouched: ineligible tasks never
 * receive a `cacheKey` property.
 */
export function attachTreeCacheHints(input = {}) {
  if (!isRecord(input)) return [];
  const {
    tasks,
    event,
    testedSha,
    baseSha,
    policySha,
    repoDir,
    changedFiles,
    forceFull,
    policyChanged,
    originalObligationLanes,
  } = input;
  if (!Array.isArray(tasks)) return tasks;
  if (!ALLOWED_EVENTS.has(event)) return tasks;
  if (forceFull !== undefined && forceFull !== false) return tasks;
  if (policyChanged !== undefined && policyChanged !== false) return tasks;
  if (!isSha(testedSha) || !isSha(policySha) || !isSha(baseSha)) return tasks;
  if (typeof repoDir !== 'string' || repoDir === '') return tasks;
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return tasks;
  for (const file of changedFiles) {
    if (!isWellFormedRelativePath(file) || isForbiddenChangePath(file)) return tasks;
  }
  const originalLanes = originalObligationLanes;
  if (
    !(originalLanes instanceof Map) &&
    !isRecord(originalLanes) &&
    !Array.isArray(originalLanes)
  ) {
    return tasks;
  }
  const treeSha = readLocalCommitTreeSha(testedSha, repoDir);
  if (!isSha(treeSha)) return tasks;
  if (!isSha(readLocalCommitTreeSha(baseSha, repoDir))) return tasks;

  const requiredKeys = new Set();
  for (const task of tasks) {
    if (!isRecord(task) || !Array.isArray(task.requires)) return tasks;
    if (task.requires.some(requirement => typeof requirement !== 'string')) return tasks;
    for (const requirement of task.requires) requiredKeys.add(requirement);
  }

  for (const task of tasks) {
    if (!isEligibleTask({ task, requiredKeys, originalLanes })) continue;
    let cacheKey;
    try {
      cacheKey = taskTreeHintKey({ treeSha, policySha, task });
    } catch {
      continue;
    }
    if (TASK_CACHE_KEY_RE.test(cacheKey)) task.cacheKey = cacheKey;
  }
  return tasks;
}
