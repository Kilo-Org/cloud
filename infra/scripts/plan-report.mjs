#!/usr/bin/env node
/** Runs OpenTofu with private temporary output and prints a sanitized plan/apply report. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  areKnownActions,
  checkPlanNoDestroy,
  collectHclKeys,
  sanitizeAddress,
} from './check-plan-no-destroy.mjs';

const CATEGORIES = ['import', 'create', 'update', 'delete', 'replace', 'forget', 'move'];
// Exit code 2 means "the plan has changes" and nothing else, so failures must never use it.
const USAGE_EXIT = 64;
// Only `tofu plan` and `tofu apply` call the provider APIs, so no other command receives a token.
const PROVIDER_TOKENS = [
  'AXIOM_API_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'GITHUB_TOKEN',
  'INFISICAL_TOKEN',
  'STRIPE_API_KEY',
  'SUPABASE_ACCESS_TOKEN',
  'VERCEL_API_TOKEN',
];
const PROVIDER_COMMANDS = ['plan', 'apply'];
// Provider text can imitate any shape, so a permission also needs a known Google Cloud service.
const PERMISSION =
  '((?:artifactregistry|bigquery|cloudkms|cloudscheduler|compute|iam|logging|monitoring|pubsub|resourcemanager|run|secretmanager|serviceusage|storage)\\.[A-Za-z]+\\.[A-Za-z]+)';
const PERMISSION_PATTERNS = [
  new RegExp(`Permission '${PERMISSION}' denied`),
  new RegExp(`Permission ${PERMISSION}(?![\\w.-])`),
  new RegExp(`does not have ${PERMISSION} access\\b`),
];
const USAGE =
  'Usage: plan-report.mjs plan --root <dir> [--plan-dir <dir>] | apply --root <dir> --plan-dir <dir>\n';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    if (!rest[i].startsWith('--') || rest[i + 1] === undefined || rest[i + 1].startsWith('--')) {
      throw new Error(`Invalid argument: ${rest[i]}`);
    }
    options[rest[i].slice(2)] = rest[++i];
  }
  return { command, options };
}

function privateDir(prefix, base = process.env.RUNNER_TEMP || tmpdir()) {
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(join(base, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function runTofu(root, args, logDir, name, stdoutPath = join(logDir, `${name}.stdout`)) {
  const stderrPath = join(logDir, `${name}.stderr`);
  const outFd = fs.openSync(stdoutPath, 'w', 0o600);
  const errFd = fs.openSync(stderrPath, 'w', 0o600);
  let result;
  try {
    const env = { ...process.env };
    delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const [command, ...rest] = args;
    if (!PROVIDER_COMMANDS.includes(command)) for (const name of PROVIDER_TOKENS) delete env[name];
    // Colored output prefixes every line, which would hide the failing address from the report.
    result = spawnSync(process.env.TOFU_BIN || 'tofu', [command, '-no-color', ...rest], {
      cwd: root,
      env,
      stdio: ['ignore', outFd, errFd],
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  let code =
    typeof result.status === 'number' ? result.status : result.error?.code === 'ENOENT' ? 127 : 1;
  if (code === 2 && args[0] !== 'plan') code = 1;
  return { code, stdoutPath, stderrPath };
}

function readLog(path) {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** Provider text can imitate an address, so every name in it must be declared in the root's code. */
function isDeclared(address, keys) {
  return address
    .replace(/\[.*$/, '')
    .split('.')
    .every(part => part === 'module' || part === 'data' || keys.has(part));
}

/**
 * The Vercel provider prints a denied request as `forbidden - <message>` without the HTTP status,
 * and prints the status only when the response has no error code.
 */
const VERCEL_FAILURE =
  /\b(?:(?:unexpected error|unable to get [a-z ]{1,40}|error getting [a-z-]{1,40}): forbidden - |error performing API request: ([45]\d\d) |error unmarshaling response for status code ([45]\d\d): )/;

/** The Vercel provider refuses to import a feature that the API response does not show as enabled. */
const VERCEL_DISABLED = {
  'Cannot import disabled Web Analytics': 'vercel_project_web_analytics',
  'Cannot import disabled Project Speed Insights': 'vercel_project_speed_insights',
};

/** Prints no text of an unknown title. The hash confirms a guess, such as a fixed title in the provider source. */
function unknownFailure(stage, title) {
  if (!title) return `${stage}_failed`;
  return `${stage}_failed title=${createHash('sha256').update(title).digest('hex').slice(0, 12)}`;
}

/** A failed Vercel import has no address, so name the resource type and the ID from the root's code. */
function vercelFailure(output, text, keys) {
  const failure = VERCEL_FAILURE.exec(text);
  if (!failure) return null;
  const status = Number(failure[1] ?? failure[2] ?? 403);
  const provider = /^[ \t]*on \S+ line \d+, in provider "(\w+)":$/m.exec(output)?.[1];
  if (provider && keys.has(provider)) return { status, address: `provider.${provider}` };
  const title = /^Error: Error (?:importing|reading) ([A-Za-z ]+)$/m.exec(output)?.[1] ?? '';
  const name = title
    .replace(/ configuration$/, '')
    .toLowerCase()
    .replaceAll(' ', '_');
  const type = [`vercel_${name}`, `vercel_${name}_config`].find(value => keys.has(value));
  const id = text
    .slice(0, failure.index)
    .split(/[ ,]+/)
    .find(word => /^(?:(?:prj|store)_\w+|[\w-]+(?:\.[\w-]+)+)$/.test(word) && keys.has(word));
  return { status, address: type ? (id ? `${type} (${id})` : type) : null };
}

function classifyFailure(stage, output, keys) {
  const title = /^Error: (.+)$/m.exec(output)?.[1].trim();
  const disabled = VERCEL_DISABLED[title];
  if (disabled && keys.has(disabled)) return { address: disabled, error: 'not_enabled' };
  const block = /^[ \t]*on \S+ line \d+, in (resource|data) "(\w+)" "([\w-]+)":$/m.exec(output);
  const blockAddress = block && `${block[1] === 'data' ? 'data.' : ''}${block[2]}.${block[3]}`;
  const line = /^[ \t]*with (.+),$/m.exec(output)?.[1] ?? null;
  // OpenTofu wraps long messages, so a status or permission can span two lines.
  const text = output.replace(/\s+/g, ' ');
  const candidate =
    line && /^(module\.\w+\.)*(data\.)?\w+\.[\w-]+(\[[^\]]*\])?$/.test(line) ? line : null;
  const vercel = vercelFailure(output, text, keys);
  const address =
    [candidate, blockAddress].find(value => value && isDeclared(value, keys)) ?? vercel?.address;
  const statusMatch =
    /\bError ([45]\d\d)\b/.exec(text) ??
    /\bHTTP ([45]\d\d)\b/.exec(text) ??
    /\bstatus code: ([45]\d\d)\b/.exec(text) ??
    /: ([45]\d\d) (?:Forbidden|Unauthorized|Not Found|Too Many Requests)\b/.exec(text);
  // The response body follows the Vercel status and can contain another number.
  const status = vercel?.status ?? (statusMatch ? Number(statusMatch[1]) : null);
  const permission = PERMISSION_PATTERNS.map(pattern => pattern.exec(text)?.[1]).find(Boolean);
  let error = status
    ? `http_${status}`
    : permission
      ? `permission=${permission}`
      : unknownFailure(stage, title);
  if (status === 403 && permission) error = `http_403 permission=${permission}`;
  return { address: address ? sanitizeAddress(address, keys) : null, error };
}

function printFailure({ root, stage, failures }) {
  const lines = failures.map(({ address, error }) =>
    address ? `resource: ${address}\nerror: ${error}\n` : `error: ${error}\n`
  );
  process.stdout.write(`root: ${root}\nstate: unchecked\nstage: ${stage}\n`);
  process.stdout.write([...new Set(lines)].join(''));
}

function failureFrom(root, stage, result) {
  // Errors go to stderr. Warnings go to stdout and can name a different, healthy resource.
  const text = readLog(result.stderrPath);
  const keys = collectHclKeys(root);
  // Classify each error alone, so a status is never paired with another error's resource.
  const blocks = text.split(/^(?=Error: )/m).filter(block => block.startsWith('Error: '));
  const failures = (blocks.length ? blocks : [text]).map(block =>
    classifyFailure(stage, block, keys)
  );
  printFailure({ root, stage, failures });
}

function formatLine(line) {
  const attrs = line.attributes.length ? ` [${line.attributes.join(', ')}]` : '';
  return `${line.address}: ${line.actions.join(',')}${attrs}\n`;
}

function printReport({ root, state, counts, lines, notInPlan }) {
  const countLine = CATEGORIES.map(category => `${category}=${counts[category] ?? 0}`).join(' ');
  process.stdout.write(`root: ${root}\nstate: ${state}\ncounts: ${countLine}\n`);
  for (const line of lines) process.stdout.write(formatLine(line));
  process.stdout.write(`not in plan: ${notInPlan.length}\n`);
  for (const line of notInPlan) process.stdout.write(formatLine(line));
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// infra/README.md promises that the Vercel access settings are never reported; infra/vercel/*.tf
// lists these in ignore_changes, which hides the planned change but not the refresh drift.
export const UNREPORTED_ATTRIBUTES = new Set([
  'default_deployment_protection',
  'options_allowlist',
  'passport',
  'password_protection',
  'skew_protection',
  'trusted_ips',
  'trusted_sources',
  'vercel_authentication',
]);

/** Known objects and lists appear in `after_unknown` as containers, so only a `true` leaf counts. */
function hasUnknown(value) {
  return value === true || (Boolean(value) && Object.values(value).some(hasUnknown));
}

function changedAttributeNames(change) {
  const before = isObject(change.before) ? change.before : {};
  const after = isObject(change.after) ? change.after : {};
  const bu = isObject(change.before_unknown) ? change.before_unknown : {};
  const au = isObject(change.after_unknown) ? change.after_unknown : {};
  const names = new Set([
    ...Object.keys(before),
    ...Object.keys(after),
    ...Object.keys(bu),
    ...Object.keys(au),
  ]);
  return [...names]
    .filter(
      name =>
        JSON.stringify(before[name]) !== JSON.stringify(after[name]) ||
        hasUnknown(bu[name]) !== hasUnknown(au[name])
    )
    .sort();
}

const WHOLE_RESOURCE_ACTIONS = new Set(['create', 'delete', 'replace', 'forget']);

function summarizePlan(plan, keys) {
  if (!isObject(plan) || plan.errored === true) throw new Error('malformed plan');
  const guard = checkPlanNoDestroy(plan);
  if (!guard.ok && typeof guard.error === 'string' && guard.error.startsWith('Invalid plan JSON')) {
    throw new Error('malformed plan');
  }
  const counts = Object.fromEntries(CATEGORIES.map(category => [category, 0]));
  const lines = [];
  const planned = new Map();
  for (const resource of plan.resource_changes ?? []) {
    const change = resource?.change;
    const labels = [];
    if (change.importing || resource.importing) {
      counts.import += 1;
      labels.push('import');
    }
    if (typeof resource.previous_address === 'string' && resource.previous_address) {
      counts.move += 1;
      labels.push('move');
    }
    if (change.actions.includes('delete') && change.actions.includes('create')) {
      counts.replace += 1;
      labels.push('replace');
    } else {
      for (const action of change.actions) {
        if (action === 'no-op' || action === 'read') continue;
        if (Object.hasOwn(counts, action)) counts[action] += 1;
        if (!labels.includes(action)) labels.push(String(action));
      }
    }
    if (labels.length === 0) continue;
    const attributes = labels.includes('update') ? changedAttributeNames(change) : [];
    planned.set(resource.address, { labels, attributes });
    lines.push({ address: sanitizeAddress(resource.address, keys), actions: labels, attributes });
  }
  if (plan.resource_drift != null) {
    if (!Array.isArray(plan.resource_drift)) throw new Error('malformed plan');
    for (const resource of plan.resource_drift) {
      if (
        !isObject(resource) ||
        typeof resource.address !== 'string' ||
        !isObject(resource.change) ||
        !areKnownActions(resource.change.actions)
      ) {
        throw new Error('malformed plan');
      }
    }
  }
  const notInPlan = [];
  for (const resource of plan.resource_drift ?? []) {
    const plannedChange = planned.get(resource.address);
    if (plannedChange?.labels.some(label => WHOLE_RESOURCE_ACTIONS.has(label))) continue;
    const { change } = resource;
    const labels =
      change.actions.includes('delete') && change.actions.includes('create')
        ? ['replace']
        : change.actions.filter(action => action !== 'no-op' && action !== 'read');
    if (!labels.some(label => label === 'update' || label === 'delete' || label === 'replace'))
      continue;
    const attributes = changedAttributeNames(change).filter(
      name => !UNREPORTED_ATTRIBUTES.has(name) && !plannedChange?.attributes.includes(name)
    );
    if (attributes.length === 0) continue;
    notInPlan.push({
      address: sanitizeAddress(resource.address, keys),
      actions: labels,
      attributes,
    });
  }
  if (plan.output_changes != null && !isObject(plan.output_changes))
    throw new Error('malformed plan');
  for (const [name, change] of Object.entries(plan.output_changes ?? {}).sort()) {
    if (!/^[\w-]+$/.test(name) || !areKnownActions(change?.actions)) {
      throw new Error('malformed plan');
    }
    const pair = change.actions.includes('delete') && change.actions.includes('create');
    const labels = pair ? ['replace'] : change.actions.filter(a => a !== 'no-op' && a !== 'read');
    if (labels.length === 0) continue;
    for (const action of labels) if (Object.hasOwn(counts, action)) counts[action] += 1;
    lines.push({ address: `output.${name}`, actions: labels, attributes: [] });
  }
  return { counts, lines, notInPlan };
}

function rejectTfLog(root) {
  if (Object.keys(process.env).some(name => name.startsWith('TF_LOG'))) {
    printFailure({ root, stage: 'config', failures: [{ error: 'config_failed' }] });
    return true;
  }
  return false;
}

function requireRoot(root) {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error('Missing root');
}

function parsePlan(path) {
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

function planCommand({ root, 'plan-dir': planDirArg }) {
  if (!root) throw new Error('plan requires --root');
  requireRoot(root);
  if (rejectTfLog(root)) return 1;
  const planDir = planDirArg ? resolve(planDirArg) : privateDir('infra-plan-');
  if (planDirArg) {
    fs.mkdirSync(planDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(planDir, 0o700);
  }
  // Logs live in the plan directory, so the workflow cleanup removes them even after a hard kill.
  const logDir = privateDir('logs-', planDir);
  const planFile = join(planDir, 'tfplan');
  const planJson = join(planDir, 'tfplan.json');
  try {
    fs.closeSync(fs.openSync(planFile, 'w', 0o600));
    fs.closeSync(fs.openSync(planJson, 'w', 0o600));
    const init = runTofu(root, ['init', '-input=false', '-lockfile=readonly'], logDir, 'init');
    if (init.code !== 0) return (failureFrom(root, 'init', init), init.code);
    const plan = runTofu(
      root,
      ['plan', '-input=false', '-detailed-exitcode', `-out=${planFile}`],
      logDir,
      'plan'
    );
    if (plan.code !== 0 && plan.code !== 2) return (failureFrom(root, 'plan', plan), plan.code);
    if (process.env.ACTION === 'settings') {
      const digest = createHash('sha256').update(fs.readFileSync(planFile)).digest('hex');
      fs.writeFileSync(join(planDir, 'sha256'), digest, { mode: 0o600 });
    }
    const show = runTofu(root, ['show', '-json', planFile], logDir, 'show', planJson);
    if (show.code !== 0) return (failureFrom(root, 'show', show), show.code);
    let summary;
    try {
      summary = summarizePlan(parsePlan(planJson), collectHclKeys(root));
    } catch {
      printFailure({ root, stage: 'parse', failures: [{ error: 'malformed_plan' }] });
      return 1;
    }
    const changed = summary.lines.length > 0 || Object.values(summary.counts).some(Boolean);
    if (plan.code === 0 && !changed) {
      printReport({ root, state: 'clean', ...summary });
      return 0;
    }
    if (plan.code === 2 && changed) {
      printReport({ root, state: 'drift', ...summary });
      return 2;
    }
    printFailure({ root, stage: 'plan', failures: [{ error: 'plan_exit_mismatch' }] });
    return 1;
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
    if (!planDirArg) fs.rmSync(planDir, { recursive: true, force: true });
  }
}

function applyCommand({ root, 'plan-dir': planDirArg }) {
  if (!root) throw new Error('apply requires --root');
  if (!planDirArg) throw new Error('apply requires --plan-dir');
  requireRoot(root);
  if (rejectTfLog(root)) return 1;
  const planDir = resolve(planDirArg);
  const planFile = join(planDir, 'tfplan');
  let summary;
  try {
    summary = summarizePlan(parsePlan(join(planDir, 'tfplan.json')), collectHclKeys(root));
  } catch {
    printFailure({ root, stage: 'parse', failures: [{ error: 'malformed_plan' }] });
    return 1;
  }
  if (!fs.existsSync(planFile) || !fs.statSync(planFile).isFile()) {
    printFailure({ root, stage: 'apply', failures: [{ error: 'apply_failed' }] });
    return 1;
  }
  const logDir = privateDir('logs-', planDir);
  try {
    const result = runTofu(
      root,
      ['apply', '-input=false', '-auto-approve', planFile],
      logDir,
      'apply'
    );
    if (result.code !== 0) return (failureFrom(root, 'apply', result), result.code);
    printReport({ root, state: 'applied', ...summary });
    return 0;
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
}

function main() {
  try {
    const { command, options } = parseArgs(process.argv.slice(2));
    if (command === 'plan') process.exitCode = planCommand(options);
    else if (command === 'apply') process.exitCode = applyCommand(options);
    else (process.stderr.write(USAGE), (process.exitCode = USAGE_EXIT));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    process.exitCode = USAGE_EXIT;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
