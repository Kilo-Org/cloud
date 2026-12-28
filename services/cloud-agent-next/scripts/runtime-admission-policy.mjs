/**
 * Canonical CI publication admission policy shared by automatic and manual
 * runtime publication admission scripts. Uses only Node.js built-ins so the
 * workflow's `admit` job can execute the scripts before dependency install.
 */

export const TRUSTED_REPOSITORY = 'Kilo-Org/cloud';
export const TRUSTED_MAIN_BRANCH = 'main';
export const TRUSTED_MAIN_REF = 'refs/heads/' + TRUSTED_MAIN_BRANCH;
export const TRUSTED_CI_WORKFLOW_NAME = 'CI';
export const TRUSTED_CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
export const TRUSTED_CI_WORKFLOW_API_PATH = '/actions/workflows/ci.yml';
export const TRUSTED_CI_WORKFLOW_STATE = 'active';
export const TRUSTED_CI_EVENT = 'push';
export const TRUSTED_CI_STATUS = 'completed';
export const TRUSTED_CI_CONCLUSION = 'success';
export const GITHUB_REPO_API_BASE = 'https://api.github.com/repos/' + TRUSTED_REPOSITORY;
export const GITHUB_API_VERSION = '2022-11-28';
export const GITHUB_API_TIMEOUT_MS = 30_000;
export const SHA_PATTERN = /^[a-f0-9]{40}$/;

export function isExactSha(value) {
  return SHA_PATTERN.test(value);
}

export function isTrustedRepository(repository) {
  return repository?.full_name === TRUSTED_REPOSITORY;
}

export function assertTrustedEnvRepository(value) {
  if (value !== TRUSTED_REPOSITORY) throw new Error('Untrusted publication repository');
}

export function isTrustedCiWorkflow(workflow) {
  return (
    workflow?.name === TRUSTED_CI_WORKFLOW_NAME &&
    workflow.path === TRUSTED_CI_WORKFLOW_PATH &&
    workflow.state === TRUSTED_CI_WORKFLOW_STATE
  );
}

export function isTrustedCiRunOutcome(run) {
  return (
    run.name === TRUSTED_CI_WORKFLOW_NAME &&
    run.event === TRUSTED_CI_EVENT &&
    run.head_branch === TRUSTED_MAIN_BRANCH &&
    run.status === TRUSTED_CI_STATUS &&
    run.conclusion === TRUSTED_CI_CONCLUSION
  );
}

export function isTrustedCiRun(
  run,
  workflow,
  repository,
  { requireId = false, requirePath = false } = {}
) {
  return (
    (!requireId || Number.isSafeInteger(run.id)) &&
    (!requirePath || run.path === workflow.path) &&
    run.workflow_id === workflow.id &&
    isTrustedCiRunOutcome(run) &&
    run.repository?.id === repository.id &&
    run.head_repository?.id === repository.id
  );
}

/** Create a GitHub REST client for trusted-repository admission metadata. */
export function createGitHubAdmissionClient(token, request = fetch) {
  return async endpoint => {
    const response = await request(GITHUB_REPO_API_BASE + endpoint, {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
      },
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('CI admission metadata could not be verified');
    return response.json();
  };
}
