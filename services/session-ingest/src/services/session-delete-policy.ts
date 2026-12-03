import { userBearerAcceptance } from '@kilocode/worker-uts-auth';
import type { Env } from '../env';

export function deleteScopeEnabled(env: Env): boolean {
  return (
    userBearerAcceptance(env.USER_BEARER_ACCEPT)?.uts === true &&
    env.SESSION_INGEST_UTS_DELETE === 'legacy-and-uts'
  );
}
