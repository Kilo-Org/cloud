export function check(url: string, host: string, match: RegExpExecArray) {
  const a = url.endsWith('.git'); // reported:require-case-insensitive-git-suffix
  const b = url.replace(/\.git$/, ''); // reported:require-case-insensitive-git-suffix
  const c = /\.git$/.test(url); // reported:require-case-insensitive-git-suffix
  const d = url.endsWith('.GIT'); // reported:require-case-insensitive-git-suffix
  if (host === 'github.com') return a; // reported:require-lowercase-git-host
  if ('gitlab.com' !== match[1]) return b; // reported:require-lowercase-git-host
  const captured = match[1];
  if (captured === 'www.github.com') return c; // reported:require-lowercase-git-host
  return d;
}

export function checkOther(host: string): boolean {
  if (host == 'bitbucket.org') return true; // reported:require-lowercase-git-host
  return false;
}

export function checkMore(url: string, host: string): boolean {
  const lowerReceiver = url.toLowerCase();
  const e = url.toLowerCase().endsWith('.GIT'); // reported:require-case-insensitive-git-suffix
  const f = /\.git$/.test(lowerReceiver);
  const literalHost = 'GitHub.com';
  if (host === literalHost) return e; // reported:require-lowercase-git-host
  const templateHost = `${host}.github.com`;
  if (templateHost === 'github.com') return f; // reported:require-lowercase-git-host
  const g = url.toLowerCase().replace(/\.GIT$/, ''); // reported:require-case-insensitive-git-suffix
  const h = lowerReceiver?.endsWith('.GIT'); // reported:require-case-insensitive-git-suffix
  if (`${host}` === 'github.com') return true; // reported:require-lowercase-git-host
  if (host === 'GitHub.com') return false; // reported:require-lowercase-git-host
  if (host.toLowerCase() === 'GitHub.com') return true; // reported:require-lowercase-git-host
  return false;
}
