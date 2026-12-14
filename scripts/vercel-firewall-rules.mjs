#!/usr/bin/env node
// Verifies (and optionally stages missing) Vercel Firewall SDK rate-limit rules
// declared in `packages/web-shared/src/lib/vercel-firewall-rules.json`.
//
// Usage:
//   node scripts/vercel-firewall-rules.mjs check --project kilocode-app --project-id prj_... [--manifest path] [--strict]
//   node scripts/vercel-firewall-rules.mjs sync --project kilocode-app [--scope kilocode] [--apply]

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_MANIFEST_PATH = resolve(
  REPO_ROOT,
  'packages/web-shared/src/lib/vercel-firewall-rules.json'
);

export function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const raw = readFileSync(manifestPath, 'utf8');
  return JSON.parse(raw);
}

function ruleMatchesApiId(liveRule, apiId) {
  const groups = Array.isArray(liveRule?.conditionGroup) ? liveRule.conditionGroup : [];
  return groups.some(group => {
    const conditions = Array.isArray(group?.conditions) ? group.conditions : [];
    return conditions.some(
      c => c?.type === 'rate_limit_api_id' && c?.op === 'eq' && c?.value === apiId
    );
  });
}

/**
 * Evaluates live Vercel Firewall active config against one project's manifest rules.
 * Pure function so every failure mode can be unit-tested without network calls.
 */
export function evaluateProjectFirewallRules(manifestRules, activeConfig, { strict = false } = {}) {
  const errors = [];
  const warnings = [];

  if (!activeConfig || typeof activeConfig !== 'object') {
    return {
      ok: false,
      errors: ['Active firewall config payload is missing or invalid'],
      warnings,
    };
  }
  if (activeConfig.firewallEnabled === false) {
    errors.push('Vercel Firewall is disabled (firewallEnabled === false)');
  }

  const liveRules = Array.isArray(activeConfig.rules) ? activeConfig.rules : [];

  for (const expected of manifestRules) {
    const matching = liveRules.filter(r => ruleMatchesApiId(r, expected.id));
    if (matching.length === 0) {
      errors.push(`Missing active firewall rule for rate_limit_api_id '${expected.id}'`);
      continue;
    }

    const activeMatching = matching.filter(r => r.active === true);
    if (activeMatching.length === 0) {
      errors.push(`Firewall rule '${expected.id}' exists but is inactive (active !== true)`);
      continue;
    }

    // A project can have multiple rules for one apiId (e.g., an exempt-prefix override).
    // At least one active rule must satisfy the base contract.
    const ruleFailures = [];
    let anySatisfies = false;

    for (const live of activeMatching) {
      const reasons = [];
      const mitigate = live?.action?.mitigate;
      const rl = mitigate?.rateLimit;

      if (mitigate?.action !== expected.action) {
        reasons.push(`action=${String(mitigate?.action)} (expected ${expected.action})`);
      }
      if (!rl || typeof rl !== 'object') {
        reasons.push('missing rateLimit block');
      } else {
        if (rl.algo !== expected.algo) {
          reasons.push(`algo=${String(rl.algo)} (expected ${expected.algo})`);
        }
        const liveKeys = Array.isArray(rl.keys) ? rl.keys : [];
        for (const reqKey of expected.keys) {
          if (!liveKeys.includes(reqKey)) {
            reasons.push(`keys=[${liveKeys.join(',')}] missing '${reqKey}'`);
          }
        }
        if (typeof rl.limit !== 'number' || rl.limit < expected.minLimit) {
          reasons.push(`limit=${String(rl.limit)} < minLimit ${expected.minLimit}`);
        }
        if (typeof rl.window !== 'number' || rl.window > expected.maxWindow) {
          reasons.push(`window=${String(rl.window)} > maxWindow ${expected.maxWindow}`);
        }
      }

      if (reasons.length === 0) {
        anySatisfies = true;
        if (rl.limit !== expected.limit || rl.window !== expected.window) {
          const msg = `Rule '${expected.id}' (${live.id ?? live.name}) threshold drift: live=${rl.limit}/${rl.window}s, manifest=${expected.limit}/${expected.window}s`;
          if (strict) errors.push(msg);
          else warnings.push(msg);
        }
        break;
      } else {
        ruleFailures.push(`${live.id ?? live.name ?? 'rule'}: ${reasons.join('; ')}`);
      }
    }

    if (!anySatisfies) {
      errors.push(
        `Firewall rule '${expected.id}' does not satisfy contract (${ruleFailures.join(' | ')})`
      );
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

async function fetchActiveFirewallConfig({ projectId, orgId, token }) {
  const params = new URLSearchParams({ projectId });
  if (orgId) params.set('teamId', orgId);
  const url = `https://api.vercel.com/v1/security/firewall/config/active?${params.toString()}`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(
      `Vercel Firewall API returned HTTP ${response.status} for project ${projectId}`
    );
  }
  return response.json();
}

function parseArgs(argv) {
  const [command, ...rest] = argv.slice(2);
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--strict' || arg === '--apply') {
      flags[arg.slice(2)] = true;
    } else if (arg.startsWith('--') && i + 1 < rest.length) {
      flags[arg.slice(2)] = rest[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { command, flags };
}

async function runCheck(flags) {
  const project = flags.project;
  const projectId = flags['project-id'];
  const manifestPath = flags.manifest ? resolve(flags.manifest) : DEFAULT_MANIFEST_PATH;
  const strict = Boolean(flags.strict);
  const token = process.env.VERCEL_TOKEN;
  const orgId = process.env.VERCEL_ORG_ID;

  if (!project || !projectId) {
    throw new Error('check requires --project <name> and --project-id <id>');
  }
  if (!token) {
    throw new Error('VERCEL_TOKEN is required');
  }

  const manifest = loadManifest(manifestPath);
  const projectEntry = manifest.projects?.[project];
  if (!projectEntry) {
    throw new Error(`Project '${project}' not found in ${manifestPath}`);
  }

  const activeConfig = await fetchActiveFirewallConfig({ projectId, orgId, token });
  const result = evaluateProjectFirewallRules(projectEntry.rules, activeConfig, { strict });

  for (const warning of result.warnings) {
    console.warn(`[firewall-check] WARN (${project}): ${warning}`);
  }
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`[firewall-check] FAIL (${project}): ${error}`);
    }
    return 1;
  }

  console.log(
    `[firewall-check] OK (${project}): all ${projectEntry.rules.length} manifest rules are active and valid.`
  );
  return 0;
}

function runSync(flags) {
  const project = flags.project;
  const scope = flags.scope ?? 'kilocode';
  const apply = Boolean(flags.apply);
  const manifestPath = flags.manifest ? resolve(flags.manifest) : DEFAULT_MANIFEST_PATH;

  if (!project) {
    throw new Error('sync requires --project <name>');
  }

  const manifest = loadManifest(manifestPath);
  const projectEntry = manifest.projects?.[project];
  if (!projectEntry) {
    throw new Error(`Project '${project}' not found in ${manifestPath}`);
  }

  const projectJson = execFileSync(
    'vercel',
    ['api', `/v9/projects/${project}`, '--scope', scope, '--raw'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  );
  const projectId = JSON.parse(projectJson).id;
  const activeJson = execFileSync(
    'vercel',
    [
      'api',
      `/v1/security/firewall/config/active?projectId=${projectId}`,
      '--scope',
      scope,
      '--raw',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  );
  const activeConfig = JSON.parse(activeJson);
  const liveRules = Array.isArray(activeConfig.rules) ? activeConfig.rules : [];

  const missing = projectEntry.rules.filter(
    expected => !liveRules.some(live => live.active === true && ruleMatchesApiId(live, expected.id))
  );

  if (missing.length === 0) {
    console.log(`[firewall-sync] ${project}: no missing active rules.`);
    return 0;
  }

  console.log(
    `[firewall-sync] ${project}: ${missing.length} missing rule(s): ${missing.map(r => r.id).join(', ')}`
  );
  if (!apply) {
    console.log('[firewall-sync] Dry run. Re-run with --apply to stage missing rules.');
    return 0;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'vfw-sync-'));
  try {
    execFileSync(
      'vercel',
      ['link', '--yes', '--project', project, '--scope', scope, '--cwd', workDir],
      {
        stdio: 'inherit',
      }
    );
    const diffOut = execFileSync('vercel', ['firewall', 'diff', '--json', '--cwd', workDir], {
      encoding: 'utf8',
    });
    const jsonStart = diffOut.indexOf('{');
    const diff = JSON.parse(jsonStart >= 0 ? diffOut.slice(jsonStart) : diffOut);
    if (Array.isArray(diff.changes) && diff.changes.length > 0) {
      throw new Error(
        `Refusing to stage: ${project} already has ${diff.changes.length} unpublished firewall draft change(s).`
      );
    }

    for (const rule of missing) {
      execFileSync(
        'vercel',
        [
          'firewall',
          'rules',
          'add',
          rule.name,
          '--cwd',
          workDir,
          '--yes',
          '--condition',
          JSON.stringify({ type: 'rate_limit_api_id', op: 'eq', value: rule.id }),
          '--action',
          rule.action,
          '--rate-limit-requests',
          String(rule.limit),
          '--rate-limit-window',
          String(rule.window),
          '--rate-limit-keys',
          rule.keys.join(','),
          '--rate-limit-algo',
          rule.algo,
          '--rate-limit-action',
          rule.action,
        ],
        { stdio: 'inherit' }
      );
    }

    console.log(
      `[firewall-sync] Staged ${missing.length} rule(s) on ${project}. Review and run 'vercel firewall publish' to activate.`
    );
    return 0;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const { command, flags } = parseArgs(process.argv);
  if (command === 'check') return runCheck(flags);
  if (command === 'sync') return runSync(flags);
  throw new Error('Usage: vercel-firewall-rules.mjs <check|sync> [options]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(`[firewall-rules] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
