// D82/S1: the Vercel production exporter's build step. Each covered project's committed build
// script runs this file before its own build, with the project name Vercel knows it by:
//
//   node ../../scripts/secrets-migration/batch-copy/vercel-export-build.mjs <vercel-project>
//
// Ordinary builds are a no-op: without STEP1_EXPORT_RUN in the build environment this prints one
// line, makes no request and exits 0. The export workflow passes STEP1_WRITER_TOKEN,
// STEP1_EXPORT_RUN, STEP1_EXPORT_NAMES and STEP1_SHARED_NAMES as build-time variables of one
// dedicated production deployment, and that deployment's build copies exactly STEP1_EXPORT_NAMES,
// prints names-only receipts and exits non-zero whatever it copied. The deployment therefore ends
// in ERROR: it is never served and can never be promoted.
import { fileURLToPath } from 'node:url';

import {
  EXPORT_NAMES_ENV,
  EXPORT_RUN_ENV,
  RECEIPT_PREFIX,
  WRITER_TOKEN_ENV,
  parseExportNames,
  receiptLines,
  runVercelProductionExport,
} from './vercel-production-export.mjs';

export const SHARED_NAMES_ENV = 'STEP1_SHARED_NAMES';

// The whole export, not one row, gets this long: the export deployment waits for this build.
const DEADLINE_MS = 10 * 60 * 1000;

function log(text) {
  console.log(text);
}

/** One signal that aborts when any of `signals` does. */
function anySignal(signals) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * The export's one fetch. A request whose start would fall after the deadline is refused before it
 * is sent, and a request still in flight when the deadline passes is aborted, so no row outlives it.
 */
function deadlineFetch({ fetchImpl, deadlineAt, now }) {
  const controller = new AbortController();
  return (url, init = {}) => {
    const remaining = deadlineAt - now();
    if (remaining <= 0) return Promise.reject(new Error('Export deadline reached'));
    const timer = setTimeout(() => controller.abort(), remaining);
    if (typeof timer.unref === 'function') timer.unref();
    const signal = init.signal ? anySignal([controller.signal, init.signal]) : controller.signal;
    return fetchImpl(url, { ...init, signal }).finally(() => clearTimeout(timer));
  };
}

/**
 * Run the export for one build. Returns the exit code: 0 for an ordinary build (no run marker),
 * and 1 whenever the run marker is set — after the receipts for an armed production build, before
 * any request for a marked build that lacks the writer token or is not a production deployment.
 */
export async function runBuildExport({
  project,
  env,
  fetchImpl = (url, init) => fetch(url, init),
  now = Date.now,
  write = log,
  deadlineMs = DEADLINE_MS,
}) {
  const read = name => Object.getOwnPropertyDescriptor(env ?? {}, name)?.value;
  const run = read(EXPORT_RUN_ENV);
  if (typeof run !== 'string' || run === '') {
    write(`${RECEIPT_PREFIX} noop ${String(project)} no export run marker; nothing exported`);
    return 0;
  }

  const token = read(WRITER_TOKEN_ENV);
  if (
    typeof token !== 'string' ||
    token === '' ||
    typeof project !== 'string' ||
    project === '' ||
    typeof fetchImpl !== 'function'
  ) {
    // The deployment is already marked as an export: it must still end in ERROR, but there is
    // nothing to export without the writer token.
    write(`${RECEIPT_PREFIX} failed ${String(project)} reason=not_armed`);
    return 1;
  }

  // Production values only: a preview, development or custom-environment build must not export.
  const target = read('VERCEL_TARGET_ENV');
  if (read('VERCEL_ENV') !== 'production' || (target !== undefined && target !== 'production')) {
    write(`${RECEIPT_PREFIX} failed ${project} reason=not_production`);
    return 1;
  }

  const deadlineAt = now() + deadlineMs;
  const names = parseExportNames(read(EXPORT_NAMES_ENV));
  const result = await runVercelProductionExport({
    project,
    names,
    sharedNames: parseExportNames(read(SHARED_NAMES_ENV)),
    env,
    accessToken: token,
    fetchImpl: deadlineFetch({ fetchImpl, deadlineAt, now }),
    deadlineAt,
    now,
  });
  for (const line of receiptLines(result.receipts)) write(line);
  // The failure exit is what keeps the writer token out of a promotable deployment: every export
  // deployment ends in ERROR, so an operator can never promote the build that held the token.
  return 1;
}

async function main(args) {
  const [project, ...rest] = args;
  if (typeof project !== 'string' || project === '' || rest.length > 0) {
    console.error('Usage: vercel-export-build.mjs <vercel-project>');
    return 2;
  }
  return runBuildExport({ project, env: process.env });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
