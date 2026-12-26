/**
 * Normalize a git URL so that `https://github.com/acme/Widgets.git`,
 * `https://github.com/ACME/widgets`, `git@github.com:acme/widgets.git`,
 * and `ssh://git@github.com/acme/widgets` all compare equal.
 *
 * Normalization rules:
 *   - strip trailing `.git`
 *   - convert SCP-style `git@host:owner/repo` to `https://host/owner/repo`
 *   - convert `ssh://git@host/owner/repo` to `https://host/owner/repo`
 *   - lower-case the host and the owner/repo path
 *   - drop any `user@` prefix in the URL
 *
 * Never throws. An input that does not parse as a URL comes back as the
 * trimmed candidate after the rewrites above, lower-cased; an empty input
 * comes back as is.
 */
export function normalizeGitUrl(url: string): string {
  if (!url) return url;

  let candidate = url.trim();

  // git@github.com:owner/repo(.git) → https://github.com/owner/repo
  const scp = candidate.match(/^([^@\s]+)@([^:\s]+):(.+)$/);
  if (scp) {
    const host = scp[2];
    const path = scp[3].replace(/^\/+/, '');
    candidate = `https://${host}/${path}`;
  }

  // ssh://git@github.com/owner/repo(.git) → https://github.com/owner/repo
  if (candidate.startsWith('ssh://')) {
    candidate = 'https://' + candidate.slice('ssh://'.length);
  }

  // Drop trailing slashes before trimming `.git` so slash-suffixed clone URLs
  // normalize the same as their canonical form.
  if (candidate.endsWith('/')) {
    candidate = candidate.slice(0, -1);
  }

  // Trim trailing .git (after protocol normalization), case-insensitively.
  if (/\.git$/i.test(candidate)) {
    candidate = candidate.slice(0, -'.git'.length);
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return candidate.toLowerCase();
  }

  const host = parsed.host.toLowerCase();
  const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
  const protocol = parsed.protocol.toLowerCase();

  return `${protocol}//${host}${pathname}`;
}
