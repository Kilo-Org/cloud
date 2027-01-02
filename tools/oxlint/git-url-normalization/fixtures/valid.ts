export function normalizeSuffix(url: string): string {
  if (url.toLowerCase().endsWith('.git')) return url.slice(0, -4);
  if (/\.git$/i.test(url)) return url.slice(0, -4);
  const replaced = url.replace(/\.git$/i, '');
  const other = url.endsWith('.zip') ? url : replaced;
  return other.replace(/\.git$/i, '');
}

export function hostnameOf(value: string): string | null {
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

function normalizedHelper(value: string): string {
  return new URL(value).hostname;
}

export function compareHosts(url: string, host: string): boolean {
  const lower = host.toLowerCase();
  const parsed = new URL(url);
  if (lower === 'github.com') return true;
  if (parsed.hostname === 'gitlab.com') return true;
  if (new URL(url).hostname === 'www.github.com') return true;
  if (hostnameOf(url) === 'bitbucket.org') return true;
  if (normalizedHelper(url) === 'github.com') return true;
  const trimmed = lower.trim().toLowerCase();
  if (trimmed !== 'gitlab.com') return false;
  if (host === 'example.com') return true;
  return 'github.com' === 'github.com';
}

export function regexTestWithLowercasedReceiver(url: string): boolean {
  const lowered = url.toLowerCase();
  return /\.git$/.test(lowered);
}

export function optionalChainingSuffix(value: string | null): boolean {
  if (value?.toLowerCase()?.endsWith('.git')) return true;
  return value?.toLowerCase().endsWith('.git') ?? false;
}

export function regexReplaceWithLowercasedReceiver(url: string): string {
  return url.toLowerCase().replace(/\.git$/, '');
}

export function urlObjectInVariable(url: string): boolean {
  const parsed = new URL(url);
  return parsed.host === 'github.com';
}

export function optionalHost(host: string | null): boolean {
  const normalized = host === null ? null : host.toLowerCase();
  return normalized === 'github.com';
}
