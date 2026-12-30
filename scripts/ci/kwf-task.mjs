#!/usr/bin/env node
// Fixed sandbox task dispatcher for NativePlan tasks. The plan may only name
// an allowlisted task kind and validated scalar fields; every command is built
// here as an explicit argv array and spawned with shell: false.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { LINT_GROUPS, PACKAGE_TYPECHECK_GROUPS } from '../affected-workspaces.mjs';
import { isMainModule } from '../validate.mjs';
import { WIRING_SHARD_COUNT } from '../ci-wiring-suites.mjs';
import { CAN_TARGETED_TEST_PATTERNS, isValidCloudAgentRows } from './cloud-agent-plan.mjs';
import { DB_SUITES } from './full-inventory.mjs';
import { MAX_BINS, MAX_MEMBERS_PER_BIN, commandFor } from './pack-selected-tests.mjs';

export const MAX_RESULT_BYTES = 64 * 1024;
export const MAX_ANNOTATIONS = 50;
const MAX_CAPTURE_BYTES = 256 * 1024;
const SUITE_NAMES = new Set(['ci', 'kilo-app-ci', 'extension-ci', 'kilo-mcp-catalog']);
const PROFILES = new Set(['fast', 'normal', 'postgres', 'isolated', 'hosted']);

const KIND_REASONS = Object.freeze({
  'browser-acl': 'requires a Docker-backed privileged PostgreSQL proof',
  'vercel-firewall-rules': 'requires a hosted reusable workflow and OIDC credentials',
  'mobile-ssh-rust': 'requires a hosted Rust toolchain',
  'mobile-ssh-rust-integration': 'requires Docker networks and a privileged hosted runner',
  'mobile-diagram-host': 'requires a hosted Chromium runner',
  'sts-db-lease-postgres': 'requires sudo and a Docker PostgreSQL wrapper',
  'extension-e2e-shard': 'requires a hosted Chromium/xvfb runner',
  'catalog-main': 'requires production catalog and Vectorize credentials',
});

const TYPE_CHECK_GROUPS = new Set(['web', 'storybook', 'trpc', ...PACKAGE_TYPECHECK_GROUPS]);
const LINT_GROUP_SET = new Set(LINT_GROUPS);

function fail(message) {
  throw new TypeError(`kwf task: ${message}`);
}

function requireObject(value, name) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${name} must be an object`);
  }
  return value;
}

function requireString(value, name) {
  if (typeof value !== 'string' || value === '') fail(`${name} must be a non-empty string`);
  return value;
}

function requireBoolean(value, name) {
  if (typeof value !== 'boolean') fail(`${name} must be a boolean`);
  return value;
}

function requirePositiveInt(value, name) {
  if (!Number.isInteger(value) || value < 1) fail(`${name} must be a positive integer`);
  return value;
}

function requireSafePath(value, name, { allowAt = false } = {}) {
  const pattern = allowAt ? /^[A-Za-z0-9._@()[\]/-]+$/ : /^[A-Za-z0-9._()[\]/-]+$/;
  if (
    typeof value !== 'string' ||
    value === '' ||
    !pattern.test(value) ||
    value.startsWith('/') ||
    value.split('/').includes('..')
  ) {
    fail(`${name} must be a safe relative path`);
  }
  return value;
}

function requireMembers(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEMBERS_PER_BIN) {
    fail(`members must contain 1..${MAX_MEMBERS_PER_BIN} entries`);
  }
  return value.map((raw, index) => {
    const member = requireObject(raw, `members[${index}]`);
    for (const key of Object.keys(member)) {
      if (!['name', 'dir', 'suite'].includes(key)) {
        fail(`members[${index}] has unexpected field ${key}`);
      }
    }
    const name = requireString(member.name, `members[${index}].name`);
    if (!/^[A-Za-z0-9@._/-]+$/.test(name)) fail(`members[${index}].name is invalid`);
    const dir = requireSafePath(member.dir, `members[${index}].dir`, { allowAt: true });
    const out = { name, dir };
    if (member.suite !== undefined) {
      const suite = requireString(member.suite, `members[${index}].suite`);
      if (!/^[a-z0-9-]+$/.test(suite)) fail(`members[${index}].suite is invalid`);
      out.suite = suite;
    }
    return out;
  });
}

function validateInputFields(input, allowed) {
  const allowedSet = new Set(['kind', ...allowed]);
  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) fail(`unexpected input field ${key} for ${input.kind}`);
  }
}

function step(command, args, extra = {}) {
  if (typeof command !== 'string' || command === '') fail('step command must be non-empty');
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    fail('step args must be strings');
  }
  return { command, args, ...extra };
}

function fixedNodeEval(source) {
  return ['node', ['-e', source]];
}

function validateShardInput(input, { total, label }) {
  validateInputFields(input, ['shard', 'total']);
  const shard = requirePositiveInt(input.shard, 'shard');
  const actualTotal = requirePositiveInt(input.total, 'total');
  if (actualTotal !== total) fail(`${label} total must be ${total}`);
  if (shard > actualTotal) fail(`${label} shard out of range`);
  return { shard, total: actualTotal };
}

function buildCommands(kind, input) {
  switch (kind) {
    case 'format-check':
      validateInputFields(input, []);
      return { steps: [step('pnpm', ['run', 'format:check'])] };
    case 'repo-guards':
      validateInputFields(input, []);
      return {
        steps: [
          step('bash', ['scripts/sync-plugin-shared.sh', '--check']),
          step('bash', ['scripts/check-plugin-openclaw-pin.sh']),
          step('node', [
            '--test',
            '--test-concurrency=3',
            'scripts/verifier-inventory.test.mjs',
            'scripts/firewall-rule-inventory.test.mjs',
            'scripts/vercel-firewall-rules.test.mjs',
            'scripts/pqc-crypto-guard.test.mjs',
            'scripts/email-literal-guardrail.test.mjs',
            'scripts/spend-writer-audit.test.mjs',
          ]),
        ],
      };
    case 'ci-wiring-shard': {
      const shard = validateShardInput(input, { total: WIRING_SHARD_COUNT, label: 'ci-wiring' });
      return {
        steps: [
          step('node', [
            'scripts/ci-wiring-suites.mjs',
            '--shard',
            `${shard.shard}/${shard.total}`,
          ]),
        ],
      };
    }
    case 'typecheck-group': {
      validateInputFields(input, ['group']);
      const group = requireString(input.group, 'group');
      if (!TYPE_CHECK_GROUPS.has(group)) fail(`unknown typecheck group ${group}`);
      const steps =
        group === 'trpc'
          ? [
              step('pnpm', ['--filter', '@kilocode/trpc', 'build']),
              step('scripts/typecheck-all.sh', ['--group', 'trpc'], {
                env: { KILO_TYPECHECK_TRPC_BUILT: '1' },
              }),
            ]
          : [step('scripts/typecheck-all.sh', ['--group', group])];
      return { steps };
    }
    case 'lint-group': {
      validateInputFields(input, ['group']);
      const group = requireString(input.group, 'group');
      if (!LINT_GROUP_SET.has(group)) fail(`unknown lint group ${group}`);
      return { steps: [step('scripts/lint-all.sh', ['--group', group])] };
    }
    case 'web-test-shard': {
      validateInputFields(input, ['mode', 'shard', 'shardTotal', 'files']);
      const mode = input.mode;
      if (mode === 'full') {
        if (input.files !== undefined) fail('full web-test-shard must not carry files');
        const shard = requirePositiveInt(input.shard, 'shard');
        const total = requirePositiveInt(input.shardTotal, 'shardTotal');
        if (total !== 56 || shard > total) fail('full web-test-shard must use 1..56 shards');
        return {
          steps: [
            step('node', [
              'scripts/ci/run-with-flake-telemetry.mjs',
              '--runner',
              'jest',
              '--root',
              'apps/web',
              '--',
              'pnpm',
              '--filter',
              'web',
              'test',
              `--shard=${shard}/56`,
            ]),
          ],
        };
      }
      if (mode === 'related') {
        if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > 128) {
          fail('related web-test-shard needs 1..128 files');
        }
        const files = input.files.map((file, index) => requireSafePath(file, `files[${index}]`));
        const shard = requirePositiveInt(input.shard ?? 1, 'shard');
        const total = requirePositiveInt(input.shardTotal ?? 1, 'shardTotal');
        if (shard > total) fail('web-test-shard shard out of range');
        const shardArgs = total > 1 ? [`--shard=${shard}/${total}`] : [];
        return {
          steps: [
            step('node', [
              'scripts/ci/run-with-flake-telemetry.mjs',
              '--runner',
              'jest',
              '--root',
              'apps/web',
              '--',
              'pnpm',
              '--filter',
              'web',
              'test',
              ...shardArgs,
              '--findRelatedTests',
              ...files.map(file => resolve(file)),
              '--passWithNoTests',
            ]),
          ],
        };
      }
      fail('web-test-shard mode must be full or related');
      break;
    }
    case 'test-scripts-shard': {
      const shard = validateShardInput(input, { total: 4, label: 'test-scripts' });
      return {
        steps: [
          step('pnpm', ['run', 'test:scripts', '--', `--shard=${shard.shard}/4`], {
            env: { NODE_ENV: 'test' },
          }),
        ],
      };
    }
    case 'test-scripts-db': {
      validateInputFields(input, ['suite']);
      const suite = requireString(input.suite, 'suite');
      if (!DB_SUITES.includes(suite)) fail(`unknown test-scripts-db suite ${suite}`);
      const migrate = step('pnpm', ['drizzle', 'migrate'], { env: { NODE_ENV: 'development' } });
      if (suite === 'container-usage') {
        return {
          steps: [migrate, step('pnpm', ['--filter', 'container-usage-meter', 'test:postgres'])],
        };
      }
      if (suite === 'session-ingest-do') {
        return {
          steps: [
            step('pnpm', ['--filter', 'cloudflare-session-ingest', 'run', 'test:integration']),
          ],
        };
      }
      if (suite === 'session-ingest-pg') {
        return {
          steps: [
            migrate,
            step('pnpm', ['--filter', 'cloudflare-session-ingest', 'test:postgres']),
          ],
        };
      }
      return {
        steps: [migrate, step('pnpm', ['--filter', '@kilocode/worker-utils', 'test:postgres'])],
      };
    }
    case 'uts-postgres': {
      validateInputFields(input, ['suite']);
      const suite = requireString(input.suite, 'suite');
      if (suite === 'migration-gate') {
        return {
          steps: [],
          reason: 'migration gate installs a sudo symlink and requires privileged host paths',
        };
      }
      const identity = /^identity-store-([1-4])$/.exec(suite);
      if (identity) {
        return {
          steps: [
            step('pnpm', [
              '--filter',
              'cloudflare-uts',
              'run',
              'test:postgres',
              `--shard=${identity[1]}/4`,
            ]),
          ],
        };
      }
      if (suite === 'issuance-receipts') {
        return {
          steps: [
            step('node', ['--import', 'tsx', 'scripts/ci-postgres.ts', 'issuance-receipts'], {
              cwd: 'services/uts',
            }),
          ],
        };
      }
      fail(`unknown uts-postgres suite ${suite}`);
      break;
    }
    case 'cloud-agent-row': {
      validateInputFields(input, ['row', 'targetedFiles', 'targetedFromTestOnly']);
      const row = requireString(input.row, 'row');
      if (!isValidCloudAgentRows([row])) fail(`invalid Cloud Agent row ${row}`);
      const targetedFiles = input.targetedFiles ?? [];
      if (!Array.isArray(targetedFiles)) fail('targetedFiles must be an array');
      const files = targetedFiles.map((file, index) => {
        const safe = requireSafePath(file, `targetedFiles[${index}]`);
        if (!CAN_TARGETED_TEST_PATTERNS.some(pattern => pattern.test(safe))) {
          fail(`targetedFiles[${index}] is not a Cloud Agent test file`);
        }
        return safe;
      });
      const targetedFromTestOnly = input.targetedFromTestOnly ?? false;
      requireBoolean(targetedFromTestOnly, 'targetedFromTestOnly');
      const env = { ROW: row };
      if (files.length > 0) env.TARGETED_FILES = JSON.stringify(files);
      if (targetedFromTestOnly) env.TARGETED_FROM_TEST_ONLY = 'true';
      return { steps: [step('bash', ['scripts/ci/run-cloud-agent-parts.sh'], { env })] };
    }
    case 'workspace-packed-bin': {
      validateInputFields(input, ['bin', 'members']);
      if (input.bin !== null && input.bin !== undefined) {
        const bin = requirePositiveInt(input.bin, 'bin');
        if (bin > MAX_BINS) fail(`bin must be <= ${MAX_BINS}`);
      }
      const members = requireMembers(input.members);
      const steps = [];
      for (const member of members) {
        let argv;
        try {
          argv = commandFor(member);
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
        if (!Array.isArray(argv) || argv.length < 2 || argv.some(arg => typeof arg !== 'string')) {
          fail(`workspace ${member.name} produced no argv`);
        }
        steps.push(step(argv[0], argv.slice(1)));
      }
      return { steps };
    }
    case 'mobile-typecheck':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'kilo-app', 'exec', 'expo', 'customize', 'tsconfig.json']),
          step(
            ...fixedNodeEval(
              "const fs=require('node:fs');const t=fs.readFileSync('apps/mobile/.expo/types/router.d.ts','utf8');if(!t.includes('}/login`'))process.exit(1);"
            )
          ),
          step('pnpm', ['--filter', 'kilo-app', 'run', 'typecheck']),
        ],
      };
    case 'mobile-lint':
      validateInputFields(input, []);
      return {
        steps: [
          step('./node_modules/.bin/oxlint', [
            '--config',
            'apps/mobile/.oxlintrc.json',
            'apps/mobile/src',
            'apps/mobile/modules',
          ]),
        ],
      };
    case 'mobile-test-shard': {
      const shard = validateShardInput(input, { total: 16, label: 'mobile-test' });
      const steps = [];
      if (shard.shard === 1) {
        steps.push(step('pnpm', ['--filter', 'kilo-app', 'run', 'assert:all']));
      }
      steps.push(
        step('node', [
          'scripts/ci/run-with-flake-telemetry.mjs',
          '--runner',
          'vitest',
          '--root',
          'apps/mobile',
          '--',
          'pnpm',
          '--filter',
          'kilo-app',
          'run',
          'test:vitest',
          `--shard=${shard.shard}/16`,
        ])
      );
      return { steps };
    }
    case 'mobile-i18n-leftover':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'kilo-app', 'run', 'check:i18n']),
          step('pnpm', ['--filter', 'kilo-app', 'run', 'check:classes']),
          step('node', ['--test', 'tools/nativewind/check-classes.test.mjs']),
          step('node', ['--test', 'tools/i18n/check-catalogs.test.mjs']),
          step('node', ['--test', 'tools/i18n/check-plurals.test.mjs']),
          step('node', ['--test', 'tools/lib/source-files.test.mjs']),
        ],
      };
    case 'mobile-i18n-catalogs':
      validateInputFields(input, []);
      return {
        steps: [
          step('node', ['tools/i18n/check-catalogs.mjs']),
          step('node', ['--test', 'tools/i18n/check-catalogs.test.mjs']),
          step('node', ['--test', 'tools/i18n/check-plurals.test.mjs']),
        ],
      };
    case 'mobile-check-unused':
      validateInputFields(input, []);
      return { steps: [step('pnpm', ['--filter', 'kilo-app', 'run', 'check:unused'])] };
    case 'extension-verify':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'kilo-extension', 'build:firefox']),
          step('pnpm', ['--filter', 'kilo-extension', 'verify']),
        ],
      };
    case 'extension-e2e-shard': {
      validateShardInput(input, { total: 4, label: 'extension-e2e' });
      return { steps: [] };
    }
    case 'catalog-pr': {
      validateInputFields(input, ['catalog', 'tooling']);
      const catalog = requireBoolean(input.catalog, 'catalog');
      const tooling = requireBoolean(input.tooling, 'tooling');
      if (!catalog && !tooling) fail('catalog-pr requires catalog or tooling work');
      const steps = [];
      if (catalog) {
        steps.push(
          step('pnpm', [
            'install',
            '--frozen-lockfile',
            '--filter',
            'web...',
            '--filter',
            'cloud-agent-next',
            '--filter',
            'kilocode-monorepo',
          ])
        );
        steps.push(
          step('node', ['--test', 'scripts/kilo-mcp-catalog.test.mjs'], {
            env: { CATALOG_TOOLING: String(tooling) },
          })
        );
      }
      if (tooling) {
        steps.push(step('python3', ['scripts/catalog-pr-publish_test.py']));
        steps.push(step('node', ['--test', 'scripts/kilo-mcp-catalog-runtime.test.mjs']));
      }
      if (catalog) {
        steps.push(step('cp', ['apps/web/.env.test', 'apps/web/.env']));
        steps.push(
          step('pnpm', [
            '--filter',
            'web',
            'script',
            'src/scripts/mcp-catalog/dump.ts',
            '--',
            '--require-committed-summaries',
          ])
        );
        steps.push(step('pnpm', ['--filter', 'web', 'script', 'src/scripts/mcp-catalog/skill.ts']));
        steps.push(
          step('git', [
            'diff',
            '--exit-code',
            '--',
            'services/kilo-mcp/catalog.json',
            '.kilo/skills/kilo-mcp/SKILL.md',
          ])
        );
      }
      return { steps };
    }
    case 'catalog-main': {
      validateInputFields(input, ['catalog', 'tooling']);
      requireBoolean(input.catalog, 'catalog');
      requireBoolean(input.tooling, 'tooling');
      return { steps: [] };
    }
    case 'browser-acl':
      validateInputFields(input, []);
      return {
        steps: [step('bash', ['services/sts/sql/browser-acl/check-browser-acl.sh'])],
      };
    case 'vercel-firewall-rules':
      validateInputFields(input, []);
      return { steps: [] };
    case 'harness-sdk':
      validateInputFields(input, []);
      return { steps: [step('pnpm', ['--filter', '@kilocode/harness-sdk', 'check:ci'])] };
    case 'mobile-diagram-host':
      validateInputFields(input, []);
      return { steps: [] };
    case 'session-sync-postgres':
      validateInputFields(input, []);
      return {
        steps: [
          step('node', ['scripts/ci/prepare-postgres-test-db.mjs', 'reset', 'postgres']),
          step('pnpm', ['drizzle', 'migrate'], { env: { NODE_ENV: 'development' } }),
          step('node', [
            'scripts/ci/prepare-postgres-test-db.mjs',
            'clone',
            'postgres',
            'manual_request_labels_test',
          ]),
          step('pnpm', ['--filter', 'cloudflare-session-sync', 'test:postgres']),
          step('node', [
            'scripts/ci/prepare-postgres-test-db.mjs',
            'reset',
            'manual_request_labels_test',
          ]),
          step('pnpm', ['drizzle', 'migrate'], { env: { NODE_ENV: 'development' } }),
          step('pnpm', ['--filter', 'auto-routing', 'test:postgres']),
        ],
      };
    case 'mobile-ssh-rust':
      validateInputFields(input, []);
      return {
        steps: [
          step('cargo', ['fmt', '--check']),
          step('cargo', ['clippy', '--all-targets', '--', '-D', 'warnings']),
          step('cargo', ['test']),
        ],
      };
    case 'mobile-ssh-rust-integration':
      validateInputFields(input, []);
      return { steps: [] };
    case 'sts-db-lease-postgres':
      validateInputFields(input, []);
      return { steps: [] };
    case 'webhook-execution-callbacks':
      validateInputFields(input, []);
      return {
        steps: [
          step('./node_modules/.bin/vitest', [
            'run',
            '--config',
            'vitest.workers.config.ts',
            'test/integration/execution-callback-settlement.test.ts',
          ]),
        ],
      };
    case 'web-build':
      validateInputFields(input, []);
      return {
        steps: [
          step(
            'pnpm',
            ['--filter', 'web', 'script', 'src/scripts/check-admin-allowed-networks.ts'],
            {
              env: {
                NODE_ENV: 'production',
                VERCEL: '1',
                VERCEL_ENV: 'production',
                ADMIN_ALLOWED_NETWORKS: '10.0.0.0/8',
              },
            }
          ),
          step(
            ...fixedNodeEval(
              "const fs=require('node:fs');const p='apps/web/public/kilo-anim.mp4';const st=fs.statSync(p);if(st.size<1024){const m=fs.readFileSync(p,'utf8').match(/^version https:\\/\\/git-lfs\\.github\\.com\\/spec\\/v1\\noid sha256:[0-9a-f]{64}\\nsize (\\d+)\\s*$/);if(!m||Number(m[1])<1024)throw new Error(p+' is not a valid Git LFS pointer');}"
            )
          ),
        ],
      };
    case 'dependency-cycle-check':
      validateInputFields(input, []);
      return { steps: [step('node', ['scripts/check-web-dependency-cycles.mjs'])] };
    case 'build-ai-gateway':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'ai-gateway', 'run', 'test:vercel-config']),
          step('pnpm', ['--filter', 'ai-gateway', 'run', 'build']),
        ],
      };
    case 'build-ai-gateway-secure-proxy':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'ai-gateway-secure-proxy', 'run', 'test:next-config']),
          step('pnpm', ['--filter', 'ai-gateway-secure-proxy', 'run', 'build']),
        ],
      };
    case 'drizzle-check':
      validateInputFields(input, []);
      return { steps: [step('pnpm', ['drizzle', 'check'])] };
    default:
      fail(`unknown task kind ${kind}`);
  }
}

export const TASK_INPUT_KINDS = Object.freeze([
  'format-check',
  'repo-guards',
  'ci-wiring-shard',
  'typecheck-group',
  'lint-group',
  'web-test-shard',
  'test-scripts-shard',
  'test-scripts-db',
  'uts-postgres',
  'cloud-agent-row',
  'workspace-packed-bin',
  'mobile-typecheck',
  'mobile-lint',
  'mobile-test-shard',
  'mobile-i18n-leftover',
  'mobile-i18n-catalogs',
  'mobile-check-unused',
  'extension-verify',
  'extension-e2e-shard',
  'catalog-pr',
  'catalog-main',
  'browser-acl',
  'vercel-firewall-rules',
  'harness-sdk',
  'mobile-diagram-host',
  'session-sync-postgres',
  'mobile-ssh-rust',
  'mobile-ssh-rust-integration',
  'sts-db-lease-postgres',
  'webhook-execution-callbacks',
  'web-build',
  'dependency-cycle-check',
  'build-ai-gateway',
  'build-ai-gateway-secure-proxy',
  'drizzle-check',
]);

const TASK_KINDS = new Set(TASK_INPUT_KINDS);

export function resolveTaskCommand(task) {
  requireObject(task, 'task');
  if (task.version !== undefined && task.version !== 1) fail('version must be 1');
  const taskKey = requireString(task.taskKey ?? task.key, 'taskKey');
  const suite = requireString(task.suite, 'suite');
  if (!SUITE_NAMES.has(suite)) fail(`unknown suite ${suite}`);
  const profile = requireString(task.profile, 'profile');
  if (!PROFILES.has(profile)) fail(`unknown profile ${profile}`);
  const input = requireObject(task.input, 'input');
  const kind = requireString(input.kind, 'input.kind');
  if (!TASK_KINDS.has(kind)) fail(`unknown task kind ${kind}`);
  const built = buildCommands(kind, input);
  let unsupportedReason = built.reason ?? KIND_REASONS[kind] ?? null;
  if (!unsupportedReason && (profile === 'isolated' || profile === 'hosted')) {
    unsupportedReason = `profile ${profile} requires a capability unavailable to the native shadow sandbox`;
  }
  const supported = unsupportedReason === null;
  return {
    taskKey,
    suite,
    profile,
    kind,
    supported,
    unsupportedReason,
    steps: built.steps,
  };
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

function stripAnsi(text) {
  return text.replace(ANSI_RE, '');
}

function normalizeAnnotationPath(path, cwd) {
  let candidate = path.trim().replace(/^file:\/\//, '');
  if (candidate.startsWith('./')) candidate = candidate.slice(2);
  if (candidate.startsWith('/')) {
    const root = cwd.endsWith('/') ? cwd : `${cwd}/`;
    if (!candidate.startsWith(root)) return null;
    candidate = candidate.slice(root.length);
  }
  if (!candidate || candidate.includes('\0') || candidate.startsWith('/')) return null;
  const parts = candidate.split('/');
  if (parts.includes('..')) return null;
  if (!/^[A-Za-z0-9._@()[\] /-]+$/.test(candidate)) return null;
  return candidate;
}

export function parseFailureAnnotations(output, cwd = process.cwd()) {
  const annotations = [];
  const seen = new Set();
  const add = (rawPath, line, column, level, message) => {
    if (annotations.length >= MAX_ANNOTATIONS) return;
    const path = normalizeAnnotationPath(rawPath, cwd);
    if (!path) return;
    const lineNumber = Number.isInteger(line) && line > 0 ? line : 1;
    const columnNumber = Number.isInteger(column) && column > 0 ? column : 1;
    const text = stripAnsi(String(message)).trim().slice(0, 512);
    if (!text) return;
    const key = `${path}:${lineNumber}:${columnNumber}:${level}:${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    annotations.push({
      path,
      line: lineNumber,
      column: columnNumber,
      level: level === 'warning' ? 'warning' : 'error',
      message: text,
    });
  };
  for (const raw of stripAnsi(output).split(/\r?\n/)) {
    const line = raw.trimEnd();
    let match = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(.+)$/.exec(line);
    if (match) {
      add(match[1], Number(match[2]), Number(match[3]), match[4], match[5]);
      continue;
    }
    match = /^([A-Za-z0-9_.@()[\]/-]+):(\d+):(\d+):\s*(?:(error|warning):?\s*)?(.+)$/i.exec(line);
    if (match) {
      add(match[1], Number(match[2]), Number(match[3]), match[4] ?? 'error', match[5]);
      continue;
    }
    match = /^\s+at\s+.*\((.+?):(\d+):(\d+)\)\s*$/.exec(line);
    if (match) {
      add(match[1], Number(match[2]), Number(match[3]), 'error', 'test failure');
      continue;
    }
    match = /^\s*FAIL\s+(.+?)\s*$/.exec(line);
    if (match) {
      const path = match[1].split(/\s+/)[0];
      add(path, 1, 1, 'error', 'test suite failed');
      continue;
    }
    match = /^\s*(×|✗|✖)\s+(.+)$/.exec(line);
    if (match) {
      const target = /([A-Za-z0-9_.@()[\]/-]+\.(?:ts|tsx|js|jsx|mjs|cjs)):(\d+):(\d+)/.exec(line);
      if (target) add(target[1], Number(target[2]), Number(target[3]), 'error', match[2]);
    }
  }
  return annotations.slice(0, MAX_ANNOTATIONS);
}

function summarize(status, exitCode, annotations, unsupportedReason, errorMessage) {
  if (status === 'unsupported') return unsupportedReason ?? 'task capability is unsupported';
  if (status === 'success') return 'passed';
  if (status === 'error') return errorMessage ?? 'task execution error';
  const first = annotations[0];
  if (first) return `${first.path}:${first.line}:${first.message}`.slice(0, 512);
  return `task failed with exit code ${exitCode ?? 1}`;
}

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

function boundResult(result) {
  const bounded = {
    ...result,
    annotations: result.annotations.slice(0, MAX_ANNOTATIONS).map(annotation => ({
      ...annotation,
      path: annotation.path.slice(0, 200),
      message: annotation.message.slice(0, 512),
    })),
    summary: result.summary.slice(0, 2048),
    outputTail: truncateUtf8(result.outputTail ?? '', 8192),
  };
  while (Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_RESULT_BYTES) {
    if (bounded.annotations.length > 0) {
      bounded.annotations.pop();
      continue;
    }
    if (bounded.outputTail) {
      bounded.outputTail = truncateUtf8(
        bounded.outputTail,
        Math.max(0, Math.floor(Buffer.byteLength(bounded.outputTail, 'utf8') / 2) - 16)
      );
      continue;
    }
    if (bounded.summary.length > 0) {
      bounded.summary = bounded.summary.slice(0, -1);
      continue;
    }
    delete bounded.outputTail;
    bounded.annotations = [];
    break;
  }
  if (Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_RESULT_BYTES) {
    return {
      version: 1,
      taskKey: result.taskKey,
      status: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      summary: 'result truncated',
      annotations: [],
    };
  }
  return bounded;
}

function validateEnvelope(task) {
  requireObject(task, 'task');
  const allowed = new Set(['version', 'taskKey', 'suite', 'profile', 'input']);
  for (const key of Object.keys(task)) {
    if (!allowed.has(key)) fail(`unexpected task field ${key}`);
  }
  if (task.version !== 1) fail('version must be 1');
  requireString(task.taskKey, 'taskKey');
  requireString(task.suite, 'suite');
  requireString(task.profile, 'profile');
  requireObject(task.input, 'input');
  return task;
}

function runStep(command, args, { cwd, env, streamOut, streamErr }) {
  return new Promise(resolvePromise => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({
        code: 1,
        signal: null,
        error: error instanceof Error ? error.message : String(error),
        output: '',
      });
      return;
    }
    const chunks = [];
    let captured = 0;
    let overflowDropped = '';
    const collect = chunk => {
      const text = chunk.toString('utf8');
      const remaining = MAX_CAPTURE_BYTES - captured;
      if (remaining > 0) {
        const piece = text.slice(0, remaining);
        chunks.push(piece);
        captured += Buffer.byteLength(piece, 'utf8');
      }
      overflowDropped = (overflowDropped + text).slice(-8192);
    };
    child.stdout.on('data', chunk => {
      collect(chunk);
      if (streamOut) streamOut.write(chunk);
    });
    child.stderr.on('data', chunk => {
      collect(chunk);
      if (streamErr) streamErr.write(chunk);
    });
    child.on('error', error => {
      resolvePromise({
        code: 1,
        signal: null,
        error: error.message,
        output: chunks.join(''),
      });
    });
    child.on('close', (code, signal) => {
      resolvePromise({
        code: code ?? 1,
        signal,
        error: null,
        output: `${chunks.join('')}${overflowDropped ? `\n${overflowDropped}` : ''}`,
      });
    });
  });
}

export async function executeTask(rawTask, { cwd = process.cwd(), stream = true } = {}) {
  const task = validateEnvelope(rawTask);
  const started = Date.now();
  let resolved;
  try {
    resolved = resolveTaskCommand(task);
  } catch (error) {
    return boundResult({
      version: 1,
      taskKey: task.taskKey,
      status: 'error',
      exitCode: 1,
      durationMs: Date.now() - started,
      summary: error instanceof Error ? error.message : String(error),
      annotations: [],
      outputTail: '',
    });
  }
  if (!resolved.supported) {
    return boundResult({
      version: 1,
      taskKey: task.taskKey,
      status: 'unsupported',
      exitCode: null,
      durationMs: Date.now() - started,
      summary: resolved.unsupportedReason ?? 'unsupported task capability',
      annotations: [],
      outputTail: '',
    });
  }
  let combined = '';
  let status = 'success';
  let exitCode = 0;
  let errorMessage = null;
  for (const current of resolved.steps) {
    const stepCwd = current.cwd ? resolve(cwd, current.cwd) : cwd;
    const outcome = await runStep(current.command, current.args, {
      cwd: stepCwd,
      env: current.env ?? {},
      streamOut: stream ? process.stdout : null,
      streamErr: stream ? process.stderr : null,
    });
    combined += outcome.output;
    if (combined.length > MAX_CAPTURE_BYTES) combined = combined.slice(-MAX_CAPTURE_BYTES);
    if (outcome.error || outcome.code !== 0) {
      status = outcome.error ? 'error' : 'failure';
      exitCode = outcome.code ?? 1;
      errorMessage = outcome.error;
      break;
    }
  }
  const annotations = status === 'success' ? [] : parseFailureAnnotations(combined, cwd);
  return boundResult({
    version: 1,
    taskKey: resolved.taskKey,
    status,
    exitCode: status === 'success' ? 0 : exitCode,
    durationMs: Date.now() - started,
    summary: summarize(status, exitCode, annotations, null, errorMessage),
    annotations,
    outputTail: combined.slice(-8192),
  });
}

function parseArgs(argv) {
  let resultOut = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--result-out') {
      if (index + 1 >= argv.length) fail('missing value for --result-out');
      resultOut = argv[++index];
    } else if (arg.startsWith('--result-out=')) {
      resultOut = arg.slice('--result-out='.length);
    } else {
      fail(`unknown argument ${arg}`);
    }
  }
  if (resultOut === '') fail('--result-out must not be empty');
  return { resultOut };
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
    const { resultOut } = parseArgs(process.argv.slice(2));
    const task = readStdinJson();
    const result = await executeTask(task, { stream: resultOut !== null });
    const serialized = `${JSON.stringify(result, null, 2)}\n`;
    if (resultOut) writeFileSync(resultOut, serialized);
    else process.stdout.write(serialized);
    process.exitCode = result.status === 'success' ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
