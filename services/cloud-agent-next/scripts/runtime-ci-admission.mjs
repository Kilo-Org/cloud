import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  TRUSTED_CI_CONCLUSION,
  TRUSTED_CI_EVENT,
  TRUSTED_CI_STATUS,
  TRUSTED_CI_WORKFLOW_API_PATH,
  TRUSTED_MAIN_BRANCH,
  assertTrustedEnvRepository,
  createGitHubAdmissionClient,
  isExactSha,
  isTrustedCiRun,
  isTrustedCiWorkflow,
  isTrustedRepository,
} from './runtime-admission-policy.mjs';
export * from './runtime-admission-policy.mjs';

export function admitRuntimePublication(event, run, workflow, repository) {
  const trigger = event.workflow_run;
  if (
    !isTrustedRepository(event.repository) ||
    !isTrustedRepository(repository) ||
    event.repository.id !== repository.id ||
    trigger?.id !== run.id ||
    trigger?.head_sha !== run.head_sha ||
    trigger?.workflow_id !== workflow.id ||
    run.workflow_id !== workflow.id ||
    trigger.head_repository?.id !== repository.id ||
    !isTrustedCiWorkflow(workflow) ||
    !isTrustedCiRun(run, workflow, repository) ||
    trigger.event !== TRUSTED_CI_EVENT ||
    trigger.head_branch !== TRUSTED_MAIN_BRANCH ||
    trigger.status !== TRUSTED_CI_STATUS ||
    trigger.conclusion !== TRUSTED_CI_CONCLUSION ||
    !isExactSha(run.head_sha)
  )
    throw new Error('Runtime publication requires successful trusted main-push CI');
  return run.head_sha;
}

/** Read the CI run, CI workflow and repository metadata that admission compares. */
export function readAdmissionMetadata(runId, token, request = fetch) {
  const api = createGitHubAdmissionClient(token, request);
  return Promise.all([api('/actions/runs/' + runId), api(TRUSTED_CI_WORKFLOW_API_PATH), api('')]);
}

async function main() {
  assertTrustedEnvRepository(process.env.GITHUB_REPOSITORY);
  const event = JSON.parse(await fs.readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (!Number.isSafeInteger(event.workflow_run?.id)) throw new Error('Invalid CI run ID');
  const [run, workflow, repository] = await readAdmissionMetadata(
    event.workflow_run.id,
    process.env.GITHUB_TOKEN
  );
  const sha = admitRuntimePublication(event, run, workflow, repository);
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'source_sha=' + sha + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
