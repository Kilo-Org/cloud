// D82/S1: the Vercel production exporter's build step. Each covered project's build command runs
// this file before its own build, with the project name Vercel knows it by:
//
//   node ../../scripts/secrets-migration/batch-copy/vercel-export-build.mjs <vercel-project>
//
// Ordinary builds never export: without STEP1_WRITER_TOKEN in the project's production
// environment this prints one line and exits 0, and a build that is not a production target
// refuses the same way. An operator arms one export by adding STEP1_WRITER_TOKEN to the project's
// production environment, creating a production-target deployment that is never promoted
// (`vercel deploy --prod --skip-domain`, which stage-vercel-deployment.yml already runs), and
// removing the variable afterwards. Receipts print names only; no value, prefix, length or digest
// is ever written to the log.
import { fileURLToPath } from 'node:url';

import { admitVercelBuild } from './vercel-export-admission.mjs';
import {
  WRITER_TOKEN_ENV,
  failedCount,
  receiptLines,
  runVercelProductionExport,
} from './vercel-production-export.mjs';

export const RECEIPT_PREFIX = '[vercel-export]';

function log(text) {
  console.log(`${RECEIPT_PREFIX} ${text}`);
}

/**
 * Run the export for one build. Returns the exit code: 0 for every ordinary build (no writer
 * token, not a production target, an unreviewed project) and 1 only after a run whose receipts
 * include a failure, so a broken export shows up as a broken build rather than a silent gap.
 */
export async function runBuildExport({ project, env, fetchImpl, write = log }) {
  const token = Object.getOwnPropertyDescriptor(env ?? {}, WRITER_TOKEN_ENV)?.value;
  if (typeof token !== 'string' || token.length === 0) {
    write(`noop\t${String(project)}\tno ${WRITER_TOKEN_ENV} in this build; nothing exported`);
    return 0;
  }

  const admission = admitVercelBuild({ project, buildMetadata: env });
  if (admission.outcome !== 'admitted') {
    write(`refused\t${String(project)}\t${admission.outcome}\tnothing exported`);
    return 0;
  }

  try {
    const result = await runVercelProductionExport({
      project: admission.project,
      env,
      accessToken: token,
      fetchImpl,
    });
    for (const text of receiptLines(admission.project, result)) write(text);
    return failedCount(result) === 0 ? 0 : 1;
  } catch {
    write(`failed\t${admission.project}\tunexpected error; reconcile the run`);
    return 1;
  }
}

async function main(args) {
  const [project, ...rest] = args;
  if (typeof project !== 'string' || project === '' || rest.length > 0) {
    console.error('Usage: vercel-export-build.mjs <vercel-project>');
    return 2;
  }
  return runBuildExport({ project, env: process.env, fetchImpl: fetch });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
