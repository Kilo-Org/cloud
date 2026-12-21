import {
  CLONE_FAILED_ERROR_PREFIX,
  GITHUB_AUTH_ERROR_PREFIX,
  REPO_NOT_FOUND_ERROR_PREFIX,
} from './error-classification';

const GITHUB_INTEGRATION_ERROR_NEEDLES = [
  'GitHub token',
  'GitHub installation',
  'installation_id',
  'Bad credentials',
  'Forbidden',
  'Resource not accessible',
  // Match user-friendly messages from classifyAnalysisError
  GITHUB_AUTH_ERROR_PREFIX,
  CLONE_FAILED_ERROR_PREFIX,
  REPO_NOT_FOUND_ERROR_PREFIX,
];

/** Detect GitHub integration errors so the UI can show "reconnect your GitHub App" guidance. */
export function isGitHubIntegrationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return GITHUB_INTEGRATION_ERROR_NEEDLES.some(needle => message.includes(needle));
}
