import { appendFile } from 'node:fs/promises';
import { z } from 'zod';
import { RUNTIME_HANDOFF_WAIT_MS, waitForRuntimePublication } from './prepare-runtime-deploy.js';
import { probePublication } from './runtime-publication-runs.js';

const started = Date.now();
const runtimeSourceSha = z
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
// A runtime source SHA published long ago can be outside the recent Actions run pages; the
// handoff remains in R2 and prepare-runtime-deploy checks R2 before trusting a probe failure.
await waitForRuntimePublication(runtimeSourceSha, deadline, (waitedMs, signal) =>
  probePublication(runtimeSourceSha, GITHUB_REPOSITORY, GITHUB_TOKEN, waitedMs, undefined, signal)
);
