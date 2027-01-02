import { type SshDatabase } from '../database';
import { findKnownHosts } from '../known-hosts';

/** The host key a server offered, as the connecting request reports it. */
export type OfferedHostKey = {
  readonly hostPattern: string;
  readonly algorithm: string;
  readonly fingerprintSha256: string;
};

export type HostKeyVerdict =
  | { readonly kind: 'trusted' }
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'mismatch';
      readonly knownAlgorithm: string;
      readonly knownFingerprintSha256: string;
    };

/**
 * What the store says about an offered key. A host the store has never pinned
 * is unknown; once any key is pinned, every offered key must match a pinned
 * algorithm and fingerprint, so a different or newly advertised algorithm is a
 * changed host rather than a first connection.
 */
export function judgeHostKey(db: SshDatabase, offered: OfferedHostKey): HostKeyVerdict {
  const known = findKnownHosts(db, offered.hostPattern);
  const [first] = known;
  if (first === undefined) {
    return { kind: 'unknown' };
  }
  const sameAlgorithm = known.filter(entry => entry.keyAlgorithm === offered.algorithm);
  if (sameAlgorithm.length > 0) {
    const mismatch = sameAlgorithm.find(
      entry => entry.fingerprintSha256 !== offered.fingerprintSha256
    );
    if (mismatch === undefined) {
      return { kind: 'trusted' };
    }
    return {
      kind: 'mismatch',
      knownAlgorithm: mismatch.keyAlgorithm,
      knownFingerprintSha256: mismatch.fingerprintSha256,
    };
  }
  return {
    kind: 'mismatch',
    knownAlgorithm: first.keyAlgorithm,
    knownFingerprintSha256: first.fingerprintSha256,
  };
}
