import { type SshHost } from '../hosts';

export type ResolvedPassword = Readonly<{
  source: 'prompted' | 'stored';
  value: string;
}>;

/**
 * The password an attempt sends for `host` and where it came from: one typed
 * for this host in the open session wins over the one saved with it, so a saved
 * password the server refuses can always be corrected from the prompt.
 */
export function resolvePassword(
  host: Pick<SshHost, 'id' | 'password'>,
  prompted: ReadonlyMap<string, string>
): ResolvedPassword | null {
  const typed = prompted.get(host.id);
  if (typed !== undefined) {
    return { source: 'prompted', value: typed };
  }
  return host.password != null ? { source: 'stored', value: host.password } : null;
}
