import 'server-only';
import { isConfirmedProductionRuntime } from '@kilocode/web-shared/lib/config.server';

export function isLocalSessionSyncPolicyAvailable(): boolean {
  const override = process.env.ORG_LOCAL_SESSION_SYNC_POLICY_ENABLED;
  return override === undefined ? isConfirmedProductionRuntime() : override === 'true';
}
