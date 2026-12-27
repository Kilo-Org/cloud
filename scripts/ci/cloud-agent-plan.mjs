#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const SHA_RE = /^[0-9a-f]{40}$/;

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

function cloudAgentFiles(affected) {
  return Array.isArray(affected?.test_only_files)
    ? affected.test_only_files.filter(file => isCloudAgentOwnPath(file))
    : [];
}

function targetedUnitFiles(affected) {
  return cloudAgentFiles(affected).filter(file => CAN_UNIT_TEST_RE.test(file));
}

// What today's dependency selection asked for: the whole matrix for a full or
// service-level dependency change, the unit shards for an unattributed config
// reader, and the attributed unit files for a data-only reader.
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

// A watermark that cannot be resolved or is ambiguous must widen to the full
// matrix, never shrink to no pending dependency tests.
export function selectCloudAgentBase({
  watermarkFound = true,
  watermarkSha = '',
  previousPushSha = '',
  headSha = '',
} = {}) {
  // The previous push is only the latest push's `before`; using it would drop
  // a failed dependency commit that the watermark range still has to cover.
  void previousPushSha;
  if (!watermarkFound || !SHA_RE.test(watermarkSha)) return '';
  if (headSha && watermarkSha === headSha) return headSha;
  return watermarkSha;
}

function fullPlan() {
  return {
    parts: [...CLOUD_AGENT_FULL_PARTS],
    targetedFiles: [],
    targetedFromTestOnly: false,
  };
}

function emptyPlan() {
  return { parts: [], targetedFiles: [], targetedFromTestOnly: false };
}

export function planCloudAgentParts({
  eventName = '',
  baseValid = true,
  mainReused = false,
  watermarkFound = true,
  own = false,
  changed = false,
  targetedParts = [],
  targetedFiles = [],
  affected = {},
} = {}) {
  void mainReused;
  if (!baseValid) return fullPlan();

  if (eventName === 'push') {
    if (!watermarkFound) return fullPlan();
    if (own) return fullPlan();
    const parts = selectCloudAgentDependencyParts({ affected, changed });
    if (!isValidCloudAgentParts(parts)) return fullPlan();
    const targetedFromTestOnly = parts.length === 1 && parts[0] === 'unit-targeted';
    return {
      parts,
      targetedFiles: targetedFromTestOnly ? targetedUnitFiles(affected) : [],
      targetedFromTestOnly,
    };
  }

  if (eventName === 'pull_request' || eventName === 'merge_group') {
    if (!own) return emptyPlan();
    if (targetedParts.length > 0) {
      if (!isValidCloudAgentParts(targetedParts)) return fullPlan();
      return {
        parts: [...targetedParts],
        targetedFiles: Array.isArray(targetedFiles) ? [...targetedFiles] : [],
        targetedFromTestOnly: false,
      };
    }
    return fullPlan();
  }

  return fullPlan();
}

function readStdinJson() {
  const raw = readFileSync(0, 'utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return { full: true };
  }
}

function parseArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

if (import.meta.main) {
  if (process.argv.includes('--base')) {
    process.stdout.write(
      `${selectCloudAgentBase({
        watermarkFound: process.env.CLOUD_AGENT_WATERMARK_FOUND === 'true',
        watermarkSha: process.env.CLOUD_AGENT_WATERMARK_SHA ?? '',
        previousPushSha: process.env.CLOUD_AGENT_PREVIOUS_PUSH_SHA ?? '',
        headSha: process.env.CLOUD_AGENT_HEAD_SHA ?? '',
      })}\n`
    );
  } else {
    const eventName = process.env.GITHUB_EVENT_NAME ?? '';
    const plan = planCloudAgentParts({
      eventName,
      mainReused: process.env.MAIN_REUSED === 'true' || process.env.SKIP_HEAVY === 'true',
      watermarkFound: (process.env.CLOUD_AGENT_WATERMARK_FOUND ?? 'true') === 'true',
      own: process.env.CLOUD_AGENT_OWN === 'true',
      changed: process.env.CLOUD_AGENT_NEXT_CHANGED === 'true',
      targetedParts: parseArray(process.env.CLOUD_AGENT_TARGETED_PARTS),
      targetedFiles: parseArray(process.env.CLOUD_AGENT_TARGETED_FILES),
      affected: readStdinJson(),
    });
    const valid = isValidCloudAgentParts(plan.parts);
    const parts = valid ? plan.parts : [...CLOUD_AGENT_FULL_PARTS];
    const targetedFiles = valid ? plan.targetedFiles : [];
    const targetedFromTestOnly = valid ? plan.targetedFromTestOnly : false;
    process.stdout.write(
      [
        `parts=${JSON.stringify(parts)}`,
        `targeted_files=${JSON.stringify(targetedFiles)}`,
        `targeted_from_test_only=${targetedFromTestOnly}`,
        '',
      ].join('\n')
    );
  }
}
