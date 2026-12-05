import type { Env } from '../env';

export function deleteScopeEnabled(env: Env): boolean {
  return env.SESSION_INGEST_UTS_DELETE === 'legacy-and-uts';
}
