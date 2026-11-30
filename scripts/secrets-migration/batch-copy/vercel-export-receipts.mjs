// D82/S1: verify one export's receipts against the inventory it was supposed to copy. The build log
// is read from the deployment events API, so a failed build state and a failed log read stay two
// separate facts. Names must be exactly the inventory, once each; the outcome counts are recomputed
// from the receipts and must agree with the single summary line. Only inventory names are ever
// published, and each published line is rebuilt from the parsed fields rather than copied.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const RECEIPT_PREFIX = '[vercel-export]';
const OUTCOMES = Object.freeze(['created_equal', 'exists_equal', 'exists_differs', 'failed']);
// The only reason codes a published receipt may carry; anything else is republished as `other`.
const REASONS = Object.freeze([
  'missing_source',
  'unsupported_name',
  'folder_unavailable',
  'writer',
  'deadline',
]);
const RECEIPT =
  /^receipt ([^\s]{1,128}) (created_equal|exists_equal|exists_differs|failed)(?: reason=([a-z_]+))?(?: origin=([a-z]+))?$/;
const SUMMARY =
  /^summary complete=(true|false) counts=names:(\d+) created_equal:(\d+) exists_equal:(\d+) exists_differs:(\d+) failed:(\d+)$/;

/** The text of one event line, whether the stream is JSON-lines or plain log text. */
export function eventText(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return line;
  }
  if (event === null || typeof event !== 'object') return line;
  if (typeof event.text === 'string') return event.text;
  if (Array.isArray(event.lines)) {
    return event.lines.filter(text => typeof text === 'string').join('\n');
  }
  const payload = event.payload;
  if (typeof payload === 'string') return payload;
  if (payload !== null && typeof payload === 'object' && typeof payload.text === 'string') {
    return payload.text;
  }
  return '';
}

/** The exporter's own lines, in order, reassembled from a deployment events stream. */
export function exporterLines(events) {
  if (typeof events !== 'string') return [];
  return events
    .split('\n')
    .flatMap(line => eventText(line).split('\n'))
    .map(line => line.trimEnd())
    .filter(line => line.startsWith(`${RECEIPT_PREFIX} `))
    .map(line => line.slice(RECEIPT_PREFIX.length + 1));
}

/**
 * Verify one export's receipts. Returns every problem found and, when the inventory is fully
 * accounted for, the lines to publish: one receipt per inventory name and the recomputed summary.
 */
export function verifyReceipts({ inventory, sharedNames = [], events }) {
  const errors = [];
  const names = Array.isArray(inventory) ? inventory.filter(name => typeof name === 'string') : [];
  if (names.length === 0) errors.push('the inventory is empty');
  const inventorySet = new Set(names);
  const sharedSet = new Set(Array.isArray(sharedNames) ? sharedNames : []);

  const receipts = [];
  const summaries = [];
  for (const line of exporterLines(events)) {
    const receipt = RECEIPT.exec(line);
    if (receipt) {
      receipts.push({
        name: receipt[1],
        outcome: receipt[2],
        reason: receipt[3],
        origin: receipt[4],
      });
      continue;
    }
    if (SUMMARY.test(line)) {
      summaries.push(line);
      continue;
    }
    errors.push('an exporter line matches neither a receipt nor a summary');
  }

  const seen = new Map();
  for (const receipt of receipts) {
    if (!inventorySet.has(receipt.name)) {
      errors.push('a receipt names something outside the inventory');
      continue;
    }
    if (seen.has(receipt.name)) {
      errors.push(`a receipt repeats ${receipt.name}`);
      continue;
    }
    if (
      receipt.origin !== undefined &&
      (receipt.origin !== 'shared' || !sharedSet.has(receipt.name))
    ) {
      errors.push(`${receipt.name} is not a shared name`);
      continue;
    }
    seen.set(receipt.name, receipt);
  }
  for (const name of inventorySet) if (!seen.has(name)) errors.push(`no receipt for ${name}`);

  const counts = Object.fromEntries(OUTCOMES.map(outcome => [outcome, 0]));
  for (const receipt of seen.values()) counts[receipt.outcome] += 1;
  const total = seen.size;
  const complete =
    total === inventorySet.size &&
    total > 0 &&
    counts.created_equal + counts.exists_equal === total;

  if (summaries.length !== 1) {
    errors.push(`expected exactly one summary line, found ${summaries.length}`);
  } else {
    const [, summaryComplete, summaryNames, ...rest] = SUMMARY.exec(summaries[0]);
    const stated = rest.map(Number);
    const recomputed = OUTCOMES.map(outcome => counts[outcome]);
    if (Number(summaryNames) !== total || stated.some((value, i) => value !== recomputed[i])) {
      errors.push('the summary counts disagree with the receipts');
    }
    if ((summaryComplete === 'true') !== complete) {
      errors.push('the summary completeness disagrees with the receipts');
    }
  }

  if (!complete) errors.push('the copy is not complete');

  const publish = [];
  for (const name of [...inventorySet].sort()) {
    const receipt = seen.get(name);
    if (receipt === undefined) continue;
    const reason =
      receipt.reason === undefined
        ? undefined
        : REASONS.includes(receipt.reason)
          ? receipt.reason
          : 'other';
    publish.push(
      `${RECEIPT_PREFIX} receipt ${name} ${receipt.outcome}` +
        (reason === undefined ? '' : ` reason=${reason}`) +
        (receipt.origin === undefined ? '' : ' origin=shared')
    );
  }
  publish.push(
    `${RECEIPT_PREFIX} summary complete=${complete} counts=` +
      [
        `names:${total}`,
        `created_equal:${counts.created_equal}`,
        `exists_equal:${counts.exists_equal}`,
        `exists_differs:${counts.exists_differs}`,
        `failed:${counts.failed}`,
      ].join(' ')
  );
  // Publishing is a success claim: it needs a consistent verification, a complete copy, and no
  // failed or unequal row.
  const ok = errors.length === 0 && complete && counts.failed === 0 && counts.exists_differs === 0;
  return { ok, errors, publish };
}

function csv(text) {
  return typeof text === 'string' && text !== '' ? text.split(',') : [];
}

async function main(args) {
  const [eventsFile, inventory, shared] = args;
  if (typeof eventsFile !== 'string' || eventsFile === '' || args.length > 3) {
    console.error('Usage: vercel-export-receipts.mjs <events-file> <inventory-csv> [shared-csv]');
    return 2;
  }
  let events;
  try {
    events = await readFile(eventsFile, 'utf8');
  } catch {
    console.error('[vercel-export] the build log could not be read');
    return 1;
  }
  const result = verifyReceipts({ inventory: csv(inventory), sharedNames: csv(shared), events });
  for (const error of result.errors) console.error(`[vercel-export] ${error}`);
  if (!result.ok) return 1;
  for (const line of result.publish) console.log(line);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
