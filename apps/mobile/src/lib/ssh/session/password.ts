import { type SshHost } from '../hosts';

export type ResolvedPassword =
  | { readonly source: 'prompted'; readonly password: string }
  | { readonly source: 'stored'; readonly password: string };

/**
 * The password an attempt sends for `host` and whether it came from this
 * session or the saved host record: one typed for this host in the open session
 * wins over the one saved with it, so a saved password the server refuses can
 * always be corrected from the prompt.
 */
export function resolvePassword(
  host: Pick<SshHost, 'id' | 'password'>,
  prompted: ReadonlyMap<string, string | undefined>
): ResolvedPassword | null {
  const typed = prompted.get(host.id);
  if (typed !== undefined) {
    return { source: 'prompted', password: typed };
  }
  if (host.password !== null) {
    return { source: 'stored', password: host.password };
  }
  return null;
}
