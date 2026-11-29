// D82/S1: the Vercel production exporter's build step. Each covered project's committed build
// script runs this file before its own build, with the project name Vercel knows it by:
//
//   node ../../scripts/secrets-migration/batch-copy/vercel-export-build.mjs <vercel-project>
//
// Ordinary builds are a no-op: without STEP1_EXPORT_RUN in the build environment this prints one
// line, makes no request and exits 0. The export workflow passes STEP1_WRITER_TOKEN,
// STEP1_EXPORT_RUN and STEP1_EXPORT_NAMES as build-time variables of one dedicated deployment, and
// that deployment's build copies exactly STEP1_EXPORT_NAMES, prints names-only receipts and exits
// non-zero whatever it copied. The deployment therefore ends in ERROR: it is never served and can
// never be promoted.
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

export { RECEIPT_PREFIX };

// A build may not run for longer than this to finish an export: the deployment is waiting for it,
// and a stuck request must not hold it open indefinitely.
const DEADLINE_MS = 10 * 60 * 1000;

function log(text) {
  console.log(text);
}

/**
 * Run the export for one build. Returns the exit code: 0 for an ordinary build (no run marker),
 * and 1 whenever the run marker is set — after the receipts for an armed build, before any request
 * for a marked build that lacks the writer token or the project argument.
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

  const names = parseExportNames(read(EXPORT_NAMES_ENV));
  const result = await runVercelProductionExport({
    project,
    names,
    env,
    accessToken: token,
    fetchImpl,
    deadlineAt: now() + deadlineMs,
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
