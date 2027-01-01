import { createHash } from 'node:crypto';

import { EXTRA_CLOSURES, MAX_MEMBERS_PER_BIN, SPECIAL_SUITES } from './pack-selected-tests.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';

export const TASK_CACHE_KEY_RE = /^t1:[0-9a-f]{64}$/;

const TREE_SHA_RE = /^[0-9a-f]{40}$/;
const TASK_KEY_RE = /^[a-zA-Z0-9._:/-]{1,256}$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]+$/;
const ALLOWED_PROFILES = new Set(['fast', 'normal']);
const ALLOWED_KINDS = new Set([
  'format-check',
  'repo-guards',
  'typecheck-group',
  'lint-group',
  'mobile-typecheck',
  'mobile-lint',
  'workspace-packed-bin',
  'web-test-shard',
  'mobile-test-shard',
]);
const SUITE_BY_KIND = new Map([
  ['format-check', 'ci'],
  ['repo-guards', 'ci'],
  ['typecheck-group', 'ci'],
  ['lint-group', 'ci'],
  ['workspace-packed-bin', 'ci'],
  ['web-test-shard', 'ci'],
  ['mobile-typecheck', 'kilo-app-ci'],
  ['mobile-lint', 'kilo-app-ci'],
  ['mobile-test-shard', 'kilo-app-ci'],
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
  'services/sts',
  'services/uts',
  'services/uts-feed',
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
const MEMBER_KEYS = new Set(['name', 'dir', 'suite', 'heartbeatResponsible', 'lane']);
// Blacksmith selective execution changes which tests a task runs based on
// BLACKSMITH_TEST_SELECTION. kwf-task.mjs pins it to '0' for these kinds, so
// the key binds that fixed disabled mode and fails closed for any other mode.
const FIXED_TEST_SELECTION_KINDS = new Set([
  'web-test-shard',
  'mobile-test-shard',
  'workspace-packed-bin',
]);
const FIXED_TEST_SELECTION_MODE = 'disabled';

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function isForbiddenTreePath(file) {
  if (isSensitivePath(file)) return true;
  return FORBIDDEN_TREE_PREFIXES.some(prefix => touchesPrefix(file, prefix));
}

function isForbiddenWorkspaceMember(member) {
  if (member.suite !== undefined || member.heartbeatResponsible !== undefined) return true;
  if (FORBIDDEN_WORKSPACE_MEMBERS.has(member.name)) return true;
  if (FORBIDDEN_WORKSPACE_DIRS.has(member.dir)) return true;
  if (Object.hasOwn(EXTRA_CLOSURES, member.name)) return true;
  if (Object.hasOwn(SPECIAL_SUITES, member.name)) return true;
  const lower = `${member.name} ${member.dir}`.toLowerCase();
  if (lower.includes('end-to-end') || lower.includes('end_to_end')) return true;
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

function isAllowedKindInput(kind, input) {
  switch (kind) {
    case 'format-check':
    case 'repo-guards':
      return onlyKeys(input, ['kind']);
    case 'mobile-lint':
      return (
        onlyKeys(input, ['kind', 'probeBase']) &&
        (input.probeBase === undefined ||
          (typeof input.probeBase === 'string' && TREE_SHA_RE.test(input.probeBase)))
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
    case 'mobile-typecheck':
      return (
        onlyKeys(input, ['kind', 'trpcOnly', 'probeBase']) &&
        (input.trpcOnly === undefined || typeof input.trpcOnly === 'boolean') &&
        (input.probeBase === undefined ||
          (typeof input.probeBase === 'string' && TREE_SHA_RE.test(input.probeBase)))
      );
    case 'mobile-test-shard':
      return (
        onlyKeys(input, ['kind', 'shard', 'total']) &&
        isPositiveInt(input.shard) &&
        isPositiveInt(input.total) &&
        input.shard <= input.total
      );
    case 'web-test-shard':
      if (!onlyKeys(input, ['kind', 'mode', 'shard', 'shardTotal', 'files'])) return false;
      if (input.mode !== 'full' && input.mode !== 'related') return false;
      if (
        !isPositiveInt(input.shard) ||
        !isPositiveInt(input.shardTotal) ||
        input.shard > input.shardTotal
      ) {
        return false;
      }
      if (input.mode === 'full') return input.files === undefined;
      return (
        Array.isArray(input.files) &&
        input.files.length > 0 &&
        input.files.every(file => isWellFormedRelativePath(file) && !isForbiddenTreePath(file))
      );
    case 'workspace-packed-bin':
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
    default:
      return false;
  }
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

export function computeTaskCacheKey(args = {}) {
  if (!isRecord(args)) return null;
  const {
    task,
    originalLanes,
    changedFiles,
    forceFull,
    policyChanged,
    testedTreeSha,
    nodeVersion,
    pnpmVersion,
    hasDependents,
    platform = process.platform,
    arch = process.arch,
    testSelection = FIXED_TEST_SELECTION_MODE,
  } = args;
  if (forceFull === true || policyChanged === true) return null;
  if (forceFull !== undefined && typeof forceFull !== 'boolean') return null;
  if (policyChanged !== undefined && typeof policyChanged !== 'boolean') return null;
  if (hasDependents !== undefined && typeof hasDependents !== 'boolean') return null;
  if (hasDependents === true) return null;
  if (typeof testedTreeSha !== 'string' || !TREE_SHA_RE.test(testedTreeSha)) return null;
  if (typeof nodeVersion !== 'string' || nodeVersion.trim() === '') return null;
  if (typeof pnpmVersion !== 'string' || pnpmVersion.trim() === '') return null;
  if (typeof platform !== 'string' || platform.trim() === '') return null;
  if (typeof arch !== 'string' || arch.trim() === '') return null;
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return null;
  for (const file of changedFiles) {
    if (!isWellFormedRelativePath(file) || isForbiddenTreePath(file)) return null;
  }
  if (!isRecord(task)) return null;
  if (typeof task.key !== 'string' || !TASK_KEY_RE.test(task.key)) return null;
  if (typeof task.suite !== 'string' || task.suite === '') return null;
  if (!ALLOWED_PROFILES.has(task.profile)) return null;
  if (!Array.isArray(task.requires) || task.requires.length > 0) return null;
  if (!Array.isArray(task.obligations) || task.obligations.length === 0) return null;
  if (task.obligations.some(obligation => typeof obligation !== 'string' || obligation === '')) {
    return null;
  }
  if (new Set(task.obligations).size !== task.obligations.length) return null;
  for (const [index, obligation] of task.obligations.entries()) {
    const lane = originalLaneFor(originalLanes, obligation, index);
    if (lane !== 'fast' && lane !== 'normal') return null;
  }
  if (!isRecord(task.input) || typeof task.input.kind !== 'string') return null;
  const kind = task.input.kind;
  if (!ALLOWED_KINDS.has(kind)) return null;
  if (SUITE_BY_KIND.get(kind) !== task.suite) return null;
  if (!isAllowedKindInput(kind, task.input)) return null;
  if (FIXED_TEST_SELECTION_KINDS.has(kind) && testSelection !== FIXED_TEST_SELECTION_MODE) {
    return null;
  }
  // changedFiles is validated above only to reject sensitive/forbidden paths;
  // it is intentionally omitted from the payload because every item of work
  // that can change a task's result is encoded in task.input.
  let payload;
  try {
    payload = canonicalJson([
      'kwf-cloud-tree-v1',
      testedTreeSha,
      nodeVersion,
      pnpmVersion,
      platform,
      arch,
      task.suite,
      task.key,
      task.profile,
      task.obligations,
      task.input,
      FIXED_TEST_SELECTION_KINDS.has(kind) ? FIXED_TEST_SELECTION_MODE : 'none',
    ]);
  } catch {
    return null;
  }
  return `t1:${createHash('sha256').update(payload).digest('hex')}`;
}
