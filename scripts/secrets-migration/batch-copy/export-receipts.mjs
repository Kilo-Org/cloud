import { spawn } from 'node:child_process';

import { EXPORT_OUTCOMES, SECRET_NAME } from './infisical-writer.mjs';
import { RECEIPT_MARKER, isWorkerExportSchedule } from './worker-exporter.mjs';

// Reads the exporter's names-only receipt from `wrangler tail --format json`. The tail of a
// production Worker carries other log lines: they are parsed in memory and never printed.

const EQUAL = new Set(['created_equal', 'exists_equal']);
const TICK_OUTCOMES = new Set([
  'unarmed',
  'outside_window',
  'invalid_pins',
  'work_failed',
  'wrong_schedule',
]);

/** Splits a stream of concatenated (pretty-printed) JSON objects into object texts. */
export function jsonObjectSplitter() {
  let buffer = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  return function push(chunk) {
    const objects = [];
    const offset = buffer.length;
    buffer += chunk;
    for (let i = offset; i < buffer.length; i++) {
      const char = buffer[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = depth > 0;
      } else if (char === '{') {
        if (depth === 0) start = i;
        depth += 1;
      } else if (char === '}' && depth > 0) {
        depth -= 1;
        if (depth === 0) objects.push(buffer.slice(start, i + 1));
      }
    }
    if (depth === 0) buffer = '';
    else if (start > 0) {
      buffer = buffer.slice(start);
      start = 0;
    }
    return objects;
  };
}

/** The exporter receipt in one tail event, if the event is an export tick of `service`. */
export function receiptOf(eventText, service) {
  let event;
  try {
    event = JSON.parse(eventText);
  } catch {
    return;
  }
  if (!isWorkerExportSchedule(event?.event) || !Array.isArray(event.logs)) return;
  for (const log of event.logs) {
    for (const message of Array.isArray(log?.message) ? log.message : []) {
      if (typeof message !== 'string' || !message.includes(RECEIPT_MARKER)) continue;
      let receipt;
      try {
        receipt = JSON.parse(message);
      } catch {
        continue;
      }
      if (receipt?.receipt === RECEIPT_MARKER && receipt.service === service) return receipt;
    }
  }
}

/**
 * Compare an `exported` receipt with the names the provider lists now. Every listed name must be
 * present with an equal outcome; a name the receipt has but the provider no longer lists fails.
 */
export function judgeReceipt(receipt, { batchId, names }) {
  if (receipt.outcome !== 'exported' || receipt.batchId !== batchId) {
    return { final: false, outcome: receipt.outcome };
  }
  const rows = receipt.rows !== null && typeof receipt.rows === 'object' ? receipt.rows : {};
  const counts = {};
  const problems = [];
  for (const name of names) {
    const reported = Object.hasOwn(rows, name) ? rows[name] : 'missing';
    // Only the writer's vocabulary is printed; anything else counts as failed.
    const outcome =
      reported === 'missing' || EXPORT_OUTCOMES.includes(reported) ? reported : 'failed';
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    if (!EQUAL.has(outcome)) problems.push({ name, outcome });
  }
  for (const name of Object.keys(rows)) {
    if (!names.includes(name)) {
      counts.unlisted = (counts.unlisted ?? 0) + 1;
      problems.push({
        name: SECRET_NAME.test(name) ? name : '(invalid name)',
        outcome: 'unlisted',
      });
    }
  }
  return { final: true, ok: problems.length === 0, counts, problems };
}

/**
 * Tail `service` until its first `exported` receipt for `batchId`, or until `timeoutMs`. Prints
 * outcome counts, every name that needs another route (non-equal) and every excluded name; equal
 * names only with `showNames`. Resolves to true when every listed name is equal.
 */
export function waitForReceipt({
  wrangler,
  service,
  batchId,
  names,
  excluded = [],
  timeoutMs,
  showNames = false,
  env = process.env,
  spawnImpl = spawn,
  log = console.log,
}) {
  return new Promise(resolve => {
    const child = spawnImpl(
      wrangler,
      ['tail', service, '--format', 'json', '--search', RECEIPT_MARKER],
      // stderr can echo provider responses; the verdict needs stdout only.
      { stdio: ['ignore', 'pipe', 'ignore'], env }
    );
    const split = jsonObjectSplitter();
    let settled = false;
    let partial;
    const report = (verdict, label) => {
      const counts = Object.entries(verdict.counts)
        .map(([outcome, count]) => `${outcome}=${count}`)
        .join(' ');
      log(`${service}: ${label} ${counts} excluded=${excluded.length}`);
      for (const { name, outcome } of verdict.problems) log(`  ${name}\t${outcome}`);
    };
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(ok);
    };
    const timer = setTimeout(() => {
      log(`${service}: no complete receipt for batch ${batchId} before the deadline`);
      if (partial) report(partial, 'last tick FAILED');
      for (const { name, reason } of excluded) log(`  ${name}\texcluded (${reason})`);
      finish(false);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      for (const text of split(chunk)) {
        const receipt = receiptOf(text, service);
        if (!receipt) continue;
        const verdict = judgeReceipt(receipt, { batchId, names });
        if (!verdict.final) {
          const outcome = TICK_OUTCOMES.has(verdict.outcome) ? verdict.outcome : 'unexpected';
          log(`${service}: tick outcome ${outcome}; waiting for the next tick`);
          continue;
        }
        if (!verdict.ok) {
          // A later tick can still complete the copy; keep the last partial tick for the report.
          partial = verdict;
          report(verdict, 'partial tick; waiting for the next tick:');
          continue;
        }
        report(verdict, 'ok');
        for (const { name, reason } of excluded) log(`  ${name}\texcluded (${reason})`);
        if (showNames) for (const name of names) log(`  ${name}\t${receipt.rows[name]}`);
        finish(true);
        return;
      }
    });
    child.on('exit', () => {
      if (!settled) log(`${service}: the tail ended before a complete receipt arrived`);
      finish(false);
    });
    child.on('error', () => finish(false));
  });
}
