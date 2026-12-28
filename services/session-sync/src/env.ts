import type { AuthEnv } from './auth';
import type { SessionSyncDO } from './dos/SessionSyncDO';
import type { SessionSyncTenantDO } from './dos/SessionSyncTenantDO';
import type { SessionRelayDO } from './dos/SessionRelayDO';
import type { SessionPresenceDO } from './dos/SessionPresenceDO';
import type { SessionNotificationsDO } from './dos/SessionNotificationsDO';

export type Env = AuthEnv & {
  STS_ENVIRONMENT?: string;
  STS_RESOURCE_ORIGIN?: string;
  SESSION_SYNC_DO: DurableObjectNamespace<SessionSyncDO>;
  SESSION_SYNC_TENANT_DO: DurableObjectNamespace<SessionSyncTenantDO>;
  SESSION_RELAY_DO: DurableObjectNamespace<SessionRelayDO>;
  SESSION_PRESENCE_DO: DurableObjectNamespace<SessionPresenceDO>;
  SESSION_NOTIFICATIONS_DO: DurableObjectNamespace<SessionNotificationsDO>;
  USER_REQUEST_LIMITER: RateLimit;
  USER_DATA_BLOCK_LIMITER: RateLimit;
  USER_BLOB_LIMITER: RateLimit;
  USER_TENANT_SESSIONS?: string;
  USER_TENANT_BYTES?: string;
  ORGANIZATION_TENANT_SESSIONS?: string;
  ORGANIZATION_TENANT_BYTES?: string;
  SESSION_SYNC_METRICS?: AnalyticsEngineDataset;
  /** Private bucket for session blobs. Objects are never public. */
  SESSION_SYNC_R2: R2Bucket;
};
