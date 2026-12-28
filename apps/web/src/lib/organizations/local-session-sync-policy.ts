import 'server-only';
import { isConfirmedProductionRuntime } from '@kilocode/web-shared/lib/config.server';

export function isLocalSessionSyncPolicyAvailable(): boolean {
  return isConfirmedProductionRuntime();
}
