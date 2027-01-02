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
  ...Array.from({ length: 112 }, (_, index) => `workers-${index + 1}`),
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

// Weight in seconds per logical part for row packing. Unit, wrapper, and
// other-* entries come from median row-runner timings across six successful
// full-plan merge-group runs (2026-12-28); wrapper-other-7 is recalibrated to
// its solo shard cost (turn.test.ts dominates it), so it never packs beside
// wrapper-other-8; `other` was remeasured at 21s after its six checks run in
// parallel (2027-01-01); workers-1..112 entries are recalibrated from measured
// standalone suite durations under the 112-shard weighted LPT workers sequencer
// (2027-01-02). A part with no entry packs at default.
export const CLOUD_AGENT_PART_SECONDS = Object.freeze({
  'unit-1': 26,
  'unit-2': 23,
  'unit-3': 26,
  'unit-4': 27,
  'unit-5': 24,
  'unit-6': 29,
  'unit-7': 27,
  'unit-8': 26,
  'workers-1': 29,
  'workers-2': 29,
  'workers-3': 29,
  'workers-4': 27,
  'workers-5': 27,
  'workers-6': 27,
  'workers-7': 27,
  'workers-8': 27,
  'workers-9': 27,
  'workers-10': 26,
  'workers-11': 26,
  'workers-12': 24,
  'workers-13': 24,
  'workers-14': 23,
  'workers-15': 23,
  'workers-16': 22,
  'workers-17': 22,
  'workers-18': 22,
  'workers-19': 21,
  'workers-20': 21,
  'workers-21': 20,
  'workers-22': 20,
  'workers-23': 20,
  'workers-24': 20,
  'workers-25': 19,
  'workers-26': 19,
  'workers-27': 19,
  'workers-28': 19,
  'workers-29': 19,
  'workers-30': 19,
  'workers-31': 18,
  'workers-32': 18,
  'workers-33': 18,
  'workers-34': 18,
  'workers-35': 18,
  'workers-36': 18,
  'workers-37': 17,
  'workers-38': 17,
  'workers-39': 17,
  'workers-40': 17,
  'workers-41': 17,
  'workers-42': 16,
  'workers-43': 16,
  'workers-44': 16,
  'workers-45': 16,
  'workers-46': 15,
  'workers-47': 15,
  'workers-48': 15,
  'workers-49': 15,
  'workers-50': 14,
  'workers-51': 13,
  'workers-52': 12,
  'workers-53': 12,
  'workers-54': 12,
  'workers-55': 11,
  'workers-56': 10,
  'workers-57': 10,
  'workers-58': 9,
  'workers-59': 8,
  'workers-60': 8,
  'workers-61': 8,
  'workers-62': 8,
  'workers-63': 7,
  'workers-64': 7,
  'workers-65': 7,
  'workers-66': 7,
  'workers-67': 7,
  'workers-68': 7,
  'workers-69': 6,
  'workers-70': 6,
  'workers-71': 5,
  'workers-72': 5,
  'workers-73': 5,
  'workers-74': 5,
  'workers-75': 5,
  'workers-76': 5,
  'workers-77': 5,
  'workers-78': 5,
  'workers-79': 5,
  'workers-80': 5,
  'workers-81': 4,
  'workers-82': 4,
  'workers-83': 4,
  'workers-84': 4,
  'workers-85': 3,
  'workers-86': 3,
  'workers-87': 3,
  'workers-88': 3,
  'workers-89': 3,
  'workers-90': 2,
  'workers-91': 2,
  'workers-92': 2,
  'workers-93': 2,
  'workers-94': 2,
  'workers-95': 2,
  'workers-96': 2,
  'workers-97': 2,
  'workers-98': 1,
  'workers-99': 1,
  'workers-100': 1,
  'workers-101': 1,
  'workers-102': 1,
  'workers-103': 1,
  'workers-104': 1,
  'workers-105': 1,
  'workers-106': 1,
  'workers-107': 1,
  'workers-108': 1,
  'workers-109': 1,
  'workers-110': 1,
  'workers-111': 1,
  'workers-112': 1,
  'wrapper-process': 5,
  'wrapper-other-1': 27,
  'wrapper-other-2': 42,
  'wrapper-other-3': 17,
  'wrapper-other-4': 31,
  'wrapper-other-5': 31,
  'wrapper-other-6': 7,
  'wrapper-other-7': 30,
  'wrapper-other-8': 23,
  other: 21,
  'other-pg-1': 31,
  'other-pg-2': 40,
  'other-pg-3': 34,
});
export const CLOUD_AGENT_DEFAULT_PART_SECONDS = 45;
export const CLOUD_AGENT_ROW_CAP_SECONDS = 75;
// Wrapper-other parts are light enough to pack under a higher target
// without approaching the 66s workers-47 critical path. At 35s the 42s
// wrapper-other-2 runs solo while the lighter shards still pack cleanly.
export const CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS = 35;

// Planner pairing target in measured seconds. At the 75s row cap a paired
// row ran a 68-75s step plus ~20s of setup, so one physical job took 86-89s.
// At 22s no two measured worker or unit shards pair (the lightest sums
// exceed it), so each part runs in its own parallel job bounded by its own
// seconds; a single part over the target still runs alone, and
// wrapper-other uses its own higher target.
// Native planning can pass CLOUD_AGENT_LANES=true to pair worker shards into
// two concurrent lanes; the GHA workflow leaves it unset, so its rows run
// sequentially.
export const CLOUD_AGENT_PACK_TARGET_SECONDS = 22;

export function cloudAgentPartSeconds(part) {
  return CLOUD_AGENT_PART_SECONDS[part] ?? CLOUD_AGENT_DEFAULT_PART_SECONDS;
}

export function cloudAgentRowSeconds(row) {
  if (!isValidCloudAgentRows([row])) return Number.POSITIVE_INFINITY;
  // A laned row's wall time is its longest lane, not the sum of its parts.
  return Math.max(
    ...row
      .split('|')
      .map(lane => lane.split('+').reduce((total, part) => total + cloudAgentPartSeconds(part), 0))
  );
}

const ALL_CLOUD_AGENT_PARTS = new Set([...CLOUD_AGENT_FULL_PARTS, ...CLOUD_AGENT_TARGETED_PARTS]);
const CANONICAL_CLOUD_AGENT_PARTS = [...CLOUD_AGENT_FULL_PARTS, ...CLOUD_AGENT_TARGETED_PARTS];
const CANONICAL_PART_INDEX = new Map(
  CANONICAL_CLOUD_AGENT_PARTS.map((part, index) => [part, index])
);
const PACKABLE_PART_RE = /^(unit|workers|wrapper-other)-\d+$/;

function packableFamily(part) {
  const match = PACKABLE_PART_RE.exec(part);
  return match ? match[1] : null;
}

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

function isValidCloudAgentLane(members) {
  const indices = members.map(part => CANONICAL_PART_INDEX.get(part));
  if (indices.some((index, position) => position > 0 && index <= indices[position - 1])) {
    return false;
  }
  if (members.length === 1) return true;
  const family = packableFamily(members[0]);
  if (family === null || members.some(part => packableFamily(part) !== family)) return false;
  const seconds = members.reduce((total, part) => total + cloudAgentPartSeconds(part), 0);
  return seconds <= CLOUD_AGENT_ROW_CAP_SECONDS;
}

function isValidCloudAgentRow(row) {
  if (typeof row !== 'string' || row === '') return false;
  const lanes = row.split('|');
  if (lanes.length > 2 || lanes.some(lane => lane === '')) return false;
  // Only worker rows may carry lanes, and every part must be a worker shard.
  if (
    lanes.length === 2 &&
    lanes.some(lane => lane.split('+').some(part => packableFamily(part) !== 'workers'))
  )
    return false;
  const members = lanes.flatMap(lane => lane.split('+'));
  if (!isValidCloudAgentParts(members)) return false;
  return lanes.every(lane => isValidCloudAgentLane(lane.split('+')));
}

export function isValidCloudAgentRows(rows) {
  if (!Array.isArray(rows)) return false;
  if (rows.length === 0) return true;
  if (!rows.every(row => typeof row === 'string')) return false;
  if (new Set(rows).size !== rows.length) return false;
  const covered = new Set();
  for (const row of rows) {
    if (!isValidCloudAgentRow(row)) return false;
    for (const member of row.split(/[+|]/)) {
      if (covered.has(member)) return false;
      covered.add(member);
    }
  }
  return true;
}

// Worker rows only: two execution lanes in one physical job. Each lane is
// capped like a sequential row, so a laned row's wall time is its longest
// lane. Longest first into the fullest lane that stays under the cap; a
// single part over the cap gets a lane alone.
function packWorkerLanes(members) {
  const longestFirst = [...members].sort(
    (a, b) =>
      cloudAgentPartSeconds(b) - cloudAgentPartSeconds(a) ||
      CANONICAL_PART_INDEX.get(a) - CANONICAL_PART_INDEX.get(b)
  );
  const bins = [];
  for (const part of longestFirst) {
    const seconds = cloudAgentPartSeconds(part);
    let fullest = null;
    for (const bin of bins) {
      for (let lane = 0; lane < 2; lane++) {
        if (bin.totals[lane] > 0 && bin.totals[lane] + seconds > CLOUD_AGENT_PACK_TARGET_SECONDS)
          continue;
        if (fullest === null || bin.totals[lane] > fullest.total)
          fullest = { bin, lane, total: bin.totals[lane] };
      }
    }
    if (fullest === null) {
      bins.push({ lanes: [[part], []], totals: [seconds, 0] });
    } else {
      fullest.bin.lanes[fullest.lane].push(part);
      fullest.bin.totals[fullest.lane] += seconds;
    }
  }
  return bins.map(bin =>
    bin.lanes
      .filter(lane => lane.length > 0)
      .map(lane =>
        lane.sort((a, b) => CANONICAL_PART_INDEX.get(a) - CANONICAL_PART_INDEX.get(b)).join('+')
      )
      .join('|')
  );
}

// Keep the selected logical parts as the source of truth and pack them only
// for execution. Numeric shards of one family share the runner's per-row
// setup and services, so packing stays inside a family. Longest first, each
// part joins the fullest row that stays at or under the planner's pairing
// target, which keeps the longest row near the target with as few rows as
// the target allows. A single part over the target runs alone. Packing
// covers exactly the selected parts, so it never widens a partial selection.
export function packCloudAgentParts(parts, { lanes = false } = {}) {
  if (!isValidCloudAgentParts(parts)) return [];
  const selected = new Set(parts);
  const rowsOut = [];
  const pushRow = (firstPart, row) =>
    rowsOut.push({ sortKey: CANONICAL_PART_INDEX.get(firstPart), row });
  for (const family of ['unit', 'workers', 'wrapper-other']) {
    const members = CANONICAL_CLOUD_AGENT_PARTS.filter(
      part => selected.has(part) && packableFamily(part) === family
    );
    const packTarget =
      family === 'wrapper-other'
        ? CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS
        : CLOUD_AGENT_PACK_TARGET_SECONDS;
    if (lanes && family === 'workers') {
      for (const row of packWorkerLanes(members))
        pushRow(
          row
            .split(/[+|]/)
            .reduce((a, b) => (CANONICAL_PART_INDEX.get(a) <= CANONICAL_PART_INDEX.get(b) ? a : b)),
          row
        );
      continue;
    }
    const longestFirst = [...members].sort(
      (a, b) =>
        cloudAgentPartSeconds(b) - cloudAgentPartSeconds(a) ||
        CANONICAL_PART_INDEX.get(a) - CANONICAL_PART_INDEX.get(b)
    );
    const bins = [];
    for (const part of longestFirst) {
      const seconds = cloudAgentPartSeconds(part);
      let fullest = null;
      for (const bin of bins) {
        if (bin.total + seconds > packTarget) continue;
        if (fullest === null || bin.total > fullest.total) fullest = bin;
      }
      if (fullest === null) {
        bins.push({ parts: [part], total: seconds });
      } else {
        fullest.parts.push(part);
        fullest.total += seconds;
      }
    }
    for (const bin of bins) {
      bin.parts.sort((a, b) => CANONICAL_PART_INDEX.get(a) - CANONICAL_PART_INDEX.get(b));
      pushRow(bin.parts[0], bin.parts.join('+'));
    }
  }
  for (const part of CANONICAL_CLOUD_AGENT_PARTS) {
    if (selected.has(part) && packableFamily(part) === null) pushRow(part, part);
  }
  rowsOut.sort((a, b) => a.sortKey - b.sortKey);
  return rowsOut.map(entry => entry.row);
}

export function cloudAgentLogicalPartsOfRows(rows) {
  if (!isValidCloudAgentRows(rows)) return [];
  return rows.flatMap(row => row.split(/[+|]/));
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

function fullPlan(laned = false) {
  return {
    parts: [...CLOUD_AGENT_FULL_PARTS],
    rows: laned
      ? packCloudAgentParts(CLOUD_AGENT_FULL_PARTS, { lanes: true })
      : [...CLOUD_AGENT_FULL_ROWS],
    targetedFiles: [],
    targetedFromTestOnly: false,
  };
}

function emptyPlan() {
  return { parts: [], rows: [], targetedFiles: [], targetedFromTestOnly: false };
}

function targetedPlan(targetedParts, targetedFiles, laned = false) {
  if (!isValidCloudAgentParts(targetedParts)) return fullPlan(laned);
  const parts = [...targetedParts];
  return {
    parts,
    rows: packCloudAgentParts(parts, { lanes: laned }),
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
  laned = false,
} = {}) {
  if (full) return fullPlan(false);
  // Lanes only ever apply to selected warm pull-request and merge-group
  // jobs: push and full mode keep the sequential rows the verdict names.
  const applyLanes = laned && (eventName === 'pull_request' || eventName === 'merge_group');
  if (!baseValid) return fullPlan(applyLanes);

  if (eventName === 'pull_request') {
    if (Array.isArray(labels) && labels.includes(CLOUD_AGENT_FULL_LABEL))
      return fullPlan(applyLanes);
    if (!own) return emptyPlan();
    if (targetedParts.length > 0) return targetedPlan(targetedParts, targetedFiles, applyLanes);
    return fullPlan(applyLanes);
  }

  if (targetedParts.length > 0) return targetedPlan(targetedParts, targetedFiles, applyLanes);
  const parts = selectCloudAgentDependencyParts({ affected, changed });
  if (!isValidCloudAgentParts(parts)) return fullPlan(applyLanes);
  const targetedFromTestOnly = parts.length === 1 && parts[0] === 'unit-targeted';
  return {
    parts,
    rows: packCloudAgentParts(parts, { lanes: applyLanes }),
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
    if (typeof eventName !== 'string' || !SUPPORTED_EVENTS.has(eventName)) {
      throw new Error(
        `GITHUB_EVENT_NAME must be one of "pull_request", "merge_group", or "push"; got ${
          eventName === undefined ? 'absent' : JSON.stringify(eventName)
        }`
      );
    }
    const laned =
      process.env.CLOUD_AGENT_LANES === undefined
        ? false
        : requireLiteralBoolean('CLOUD_AGENT_LANES', process.env.CLOUD_AGENT_LANES);
    const plan = planCloudAgentParts({
      eventName,
      own,
      changed,
      full,
      laned,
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
