/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly COMMAND: 'build' | 'serve';
  readonly DEV?: boolean;
  readonly FIREFOX: boolean;
  readonly MODE?: string;
  readonly VITE_CLOUD_AGENT_WS_URL?: string;
  readonly VITE_EXTENSION_LOCAL_E2E?: string;
  readonly VITE_KILO_API_BASE_URL?: string;
  readonly VITE_KILO_GATEWAY_URL?: string;
  readonly VITE_POSTHOG_API_KEY?: string;
  readonly VITE_UTS_ISSUER?: string;
  readonly VITE_SESSION_INGEST_WS_URL?: string;
}
