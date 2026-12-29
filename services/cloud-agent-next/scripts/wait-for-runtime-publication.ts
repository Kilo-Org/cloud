import { appendFile } from 'node:fs/promises';
import { z } from 'zod';
import { RUNTIME_HANDOFF_WAIT_MS, waitForRuntimePublication } from './prepare-runtime-deploy.js';
import { probePublication } from './runtime-publication-runs.js';

const started = Date.now();
const sourceSha = z
  .string()
  .regex(/^[a-f0-9]{40}$/)
  .parse(process.argv[2]);
const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_ENV } = z
  .object({
    GITHUB_TOKEN: z.string().min(1),
    GITHUB_REPOSITORY: z.literal('Kilo-Org/cloud'),
    GITHUB_ENV: z.string().min(1),
  })
  .parse(process.env);
const deadline = started + RUNTIME_HANDOFF_WAIT_MS;
await appendFile(GITHUB_ENV, `RUNTIME_HANDOFF_DEADLINE_MS=${deadline}\n`);
// The deployed SOURCE_SHA always has a green main CI run; an intermediate runtime-input commit
// inside a merge-queue batch may have no CI run at all. The handoff itself is read by
// prepare-runtime-deploy from R2 keyed by the runtime source SHA.
await waitForRuntimePublication(sourceSha, deadline, (waitedMs, signal) =>
  probePublication(sourceSha, GITHUB_REPOSITORY, GITHUB_TOKEN, waitedMs, undefined, signal)
);
