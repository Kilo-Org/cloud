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

export function validateManifest(manifest, source = 'manifest') {
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !manifest.projects ||
    typeof manifest.projects !== 'object'
  ) {
    throw new Error(`${source}: missing top-level 'projects' object`);
  }
  const projectEntries = Object.entries(manifest.projects);
  if (projectEntries.length === 0) {
    throw new Error(`${source}: 'projects' must not be empty`);
  }
  for (const [projectName, project] of projectEntries) {
    if (!project || !Array.isArray(project.rules) || project.rules.length === 0) {
      throw new Error(`${source}: project '${projectName}' must declare a non-empty rules array`);
    }
    const seen = new Set();
    for (const rule of project.rules) {
      if (!rule || typeof rule !== 'object') {
        throw new Error(`${source}: project '${projectName}' contains an invalid rule entry`);
      }
      if (typeof rule.id !== 'string' || rule.id.trim() === '') {
        throw new Error(`${source}: project '${projectName}' rule is missing non-empty 'id'`);
      }
      if (seen.has(rule.id)) {
        throw new Error(`${source}: project '${projectName}' has duplicate rule id '${rule.id}'`);
      }
      seen.add(rule.id);
      if (typeof rule.name !== 'string' || rule.name.trim() === '' || rule.name.startsWith('-')) {
        throw new Error(
          `${source}: ${projectName}/${rule.id} 'name' must be a non-empty string not starting with '-'`
        );
      }
      if (rule.action !== 'rate_limit') {
        throw new Error(`${source}: ${projectName}/${rule.id} action must be 'rate_limit'`);
      }
      if (rule.algo !== 'fixed_window') {
        throw new Error(`${source}: ${projectName}/${rule.id} algo must be 'fixed_window'`);
      }
      if (
        !Array.isArray(rule.keys) ||
        rule.keys.length === 0 ||
        !rule.keys.every(k => typeof k === 'string' && k.length > 0) ||
        new Set(rule.keys).size !== rule.keys.length ||
        !rule.keys.includes('header:x-vercel-rate-limit-key')
      ) {
        throw new Error(
          `${source}: ${projectName}/${rule.id} keys must be a unique non-empty string array including 'header:x-vercel-rate-limit-key'`
        );
      }
      if (
        rule.exemptKeyPrefixes !== undefined &&
        (!Array.isArray(rule.exemptKeyPrefixes) ||
          !rule.exemptKeyPrefixes.every(p => typeof p === 'string' && p.length > 0))
      ) {
        throw new Error(
          `${source}: ${projectName}/${rule.id} exemptKeyPrefixes must be an array of non-empty strings`
        );
      }
      if (!Number.isInteger(rule.limit) || rule.limit <= 0) {
        throw new Error(`${source}: ${projectName}/${rule.id} limit must be a positive integer`);
      }
      if (!Number.isInteger(rule.window) || rule.window <= 0) {
        throw new Error(`${source}: ${projectName}/${rule.id} window must be a positive integer`);
      }
      if (!Number.isInteger(rule.minLimit) || rule.minLimit <= 0 || rule.minLimit > rule.limit) {
        throw new Error(`${source}: ${projectName}/${rule.id} minLimit must be in (0, limit]`);
      }
      if (!Number.isInteger(rule.maxWindow) || rule.maxWindow < rule.window) {
        throw new Error(`${source}: ${projectName}/${rule.id} maxWindow must be >= window`);
      }
    }
  }
  return manifest;
}

export function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const raw = readFileSync(manifestPath, 'utf8');
  return validateManifest(JSON.parse(raw), manifestPath);
}

/**
 * Matches a base rule covering `apiId`: at least one condition group must carry
 * a positive (`neg !== true`) `rate_limit_api_id == apiId` condition, and any
 * sibling conditions in that group must be negated exemptions (`neg === true`)
 * rather than positive narrowers (such as a bot-only prefix override).
 */
function groupsMatchingApiId(liveRule, apiId) {
  const groups = Array.isArray(liveRule?.conditionGroup) ? liveRule.conditionGroup : [];
  return groups.filter(group => {
    const conditions = Array.isArray(group?.conditions) ? group.conditions : [];
    return conditions.some(
      c =>
        c?.type === 'rate_limit_api_id' && c?.op === 'eq' && c?.value === apiId && c?.neg !== true
    );
  });
}

function hasBaseShapedGroup(liveRule, apiId) {
  return groupsMatchingApiId(liveRule, apiId).some(group => {
    const conditions = Array.isArray(group?.conditions) ? group.conditions : [];
    return conditions.every(
      c =>
        (c?.type === 'rate_limit_api_id' &&
          c?.op === 'eq' &&
          c?.value === apiId &&
          c?.neg !== true) ||
        c?.neg === true
    );
  });
}

function ruleMatchesBaseApiId(liveRule, apiId, exemptKeyPrefixes = []) {
  const allowedExemptions = new Set(exemptKeyPrefixes);
  const apiIdGroups = groupsMatchingApiId(liveRule, apiId);
  if (apiIdGroups.length === 0) return false;
  // Every OR group matching this apiId must enforce the exact declared exemptions
  // so an alternate OR group cannot silently cap exempt callers.
  return apiIdGroups.every(group => {
    const conditions = Array.isArray(group?.conditions) ? group.conditions : [];
    const seenExemptions = new Set();
    const allValid = conditions.every(c => {
      if (
        c?.type === 'rate_limit_api_id' &&
        c?.op === 'eq' &&
        c?.value === apiId &&
        c?.neg !== true
      ) {
        return true;
      }
      if (
        c?.neg === true &&
        c?.type === 'header' &&
        c?.key === 'x-vercel-rate-limit-key' &&
        c?.op === 'pre' &&
        allowedExemptions.has(c?.value)
      ) {
        seenExemptions.add(c.value);
        return true;
      }
      return false;
    });
    return allValid && seenExemptions.size === allowedExemptions.size;
  });
}

function sameKeySet(liveKeys, expectedKeys) {
  if (!Array.isArray(liveKeys) || liveKeys.length !== expectedKeys.length) return false;
  const liveSet = new Set(liveKeys);
  return liveSet.size === expectedKeys.length && expectedKeys.every(k => liveSet.has(k));
}

/**
 * Evaluates live Vercel Firewall active config against one project's manifest rules.
 * Pure function so every failure mode can be unit-tested without network calls.
 */
export function evaluateProjectFirewallRules(manifestRules, activeConfig, { strict = false } = {}) {
  const errors = [];
  const warnings = [];

  if (!Array.isArray(manifestRules) || manifestRules.length === 0) {
    return { ok: false, errors: ['Manifest rules array must be non-empty'], warnings };
  }
  if (!activeConfig || typeof activeConfig !== 'object') {
    return {
      ok: false,
      errors: ['Active firewall config payload is missing or invalid'],
      warnings,
    };
  }
  if (activeConfig.firewallEnabled !== true) {
    errors.push(
      `Vercel Firewall is not enabled (firewallEnabled=${String(activeConfig.firewallEnabled)})`
    );
  }

  const liveRules = Array.isArray(activeConfig.rules) ? activeConfig.rules : [];

  for (const expected of manifestRules) {
    const matching = liveRules.filter(r =>
      ruleMatchesBaseApiId(r, expected.id, expected.exemptKeyPrefixes)
    );
    if (matching.length === 0) {
      errors.push(`Missing active base firewall rule for rate_limit_api_id '${expected.id}'`);
      continue;
    }

    const activeMatching = matching.filter(r => r.active === true && r.valid === true);
    if (activeMatching.length === 0) {
      errors.push(
        `Firewall rule '${expected.id}' exists but is inactive or invalid (active !== true or valid === false)`
      );
      continue;
    }

    const ruleFailures = [];
    let anySatisfies = false;

    for (const live of activeMatching) {
      const reasons = [];
      const mitigate = live?.action?.mitigate;
      const rl = mitigate?.rateLimit;

      if (mitigate?.action !== expected.action) {
        reasons.push(`mitigate.action=${String(mitigate?.action)} (expected ${expected.action})`);
      }
      if (!rl || typeof rl !== 'object') {
        reasons.push('missing rateLimit block');
      } else {
        if (rl.action !== expected.action) {
          reasons.push(`rateLimit.action=${String(rl.action)} (expected ${expected.action})`);
        }
        if (rl.algo !== expected.algo) {
          reasons.push(`algo=${String(rl.algo)} (expected ${expected.algo})`);
        }
        const liveKeys = Array.isArray(rl.keys) ? rl.keys : [];
        if (!sameKeySet(liveKeys, expected.keys)) {
          reasons.push(`keys=[${liveKeys.join(',')}] (expected [${expected.keys.join(',')}])`);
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
    expected =>
      !liveRules.some(
        live =>
          live.active === true &&
          live.valid === true &&
          hasBaseShapedGroup(live, expected.id)
      )
  );

  if (missing.length === 0) {
    const check = evaluateProjectFirewallRules(projectEntry.rules, activeConfig);
    if (!check.ok) {
      for (const error of check.errors) {
        console.error(`[firewall-sync] DRIFT (${project}): ${error}`);
      }
      return 1;
    }
    console.log(
      `[firewall-sync] ${project}: all ${projectEntry.rules.length} active base rules match contract.`
    );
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
      { stdio: 'inherit' }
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
      const keyFlags = rule.keys.flatMap(k => ['--rate-limit-keys', k]);
      const exemptionFlags = (rule.exemptKeyPrefixes ?? []).flatMap(prefix => [
        '--condition',
        JSON.stringify({
          type: 'header',
          key: 'x-vercel-rate-limit-key',
          op: 'pre',
          value: prefix,
          neg: true,
        }),
      ]);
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
          ...exemptionFlags,
          '--action',
          rule.action,
          '--rate-limit-requests',
          String(rule.limit),
          '--rate-limit-window',
          String(rule.window),
          ...keyFlags,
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
