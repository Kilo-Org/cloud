export const BACKEND_TARGET_PREFIX = 'backend:';
export const LOCAL_TARGET_PREFIX = 'local:';

/**
 * Who answers a target, read from its prefix alone. A target that no longer
 * resolves — its backend was deleted — still says who answered it.
 */
export function chatTargetKind(id: string): 'kilo' | 'custom' | 'local' {
  if (id.startsWith(LOCAL_TARGET_PREFIX)) {
    return 'local';
  }
  return id.startsWith(BACKEND_TARGET_PREFIX) ? 'custom' : 'kilo';
}
