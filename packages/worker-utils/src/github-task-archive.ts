export type GitHubTaskArchive = {
  owner: string;
  repository: string;
  format: 'tar' | 'zip';
};

export function getGitHubTaskArchive(url: URL): GitHubTaskArchive | undefined {
  if (
    url.origin !== 'https://api.github.com' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    return;
  const match = /^\/repos\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/(tarball|zipball)(?:\/.+)?$/i.exec(
    url.pathname
  );
  if (!match) return;
  return {
    owner: match[1].toLowerCase(),
    repository: match[2].toLowerCase(),
    format: match[3].toLowerCase() === 'tarball' ? 'tar' : 'zip',
  };
}
