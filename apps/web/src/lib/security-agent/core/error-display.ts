import { isSecurityGitHubIntegrationErrorCode } from '@kilocode/app-shared/security-agent';

const GITHUB_INTEGRATION_ERROR_NEEDLES = [
  'GitHub token',
  'GitHub installation',
  'installation_id',
  'Bad credentials',
  'Forbidden',
  'Resource not accessible',
  'GitHub authentication failed',
  'Failed to clone the repository',
  'Repository not found',
];

function readUpstreamCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const code = (value as { upstreamCode?: unknown }).upstreamCode;
  return typeof code === 'string' ? code : undefined;
}

/** Read the canonical upstream code from a server error, tRPC client error, or cause. */
function getUpstreamErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const candidate = error as { data?: unknown; shape?: unknown; cause?: unknown };
  const shapeData =
    typeof candidate.shape === 'object' && candidate.shape !== null
      ? (candidate.shape as { data?: unknown }).data
      : undefined;
  return (
    readUpstreamCode(candidate.data) ??
    readUpstreamCode(shapeData) ??
    readUpstreamCode(candidate.cause)
  );
}

/** Detect GitHub integration errors so the UI can show "reconnect your GitHub App" guidance. */
export function isGitHubIntegrationError(error: unknown): boolean {
  if (isSecurityGitHubIntegrationErrorCode(getUpstreamErrorCode(error))) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return GITHUB_INTEGRATION_ERROR_NEEDLES.some(needle => message.includes(needle));
}
