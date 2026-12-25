export type GithubTargetKind = 'github-repo' | 'github-env';

export const GITHUB_VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const GITHUB_VARIABLE_NAME_MAX_LENGTH = 100;
export const GITHUB_VARIABLE_VALUE_MAX_BYTES = 49_152;
export const GITHUB_VARIABLE_RESERVED_PREFIX = 'GITHUB_';
export const GITHUB_REPO_VARIABLE_QUOTA = 500;
export const GITHUB_ENV_VARIABLE_QUOTA = 100;

export function githubVariableQuota(kind: GithubTargetKind): number {
  return kind === 'github-repo' ? GITHUB_REPO_VARIABLE_QUOTA : GITHUB_ENV_VARIABLE_QUOTA;
}

/** Returns a violation reason for one GitHub Actions variable, or undefined when valid. */
export function validateGithubVariable(name: string, value: string): string | undefined {
  if (!GITHUB_VARIABLE_NAME_PATTERN.test(name) || name.length > GITHUB_VARIABLE_NAME_MAX_LENGTH) {
    return `Invalid GitHub Actions variable name '${name}'`;
  }
  if (name.toUpperCase().startsWith(GITHUB_VARIABLE_RESERVED_PREFIX)) {
    return `GitHub Actions variable '${name}' cannot start with 'GITHUB_'`;
  }
  if (value.length === 0) {
    return `GitHub Actions variable '${name}' cannot have an empty string value`;
  }
  if (Buffer.byteLength(value, 'utf8') > GITHUB_VARIABLE_VALUE_MAX_BYTES) {
    return `GitHub Actions variable '${name}' exceeds GitHub's 48 KiB value limit`;
  }
  return undefined;
}

/** Returns a violation reason when a GitHub target exceeds its variable quota. */
export function githubVariableQuotaViolation(
  kind: GithubTargetKind,
  finalCount: number
): string | undefined {
  const quota = githubVariableQuota(kind);
  if (finalCount <= quota) return undefined;
  return `final variable count (${String(finalCount)}) exceeds GitHub's ${String(quota)}-variable quota`;
}

/** Returns a violation reason for an EAS plaintext variable value, or undefined when valid. */
export function validateEasVariableValue(value: string): string | undefined {
  return value.length === 0 ? 'cannot have an empty string value' : undefined;
}
