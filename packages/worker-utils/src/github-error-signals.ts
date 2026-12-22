/**
 * Runtime-neutral classification of GitHub 403/429 response phrases. Callers pass the bounded
 * error text (never retaining or logging it) and map the shared signal to their local contract.
 */
export type GitHubRateLimitPhraseSignal =
  | 'primary_limit'
  | 'secondary_limit'
  | 'abuse_detection'
  | 'too_many_requests'
  | 'unavailable'
  | 'none';

export type GitHubAccessDenialPhraseSignal =
  | 'installation_token_denied'
  | 'personal_token_denied'
  | 'none';

function normalizeGitHubErrorText(body: string): string {
  return body.toLowerCase().replace(/\s+/g, ' ');
}

/** Classifies known provider phrases without retaining or returning the body. */
export function classifyGitHubRateLimitPhrase(body: string): GitHubRateLimitPhraseSignal {
  const normalized = normalizeGitHubErrorText(body);

  if (/\bsecondary[ _-]?rate[ _-]?limits?\b/.test(normalized)) return 'secondary_limit';
  if (/\babuse[ _-]?detect(?:ion|ed)\b/.test(normalized)) {
    return 'abuse_detection';
  }
  if (
    /\b(?:api|primary)[ _-]?rate[ _-]?limit\b/.test(normalized) ||
    /\brate[ _-]?limit(?: has been| is)? (?:exceeded|reached)\b/.test(normalized) ||
    /\b(?:exceeded|reached) (?:the )?(?:api|primary|rate[ _-]?limit)\b/.test(normalized)
  ) {
    return 'primary_limit';
  }
  if (/\btoo many requests\b|\b429\b/.test(normalized)) return 'too_many_requests';
  if (/\bunavailable\b/.test(normalized)) return 'unavailable';
  return 'none';
}

/** True for phrases that indicate a retryable GitHub rate limit, excluding unavailable bodies. */
export function isGitHubRateLimitPhrase(body: string): boolean {
  const signal = classifyGitHubRateLimitPhrase(body);
  return (
    signal === 'primary_limit' ||
    signal === 'secondary_limit' ||
    signal === 'abuse_detection' ||
    signal === 'too_many_requests'
  );
}

/** Classifies GitHub's bounded permission-refusal phrases without retaining the body. */
export function classifyGitHubAccessDenialPhrase(body: string): GitHubAccessDenialPhraseSignal {
  const normalized = normalizeGitHubErrorText(body);
  if (/\bresource not accessible by integration\b/.test(normalized)) {
    return 'installation_token_denied';
  }
  if (/\bresource not accessible by personal access token\b/.test(normalized)) {
    return 'personal_token_denied';
  }
  return 'none';
}
