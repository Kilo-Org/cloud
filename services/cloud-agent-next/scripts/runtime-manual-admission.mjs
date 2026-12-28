import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  TRUSTED_CI_CONCLUSION,
  TRUSTED_CI_EVENT,
  TRUSTED_CI_WORKFLOW_API_PATH,
  TRUSTED_MAIN_REF,
  assertTrustedEnvRepository,
  createGitHubAdmissionClient,
  isExactSha,
  isTrustedCiRun,
  isTrustedCiWorkflow,
  isTrustedRepository,
} from './runtime-admission-policy.mjs';
export * from './runtime-admission-policy.mjs';

/** Verify a manual request names a successful trusted CI push run on main. */
export function admitManualRuntimePublication({ sourceSha, ref, runs, workflow, repository }) {
  if (!isTrustedRepository(repository)) throw new Error('Untrusted publication repository');
  if (!isTrustedCiWorkflow(workflow)) throw new Error('Untrusted CI workflow');
  if (ref !== TRUSTED_MAIN_REF) throw new Error('Manual publication requires the main branch');
  if (!isExactSha(sourceSha)) throw new Error('Manual publication requires an exact SHA');
  const admitted = runs.find(
    run =>
      run.head_sha === sourceSha &&
      isTrustedCiRun(run, workflow, repository, { requireId: true, requirePath: true })
  );
  if (!admitted) throw new Error('Manual publication requires a successful trusted main CI run');
  return sourceSha;
}

/** Read the CI workflow, repository and candidate successful main CI runs for one SHA. */
export async function readManualAdmissionMetadata(sourceSha, token, request = fetch) {
  if (!isExactSha(sourceSha)) throw new Error('Manual publication requires an exact SHA');
  const api = createGitHubAdmissionClient(token, request);
  const [workflow, repository, list] = await Promise.all([
    api(TRUSTED_CI_WORKFLOW_API_PATH),
    api(''),
    api(
      TRUSTED_CI_WORKFLOW_API_PATH +
        '/runs?head_sha=' +
        sourceSha +
        '&event=' +
        TRUSTED_CI_EVENT +
        '&status=' +
        TRUSTED_CI_CONCLUSION +
        '&per_page=10'
    ),
  ]);
  const runs = Array.isArray(list?.workflow_runs) ? list.workflow_runs : [];
  return { workflow, repository, runs };
}

async function main() {
  assertTrustedEnvRepository(process.env.GITHUB_REPOSITORY);
  const sourceSha = process.env.SOURCE_SHA ?? '';
  const { workflow, repository, runs } = await readManualAdmissionMetadata(
    sourceSha,
    process.env.GITHUB_TOKEN
  );
  const sha = admitManualRuntimePublication({
    sourceSha,
    ref: process.env.GITHUB_REF,
    runs,
    workflow,
    repository,
  });
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'source_sha=' + sha + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
