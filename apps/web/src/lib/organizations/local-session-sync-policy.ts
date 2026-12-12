import 'server-only';

export function isLocalSessionSyncPolicyAvailable(): boolean {
  return process.env.ORG_LOCAL_SESSION_SYNC_POLICY_ENABLED === 'true';
}
