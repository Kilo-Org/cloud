/**
 * Standard forge hosts. Code Review Eval replay omits these from its compiled
 * egress allowlist so the container reaches only the runtime facade, session
 * sync and its validated sealed snapshot host.
 */
export const STANDARD_GIT_DOMAINS = [
  'github.com',
  'api.github.com',
  'uploads.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'media.githubusercontent.com',
  'gitlab.com',
  'bitbucket.org',
  'api.bitbucket.org',
] as const;
