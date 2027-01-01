import { resolveConfiguredUrl } from './configured-url';

/**
 * Extension build/serve URL configuration for Cloud Agent and session-ingest
 * WebSocket endpoints. Shares the precedence conventions of
 * {@link getKiloApiBaseUrl}:
 *
 * 1. Vite env override (`VITE_CLOUD_AGENT_WS_URL` / `VITE_SESSION_INGEST_WS_URL`)
 * 2. Local serve fallback
 * 3. Production fallback
 */
const DEFAULT_CLOUD_AGENT_WS_URL = 'wss://cloud-agent-next.kilosessions.ai';
const DEFAULT_SESSION_INGEST_WS_URL = 'wss://ingest.kilosessions.ai';
const DEFAULT_LOCAL_CLOUD_AGENT_WS_URL = 'ws://localhost:8794';
const DEFAULT_LOCAL_SESSION_INGEST_WS_URL = 'ws://localhost:8821';

export const getCloudAgentWsUrl = (): string =>
  resolveConfiguredUrl(
    import.meta.env.VITE_CLOUD_AGENT_WS_URL,
    DEFAULT_LOCAL_CLOUD_AGENT_WS_URL,
    DEFAULT_CLOUD_AGENT_WS_URL
  );

export const getSessionIngestWsUrl = (): string =>
  resolveConfiguredUrl(
    import.meta.env.VITE_SESSION_INGEST_WS_URL,
    DEFAULT_LOCAL_SESSION_INGEST_WS_URL,
    DEFAULT_SESSION_INGEST_WS_URL
  );
