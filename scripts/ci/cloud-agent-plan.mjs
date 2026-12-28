#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isMainModule } from '../validate.mjs';

export const CLOUD_AGENT_OWN_PREFIX = 'services/cloud-agent-next/';

export const CAN_UNIT_TEST_RE =
  /^services\/cloud-agent-next\/(?:src|scripts|test\/unit)\/.+\.test\.ts$/;
export const CAN_WORKERS_TEST_RE =
  /^services\/cloud-agent-next\/test\/integration\/[^/]+\.test\.ts$/;
export const CAN_WRAPPER_TEST_RE = /^services\/cloud-agent-next\/wrapper\/src\/.+\.test\.ts$/;
export const CAN_POSTGRES_TEST_RE = /^services\/cloud-agent-next\/test\/postgres\/.+\.test\.ts$/;
export const CAN_TARGETED_TEST_PATTERNS = [
  CAN_UNIT_TEST_RE,
  CAN_WORKERS_TEST_RE,
  CAN_WRAPPER_TEST_RE,
  CAN_POSTGRES_TEST_RE,
];

export const CLOUD_AGENT_UNIT_PARTS = Object.freeze(
  Array.from({ length: 8 }, (_, index) => `unit-${index + 1}`)
);
export const CLOUD_AGENT_FULL_PARTS = Object.freeze([
  ...CLOUD_AGENT_UNIT_PARTS,
  ...Array.from({ length: 48 }, (_, index) => `workers-${index + 1}`),
  'wrapper-process',
  ...Array.from({ length: 8 }, (_, index) => `wrapper-other-${index + 1}`),
  'other',
  ...Array.from({ length: 3 }, (_, index) => `other-pg-${index + 1}`),
]);
export const CLOUD_AGENT_TARGETED_PARTS = Object.freeze([
  'unit-targeted',
  'workers-targeted',
  'wrapper-targeted',
]);

const ALL_CLOUD_AGENT_PARTS = new Set([...CLOUD_AGENT_FULL_PARTS, ...CLOUD_AGENT_TARGETED_PARTS]);
const PAIRED_FAMILIES = new Map([
  ['unit', CLOUD_AGENT_UNIT_PARTS.length],
  ['workers', 48],
  ['wrapper-other', 8],
]);
const CANONICAL_CLOUD_AGENT_PARTS = [...CLOUD_AGENT_FULL_PARTS, ...CLOUD_AGENT_TARGETED_PARTS];

export function isCloudAgentOwnPath(file) {
  return typeof file === 'string' && file.startsWith(CLOUD_AGENT_OWN_PREFIX);
}

export function isValidCloudAgentParts(parts) {
  return (
    Array.isArray(parts) &&
    new Set(parts).size === parts.length &&
    parts.every(part => typeof part === 'string' && ALL_CLOUD_AGENT_PARTS.has(part))
  );
}

function isPairRow(row) {
  const members = typeof row === 'string' ? row.split('+') : [];
  if (members.length !== 2 || !isValidCloudAgentParts(members)) return false;
  const first = /^(unit|workers|wrapper-other)-(\d+)$/.exec(members[0]);
  const second = /^(unit|workers|wrapper-other)-(\d+)$/.exec(members[1]);
  if (!first || !second || first[1] !== second[1]) return false;
  const family = first[1];
  const number = Number(first[2]);
  return (
    row === `${members[0]}+${members[1]}` &&
    number % 2 === 1 &&
    number < PAIRED_FAMILIES.get(family) &&
    Number(second[2]) === number + 1
  );
}

export function isValidCloudAgentRows(rows) {
  if (!Array.isArray(rows)) return false;
  if (rows.length === 0) return true;
  if (!rows.every(row => typeof row === 'string')) return false;
  if (new Set(rows).size !== rows.length) return false;
  const covered = new Set();
  for (const row of rows) {
    const members = row.split('+');
    if (members.length > 2) return false;
    if (members.length === 2) {
      if (!isPairRow(row)) return false;
    } else if (!isValidCloudAgentParts(members)) {
      return false;
    }
    for (const member of members) {
      if (covered.has(member)) return false;
      covered.add(member);
    }
  }
  return true;
}

// Keep the selected logical parts as the source of truth and pack compatible
// rows only for execution: adjacent numeric shards inside one family share one
// physical job. A selected part without its partner stays alone, so packing
// never widens a partial selection.
export function packCloudAgentParts(parts) {
  if (!isValidCloudAgentParts(parts)) return [];
  const selected = new Set(parts);
  const consumed = new Set();
  const rows = [];
  for (const part of CANONICAL_CLOUD_AGENT_PARTS) {
    if (!selected.has(part) || consumed.has(part)) continue;
    const match = /^(unit|workers|wrapper-other)-(\d+)$/.exec(part);
    if (match) {
      const number = Number(match[2]);
      const partner = `${match[1]}-${number + 1}`;
      if (
        number % 2 === 1 &&
        number < PAIRED_FAMILIES.get(match[1]) &&
        selected.has(partner) &&
        !consumed.has(partner)
      ) {
        rows.push(`${part}+${partner}`);
        consumed.add(part);
        consumed.add(partner);
        continue;
      }
    }
    rows.push(part);
    consumed.add(part);
  }
  return rows;
}

export function cloudAgentLogicalPartsOfRows(rows) {
  if (!isValidCloudAgentRows(rows)) return [];
  return rows.flatMap(row => row.split('+'));
}

export const CLOUD_AGENT_FULL_ROWS = Object.freeze(packCloudAgentParts(CLOUD_AGENT_FULL_PARTS));

function cloudAgentFiles(affected) {
  return Array.isArray(affected?.test_only_files)
    ? affected.test_only_files.filter(file => isCloudAgentOwnPath(file))
    : [];
}

function targetedUnitFiles(affected) {
  return cloudAgentFiles(affected).filter(file => CAN_UNIT_TEST_RE.test(file));
}

// What today's selection asks for on merge_group and push: the whole matrix
// for a full or service-level dependency change, the unit shards for an
// unattributed config reader, and the attributed unit files for a data-only
// reader.
export function selectCloudAgentDependencyParts({ affected = {}, changed = false } = {}) {
  if (changed === true || affected?.full === true) return [...CLOUD_AGENT_FULL_PARTS];
  const deployDirs = Array.isArray(affected?.deploy_dirs) ? affected.deploy_dirs : [];
  if (deployDirs.includes('services/cloud-agent-next')) return [...CLOUD_AGENT_FULL_PARTS];
  const files = cloudAgentFiles(affected);
  if (files.some(file => !CAN_UNIT_TEST_RE.test(file))) return [...CLOUD_AGENT_FULL_PARTS];
  const configTestDirs = Array.isArray(affected?.config_test_dirs) ? affected.config_test_dirs : [];
  if (configTestDirs.includes('services/cloud-agent-next')) {
    return [...CLOUD_AGENT_UNIT_PARTS];
  }
  if (files.length > 0) return ['unit-targeted'];
  return [];
}

function fullPlan() {
  return {
    parts: [...CLOUD_AGENT_FULL_PARTS],
    rows: [...CLOUD_AGENT_FULL_ROWS],
    targetedFiles: [],
    targetedFromTestOnly: false,
  };
}

function emptyPlan() {
  return { parts: [], rows: [], targetedFiles: [], targetedFromTestOnly: false };
}

function targetedPlan(targetedParts, targetedFiles) {
  if (!isValidCloudAgentParts(targetedParts)) return fullPlan();
  const parts = [...targetedParts];
  return {
    parts,
    rows: packCloudAgentParts(parts),
    targetedFiles: Array.isArray(targetedFiles) ? [...targetedFiles] : [],
    targetedFromTestOnly: false,
  };
}

export const CLOUD_AGENT_FULL_LABEL = 'ci:full';

export function planCloudAgentParts({
  eventName = '',
  baseValid = true,
  own = false,
  changed = false,
  targetedParts = [],
  targetedFiles = [],
  affected = {},
  labels = [],
  full = false,
} = {}) {
  if (full) return fullPlan();
  if (!baseValid) return fullPlan();

  if (eventName === 'pull_request') {
    if (Array.isArray(labels) && labels.includes(CLOUD_AGENT_FULL_LABEL)) return fullPlan();
    if (!own) return emptyPlan();
    if (targetedParts.length > 0) return targetedPlan(targetedParts, targetedFiles);
    return fullPlan();
  }

  if (targetedParts.length > 0) return targetedPlan(targetedParts, targetedFiles);
  const parts = selectCloudAgentDependencyParts({ affected, changed });
  if (!isValidCloudAgentParts(parts)) return fullPlan();
  const targetedFromTestOnly = parts.length === 1 && parts[0] === 'unit-targeted';
  return {
    parts,
    rows: packCloudAgentParts(parts),
    targetedFiles: targetedFromTestOnly ? targetedUnitFiles(affected) : [],
    targetedFromTestOnly,
  };
}

function readStdinJson() {
  const raw = readFileSync(0, 'utf8').trim();
  if (!raw) throw new Error('affected JSON on stdin must not be empty');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`affected JSON on stdin is invalid: ${detail}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('affected JSON on stdin must be an object');
  }
  return parsed;
}

function parseArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseLabels(value) {
  if (value === undefined || value.trim() === '') return [];
  return parseArray(value).filter(label => typeof label === 'string');
}

const SUPPORTED_EVENTS = new Set(['pull_request', 'merge_group', 'push']);

function requireLiteralBoolean(name, value) {
  if (value !== 'true' && value !== 'false') {
    throw new Error(
      `${name} must be "true" or "false"; got ${
        value === undefined ? 'absent' : JSON.stringify(value)
      }`
    );
  }
  return value === 'true';
}

if (isMainModule(import.meta.url, process.argv[1]) && process.argv[2] === '--validate-row') {
  const row = process.argv[3] ?? '';
  if (isValidCloudAgentRows([row])) {
    process.stdout.write(`valid=${row}\n`);
  } else {
    process.stderr.write(`Invalid Cloud Agent row: ${JSON.stringify(row)}\n`);
    process.exitCode = 1;
  }
} else if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const full = process.argv.includes('--full');
    const own = requireLiteralBoolean('CLOUD_AGENT_OWN', process.env.CLOUD_AGENT_OWN);
    const changed = requireLiteralBoolean(
      'CLOUD_AGENT_NEXT_CHANGED',
      process.env.CLOUD_AGENT_NEXT_CHANGED
    );
    const eventName = process.env.GITHUB_EVENT_NAME;
    if (
      typeof eventName !== 'string' ||
      (!SUPPORTED_EVENTS.has(eventName) && !(full && eventName === 'schedule'))
    ) {
      throw new Error(
        `GITHUB_EVENT_NAME must be one of "pull_request", "merge_group", or "push"; got ${
          eventName === undefined ? 'absent' : JSON.stringify(eventName)
        }`
      );
    }
    const plan = planCloudAgentParts({
      eventName,
      own,
      changed,
      full,
      targetedParts: parseArray(process.env.CLOUD_AGENT_TARGETED_PARTS),
      targetedFiles: parseArray(process.env.CLOUD_AGENT_TARGETED_FILES),
      affected: readStdinJson(),
      labels: parseLabels(process.env.CLOUD_AGENT_LABELS),
    });
    const valid = isValidCloudAgentParts(plan.parts) && isValidCloudAgentRows(plan.rows);
    const parts = valid ? plan.parts : [...CLOUD_AGENT_FULL_PARTS];
    const rows = valid ? plan.rows : [...CLOUD_AGENT_FULL_ROWS];
    const targetedFiles = valid ? plan.targetedFiles : [];
    const targetedFromTestOnly = valid ? plan.targetedFromTestOnly : false;
    process.stdout.write(
      [
        `parts=${JSON.stringify(parts)}`,
        `rows=${JSON.stringify(rows)}`,
        `targeted_files=${JSON.stringify(targetedFiles)}`,
        `targeted_from_test_only=${targetedFromTestOnly}`,
        '',
      ].join('\n')
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
